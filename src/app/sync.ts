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
 * app is a real external one and carries the server's previous version (its
 * base), so the app can merge it field by field.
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
// Realtime events that arrived while a load was reading (there was no
// snapshot to apply them to). The read may or may not include what they
// announce, so the load reads again.
let eventsDuringLoad = 0;
const MAX_LOAD_READS = 3;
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
// while our delete is in flight, the one DELETE event is treated as ours. The
// outcome is the same either way: the server no longer has the card, and
// undoing the local delete puts it back, which is what Undo means.
const pendingCardWrites = new Map<string, string>();
const pendingCardDeletes = new Set<string>();
let pendingBoardJson: string | null = null;
// Whether the in-flight board save's own event has arrived.
let boardEchoSeen = false;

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
const OWN_WRITE_MEMORY = 200;
const ownBoardWrites = new Set<string>();
const ownCardWrites = new Set<string>();
const DELETE_ECHO_WAIT_MS = 60_000;
const awaitedDeleteEchoes = new Map<string, number[]>();
const deleteEchoSeenInFlight = new Set<string>();

function rememberOwnWrite(memory: Set<string>, key: string): void {
  memory.add(key);
  if (memory.size > OWN_WRITE_MEMORY) {
    for (const oldest of memory) {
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
  pendingCardDeletes.clear();
  pendingBoardJson = null;
  ownBoardWrites.clear();
  ownCardWrites.clear();
  awaitedDeleteEchoes.clear();
  deleteEchoSeenInFlight.clear();
  removedSeq.clear();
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
  // Card rows but no board row (cards added through the API before the web
  // app first saved, or a board row that was removed). The app must show
  // these cards: a save of a state without them would delete them.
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

export async function loadCloudState(): Promise<CloudLoad> {
  const unavailable: CloudLoad = { kind: "unavailable" };
  if (!supabase) return unavailable;

  // Forget what an earlier load saw (possibly for another account) before
  // asking again, so a load that fails at any point, including finding no
  // signed-in user, leaves writes switched off.
  resetCloudSyncState();
  const generation = loadGeneration;

  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return unavailable;

  // An event that arrives while the read is in flight announces a change the
  // read may have missed, and with no snapshot yet it cannot be applied. So
  // read again until a read completes with no event during it. The snapshot
  // is installed in the same synchronous step as the last read's result, and
  // every later event is applied to it by version, so nothing falls between.
  let blobRes, cardsRes;
  for (let read = 1; ; read++) {
    eventsDuringLoad = 0;
    [blobRes, cardsRes] = await Promise.all([
      supabase.from("app_state").select("state").eq("user_id", user.id).maybeSingle(),
      supabase.from("cards").select("id, card_json, version").eq("user_id", user.id),
    ]);
    // A newer load, or a reset, happened while this one was waiting. Do not
    // overwrite what it left with this older answer.
    if (generation !== loadGeneration) return unavailable;
    if (blobRes.error || cardsRes.error || eventsDuringLoad === 0 || read >= MAX_LOAD_READS) break;
  }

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

  const rows = (cardsRes.data ?? []) as CardRow[];
  // The whole snapshot is one server change: a state from before this load
  // has seen none of it, and a save of such a state writes no card.
  const seq = ++syncSeq;
  loadSeq = seq;
  snapshotUserId = user.id;
  cardSnapshot = new Map(
    rows.map((r) => [r.id, { json: stableJson(r.card_json), version: Number(r.version), seq }])
  );

  if (!blobRes.data?.state) {
    // No board row yet (a new account). The snapshot is initialised with
    // whatever card rows exist, so the first save works. There is no server
    // board for a state to be behind on.
    lastSyncedNonCardsJson = null;
    boardSeq = 0;
    return rows.length > 0 ? { kind: "cards-only", cards: newestFirst(rows) } : { kind: "empty" };
  }
  boardSeq = seq;

  // The blob may still carry a legacy cards array until the cleanup migration
  // strips it — rows win unconditionally.
  const nonCards = stripCards(blobRes.data.state as AppState);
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
async function resolveCardConflict(
  client: NonNullable<typeof supabase>,
  snap: NonNullable<typeof cardSnapshot>,
  userId: string,
  cardId: string
): Promise<boolean> {
  const before = snap.get(cardId);
  const { data, error } = await client
    .from("cards")
    .select("id, card_json, version")
    .eq("user_id", userId)
    .eq("id", cardId)
    .maybeSingle();
  // After a load or reset this row belongs to a state the app no longer
  // shows (possibly another account's).
  if (cardSnapshot !== snap) return true;
  // The fetch failed, so what the server holds is unknown. "No row" may only
  // be read as "deleted" when the query succeeded: treating a failure that
  // way would remove a card the server still has. Nothing changes, and the
  // save reports failure so it is tried again.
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

// Saves run strictly one at a time: a flush (pagehide) can otherwise overlap a
// slow in-flight debounced save, and both would diff against — and mutate —
// the shared snapshot, manufacturing spurious CAS misses.
let saveInFlight: Promise<unknown> = Promise.resolve();

// Save app state to Supabase as a diff against the last-seen server state.
// `stateSeq` is the number of the last server change that `state` includes
// (see "Sequence" above). Left out, the state is taken to be up to date, which
// is only right for a caller that knows nothing arrived since it read it.
export function saveStateToSupabase(
  state: AppState,
  stateSeq: number = Number.POSITIVE_INFINITY
): Promise<boolean> {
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

  // Markers left by an earlier save whose outcome was never learned (see
  // "Own writes") end here: this save states afresh what is in flight.
  pendingBoardJson = null;
  pendingCardWrites.clear();
  pendingCardDeletes.clear();
  deleteEchoSeenInFlight.clear();

  let allOk = true;

  // 1. Non-card state → the blob, cards key stripped, only when it changed.
  // Skipped when another writer changed the board after this state was
  // produced: saving it would put the old board back over theirs.
  const nonCards = stripCards(state);
  const nonCardsJson = stableJson(nonCards);
  if (nonCardsJson !== lastSyncedNonCardsJson && boardSeq <= stateSeq) {
    const updatedAt = new Date();
    const boardSeqBefore = boardSeq;
    boardEchoSeen = false;
    pendingBoardJson = nonCardsJson;
    rememberOwnWrite(ownBoardWrites, `${updatedAt.getTime()}:${nonCardsJson}`);
    const { error } = await client.from("app_state").upsert(
      { user_id: user.id, state: nonCards, updated_at: updatedAt.toISOString() },
      { onConflict: "user_id" }
    );
    // A load or reset during the write owns the sync state now: leave
    // everything as it set it.
    if (cardSnapshot !== snap) return false;
    if (error) {
      // The write may still have landed. Its marker stays, so its event, if
      // one comes, is known as ours.
      console.error("Failed to save board state to Supabase:", error);
      allOk = false;
    } else if (boardSeq === boardSeqBefore) {
      pendingBoardJson = null;
      lastSyncedNonCardsJson = nonCardsJson;
    } else if (boardEchoSeen) {
      // Another writer's board arrived during the write, and so did this
      // write's own event. The handler took them in commit order and already
      // holds whichever is newer; this response must not put ours back.
      pendingBoardJson = null;
    }
    // Otherwise another writer's board arrived and this write's event has not
    // yet. Which of the two the server holds is settled when ours arrives (it
    // is then the newer), so the marker stays for the handler to recognise it.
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
  // Removals this state has already taken in no longer need remembering.
  for (const [id, seq] of removedSeq) {
    if (seq <= stateSeq) removedSeq.delete(id);
  }

  // Everything about to be written is recorded as in flight first, so its
  // echo is recognised even if it arrives before the write's own response.
  for (const { card, json } of inserts) pendingCardWrites.set(card.id, json);
  for (const { card, json } of updates) pendingCardWrites.set(card.id, json);
  for (const { id } of removes) pendingCardDeletes.add(id);
  // A marker is cleared once the server has answered for that write. If the
  // answer is an error, or never comes (the request throws), the write may
  // still have landed, so the marker stays until the next save starts: its
  // event, should one arrive, is then known as ours. After a reset the maps
  // belong to whatever runs next and are left alone.
  const settled = (id: string) => {
    if (cardSnapshot !== snap) return;
    pendingCardWrites.delete(id);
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
    // Upsert + ignoreDuplicates makes a retry idempotent: if an earlier insert
    // landed server-side but the response was lost, the retry no-ops instead
    // of failing the unique key on every subsequent save.
    // The insert carries an updated_at of this client's choosing, like every
    // other write, so its event can be told from another writer's even when
    // it arrives after the card has been deleted again.
    const insertedAt = new Date();
    for (const { card, json } of inserts) {
      rememberOwnWrite(ownCardWrites, `${card.id}:${insertedAt.getTime()}:${json}`);
    }
    const { error } = await client.from("cards").upsert(
      inserts.map(({ card }) => ({
        user_id: user.id,
        id: card.id,
        card_json: card,
        updated_at: insertedAt.toISOString(),
      })),
      { onConflict: "user_id,id", ignoreDuplicates: true }
    );
    if (error) {
      console.error("Failed to insert cards to Supabase:", error);
      allOk = false;
    } else {
      for (const { card, json } of inserts) {
        settled(card.id);
        // A realtime echo of this insert may have landed first with the
        // server-confirmed row — that entry is authoritative; keep it.
        if (!snap.has(card.id)) snap.set(card.id, { json, version: 1, seq: 0 });
      }
    }
  }

  await Promise.all(
    updates.map(async ({ card, json, expected, seq }) => {
      const updatedAt = new Date();
      rememberOwnWrite(ownCardWrites, `${card.id}:${updatedAt.getTime()}:${json}`);
      const { data, error } = await client
        .from("cards")
        .update({ card_json: card, version: expected + 1, updated_at: updatedAt.toISOString() })
        .eq("user_id", user.id)
        .eq("id", card.id)
        .eq("version", expected)
        .select("id");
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

  await Promise.all(
    removes.map(async ({ id, expected }) => {
      const { data, error } = await client
        .from("cards")
        .delete()
        .eq("user_id", user.id)
        .eq("id", id)
        .eq("version", expected)
        .select("id");
      if (error) {
        console.error("Failed to delete card in Supabase:", error);
        allOk = false;
        return;
      }
      settled(id);
      const echoSeen = deleteEchoSeenInFlight.delete(id);
      if ((data ?? []).length > 0) {
        // Delete only the entry this write removed: if the card has been
        // created again since, its new entry stays.
        if (snap.get(id)?.version === expected) snap.delete(id);
        // The event for this delete is still to come. It must not be read as
        // another device deleting the card, should it be created again first.
        if (!echoSeen && cardSnapshot === snap) {
          const waits = awaitedDeleteEchoes.get(id) ?? [];
          waits.push(Date.now() + DELETE_ECHO_WAIT_MS);
          awaitedDeleteEchoes.set(id, waits);
        }
      } else {
        // CAS miss: changed externally since we read it (keep theirs), or
        // already deleted (converged) — resolve either way.
        if (!(await resolveCardConflict(client, snap, user.id, id))) allOk = false;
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
// client's own writes are dropped here (see "Own writes" above): by version
// once the write has been confirmed, and by comparing values with what is in
// flight before that.
export function subscribeToBoardChanges(
  userId: string,
  handlers: BoardChangeHandlers
): (() => void) | null {
  if (!supabase) return null;

  boardHandlers = handlers;
  const client = supabase; // Capture for closure

  const onCardUpsert = (payload: { new: Record<string, unknown> }) => {
    const row = payload.new as unknown as CardRow;
    if (!row?.id || !row.card_json) return;
    const snap = cardSnapshot;
    if (!snap) {
      eventsDuringLoad++; // A load in progress reads again (see loadCloudState).
      return;
    }
    const version = Number(row.version);
    const prev = snap.get(row.id);
    if (prev && prev.version >= version) return; // Already confirmed (our own write) or stale.
    const json = stableJson(row.card_json);
    if (pendingCardWrites.get(row.id) === json) {
      // Our own write, seen before its response. Record it and stop.
      snap.set(row.id, { json, version, seq: prev?.seq ?? 0 });
      return;
    }
    // Our own older write, seen late. Versions start again when a card is
    // deleted and created again, so version alone does not catch this one.
    const stamp = stampOf((row as { updated_at?: unknown }).updated_at);
    if (stamp !== null && ownCardWrites.has(`${row.id}:${stamp}:${json}`)) return;

    const seq = ++syncSeq;
    snap.set(row.id, { json, version, seq });
    removedSeq.delete(row.id);
    const bases = prev ? { [row.id]: JSON.parse(prev.json) as Card } : undefined;
    handlers.onCards({ upserts: [row.card_json], removes: [], bases, seq });
  };

  // Events arrive in the order the server committed them, and a card can only
  // be inserted again after it was deleted. So once an INSERT for an id is
  // here, every earlier delete's event has either arrived or been lost, and
  // none is still awaited: the next DELETE for that id is a new one.
  const onCardInsert = (payload: { new: Record<string, unknown> }) => {
    const id = (payload.new as { id?: string } | null)?.id;
    if (id && cardSnapshot) awaitedDeleteEchoes.delete(id);
    onCardUpsert(payload);
  };

  const onCardDelete = (payload: { old: Record<string, unknown> }) => {
    const old = payload.old as { user_id?: string; id?: string };
    if (!old?.id) return;
    if (old.user_id && old.user_id !== userId) return;
    const snap = cardSnapshot;
    if (!snap) {
      eventsDuringLoad++;
      return;
    }
    if (pendingCardDeletes.has(old.id)) {
      // Our own delete, seen before its response.
      deleteEchoSeenInFlight.add(old.id);
      snap.delete(old.id);
      return;
    }
    // Our own confirmed delete, seen after its response. The card may have
    // been created again since (an undo), so this is checked before the
    // snapshot is: the event must not remove the new card.
    const waits = awaitedDeleteEchoes.get(old.id);
    if (waits) {
      const until = waits.shift()!;
      if (waits.length === 0) awaitedDeleteEchoes.delete(old.id);
      if (Date.now() < until) return;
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
      onCardUpsert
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
        // merge it into. The load in progress reads again and brings it.
        if (!cardSnapshot) {
          eventsDuringLoad++;
          return;
        }
        // Strip any legacy cards array (pre-cleanup blobs) — cards arrive
        // through the cards-table events, never through the blob.
        const nonCards = stripCards(newState);
        const json = stableJson(nonCards);
        if (json === lastSyncedNonCardsJson) return; // Echo of our own confirmed save.
        if (json === pendingBoardJson) {
          // Our own save, seen before its response (or, when another writer's
          // board arrived first, after it: see the save). Events come in
          // commit order, so this is the newest board the server holds.
          lastSyncedNonCardsJson = json;
          boardEchoSeen = true;
          return;
        }
        // Our own older save, seen after a newer one was confirmed.
        const stamp = stampOf((payload.new as { updated_at?: unknown }).updated_at);
        if (stamp !== null && ownBoardWrites.has(`${stamp}:${json}`)) return;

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
export function debouncedSaveToSupabase(
  state: AppState,
  stateSeq: number = Number.POSITIVE_INFINITY
): void {
  queuedState = state;
  queuedStateSeq = stateSeq;
  if (stateTimeout) clearTimeout(stateTimeout);
  cancelStateIdle();
  stateTimeout = setTimeout(() => {
    const pending = queuedState;
    const pendingSeq = queuedStateSeq;
    queuedState = null;
    stateTimeout = null;
    if (pending) {
      stateIdleHandle = scheduleIdle(() => {
        stateIdleHandle = null;
        void saveStateToSupabase(pending, pendingSeq);
      });
    }
  }, SAVE_DEBOUNCE_MS);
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
    void saveStateToSupabase(queuedState, queuedStateSeq);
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
