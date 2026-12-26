/**
 * An in-memory stand-in for the Supabase client, for API tests only. Nothing
 * outside a test file imports it.
 *
 * It exists because the MCP tools read a card, write it behind a version check
 * and store an undo record, and a test of that has to see real state change. A
 * mock that returns canned rows cannot show that a retried add made one card,
 * or that an undo was refused because the card had moved on.
 *
 * It follows the real database where the code depends on it:
 *   - fb_add_card and fb_mutate_card behave as the SQL in supabase/migrations
 *     does: primary-key conflict, BOARD_NOT_FOUND, CARD_NOT_FOUND, STALE_STATE,
 *     a merge that cannot remove a key, version + 1.
 *   - Unique constraints are enforced (cards, mcp_confirmations.token_hash,
 *     capture_queue idempotency keys).
 *   - jsonb columns come back with their object keys reordered, as Postgres
 *     does (shorter keys first, then by byte order), so code that compares
 *     cards as text fails here as it would in production.
 */

import { randomUUID } from "crypto";

type Row = Record<string, unknown>;
type Result = { data: unknown; error: { message: string; code?: string } | null; count?: number | null };
type Filter = (row: Row) => boolean;

const JSONB_COLUMNS = new Set(["card_json", "args", "state", "metrics", "parsed_cards", "raw_metadata"]);

/** Reorder object keys the way Postgres jsonb stores them. */
export function asJsonb(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(asJsonb);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Row)
      .filter(([, v]) => v !== undefined)
      // Postgres compares key length in bytes, then the bytes themselves.
      .sort(([a], [b]) => Buffer.byteLength(a, "utf8") - Buffer.byteLength(b, "utf8") || Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
    return Object.fromEntries(entries.map(([k, v]) => [k, asJsonb(v)]));
  }
  return value;
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function stored(row: Row): Row {
  const out: Row = {};
  for (const [key, value] of Object.entries(row)) {
    out[key] = JSONB_COLUMNS.has(key) ? asJsonb(clone(value)) : clone(value);
  }
  return out;
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  const sa = String(a);
  const sb = String(b);
  const da = Date.parse(sa);
  const db = Date.parse(sb);
  if (!Number.isNaN(da) && !Number.isNaN(db) && /\d{4}-\d{2}-\d{2}T/.test(sa) && /\d{4}-\d{2}-\d{2}T/.test(sb)) {
    return da - db;
  }
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function test(op: string, actual: unknown, wanted: unknown): boolean {
  switch (op) {
    case "eq":
      return actual != null && String(actual) === String(wanted);
    case "is":
      return wanted === null || wanted === "null" ? actual == null : actual === wanted;
    case "gt":
      return actual != null && compare(actual, wanted) > 0;
    case "gte":
      return actual != null && compare(actual, wanted) >= 0;
    case "lt":
      return actual != null && compare(actual, wanted) < 0;
    case "lte":
      return actual != null && compare(actual, wanted) <= 0;
    default:
      throw new Error(`fake-supabase: unsupported operator ${op}`);
  }
}

export class FakeDb {
  tables: Record<string, Row[]> = {};
  /** Every query and rpc, for tests that count round trips or look for a write. */
  log: { table: string; op: string }[] = [];
  /** Set to make the next matching operation fail once: "<table>:<op>" or "rpc:<name>". */
  failNext = new Set<string>();
  /** Called just before an rpc runs. Lets a test slip a rival write in between a read and a write. */
  beforeRpc: ((name: string, params: Row) => void) | null = null;
  /** Called just before an update runs, for the same reason. */
  beforeUpdate: ((table: string) => void) | null = null;
  /** Called just before a select runs, to change a row between two reads. */
  beforeSelect: ((table: string) => void) | null = null;
  /**
   * The most rows one select returns, as the database API's row limit does
   * (1,000 on a default project). The reply is cut without any error and the
   * exact count still reports every match. null means no limit.
   */
  maxRows: number | null = null;

  reset(): void {
    this.maxRows = null;
    this.tables = {};
    this.log = [];
    this.failNext = new Set();
    this.beforeRpc = null;
    this.beforeUpdate = null;
    this.beforeSelect = null;
  }

  table(name: string): Row[] {
    return (this.tables[name] ??= []);
  }

  /** Put rows straight into a table, as stored values. */
  seed(name: string, rows: Row[]): void {
    for (const row of rows) this.table(name).push(stored(row));
  }

  shouldFail(key: string): boolean {
    if (!this.failNext.has(key)) return false;
    this.failNext.delete(key);
    return true;
  }

  // ── Board helpers ──────────────────────────────────────────────────────────

  seedBoard(userId: string, state: Row, cards: Row[] = []): void {
    this.seed("app_state", [{ user_id: userId, state }]);
    this.seed(
      "cards",
      cards.map((card) => ({ user_id: userId, id: card.id, card_json: card, version: 1, updated_at: new Date().toISOString() }))
    );
  }

  cardRow(userId: string, id: string): { card: Row; version: number } | null {
    const row = this.table("cards").find((r) => r.user_id === userId && r.id === id);
    return row ? { card: clone(row.card_json) as Row, version: row.version as number } : null;
  }

  cardsOf(userId: string): Row[] {
    return this.table("cards")
      .filter((r) => r.user_id === userId)
      .map((r) => clone(r.card_json) as Row);
  }

  /** Change a card the way another device would: new JSON, version + 1. */
  touchCard(userId: string, id: string, patch: Row): void {
    const row = this.table("cards").find((r) => r.user_id === userId && r.id === id);
    if (!row) throw new Error(`fake-supabase: no card ${id}`);
    row.card_json = asJsonb({ ...(row.card_json as Row), ...patch });
    row.version = (row.version as number) + 1;
  }

  // ── Constraints ────────────────────────────────────────────────────────────

  private conflict(tableName: string, row: Row, among?: Row[]): boolean {
    const rows = among ?? this.table(tableName);
    if (tableName === "cards") return rows.some((r) => r.user_id === row.user_id && r.id === row.id);
    if (tableName === "mcp_confirmations") return rows.some((r) => r.token_hash === row.token_hash);
    if (tableName === "capture_queue" && row.idempotency_key != null) {
      return rows.some((r) => r.user_id === row.user_id && r.idempotency_key === row.idempotency_key);
    }
    return false;
  }

  insert(tableName: string, payload: Row | Row[]): { rows: Row[]; error: Result["error"] } {
    const list = Array.isArray(payload) ? payload : [payload];
    const added: Row[] = [];
    for (const raw of list) {
      const row: Row = { ...raw };
      if (tableName !== "cards" && tableName !== "app_state" && tableName !== "metrics" && row.id === undefined) {
        row.id = randomUUID();
      }
      if (tableName === "cards" && row.version === undefined) row.version = 1;
      if (row.created_at === undefined && tableName !== "cards") row.created_at = new Date().toISOString();
      if (tableName === "mcp_confirmations" && row.used_at === undefined) row.used_at = null;
      if (tableName === "capture_queue") {
        for (const col of ["snoozed_until", "confidence", "parsed_cards", "processed_at", "idempotency_key"]) {
          if (row[col] === undefined) row[col] = null;
        }
      }
      // One statement is all or nothing: a clash on any row, with the table or
      // with an earlier row of the same insert, leaves the table as it was.
      if (this.conflict(tableName, row) || this.conflict(tableName, row, added)) {
        return { rows: [], error: { code: "23505", message: "duplicate key value violates unique constraint" } };
      }
      added.push(stored(row));
    }
    this.table(tableName).push(...added);
    return { rows: added, error: null };
  }

  /** Apply an update to the matched rows, or refuse the whole statement if a unique constraint would break. */
  update(tableName: string, hit: Row[], payload: Row): Result["error"] {
    const change = stored(payload);
    const others = this.table(tableName).filter((row) => !hit.includes(row));
    const next = hit.map((row) => ({ ...row, ...change }));
    for (let i = 0; i < next.length; i += 1) {
      if (this.conflict(tableName, next[i]!, others) || this.conflict(tableName, next[i]!, next.slice(0, i))) {
        return { code: "23505", message: "duplicate key value violates unique constraint" };
      }
    }
    for (const row of hit) Object.assign(row, change);
    return null;
  }

  // ── The two card functions ─────────────────────────────────────────────────

  rpc(name: string, params: Row): Result {
    this.log.push({ table: "rpc", op: name });
    this.beforeRpc?.(name, params);
    if (this.shouldFail(`rpc:${name}`)) return { data: null, error: { message: "connection reset" } };

    if (name === "fb_add_card") {
      const user = params.p_user as string;
      const card = params.p_card as Row;
      if (!this.table("app_state").some((r) => r.user_id === user)) {
        return { data: null, error: { message: "BOARD_NOT_FOUND" } };
      }
      const res = this.insert("cards", { user_id: user, id: card.id, card_json: card, updated_at: new Date().toISOString() });
      if (res.error) return { data: null, error: res.error };
      return { data: clone(card), error: null };
    }

    if (name === "fb_mutate_card") {
      const row = this.table("cards").find((r) => r.user_id === params.p_user && r.id === params.p_card_id);
      if (!row) return { data: null, error: { message: "CARD_NOT_FOUND" } };
      const expected = params.p_expected_version as number | null | undefined;
      if (expected != null && row.version !== expected) return { data: null, error: { message: "STALE_STATE" } };

      const now = new Date().toISOString();
      let card = { ...(row.card_json as Row) };
      const moveTo = params.p_move_to as string | null | undefined;
      if (moveTo != null && moveTo !== card.column) {
        const history = Array.isArray(card.columnHistory) ? (card.columnHistory as unknown[]) : [];
        card = { ...card, columnHistory: [...history, { from: card.column, to: moveTo, at: now }], column: moveTo };
      }
      card = { ...card, ...((params.p_patch as Row | null) ?? {}), updatedAt: now };
      row.card_json = asJsonb(clone(card));
      row.version = (row.version as number) + 1;
      row.updated_at = now;
      return { data: clone(row.card_json), error: null };
    }

    return { data: null, error: { message: `function ${name} does not exist` } };
  }
}

/** One database for the test process. Tests reset it in beforeEach. */
export const fakeDb = new FakeDb();

class Query implements PromiseLike<Result> {
  private op: "select" | "insert" | "update" | "delete" = "select";
  private filters: Filter[] = [];
  private payload: Row | Row[] | null = null;
  private columns: string | null = null;
  private returning = false;
  private wantCount = false;
  private head = false;
  private orders: { column: string; ascending: boolean }[] = [];
  private window: [number, number] | null = null;
  private cap: number | null = null;

  constructor(
    private db: FakeDb,
    private tableName: string
  ) {}

  select(columns = "*", options?: { count?: string; head?: boolean }): this {
    if (this.op !== "select") this.returning = true;
    this.columns = columns;
    if (options?.count) this.wantCount = true;
    if (options?.head) this.head = true;
    return this;
  }

  insert(payload: Row | Row[]): this {
    this.op = "insert";
    this.payload = payload;
    return this;
  }

  update(payload: Row): this {
    this.op = "update";
    this.payload = payload;
    return this;
  }

  delete(): this {
    this.op = "delete";
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push((row) => test("eq", row[column], value));
    return this;
  }

  is(column: string, value: unknown): this {
    this.filters.push((row) => test("is", row[column], value));
    return this;
  }

  in(column: string, values: unknown[]): this {
    const wanted = new Set(values.map(String));
    this.filters.push((row) => row[column] != null && wanted.has(String(row[column])));
    return this;
  }

  not(column: string, op: string, value: unknown): this {
    // NOT (null = x) is unknown in SQL, so a null row matches only "not is".
    this.filters.push((row) => (op === "is" || row[column] != null) && !test(op, row[column], value));
    return this;
  }

  gt(column: string, value: unknown): this {
    this.filters.push((row) => test("gt", row[column], value));
    return this;
  }

  gte(column: string, value: unknown): this {
    this.filters.push((row) => test("gte", row[column], value));
    return this;
  }

  lt(column: string, value: unknown): this {
    this.filters.push((row) => test("lt", row[column], value));
    return this;
  }

  lte(column: string, value: unknown): this {
    this.filters.push((row) => test("lte", row[column], value));
    return this;
  }

  /** PostgREST "a.op.value,b.op.value": any one condition may hold. */
  or(expression: string): this {
    const conditions = expression.split(",").map((part) => {
      const first = part.indexOf(".");
      const second = part.indexOf(".", first + 1);
      return { column: part.slice(0, first), op: part.slice(first + 1, second), value: part.slice(second + 1) };
    });
    this.filters.push((row) => conditions.some((c) => test(c.op, row[c.column], c.value)));
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.orders.push({ column, ascending: options?.ascending !== false });
    return this;
  }

  limit(count: number): this {
    this.cap = count;
    return this;
  }

  range(from: number, to: number): this {
    this.window = [from, to];
    return this;
  }

  async maybeSingle(): Promise<Result> {
    const res = this.run();
    if (res.error) return res;
    const rows = (res.data as Row[] | null) ?? [];
    if (rows.length > 1) return { data: null, error: { message: "multiple rows returned", code: "PGRST116" } };
    return { data: rows[0] ?? null, error: null };
  }

  async single(): Promise<Result> {
    const res = this.run();
    if (res.error) return res;
    const rows = (res.data as Row[] | null) ?? [];
    if (rows.length !== 1) return { data: null, error: { message: "expected one row", code: "PGRST116" } };
    return { data: rows[0], error: null };
  }

  then<A = Result, B = never>(
    onFulfilled?: ((value: Result) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    return Promise.resolve()
      .then(() => this.run())
      .then(onFulfilled, onRejected);
  }

  private project(row: Row): Row {
    if (!this.columns || this.columns.trim() === "*") return clone(row);
    const out: Row = {};
    for (const column of this.columns.split(",").map((c) => c.trim()).filter(Boolean)) {
      out[column] = clone(row[column]) ?? null;
    }
    return out;
  }

  private run(): Result {
    const { db, tableName } = this;
    db.log.push({ table: tableName, op: this.op });
    if (this.op === "update") db.beforeUpdate?.(tableName);
    if (this.op === "select") db.beforeSelect?.(tableName);
    if (db.shouldFail(`${tableName}:${this.op}`)) {
      return { data: null, error: { message: "connection reset" }, count: null };
    }
    const matches = (row: Row) => this.filters.every((f) => f(row));

    if (this.op === "insert") {
      const res = db.insert(tableName, this.payload as Row | Row[]);
      if (res.error) return { data: null, error: res.error };
      return { data: this.returning ? res.rows.map((r) => this.project(r)) : null, error: null };
    }

    if (this.op === "update") {
      const hit = db.table(tableName).filter(matches);
      const error = db.update(tableName, hit, this.payload as Row);
      if (error) return { data: null, error };
      return { data: this.returning ? hit.map((r) => this.project(r)) : null, error: null };
    }

    if (this.op === "delete") {
      const rows = db.table(tableName);
      const removed = rows.filter(matches);
      db.tables[tableName] = rows.filter((row) => !removed.includes(row));
      return { data: this.returning ? removed.map((r) => this.project(r)) : null, error: null, count: removed.length };
    }

    let rows = db.table(tableName).filter(matches);
    for (const { column, ascending } of [...this.orders].reverse()) {
      rows = [...rows].sort((a, b) => (ascending ? 1 : -1) * compare(a[column], b[column]));
    }
    const count = rows.length;
    if (this.window) rows = rows.slice(this.window[0], this.window[1] + 1);
    if (this.cap !== null) rows = rows.slice(0, this.cap);
    if (db.maxRows !== null) rows = rows.slice(0, db.maxRows);
    return {
      data: this.head ? null : rows.map((r) => this.project(r)),
      error: null,
      count: this.wantCount ? count : null,
    };
  }
}

/** Drop-in for createClient from @supabase/supabase-js. */
export function fakeCreateClient() {
  return {
    from: (table: string) => new Query(fakeDb, table),
    rpc: async (name: string, params: Row) => fakeDb.rpc(name, params),
    auth: {
      getUser: async () => ({ data: { user: null }, error: { message: "no session" } }),
    },
  };
}
