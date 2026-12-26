import { supabase } from "./supabase";
import type { AppState, Card, FocusSession, MetricsState } from "./types";
import { mergeRemoteChange, stableJson } from "./merge";
import { mergeMetrics } from "./metricsMerge";
import { getDefaultState, getStorageUserId } from "./storage";

/**
 * Cloud sync (Phase 4b: per-card row writes).
 *
 * Cards live in the `cards` table — one row per card with an optimistic-lock
 * `version` — shared with the CLI/MCP/API writers. Non-card board state
 * (columns, settings, tags, templates, daily plan) stays in the `app_state`
 * blob, saved WITHOUT a cards key (the blob's cards array is retired).
 *
 * Saving diffs the in-memory state against a snapshot of what this client last
 * saw on the server: new cards insert, changed cards update behind a per-card
 * version compare-and-swap, removed cards delete behind the same guard. A CAS
 * miss means an external writer (CLI/MCP/another tab) got there first — we
 * accept THEIRS: re-fetch the row, fold it into the snapshot, and hand it back
 * to the app, which converges instead of clobbering.
 *
 * Realtime is split the same way: per-card INSERT/UPDATE/DELETE events from
 * `cards`, and app_state UPDATE events for non-card state. An event that is
 * this client's own write coming back (an echo) is dropped here and never
 * reaches the app: see "Own writes" below. Every change that is handed to the
 * app is a real external one and carries the last version this client knew
 * the server to hold (its base), so the app can merge it field by field.
 *
 * Demo mode (no Supabase client) is untouched: every function no-ops and the
 * app runs on localStorage alone.
 */

export type NonCardState = Omit<AppState, "cards">;

export type RemoteCardChange = {
  upserts: Card[];
  removes: string[];
  /**
   * For an upserted card the server already held: the version this client
   * last saw, keyed by card id. Absent for a card that is new to this client.
   */
  bases?: Record<string, Card>;
  /** Position of this change in the sequence of server changes (see getSyncSeq). */
  seq?: number;
};

export type BoardChangeHandlers = {
  /** Per-card external changes (realtime or conflict resolution). */
  onCards: (change: RemoteCardChange) => void;
  /**
   * External non-card board state (settings, columns, tags, …), with the
   * version this client last saw, or the default board when it had none.
   */
  onBoard: (board: NonCardState, base: NonCardState | null, seq: number) => void;
};

type CardRow = { id: string; card_json: Card; version: number };

// What this client last saw on the server. `null` = no successful load yet —
// card writes stay disabled so we can never diff against a state we don't know.
// `json` is stableJson (sorted keys), so it compares equal to the same values
// in whatever key order the server or the app holds them.
// `seq` is the server-change sequence number at which the entry last changed
// for a reason other than this client's own write (see "Sequence" below).
type SnapshotEntry = { json: string; version: number; seq: number };
let cardSnapshot: Map<string, SnapshotEntry> | null = null;
let lastSyncedNonCardsJson: string | null = null;
let boardHandlers: BoardChangeHandlers | null = null;

// ── Sequence ──────────────────────────────────────────────────────────────────
// A save is given a state the app produced some time ago, and diffs it against
// the snapshot as it is NOW. In between (the debounce, an earlier save still
// running, the auth round trip) a realtime event can move the snapshot on.
// Diffing an older state against a newer snapshot reads the other writer's
// change as something the user undid: a card an agent just added would be
// deleted, an agent's edit overwritten with the old content at the new
// version, a card deleted elsewhere inserted again.
//
// So every change to the snapshot that did not come from this client's own
// write gets the next number in one sequence (a load, a realtime change from
// elsewhere, a row fetched after a lost compare-and-swap). The app records the
// number of the last change it has applied to its state and passes it with
// each save. A card or board whose number is higher than the state's is left
// out of that save: the state has not seen it yet. The app applying the change
// produces a newer state, and that state's save covers it.
let syncSeq = 0;
let boardSeq = 0;
// Realtime events that arrive while a load is reading. There is no snapshot to
// apply them to yet, and the read may or may not include what they announce,
// so the load keeps them and folds them into its result (see loadCloudState).
// Non-null only while a load is reading.
// Each list belongs to one load (by its generation), and each event carries the
// account its subscription was made for. A load takes in only the events of
// its own list that are for the account it read: after a change of account in
// the same tab, an event from the first account's subscription must not be
// folded into the second account's board.
type EventDuringLoad = (
  | { kind: "card"; row: CardRow }
  | { kind: "delete"; id: string }
  | { kind: "board"; state: AppState }
) & { userId: string };
let loadEvents: { generation: number; events: EventDuringLoad[] } | null = null;
// A subscription became live while a load was reading. Changes made between
// the read and that moment have no event; the load asks for a catch-up once
// its snapshot is in place.
let catchUpWhenLoaded = false;
// The number the current snapshot was loaded at. A state from before the load
// has seen none of it and is never saved.
let loadSeq = 0;
// Cards removed by another writer, by the sequence number of the removal, so a
// state from before the removal does not insert them again.
const removedSeq = new Map<string, number>();

/** The number of the latest server change this client has seen. */
export function getSyncSeq(): number {
  return syncSeq;
}

// ── Own writes ────────────────────────────────────────────────────────────────
// A realtime event for a write this client sent can arrive BEFORE the write's
// own response, while the snapshot still shows the old version. Version alone
// cannot tell that echo from another device's change, so every write is
// recorded here for as long as it is in flight: what was sent for each card,
// which cards are being deleted, and the board blob being saved. An event that
// matches is the echo. It updates the snapshot and goes no further.
//
// A delete has no content to compare. If another device deletes the same card
// around the time this client does, by event or by a compare-and-swap that
// finds the row already gone, the delete is treated as this client's own. The
// server no longer has the card, which is what the user asked for, and the
// app is told nothing, so undoing the local delete puts the card back.
//
// A marker is removed when the server gives a definite answer for its write.
// After an error, or a request that throws, the write may or may not have
// landed. The marker then stays, and the next save asks the server which it
// was before it diffs anything (settleUnknownWrites, boardOutcomeUnknown).
const pendingCardWrites = new Map<string, string>();
// The updated_at each of those writes was sent with. Content alone does not
// identify a write: the same content can be sent twice, or come from another
// writer.
const pendingCardStamps = new Map<string, number>();
// For a delete: the version of the row it is deleting.
const pendingCardDeletes = new Map<string, number>();
let pendingBoardJson: string | null = null;
let pendingBoardStamp: number | null = null;
// The board this client knew when it sent that write: what differs from it is
// what the write changed.
let pendingBoardBase: NonCardState | null = null;
// The stamp of the last such write that another writer's board was seen to
// hold: that one landed, whatever became of its answer.
let landedBoardStamp: number | null = null;
// Whether the in-flight board save's own event has arrived.
let boardEchoSeen = false;
// A board write whose answer was an error or never came. The server holds
// either the board recorded here or the one that write sent, so the next save
// writes the board even if it looks unchanged.
let boardOutcomeUnknown = false;

// An echo can also arrive long AFTER its write was confirmed, when this client
// has since written something newer. Three records catch those:
//   - every board save and card update carries an `updated_at` this client
//     chose, and the event carries it back, so an event whose `updated_at` and
//     content both match a write of ours is ours;
//   - a confirmed delete whose event has not been seen yet is remembered for a
//     minute, and the next DELETE event for that id is taken to be it.
// Without these, the late echo of an older write would be applied as if
// another device had put the old value back.
// Keyed by time AND content, so two writes in the same millisecond are both
// remembered and a match can never be on time alone.
// Each remembered write maps to its place in the order this client sent its
// writes (writeOrder), which is how an insert is placed before or after a
// delete of the same card.
const OWN_WRITE_MEMORY = 200;
const ownBoardWrites = new Map<string, number>();
const ownCardWrites = new Map<string, number>();
let writeOrder = 0;
const DELETE_ECHO_WAIT_MS = 60_000;
// Confirmed deletes whose event has not arrived: the delete's place in the
// order of this client's writes, and until when its event is waited for.
type DeleteWait = { order: number; until: number };
const awaitedDeleteEchoes = new Map<string, DeleteWait[]>();
const MAX_DELETE_WAITS = 500;
const deleteEchoSeenInFlight = new Set<string>();
// Confirmed board saves whose event has not arrived, oldest first. Events come
// in commit order, so another writer's board that arrives while one of these
// is still awaited was committed BEFORE that save: the server holds ours.
// `base` is the board the server held before the save. The wait is short: if
// the event is lost, a later board from another writer would otherwise be
// taken for an older one.
// `newer` is set when a catch-up read found another writer's board on the
// server while this save was still awaited. That board was committed AFTER
// the save (it is what the server holds), so anything that arrives before the
// save's own event is older than it: `newer` holds that board and the one the
// server was known to hold before it, so the older board can be handed over
// with the newer one's change laid on top (see the board event handler).
const BOARD_ECHO_WAIT_MS = 15_000;
const awaitedBoardEchoes: {
  json: string;
  stamp: number;
  base: string;
  until: number;
  /** Its place among the waits and read-ahead marks (see echoOrder). */
  at: number;
  newer?: { base: string; board: string };
}[] = [];
// One counter for the awaited board saves and the read-ahead mark below, so
// the handler can tell which of the two was recorded first.
let echoOrder = 0;
// A catch-up can read a board from another writer before that board's own
// event has arrived. Events come in commit order, so any other board event
// that arrives ahead of it was committed before it: the board already read
// has replaced it on the server, and handing it over would put old values
// back on screen (and over anything the user has changed since). Such events
// are not applied until the event of the board that was read arrives.
// If that event was in fact missed, one of them could be newer than the read
// and not older. The two cannot be told apart here, so each one that is held
// back asks for another read, and no board is saved before that read: what
// the server holds decides. The mark is only set while realtime is believed
// to be delivering, and it runs out so that a missed event does not cost a
// read per change for the rest of the session.
const BOARD_READ_AHEAD_MS = 60_000;
let boardReadAhead: { json: string; stamp: number | null; until: number; at: number } | null = null;

// Whether each realtime channel is delivering. "unknown" until the channel
// first reports (between subscribing and the first join), "down" after an
// error, a timeout or a close, until it joins again.
// A write sent while its channel is down has no event coming, so nothing is
// awaited for it. And while the board channel is not joined, a board save
// reads the board row before it writes (see readBoardBeforeWrite).
type ChannelState = "unknown" | "joined" | "down";
let boardChannelState: ChannelState = "unknown";
let cardsChannelState: ChannelState = "unknown";
// An insert whose answer was lost may have landed, and another writer may
// have deleted the row before this client's next save looked for it. That
// save finds no row, cannot tell which it was, and inserts the card again.
// If the first insert did land, two events are still on their way: its own
// INSERT and the other writer's DELETE. That DELETE is for the earlier row and
// must not remove the card inserted after it.
// So such a second insert is recorded here until its own INSERT event arrives.
// Events come in commit order: a DELETE event for the id that arrives before
// that INSERT event was committed before the second insert. The wait is
// bounded: if the INSERT event is lost, a later delete by another writer is
// ignored only for this long, and the next catch-up or the next edit of the
// card puts that right. Inserts whose history is known are never recorded.
const INSERT_ECHO_WAIT_MS = 60_000;
const MAX_INSERT_WAITS = 500;
const awaitedInsertEchoes = new Map<string, { key: string; until: number }>();

function awaitsInsertEcho(id: string): boolean {
  const wait = awaitedInsertEchoes.get(id);
  if (!wait) return false;
  if (wait.until > Date.now()) return true;
  awaitedInsertEchoes.delete(id);
  return false;
}

function awaitInsertEcho(id: string, key: string): void {
  awaitedInsertEchoes.set(id, { key, until: Date.now() + INSERT_ECHO_WAIT_MS });
  if (awaitedInsertEchoes.size > MAX_INSERT_WAITS) {
    for (const waitingId of [...awaitedInsertEchoes.keys()]) awaitsInsertEcho(waitingId);
  }
}

function liveDeleteWaits(id: string): DeleteWait[] {
  const now = Date.now();
  const live = (awaitedDeleteEchoes.get(id) ?? []).filter((w) => w.until > now);
  if (live.length > 0) awaitedDeleteEchoes.set(id, live);
  else awaitedDeleteEchoes.delete(id);
  return live;
}

// A delete has removed this card's row and its event has not arrived. Until
// it does, the next DELETE event for the id is that one, not a new delete.
function awaitDeleteEcho(id: string, order: number): void {
  const waits = liveDeleteWaits(id);
  waits.push({ order, until: Date.now() + DELETE_ECHO_WAIT_MS });
  awaitedDeleteEchoes.set(id, waits);
  // Waits whose event never came are dropped when read. Ids that are never
  // read again are swept here.
  if (awaitedDeleteEchoes.size > MAX_DELETE_WAITS) {
    for (const waitingId of [...awaitedDeleteEchoes.keys()]) liveDeleteWaits(waitingId);
  }
}

function rememberOwnWrite(memory: Map<string, number>, key: string): void {
  memory.set(key, ++writeOrder);
  if (memory.size > OWN_WRITE_MEMORY) {
    for (const oldest of memory.keys()) {
      memory.delete(oldest);
      if (memory.size <= OWN_WRITE_MEMORY / 2) break;
    }
  }
}

function stampOf(updatedAt: unknown): number | null {
  if (typeof updatedAt !== "string") return null;
  const ms = Date.parse(updatedAt);
  return Number.isNaN(ms) ? null : ms;
}

function stripCards(state: AppState): NonCardState {
  const rest = { ...state } as Partial<AppState>;
  delete rest.cards;
  return rest as NonCardState;
}

// The board this client last knew the server to hold, as the base to merge
// another writer's board against. Before it has seen or saved one (a new
// account) that is the default board, which is what every device starts from:
// what differs from it here was changed here. What this client has tried to
// send is not a base. Taken for one, a change that never reached the server
// would look unchanged here, and the other writer's value would replace it.
function lastKnownBoard(): NonCardState {
  return lastSyncedNonCardsJson
    ? (JSON.parse(lastSyncedNonCardsJson) as NonCardState)
    : stripCards(getDefaultState());
}

/**
 * The last known board with the changes of a write that has no answer laid on
 * it, or null when there is no such write. The write may or may not be part of
 * the next board seen. Once a board held it, the last known board holds it
 * too, and comparing with that one is enough.
 * Only what the write changed counts. It carried the whole board, and a value
 * it merely carried may have been changed elsewhere, and changed back, since.
 */
function unansweredBoard(): NonCardState | null {
  if (!boardOutcomeUnknown || pendingBoardJson === null || pendingBoardJson === lastSyncedNonCardsJson) return null;
  if (pendingBoardStamp !== null && pendingBoardStamp === landedBoardStamp) return null;
  const sent = JSON.parse(pendingBoardJson) as NonCardState;
  return pendingBoardBase ? mergeRemoteChange(lastKnownBoard(), pendingBoardBase, sent) : sent;
}

// The account the snapshot was loaded for. A save for any other account must
// not be diffed against it.
let snapshotUserId: string | null = null;

// Bumped by every reset, and so by every load. A load installs its result only
// if nothing has reset the sync state since it started.
let loadGeneration = 0;

/**
 * Forget everything this client knows about the server. Every load starts with
 * this, and tests use it. Until the next successful load, saves write nothing.
 */
export function resetCloudSyncState(): void {
  cardSnapshot = null;
  snapshotUserId = null;
  lastSyncedNonCardsJson = null;
  pendingCardWrites.clear();
  pendingCardStamps.clear();
  pendingCardDeletes.clear();
  pendingBoardJson = null;
  pendingBoardStamp = null;
  pendingBoardBase = null;
  landedBoardStamp = null;
  boardOutcomeUnknown = false;
  awaitedBoardEchoes.length = 0;
  boardReadAhead = null;
  ownBoardWrites.clear();
  ownCardWrites.clear();
  awaitedDeleteEchoes.clear();
  awaitedInsertEchoes.clear();
  deleteEchoSeenInFlight.clear();
  removedSeq.clear();
  loadEvents = null;
  catchUpWhenLoaded = false;
  catchUpEventsLost = false;
  // A load reads everything again, so nothing is left to catch up with.
  catchUpDue = false;
  if (catchUpTimer) clearTimeout(catchUpTimer);
  catchUpTimer = null;
  // A state queued for saving was produced against what has just been
  // forgotten (possibly another account's board). It must never run.
  cancelPendingSaveToSupabase();
  // A load still waiting on its queries must not install its answer after
  // this: it would bring back a snapshot that has just been thrown away.
  loadGeneration += 1;
  // syncSeq is deliberately NOT reset. It only ever goes up, so a state from
  // before a reset can never look newer than a snapshot loaded after it.
}

// ── Load ───────────────────────────────────────────────────────────────────────

// Load app state from Supabase: non-card state from the app_state blob, cards
// from the cards table. Initializes the diff snapshot as a side effect.
/** What the server holds for the signed-in user, as one cloud load found it. */
export type CloudLoad =
  | { kind: "loaded"; state: AppState }
  // Card rows but no board row (the board row was removed, or this client's
  // first save wrote its cards and its board write failed; the API cannot
  // produce this, it refuses to add a card without a board row). The app must
  // show these cards: a save of a state without them would delete them.
  | { kind: "cards-only"; cards: Card[] }
  // Nothing on the server: a new account.
  | { kind: "empty" }
  // Not signed in, a query failed, or a newer load took over. The server
  // state is unknown and nothing may be written.
  | { kind: "unavailable" };

/** The loaded state, or null for every other outcome. */
export async function loadStateFromSupabase(): Promise<AppState | null> {
  const load = await loadCloudState();
  return load.kind === "loaded" ? load.state : null;
}

export async function loadCloudState(expectedUserId?: string): Promise<CloudLoad> {
  const generationBefore = loadGeneration;
  // The status follows loads made for a named account. A load with none (the
  // demo board on a build that has Supabase configured) finds nobody signed
  // in by design, and that is not something to put a notice up about.
  // After a failed load the status stays "unavailable" while later attempts
  // run, so the notice does not flicker with every retry.
  const tracked = supabase !== null && expectedUserId !== undefined;
  if (tracked && loadPhase === "none") setLoadPhase("loading");
  let load: CloudLoad;
  try {
    load = await readCloudState(expectedUserId);
  } catch (error) {
    // A request that throws is a load that failed: the server state is
    // unknown. If no newer load or reset has taken over, stop keeping events
    // for a load that will never use them.
    console.error("Failed to load state from Supabase:", error);
    if (loadGeneration === generationBefore + 1) loadEvents = null;
    load = { kind: "unavailable" };
  }
  // Only the newest load speaks for the status, and only while the session
  // it was started in is still open (see endCloudSession).
  if (tracked && loadGeneration === generationBefore + 1 && loadPhase !== "none") {
    setLoadPhase(load.kind === "unavailable" ? "failed" : "loaded");
  }
  return load;
}

async function readCloudState(expectedUserId?: string): Promise<CloudLoad> {
  const unavailable: CloudLoad = { kind: "unavailable" };
  if (!supabase) return unavailable;

  // Forget what an earlier load saw (possibly for another account) before
  // asking again, so a load that fails at any point, including finding no
  // signed-in user, leaves writes switched off.
  resetCloudSyncState();
  const generation = loadGeneration;
  loadEvents = { generation, events: [] };

  const { data: { user } } = await supabase.auth.getUser();
  // No signed-in user, or not the one the caller holds a state for (the
  // account changed under a mounted board): nothing is read and no snapshot
  // is installed, so nothing of that state can be saved to this account.
  if (!user || (expectedUserId !== undefined && user.id !== expectedUserId)) {
    if (loadEvents?.generation === generation) loadEvents = null;
    return unavailable;
  }

  const [blobRes, cardsRes] = await Promise.all([
    supabase.from("app_state").select("state").eq("user_id", user.id).maybeSingle(),
    readAllCards(supabase, user.id, "id, card_json, version"),
  ]);

  // A newer load, or a reset, happened while this one was waiting. Do not
  // overwrite what it left with this older answer. (The event list is the
  // newer load's by now, so it is left alone.)
  if (generation !== loadGeneration) return unavailable;
  // Only this load's own list, and only events for the account it read.
  const during =
    loadEvents?.generation === generation ? loadEvents.events.filter((event) => event.userId === user.id) : [];
  loadEvents = null;

  if (blobRes.error || cardsRes.error) {
    // A failed QUERY (vs. a missing row) means we don't know the server state;
    // leave the snapshot null so card writes stay disabled this session rather
    // than diffing against a guess.
    console.error(
      "Failed to load state from Supabase:",
      blobRes.error ?? cardsRes.error
    );
    return unavailable;
  }
  if (!cardsRes.complete) {
    // Some cards could not be read. Shown as the whole board they would look
    // deleted, so this is a load that failed, and it is tried again.
    return unavailable;
  }

  // Fold in the events that arrived while the read was in flight, in the
  // order they came (the order the server committed them). Each one is either
  // already in the read, in which case applying it changes nothing, or newer
  // than the read. A card event applies only at a higher version than the
  // row read. Where an event turns out to be older than the read (a card
  // deleted and created again, a board saved twice), the event for the later
  // commit is still on its way and puts it right through the usual handlers.
  // From here to the return is one synchronous step, so no event can fall
  // between the read and the snapshot.
  const byId = new Map(((cardsRes.data ?? []) as CardRow[]).map((r) => [r.id, r]));
  let blobState = (blobRes.data?.state ?? null) as AppState | null;
  for (const event of during) {
    if (event.kind === "delete") {
      byId.delete(event.id);
    } else if (event.kind === "card") {
      const read = byId.get(event.row.id);
      if (!read || Number(read.version) < Number(event.row.version)) byId.set(event.row.id, event.row);
    } else {
      blobState = event.state;
    }
  }
  const rows = [...byId.values()];
  // The whole snapshot is one server change: a state from before this load
  // has seen none of it, and a save of such a state writes no card.
  const seq = ++syncSeq;
  loadSeq = seq;
  snapshotUserId = user.id;
  cardSnapshot = new Map(
    rows.map((r) => [r.id, { json: stableJson(r.card_json), version: Number(r.version), seq }])
  );

  if (catchUpWhenLoaded) {
    catchUpWhenLoaded = false;
    requestCloudCatchUp();
  }

  if (!blobState) {
    // No board row. The snapshot is initialised with
    // whatever card rows exist, so the first save works. There is no server
    // board for a state to be behind on.
    lastSyncedNonCardsJson = null;
    boardSeq = 0;
    return rows.length > 0 ? { kind: "cards-only", cards: newestFirst(rows) } : { kind: "empty" };
  }
  boardSeq = seq;

  // The blob may still carry a legacy cards array until the cleanup migration
  // strips it — rows win unconditionally.
  const nonCards = stripCards(blobState);
  lastSyncedNonCardsJson = stableJson(nonCards);

  return { kind: "loaded", state: { ...nonCards, cards: newestFirst(rows) } as AppState };
}

// The most rows one read returns on a Supabase project with default settings.
// A read that comes back this long may have been cut short.
const READ_ROW_CAP = 1000;

type CardsAnswer = {
  data: (CardRow & { updated_at?: unknown })[] | null;
  error: unknown;
  /** False when the rows are known not to be, or may not be, every card. */
  complete: boolean;
};

/**
 * Every card row of the account. Almost always one request. When the answer is
 * as long as the server's limit, the rows are read again in pages, in id
 * order, each page starting after the last id of the one before. (Counting
 * rows from the start instead would skip a card whenever one was deleted
 * between two pages.) A row that is added, changed or deleted while the pages
 * are being read has its own event, as during any other read.
 * If a page cannot be read, the first, partial answer is given and marked so.
 */
async function readAllCards(client: NonNullable<typeof supabase>, userId: string, columns: string): Promise<CardsAnswer> {
  const failed = (thrown: unknown) => ({ data: null, error: thrown ?? new Error("request failed") });
  type Answer = { data: unknown; error: unknown };
  const first: Answer = await Promise.resolve(client.from("cards").select(columns).eq("user_id", userId)).then(
    (res) => res,
    failed
  );
  if (first.error) return { data: null, error: first.error, complete: false };
  const partial = (first.data ?? []) as NonNullable<CardsAnswer["data"]>;
  if (partial.length < READ_ROW_CAP) return { data: partial, error: null, complete: true };

  const rows: NonNullable<CardsAnswer["data"]> = [];
  for (;;) {
    const last = rows.at(-1)?.id;
    const query = client.from("cards").select(columns).eq("user_id", userId);
    const page: Answer = await Promise.resolve(
      (last === undefined ? query : query.gt("id", last)).order("id").limit(READ_ROW_CAP)
    ).then((res) => res, failed);
    if (page.error) {
      console.error("Failed to read all the cards:", page.error);
      return { data: partial, error: null, complete: false };
    }
    const got = (page.data ?? []) as NonNullable<CardsAnswer["data"]>;
    // An empty page is the only sure sign of the end: a server set to a lower
    // limit than ours gives short pages all the way.
    if (got.length === 0) return { data: rows, error: null, complete: true };
    rows.push(...got);
  }
}

function newestFirst(rows: CardRow[]): Card[] {
  return rows
    .map((r) => r.card_json)
    .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
}

// ── Save ───────────────────────────────────────────────────────────────────────

// A compare-and-swap missed: another writer changed or deleted the card.
// Accept theirs: fetch the row, record it, and hand it to the app at once, so
// changes reach the app in the order of their sequence numbers.
// `ownDelete`: the write that missed was this client's delete of the row at
// version `expected`, sent at place `order` in its writes. If the row is gone
// and the snapshot still holds the version the user deleted, the user has
// what they asked for: the entry is dropped and the app is told nothing, so
// undoing the delete puts the card back. The event of the delete that did
// remove the row is still to come, and is awaited like one of our own. If a
// newer version has been handed to the app since (which put the card back on
// screen), the row's removal is another writer's and the app is told.
async function resolveCardConflict(
  client: NonNullable<typeof supabase>,
  snap: NonNullable<typeof cardSnapshot>,
  userId: string,
  cardId: string,
  ownDelete?: { expected: number; order: number }
): Promise<boolean> {
  const before = snap.get(cardId);
  const { data, error } = await Promise.resolve(
    client.from("cards").select("id, card_json, version").eq("user_id", userId).eq("id", cardId).maybeSingle()
  ).then((res) => res, (thrown: unknown) => ({ data: null, error: thrown ?? new Error("request failed") }));
  // After a load or reset this row belongs to a state the app no longer
  // shows (possibly another account's).
  if (cardSnapshot !== snap) return true;
  // The fetch failed, so what the server holds is unknown. "No row" may only
  // be read as "deleted" when the query succeeded: treating a failure that
  // way would remove a card the server still has. Nothing changes and the
  // save reports failure. The next save meets the same miss and asks again.
  if (error) {
    console.error("Failed to fetch a card after a lost compare-and-swap:", error);
    return false;
  }
  // A realtime event replaced the entry while the row was being fetched. It
  // has told the app already; the fetched row has nothing to add.
  if (snap.get(cardId) !== before) return true;

  // Otherwise the fetched row is the truth, whatever its version. A card that
  // was deleted and created again elsewhere comes back at a LOWER version than
  // the one held here; refusing it would leave the card unsaveable for good.
  if (!data && ownDelete) {
    // A DELETE event took the entry while this delete was in flight, and
    // dealt with it then.
    if (!before) return true;
    if (before.version === ownDelete.expected) {
      snap.delete(cardId);
      awaitDeleteEcho(cardId, ownDelete.order);
      return true;
    }
  }
  if (data && before) {
    // A realtime event brought the snapshot to this very row before the
    // write missed, and told the app then. Nothing new to hand over; the
    // next save diffs against it.
    const row = data as CardRow;
    if (before.version === Number(row.version) && before.json === stableJson(row.card_json)) return true;
  }
  const seq = ++syncSeq;
  if (data) {
    const row = data as CardRow;
    snap.set(cardId, { json: stableJson(row.card_json), version: Number(row.version), seq });
    removedSeq.delete(cardId);
    const bases = before ? { [cardId]: JSON.parse(before.json) as Card } : undefined;
    boardHandlers?.onCards({ upserts: [row.card_json], removes: [], bases, seq });
  } else {
    snap.delete(cardId);
    removedSeq.set(cardId, seq);
    boardHandlers?.onCards({ upserts: [], removes: [cardId], seq });
  }
  return true;
}

// Card writes from an earlier save that never got a definite answer. Ask the
// server what it holds for those rows and bring the snapshot in line before
// anything is diffed against it. Without this, a write that landed without
// its response would come back through a lost compare-and-swap looking like
// another writer's change, and would be merged over the user's newer edit.
// Returns false when the server could not be asked: nothing may be diffed.
const SETTLE_BATCH = 100;

// `maybeLanded` collects the ids of inserts that may have landed and been
// deleted since (see awaitedInsertEchoes).
async function settleUnknownWrites(
  client: NonNullable<typeof supabase>,
  snap: NonNullable<typeof cardSnapshot>,
  userId: string,
  maybeLanded: Set<string>
): Promise<boolean> {
  const ids = [...new Set([...pendingCardWrites.keys(), ...pendingCardDeletes.keys()])];
  if (ids.length === 0) return true;
  const before = new Map(ids.map((id) => [id, snap.get(id)]));
  const held = new Map<string, CardRow & { updated_at?: unknown }>();
  // Asked in batches: the ids travel in the request's address, which has a
  // length limit, and a failed import can leave hundreds of markers.
  for (let from = 0; from < ids.length; from += SETTLE_BATCH) {
    const { data, error } = await Promise.resolve(
      client
        .from("cards")
        .select("id, card_json, version, updated_at")
        .eq("user_id", userId)
        .in("id", ids.slice(from, from + SETTLE_BATCH))
    ).then((res) => res, (thrown: unknown) => ({ data: null, error: thrown ?? new Error("request failed") }));
    if (cardSnapshot !== snap) return false;
    if (error) {
      console.error("Failed to check earlier card writes:", error);
      return false;
    }
    for (const row of (data ?? []) as (CardRow & { updated_at?: unknown })[]) held.set(row.id, row);
  }
  for (const id of ids) {
    const prev = snap.get(id);
    // A realtime event settled this row while the question was in flight.
    if (prev !== before.get(id)) continue;
    const row = held.get(id);
    if (!row) {
      if (!prev) {
        // An insert that did not land, or one that landed and was deleted by
        // another writer before this check. The two cannot be told apart.
        if (pendingCardWrites.has(id)) maybeLanded.add(id);
        continue;
      }
      snap.delete(id);
      if (pendingCardDeletes.get(id) === prev.version) {
        // The delete landed (or another writer's did): what the user asked
        // for. Its event has not been seen, so it is awaited.
        awaitDeleteEcho(id, ++writeOrder);
        continue;
      }
      // The row this client was updating is gone: another writer deleted it.
      const seq = ++syncSeq;
      removedSeq.set(id, seq);
      boardHandlers?.onCards({ upserts: [], removes: [id], seq });
      continue;
    }
    const version = Number(row.version);
    const json = stableJson(row.card_json);
    // Same version and same content as the snapshot: the write did not land.
    // (Version alone is not enough. A card deleted and created again by
    // another writer starts its versions over and can reach the same number
    // with other content.)
    if (prev?.version === version && prev.json === json) continue;
    const stamp = stampOf(row.updated_at);
    const ownMarker = pendingCardWrites.get(id) === json && pendingCardStamps.get(id) === stamp;
    if (stamp !== null && (ownMarker || ownCardWrites.has(`${id}:${stamp}:${json}`))) {
      // This client's own write, which landed. Record it. The app already
      // holds it, and the diff below sends whatever has changed since. (The
      // marker is checked as well as the memory of own writes: that memory
      // is bounded, and one large save can push its own keys out of it.)
      snap.set(id, { json, version, seq: prev?.seq ?? 0 });
      continue;
    }
    // Someone else's. If this client's write landed first and theirs went on
    // top, the two cannot be told apart from here, so the change is merged
    // against the last version this client knew.
    const seq = ++syncSeq;
    snap.set(id, { json, version, seq });
    removedSeq.delete(id);
    // For a card this client created (no entry yet) the row is its insert
    // with another writer's change on top. What was sent is the base, so the
    // app merges their change into the card and keeps what was typed since.
    const sent = pendingCardWrites.get(id);
    const bases = prev
      ? { [id]: JSON.parse(prev.json) as Card }
      : sent !== undefined
        ? { [id]: JSON.parse(sent) as Card }
        : undefined;
    boardHandlers?.onCards({ upserts: [row.card_json], removes: [], bases, seq });
  }
  pendingCardWrites.clear();
  pendingCardStamps.clear();
  pendingCardDeletes.clear();
  deleteEchoSeenInFlight.clear();
  return true;
}

// Saves run strictly one at a time: a flush (pagehide) can otherwise overlap a
// slow in-flight debounced save, and both would diff against — and mutate —
// the shared snapshot, manufacturing spurious CAS misses.
let saveInFlight: Promise<unknown> = Promise.resolve();

// What became of one save. "refused" means nothing was attempted and trying
// the same state again would change nothing: no snapshot, another account,
// or a state from before the load. "failed" means a request failed or its
// answer never came, and the same state is worth sending again.
type SaveOutcome = "saved" | "failed" | "refused";

// Save app state to Supabase as a diff against the last-seen server state.
// `stateSeq` is the number of the last server change that `state` includes
// (see "Sequence" above). It has no default: a save that did not say what its
// state had seen would be taken as up to date with everything, including a
// load that happened after the state was produced.
// `ownerId` is the account whose board `state` is. It has no default either.
// A save can wait a second in the debounce, behind another save, or for a
// retry, and the account can change in that time: the state is written only
// while that same account is both signed in and the owner of the snapshot.
export function saveStateToSupabase(state: AppState, stateSeq: number, ownerId: string): Promise<boolean> {
  return runSave(state, stateSeq, ownerId).then((outcome) => outcome === "saved");
}

function runSave(state: AppState, stateSeq: number, ownerId: string, onWrite?: () => void): Promise<SaveOutcome> {
  const step = async (): Promise<SaveOutcome> => {
    // A save never goes ahead of a catch-up that is due (see "Catch-up").
    // The board has no version to compare, so a save sent after a gap would
    // replace whatever another device saved meanwhile, and the catch-up that
    // followed would read this client's own board back and find nothing.
    // Read first: what the read delivers gets a newer number than this state
    // has seen, so the save below leaves those parts out, and the app hands
    // over the merged state as a new save. If the read fails, nothing is
    // written and the save counts as failed, to be tried again.
    let boardJustRead = false;
    if (catchUpDue) {
      const caughtUp = await doCatchUp();
      if (caughtUp === "failed") return "failed";
      boardJustRead = caughtUp === "done";
    }
    const outcome = await doSaveStateToSupabase(state, stateSeq, ownerId, boardJustRead, onWrite);
    // A request failed or went unanswered: the connection may have been down,
    // and realtime with it. The next save reads before it writes.
    if (outcome === "failed") catchUpDue = true;
    return outcome;
  };
  const run = saveInFlight.then(step, step);
  saveInFlight = run.catch(() => false);
  return run;
}

// Signed out, as opposed to an account that could not be checked just now.
function isSignedOut(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === "AuthSessionMissingError";
}

async function doSaveStateToSupabase(
  state: AppState,
  stateSeq: number,
  ownerId: string,
  boardJustRead = false,
  /** Called once this save turns out to have something to send, before it is sent. */
  onWrite?: () => void
): Promise<SaveOutcome> {
  if (!supabase) return "refused";
  const client = supabase;

  // Offline, the account cannot be checked: that is a save that failed and
  // is tried again, not one to give up on.
  let user: { id: string } | null = null;
  let authError: unknown = null;
  try {
    const res = await client.auth.getUser();
    user = res.data.user;
    authError = (res as { error?: unknown }).error ?? null;
  } catch (error) {
    console.error("Failed to check the signed-in account before saving:", error);
    return "failed";
  }
  if (!user) return authError && !isSignedOut(authError) ? "failed" : "refused";
  // Another account has signed in since this state was queued.
  if (user.id !== ownerId) return "refused";

  // No snapshot means the load never succeeded, so we do not know what the
  // server holds. Write nothing: saving the blob here would replace the
  // server's columns, tags and settings with this browser's copy or the
  // defaults. (A new user with no board yet has an empty snapshot, not null.)
  // The same goes for a snapshot loaded for a different account.
  const snap = cardSnapshot;
  if (!snap || snapshotUserId !== ownerId) return "refused";

  // A state from before this snapshot was loaded has seen nothing the server
  // holds. Nothing of it is written, not even cards the snapshot lacks.
  if (stateSeq < loadSeq) return "refused";

  // Writes an earlier save never got an answer for (see "Own writes") are
  // settled first: the snapshot must say what the server holds before
  // anything is diffed against it.
  const maybeLanded = new Set<string>();
  if (!(await settleUnknownWrites(client, snap, user.id, maybeLanded))) {
    return cardSnapshot === snap ? "failed" : "refused";
  }

  let allOk = true;

  // 1. Non-card state → the blob, cards key stripped, only when it changed.
  // Skipped when another writer changed the board after this state was
  // produced: saving it would put the old board back over theirs.
  // The blob has no version column, so this guard rests on that writer's
  // event having arrived. That is true of every board save, including the
  // repeat of one whose outcome is unknown: a board saved elsewhere whose
  // event was missed is overwritten. Closing that needs a compare-and-swap
  // on app_state (see "Known limits" in docs/SUPABASE.md).
  const nonCards = stripCards(state);
  const nonCardsJson = stableJson(nonCards);
  const boardToWrite = () => (nonCardsJson !== lastSyncedNonCardsJson || boardOutcomeUnknown) && boardSeq <= stateSeq;
  // While the board channel is not joined (before the first join, or after it
  // dropped) another device's board has no event, so the guard above cannot
  // see it. The row is read first, every time: if it holds a board this
  // client has not seen, that board is handed to the app and this state's
  // board is not written (the app hands over the merged state next).
  // The same goes for the first board of a new account, joined or not:
  // another device may have created the row since this one loaded, and that is
  // an INSERT, which the subscription does not listen for.
  const boardUnseen = boardChannelState !== "joined" || lastSyncedNonCardsJson === null;
  if (boardToWrite() && boardUnseen && !boardJustRead && boardHandlers) {
    const read = await readBoardBeforeWrite(client, snap, user.id);
    if (read === "reset") return "refused";
    if (read === "failed") return "failed";
  }
  if (boardToWrite()) {
    onWrite?.();
    const updatedAt = new Date();
    const boardBefore = lastSyncedNonCardsJson;
    // No event comes for a write sent while the channel is down, and none for
    // the first write of a board row (the subscription listens for updates).
    const echoComing = boardChannelState !== "down" && boardBefore !== null;
    boardEchoSeen = false;
    pendingBoardJson = nonCardsJson;
    pendingBoardStamp = updatedAt.getTime();
    pendingBoardBase = lastKnownBoard();
    // Unknown until the server answers. A request that throws leaves it set.
    boardOutcomeUnknown = true;
    rememberOwnWrite(ownBoardWrites, `${updatedAt.getTime()}:${nonCardsJson}`);
    // A request that throws is an answer of "unknown", like an error.
    const { error } = await Promise.resolve(
      client.from("app_state").upsert(
        { user_id: user.id, state: nonCards, updated_at: updatedAt.toISOString() },
        { onConflict: "user_id" }
      )
    ).then((res) => res, (thrown: unknown) => ({ error: thrown ?? new Error("request failed") }));
    // A load or reset during the write owns the sync state now: leave
    // everything as it set it.
    if (cardSnapshot !== snap) return "refused";
    if (error) {
      // The write may still have landed. Its marker stays, so its event, if
      // one comes, is known as ours, and the next save writes the board again.
      console.error("Failed to save board state to Supabase:", error);
      allOk = false;
    } else {
      pendingBoardJson = null;
      pendingBoardStamp = null;
      boardOutcomeUnknown = false;
      if (!boardEchoSeen) {
        // Confirmed, and its event is still to come. Any other writer's board
        // seen so far, during this write or before the event arrives, was
        // committed before ours (events come in commit order), so the server
        // holds ours. The board it replaced is kept as the base for those.
        if (echoComing && lastSyncedNonCardsJson !== null) {
          awaitedBoardEchoes.push({
            json: nonCardsJson,
            stamp: updatedAt.getTime(),
            base: lastSyncedNonCardsJson,
            until: Date.now() + BOARD_ECHO_WAIT_MS,
            at: ++echoOrder,
          });
        }
        lastSyncedNonCardsJson = nonCardsJson;
      }
      // If its event has been seen, the handler took it and anything after it
      // in commit order, and already holds the newest. Nothing to record.
    }
  }

  // 2. Cards → per-row diff against the snapshot. If a load replaced or
  // cleared it while the blob was saving, this state no longer belongs to
  // what the server holds: stop before touching any card row.
  if (cardSnapshot !== snap) return "refused";

  // A card another writer has changed, added or removed since this state was
  // produced is left out of the diff altogether (see "Sequence" above).
  const seen = new Set<string>();
  const inserts: { card: Card; json: string }[] = [];
  const updates: { card: Card; json: string; expected: number; seq: number }[] = [];
  for (const card of state.cards) {
    seen.add(card.id);
    const prev = snap.get(card.id);
    if (!prev) {
      if ((removedSeq.get(card.id) ?? 0) > stateSeq) continue;
      inserts.push({ card, json: stableJson(card) });
      continue;
    }
    if (prev.seq > stateSeq) continue;
    const json = stableJson(card);
    if (prev.json !== json) updates.push({ card, json, expected: prev.version, seq: prev.seq });
  }
  const removes: { id: string; expected: number }[] = [];
  for (const [id, prev] of snap) {
    if (!seen.has(id) && prev.seq <= stateSeq) removes.push({ id, expected: prev.version });
  }
  // Tombstones are never dropped while the snapshot lives (a load clears
  // them): a save still to come may carry a state from before the removal,
  // and without the tombstone it would create the card again. They cost one
  // number per card deleted elsewhere during the session.

  if (inserts.length > 0 || updates.length > 0 || removes.length > 0) onWrite?.();

  // Everything about to be written is recorded as in flight first, so its
  // echo is recognised even if it arrives before the write's own response.
  for (const { card, json } of inserts) pendingCardWrites.set(card.id, json);
  for (const { card, json } of updates) pendingCardWrites.set(card.id, json);
  for (const { id, expected } of removes) pendingCardDeletes.set(id, expected);
  // A marker is cleared once the server has answered for that write. If the
  // answer is an error, or never comes (the request throws), the write may
  // still have landed, so the marker stays: its event, should one arrive, is
  // then known as ours, and the next save asks the server what the row holds
  // (settleUnknownWrites). After a reset the maps belong to whatever runs
  // next and are left alone.
  const settled = (id: string) => {
    if (cardSnapshot !== snap) return;
    pendingCardWrites.delete(id);
    pendingCardStamps.delete(id);
    pendingCardDeletes.delete(id);
  };
  // A row's snapshot entry only ever moves forward. Another writer's newer
  // version may have arrived by realtime while our write was in flight, or the
  // row may have gone: neither is overwritten with our older result.
  const confirm = (id: string, json: string, version: number, seq: number) => {
    const current = snap.get(id);
    if (current && current.version < version) snap.set(id, { json, version, seq });
  };

  if (inserts.length > 0) {
    // Upsert + ignoreDuplicates: a row the server already has is skipped, not
    // an error. That happens when an earlier insert landed without an answer
    // (the next save settles that first, so it rarely gets here) or when
    // another writer created the same id.
    // The insert carries an updated_at of this client's choosing, like every
    // other write, so its event can be told from another writer's even when
    // it arrives after the card has been deleted again.
    const insertedAt = new Date();
    for (const { card, json } of inserts) {
      // A card this client deleted is being created again (an undo) while the
      // event of that delete is still owed. From here on a DELETE event taken
      // for another writer's would remove the new card, so the wait no longer
      // runs out: the next DELETE event for the id is the owed one, however
      // late it is (events come in commit order).
      for (const wait of awaitedDeleteEchoes.get(card.id) ?? []) wait.until = Infinity;
      pendingCardStamps.set(card.id, insertedAt.getTime());
      rememberOwnWrite(ownCardWrites, `${card.id}:${insertedAt.getTime()}:${json}`);
      // A second insert of a card whose first insert may have landed: until
      // this one's own event arrives, a DELETE event for the id is for the
      // earlier row (see awaitedInsertEchoes). Nothing is awaited while the
      // channel is down: no event is coming.
      if (maybeLanded.has(card.id) && cardsChannelState !== "down") {
        awaitInsertEcho(card.id, `${card.id}:${insertedAt.getTime()}:${json}`);
      }
    }
    const seqBefore = syncSeq;
    // The rows asked back are the ones this call actually inserted. A row the
    // server already had is skipped by ignoreDuplicates and is not in the
    // answer: what the server holds for it is NOT what was just sent.
    const { data, error } = await client
      .from("cards")
      .upsert(
        inserts.map(({ card }) => ({
          user_id: user.id,
          id: card.id,
          card_json: card,
          updated_at: insertedAt.toISOString(),
        })),
        { onConflict: "user_id,id", ignoreDuplicates: true }
      )
      .select("id")
      .then((res) => res, (thrown: unknown) => ({ data: null, error: thrown ?? new Error("request failed") }));
    if (error) {
      console.error("Failed to insert cards to Supabase:", error);
      allOk = false;
    } else {
      const inserted = new Set(((data ?? []) as { id: string }[]).map((row) => row.id));
      for (const { card, json } of inserts) {
        if (!inserted.has(card.id)) {
          // Already on the server with content this client does not know.
          // The marker stays, so the next save asks what the row holds.
          // Nothing was inserted, so no event of this insert is on its way.
          if (cardSnapshot === snap) awaitedInsertEchoes.delete(card.id);
          allOk = false;
          continue;
        }
        settled(card.id);
        // A realtime echo of this insert may have landed first with the
        // server-confirmed row: that entry is authoritative and is kept. And
        // if another writer has deleted the card since, its entry stays gone.
        if (!snap.has(card.id) && (removedSeq.get(card.id) ?? 0) <= seqBefore) {
          snap.set(card.id, { json, version: 1, seq: 0 });
        }
      }
    }
  }
  // A load or reset while the inserts were in flight: the updates and deletes
  // worked out above belong to a snapshot that is gone. Write none of them.
  if (cardSnapshot !== snap) return "refused";

  await Promise.all(
    updates.map(async ({ card, json, expected, seq }) => {
      const updatedAt = new Date();
      pendingCardStamps.set(card.id, updatedAt.getTime());
      rememberOwnWrite(ownCardWrites, `${card.id}:${updatedAt.getTime()}:${json}`);
      // A request that throws is an answer of "unknown", like an error: the
      // other writes of this save still run to their own answers.
      const { data, error } = await client
        .from("cards")
        .update({ card_json: card, version: expected + 1, updated_at: updatedAt.toISOString() })
        .eq("user_id", user.id)
        .eq("id", card.id)
        .eq("version", expected)
        .select("id")
        .then((res) => res, (thrown: unknown) => ({ data: null, error: thrown ?? new Error("request failed") }));
      if (error) {
        console.error("Failed to update card in Supabase:", error);
        allOk = false;
        return;
      }
      settled(card.id);
      if ((data ?? []).length > 0) {
        confirm(card.id, json, expected + 1, seq);
      } else {
        // CAS miss: an external writer changed (or deleted) this card.
        if (!(await resolveCardConflict(client, snap, user.id, card.id))) allOk = false;
      }
    })
  );
  // The same check before the deletes, the writes that cannot be taken back.
  if (cardSnapshot !== snap) return "refused";

  await Promise.all(
    removes.map(async ({ id, expected }) => {
      const order = ++writeOrder;
      // The entry this delete is for. Entries are replaced, never changed in
      // place, so this object stands for exactly that version of the row.
      const deleting = snap.get(id);
      const { data, error } = await client
        .from("cards")
        .delete()
        .eq("user_id", user.id)
        .eq("id", id)
        .eq("version", expected)
        .select("id")
        .then((res) => res, (thrown: unknown) => ({ data: null, error: thrown ?? new Error("request failed") }));
      if (error) {
        console.error("Failed to delete card in Supabase:", error);
        allOk = false;
        return;
      }
      if ((data ?? []).length === 0) {
        // CAS miss: changed by another writer since this client read it (keep
        // theirs), or already deleted (the user has what they asked for). The
        // marker stays while the row is fetched, so the other writer's DELETE
        // event, should it arrive meanwhile, is handled as for our own delete.
        const ok = await resolveCardConflict(client, snap, user.id, id, { expected, order });
        settled(id);
        if (cardSnapshot === snap) deleteEchoSeenInFlight.delete(id);
        if (!ok) allOk = false;
        return;
      }
      settled(id);
      const echoSeen = deleteEchoSeenInFlight.delete(id);
      {
        // Delete only the entry this write removed: if the card has been
        // created again since, its new entry stays. The version number cannot
        // tell the two apart (a card created again starts its versions over).
        if (deleting && snap.get(id) === deleting) snap.delete(id);
        // The event for this delete is still to come. It must not be read as
        // another device deleting the card, should it be created again first.
        if (!echoSeen && cardSnapshot === snap) {
          awaitDeleteEcho(id, order);
        }
      }
    })
  );

  if (cardSnapshot !== snap) return "refused";
  return allOk ? "saved" : "failed";
}

// ── Metrics ────────────────────────────────────────────────────────────────────
// One row per account holding streaks, completed cards, daily snapshots and
// focus sessions. Every device adds to it, so a save never replaces the row
// with one device's copy: it reads the row, merges the two (mergeMetrics keeps
// every record either side holds) and writes the result. A new device, whose
// own metrics are empty, therefore writes nothing over the history.

type CloudMetrics = { ok: true; metrics: MetricsState | null } | { ok: false };

async function readCloudMetrics(client: NonNullable<typeof supabase>, userId: string): Promise<CloudMetrics> {
  const { data, error } = await Promise.resolve(
    client.from("metrics").select("metrics").eq("user_id", userId).single()
  ).then((res) => res, (thrown: unknown) => ({ data: null, error: (thrown ?? new Error("request failed")) as { code?: string } }));
  if (error) {
    // No row: a new account.
    if ((error as { code?: string }).code === "PGRST116") return { ok: true, metrics: null };
    console.error("Failed to load metrics from Supabase:", error);
    return { ok: false };
  }
  const metrics = (data as { metrics?: unknown } | null)?.metrics;
  return { ok: true, metrics: metrics && typeof metrics === "object" ? (metrics as MetricsState) : null };
}

// Load metrics from Supabase. Null when there are none, and also when they
// could not be read: callers merge what they get into what they hold, so the
// two cases need no telling apart here.
export async function loadMetricsFromSupabase(): Promise<MetricsState | null> {
  if (!supabase) return null;

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  const cloud = await readCloudMetrics(supabase, user.id);
  return cloud.ok ? cloud.metrics : null;
}

// Save metrics to Supabase, merged with what the server holds. `ownerId` is
// the account the metrics belong to, when the caller knows it: a save that
// waited in the debounce is dropped if another account has signed in since.
// Returns false, and writes nothing, when the server's copy cannot be read:
// writing then would replace metrics this device has never seen.
export async function saveMetricsToSupabase(metrics: MetricsState, ownerId?: string | null): Promise<boolean> {
  if (!supabase) return false;
  const client = supabase;

  const { data: { user } } = await client.auth.getUser();
  if (!user) return false;
  if (ownerId && user.id !== ownerId) return false;

  const cloud = await readCloudMetrics(client, user.id);
  if (!cloud.ok) return false;
  const merged = cloud.metrics ? mergeMetrics(metrics, cloud.metrics) : metrics;
  // Nothing this device holds is missing from the server.
  if (cloud.metrics && stableJson(merged) === stableJson(cloud.metrics)) return true;

  const { error } = await client
    .from("metrics")
    .upsert(
      {
        user_id: user.id,
        metrics: merged,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "user_id" }
    );

  if (error) {
    console.error("Failed to save metrics to Supabase:", error);
    return false;
  }

  return true;
}

// Append a completed focus session to the focus_sessions table (Phase 3).
//
// The table is the system of record for focus sessions — the CLI/MCP/API read
// and write it exclusively. The web still keeps its metrics-blob copy for the
// dashboards (flipping those readers to the table is a follow-up); this append
// is fire-and-forget so a failure can never break the focus-mode UX. RLS scopes
// the insert to the signed-in user; demo mode (no session) is a silent no-op.
export async function appendFocusSessionToSupabase(session: FocusSession): Promise<boolean> {
  if (!supabase) return false;

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return false;

  const { error } = await supabase.from("focus_sessions").insert({
    id: session.id,
    user_id: user.id,
    card_id: session.cardId,
    card_title: session.cardTitle,
    planned_minutes: session.plannedMinutes,
    started_at: session.startedAt,
    ended_at: session.endedAt,
    outcome: session.outcome,
    note: session.note ?? null,
    source: "web",
  });

  if (error) {
    console.error("Failed to append focus session to Supabase:", error);
    return false;
  }
  return true;
}

// ── Realtime ───────────────────────────────────────────────────────────────────

// Subscribe to board changes (multi-device / CLI / MCP sync): per-card events
// from the cards table + non-card state from app_state. Echoes of this
// client's own writes are dropped here (see "Own writes" above): by comparing
// values with what is in flight, by version once a write has been confirmed,
// and by the time and content each write carries when its event is late.
export function subscribeToBoardChanges(
  userId: string,
  handlers: BoardChangeHandlers
): (() => void) | null {
  if (!supabase) return null;

  boardHandlers = handlers;
  boardChannelState = "unknown";
  cardsChannelState = "unknown";
  const client = supabase; // Capture for closure

  // Rows carry their owner. The channel filter already asks for this account
  // only; this is the same check made here, where it cannot be misconfigured.
  const forThisAccount = (row: Record<string, unknown> | null | undefined): boolean => {
    const owner = row?.user_id;
    return typeof owner !== "string" || owner === userId;
  };

  const onCardUpsert = (payload: { new: Record<string, unknown> }, isInsert = false) => {
    const row = payload.new as unknown as CardRow;
    if (!row?.id || !row.card_json) return;
    if (!forThisAccount(payload.new)) return;
    const snap = cardSnapshot;
    if (!snap) {
      loadEvents?.events.push({ kind: "card", row, userId }); // A load in progress takes it in.
      return;
    }
    // The snapshot is another account's (the account changed in this tab and
    // this subscription has not been taken down yet).
    if (snapshotUserId !== userId) return;
    const version = Number(row.version);
    const prev = snap.get(row.id);
    if (prev && prev.version >= version) return; // Already confirmed (our own write) or stale.
    // An UPDATE for a card this client has deleted, while that delete's own
    // event is still to come: events arrive in commit order, so the update was
    // committed before the delete. The row is gone. Taking the event in would
    // bring the card back here and nowhere else. If the card has been created
    // again since (an undo), it would put the deleted row's content on the
    // new card.
    if (!isInsert && liveDeleteWaits(row.id).length > 0) return;
    // An UPDATE for a card this client has inserted a second time, while
    // that insert's own event is still to come: it was committed before the
    // insert, so it changed the earlier row of this id, which is gone. Taken
    // in, it would put the earlier row's content on the new card here and
    // nowhere else.
    if (!isInsert && awaitsInsertEcho(row.id)) return;
    const json = stableJson(row.card_json);
    const stamp = stampOf((row as { updated_at?: unknown }).updated_at);
    if (pendingCardWrites.get(row.id) === json && (stamp === null || stamp === pendingCardStamps.get(row.id))) {
      // Our own write, seen before its response. Record it and stop.
      snap.set(row.id, { json, version, seq: prev?.seq ?? 0 });
      return;
    }
    // Our own older write, seen late. Versions start again when a card is
    // deleted and created again, so version alone does not catch this one.
    if (stamp !== null && ownCardWrites.has(`${row.id}:${stamp}:${json}`)) return;

    const seq = ++syncSeq;
    snap.set(row.id, { json, version, seq });
    removedSeq.delete(row.id);
    const bases = prev ? { [row.id]: JSON.parse(prev.json) as Card } : undefined;
    handlers.onCards({ upserts: [row.card_json], removes: [], bases, seq });
  };

  // Events arrive in the order the server committed them, and a card can only
  // be inserted again after it was deleted. So once an INSERT for an id is
  // here, the event of every delete committed BEFORE that insert has either
  // arrived or been lost, and is no longer awaited. A delete this client sent
  // after the insert is still awaited: this may be the late event of an
  // insert of its own that the delete then removed. Which deletes came first
  // is known only for this client's own inserts (by the order it sent its
  // writes in). Another writer's insert ends every wait, the choice that
  // cannot leave a card here that the server has lost.
  const onCardInsert = (payload: { new: Record<string, unknown> }) => {
    const row = payload.new as { id?: string; card_json?: Card; updated_at?: unknown } | null;
    const id = row?.id;
    if (!forThisAccount(payload.new) || (cardSnapshot && snapshotUserId !== userId)) return;
    const stamp = stampOf(row?.updated_at);
    const ownKey =
      id && stamp !== null && row?.card_json !== undefined ? `${id}:${stamp}:${stableJson(row.card_json)}` : undefined;
    // The event of an insert of ours that was being waited for.
    if (id && ownKey !== undefined && awaitedInsertEchoes.get(id)?.key === ownKey) awaitedInsertEchoes.delete(id);
    if (id && cardSnapshot && awaitedDeleteEchoes.has(id)) {
      const sentAs = ownKey !== undefined ? ownCardWrites.get(ownKey) : undefined;
      const kept = sentAs !== undefined ? liveDeleteWaits(id).filter((w) => w.order > sentAs) : [];
      if (kept.length > 0) awaitedDeleteEchoes.set(id, kept);
      else awaitedDeleteEchoes.delete(id);
    }
    onCardUpsert(payload, true);
  };

  const onCardDelete = (payload: { old: Record<string, unknown> }) => {
    const old = payload.old as { user_id?: string; id?: string };
    if (!old?.id) return;
    if (old.user_id && old.user_id !== userId) return;
    const snap = cardSnapshot;
    if (!snap) {
      loadEvents?.events.push({ kind: "delete", id: old.id, userId });
      return;
    }
    if (snapshotUserId !== userId) return;
    const deleting = pendingCardDeletes.get(old.id);
    if (deleting !== undefined) {
      deleteEchoSeenInFlight.add(old.id);
      const entry = snap.get(old.id);
      if (!entry || entry.version === deleting) {
        // Our own delete, seen before its response (or another writer's
        // delete of the same version: the user has what they asked for).
        snap.delete(old.id);
        return;
      }
      // The row moved on after our delete was sent, and that newer version
      // was handed to the app, which shows the card again. Our delete cannot
      // have removed it (it names the older version), so this is another
      // writer's delete and the app has to be told.
      const seq = ++syncSeq;
      snap.delete(old.id);
      removedSeq.set(old.id, seq);
      handlers.onCards({ upserts: [], removes: [old.id], seq });
      return;
    }
    // Our own confirmed delete, seen after its response. The card may have
    // been created again since (an undo), so this is checked before the
    // snapshot is: the event must not remove the new card.
    const waits = liveDeleteWaits(old.id);
    if (waits.length > 0) {
      waits.shift();
      if (waits.length === 0) awaitedDeleteEchoes.delete(old.id);
      return;
    }
    // An insert of ours whose own event is still to come: this delete was
    // committed before it, so it removed an earlier row of the same id.
    if (awaitsInsertEcho(old.id)) return;
    if (!snap.has(old.id)) return; // Nothing here to remove.
    const seq = ++syncSeq;
    snap.delete(old.id);
    removedSeq.set(old.id, seq);
    handlers.onCards({ upserts: [], removes: [old.id], seq });
  };

  // One realtime binding that the server rejects (e.g. a table missing from
  // the supabase_realtime publication) kills its WHOLE channel — and a bare
  // .subscribe() surfaces nothing. That exact failure hid for months on the
  // app_state subscription. Two defenses, learned the hard way:
  //   1. cards and app_state subscribe on SEPARATE channels, so a poisoned
  //      binding on one can never silence the other;
  //   2. subscription status errors are logged, never swallowed.
  // Realtime does not replay: a change made while a channel was not joined
  // has no event, ever. So each time a channel reports that it is joined, the
  // server is read again and the differences are delivered (catchUpWithCloud).
  // The first time covers the gap between the load and the subscription going
  // live; every later time is a reconnection, after which the events this
  // client was still waiting for are known to be lost.
  const logStatus = (label: "cards" | "board") => {
    const setState = (state: ChannelState) => {
      if (boardHandlers !== handlers) return;
      if (label === "board") boardChannelState = state;
      else cardsChannelState = state;
    };
    return (status: string, err?: Error) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.error(`Realtime ${label} subscription failed:`, status, err ?? "");
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        // Not joined: from now on a change made elsewhere has no event. The
        // next save reads cards and board before it writes, and for as long
        // as the board channel stays down every board save reads the board
        // row first (see readBoardBeforeWrite).
        setState("down");
        if (boardHandlers === handlers && cardSnapshot) catchUpDue = true;
      }
      if (status === "SUBSCRIBED") {
        if (boardHandlers !== handlers) return;
        setState("joined");
        // Every join drops what was still awaited, the first one included: a
        // write made before the channel was joined has no event coming, and
        // after a reconnection the events in flight are lost. What this
        // channel was waiting for goes at once, so that an event arriving
        // ahead of the catch-up is not taken for an older one.
        if (label === "board") {
          awaitedBoardEchoes.length = 0;
          boardReadAhead = null;
        } else {
          awaitedDeleteEchoes.clear();
          awaitedInsertEchoes.clear();
        }
        // Both channels report here, and `eventsLost` drops every awaited
        // echo, cards and board alike, even when only one of the two had
        // dropped. An echo of ours that does still arrive on the other is
        // then delivered as a change from elsewhere with the content the app
        // already holds, which merges to nothing.
        if (cardSnapshot) requestCloudCatchUp({ eventsLost: true });
        else if (loadEvents) catchUpWhenLoaded = true;
      }
    };
  };

  // A tab in the background can have its connection suspended without the
  // channel ever reporting it, and a laptop that slept comes back the same
  // way. Coming back after a while, or back online, reads the server again.
  let hiddenSince: number | null =
    typeof document !== "undefined" && document.visibilityState === "hidden" ? Date.now() : null;
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      hiddenSince = Date.now();
      return;
    }
    const away = hiddenSince === null ? 0 : Date.now() - hiddenSince;
    hiddenSince = null;
    // After that long in the background the connection may have been
    // suspended without a word: what was still awaited is taken as lost.
    if (away >= HIDDEN_CATCH_UP_MS) requestCloudCatchUp({ eventsLost: true });
  };
  const onOnline = () => requestCloudCatchUp({ eventsLost: true });
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibilityChange);
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);

  const cardsChannel = client
    .channel(`cards_changes:${userId}`)
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "cards", filter: `user_id=eq.${userId}` },
      onCardInsert
    )
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "cards", filter: `user_id=eq.${userId}` },
      (payload) => onCardUpsert(payload)
    )
    .on(
      "postgres_changes",
      // Realtime DELETE payloads only carry the old PK (no filter support);
      // scope-check in the handler instead.
      { event: "DELETE", schema: "public", table: "cards" },
      onCardDelete
    )
    .subscribe(logStatus("cards"));

  const boardChannel = client
    .channel(`board_changes:${userId}`)
    .on(
      "postgres_changes",
      { event: "UPDATE", schema: "public", table: "app_state", filter: `user_id=eq.${userId}` },
      (payload) => {
        const newState = (payload.new as { state?: AppState })?.state;
        if (!newState) return;
        if (!forThisAccount(payload.new)) return;
        // No load has finished, so there is no board to compare this with or
        // merge it into. The load in progress takes it into its result.
        if (!cardSnapshot) {
          loadEvents?.events.push({ kind: "board", state: newState, userId });
          return;
        }
        if (snapshotUserId !== userId) return;
        // Strip any legacy cards array (pre-cleanup blobs) — cards arrive
        // through the cards-table events, never through the blob.
        const nonCards = stripCards(newState);
        const json = stableJson(nonCards);
        const now = Date.now();
        while (awaitedBoardEchoes.length > 0 && awaitedBoardEchoes[0].until <= now) awaitedBoardEchoes.shift();
        const stamp = stampOf((payload.new as { updated_at?: unknown }).updated_at);
        // The event of a save of ours that was confirmed earlier (the time it
        // carries and its content both match). It, and any save of ours
        // before it, is no longer awaited.
        const awaited = awaitedBoardEchoes.findIndex((w) => w.stamp === stamp && w.json === json);
        if (awaited >= 0) {
          awaitedBoardEchoes.splice(0, awaited + 1);
          return;
        }
        if (json === pendingBoardJson && stamp === pendingBoardStamp) {
          // Our own save, seen before its response, or after a response that
          // was an error or never came. (Matched on the time it was sent with
          // as well as its content: the event of an earlier save of the same
          // content, or another writer's, is not this one.) Events come in commit order, so this
          // is the newest board the server holds so far, and the save did land.
          // The write is settled: its marker goes, so no later read takes it
          // for a write that is still unanswered.
          lastSyncedNonCardsJson = json;
          boardEchoSeen = true;
          boardOutcomeUnknown = false;
          pendingBoardJson = null;
          pendingBoardStamp = null;
          return;
        }
        if (boardReadAhead && boardReadAhead.until <= now) boardReadAhead = null;
        // The event of the board a catch-up read ahead of. Everything that
        // arrives from here on was committed after it.
        if (json === boardReadAhead?.json && stamp === boardReadAhead.stamp) boardReadAhead = null;
        if (json === lastSyncedNonCardsJson) return; // Nothing new.
        // Our own older save, seen after a newer one was confirmed.
        if (stamp !== null && ownBoardWrites.has(`${stamp}:${json}`)) return;

        // Another writer's board.
        const waiting = awaitedBoardEchoes[0];
        // Committed before a board that a catch-up has already read and
        // handed over (see boardReadAhead): that board replaced this one.
        // (A save of ours that was confirmed before the read is still dealt
        // with below: this event may be older than that save too.)
        if (boardReadAhead && (!waiting || waiting.at > boardReadAhead.at)) {
          requestCloudCatchUp();
          return;
        }
        if (waiting) {
          // It arrived before the event of a save of ours that the server has
          // confirmed, so it was committed BEFORE that save and the server
          // holds ours. Their change still reaches the app, merged against
          // the board the server held before our save. The merged board
          // differs from ours, so the next save writes it and their change is
          // not lost to our overwrite.
          // If a read has since shown a board committed after our save, the
          // app already has that one, and this older board must not put its
          // values back over it: the newer board's change is laid on top
          // before it is handed over.
          const base = JSON.parse(waiting.base) as NonCardState;
          const board = waiting.newer
            ? mergeRemoteChange(
                nonCards,
                JSON.parse(waiting.newer.base) as NonCardState,
                JSON.parse(waiting.newer.board) as NonCardState
              )
            : nonCards;
          waiting.base = json;
          // Should the awaited event have been missed, this board is newer
          // than ours and not older. The next read tells.
          requestCloudCatchUp();
          boardSeq = ++syncSeq;
          handlers.onBoard(board, base, boardSeq);
          return;
        }
        const base = lastKnownBoard();
        // A write of ours without an answer may be part of this board. What it
        // holds is then our own older value and not their change, so only what
        // differs from that write is handed over (as in settleBoardFromRow).
        const unanswered = unansweredBoard();
        const board = unanswered ? mergeRemoteChange(base, unanswered, nonCards) : nonCards;
        // Laying our write on their board changes nothing: theirs already holds it.
        if (unanswered && stableJson(mergeRemoteChange(nonCards, base, unanswered)) === json) landedBoardStamp = pendingBoardStamp;
        lastSyncedNonCardsJson = json;
        boardSeq = ++syncSeq;
        handlers.onBoard(board, base, boardSeq);
      }
    )
    .subscribe(logStatus("board"));

  return () => {
    // Only if a newer subscription has not already taken over.
    if (boardHandlers === handlers) {
      boardHandlers = null;
      boardChannelState = "unknown";
      cardsChannelState = "unknown";
    }
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibilityChange);
    if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
    void client.removeChannel(cardsChannel);
    void client.removeChannel(boardChannel);
  };
}

// ── Catch-up ───────────────────────────────────────────────────────────────────
// Reads the cards and the board again and delivers what differs from the
// snapshot through the same handlers realtime uses, with the same bases and
// sequence numbers. The app merges each change into what it holds, so undo
// history and edits not yet saved are kept, exactly as for a realtime event.
//
// It runs in the queue saves run in, so no write of this client's own is in
// flight while it reads: a row that differs from the snapshot is then another
// writer's, or a write of ours whose answer never came. A card write like
// that still carries its marker and is left to the next save, which settles
// it first. A board write like that is settled here, by what the board row
// holds (see the board step below).
// Realtime events can still arrive during the read. A row or board they
// changed meanwhile is left alone: the event is at least as new as the read.
//
// A catch-up is "due" from the moment this client may have missed a change
// (a channel dropped or joined, the tab came back, the browser came back
// online, a save failed, a command bar run finished) until a read has
// succeeded. While one is due, a save reads before it writes (see runSave).

const HIDDEN_CATCH_UP_MS = 30_000;
const CATCH_UP_DELAY_MS = 200;
let catchUpTimer: ReturnType<typeof setTimeout> | null = null;
// The connection was down: events still awaited will never come.
let catchUpEventsLost = false;
// The server may hold changes this client has not been told about.
let catchUpDue = false;
/**
 * Ask for a catch-up soon. Requests made close together become one read.
 * Called when realtime reconnects, when the tab comes back, and by the
 * command bar when a run finishes (its changes are made on the server).
 */
export function requestCloudCatchUp(options: { eventsLost?: boolean } = {}): void {
  if (!supabase || !boardHandlers) return;
  if (options.eventsLost) catchUpEventsLost = true;
  catchUpDue = true;
  if (catchUpTimer) return;
  catchUpTimer = setTimeout(() => {
    catchUpTimer = null;
    // A save that started in the meantime has done the read already.
    if (catchUpDue) void catchUpWithCloud();
  }, CATCH_UP_DELAY_MS);
}

type BoardRow = { state?: AppState | null; updated_at?: unknown };

// What a read of the board row says, set against what this client believes.
// The caller has checked that no event changed that belief during the read,
// and that no board write of this client's is in flight.
function settleBoardFromRow(boardRow: BoardRow & { state: AppState }, deliver: BoardChangeHandlers, eventsLost: boolean): void {
  const nonCards = stripCards(boardRow.state);
  const json = stableJson(nonCards);
  const stamp = stampOf(boardRow.updated_at);
  // An event is on its way for what the row holds only if realtime was
  // delivering when it was written, as far as this client can tell.
  const delivering = !eventsLost && boardChannelState !== "down";
  if (boardOutcomeUnknown && stamp !== null && stamp === pendingBoardStamp && json === pendingBoardJson) {
    // The write that got no answer did land, and nothing has replaced it.
    // It is now a confirmed save like any other: unless the connection was
    // down, its event is still to come, and another writer's board that
    // arrives before it was committed before it (see awaitedBoardEchoes).
    if (delivering && lastSyncedNonCardsJson !== null) {
      awaitedBoardEchoes.push({
        json,
        stamp,
        base: lastSyncedNonCardsJson,
        until: Date.now() + BOARD_ECHO_WAIT_MS,
        at: ++echoOrder,
      });
    }
    lastSyncedNonCardsJson = json;
    pendingBoardJson = null;
    pendingBoardStamp = null;
    boardOutcomeUnknown = false;
  } else if (json !== lastSyncedNonCardsJson) {
    const before = lastSyncedNonCardsJson;
    const base = lastKnownBoard();
    // Only a write that is still unanswered counts. One whose event has
    // arrived, or that a read has settled, plays no part here.
    const unanswered = unansweredBoard();
    lastSyncedNonCardsJson = json;
    if (stamp === null || !ownBoardWrites.has(`${stamp}:${json}`)) {
      // Another writer's board. If a write of ours has no answer, theirs
      // went in instead of it or on top of it, and which cannot be told
      // from here. Either way that write is not sent again as it was: the
      // app merges their change into what it holds, and the merged board
      // is what the next save writes.
      // If theirs went on top of ours, it carries the values we sent, and
      // those are not their change: handed over as theirs, an older value
      // of our own would beat what the user has typed since. So what is
      // handed over is only what differs from the values we sent, laid on
      // the board this client last knew. (Where their board equals ours,
      // that is the last known value, and the app keeps its own.)
      const board = unanswered ? mergeRemoteChange(base, unanswered, nonCards) : nonCards;
      pendingBoardJson = null;
      pendingBoardStamp = null;
      boardOutcomeUnknown = false;
      // A save of ours whose event is still awaited was committed before
      // this board. Events that arrive ahead of that save's own are older
      // still (see awaitedBoardEchoes).
      if (before) for (const w of awaitedBoardEchoes) w.newer = { base: w.newer?.base ?? before, board: json };
      // And any other board event that arrives ahead of this board's own
      // event is older than it (see boardReadAhead).
      boardReadAhead = delivering
        ? { json, stamp, until: Date.now() + BOARD_READ_AHEAD_MS, at: ++echoOrder }
        : null;
      boardSeq = ++syncSeq;
      (boardHandlers ?? deliver).onBoard(board, base, boardSeq);
    }
  }
  // Otherwise the server holds the board this client last recorded. A write
  // with no answer did not land; its marker stays and the next save sends
  // the board again, over a board that has just been read.
}

// The board row has no version to compare, so a board write replaces
// whatever the server holds. With realtime joined, another device's board is
// known by its event before this client writes. Without it (before the first
// join, or while the channel is down) the row is read here, just before the
// write, and settled exactly as a catch-up settles it.
// This narrows the gap to the moment between the read and the write. It does
// not close it: only a compare-and-swap on app_state can (see "Known limits"
// in docs/SUPABASE.md).
async function readBoardBeforeWrite(
  client: NonNullable<typeof supabase>,
  snap: NonNullable<typeof cardSnapshot>,
  userId: string
): Promise<"read" | "failed" | "reset"> {
  const boardBefore = lastSyncedNonCardsJson;
  const boardUnknownBefore = boardOutcomeUnknown;
  const { data, error } = await Promise.resolve(
    client.from("app_state").select("state, updated_at").eq("user_id", userId).maybeSingle()
  ).then((res) => res, (thrown: unknown) => ({ data: null, error: thrown ?? new Error("request failed") }));
  if (cardSnapshot !== snap) return "reset";
  if (error) {
    console.error("Failed to read the board before saving it:", error);
    return "failed";
  }
  const deliver = boardHandlers;
  const boardRow = data as BoardRow | null;
  if (
    deliver &&
    boardRow?.state &&
    lastSyncedNonCardsJson === boardBefore &&
    boardOutcomeUnknown === boardUnknownBefore
  ) {
    settleBoardFromRow(boardRow as BoardRow & { state: AppState }, deliver, false);
  }
  return "read";
}

/** Read the server now and deliver the differences. False when nothing could be read. */
export function catchUpWithCloud(): Promise<boolean> {
  const step = () => doCatchUp().then((result) => result === "done");
  const run = saveInFlight.then(step, step);
  saveInFlight = run.catch(() => false);
  return run;
}

// "done": the server was read and the differences delivered.
// "failed": the read was tried and what the server holds is not known.
// "skipped": there was nothing to read for (no snapshot, no subscription to
// deliver to, or an account that is not the snapshot's). A save that follows
// makes its own checks.
type CatchUpResult = "done" | "failed" | "skipped";

async function doCatchUp(): Promise<CatchUpResult> {
  if (!supabase) return "skipped";
  const client = supabase;
  const snap = cardSnapshot;
  const owner = snapshotUserId;
  if (!snap || !owner || !boardHandlers) return "skipped";
  const eventsLost = catchUpEventsLost;
  catchUpEventsLost = false;
  // Cleared before the read: a request that arrives while it is in flight
  // asks for another one.
  catchUpDue = false;
  const stillDue = () => {
    // Nothing was read. The next save, or whatever asks next, tries again.
    if (cardSnapshot !== snap) return;
    catchUpDue = true;
    if (eventsLost) catchUpEventsLost = true;
  };

  // The rows are asked for by account. If another account has signed in, the
  // answer would be empty and would read as "every card was deleted".
  let signedIn: string | null = null;
  let authError: unknown = null;
  try {
    const res = await client.auth.getUser();
    signedIn = res.data.user?.id ?? null;
    authError = (res as { error?: unknown }).error ?? null;
  } catch {
    stillDue();
    return "failed";
  }
  if (cardSnapshot !== snap) return "skipped";
  if (signedIn !== owner) {
    stillDue();
    // The account could not be checked (offline), as opposed to signed out
    // or another account, which the save that follows refuses by itself.
    return !signedIn && authError && !isSignedOut(authError) ? "failed" : "skipped";
  }

  const cardsBefore = new Map(snap);
  const boardBefore = lastSyncedNonCardsJson;
  const boardUnknownBefore = boardOutcomeUnknown;
  const thrown = (error: unknown) => ({ data: null, error: error ?? new Error("request failed") });
  const [cardsRes, boardRes] = await Promise.all([
    readAllCards(client, owner, "id, card_json, version, updated_at"),
    Promise.resolve(
      client.from("app_state").select("state, updated_at").eq("user_id", owner).maybeSingle()
    ).then((res) => res, thrown),
  ]);
  // A load or reset took over while this was reading.
  if (cardSnapshot !== snap) return "skipped";
  const deliver = boardHandlers;
  if (!deliver) {
    stillDue();
    return "skipped";
  }
  if (cardsRes.error || boardRes.error) {
    console.error("Failed to catch up with the server:", cardsRes.error ?? boardRes.error);
    stillDue();
    return "failed";
  }

  if (eventsLost) {
    awaitedDeleteEchoes.clear();
    awaitedInsertEchoes.clear();
    awaitedBoardEchoes.length = 0;
    boardReadAhead = null;
  }

  // Cards. Everything found is one server change with one number.
  type ReadRow = CardRow & { updated_at?: unknown };
  const read = (cardsRes.data ?? []) as ReadRow[];
  const rows = new Map(read.map((row) => [row.id, row]));
  const outcomeUnknown = (id: string) => pendingCardWrites.has(id) || pendingCardDeletes.has(id);
  const seq = syncSeq + 1;
  const upserts: Card[] = [];
  const removes: string[] = [];
  const bases: Record<string, Card> = {};
  for (const [id, row] of rows) {
    if (!row.card_json || outcomeUnknown(id)) continue;
    const prev = snap.get(id);
    if (prev !== cardsBefore.get(id)) continue; // An event got there during the read.
    const version = Number(row.version);
    const json = stableJson(row.card_json);
    if (prev?.version === version && prev.json === json) continue;
    const stamp = stampOf(row.updated_at);
    if (prev && stamp !== null && ownCardWrites.has(`${id}:${stamp}:${json}`)) {
      // A write of this client's own. The app holds it already; the next
      // save sends whatever has changed since.
      snap.set(id, { json, version, seq: prev.seq });
      continue;
    }
    snap.set(id, { json, version, seq });
    removedSeq.delete(id);
    if (prev) bases[id] = JSON.parse(prev.json) as Card;
    upserts.push(row.card_json);
  }
  // A card the snapshot holds and the read does not was deleted elsewhere.
  // That only follows when the read is the whole table. One that was cut
  // short (see readAllCards) says nothing about the cards past the cut, so
  // nothing is removed on the strength of it.
  const wholeTable = cardsRes.complete;
  if (!wholeTable) {
    console.error(`The catch-up read returned ${read.length} cards, which may not be all of them. No card was removed.`);
  }
  for (const [id, prev] of wholeTable ? cardsBefore : []) {
    if (rows.has(id) || outcomeUnknown(id)) continue;
    if (snap.get(id) !== prev) continue;
    // Deleted by another writer, and the event never came.
    snap.delete(id);
    removedSeq.set(id, seq);
    removes.push(id);
  }
  if (upserts.length > 0 || removes.length > 0) {
    syncSeq = seq;
    deliver.onCards({ upserts, removes, bases: Object.keys(bases).length > 0 ? bases : undefined, seq });
  }

  // Board. Left alone if an event changed what is known of it during the read.
  // No board write of ours is in flight here (this runs in the save queue),
  // so a marker still set belongs to a write that got an error or no answer.
  const boardRow = boardRes.data as BoardRow | null;
  if (
    boardRow?.state &&
    cardSnapshot === snap &&
    lastSyncedNonCardsJson === boardBefore &&
    boardOutcomeUnknown === boardUnknownBefore
  ) {
    settleBoardFromRow(boardRow as BoardRow & { state: AppState }, deliver, eventsLost);
  }
  return "done";
}

// ── Debounced save plumbing ────────────────────────────────────────────────────

// Debounced save to avoid too many writes
// Uses requestIdleCallback after debounce so JSON.stringify (the diff runs
// serialization) never blocks drag interactions.
const hasIdleCallback = typeof requestIdleCallback === "function";

// A state on its way to the server: what to save, what it had seen of the
// server, whose board it is, and its place among the states handed over.
type QueuedSave = { state: AppState; seq: number; owner: string; token: number };

let stateTimeout: ReturnType<typeof setTimeout> | null = null;
let stateIdleHandle: number | null = null;
let metricsTimeout: ReturnType<typeof setTimeout> | null = null;
let queuedSave: QueuedSave | null = null;
let queuedMetrics: { metrics: MetricsState; owner: string | null } | null = null;
// Metrics saves sent and not yet answered, counted for this session only.
let metricsSending = 0;
let metricsSession = 0;
const SAVE_DEBOUNCE_MS = 1000;

// The newest state handed over is the only one whose result counts: an older
// save finishing, well or badly, says nothing about the changes made since.
let latestToken = 0;
// The newest state handed over has not been saved.
let unsaved = false;
// How many times in a row the newest state has failed to save.
let saveFailures = 0;
// The state that failed, waiting to be sent again.
let retrySave: QueuedSave | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
// Quickly at first (a dropped request), then spaced out (a server or a
// connection that is down), for as long as the board is open.
const SAVE_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000];
const SAVE_RETRY_EVERY_MS = 60_000;
// One failure is usually a blip the first retry clears. The status says
// "could not save" from the second failure in a row.
const FAILURES_BEFORE_NOTICE = 2;

function cancelStateIdle(): void {
  if (stateIdleHandle !== null) {
    if (hasIdleCallback) cancelIdleCallback(stateIdleHandle);
    else clearTimeout(stateIdleHandle);
    stateIdleHandle = null;
  }
}

// A page in the background, or a busy one, may get no idle time for a long
// while. The save waits for an idle moment, but not longer than this.
const IDLE_WAIT_MS = 2000;

function scheduleIdle(fn: () => void): number {
  if (hasIdleCallback) return requestIdleCallback(fn, { timeout: IDLE_WAIT_MS });
  return window.setTimeout(fn, 0) as unknown as number;
}

function clearRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  if (retrySave && typeof window !== "undefined") window.removeEventListener("online", retrySaveNow);
  retrySave = null;
}

// Send one state and act on what became of it.
function startSave(save: QueuedSave): void {
  publishStatus();
  // A state that came from the server is queued without a word (see
  // debouncedSaveToSupabase). If it does hold something the server lacks, the
  // owner has unsaved changes from the moment the save finds that out.
  const onWrite = () => {
    setUnsaved(true);
    publishStatus();
  };
  void runSave(save.state, save.seq, save.owner, onWrite)
    .then(
      (outcome) => outcome,
      (error: unknown): SaveOutcome => {
        // A save reports failure by its result. Should one ever reject
        // instead, the rejection is logged here and not left unhandled.
        console.error("Cloud save failed:", error);
        return "failed";
      }
    )
    .then((outcome) => {
      // A newer state has been handed over since, or the session has ended:
      // this result is about changes that are no longer the latest.
      if (save.token === latestToken) {
        if (outcome === "saved") {
          saveFailures = 0;
          // If the save met another writer's change, that change was handed
          // to the app and this state's version of it was not written. The
          // app queues the merged state once it has rendered, a moment from
          // now. Until that state lands the owner's edit is only in this tab.
          if (save.seq >= syncSeq) setUnsaved(false);
        } else if (outcome === "failed") {
          // The same state again, later. A newer state replaces it: handing
          // one over clears the retry (see debouncedSaveToSupabase).
          saveFailures += 1;
          setUnsaved(true);
          const delay = SAVE_RETRY_DELAYS_MS[saveFailures - 1] ?? SAVE_RETRY_EVERY_MS;
          clearRetry();
          retrySave = save;
          retryTimer = setTimeout(retrySaveNow, delay);
          // Coming back online is the moment to try, whatever the timer says.
          if (typeof window !== "undefined") window.addEventListener("online", retrySaveNow);
        }
        // "refused": nothing was attempted, and the same state would be
        // refused again. The app hands over a new one when a load answers.
      }
      publishStatus();
    });
}

/** Send the state that failed to save again now, without waiting for its timer. */
export function retrySaveNow(): void {
  const save = retrySave;
  if (!save) return;
  clearRetry();
  if (save.token === latestToken) startSave(save);
}

// `stateSeq` and `ownerId`: see saveStateToSupabase. They travel with the
// state they describe, through the debounce, a flush and any retry.
// `changedHere` is false for a state that differs from the last one handed
// over only by what the server sent (a load, a change made elsewhere). It is
// queued like any other, because it may hold local work merged with that
// change, but it is not in itself something the owner has yet to save: the
// status stays as it was, and closing the tab asks nothing, unless the save
// finds that there is something to send.
export function debouncedSaveToSupabase(state: AppState, stateSeq: number, ownerId: string, changedHere = true): void {
  // Demo mode: there is nowhere to save to and nothing to report.
  if (!supabase) return;
  queuedSave = { state, seq: stateSeq, owner: ownerId, token: ++latestToken };
  // This state has everything the failed one had, and more.
  clearRetry();
  if (changedHere) setUnsaved(true);
  if (stateTimeout) clearTimeout(stateTimeout);
  cancelStateIdle();
  stateTimeout = setTimeout(() => {
    stateTimeout = null;
    // The state stays queued until the save actually starts, so a flush
    // between this timer and the idle callback still finds it.
    stateIdleHandle = scheduleIdle(() => {
      stateIdleHandle = null;
      const pending = queuedSave;
      queuedSave = null;
      if (pending) startSave(pending);
    });
  }, SAVE_DEBOUNCE_MS);
  publishStatus();
}

export function debouncedSaveMetricsToSupabase(metrics: MetricsState): void {
  // The account these metrics belong to is the one signed in now, not the
  // one signed in when the timer fires.
  queuedMetrics = { metrics, owner: getStorageUserId() };
  if (metricsTimeout) clearTimeout(metricsTimeout);
  metricsTimeout = setTimeout(flushSaveMetricsToSupabase, SAVE_DEBOUNCE_MS);
}

/** Send the metrics that are waiting now. Metrics that could not be saved wait for the next flush. */
export function flushSaveMetricsToSupabase(): void {
  if (metricsTimeout) clearTimeout(metricsTimeout);
  metricsTimeout = null;
  const pending = queuedMetrics;
  queuedMetrics = null;
  if (!pending) return;
  const session = metricsSession;
  metricsSending += 1;
  void saveMetricsToSupabase(pending.metrics, pending.owner)
    .catch((error: unknown) => {
      console.error("Failed to save metrics to Supabase:", error);
      return false;
    })
    .then((saved) => {
      if (session !== metricsSession) return; // The session ended meanwhile.
      metricsSending -= 1;
      // Newer metrics hold everything these do.
      if (!saved && !queuedMetrics) queuedMetrics = pending;
    });
}

export function flushSaveToSupabase(): void {
  if (stateTimeout) {
    clearTimeout(stateTimeout);
    stateTimeout = null;
  }
  cancelStateIdle();
  const pending = queuedSave;
  queuedSave = null;
  if (pending) startSave(pending);
  // A state waiting for its retry gets its chance too: the tab may be closing.
  else retrySaveNow();
}

/**
 * Send whatever is waiting, board and metrics, and say whether everything has
 * reached the server. For the moment before the cloud session is ended by
 * choice (signing out): ending it drops what is queued or waiting for its
 * retry, so the owner should hear first if it could not be saved. Waits
 * `waitMs` at most, and not at all when the browser is offline.
 */
export function finishSaving(waitMs = 4000): Promise<boolean> {
  const allSaved = () => !unsaved && !queuedMetrics && metricsSending === 0;
  if (allSaved()) return Promise.resolve(true);
  if (!isOnline()) return Promise.resolve(false);
  if (unsaved) flushSaveToSupabase();
  flushSaveMetricsToSupabase();
  return new Promise((resolve) => {
    const started = Date.now();
    const check = setInterval(() => {
      // The save met another writer's change, and the app has queued the
      // merged state since: that one goes at once too.
      if (queuedSave) flushSaveToSupabase();
      const waiting = unsaved || metricsSending > 0;
      if (waiting && Date.now() - started < waitMs) return;
      clearInterval(check);
      resolve(allSaved());
    }, 50);
  });
}

/**
 * Drop any pending Supabase state save without flushing. Used to prevent
 * the initial empty-default state from wiping cloud data during the race
 * window between mount and first cloud-load completion.
 * Whether there are unsaved changes is not altered: dropping a state does not
 * save it. The state the app hands over next settles that.
 */
export function cancelPendingSaveToSupabase(): void {
  if (stateTimeout) {
    clearTimeout(stateTimeout);
    stateTimeout = null;
  }
  cancelStateIdle();
  queuedSave = null;
  clearRetry();
}

/**
 * The board for this account is going away: sign-out, or another account
 * taking over the tab. Nothing queued for it may run afterwards, and nothing
 * this client knew about its server state is kept for the next account.
 */
export function endCloudSession(): void {
  // Saves still in flight finish, but their results no longer count.
  latestToken += 1;
  if (metricsTimeout) clearTimeout(metricsTimeout);
  metricsTimeout = null;
  queuedMetrics = null;
  metricsSending = 0;
  metricsSession += 1;
  // Also drops the queued save and any retry (cancelPendingSaveToSupabase).
  resetCloudSyncState();
  saveFailures = 0;
  loadPhase = "none";
  setUnsaved(false);
  publishStatus();
}

// ── Sync status ────────────────────────────────────────────────────────────────
// What the board shows about saving: one small surface, fed from here.

export type SyncStatus = {
  /**
   * off: nothing to sync (demo mode, or no board open).
   * connecting: the first load has not answered yet.
   * unavailable: the load failed. The board on screen is this device's copy
   *   and nothing is saved until a load succeeds.
   * saved, saving: the normal course.
   * offline: the browser is offline.
   * failed: the last saves failed. They are being tried again.
   */
  state: "off" | "connecting" | "unavailable" | "saved" | "saving" | "offline" | "failed";
  /** Changes made here have not reached the server. */
  unsaved: boolean;
};

let loadPhase: "none" | "loading" | "loaded" | "failed" = "none";
let currentStatus: SyncStatus = { state: "off", unsaved: false };
const statusListeners = new Set<() => void>();

function setLoadPhase(phase: typeof loadPhase): void {
  loadPhase = phase;
  publishStatus();
}

function isOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function workOutStatus(): SyncStatus {
  if (!supabase || loadPhase === "none") return { state: "off", unsaved: false };
  if (!isOnline()) return { state: "offline", unsaved };
  if (loadPhase === "loading") return { state: "connecting", unsaved };
  if (loadPhase === "failed") return { state: "unavailable", unsaved };
  if (!unsaved) return { state: "saved", unsaved };
  if (saveFailures >= FAILURES_BEFORE_NOTICE) return { state: "failed", unsaved };
  return { state: "saving", unsaved };
}

function publishStatus(): void {
  const next = workOutStatus();
  if (next.state === currentStatus.state && next.unsaved === currentStatus.unsaved) return;
  currentStatus = next;
  for (const listener of [...statusListeners]) listener();
}

/** The same object until something changes, so it can back useSyncExternalStore. */
export function getSyncStatus(): SyncStatus {
  return currentStatus;
}

export function subscribeSyncStatus(listener: () => void): () => void {
  if (statusListeners.size === 0 && typeof window !== "undefined") {
    window.addEventListener("online", publishStatus);
    window.addEventListener("offline", publishStatus);
    // The connection may have changed while nobody was listening.
    publishStatus();
  }
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
    if (statusListeners.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("online", publishStatus);
      window.removeEventListener("offline", publishStatus);
    }
  };
}

// The browser asks before closing a tab that has changes the server does not
// have. The listener is only in place while that is true: a page with one
// registered is kept out of the back/forward cache.
function warnBeforeUnload(event: BeforeUnloadEvent): void {
  // Whatever is still waiting in the debounce is sent now. It may get there
  // while the question is on screen.
  flushSaveToSupabase();
  event.preventDefault();
  // Older browsers want a value set as well.
  event.returnValue = "";
}

function setUnsaved(value: boolean): void {
  if (unsaved === value) return;
  unsaved = value;
  if (typeof window === "undefined") return;
  if (value) window.addEventListener("beforeunload", warnBeforeUnload);
  else window.removeEventListener("beforeunload", warnBeforeUnload);
}
