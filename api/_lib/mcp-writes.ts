/**
 * Card writes for the hosted MCP server. Each one applies at once and returns
 * what changed plus an undo_token.
 *
 * Why there is no confirm step: the old flow had the same caller propose a
 * change and then confirm it, so the second call protected nothing and cost a
 * round trip. What makes acting at once safe is that every write here can be
 * reversed. Before a card is changed its full JSON is saved in a write record,
 * and focusboard_undo puts it back only if nothing else has touched the card.
 * If that record cannot be saved, the card is not changed. Adding a card has
 * nothing to save first, so an add goes ahead and says undo is unavailable.
 *
 * Rules every write follows:
 *   - The version check stays. A write names the version it read, and the
 *     database refuses it if the card moved on (STALE_STATE).
 *   - Repeating a call is safe. Most writes set a value, so a second call
 *     finds it set and changes nothing: a move to the column a card is already
 *     in, a tick on a ticked item. Three writes add something instead (a new
 *     card, text on the end of the notes, checklist items). For those, the
 *     same call again inside RETRY_WINDOW_MS is taken for a retry and adds
 *     nothing; after that it adds again.
 *   - Nothing is deleted. Archive sets the same archivedAt the web app sets.
 *     Undoing an add archives the new card.
 */

import { createHash, randomUUID } from "crypto";
import type { Card, ChecklistItem, Column } from "../../src/app/types.js";
import {
  loadBoard,
  compactCard,
  projectionContext,
  dateKeyOf,
  matchTags,
  sameJson,
  stableJson,
  tagChoices,
  tagList,
  type BoardData,
} from "./board.js";
import {
  addCardRow,
  dropWriteRecord,
  findWriteRecord,
  markRecordUndone,
  mutateCardRow,
  readCardRow,
  recentWrites,
  recordSecret,
  replaceCardRow,
  saveWriteRecord,
  STATELESS_CONFIRM_TOKEN,
  UNDO_TOKEN_PREFIX,
  UNDO_TTL_SECONDS,
  updateWriteRecord,
  type RecordedCard,
  type SavedRecord,
} from "./mcp-store.js";
import { BATCH_MOVE_MAX, NOTES_MAX_LENGTH } from "./constants.js";

export const TITLE_MAX_LENGTH = 300;
export const BLOCKED_REASON_MAX_LENGTH = 500;
export const ARCHIVE_MAX = 20;
export const CHECKLIST_ITEM_MAX_LENGTH = 500;
export const CHECKLIST_MAX_ITEMS = 200;
export const CHECKLIST_BATCH_MAX = 20;
/**
 * How long an identical add (a card, appended notes, checklist items) is taken
 * for a retry of the first call and not a second request.
 */
export const RETRY_WINDOW_MS = 120_000;
/** How many earlier cards with the same details an add looks past before it takes a random id. */
const ADD_ID_CHAIN = 1000;
/** The older name, kept for callers that import it. */
export const ADD_RETRY_WINDOW_MS = RETRY_WINDOW_MS;

type Args = Record<string, unknown>;
type Body = Record<string, unknown>;

/** A failure the caller can act on. The dispatcher turns it into an error result. */
export class ToolFailure extends Error {
  constructor(
    public code: string,
    message: string,
    public hint?: string
  ) {
    super(message);
  }
}

// ── Shared helpers ─────────────────────────────────────────────────────────────

export async function requireBoard(userId: string): Promise<BoardData> {
  const board = await loadBoard(userId);
  if (!board) {
    throw new ToolFailure("NOT_FOUND", "No board found for this user", "Open the web app once to create your board");
  }
  return board;
}

function columnList(board: BoardData): string {
  return [...board.columns]
    .sort((a, b) => a.order - b.order)
    .map((col) => (col.title && col.title !== col.id ? `${col.id} (${col.title})` : col.id))
    .join(", ");
}

/** Find a column by id, or by its title when exactly one column has it. */
export function resolveColumn(board: BoardData, value: unknown, label = "column"): Column {
  if (typeof value !== "string" || !value.trim()) {
    throw new ToolFailure("VALIDATION", `${label} is required`, `Valid columns: ${columnList(board)}`);
  }
  const wanted = value.trim();
  const byId = board.columns.find((col) => col.id === wanted);
  if (byId) return byId;
  const byTitle = board.columns.filter((col) => (col.title ?? "").toLowerCase() === wanted.toLowerCase());
  if (byTitle.length === 1) return byTitle[0]!;
  throw new ToolFailure("VALIDATION", `Unknown column "${wanted}"`, `Valid columns: ${columnList(board)}`);
}

function columnTitle(board: BoardData, id: string): string {
  return board.columns.find((col) => col.id === id)?.title ?? id;
}

/**
 * Map tag names to the board's tag ids. An unknown name is an error, never
 * dropped.
 *
 * Two tags can share a name: the default board has a priority tag and an
 * effort tag both called Medium. A lookup by name alone then picked whichever
 * came last, so "Medium" always stored the effort tag and the priority tag
 * could not be set at all. A name that several tags share, in any letter case,
 * is refused with "id:<tag id>" for each, which is how a caller picks one.
 *
 * `removable` is for removal: a shared name means the tag of that name among
 * these ids. It is refused only when they hold more than one of them.
 */
export function tagIds(board: BoardData, names: unknown, label = "tags", removable?: string[]): string[] {
  if (!Array.isArray(names)) throw new ToolFailure("VALIDATION", `${label} must be an array of tag names`);
  const tags = board.state.tags ?? [];
  const ids: string[] = [];
  for (const name of names) {
    if (typeof name !== "string") throw new ToolFailure("VALIDATION", `${label} must be an array of tag names`);
    const wanted = name.trim();
    let matches = matchTags(tags, wanted);
    if (matches.length > 1 && removable) {
      matches = matches.filter((t) => removable.includes(t.id));
      if (matches.length === 0) continue; // none of them is there to remove: already done
    }
    if (matches.length > 1) {
      throw new ToolFailure(
        "VALIDATION",
        `${matches.length} tags are named "${wanted}"`,
        `Pass the one you mean by its id, as written here: ${tagChoices(matches, board.state.tagCategories)}. Nothing was changed.`
      );
    }
    const match = matches[0];
    if (!match) {
      throw new ToolFailure(
        "VALIDATION",
        `Unknown tag "${name}"`,
        `Existing tags: ${tagList(tags)}. Tags are created in the web app.`
      );
    }
    if (!ids.includes(match.id)) ids.push(match.id);
  }
  return ids;
}

function cleanTitle(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ToolFailure("VALIDATION", "title must be a non-empty string");
  }
  const title = value.trim();
  if (title.length > TITLE_MAX_LENGTH) {
    throw new ToolFailure("VALIDATION", `title must be ${TITLE_MAX_LENGTH} characters or fewer (got ${title.length})`);
  }
  return title;
}

function cleanNotes(value: string, label = "notes"): string {
  if (value.length > NOTES_MAX_LENGTH) {
    throw new ToolFailure(
      "VALIDATION",
      `${label} must be ${NOTES_MAX_LENGTH} characters or fewer (got ${value.length})`,
      "Shorten it. Nothing was changed."
    );
  }
  return value;
}

/** A due date must start with a real calendar date. The string is stored as given. */
function cleanDueDate(value: unknown): string {
  const key = dateKeyOf(value);
  const parsed = key ? new Date(`${key}T00:00:00.000Z`) : null;
  if (!key || !parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== key) {
    throw new ToolFailure("VALIDATION", "due_date must be a real date as YYYY-MM-DD");
  }
  return value as string;
}

function cleanSwimlane(value: unknown): "work" | "personal" {
  if (value !== "work" && value !== "personal") {
    throw new ToolFailure("VALIDATION", `Unknown swimlane "${String(value)}"`, "Use work or personal");
  }
  return value;
}

function cardIdArg(value: unknown, label = "card_id"): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ToolFailure("VALIDATION", `${label} is required`, "Use an id from focusboard_cards or focusboard_search");
  }
  return value.trim();
}

function findCard(board: BoardData, cardId: string): Card {
  const card = board.cards.find((c) => c.id === cardId);
  if (!card) {
    throw new ToolFailure("NOT_FOUND", `Card "${cardId}" not found`, "Use an id from focusboard_cards or focusboard_search");
  }
  return card;
}

function versionOf(board: BoardData, cardId: string): number {
  const version = board.versions.get(cardId);
  if (typeof version !== "number" || !Number.isFinite(version)) {
    throw new ToolFailure("INTERNAL", "The card has no version to check against");
  }
  return version;
}

function quote(title: unknown): string {
  const text = typeof title === "string" ? title : "";
  return `"${text.length > 80 ? text.slice(0, 79) + "…" : text}"`;
}

function row(board: BoardData, card: Card, version: number | null, now: Date) {
  return { ...compactCard(card, projectionContext(board, now)), version };
}

/** The write record saved before a write, and the cards it covers. */
type Held = SavedRecord & { cards: RecordedCard[]; keys: WriteKeys };

/**
 * How a retry finds the first attempt. `call` names the whole call. `key` is
 * what the record is looked up by: the same as `call`, except that an addition
 * uses the text it adds, so that it is recognised beside other changes too.
 */
type WriteKeys = { call: string; key: string };

const hashOf = (value: unknown): string => createHash("sha256").update(stableJson(value)).digest("hex").slice(0, 32);

function callKeys(args: Args, key?: string): WriteKeys {
  const call = hashOf({ call: args });
  return { call, key: key ?? call };
}

/**
 * Save the cards as they are before a write changes them. Undo is what makes
 * it safe to write at once, so without this record the write does not happen.
 * Pass the record already held when a write is planned again on a fresh card.
 */
async function holdBefore(
  userId: string, op: string, cards: RecordedCard[], keys: WriteKeys, held?: Held
): Promise<Held> {
  const record = { v: 1 as const, op, call: keys.call, cards, reply: {} };
  const saved = held
    ? (await updateWriteRecord(userId, held.rowId, record, op, keys.key)) && held
    : await saveWriteRecord(userId, record, op, keys.key);
  if (!saved) {
    throw new ToolFailure(
      "INTERNAL",
      "The change was not made, because the record that lets it be undone could not be saved",
      "Nothing was changed. Try again."
    );
  }
  return { ...saved, cards, keys };
}

/** holdBefore for a bulk write: one record for every card it is about to change. */
async function holdAll(
  userId: string, op: string, board: BoardData, cards: Card[], keys: WriteKeys
): Promise<Held | undefined> {
  if (cards.length === 0) return undefined;
  return holdBefore(
    userId, op, cards.map((card) => ({ id: card.id, before: card, afterVersion: versionOf(board, card.id) + 1 })), keys
  );
}

/**
 * The cards of an identical call that was applied inside the retry window, when
 * they still stand exactly as that call left them. A caller whose first reply
 * was lost never saw its undo token, so the retry is given one for these cards.
 * Only a completed record counts: it is the proof that the write landed.
 */
async function earlierWrite(
  userId: string,
  op: string,
  keys: WriteKeys,
  versionNow: (cardId: string) => number | undefined,
  now: Date
): Promise<RecordedCard[]> {
  try {
    const records = await recentWrites(userId, op, keys.key, new Date(now.getTime() - RETRY_WINDOW_MS).toISOString());
    const match = records.find(
      (r) =>
        r.call === keys.call && r.reply.summary !== undefined &&
        r.cards.length > 0 && r.cards.every((c) => versionNow(c.id) === c.afterVersion)
    );
    return match?.cards ?? [];
  } catch {
    return []; // Nothing was changed, so the reply is still right without a token.
  }
}

/**
 * Complete the write record and build the reply. The reply keeps confirm_token,
 * expires_in_seconds, preview and hint at the top level, where callers of the
 * old propose-then-confirm flow read them.
 */
async function finish(
  userId: string,
  op: string,
  summary: string,
  changed: boolean,
  cards: RecordedCard[],
  data: Body,
  held?: Held
): Promise<Body> {
  const reply: Body = { summary, changed, ...data };
  const base: Body = { ok: true, status: "applied", ...reply };

  if (cards.length === 0) {
    if (held) await dropWriteRecord(userId, held.rowId);
    return {
      ...base,
      undo_token: null,
      confirm_token: STATELESS_CONFIRM_TOKEN,
      expires_in_seconds: UNDO_TTL_SECONDS,
      preview: summary,
      hint: "Nothing changed, so there is nothing to undo or confirm.",
    };
  }

  const record = { v: 1 as const, op, ...(held ? { call: held.keys.call } : {}), cards, reply };
  let tokens: SavedRecord | null;
  if (held) {
    // If this fails, the record as first saved still undoes the write, unless
    // it also covers cards that were not changed: undoing those could replace
    // the edit another device made to them.
    const completed = await updateWriteRecord(userId, held.rowId, record, summary, held.keys.key);
    tokens = completed || held.cards.length === cards.length ? held : null;
  } else {
    tokens = await saveWriteRecord(userId, record, summary);
  }
  if (!tokens) {
    return {
      ...base,
      undo_token: null,
      undo_unavailable: "The change was applied, but its undo record could not be stored.",
      confirm_token: STATELESS_CONFIRM_TOKEN,
      expires_in_seconds: UNDO_TTL_SECONDS,
      preview: summary,
      hint: "Applied. Undo is not available for this change; reverse it by hand if needed.",
    };
  }
  return {
    ...base,
    undo_token: tokens.undoToken,
    confirm_token: tokens.confirmToken,
    expires_in_seconds: UNDO_TTL_SECONDS,
    preview: summary,
    hint: changed
      ? "Applied. There is nothing to confirm. To reverse it, call focusboard_undo with undo_token."
      : "Already applied by an earlier call. To reverse that one, call focusboard_undo with undo_token.",
  };
}

/**
 * A failed database call does not say whether the change landed first, so the
 * hint does not claim either way.
 */
const WRITE_FAILED_HINT = "The change may not have been applied. Read the card to check before trying again.";

type Plan =
  | { kind: "noop"; summary: string; repeat?: string; retryKey?: string }
  | { kind: "merge"; patch: Record<string, unknown>; moveTo?: string; summary: string; retryKey?: string }
  | { kind: "replace"; next: Card; summary: string };

type Applied = {
  board: BoardData;
  card: Card;
  version: number;
  summary: string;
  changed: boolean;
  /** The cards undo covers: those this call changed, or those its first attempt did. */
  recorded: RecordedCard[];
  /** Set when nothing was written because the call repeats a recent one. Says how to do it again on purpose. */
  repeat?: string;
  held?: Held;
};

/** The reply fields that mark a call recognised as a retry. */
function repeatFields(applied: Applied): Body {
  return applied.repeat ? { deduplicated: true, note: applied.repeat } : {};
}

/** A short key for "this text was added to this card". */
function additionKey(cardId: string, added: unknown): string {
  return hashOf({ cardId, added });
}

/**
 * True when the same addition was made inside the retry window, whatever was
 * written to the card since. `landed` compares the card now with the card as it
 * was before that addition: a record is saved before its write, so the text has
 * to be there more often than it was for the write to have happened.
 */
async function addedJustNow(
  userId: string, op: string, retryKey: string, now: Date, landed: (before: Card) => boolean
): Promise<boolean> {
  try {
    const since = new Date(now.getTime() - RETRY_WINDOW_MS).toISOString();
    const records = await recentWrites(userId, op, retryKey, since);
    return records.some((r) => r.cards[0]?.before != null && landed(r.cards[0].before));
  } catch {
    throw new ToolFailure("INTERNAL", "Could not check whether this was already added", "Nothing was changed. Try again.");
  }
}

/** How many times a paragraph (or run of paragraphs) appears in a card's notes. */
function countInNotes(notes: unknown, text: string): number {
  const all = `\n\n${typeof notes === "string" ? notes : ""}\n\n`;
  const wanted = `\n\n${text}\n\n`;
  let count = 0;
  // Neighbours share the blank line between them, so step back over it.
  for (let at = all.indexOf(wanted); at >= 0; at = all.indexOf(wanted, at + wanted.length - 2)) count += 1;
  return count;
}

function countInChecklist(checklist: unknown, text: string): number {
  return Array.isArray(checklist) ? (checklist as ChecklistItem[]).filter((item) => item.text === text).length : 0;
}

/**
 * Read a card, decide what to do, and write it behind the version check.
 *
 * The caller gave an intent ("complete this card"), not a version, so if the
 * card changes between our read and our write the plan is made again on the
 * fresh card. An assistant often sends several tool calls for one card in the
 * same moment, and each of them loses the race to the one before it, so the
 * plan is made up to APPLY_ATTEMPTS times before the write is reported as
 * STALE_STATE. Every attempt is still behind the version check.
 */
const APPLY_ATTEMPTS = 5;

async function applyToCard(
  userId: string,
  op: string,
  cardId: string,
  args: Args,
  now: Date,
  plan: (board: BoardData, card: Card) => Plan | Promise<Plan>
): Promise<Applied> {
  let held: Held | undefined;
  for (let attempt = 0; attempt < APPLY_ATTEMPTS; attempt += 1) {
    const board = await requireBoard(userId);
    const before = findCard(board, cardId);
    const version = versionOf(board, cardId);
    const decided = await plan(board, before);

    if (decided.kind === "noop") {
      if (held) await dropWriteRecord(userId, held.rowId);
      return {
        board, card: before, version, summary: decided.summary, changed: false,
        recorded: await earlierWrite(
          userId, op, callKeys(args, decided.retryKey), (id) => (id === cardId ? version : undefined), now
        ),
        ...(decided.repeat ? { repeat: decided.repeat } : {}),
      };
    }

    const keys = callKeys(args, decided.kind === "merge" ? decided.retryKey : undefined);
    held = await holdBefore(userId, op, [{ id: cardId, before, afterVersion: version + 1 }], keys, held);
    let after: Card | null = null;
    let stale = false;
    if (decided.kind === "merge") {
      const res = await mutateCardRow(userId, cardId, version, decided.patch, decided.moveTo ?? null);
      if (res.ok) after = res.card;
      else if (res.code === "STALE_STATE") stale = true;
      else if (res.code === "NOT_FOUND") {
        throw new ToolFailure("NOT_FOUND", `Card "${cardId}" not found`, "It was removed while this was being applied");
      }
      else throw new ToolFailure("INTERNAL", "Card change failed", WRITE_FAILED_HINT);
    } else {
      const res = await replaceCardRow(userId, cardId, version, decided.next);
      if (res === "ok") after = decided.next;
      else if (res === "stale") stale = true;
      else throw new ToolFailure("INTERNAL", "Card change failed", WRITE_FAILED_HINT);
    }

    if (after) {
      return {
        board,
        card: after,
        version: version + 1,
        summary: decided.summary,
        changed: true,
        recorded: held.cards,
        held,
      };
    }
    if (!stale) break;
  }
  if (held) await dropWriteRecord(userId, held.rowId);
  throw new ToolFailure(
    "STALE_STATE",
    "The card kept changing while this was being applied",
    "Nothing was changed. Read the card again and retry."
  );
}

function refuseArchived(card: Card, verb: string): void {
  if (card.archivedAt) {
    throw new ToolFailure(
      "VALIDATION",
      `${quote(card.title)} is archived, so it cannot be ${verb}`,
      "Restore it first with focusboard_restore_cards"
    );
  }
}

// ── Add ────────────────────────────────────────────────────────────────────────

function uuidFrom(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex").slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/**
 * Add a card.
 *
 * The card's id is derived from the request, not random, so a repeated call
 * cannot make a second card: the primary key (user, id) refuses the second
 * insert even when two calls race.
 *
 * With idempotency_key the id comes from the key alone, so the same key always
 * names the first card, whatever has happened to it since. The reply says so
 * when that card is no longer on the board as it was added.
 *
 * Without a key the id comes from the card's details and a counter. An
 * existing card with that id counts as this call's first attempt only while it
 * is young (RETRY_WINDOW_MS) and still what the call asked for: on the board,
 * in the same column, with the same title, swimlane, due date, tags and notes.
 * A card that has been undone, archived, completed, moved or edited is finished
 * business, so the same details again are a new request and take the next id
 * in the chain.
 *
 * The test is on the card's content and not on its version being 1. An open
 * web tab can write a new card back (a changed position is enough), and a
 * version test would then turn a plain retry into a second card.
 */
export async function addCard(userId: string, args: Args, now: Date = new Date()): Promise<Body> {
  const title = cleanTitle(args.title);
  let board = await requireBoard(userId);
  const column = resolveColumn(board, typeof args.column === "string" && args.column ? args.column : "backlog");
  const swimlane = args.swimlane == null || args.swimlane === "" ? "work" : cleanSwimlane(args.swimlane);
  const dueDate = args.due_date == null || args.due_date === "" ? undefined : cleanDueDate(args.due_date);
  const tags = args.tags == null ? [] : tagIds(board, args.tags);
  const notes = typeof args.notes === "string" && args.notes ? cleanNotes(args.notes) : undefined;
  const top = args.position === "top";
  const key = typeof args.idempotency_key === "string" && args.idempotency_key.trim() ? args.idempotency_key.trim() : null;

  const details = stableJson({ title, column: column.id, swimlane, dueDate, tags: [...tags].sort(), notes });
  const idAt = (n: number) => uuidFrom(key ? `${userId}\nkey\n${key}` : `${userId}\nauto\n${details}\n${n}`);
  const asAdded = (card: Card) =>
    !card.archivedAt &&
    stableJson({
      title: card.title,
      column: card.column,
      swimlane: card.swimlane ?? "work",
      dueDate: card.dueDate || undefined,
      tags: [...(Array.isArray(card.tags) ? card.tags : [])].sort(),
      notes: card.notes || undefined,
    }) === details;
  const nowIso = now.toISOString();

  // Each pass reads the board, picks an id and tries it. A pass is repeated
  // only when the board moved underneath it: another call took the id, or the
  // card this call was about to report changed first.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) board = await requireBoard(userId);
    const existingById = new Map(board.cards.map((c) => [c.id, c]));

    let id = idAt(0);
    let taken = existingById.has(id);
    if (!key) {
      let free = false;
      taken = false;
      for (let n = 0; n < ADD_ID_CHAIN && !free && !taken; n += 1) {
        id = idAt(n);
        const existing = existingById.get(id);
        if (!existing) {
          free = true;
          break;
        }
        const age = now.getTime() - new Date(existing.createdAt).getTime();
        taken = Number.isFinite(age) && age < RETRY_WINDOW_MS && asAdded(existing);
      }
      // Every id in the chain belongs to an older card with these details.
      // The add still has to work, so it takes a random id. Only the retry
      // check is lost, and only for a card added this many times before.
      if (!free && !taken) id = randomUUID();
    }

    if (!taken) {
      const peers = board.cards.filter(
        (c) => c.column === column.id && (c.swimlane ?? "work") === swimlane && !c.archivedAt
      );
      const order = top
        ? peers.reduce((min, c) => Math.min(min, c.order ?? 0), 0) - 1
        : peers.reduce((max, c) => Math.max(max, c.order ?? 0), 0) + 1;
      const card: Record<string, unknown> = {
        id,
        column: column.id,
        swimlane,
        title,
        order,
        ...(notes ? { notes } : {}),
        ...(dueDate ? { dueDate } : {}),
        ...(tags.length ? { tags } : {}),
        checklist: [],
        createdAt: nowIso,
        updatedAt: nowIso,
        ...(column.isTerminal ? { completedAt: nowIso } : {}),
        columnHistory: [{ from: null, to: column.id, at: nowIso }],
      };

      const result = await addCardRow(userId, card);
      if (result === "ok") {
        const summary = `Added ${quote(title)} to ${column.title} (${swimlane})`;
        return finish(userId, "add_card", summary, true, [{ id, before: null, afterVersion: 1 }], {
          card: row(board, card as unknown as Card, 1, now),
        });
      }
      if (result === "no_board") {
        throw new ToolFailure("NOT_FOUND", "No board found for this user", "Open the web app once to create your board");
      }
      if (result !== "duplicate") {
        throw new ToolFailure("INTERNAL", "Card create failed", "Calling again with the same details is safe: it will not add a second card.");
      }
      // Another call with the same id won the insert between our read and ours.
      // Without a key, look at the board again: that card decides what this is.
      if (!key) continue;
    }

    const current = await readCardRow(userId, id);
    if (!current) throw new ToolFailure("INTERNAL", "Card create failed", "Try again.");

    if (key) {
      // A key names its card whatever this call's other arguments say, so the
      // column is not compared here. Undo is offered only while the card is
      // exactly as it was created.
      const untouched = current.version === 1 && !current.card.archivedAt;
      const isDone = (columnId: unknown) => board.columns.some((col) => col.id === columnId && col.isTerminal);
      const firstColumn = Array.isArray(current.card.columnHistory) ? current.card.columnHistory[0]?.to : undefined;
      const state = untouched
        ? null
        : current.card.archivedAt
          ? "archived"
          : isDone(current.card.column) && firstColumn !== undefined && !isDone(firstColumn)
            ? "done"
            : "changed";
      const said =
        state === "archived"
          ? " and has since been archived, so it is not on the board"
          : state === "done"
            ? " and has since been marked done"
            : state === "changed"
              ? " and has been changed since"
              : "";
      const reply = await finish(
        userId,
        "add_card",
        `${quote(current.card.title)} was already added with this idempotency_key${said}. No card was added.`,
        false,
        untouched ? [{ id, before: null, afterVersion: 1 }] : [],
        {
          deduplicated: true,
          card: row(board, current.card, current.version, now),
          ...(state ? { card_state: state } : {}),
        }
      );
      if (!state) return reply;
      return {
        ...reply,
        hint:
          (state === "archived"
            ? "To bring that card back, call focusboard_restore_cards with its id. "
            : "Read the card with focusboard_get_card to see how it stands. ") +
          "To add a new card with these details, call again with a different idempotency_key or with none.",
      };
    }

    // No key. The card was as added when the board was read; if it changed in
    // the moment since, choose again so the caller is not told a card that has
    // left the board was "added".
    if (!asAdded(current.card)) continue;
    // Undo archives the card only while it is at the version the add left.
    const undoable = current.version === 1;
    return finish(
      userId,
      "add_card",
      `${quote(current.card.title)} was added moments ago by an identical call. No second card was created.`,
      false,
      undoable ? [{ id, before: null, afterVersion: 1 }] : [],
      {
        deduplicated: true,
        card: row(board, current.card, current.version, now),
        note:
          "To add another card with the same details on purpose, pass a new idempotency_key." +
          (undoable ? "" : " The card has been touched since it was added, so to remove it use focusboard_archive_cards."),
      }
    );
  }
  throw new ToolFailure(
    "INTERNAL",
    "Card create failed",
    "The board kept changing. Calling again with the same details is safe: it will not add a second card."
  );
}

// ── Move, complete, update ─────────────────────────────────────────────────────

export async function moveCard(userId: string, args: Args, now: Date = new Date()): Promise<Body> {
  const cardId = cardIdArg(args.card_id);
  const applied = await applyToCard(userId, "move_card", cardId, args, now, (board, card) => {
    const target = resolveColumn(board, args.column);
    refuseArchived(card, "moved");
    if (card.column === target.id) {
      return { kind: "noop", summary: `${quote(card.title)} is already in ${target.title}` };
    }
    return {
      kind: "merge",
      patch: target.isTerminal ? { completedAt: now.toISOString() } : {},
      moveTo: target.id,
      summary: `Moved ${quote(card.title)} from ${columnTitle(board, card.column)} to ${target.title}`,
    };
  });
  return finish(userId, "move_card", applied.summary, applied.changed, applied.recorded, {
    card: row(applied.board, applied.card, applied.version, now),
  }, applied.held);
}

export async function completeCard(userId: string, args: Args, now: Date = new Date()): Promise<Body> {
  const cardId = cardIdArg(args.card_id);
  const applied = await applyToCard(userId, "done_card", cardId, args, now, (board, card) => {
    const terminal = board.columns.filter((col) => col.isTerminal).sort((a, b) => a.order - b.order);
    if (terminal.length === 0) {
      throw new ToolFailure("VALIDATION", "The board has no terminal (done) column");
    }
    refuseArchived(card, "completed");
    if (terminal.some((col) => col.id === card.column)) {
      return { kind: "noop", summary: `${quote(card.title)} is already done` };
    }
    return {
      kind: "merge",
      patch: { completedAt: now.toISOString() },
      moveTo: terminal[0]!.id,
      summary: `Completed ${quote(card.title)} (moved from ${columnTitle(board, card.column)} to ${terminal[0]!.title})`,
    };
  });
  return finish(userId, "done_card", applied.summary, applied.changed, applied.recorded, {
    card: row(applied.board, applied.card, applied.version, now),
  }, applied.held);
}

const UPDATE_FIELDS = [
  "title", "notes", "append_notes", "due_date", "tags", "add_tags", "remove_tags", "blocked_reason", "swimlane",
] as const;

export async function updateCard(userId: string, args: Args, now: Date = new Date()): Promise<Body> {
  const cardId = cardIdArg(args.card_id);
  if (!UPDATE_FIELDS.some((field) => args[field] !== undefined)) {
    throw new ToolFailure("VALIDATION", "Nothing to update", `Provide one of: ${UPDATE_FIELDS.join(", ")}`);
  }
  if (args.notes !== undefined && args.append_notes !== undefined) {
    throw new ToolFailure("VALIDATION", "Pass notes (replace) or append_notes (add to the end), not both");
  }
  if (args.tags !== undefined && (args.add_tags !== undefined || args.remove_tags !== undefined)) {
    throw new ToolFailure("VALIDATION", "Pass tags (replace the set) or add_tags and remove_tags, not both");
  }

  const applied = await applyToCard(userId, "update_card", cardId, args, now, async (board, card) => {
    const patch: Record<string, unknown> = {};
    const changes: string[] = [];
    let repeatedAppend = false;
    let appendKey: string | undefined;

    if (args.title !== undefined) {
      const title = cleanTitle(args.title);
      if (title !== card.title) {
        patch.title = title;
        changes.push(`title is now ${quote(title)}`);
      }
    }

    const oldNotes = typeof card.notes === "string" ? card.notes : "";
    if (args.notes !== undefined) {
      if (args.notes !== null && typeof args.notes !== "string") {
        throw new ToolFailure("VALIDATION", "notes must be a string or null");
      }
      const next = args.notes === null ? "" : cleanNotes(args.notes);
      if (next !== oldNotes) {
        patch.notes = next === "" ? null : next;
        changes.push(next === "" ? "notes cleared" : `notes replaced (${oldNotes.length} to ${next.length} characters)`);
      }
    }
    if (args.append_notes !== undefined) {
      if (typeof args.append_notes !== "string" || !args.append_notes.trim()) {
        throw new ToolFailure("VALIDATION", "append_notes must be a non-empty string");
      }
      // An append adds each time it runs, so a retry would write the paragraph
      // twice. When the text is already in the notes, the write records say
      // whether this same call put it there moments ago. Words that were there
      // before, or that someone typed, do not make this call a retry. The check
      // sits behind the version check: a call that loses a race plans again on
      // the fresh card and finds the paragraph already there.
      const text = args.append_notes;
      const inNotes = countInNotes(oldNotes, text);
      appendKey = additionKey(cardId, text);
      if (
        args.allow_repeat !== true && inNotes > 0 &&
        (await addedJustNow(userId, "update_card", appendKey, now, (before) => inNotes > countInNotes(before.notes, text)))
      ) {
        repeatedAppend = true;
      } else {
        const next = oldNotes ? `${oldNotes}\n\n${args.append_notes}` : args.append_notes;
        if (next.length > NOTES_MAX_LENGTH) {
          throw new ToolFailure(
            "VALIDATION",
            `append_notes would take the notes to ${next.length} characters; the limit is ${NOTES_MAX_LENGTH}`,
            "Nothing was changed. Shorten the addition or tidy the existing notes first."
          );
        }
        patch.notes = next;
        changes.push(`notes extended by ${args.append_notes.length} characters`);
      }
    }

    if (args.due_date !== undefined) {
      const next = args.due_date === null || args.due_date === "" ? null : cleanDueDate(args.due_date);
      const old = typeof card.dueDate === "string" && card.dueDate ? card.dueDate : null;
      if (next !== old) {
        patch.dueDate = next;
        changes.push(next === null ? "due date cleared" : `due date ${dateKeyOf(old) ?? "none"} to ${dateKeyOf(next)}`);
      }
    }

    if (args.blocked_reason !== undefined) {
      if (args.blocked_reason !== null && typeof args.blocked_reason !== "string") {
        throw new ToolFailure("VALIDATION", "blocked_reason must be a string or null");
      }
      const next = args.blocked_reason === null || args.blocked_reason === "" ? null : args.blocked_reason;
      if (next !== null && next.length > BLOCKED_REASON_MAX_LENGTH) {
        throw new ToolFailure("VALIDATION", `blocked_reason must be ${BLOCKED_REASON_MAX_LENGTH} characters or fewer`);
      }
      const old = typeof card.blockedReason === "string" && card.blockedReason ? card.blockedReason : null;
      if (next !== old) {
        patch.blockedReason = next;
        changes.push(next === null ? "blocked reason cleared" : "blocked reason set");
      }
    }

    const oldTags = Array.isArray(card.tags) ? card.tags : [];
    let nextTags: string[] | null = null;
    if (args.tags !== undefined) nextTags = tagIds(board, args.tags);
    if (args.add_tags !== undefined || args.remove_tags !== undefined) {
      const add = args.add_tags === undefined ? [] : tagIds(board, args.add_tags, "add_tags");
      // A shared name in remove_tags never means the tag this call adds. Without
      // that, a swap sent again finds the added tag on the card and reads the
      // name as that one.
      const removable = oldTags.filter((id) => !add.includes(id));
      const remove = args.remove_tags === undefined ? [] : tagIds(board, args.remove_tags, "remove_tags", removable);
      const both = add.filter((id) => remove.includes(id));
      if (both.length > 0) throw new ToolFailure("VALIDATION", "The same tag is in add_tags and remove_tags");
      nextTags = [...oldTags.filter((id) => !remove.includes(id)), ...add.filter((id) => !oldTags.includes(id))];
    }
    if (nextTags && !sameJson(nextTags, oldTags)) {
      patch.tags = nextTags;
      const names = projectionContext(board, now).resolveTags(nextTags);
      changes.push(`tags are now ${names.length ? names.join(", ") : "(none)"}`);
    }

    if (args.swimlane !== undefined) {
      const next = cleanSwimlane(args.swimlane);
      if (next !== (card.swimlane ?? "work")) {
        patch.swimlane = next;
        changes.push(`swimlane is now ${next}`);
      }
    }

    if (Object.keys(patch).length === 0) {
      if (repeatedAppend) {
        return {
          kind: "noop",
          summary:
            `The notes on ${quote(card.title)} already end with that text or had it appended moments ago, ` +
            "so this call was taken for a retry. Nothing was appended.",
          repeat: "To append the same text again on purpose, pass allow_repeat: true.",
          retryKey: appendKey,
        };
      }
      return { kind: "noop", summary: `${quote(card.title)} already has those values` };
    }
    if (repeatedAppend) changes.push("notes already have that text (not appended again)");
    return {
      kind: "merge",
      patch,
      summary: `Updated ${quote(card.title)}: ${changes.join("; ")}`,
      ...(appendKey && !repeatedAppend ? { retryKey: appendKey } : {}),
    };
  });

  return finish(userId, "update_card", applied.summary, applied.changed, applied.recorded, {
    ...repeatFields(applied),
    card: row(applied.board, applied.card, applied.version, now),
  }, applied.held);
}

// ── Bulk: move, archive, restore ───────────────────────────────────────────────

type BulkResult = {
  id: string;
  title: string;
  ok: boolean;
  changed: boolean;
  to?: string;
  version?: number | null;
  error?: string;
};

function idList(args: Args, max: number): string[] {
  const raw = Array.isArray(args.card_ids) ? args.card_ids : args.card_id !== undefined ? [args.card_id] : null;
  if (!raw || raw.length === 0) {
    throw new ToolFailure("VALIDATION", "card_ids is required (a non-empty array of card ids)");
  }
  if (raw.length > max) {
    throw new ToolFailure("VALIDATION", `Too many cards (${raw.length})`, `At most ${max} per call. Split the list and call again.`);
  }
  const ids = raw.map((value, i) => cardIdArg(value, `card_ids[${i}]`));
  if (new Set(ids).size !== ids.length) {
    throw new ToolFailure("VALIDATION", "Duplicate card ids", "Each card may appear once");
  }
  return ids;
}

function failureCode(code: "NOT_FOUND" | "STALE_STATE" | "INTERNAL"): string {
  return code;
}

/**
 * Move up to BATCH_MOVE_MAX cards. The whole plan is checked before anything is
 * written. The moves then run one card at a time, each behind its own version
 * check, and one card's failure does not stop the rest: the result lists every
 * card, and the undo record covers only the cards that moved.
 */
export async function moveCards(userId: string, args: Args, now: Date = new Date()): Promise<Body> {
  if (!Array.isArray(args.moves) || args.moves.length === 0) {
    throw new ToolFailure("VALIDATION", "moves is required (a non-empty array)", `Provide 1 to ${BATCH_MOVE_MAX} moves: [{ card_id, column }]`);
  }
  if (args.moves.length > BATCH_MOVE_MAX) {
    throw new ToolFailure("VALIDATION", `Too many moves (${args.moves.length})`, `At most ${BATCH_MOVE_MAX} per call. Split the list and call again.`);
  }
  const board = await requireBoard(userId);
  const plan = args.moves.map((raw, i) => {
    const move = (raw ?? {}) as { card_id?: unknown; id?: unknown; column?: unknown; to?: unknown };
    const card = findCard(board, cardIdArg(move.card_id ?? move.id, `moves[${i}].card_id`));
    const target = resolveColumn(board, move.column ?? move.to, `moves[${i}].column`);
    refuseArchived(card, "moved");
    return { card, target };
  });
  if (new Set(plan.map((p) => p.card.id)).size !== plan.length) {
    throw new ToolFailure("VALIDATION", "Duplicate card ids in the batch", "Each card may appear once");
  }

  const results: BulkResult[] = [];
  const recorded: RecordedCard[] = [];
  const keys = callKeys(args);
  const held = await holdAll(
    userId, "move_cards", board, plan.filter((p) => p.card.column !== p.target.id).map((p) => p.card), keys
  );
  for (const { card, target } of plan) {
    if (card.column === target.id) {
      results.push({ id: card.id, title: card.title, to: target.id, ok: true, changed: false, version: versionOf(board, card.id) });
      continue;
    }
    const version = versionOf(board, card.id);
    const res = await mutateCardRow(
      userId, card.id, version, target.isTerminal ? { completedAt: now.toISOString() } : {}, target.id
    );
    if (res.ok) {
      recorded.push({ id: card.id, before: card, afterVersion: version + 1 });
      results.push({ id: card.id, title: card.title, to: target.id, ok: true, changed: true, version: version + 1 });
    } else {
      results.push({ id: card.id, title: card.title, to: target.id, ok: false, changed: false, error: failureCode(res.code) });
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  const summary =
    `Moved ${recorded.length} of ${plan.length} card${plan.length === 1 ? "" : "s"}` +
    (failed ? `; ${failed} failed (see results)` : "") +
    (results.some((r) => r.ok && !r.changed) ? "; some were already in place" : "");
  const undoable = held ? recorded : await earlierWrite(userId, "move_cards", keys, (id) => board.versions.get(id), now);
  return finish(userId, "move_cards", summary, recorded.length > 0, undoable, {
    total: plan.length,
    moved: recorded.length,
    failed,
    results,
  }, held);
}

/**
 * Archive up to ARCHIVE_MAX cards. This is the web app's archive: archivedAt is
 * set, the card leaves the board and stays in the archive, and nothing is
 * deleted.
 */
export async function archiveCards(userId: string, args: Args, now: Date = new Date()): Promise<Body> {
  const ids = idList(args, ARCHIVE_MAX);
  const board = await requireBoard(userId);
  const cards = ids.map((id) => findCard(board, id));

  const results: BulkResult[] = [];
  const recorded: RecordedCard[] = [];
  const keys = callKeys(args);
  const held = await holdAll(userId, "archive_cards", board, cards.filter((card) => !card.archivedAt), keys);
  for (const card of cards) {
    const version = versionOf(board, card.id);
    if (card.archivedAt) {
      results.push({ id: card.id, title: card.title, ok: true, changed: false, version });
      continue;
    }
    const res = await mutateCardRow(userId, card.id, version, { archivedAt: now.toISOString() });
    if (res.ok) {
      recorded.push({ id: card.id, before: card, afterVersion: version + 1 });
      results.push({ id: card.id, title: card.title, ok: true, changed: true, version: version + 1 });
    } else {
      results.push({ id: card.id, title: card.title, ok: false, changed: false, error: failureCode(res.code) });
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  const summary =
    `Archived ${recorded.length} of ${cards.length} card${cards.length === 1 ? "" : "s"}` +
    (failed ? `; ${failed} failed (see results)` : "") +
    ". Archived cards are kept and can be restored.";
  const undoable = held ? recorded : await earlierWrite(userId, "archive_cards", keys, (id) => board.versions.get(id), now);
  return finish(userId, "archive_cards", summary, recorded.length > 0, undoable, {
    total: cards.length,
    archived: recorded.length,
    failed,
    results,
  }, held);
}

/**
 * Restore up to ARCHIVE_MAX archived cards to the board, as the web app does:
 * archivedAt is removed, the card goes to the top of its column, and a card
 * restored to a column that is not a done column loses its completedAt. A card
 * that was not done and is restored into a done column is completed now, as a
 * move into that column would do.
 */
export async function restoreCards(userId: string, args: Args, now: Date = new Date()): Promise<Body> {
  const ids = idList(args, ARCHIVE_MAX);
  const board = await requireBoard(userId);
  const cards = ids.map((id) => findCard(board, id));
  const wanted = args.column == null || args.column === "" ? null : resolveColumn(board, args.column);

  const plan = cards.map((card) => {
    const target = wanted ?? board.columns.find((col) => col.id === card.column) ?? null;
    if (!target && card.archivedAt) {
      throw new ToolFailure(
        "VALIDATION",
        `${quote(card.title)} was in a column that no longer exists`,
        `Pass column to say where restored cards should go. Valid columns: ${columnList(board)}`
      );
    }
    return { card, target };
  });

  const nowIso = now.toISOString();
  // Lowest order seen so far per column and swimlane, so several cards restored
  // to one column each land above the last.
  const tops = new Map<string, number>();
  const topOf = (columnId: string, swimlane: string): number => {
    const slot = `${columnId}\n${swimlane}`;
    const known = tops.get(slot);
    const min =
      known ??
      board.cards
        .filter((c) => c.column === columnId && (c.swimlane ?? "work") === swimlane && !c.archivedAt)
        .reduce((lowest, c) => Math.min(lowest, c.order ?? 0), 0);
    tops.set(slot, min - 1);
    return min - 1;
  };

  const results: BulkResult[] = [];
  const recorded: RecordedCard[] = [];
  const keys = callKeys(args);
  const held = await holdAll(
    userId, "restore_cards", board, plan.filter((p) => p.card.archivedAt && p.target).map((p) => p.card), keys
  );
  for (const { card, target } of plan) {
    const version = versionOf(board, card.id);
    if (!card.archivedAt || !target) {
      results.push({ id: card.id, title: card.title, ok: true, changed: false, version });
      continue;
    }
    const next: Record<string, unknown> = { ...card };
    delete next.archivedAt;
    if (!target.isTerminal) delete next.completedAt;
    else if (!board.columns.some((col) => col.id === card.column && col.isTerminal)) next.completedAt = nowIso;
    next.column = target.id;
    next.order = topOf(target.id, card.swimlane ?? "work");
    next.updatedAt = nowIso;
    next.columnHistory = [
      ...(Array.isArray(card.columnHistory) ? card.columnHistory : []),
      { from: null, to: target.id, at: nowIso },
    ];

    const res = await replaceCardRow(userId, card.id, version, next as unknown as Card);
    if (res === "ok") {
      recorded.push({ id: card.id, before: card, afterVersion: version + 1 });
      results.push({ id: card.id, title: card.title, to: target.id, ok: true, changed: true, version: version + 1 });
    } else {
      results.push({
        id: card.id, title: card.title, to: target.id, ok: false, changed: false,
        error: res === "stale" ? "STALE_STATE" : "INTERNAL",
      });
    }
  }

  const failed = results.filter((r) => !r.ok).length;
  const summary =
    `Restored ${recorded.length} of ${cards.length} card${cards.length === 1 ? "" : "s"}` +
    (failed ? `; ${failed} failed (see results)` : "") +
    (results.some((r) => r.ok && !r.changed) ? "; some were not archived" : "");
  const undoable = held ? recorded : await earlierWrite(userId, "restore_cards", keys, (id) => board.versions.get(id), now);
  return finish(userId, "restore_cards", summary, recorded.length > 0, undoable, {
    total: cards.length,
    restored: recorded.length,
    failed,
    results,
  }, held);
}

// ── Checklist ──────────────────────────────────────────────────────────────────

function stringList(args: Args, plural: string, single: string, max: number): string[] | null {
  const raw = Array.isArray(args[plural]) ? (args[plural] as unknown[]) : args[single] !== undefined ? [args[single]] : null;
  if (!raw) return null;
  if (raw.length === 0 || raw.length > max) {
    throw new ToolFailure("VALIDATION", `${plural} must hold 1 to ${max} entries`);
  }
  return raw.map((value) => {
    if (typeof value !== "string" || !value.trim()) {
      throw new ToolFailure("VALIDATION", `${plural} must be non-empty strings`);
    }
    return value.trim();
  });
}

/** Room for the item list in an error hint. A checklist can hold 200 items. */
const CHECKLIST_HINT_CHARS = 1500;
/** Room for checklist items in a write reply. The same budget as one focusboard_get_card slice. */
const CHECKLIST_REPLY_BYTES = 6000;

function checklistHint(list: ChecklistItem[]): string {
  if (list.length === 0) return "The card has no checklist items.";
  const parts: string[] = [];
  let used = 0;
  for (const item of list) {
    const part = `${item.id} ${item.done ? "[x]" : "[ ]"} ${quote(item.text)}`;
    if (parts.length > 0 && used + part.length > CHECKLIST_HINT_CHARS) break;
    parts.push(part);
    used += part.length + 2;
  }
  const left = list.length - parts.length;
  return (
    "Items: " + parts.join("; ") +
    (left > 0 ? `; and ${left} more. Read them all, with their ids, with focusboard_get_card.` : "")
  );
}

/**
 * The checklist part of a write reply. A checklist that fits the budget comes
 * back whole. A longer one (it can reach 100 KB) comes back as the items this
 * call added or changed, with the totals, and the rest is read a slice at a
 * time with focusboard_get_card.
 */
function checklistReply(list: ChecklistItem[], before: ChecklistItem[] | null): Body {
  const slim = (i: ChecklistItem) => ({ id: i.id, text: i.text, done: Boolean(i.done) });
  const progress = `${list.filter((i) => i.done).length}/${list.length}`;
  const all = list.map(slim);
  if (Buffer.byteLength(JSON.stringify(all), "utf8") <= CHECKLIST_REPLY_BYTES) {
    return { checklist: all, progress };
  }
  const was = new Map((before ?? list).map((i) => [i.id, Boolean(i.done)]));
  const changed = list.filter((i) => !was.has(i.id) || was.get(i.id) !== Boolean(i.done)).map(slim);
  const kept = new Set(list.map((i) => i.id));
  const removed = (before ?? list).filter((i) => !kept.has(i.id)).length;
  const shown: typeof changed = [];
  let bytes = 0;
  for (const item of changed) {
    const size = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    if (bytes + size > CHECKLIST_REPLY_BYTES) break;
    shown.push(item);
    bytes += size;
  }
  return {
    checklist: shown,
    progress,
    checklistTotal: list.length,
    checklistChanged: changed.length,
    ...(removed > 0 ? { checklistRemoved: removed } : {}),
    more:
      "The checklist is too long to return whole, so checklist holds only the items this call added or changed. " +
      "Read the rest, with their ids, with focusboard_get_card.",
  };
}

export async function editChecklist(userId: string, args: Args, now: Date = new Date()): Promise<Body> {
  const cardId = cardIdArg(args.card_id);
  const action = args.action;
  if (action !== "add" && action !== "tick" && action !== "untick" && action !== "remove") {
    throw new ToolFailure("VALIDATION", "action must be one of: add, tick, untick, remove");
  }

  const applied = await applyToCard(userId, "checklist", cardId, args, now, async (_board, card) => {
    const list: ChecklistItem[] = Array.isArray(card.checklist) ? card.checklist : [];

    if (action === "add") {
      const texts = stringList(args, "items", "text", CHECKLIST_BATCH_MAX);
      if (!texts) throw new ToolFailure("VALIDATION", "add needs text (one item) or items (several)");
      for (const text of texts) {
        if (text.length > CHECKLIST_ITEM_MAX_LENGTH) {
          throw new ToolFailure("VALIDATION", `A checklist item must be ${CHECKLIST_ITEM_MAX_LENGTH} characters or fewer`);
        }
      }
      // Each add mints new item ids, so a retry would add the items twice. When
      // the items are already on the list, the write records say whether this
      // same call put them there moments ago.
      const retryKey = additionKey(cardId, texts);
      if (
        args.allow_repeat !== true &&
        texts.every((text) => countInChecklist(list, text) > 0) &&
        (await addedJustNow(userId, "checklist", retryKey, now, (before) =>
          texts.every((text) => countInChecklist(list, text) > countInChecklist(before.checklist, text))
        ))
      ) {
        return {
          kind: "noop",
          summary:
            `The checklist on ${quote(card.title)} already has ${texts.length === 1 ? "that item" : "those items"}, ` +
            "added moments ago, so this call was taken for a retry. Nothing was added.",
          repeat: "To add the same items again on purpose, pass allow_repeat: true.",
          retryKey,
        };
      }
      if (list.length + texts.length > CHECKLIST_MAX_ITEMS) {
        throw new ToolFailure("VALIDATION", `A checklist holds at most ${CHECKLIST_MAX_ITEMS} items`);
      }
      const added = texts.map((text) => ({ id: randomUUID(), text, done: false }));
      return {
        kind: "merge",
        patch: { checklist: [...list, ...added] },
        summary: `Added ${added.length} checklist item${added.length === 1 ? "" : "s"} to ${quote(card.title)}`,
        retryKey,
      };
    }

    // tick, untick, remove: name the items by id, or one item by its exact text.
    const ids = stringList(args, "item_ids", "item_id", CHECKLIST_MAX_ITEMS);
    const targets = new Set<string>();
    if (ids) {
      for (const id of ids) {
        if (!list.some((i) => i.id === id)) {
          // An id that is not on the card is already in the state a remove
          // asks for. The first call may have removed it and its reply been
          // lost, so the same call again must not fail.
          if (action === "remove") continue;
          throw new ToolFailure("VALIDATION", `No checklist item with id "${id}"`, checklistHint(list));
        }
        targets.add(id);
      }
      if (targets.size === 0) {
        return {
          kind: "noop",
          summary:
            `No item with ${ids.length === 1 ? "that id" : "those ids"} is on the checklist of ${quote(card.title)}. ` +
            "It may already have been removed. Nothing was changed.",
        };
      }
    } else if (typeof args.text === "string" && args.text.trim()) {
      const wanted = args.text.trim().toLowerCase();
      const matches = list.filter((i) => i.text.trim().toLowerCase() === wanted);
      if (matches.length !== 1) {
        throw new ToolFailure(
          "VALIDATION",
          matches.length === 0 ? `No checklist item with the text ${quote(args.text)}` : `${matches.length} checklist items have that text`,
          `Pass item_id. ${checklistHint(list)}`
        );
      }
      targets.add(matches[0]!.id);
    } else {
      throw new ToolFailure("VALIDATION", `${action} needs item_id, item_ids, or the item's exact text`, checklistHint(list));
    }

    if (action === "remove") {
      const next = list.filter((i) => !targets.has(i.id));
      return {
        kind: "merge",
        patch: { checklist: next },
        summary: `Removed ${list.length - next.length} checklist item${list.length - next.length === 1 ? "" : "s"} from ${quote(card.title)}`,
      };
    }

    const done = action === "tick";
    const toChange = list.filter((i) => targets.has(i.id) && Boolean(i.done) !== done);
    if (toChange.length === 0) {
      return { kind: "noop", summary: `Already ${done ? "ticked" : "unticked"} on ${quote(card.title)}` };
    }
    return {
      kind: "merge",
      patch: { checklist: list.map((i) => (targets.has(i.id) ? { ...i, done } : i)) },
      summary: `${done ? "Ticked" : "Unticked"} ${toChange.length} checklist item${toChange.length === 1 ? "" : "s"} on ${quote(card.title)}`,
    };
  });

  const list: ChecklistItem[] = Array.isArray(applied.card.checklist) ? applied.card.checklist : [];
  const earlier = applied.changed ? applied.recorded[0]?.before?.checklist : undefined;
  return finish(userId, "checklist", applied.summary, applied.changed, applied.recorded, {
    ...repeatFields(applied),
    card: { id: applied.card.id, title: applied.card.title, version: applied.version },
    ...checklistReply(list, Array.isArray(earlier) ? earlier : null),
    now: now.toISOString(),
  }, applied.held);
}

// ── Undo ───────────────────────────────────────────────────────────────────────

type UndoResult = { id: string; title: string; ok: boolean; outcome: string };

function undoReply(outcome: Body, state: "undone" | "already_undone" | "incomplete"): Body {
  const refused = typeof outcome.refused === "number" ? outcome.refused : 0;
  if (state === "incomplete") {
    return {
      ok: false,
      status: "incomplete",
      ...outcome,
      error: {
        code: "INTERNAL",
        message: "The undo did not finish",
        hint: "Call focusboard_undo again with the same token to finish it.",
      },
    };
  }
  if (refused > 0) {
    return {
      ok: false,
      status: state === "already_undone" ? "already_undone" : "refused",
      ...outcome,
      error: {
        code: "STALE_STATE",
        message: `${refused} card${refused === 1 ? " has" : "s have"} changed since that write and ${refused === 1 ? "was" : "were"} left as ${refused === 1 ? "it is" : "they are"}`,
        hint: "Undo only puts a card back when nothing else has touched it. Read the card and change it by hand if it still needs reverting.",
      },
    };
  }
  return { ok: true, status: state, ...outcome };
}

/**
 * Put back the cards one write changed.
 *
 * A card is restored only if its version is still the one the write left it
 * at, checked again by the database in the same statement that restores it. A
 * card that anything has changed since is left alone and reported. A card
 * already back as it was counts as done, so repeating an undo that was cut
 * short finishes it, a second call after it finished changes nothing, and two
 * undos racing each other cannot both apply. Undoing an add archives the new
 * card; nothing is deleted.
 */
export async function undoWrite(userId: string, args: Args, now: Date = new Date()): Promise<Body> {
  const token = typeof args.undo_token === "string" ? args.undo_token.trim() : "";
  if (!token) throw new ToolFailure("VALIDATION", "undo_token is required", "It is in the result of the write to reverse");
  const secret = token.startsWith(UNDO_TOKEN_PREFIX) ? recordSecret(token) : null;
  if (!secret) {
    throw new ToolFailure("VALIDATION", "That is not an undo_token", "Pass the undo_token from the write's result, not its confirm_token");
  }

  const stored = await findWriteRecord(userId, secret);
  if (!stored) {
    throw new ToolFailure("NOT_FOUND", "No undo record for that token", "It may be older than the undo window, or belong to another account");
  }
  if (stored.usedAt && stored.record.undone) {
    return undoReply(stored.record.undone, "already_undone");
  }
  if (stored.expired) {
    throw new ToolFailure("VALIDATION", "That change is too old to undo", `Undo is kept for ${UNDO_TTL_SECONDS / 3600} hours`);
  }

  const results: UndoResult[] = [];
  let unfinished = false;
  const read = async (id: string) => {
    try {
      return { row: await readCardRow(userId, id), failed: false };
    } catch {
      return { row: null, failed: true };
    }
  };

  for (const entry of stored.record.cards) {
    const title = (card?: Card | null) => card?.title ?? entry.before?.title ?? entry.id;
    const push = (ok: boolean, outcome: string, card?: Card | null) =>
      results.push({ id: entry.id, title: title(card), ok, outcome });

    // Two passes at most: the second runs only when the write lost a race, to
    // see whether the other writer was a second undo that already did the job.
    for (let pass = 0; pass < 2; pass += 1) {
      const { row: current, failed } = await read(entry.id);
      if (failed) {
        unfinished = true;
        push(false, "could not be read; try again");
        break;
      }
      if (!current) {
        push(false, "the card no longer exists");
        break;
      }

      if (entry.before === null) {
        // The write created this card. Undo takes it off the board without deleting it.
        if (current.card.archivedAt) {
          push(true, pass === 0 ? "already archived" : "archived (new cards are archived on undo, never deleted)", current.card);
          break;
        }
        if (current.version !== entry.afterVersion) {
          push(false, "changed since it was added; left as it is", current.card);
          break;
        }
        const res = await mutateCardRow(userId, entry.id, entry.afterVersion, { archivedAt: now.toISOString() });
        if (res.ok) {
          push(true, "archived (new cards are archived on undo, never deleted)", current.card);
          break;
        }
        if (res.code === "INTERNAL") {
          unfinished = true;
          push(false, "could not be archived; try again", current.card);
          break;
        }
        if (pass === 1) push(false, "changed since it was added; left as it is", current.card);
        continue;
      }

      if (sameJson(current.card, entry.before)) {
        push(true, pass === 0 ? "already as it was" : "put back as it was", current.card);
        break;
      }
      if (current.version !== entry.afterVersion) {
        push(false, "changed since; left as it is", current.card);
        break;
      }
      const res = await replaceCardRow(userId, entry.id, entry.afterVersion, entry.before);
      if (res === "ok") {
        push(true, "put back as it was", entry.before);
        break;
      }
      if (res === "error") {
        unfinished = true;
        push(false, "could not be restored; try again", current.card);
        break;
      }
      if (pass === 1) push(false, "changed since; left as it is", current.card);
    }
  }

  const restored = results.filter((r) => r.ok).length;
  const refused = results.length - restored;
  const outcome: Body = {
    undone: stored.record.op,
    summary:
      `Undid ${restored} of ${results.length} card change${results.length === 1 ? "" : "s"}` +
      (refused ? `; ${refused} left alone (see results)` : ""),
    restored,
    refused,
    results,
  };
  // An undo that hit a transient failure stays open so the same token can finish it.
  if (unfinished) return undoReply(outcome, "incomplete");
  // An undo that put nothing back has not happened. The record stays open, so
  // the same token gives the same refusal again and never "already undone".
  if (restored > 0) await markRecordUndone(userId, stored.rowId, stored.record, outcome);
  return undoReply(outcome, "undone");
}

// ── Acknowledging focusboard_confirm ───────────────────────────────────────────

/**
 * Answer focusboard_confirm for a write that was already applied. Returns null
 * for a token that is not one of ours, which the caller then treats as an old
 * pending proposal. Reads only, so calling it twice is the same as once.
 */
export async function acknowledgeConfirm(userId: string, token: string): Promise<Body | null> {
  const note = "This change was applied when the tool was called. focusboard_confirm is no longer needed.";
  if (token === STATELESS_CONFIRM_TOKEN) {
    return { ok: true, data: { status: "already_applied", note } };
  }
  const secret = recordSecret(token);
  if (!secret) return null;
  const stored = await findWriteRecord(userId, secret);
  if (!stored) {
    throw new ToolFailure(
      "CONFIRM_NOT_FOUND",
      "Confirmation token not found",
      "Writes now apply at once, so there is nothing to confirm. Read the card to check its state before repeating a change."
    );
  }
  return {
    ok: true,
    data: {
      ...stored.record.reply,
      status: "already_applied",
      ...(stored.record.undone ? { undone: true } : {}),
      note,
    },
  };
}
