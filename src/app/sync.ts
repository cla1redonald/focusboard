import { supabase } from "./supabase";
import type { AppState, Card, FocusSession, MetricsState } from "./types";
import { stableJson } from "./merge";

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
   * version this client last saw, or null when it had none.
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
type EventDuringLoad =
  | { kind: "card"; row: CardRow }
  | { kind: "delete"; id: string }
  | { kind: "board"; state: AppState };
let loadEvents: EventDuringLoad[] | null = null;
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
const BOARD_ECHO_WAIT_MS = 15_000;
const awaitedBoardEchoes: { json: string; stamp: number; base: string | null; until: number }[] = [];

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
  boardOutcomeUnknown = false;
  awaitedBoardEchoes.length = 0;
  ownBoardWrites.clear();
  ownCardWrites.clear();
  awaitedDeleteEchoes.clear();
  deleteEchoSeenInFlight.clear();
  removedSeq.clear();
  loadEvents = null;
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
  try {
    return await readCloudState(expectedUserId);
  } catch (error) {
    // A request that throws is a load that failed: the server state is
    // unknown. If no newer load or reset has taken over, stop keeping events
    // for a load that will never use them.
    console.error("Failed to load state from Supabase:", error);
    if (loadGeneration === generationBefore + 1) loadEvents = null;
    return { kind: "unavailable" };
  }
}

async function readCloudState(expectedUserId?: string): Promise<CloudLoad> {
  const unavailable: CloudLoad = { kind: "unavailable" };
  if (!supabase) return unavailable;

  // Forget what an earlier load saw (possibly for another account) before
  // asking again, so a load that fails at any point, including finding no
  // signed-in user, leaves writes switched off.
  resetCloudSyncState();
  const generation = loadGeneration;
  loadEvents = [];

  const { data: { user } } = await supabase.auth.getUser();
  // No signed-in user, or not the one the caller holds a state for (the
  // account changed under a mounted board): nothing is read and no snapshot
  // is installed, so nothing of that state can be saved to this account.
  if (!user || (expectedUserId !== undefined && user.id !== expectedUserId)) {
    if (generation === loadGeneration) loadEvents = null;
    return unavailable;
  }

  const [blobRes, cardsRes] = await Promise.all([
    supabase.from("app_state").select("state").eq("user_id", user.id).maybeSingle(),
    supabase.from("cards").select("id, card_json, version").eq("user_id", user.id),
  ]);

  // A newer load, or a reset, happened while this one was waiting. Do not
  // overwrite what it left with this older answer. (The event list is the
  // newer load's by now, so it is left alone.)
  if (generation !== loadGeneration) return unavailable;
  const during = loadEvents ?? [];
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

async function settleUnknownWrites(
  client: NonNullable<typeof supabase>,
  snap: NonNullable<typeof cardSnapshot>,
  userId: string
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
      if (!prev) continue; // An insert that did not land.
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
    const bases = prev ? { [id]: JSON.parse(prev.json) as Card } : undefined;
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

// Save app state to Supabase as a diff against the last-seen server state.
// `stateSeq` is the number of the last server change that `state` includes
// (see "Sequence" above). It has no default: a save that did not say what its
// state had seen would be taken as up to date with everything, including a
// load that happened after the state was produced.
export function saveStateToSupabase(state: AppState, stateSeq: number): Promise<boolean> {
  const run = saveInFlight.then(
    () => doSaveStateToSupabase(state, stateSeq),
    () => doSaveStateToSupabase(state, stateSeq)
  );
  saveInFlight = run.catch(() => false);
  return run;
}

async function doSaveStateToSupabase(state: AppState, stateSeq: number): Promise<boolean> {
  if (!supabase) return false;
  const client = supabase;

  const { data: { user } } = await client.auth.getUser();
  if (!user) return false;

  // No snapshot means the load never succeeded, so we do not know what the
  // server holds. Write nothing: saving the blob here would replace the
  // server's columns, tags and settings with this browser's copy or the
  // defaults. (A new user with no board yet has an empty snapshot, not null.)
  // The same goes for a snapshot loaded for a different account.
  const snap = cardSnapshot;
  if (!snap || snapshotUserId !== user.id) return false;

  // A state from before this snapshot was loaded has seen nothing the server
  // holds. Nothing of it is written, not even cards the snapshot lacks.
  if (stateSeq < loadSeq) return false;

  // Writes an earlier save never got an answer for (see "Own writes") are
  // settled first: the snapshot must say what the server holds before
  // anything is diffed against it.
  if (!(await settleUnknownWrites(client, snap, user.id))) return false;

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
  if ((nonCardsJson !== lastSyncedNonCardsJson || boardOutcomeUnknown) && boardSeq <= stateSeq) {
    const updatedAt = new Date();
    boardEchoSeen = false;
    pendingBoardJson = nonCardsJson;
    pendingBoardStamp = updatedAt.getTime();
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
    if (cardSnapshot !== snap) return false;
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
        awaitedBoardEchoes.push({
          json: nonCardsJson,
          stamp: updatedAt.getTime(),
          base: lastSyncedNonCardsJson,
          until: Date.now() + BOARD_ECHO_WAIT_MS,
        });
        lastSyncedNonCardsJson = nonCardsJson;
      }
      // If its event has been seen, the handler took it and anything after it
      // in commit order, and already holds the newest. Nothing to record.
    }
  }

  // 2. Cards → per-row diff against the snapshot. If a load replaced or
  // cleared it while the blob was saving, this state no longer belongs to
  // what the server holds: stop before touching any card row.
  if (cardSnapshot !== snap) return false;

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
  if (cardSnapshot !== snap) return false;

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
  if (cardSnapshot !== snap) return false;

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

  return allOk;
}

// ── Metrics (unchanged blob) ───────────────────────────────────────────────────

// Load metrics from Supabase
export async function loadMetricsFromSupabase(): Promise<MetricsState | null> {
  if (!supabase) return null;

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;

  const { data, error } = await supabase
    .from("metrics")
    .select("metrics")
    .eq("user_id", user.id)
    .single();

  if (error) {
    if (error.code === "PGRST116") {
      // No row found - new user
      return null;
    }
    console.error("Failed to load metrics from Supabase:", error);
    return null;
  }

  return data?.metrics as MetricsState | null;
}

// Save metrics to Supabase
export async function saveMetricsToSupabase(metrics: MetricsState): Promise<boolean> {
  if (!supabase) return false;

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return false;

  const { error } = await supabase
    .from("metrics")
    .upsert(
      {
        user_id: user.id,
        metrics,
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
  const client = supabase; // Capture for closure

  const onCardUpsert = (payload: { new: Record<string, unknown> }, isInsert = false) => {
    const row = payload.new as unknown as CardRow;
    if (!row?.id || !row.card_json) return;
    const snap = cardSnapshot;
    if (!snap) {
      loadEvents?.push({ kind: "card", row }); // A load in progress takes it in.
      return;
    }
    const version = Number(row.version);
    const prev = snap.get(row.id);
    if (prev && prev.version >= version) return; // Already confirmed (our own write) or stale.
    // An UPDATE for a card this client has deleted, while that delete's own
    // event is still to come: events arrive in commit order, so the update was
    // committed before the delete. The row is gone. Taking the event in would
    // bring the card back here and nowhere else.
    if (!isInsert && !prev && liveDeleteWaits(row.id).length > 0) return;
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
    if (id && cardSnapshot && awaitedDeleteEchoes.has(id)) {
      const stamp = stampOf(row?.updated_at);
      const sentAs =
        stamp !== null && row?.card_json !== undefined
          ? ownCardWrites.get(`${id}:${stamp}:${stableJson(row.card_json)}`)
          : undefined;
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
      loadEvents?.push({ kind: "delete", id: old.id });
      return;
    }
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
  const logStatus = (label: string) => (status: string, err?: Error) => {
    if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
      console.error(`Realtime ${label} subscription failed:`, status, err ?? "");
    }
  };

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
        // No load has finished, so there is no board to compare this with or
        // merge it into. The load in progress takes it into its result.
        if (!cardSnapshot) {
          loadEvents?.push({ kind: "board", state: newState });
          return;
        }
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
          lastSyncedNonCardsJson = json;
          boardEchoSeen = true;
          boardOutcomeUnknown = false;
          return;
        }
        if (json === lastSyncedNonCardsJson) return; // Nothing new.
        // Our own older save, seen after a newer one was confirmed.
        if (stamp !== null && ownBoardWrites.has(`${stamp}:${json}`)) return;

        // Another writer's board.
        const waiting = awaitedBoardEchoes[0];
        if (waiting) {
          // It arrived before the event of a save of ours that the server has
          // confirmed, so it was committed BEFORE that save and the server
          // holds ours. Their change still reaches the app, merged against
          // the board the server held before our save. The merged board
          // differs from ours, so the next save writes it and their change is
          // not lost to our overwrite.
          const base = waiting.base ? (JSON.parse(waiting.base) as NonCardState) : null;
          waiting.base = json;
          boardSeq = ++syncSeq;
          handlers.onBoard(nonCards, base, boardSeq);
          return;
        }
        const base = lastSyncedNonCardsJson ? (JSON.parse(lastSyncedNonCardsJson) as NonCardState) : null;
        lastSyncedNonCardsJson = json;
        boardSeq = ++syncSeq;
        handlers.onBoard(nonCards, base, boardSeq);
      }
    )
    .subscribe(logStatus("board"));

  return () => {
    boardHandlers = null;
    void client.removeChannel(cardsChannel);
    void client.removeChannel(boardChannel);
  };
}

// ── Debounced save plumbing ────────────────────────────────────────────────────

// Debounced save to avoid too many writes
// Uses requestIdleCallback after debounce so JSON.stringify (the diff runs
// serialization) never blocks drag interactions.
const hasIdleCallback = typeof requestIdleCallback === "function";

let stateTimeout: ReturnType<typeof setTimeout> | null = null;
let stateIdleHandle: number | null = null;
let metricsTimeout: ReturnType<typeof setTimeout> | null = null;
let queuedState: AppState | null = null;
let queuedStateSeq = Number.POSITIVE_INFINITY;
let queuedMetrics: MetricsState | null = null;
const SAVE_DEBOUNCE_MS = 1000;

function cancelStateIdle(): void {
  if (stateIdleHandle !== null) {
    if (hasIdleCallback) cancelIdleCallback(stateIdleHandle);
    else clearTimeout(stateIdleHandle);
    stateIdleHandle = null;
  }
}

function scheduleIdle(fn: () => void): number {
  if (hasIdleCallback) return requestIdleCallback(fn);
  return window.setTimeout(fn, 0) as unknown as number;
}

// `stateSeq`: see saveStateToSupabase. It travels with the state it describes.
export function debouncedSaveToSupabase(state: AppState, stateSeq: number): void {
  queuedState = state;
  queuedStateSeq = stateSeq;
  if (stateTimeout) clearTimeout(stateTimeout);
  cancelStateIdle();
  stateTimeout = setTimeout(() => {
    stateTimeout = null;
    // The state stays queued until the save actually starts, so a flush
    // between this timer and the idle callback still finds it.
    stateIdleHandle = scheduleIdle(() => {
      stateIdleHandle = null;
      const pending = queuedState;
      const pendingSeq = queuedStateSeq;
      queuedState = null;
      if (pending) void saveStateToSupabase(pending, pendingSeq).catch(logSaveFailure);
    });
  }, SAVE_DEBOUNCE_MS);
}

// A save reports failure by its result. Should one ever reject instead, the
// rejection is logged here and not left unhandled.
function logSaveFailure(error: unknown): void {
  console.error("Cloud save failed:", error);
}

export function debouncedSaveMetricsToSupabase(metrics: MetricsState): void {
  queuedMetrics = metrics;
  if (metricsTimeout) clearTimeout(metricsTimeout);
  metricsTimeout = setTimeout(() => {
    if (queuedMetrics) {
      void saveMetricsToSupabase(queuedMetrics);
      queuedMetrics = null;
    }
    metricsTimeout = null;
  }, SAVE_DEBOUNCE_MS);
}

export function flushSaveToSupabase(): void {
  if (stateTimeout) {
    clearTimeout(stateTimeout);
    stateTimeout = null;
  }
  cancelStateIdle();
  if (queuedState) {
    void saveStateToSupabase(queuedState, queuedStateSeq).catch(logSaveFailure);
    queuedState = null;
  }
}

/**
 * Drop any pending Supabase state save without flushing. Used to prevent
 * the initial empty-default state from wiping cloud data during the race
 * window between mount and first cloud-load completion.
 */
export function cancelPendingSaveToSupabase(): void {
  if (stateTimeout) {
    clearTimeout(stateTimeout);
    stateTimeout = null;
  }
  cancelStateIdle();
  queuedState = null;
}

export function flushSaveMetricsToSupabase(): void {
  if (metricsTimeout) {
    clearTimeout(metricsTimeout);
    metricsTimeout = null;
  }
  if (queuedMetrics) {
    void saveMetricsToSupabase(queuedMetrics);
    queuedMetrics = null;
  }
}
