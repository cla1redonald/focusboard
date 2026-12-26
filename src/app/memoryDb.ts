/**
 * An in-memory stand-in for the Supabase client. Used by tests and by demo mode.
 *
 * It implements the part of the query builder the capture code uses, and keeps
 * real rows, so a test can assert on what ended up stored instead of on which
 * methods were called. It can also behave like a database that has not had the
 * capture migration applied (missing tables, missing columns, the old status
 * check), which is how the "deployed before the migration" paths are tested.
 * Demo mode uses it so the capture inbox works with no cloud account.
 *
 * No imports on purpose: the web app, the web tests and the API tests all load
 * this file, and they use different module settings.
 */

export type Row = Record<string, unknown>;
export type DbError = { code: string; message: string };
export type DbResult = { data: unknown; error: DbError | null; count: number | null };

type Filter = (row: Row) => boolean;
type Op = "select" | "insert" | "update" | "delete" | "upsert";

export type DbLogEntry = { table: string; op: Op; payload?: unknown };

function compare(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  // Timestamps arrive in more than one spelling ("Z" and "+00:00"), so compare
  // them as instants when both sides parse as dates.
  if (typeof a === "string" && typeof b === "string") {
    const da = Date.parse(a);
    const db = Date.parse(b);
    if (!Number.isNaN(da) && !Number.isNaN(db) && /^\d{4}-\d{2}-\d{2}T/.test(a) && /^\d{4}-\d{2}-\d{2}T/.test(b)) {
      return da === db ? 0 : da < db ? -1 : 1;
    }
    return a < b ? -1 : 1;
  }
  return (a as number) < (b as number) ? -1 : 1;
}

function parseLiteral(raw: string): unknown {
  if (raw === "null") return null;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return raw;
}

/** Split on commas that are not inside parentheses. */
function splitTop(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of input) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function condition(expr: string): Filter {
  const trimmed = expr.trim();
  if (trimmed.startsWith("and(") && trimmed.endsWith(")")) {
    const inner = splitTop(trimmed.slice(4, -1)).map(condition);
    return (row) => inner.every((f) => f(row));
  }
  if (trimmed.startsWith("or(") && trimmed.endsWith(")")) {
    const inner = splitTop(trimmed.slice(3, -1)).map(condition);
    return (row) => inner.some((f) => f(row));
  }
  const first = trimmed.indexOf(".");
  const second = trimmed.indexOf(".", first + 1);
  const column = trimmed.slice(0, first);
  const op = trimmed.slice(first + 1, second);
  const value = parseLiteral(trimmed.slice(second + 1));
  switch (op) {
    case "is":
      return (row) => (row[column] ?? null) === value;
    case "eq":
      return (row) => compare(row[column], value) === 0 || String(row[column]) === String(value);
    case "neq":
      // In SQL "null <> x" is not true, so a row with no value is left out.
      return (row) => {
        const held = row[column];
        if (held === null || held === undefined) return false;
        // The literal comes from the filter text, so numbers are compared as text too.
        const same = typeof held === "object" ? false : String(held as string | number | boolean) === String(value);
        return compare(held, value) !== 0 && !same;
      };
    case "lt":
      return (row) => row[column] != null && compare(row[column], value) < 0;
    case "lte":
      return (row) => row[column] != null && compare(row[column], value) <= 0;
    case "gt":
      return (row) => row[column] != null && compare(row[column], value) > 0;
    case "gte":
      return (row) => row[column] != null && compare(row[column], value) >= 0;
    default:
      throw new Error(`memoryDb: unsupported operator in or(): ${op}`);
  }
}

export class FakeDb {
  tables: Record<string, Row[]> = {};
  /** Tables that do not exist yet (the migration has not been applied). */
  missingTables = new Set<string>();
  /** Columns that do not exist yet, per table. */
  missingColumns: Record<string, Set<string>> = {};
  /** Column sets that must be unique per table. Rows with a null in the set are exempt. */
  uniques: Record<string, string[][]> = {};
  /** A check constraint per table: return a message to reject the row. */
  checks: Record<string, (row: Row) => string | null> = {};
  /** A "before update" trigger per table: change the row about to be stored. */
  beforeUpdate: Record<string, (next: Row, old: Row) => void> = {};
  /** Force the next matching operation to fail (network or server error). */
  failures: { table: string; op: Op; error: DbError; times: number }[] = [];
  rpc: Record<string, (args: Row, db: FakeDb) => { data?: unknown; error?: DbError | null }> = {};
  rpcCalls: { name: string; args: Row }[] = [];
  log: DbLogEntry[] = [];
  private nextId = 1;
  private interceptors: { table: string; op: Op; run: () => void | Promise<void> }[] = [];

  rows(table: string): Row[] {
    if (!this.tables[table]) this.tables[table] = [];
    return this.tables[table];
  }

  seed(table: string, rows: Row[]): void {
    this.rows(table).push(...rows.map((r) => ({ ...r })));
  }

  failOnce(table: string, op: Op, error: DbError = { code: "500", message: "boom" }, times = 1): void {
    this.failures.push({ table, op, error, times });
  }

  takeFailure(table: string, op: Op): DbError | null {
    const hit = this.failures.find((f) => f.table === table && f.op === op && f.times > 0);
    if (!hit) return null;
    hit.times--;
    return hit.error;
  }

  /**
   * Run something just before the next matching operation executes. A test
   * uses it to act out another device changing a row between this client's
   * read and its write.
   */
  beforeNext(table: string, op: Op, run: () => void | Promise<void>): void {
    this.interceptors.push({ table, op, run });
  }

  /**
   * Hold the next matching operation back, as a slow network would, until the
   * returned function is called. The operation then runs against the rows as
   * they are at that moment.
   */
  hold(table: string, op: Op): () => void {
    const waiting: (() => void)[] = [];
    const gate = new Promise<void>((resolve) => {
      waiting.push(resolve);
    });
    this.beforeNext(table, op, () => gate);
    return () => waiting.forEach((resolve) => resolve());
  }

  takeInterceptor(table: string, op: Op): (() => void | Promise<void>) | null {
    const index = this.interceptors.findIndex((i) => i.table === table && i.op === op);
    if (index < 0) return null;
    return this.interceptors.splice(index, 1)[0].run;
  }

  newId(): string {
    return `row-${this.nextId++}`;
  }

  unknownColumn(table: string, columns: string[]): string | null {
    const missing = this.missingColumns[table];
    if (!missing) return null;
    return columns.find((c) => missing.has(c)) ?? null;
  }

  /**
   * `pool` is the rows to check against: the table as it would be once the
   * whole statement has run, when a statement touches more than one row.
   */
  violation(table: string, row: Row, ignore?: Row, pool: Row[] = this.rows(table)): DbError | null {
    const check = this.checks[table]?.(row);
    if (check) return { code: "23514", message: check };
    for (const cols of this.uniques[table] ?? []) {
      if (cols.some((c) => row[c] === null || row[c] === undefined)) continue;
      const clash = pool.some(
        (other) => other !== ignore && cols.every((c) => other[c] === row[c])
      );
      if (clash) return { code: "23505", message: `duplicate key on ${table}(${cols.join(",")})` };
    }
    return null;
  }

  /** A client with the same surface as createClient() returns, as far as the capture code uses it. */
  client(): { from: (table: string) => QueryBuilder; rpc: (name: string, args: Row) => Promise<DbResult> } {
    return {
      from: (table: string) => new QueryBuilder(this, table),
      rpc: (name: string, args: Row): Promise<DbResult> => {
        this.rpcCalls.push({ name, args });
        const handler = this.rpc[name];
        if (!handler) {
          return Promise.resolve({ data: null, error: { code: "PGRST202", message: `function ${name} not found` }, count: null });
        }
        const out = handler(args, this);
        return Promise.resolve({ data: out.data ?? null, error: out.error ?? null, count: null });
      },
    };
  }
}

export class QueryBuilder implements PromiseLike<DbResult> {
  private op: Op = "select";
  private filters: Filter[] = [];
  private filterColumns: string[] = [];
  private payload: Row | Row[] | null = null;
  private returning = false;
  private selected: string[] | null = null;
  private wantCount = false;
  private head = false;
  private orderBy: { column: string; ascending: boolean }[] = [];
  private limitTo: number | null = null;
  private offset = 0;
  private one: "single" | "maybe" | null = null;
  private conflictColumns: string[] = [];
  private readonly db: FakeDb;
  private readonly table: string;

  constructor(db: FakeDb, table: string) {
    this.db = db;
    this.table = table;
  }

  select(columns?: string, options?: { count?: string; head?: boolean }): this {
    if (this.op !== "select") {
      this.returning = true;
    }
    if (columns && columns !== "*") this.selected = columns.split(",").map((c) => c.trim());
    if (options?.count) this.wantCount = true;
    if (options?.head) this.head = true;
    return this;
  }

  insert(payload: Row | Row[]): this {
    this.op = "insert";
    this.payload = payload;
    return this;
  }

  upsert(payload: Row | Row[], options?: { onConflict?: string }): this {
    this.op = "upsert";
    this.payload = payload;
    this.conflictColumns = (options?.onConflict ?? "id").split(",").map((c) => c.trim());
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

  private add(column: string, filter: Filter): this {
    this.filterColumns.push(column);
    this.filters.push(filter);
    return this;
  }

  eq(column: string, value: unknown): this {
    return this.add(column, (row) => compare(row[column], value) === 0);
  }

  neq(column: string, value: unknown): this {
    // In SQL "null <> x" is not true, so a row with no value is left out.
    return this.add(column, (row) => row[column] != null && compare(row[column], value) !== 0);
  }

  in(column: string, values: unknown[]): this {
    return this.add(column, (row) => values.some((v) => compare(row[column], v) === 0));
  }

  is(column: string, value: null | boolean): this {
    return this.add(column, (row) => (row[column] ?? null) === value);
  }

  not(column: string, operator: string, value: unknown): this {
    if (operator === "is") return this.add(column, (row) => (row[column] ?? null) !== value);
    if (operator === "eq") return this.add(column, (row) => row[column] != null && compare(row[column], value) !== 0);
    throw new Error(`memoryDb: unsupported operator in not(): ${operator}`);
  }

  lt(column: string, value: unknown): this {
    return this.add(column, (row) => row[column] != null && compare(row[column], value) < 0);
  }

  lte(column: string, value: unknown): this {
    return this.add(column, (row) => row[column] != null && compare(row[column], value) <= 0);
  }

  gt(column: string, value: unknown): this {
    return this.add(column, (row) => row[column] != null && compare(row[column], value) > 0);
  }

  gte(column: string, value: unknown): this {
    return this.add(column, (row) => row[column] != null && compare(row[column], value) >= 0);
  }

  or(expression: string): this {
    const parts = splitTop(expression);
    for (const part of parts) {
      const name = part.trim().replace(/^(and|or)\(/, "").split(".")[0];
      this.filterColumns.push(name);
    }
    const conditions = parts.map(condition);
    this.filters.push((row) => conditions.some((f) => f(row)));
    return this;
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.orderBy.push({ column, ascending: options?.ascending ?? true });
    return this;
  }

  limit(count: number): this {
    this.limitTo = count;
    return this;
  }

  range(from: number, to: number): this {
    this.offset = from;
    this.limitTo = to - from + 1;
    return this;
  }

  single(): this {
    this.one = "single";
    return this;
  }

  maybeSingle(): this {
    this.one = "maybe";
    return this;
  }

  then<A = DbResult, B = never>(
    onFulfilled?: ((value: DbResult) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ): PromiseLike<A | B> {
    // Taken when the query is sent, so an interceptor meets the operation it
    // was set for and not one issued later.
    const before = this.db.takeInterceptor(this.table, this.op);
    const start = before ? Promise.resolve().then(before) : Promise.resolve();
    return start.then(() => this.run()).then(onFulfilled, onRejected);
  }

  private fail(error: DbError): DbResult {
    return { data: null, error, count: null };
  }

  private project(row: Row): Row {
    if (!this.selected) return { ...row };
    const out: Row = {};
    for (const column of this.selected) out[column] = row[column] ?? null;
    return out;
  }

  private finish(rows: Row[], count: number | null): DbResult {
    if (this.one) {
      if (rows.length === 0) {
        return this.one === "maybe"
          ? { data: null, error: null, count }
          : this.fail({ code: "PGRST116", message: "no rows" });
      }
      if (rows.length > 1) return this.fail({ code: "PGRST116", message: "more than one row" });
      return { data: this.project(rows[0]), error: null, count };
    }
    return { data: rows.map((r) => this.project(r)), error: null, count };
  }

  private run(): DbResult {
    const db = this.db;
    const table = this.table;
    db.log.push({ table, op: this.op, payload: this.payload ?? undefined });

    if (db.missingTables.has(table)) {
      return this.fail({ code: "PGRST205", message: `Could not find the table 'public.${table}' in the schema cache` });
    }
    const forced = db.takeFailure(table, this.op);
    if (forced) return this.fail(forced);

    const badFilter = db.unknownColumn(table, [...this.filterColumns, ...(this.selected ?? [])]);
    if (badFilter) {
      return this.fail({ code: "42703", message: `column ${table}.${badFilter} does not exist` });
    }
    const payloadRows = this.payload ? (Array.isArray(this.payload) ? this.payload : [this.payload]) : [];
    const badPayload = db.unknownColumn(table, payloadRows.flatMap((r) => Object.keys(r)));
    if (badPayload) {
      return this.fail({
        code: "PGRST204",
        message: `Could not find the '${badPayload}' column of '${table}' in the schema cache`,
      });
    }

    const rows = db.rows(table);
    const matches = (row: Row) => this.filters.every((f) => f(row));

    // A statement that touches several rows is all or nothing, as in the real
    // database: every row is checked against the table as it would be once the
    // whole statement had run, and nothing is stored unless all of them pass.
    if (this.op === "insert" || this.op === "upsert") {
      const staged: { existing: Row | null; next: Row }[] = [];
      for (const raw of payloadRows) {
        // A null never equals a null, so a row with no value in a conflict
        // column is always a new row.
        const existing = this.op === "upsert" && this.conflictColumns.every((c) => raw[c] != null)
          ? rows.find((r) => this.conflictColumns.every((c) => r[c] === raw[c])) ?? null
          : null;
        const earlier = existing ? staged.find((entry) => entry.existing === existing) : undefined;
        if (earlier) earlier.next = { ...earlier.next, ...raw };
        else staged.push({ existing, next: existing ? { ...existing, ...raw } : { id: db.newId(), ...raw } });
      }
      const replaced = new Set(staged.map((entry) => entry.existing));
      const after = [...rows.filter((r) => !replaced.has(r)), ...staged.map((entry) => entry.next)];
      for (const entry of staged) {
        const violation = db.violation(table, entry.next, entry.next, after);
        if (violation) return this.fail(violation);
      }
      const touched = staged.map((entry) => {
        if (entry.existing) return Object.assign(entry.existing, entry.next);
        rows.push(entry.next);
        return entry.next;
      });
      return this.returning ? this.finish(touched, null) : { data: null, error: null, count: null };
    }

    if (this.op === "update") {
      const patch = payloadRows[0] ?? {};
      const hit = rows.filter(matches);
      const next = hit.map((row) => ({ ...row, ...patch }));
      const after = [...rows.filter((r) => !hit.includes(r)), ...next];
      for (const row of next) {
        const violation = db.violation(table, row, row, after);
        if (violation) return this.fail(violation);
      }
      hit.forEach((row, index) => {
        db.beforeUpdate[table]?.(next[index], row);
        Object.assign(row, next[index]);
      });
      return this.returning ? this.finish(hit, null) : { data: null, error: null, count: null };
    }

    if (this.op === "delete") {
      const hit = rows.filter(matches);
      db.tables[table] = rows.filter((r) => !hit.includes(r));
      return this.returning ? this.finish(hit, null) : { data: null, error: null, count: null };
    }

    let found = rows.filter(matches);
    const count = this.wantCount ? found.length : null;
    for (const { column, ascending } of [...this.orderBy].reverse()) {
      found = [...found].sort((a, b) => compare(a[column], b[column]) * (ascending ? 1 : -1));
    }
    if (this.head) return { data: null, error: null, count };
    found = found.slice(this.offset, this.limitTo === null ? undefined : this.offset + this.limitTo);
    return this.finish(found, count);
  }
}
