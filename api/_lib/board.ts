import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "crypto";
import type { AppState, Card, Column, CompletedCardMetric, MetricsState, Tag, TagCategory } from "../../src/app/types.js";
import { filterCards, DEFAULT_FILTER } from "../../src/app/filters.js";
import { NOTES_MAX_LENGTH } from "./constants.js";

/**
 * Read-only board access for the API (Phase 2, re-pointed in Phase 4b).
 *
 * Non-card board state (columns, settings, tags, daily plan) lives in the
 * app_state JSONB row; CARDS live in the cards table (one row per card with an
 * optimistic-lock version) — the blob's cards array is retired. This module
 * loads both with the service-role key and projects cards into a SLIM shape
 * for CLI/MCP output. All semantics (what's "active", Today ranking, search
 * matching) are IMPORTED from src/app — never reimplemented — so the API
 * cannot drift from the web app (the inbox status-filter lesson, applied by
 * construction).
 */

export type SlimCard = {
  id: string;
  title: string;
  column: string;
  swimlane: string;
  order: number;
  dueDate?: string;
  tags: string[]; // tag NAMES (resolved), not internal tag ids
  blockedReason?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
};

export type BoardData = {
  state: AppState;
  cards: Card[];
  columns: Column[];
  /** Per-card optimistic-lock versions from the cards table. */
  versions: Map<string, number>;
};

export async function loadBoard(userId: string): Promise<BoardData | null> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase credentials not configured");
  const supabase = createClient(url, key);

  const [blobRes, cardsRes] = await Promise.all([
    supabase.from("app_state").select("state").eq("user_id", userId).maybeSingle(),
    loadCardRows(supabase, userId),
  ]);

  if (blobRes.error) {
    console.error("Board load error:", blobRes.error.message);
    throw new Error("Failed to load board");
  }
  if (cardsRes.error) {
    console.error("Cards load error:", cardsRes.error.message);
    throw new Error("Failed to load board");
  }
  // A board = an app_state row (it holds the columns/settings the projections
  // need). No blob row → the user has never opened the web app.
  if (!blobRes.data?.state) return null;

  const rows = cardsRes.data ?? [];
  const cards = rows.map((r) => r.card_json as Card);
  const versions = new Map(rows.map((r) => [r.id as string, Number(r.version)]));

  // The blob may still carry a stale legacy cards array until the cleanup
  // migration strips it — rows win unconditionally.
  const state = { ...(blobRes.data.state as AppState), cards };
  return {
    state,
    cards,
    columns: state.columns ?? [],
    versions,
  };
}

type CardRowsResult = {
  data: { id: unknown; card_json: unknown; version: unknown }[] | null;
  error: { message: string } | null;
};

/** The most pages read for one board. Far above any real board; it only stops a loop that cannot end. */
const CARD_PAGES_MAX = 200;

/**
 * Every card row for a user.
 *
 * The database API returns at most a fixed number of rows per request (1,000
 * unless the project says otherwise) and says nothing when it cuts a reply
 * short. Archived cards are rows too and are never deleted, so a board passes
 * that number in time. Read that way, cards in play went missing: lists came
 * back short and a card that exists was reported as not found.
 *
 * The first request asks for the rows and their exact count. When the count is
 * higher than the rows returned, the rows are read again in id order, in pages
 * of the size the server allowed, until all of them are in.
 */
async function loadCardRows(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: SupabaseClient<any, any, any>,
  userId: string
): Promise<CardRowsResult> {
  const first = (await supabase
    .from("cards")
    .select("id, card_json, version", { count: "exact" })
    .eq("user_id", userId)) as CardRowsResult & { count?: number | null };
  if (first.error) return first;
  const rows = first.data ?? [];
  const total = typeof first.count === "number" ? first.count : rows.length;
  if (rows.length === 0 || rows.length >= total) return { data: rows, error: null };

  const size = rows.length;
  const byId = new Map<string, { id: unknown; card_json: unknown; version: unknown }>();
  for (let page = 0; page < CARD_PAGES_MAX; page += 1) {
    const res = (await supabase
      .from("cards")
      .select("id, card_json, version")
      .eq("user_id", userId)
      .order("id", { ascending: true })
      .range(page * size, page * size + size - 1)) as CardRowsResult;
    if (res.error) return res;
    const batch = res.data ?? [];
    for (const row of batch) byId.set(String(row.id), row);
    if (batch.length < size) return { data: [...byId.values()], error: null };
  }
  return { data: null, error: { message: "the board has more card rows than can be read" } };
}

/**
 * The tags a caller's text can mean: none, one, or several that share the name.
 * A name wins over an id, because the default board has a tag whose id is
 * "medium" and two tags named "Medium": with the id first, letter case alone
 * decided which one was stored. "id:<tag id>" always means that one tag.
 * Spaces at either end do not count, in the text or in the tag's name, because
 * the web app's settings can save a name with a space on the end.
 */
export function matchTags(tags: Tag[], text: string): Tag[] {
  const wanted = text.trim();
  const byId = wanted.startsWith("id:") ? tags.filter((t) => t.id === wanted.slice(3)) : [];
  if (byId.length > 0) return byId;
  const named = tags.filter((t) => tagNameKey(t) === wanted.toLowerCase());
  return named.length > 0 ? named : tags.filter((t) => t.id === wanted);
}

const tagNameKey = (tag: Tag): string => tag.name.trim().toLowerCase();

/** The board's tags for an error. A name that several tags share is shown with each tag's id. */
export function tagList(tags: Tag[]): string {
  if (tags.length === 0) return "(none)";
  const counts = new Map<string, number>();
  for (const t of tags) counts.set(tagNameKey(t), (counts.get(tagNameKey(t)) ?? 0) + 1);
  return tags.map((t) => ((counts.get(tagNameKey(t)) ?? 0) > 1 ? `${t.name} (id:${t.id})` : t.name)).join(", ");
}

/** Tags that share a name, each written the way a caller can pass it: "id:medium (Priority)". */
export function tagChoices(tags: Tag[], categories: TagCategory[] = []): string {
  const names = new Map(categories.map((c) => [c.id, c.name]));
  return tags.map((t) => (names.get(t.categoryId) ? `id:${t.id} (${names.get(t.categoryId)})` : `id:${t.id}`)).join(", ");
}

export function tagNameResolver(tags: Tag[] | undefined): (ids?: string[]) => string[] {
  const byId = new Map((tags ?? []).map((t) => [t.id, t.name]));
  return (ids) => (ids ?? []).map((id) => byId.get(id) ?? id);
}

export function slimCard(card: Card, resolveTags: (ids?: string[]) => string[]): SlimCard {
  return {
    id: card.id,
    title: card.title,
    column: card.column,
    swimlane: card.swimlane ?? "work",
    order: card.order ?? 0,
    ...(card.dueDate ? { dueDate: card.dueDate } : {}),
    tags: resolveTags(card.tags),
    ...(card.blockedReason ? { blockedReason: card.blockedReason } : {}),
    ...(card.notes ? { notes: card.notes.slice(0, NOTES_MAX_LENGTH) } : {}),
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
  };
}

// ── Compact and full projections for agent reads ──────────────────────────────
//
// A board of a few hundred cards with notes is over 100 KB as slim cards, which
// no model can read. Reads default to compact rows and page by a byte budget.

/** Titles in compact rows are cut here; the full title is in the full projection. */
export const COMPACT_TITLE_MAX = 100;
/** Byte budget for the rows of one compact page. The envelope adds about 1 KB. */
export const COMPACT_PAGE_BYTES = 8500;
export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

export type CompactCard = {
  id: string;
  title: string;
  column: string;
  swimlane: string;
  dueDate?: string;
  tags?: string[];
  /** Whole days since the card was last changed. */
  touchedDays: number;
  flags?: string[];
};

export type FullCard = SlimCard & {
  columnTitle: string;
  archived: boolean;
  archivedAt?: string;
  completedAt?: string;
  checklist: { id: string; text: string; done: boolean }[];
  links?: { url: string; label?: string }[];
  touchedDays: number;
  /** True when notes were cut to NOTES_MAX_LENGTH here. Do not write them back whole. */
  notesTruncated?: boolean;
  version: number | null;
};

export type ProjectionContext = {
  resolveTags: (ids?: string[]) => string[];
  terminalIds: Set<string>;
  columnTitles: Map<string, string>;
  now: Date;
};

export function projectionContext(board: BoardData, now: Date = new Date()): ProjectionContext {
  return {
    resolveTags: tagNameResolver(board.state.tags),
    terminalIds: new Set(board.columns.filter((c) => c.isTerminal).map((c) => c.id)),
    columnTitles: new Map(board.columns.map((c) => [c.id, c.title])),
    now,
  };
}

/** YYYY-MM-DD from a card date, or null. Same reading as src/app/today.ts. */
export function dateKeyOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^\d{4}-\d{2}-\d{2}/.exec(value)?.[0] ?? null;
}

/** Today's date key. Kept in one place so every "late" test agrees. */
export function todayKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function daysSince(value: string | undefined, now: Date): number {
  if (!value) return 0;
  const then = new Date(value).getTime();
  if (Number.isNaN(then)) return 0;
  return Math.max(0, Math.floor((now.getTime() - then) / 86_400_000));
}

export function clampTitle(title: unknown, max: number = COMPACT_TITLE_MAX): string {
  const text = typeof title === "string" ? title : "";
  // By code point, so a cut never splits a surrogate pair.
  const points = Array.from(text);
  if (points.length <= max) return text;
  return points.slice(0, Math.max(1, max - 1)).join("") + "…";
}

export function isLate(card: Card, ctx: ProjectionContext): boolean {
  const due = dateKeyOf(card.dueDate);
  return due !== null && due < todayKey(ctx.now) && !card.archivedAt && !ctx.terminalIds.has(card.column);
}

export function compactCard(card: Card, ctx: ProjectionContext): CompactCard {
  const due = dateKeyOf(card.dueDate);
  const tags = ctx.resolveTags(card.tags);
  const flags: string[] = [];
  if (card.archivedAt) flags.push("archived");
  else if (ctx.terminalIds.has(card.column)) flags.push("done");
  if (isLate(card, ctx)) flags.push("late");
  else if (due !== null && due === todayKey(ctx.now) && !card.archivedAt && !ctx.terminalIds.has(card.column)) {
    flags.push("due_today");
  }
  if (card.blockedReason || card.column === "blocked") flags.push("blocked");
  if (card.notes) flags.push("notes");
  const checklist = Array.isArray(card.checklist) ? card.checklist : [];
  if (checklist.length > 0) {
    flags.push(`checklist:${checklist.filter((i) => i.done).length}/${checklist.length}`);
  }
  return {
    id: card.id,
    title: clampTitle(card.title),
    column: card.column,
    swimlane: card.swimlane ?? "work",
    ...(due ? { dueDate: due } : {}),
    ...(tags.length ? { tags } : {}),
    touchedDays: daysSince(card.updatedAt || card.createdAt, ctx.now),
    ...(flags.length ? { flags } : {}),
  };
}

export function fullCard(card: Card, ctx: ProjectionContext, version: number | null): FullCard {
  const checklist = Array.isArray(card.checklist) ? card.checklist : [];
  const links = Array.isArray(card.links) ? card.links : [];
  const notesLong = typeof card.notes === "string" && card.notes.length > NOTES_MAX_LENGTH;
  return {
    ...slimCard(card, ctx.resolveTags),
    columnTitle: ctx.columnTitles.get(card.column) ?? card.column,
    archived: Boolean(card.archivedAt),
    ...(card.archivedAt ? { archivedAt: card.archivedAt } : {}),
    ...(card.completedAt && ctx.terminalIds.has(card.column) ? { completedAt: card.completedAt } : {}),
    checklist: checklist.map((i) => ({ id: i.id, text: i.text, done: Boolean(i.done) })),
    ...(links.length
      ? { links: links.map((l) => ({ url: l.url, ...(l.label ? { label: l.label } : {}) })) }
      : {}),
    touchedDays: daysSince(card.updatedAt || card.createdAt, ctx.now),
    ...(notesLong ? { notesTruncated: true } : {}),
    version,
  };
}

// ── Search ─────────────────────────────────────────────────────────────────────

export type CardStatus = "active" | "done" | "archived" | "all";
export type CardSort = "board" | "due" | "touched" | "newest";

export type CardQuery = {
  q?: string;
  /** Column id, already checked against the board. */
  column?: string;
  swimlane?: string;
  /** Tag id, already resolved from its name. */
  tagId?: string;
  late?: boolean;
  undated?: boolean;
  /** YYYY-MM-DD. Cards due on or before this date. */
  dueBefore?: string;
  /** Cards not changed for at least this many days. */
  untouchedDays?: number;
  status?: CardStatus;
  sort?: CardSort;
};

/**
 * Filter and sort the board's cards. Text matching is the web app's own matcher
 * (filters.ts), plus tag names, which the web matcher cannot see because cards
 * hold tag ids.
 */
export function queryCards(board: BoardData, query: CardQuery, now: Date = new Date()): Card[] {
  const ctx = projectionContext(board, now);
  const status = query.status ?? "active";
  const q = (query.q ?? "").trim();
  const lowerQ = q.toLowerCase();

  let cards = board.cards.filter((card) => {
    const archived = Boolean(card.archivedAt);
    const terminal = ctx.terminalIds.has(card.column);
    if (status === "active") return !archived && !terminal;
    if (status === "done") return !archived && terminal;
    if (status === "archived") return archived;
    return true;
  });

  if (q) {
    const textMatches = new Set(filterCards(cards, { ...DEFAULT_FILTER, search: q }).map((c) => c.id));
    cards = cards.filter(
      (card) =>
        textMatches.has(card.id) ||
        ctx.resolveTags(card.tags).some((name) => name.toLowerCase().includes(lowerQ))
    );
  }
  if (query.column) cards = cards.filter((card) => card.column === query.column);
  if (query.swimlane) cards = cards.filter((card) => (card.swimlane ?? "work") === query.swimlane);
  if (query.tagId) cards = cards.filter((card) => (card.tags ?? []).includes(query.tagId!));
  if (query.late) cards = cards.filter((card) => isLate(card, ctx));
  if (query.undated) cards = cards.filter((card) => dateKeyOf(card.dueDate) === null);
  if (query.dueBefore) {
    cards = cards.filter((card) => {
      const due = dateKeyOf(card.dueDate);
      return due !== null && due <= query.dueBefore!;
    });
  }
  if (typeof query.untouchedDays === "number") {
    cards = cards.filter(
      (card) => daysSince(card.updatedAt || card.createdAt, now) >= query.untouchedDays!
    );
  }

  return [...cards].sort(cardOrder(board, query.sort ?? "board"));
}

/**
 * The comparator behind each sort. Every one ends on the id, so the order is
 * total: any two different cards have a definite order, and a place in the
 * list can be described by one card's sort fields alone. `removed` gives a
 * column that is no longer on the board the place it had.
 */
export function cardOrder(board: BoardData, sort: CardSort, removed?: { id: string; index: number }): (a: Card, b: Card) => number {
  const columnOrder = new Map(
    [...board.columns].sort((a, b) => a.order - b.order).map((col, index) => [col.id, index])
  );
  if (removed && !columnOrder.has(removed.id)) columnOrder.set(removed.id, removed.index);
  const byId = (a: Card, b: Card) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const byBoard = (a: Card, b: Card) => {
    const ca = columnOrder.get(a.column) ?? Number.MAX_SAFE_INTEGER;
    const cb = columnOrder.get(b.column) ?? Number.MAX_SAFE_INTEGER;
    if (ca !== cb) return ca - cb;
    const sa = a.swimlane ?? "work";
    const sb = b.swimlane ?? "work";
    if (sa !== sb) return sa === "work" ? -1 : 1;
    const oa = a.order ?? 0;
    const ob = b.order ?? 0;
    if (oa !== ob) return oa - ob;
    return byId(a, b);
  };
  const text = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  if (sort === "due") {
    return (a, b) => {
      const da = dateKeyOf(a.dueDate) ?? "9999-12-31";
      const db = dateKeyOf(b.dueDate) ?? "9999-12-31";
      return text(da, db) || byBoard(a, b);
    };
  }
  if (sort === "touched") {
    return (a, b) => text(a.updatedAt || a.createdAt || "", b.updatedAt || b.createdAt || "") || byBoard(a, b);
  }
  if (sort === "newest") {
    return (a, b) => text(b.createdAt || "", a.createdAt || "") || byBoard(a, b);
  }
  return byBoard;
}

/** Where a row sits in a sorted list, in a form small enough to ride in a cursor. */
export type PagePosition<R> = {
  /** The sort fields of a row. */
  of: (row: R) => unknown;
  /**
   * A test for "sorts after that position", or null when the value is not a
   * position this sort understands (an old cursor, or one that was altered).
   */
  after: (position: unknown) => ((row: R) => boolean) | null;
};

/**
 * A card's place in one sort: the fields the comparator reads and nothing else.
 * The next page is every card that sorts after this place, so it does not
 * matter whether the card itself is still in the list or where it has gone.
 */
export function cardPosition(board: BoardData, sort: CardSort): PagePosition<Card> {
  const columnIds = [...board.columns].sort((a, b) => a.order - b.order).map((col) => col.id);
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  return {
    of: (card) => ({
      id: card.id,
      c: card.column,
      ...(columnIds.includes(card.column) ? { i: columnIds.indexOf(card.column) } : {}),
      s: card.swimlane ?? "work",
      o: card.order ?? 0,
      ...(card.dueDate ? { d: card.dueDate } : {}),
      ...(card.updatedAt ? { u: card.updatedAt } : {}),
      ...(card.createdAt ? { n: card.createdAt } : {}),
    }),
    after: (position) => {
      if (position === null || typeof position !== "object" || Array.isArray(position)) return null;
      const p = position as Record<string, unknown>;
      if (typeof p.id !== "string" || typeof p.c !== "string" || typeof p.o !== "number" || !Number.isFinite(p.o)) {
        return null;
      }
      const anchor = {
        id: p.id,
        column: p.c,
        swimlane: p.s === "personal" ? "personal" : "work",
        order: p.o,
        dueDate: str(p.d),
        updatedAt: str(p.u) ?? "",
        createdAt: str(p.n) ?? "",
      } as unknown as Card;
      // If the column has been removed since, the ones after it moved up by one,
      // so its old place is just before the column that now has its number.
      const compare = cardOrder(board, sort, typeof p.i === "number" ? { id: p.c, index: p.i - 0.5 } : undefined);
      return (card) => compare(card, anchor) > 0;
    },
  };
}

// ── Paging ─────────────────────────────────────────────────────────────────────

export type Page<T> = {
  items: T[];
  total: number;
  returned: number;
  nextCursor: string | null;
};

type CursorPayload = { k: string; a: string; o: number; p?: unknown };

/** A short, stable key for a query, so a cursor cannot be replayed against another one. */
export function queryKey(parts: unknown): string {
  return createHash("sha256").update(stableJson(parts)).digest("hex").slice(0, 16);
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): CursorPayload | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<CursorPayload>;
    if (typeof parsed.k !== "string" || typeof parsed.a !== "string" || typeof parsed.o !== "number") {
      return null;
    }
    if (!Number.isInteger(parsed.o) || parsed.o < 0) return null;
    return { k: parsed.k, a: parsed.a, o: parsed.o, ...(parsed.p !== undefined ? { p: parsed.p } : {}) };
  } catch {
    return null;
  }
}

/**
 * One page of an already sorted list. A page ends at `limit` rows or at the
 * byte budget, whichever comes first, and always holds at least one row.
 *
 * With `position`, the cursor carries the sort fields of the last row returned
 * and the next page is every row that sorts after that place. It works the
 * same whether that row is still in the list, has left it (archived, moved,
 * completed) or has moved somewhere else in it. So a caller can page through a
 * list and archive or move each page as it goes without a card being skipped.
 * The earlier version looked the row up by id and fell back to a row count
 * when it was gone, which skipped a card for every one removed, and it resumed
 * from the row's new place when it had moved, which skipped or repeated whole
 * pages.
 *
 * What it cannot do: a card whose own sort fields change between two calls
 * (it is moved, reordered or edited) is listed where it now sits, so it can
 * turn up a second time on a later page, or not at all if it moved to a place
 * already passed. Cards that were not changed are each listed exactly once.
 *
 * Without `position` (or for a cursor that carries none) the page starts after
 * the row with the cursor's id, or at the saved row count if it has gone.
 */
export function pageOf<T, R extends { id: string } = { id: string }>(
  sorted: R[],
  opts: {
    limit: number;
    cursor?: string;
    key: string;
    budgetBytes: number;
    render: (index: number) => T;
    position?: PagePosition<R>;
  }
): Page<T> | { error: string } {
  let start = 0;
  if (opts.cursor) {
    const payload = decodeCursor(opts.cursor);
    if (!payload) return { error: "cursor is not valid" };
    if (payload.k !== opts.key) {
      return { error: "cursor belongs to a different query; repeat the same filters or drop the cursor" };
    }
    const after = opts.position && payload.p !== undefined ? opts.position.after(payload.p) : null;
    if (after) {
      const next = sorted.findIndex(after);
      start = next >= 0 ? next : sorted.length;
    } else {
      const index = sorted.findIndex((row) => row.id === payload.a);
      start = index >= 0 ? index + 1 : Math.min(payload.o, sorted.length);
    }
  }

  const items: T[] = [];
  let bytes = 0;
  let index = start;
  while (index < sorted.length && items.length < opts.limit) {
    const row = opts.render(index);
    const size = Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
    if (items.length > 0 && bytes + size > opts.budgetBytes) break;
    items.push(row);
    bytes += size;
    index += 1;
  }

  const last = index > 0 ? sorted[index - 1] : undefined;
  const nextCursor =
    index < sorted.length && items.length > 0 && last
      ? encodeCursor({
          k: opts.key,
          a: last.id,
          o: index,
          ...(opts.position ? { p: opts.position.of(last) } : {}),
        })
      : null;
  return { items, total: sorted.length, returned: items.length, nextCursor };
}

// ── Value comparison ───────────────────────────────────────────────────────────

/**
 * JSON with object keys sorted. Postgres jsonb does not keep key order, so two
 * copies of the same card can differ as plain JSON text.
 */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        )
      : v
  );
}

export function sameJson(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

// ── Completions the browser never saw ──────────────────────────────────────────

/** Allowance for the gap between a browser's clock and the server's. */
const COMPLETION_MATCH_SLACK_MS = 60_000;

/**
 * Add completions that only the cards table knows about.
 *
 * The web app records a completion in its metrics only when an open tab watches
 * the card move into a done column. A card completed through the API, the CLI
 * or MCP with no tab open is never recorded, so reviews built from the metrics
 * blob alone undercount. A card in a done column carries its own completedAt,
 * which is enough to count it.
 *
 * A card's current completion counts as already recorded when the metrics hold
 * an entry for that card dated at or after the moment it last entered a done
 * column. Matching on that moment, not on an equal timestamp, keeps a card from
 * being counted twice after it is moved between two done columns or restored
 * from the archive, both of which change its timestamps without completing it
 * again. Recorded entries are never changed or dropped.
 */
export function withCardCompletions(metrics: MetricsState, cards: Card[], columns: Column[]): MetricsState {
  const terminalIds = new Set(columns.filter((c) => c.isTerminal).map((c) => c.id));
  const recorded = Array.isArray(metrics.completedCards) ? metrics.completedCards : [];
  const latestRecorded = new Map<string, number>();
  for (const entry of recorded) {
    const at = new Date(entry.completedAt).getTime();
    if (Number.isNaN(at)) continue;
    latestRecorded.set(entry.cardId, Math.max(latestRecorded.get(entry.cardId) ?? -Infinity, at));
  }

  const extra: CompletedCardMetric[] = [];
  for (const card of cards) {
    if (!terminalIds.has(card.column) || typeof card.completedAt !== "string") continue;
    const completedAt = new Date(card.completedAt).getTime();
    if (Number.isNaN(completedAt)) continue;
    const entry = lastEntryToDone(card, terminalIds);
    const since = Math.min(completedAt, entry.enteredAt ?? completedAt);
    const last = latestRecorded.get(card.id);
    // The clock allowance must not reach back past a reopening. A card
    // completed, reopened and completed again inside a minute has two
    // completions, and the record of the first is not a record of the second.
    const reopened = entry.reopenedAt !== null && last !== undefined && last < entry.reopenedAt;
    if (last !== undefined && !reopened && last >= since - COMPLETION_MATCH_SLACK_MS) continue;
    extra.push(completionOf(card));
  }
  if (extra.length === 0) return { ...metrics, completedCards: recorded };

  const completedCards = [...recorded, ...extra].sort((a, b) =>
    a.completedAt < b.completedAt ? 1 : a.completedAt > b.completedAt ? -1 : 0
  );
  return { ...metrics, completedCards };
}

/**
 * When the card last moved into a done column from somewhere that was not one,
 * and, if it had been done before that, when it last left a done column.
 */
function lastEntryToDone(
  card: Card,
  terminalIds: Set<string>
): { enteredAt: number | null; reopenedAt: number | null } {
  const history = Array.isArray(card.columnHistory) ? card.columnHistory : [];
  const time = (value: string): number | null => {
    const at = new Date(value).getTime();
    return Number.isNaN(at) ? null : at;
  };
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const step = history[i]!;
    if (!terminalIds.has(step.to) || (step.from !== null && terminalIds.has(step.from))) continue;
    let reopenedAt: number | null = null;
    for (let j = i - 1; j >= 0; j -= 1) {
      const earlier = history[j]!;
      if (earlier.from !== null && terminalIds.has(earlier.from) && !terminalIds.has(earlier.to)) {
        reopenedAt = time(earlier.at);
        break;
      }
    }
    return { enteredAt: time(step.at), reopenedAt };
  }
  return { enteredAt: null, reopenedAt: null };
}

/** The same lead and cycle time sums as recordCompletedCard in src/app/metrics.ts. */
function completionOf(card: Card): CompletedCardMetric {
  const completedAt = card.completedAt!;
  const done = new Date(completedAt).getTime();
  const created = new Date(card.createdAt).getTime();
  const leadTimeMs = Number.isNaN(created) ? 0 : Math.max(0, done - created);

  const history = Array.isArray(card.columnHistory) ? card.columnHistory : [];
  let firstActiveAt: string | undefined;
  const leftBacklog = history.find((t) => t.from === "backlog" && t.to !== "backlog");
  if (leftBacklog) firstActiveAt = leftBacklog.at;
  else {
    const first = history.find((t) => t.from === null);
    if (first && first.to !== "backlog") firstActiveAt = first.at;
  }
  const active = firstActiveAt ? new Date(firstActiveAt).getTime() : Number.NaN;
  const cycleTimeMs = Number.isNaN(active) ? leadTimeMs : Math.max(0, done - active);

  return {
    cardId: card.id,
    title: card.title,
    createdAt: card.createdAt,
    completedAt,
    leadTimeMs,
    cycleTimeMs,
    ...(firstActiveAt ? { firstActiveAt } : {}),
  };
}
