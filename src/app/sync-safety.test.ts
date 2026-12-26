import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeDb, makeCard, baseState, nonCardsOf, importSyncWith as importFreshSync, TEST_USER, type DbRow } from "./syncHarness";
import { mergeRemoteChange } from "./merge";
import type { AppState, Card, MetricsState } from "./types";

type Sync = Awaited<ReturnType<typeof importFreshSync>>;

// Each test gets its own copy of sync.ts, but they all share one window. A
// copy that ends its test with changes unsaved would leave its "ask before
// closing" listener behind for the next test, so every copy is closed down.
const opened: Sync[] = [];
async function importSyncWith(db: ReturnType<typeof makeDb>): Promise<Sync> {
  const sync = await importFreshSync(db);
  opened.push(sync);
  return sync;
}
type CardChange = { upserts: Card[]; removes: string[]; bases?: Record<string, Card>; seq?: number };

const row = (id: string, over: Partial<Card> = {}, version = 1): DbRow => ({
  id,
  card_json: makeCard(id, over),
  version,
  updated_at: "2026-11-01T09:00:00.000Z",
});

/**
 * A loaded, subscribed client, with a small model of the app applying what it is handed.
 * `handOver`: after applying a change from the server the model queues a save
 * of the merged state, as the board's save effect does.
 */
async function open(rows: DbRow[] = [row("card-1")], options: { handOver?: boolean; rowCap?: number } = {}) {
  const db = makeDb({ blob: nonCardsOf(baseState), rows, rowCap: options.rowCap });
  const sync: Sync = await importSyncWith(db);
  // Loaded for a named account, as the board does it: the status follows those loads.
  const load = await sync.loadCloudState(TEST_USER);
  if (load.kind !== "loaded") throw new Error(`the test board did not load: ${load.kind}`);
  let app = load.state;
  let appSeq = sync.getSyncSeq();
  const onCards = vi.fn((change: CardChange) => {
    let cards = app.cards.filter((c) => !change.removes.includes(c.id));
    for (const incoming of change.upserts) {
      const base = change.bases?.[incoming.id];
      const held = cards.find((c) => c.id === incoming.id);
      const next = held && base ? mergeRemoteChange(held, base, incoming) : incoming;
      cards = held ? cards.map((c) => (c.id === incoming.id ? next : c)) : [next, ...cards];
    }
    app = { ...app, cards };
    appSeq = Math.max(appSeq, change.seq ?? 0);
    if (options.handOver) sync.debouncedSaveToSupabase(app, appSeq, TEST_USER);
  });
  const onBoard = vi.fn((board: Record<string, unknown>, base: Record<string, unknown> | null, seq: number) => {
    const merged = base ? mergeRemoteChange(nonCardsOf(app), base, board) : board;
    app = { ...(merged as unknown as AppState), cards: app.cards };
    appSeq = Math.max(appSeq, seq);
    if (options.handOver) sync.debouncedSaveToSupabase(app, appSeq, TEST_USER);
  });
  const unsubscribe = sync.subscribeToBoardChanges(TEST_USER, { onCards, onBoard } as never);
  return {
    db,
    sync,
    onCards,
    onBoard,
    unsubscribe,
    app: () => app,
    seq: () => appSeq,
    edit: (change: (state: AppState) => AppState) => {
      app = change(app);
      return app;
    },
    save: () => sync.saveStateToSupabase(app, appSeq, TEST_USER),
  };
}

const retitle = (id: string, title: string) => (state: AppState): AppState => ({
  ...state,
  cards: state.cards.map((c) => (c.id === id ? { ...c, title } : c)),
});

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  for (const sync of opened.splice(0)) sync.endCloudSession();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("a save carries the account its state belongs to", () => {
  it("is refused when another account is signed in by the time it runs", async () => {
    const t = await open();
    const edited = t.edit(retitle("card-1", "Edited by the first account"));
    // The account changes in this tab. The snapshot is still the first one's.
    t.db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: "user-b" } } });

    expect(await t.sync.saveStateToSupabase(edited, t.seq(), TEST_USER)).toBe(false);
    expect(t.db.calls.cardUpdates).toHaveLength(0);
    expect(t.db.calls.blobUpserts).toHaveLength(0);
  });

  it("is refused when the snapshot was loaded for another account, even for the account signed in", async () => {
    const t = await open();
    t.db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: "user-b" } } });
    const theirs = { ...baseState, cards: [] };

    // Signed in as B, a state of B's, but the snapshot is A's: saving would
    // delete A's cards.
    expect(await t.sync.saveStateToSupabase(theirs, t.seq(), "user-b")).toBe(false);
    expect(t.db.calls.cardDeletes).toHaveLength(0);
  });

  it("is refused when the state is another account's, though the signed-in account owns the snapshot", async () => {
    const t = await open();
    const theirs = { ...baseState, cards: [] };

    expect(await t.sync.saveStateToSupabase(theirs, t.seq(), "user-a")).toBe(false);
    expect(t.db.calls.cardDeletes).toHaveLength(0);
    // The same state from the right account does save: the refusal was about the account.
    expect(await t.sync.saveStateToSupabase(theirs, t.seq(), TEST_USER)).toBe(true);
    expect(t.db.calls.cardDeletes).toHaveLength(1);
  });

  it("keeps the account through the debounce and through a flush", async () => {
    vi.useFakeTimers();
    const t = await open();
    const edited = t.edit(retitle("card-1", "Queued by another account"));

    t.sync.debouncedSaveToSupabase(edited, t.seq(), "user-a");
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.db.calls.cardUpdates).toHaveLength(0);

    t.sync.debouncedSaveToSupabase(edited, t.seq(), "user-a");
    t.sync.flushSaveToSupabase();
    await vi.advanceTimersByTimeAsync(10);
    expect(t.db.calls.cardUpdates).toHaveLength(0);

    t.sync.debouncedSaveToSupabase(edited, t.seq(), TEST_USER);
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.db.calls.cardUpdates).toHaveLength(1);
  });

  it("ending the session drops what was queued and forgets the server state", async () => {
    vi.useFakeTimers();
    const t = await open();
    const edited = t.edit(retitle("card-1", "Typed just before signing out"));
    t.sync.debouncedSaveToSupabase(edited, t.seq(), TEST_USER);
    expect(t.sync.getSyncStatus().unsaved).toBe(true);

    t.sync.endCloudSession();
    await vi.advanceTimersByTimeAsync(5000);

    expect(t.db.calls.cardUpdates).toHaveLength(0);
    expect(t.sync.getSyncStatus()).toEqual({ state: "off", unsaved: false });
    // No snapshot is left for anyone to diff against.
    expect(await t.sync.saveStateToSupabase(edited, t.seq(), TEST_USER)).toBe(false);
  });
});

describe("a save that fails is tried again, and the status says what is happening", () => {
  const boardEdit = (state: AppState, value: number): AppState => ({
    ...state,
    settings: { ...state.settings, staleCardThreshold: value as AppState["settings"]["staleCardThreshold"] },
  });
  const savedThreshold = (db: ReturnType<typeof makeDb>) =>
    (db.currentBlob() as { settings: { staleCardThreshold: number } }).settings.staleCardThreshold;

  it("sends the same state again with a growing wait, and reports saved once it lands", async () => {
    vi.useFakeTimers();
    const t = await open();
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });

    t.db.hooks.refuseWrite = () => true;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    t.sync.debouncedSaveToSupabase(boardEdit(t.app(), 21), t.seq(), TEST_USER);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saving", unsaved: true });

    await vi.advanceTimersByTimeAsync(1100); // the debounce: first attempt fails
    expect(t.db.calls.blobUpserts).toHaveLength(1);
    // One failure is not yet worth a notice.
    expect(t.sync.getSyncStatus()).toEqual({ state: "saving", unsaved: true });

    await vi.advanceTimersByTimeAsync(2000); // first retry fails too
    expect(t.db.calls.blobUpserts).toHaveLength(2);
    expect(t.sync.getSyncStatus()).toEqual({ state: "failed", unsaved: true });

    // The next retry waits longer than the first did.
    await vi.advanceTimersByTimeAsync(2000);
    expect(t.db.calls.blobUpserts).toHaveLength(2);

    t.db.hooks.refuseWrite = undefined;
    await vi.advanceTimersByTimeAsync(3100);
    expect(t.db.calls.blobUpserts).toHaveLength(3);
    expect(savedThreshold(t.db)).toBe(21);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });

    // And nothing more is sent once it is saved.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.db.calls.blobUpserts).toHaveLength(3);
    errors.mockRestore();
  });

  it("stops retrying a state once a newer one has been handed over", async () => {
    vi.useFakeTimers();
    const t = await open();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    t.db.hooks.refuseWrite = () => true;
    t.sync.debouncedSaveToSupabase(boardEdit(t.app(), 21), t.seq(), TEST_USER);
    await vi.advanceTimersByTimeAsync(1100);
    expect(t.db.calls.blobUpserts).toHaveLength(1);

    // A newer state arrives while the first waits for its retry.
    t.db.hooks.refuseWrite = undefined;
    t.sync.debouncedSaveToSupabase(boardEdit(t.app(), 22), t.seq(), TEST_USER);
    await vi.advanceTimersByTimeAsync(10_000);

    // Only the newer state was sent after that: the old one never again.
    const sent = t.db.calls.blobUpserts.map((r) => (r.state as { settings: { staleCardThreshold: number } }).settings.staleCardThreshold);
    expect(sent).toEqual([21, 22]);
    expect(savedThreshold(t.db)).toBe(22);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
    errors.mockRestore();
  });

  it("an older save finishing does not report saved while a newer state is still waiting", async () => {
    vi.useFakeTimers();
    const t = await open();
    t.sync.debouncedSaveToSupabase(boardEdit(t.app(), 21), t.seq(), TEST_USER);
    t.sync.flushSaveToSupabase(); // the first state is on its way
    t.sync.debouncedSaveToSupabase(boardEdit(t.app(), 22), t.seq(), TEST_USER);
    await vi.advanceTimersByTimeAsync(100); // the first lands; the second is in its debounce

    expect(savedThreshold(t.db)).toBe(21);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saving", unsaved: true });
    await vi.advanceTimersByTimeAsync(1100);
    expect(savedThreshold(t.db)).toBe(22);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
  });

  it("offline: the change is kept, the status says offline, and it is saved when the connection returns", async () => {
    vi.useFakeTimers();
    const t = await open();
    const seen: string[] = [];
    const stop = t.sync.subscribeSyncStatus(() => seen.push(t.sync.getSyncStatus().state));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    // Offline, the account cannot be checked and no request gets through.
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    t.db.supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: { name: "AuthRetryableFetchError" } } as never);
    t.sync.debouncedSaveToSupabase(boardEdit(t.app(), 33), t.seq(), TEST_USER);
    await vi.advanceTimersByTimeAsync(1100);

    expect(t.db.calls.blobUpserts).toHaveLength(0);
    expect(t.sync.getSyncStatus()).toEqual({ state: "offline", unsaved: true });

    // Back online: the retry does not wait for its timer. It reads the server
    // first (changes made elsewhere while offline had no event), then writes.
    const order: string[] = [];
    t.db.hooks.cardsRead = () => order.push("read");
    t.db.hooks.blobWrite = () => order.push("board write");
    online.mockReturnValue(true);
    t.db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: TEST_USER } } });
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(50);

    expect(order).toEqual(["read", "board write"]);
    expect(savedThreshold(t.db)).toBe(33);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
    expect(seen).toContain("offline");
    expect(seen.at(-1)).toBe("saved");
    stop();
    errors.mockRestore();
  });

  it("a signed-out save is not retried", async () => {
    vi.useFakeTimers();
    const t = await open();
    t.db.supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: { name: "AuthSessionMissingError" } } as never);
    t.sync.debouncedSaveToSupabase(boardEdit(t.app(), 34), t.seq(), TEST_USER);
    await vi.advanceTimersByTimeAsync(1100);
    const checks = t.db.supabase.auth.getUser.mock.calls.length;

    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.db.supabase.auth.getUser.mock.calls.length).toBe(checks);
    expect(t.db.calls.blobUpserts).toHaveLength(0);
  });

  it("Retry sends the failed state at once", async () => {
    vi.useFakeTimers();
    const t = await open();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    t.db.hooks.refuseWrite = () => true;
    t.sync.debouncedSaveToSupabase(boardEdit(t.app(), 41), t.seq(), TEST_USER);
    await vi.advanceTimersByTimeAsync(1100);
    t.db.hooks.refuseWrite = undefined;

    t.sync.retrySaveNow();
    await vi.advanceTimersByTimeAsync(10);
    expect(savedThreshold(t.db)).toBe(41);
    expect(t.sync.getSyncStatus().state).toBe("saved");
    errors.mockRestore();
  });

  it("asks before the tab closes only while there are unsaved changes", async () => {
    vi.useFakeTimers();
    const t = await open();
    const closing = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(closing()).toBe(false);

    t.sync.debouncedSaveToSupabase(boardEdit(t.app(), 51), t.seq(), TEST_USER);
    expect(closing()).toBe(true);
    // Closing also sends what was waiting, without the rest of the debounce.
    await vi.advanceTimersByTimeAsync(10);
    expect(savedThreshold(t.db)).toBe(51);
    expect(closing()).toBe(false);
  });

  it("says so while no load has answered, and after one has failed, until one succeeds", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [row("card-1")] });
    const sync = await importSyncWith(db);
    expect(sync.getSyncStatus().state).toBe("off");

    // The first load is held up, then fails.
    let answer: (value: unknown) => void = () => {};
    db.supabase.auth.getUser.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }) as never);
    const first = sync.loadCloudState(TEST_USER);
    expect(sync.getSyncStatus().state).toBe("connecting");
    db.hooks.failCardsRead = () => true;
    answer({ data: { user: { id: TEST_USER } } });
    expect((await first).kind).toBe("unavailable");
    expect(sync.getSyncStatus()).toEqual({ state: "unavailable", unsaved: false });

    // An edit made now cannot be saved, and the status knows it.
    const edited = { ...baseState, cards: [makeCard("card-1", { title: "Typed while not connected" })] };
    sync.debouncedSaveToSupabase(edited, 0, TEST_USER);
    sync.flushSaveToSupabase();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(db.calls.cardUpdates).toHaveLength(0);
    expect(sync.getSyncStatus()).toEqual({ state: "unavailable", unsaved: true });

    // It stays that way while the load is tried again, and clears when one answers.
    db.hooks.failCardsRead = undefined;
    const second = sync.loadCloudState(TEST_USER);
    expect(sync.getSyncStatus().state).toBe("unavailable");
    expect((await second).kind).toBe("loaded");
    expect(sync.getSyncStatus().state).toBe("saving");
    errors.mockRestore();
  });
});

describe("a queued save does not wait for an idle moment for ever", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks for an idle callback with a time limit, and saves when it comes", async () => {
    // jsdom has no requestIdleCallback; browsers do, and a page in the
    // background may be given no idle time at all.
    const idle = vi.fn((run: () => void, options?: { timeout?: number }) => {
      void options;
      setTimeout(run, 0);
      return 1;
    });
    vi.stubGlobal("requestIdleCallback", idle);
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    vi.useFakeTimers();
    try {
      const t = await open();
      t.edit(retitle("card-1", "Edited"));
      t.sync.debouncedSaveToSupabase(t.app(), t.seq(), TEST_USER);
      await vi.advanceTimersByTimeAsync(1100);
      expect(idle).toHaveBeenCalledTimes(1);
      expect(idle.mock.calls[0]![1]?.timeout).toBeGreaterThan(0);
      expect(idle.mock.calls[0]![1]?.timeout).toBeLessThanOrEqual(5000);
      await vi.advanceTimersByTimeAsync(50);
      expect(t.db.rows.get("card-1")!.card_json.title).toBe("Edited");
      expect(t.sync.getSyncStatus().state).toBe("saved");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the status is about a signed-in board", () => {
  it("a load made for no account (the demo board) raises no notice", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState) });
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: null } } as never);
    const sync = await importSyncWith(db);
    expect((await sync.loadCloudState()).kind).toBe("unavailable");
    expect(sync.getSyncStatus()).toEqual({ state: "off", unsaved: false });
  });
});

describe("catching up with what realtime missed", () => {
  it("delivers a missed edit with its base and a new number, and keeps an edit made here", async () => {
    const t = await open([row("card-1", { title: "Start", notes: "Start" })]);
    // Typed here, not saved yet.
    t.edit(retitle("card-1", "Typed here"));
    // Changed elsewhere while the connection was down: no event.
    const theirs = makeCard("card-1", { title: "Start", notes: "Written elsewhere" });
    t.db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 2, updated_at: "2026-11-02T09:00:00.000Z" });
    const seqBefore = t.sync.getSyncSeq();

    expect(await t.sync.catchUpWithCloud()).toBe(true);

    expect(t.onCards).toHaveBeenCalledTimes(1);
    const change = t.onCards.mock.calls[0]![0];
    expect(change.upserts).toEqual([theirs]);
    expect(change.bases?.["card-1"]).toMatchObject({ notes: "Start" });
    expect(change.seq).toBeGreaterThan(seqBefore);
    // Both changes are on screen, and both reach the server.
    expect(t.app().cards[0]).toMatchObject({ title: "Typed here", notes: "Written elsewhere" });
    expect(await t.save()).toBe(true);
    expect(t.db.rows.get("card-1")!.card_json).toMatchObject({ title: "Typed here", notes: "Written elsewhere" });
  });

  it("a state from before the catch-up does not overwrite what the catch-up found", async () => {
    const t = await open([row("card-1", { title: "Start" })]);
    const stale = t.edit(retitle("card-1", "Typed here"));
    const staleSeq = t.seq();
    t.db.rows.set("card-1", { id: "card-1", card_json: makeCard("card-1", { title: "Changed elsewhere" }), version: 2 });

    await t.sync.catchUpWithCloud();
    // The save that was already queued runs with the state it was given.
    expect(await t.sync.saveStateToSupabase(stale, staleSeq, TEST_USER)).toBe(true);
    expect(t.db.calls.cardUpdates).toHaveLength(0);
    expect(t.db.rows.get("card-1")!.card_json.title).toBe("Changed elsewhere");
  });

  it("delivers a card added elsewhere and one deleted elsewhere, as one change", async () => {
    const t = await open([row("card-1"), row("card-2")]);
    t.db.rows.delete("card-2");
    t.db.rows.set("card-3", row("card-3", { title: "Added elsewhere" }));

    await t.sync.catchUpWithCloud();

    expect(t.onCards).toHaveBeenCalledTimes(1);
    expect(t.onCards.mock.calls[0]![0]).toMatchObject({ removes: ["card-2"] });
    expect(t.app().cards.map((c) => c.id).sort()).toEqual(["card-1", "card-3"]);
    // The snapshot agrees with the server: nothing to write.
    expect(await t.save()).toBe(true);
    expect(t.db.calls.cardInserts).toHaveLength(0);
    expect(t.db.calls.cardDeletes).toHaveLength(0);
    // A state from before must not bring the deleted card back.
    const before = { ...t.app(), cards: [makeCard("card-1"), makeCard("card-2")] };
    await t.sync.saveStateToSupabase(before, 0, TEST_USER);
    expect(t.db.rows.has("card-2")).toBe(false);
  });

  it("delivers a missed board change with the board this client last knew as its base", async () => {
    const t = await open();
    const theirs = { ...nonCardsOf(baseState), settings: { ...baseState.settings, staleBacklogThreshold: 30 } };
    t.db.setBlob(theirs, "2026-11-02T10:00:00.000Z");

    await t.sync.catchUpWithCloud();

    expect(t.onBoard).toHaveBeenCalledTimes(1);
    const [board, base, seq] = t.onBoard.mock.calls[0]!;
    expect((board as typeof theirs).settings.staleBacklogThreshold).toBe(30);
    expect((base as typeof theirs).settings.staleBacklogThreshold).toBe(baseState.settings.staleBacklogThreshold);
    expect(seq).toBe(t.sync.getSyncSeq());
    // The late event for the same board is nothing new.
    t.db.fire("UPDATE", "app_state", { new: { state: theirs, updated_at: "2026-11-02T10:00:00.000Z" } });
    expect(t.onBoard).toHaveBeenCalledTimes(1);
  });

  it("delivers nothing when the server holds what this client last saw", async () => {
    const t = await open([row("card-1"), row("card-2")]);
    t.edit(retitle("card-1", "Not saved yet"));

    expect(await t.sync.catchUpWithCloud()).toBe(true);
    expect(t.onCards).not.toHaveBeenCalled();
    expect(t.onBoard).not.toHaveBeenCalled();
    expect(t.app().cards.find((c) => c.id === "card-1")!.title).toBe("Not saved yet");
  });

  it("leaves a write of ours whose answer was lost to the next save, and does not hand it back as someone else's", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([row("card-1", { title: "Start" })]);
    t.edit(retitle("card-1", "Edited here"));
    t.db.hooks.loseResponse = (kind) => kind === "update";
    expect(await t.save()).toBe(false); // it landed; the answer did not come back
    t.db.hooks.loseResponse = undefined;

    await t.sync.catchUpWithCloud();
    expect(t.onCards).not.toHaveBeenCalled();
    expect(await t.save()).toBe(true);
    expect(t.db.rows.get("card-1")!.card_json.title).toBe("Edited here");
    errors.mockRestore();
  });

  it("does not hand back a new card of ours whose insert got no answer, or lose what was typed into it since", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([]);
    t.edit((state) => ({ ...state, cards: [makeCard("card-new", { title: "Added here" })] }));
    t.db.hooks.loseResponse = (kind) => kind === "insert";
    expect(await t.save()).toBe(false); // it landed; the answer did not come back
    t.db.hooks.loseResponse = undefined;
    t.edit(retitle("card-new", "Added here, then edited"));

    await t.sync.catchUpWithCloud();
    expect(t.onCards).not.toHaveBeenCalled();
    expect(t.app().cards[0]!.title).toBe("Added here, then edited");
    expect(await t.save()).toBe(true);
    expect(t.db.rows.get("card-new")!.card_json.title).toBe("Added here, then edited");
    errors.mockRestore();
  });

  it("reads nothing into the board when another account is signed in", async () => {
    const t = await open([row("card-1"), row("card-2")]);
    t.db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: "user-b" } } });
    t.db.rows.clear(); // what a query for the first account would now return

    expect(await t.sync.catchUpWithCloud()).toBe(false);
    expect(t.onCards).not.toHaveBeenCalled();
    expect(t.app().cards).toHaveLength(2);
  });

  it("a read that fails changes nothing", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([row("card-1"), row("card-2")]);
    t.db.hooks.failCardsRead = () => true;

    expect(await t.sync.catchUpWithCloud()).toBe(false);
    expect(t.onCards).not.toHaveBeenCalled();
    expect(t.app().cards).toHaveLength(2);
    errors.mockRestore();
  });

  it("a realtime event that arrives during the read is not delivered twice or undone", async () => {
    const t = await open([row("card-1", { title: "Start" })]);
    const newer = makeCard("card-1", { title: "Second change elsewhere" });
    // The read sees version 2; the event for version 3 arrives before the answer does.
    t.db.rows.set("card-1", { id: "card-1", card_json: makeCard("card-1", { title: "First change elsewhere" }), version: 2 });
    t.db.hooks.cardsRead = () => {
      t.db.hooks.cardsRead = undefined;
      t.db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: newer, version: 3, user_id: TEST_USER } });
    };

    await t.sync.catchUpWithCloud();
    expect(t.onCards).toHaveBeenCalledTimes(1);
    expect(t.app().cards[0]!.title).toBe("Second change elsewhere");
  });

  describe("when it runs", () => {
    const statusCallbacks = (db: ReturnType<typeof makeDb>) =>
      db.mockChannel.subscribe.mock.calls.map((call) => (call as unknown[])[0] as (status: string) => void);

    it("when realtime joins or rejoins, once for requests made together", async () => {
      vi.useFakeTimers();
      const t = await open();
      const reads = t.db.calls.cardReads;

      // Both channels report that they are joined, one after the other.
      for (const report of statusCallbacks(t.db)) report("SUBSCRIBED");
      await vi.advanceTimersByTimeAsync(500);
      expect(t.db.calls.cardReads).toBe(reads + 1);

      // The connection drops and comes back.
      t.db.rows.set("card-9", row("card-9", { title: "Added while disconnected" }));
      for (const report of statusCallbacks(t.db)) report("CHANNEL_ERROR");
      for (const report of statusCallbacks(t.db)) report("SUBSCRIBED");
      await vi.advanceTimersByTimeAsync(500);
      expect(t.db.calls.cardReads).toBe(reads + 2);
      expect(t.app().cards.some((c) => c.id === "card-9")).toBe(true);
    });

    it("when the tab comes back after a while, and not after a moment", async () => {
      vi.useFakeTimers();
      const t = await open();
      const reads = t.db.calls.cardReads;
      const visibility = vi.spyOn(document, "visibilityState", "get");
      const becomes = (state: DocumentVisibilityState) => {
        visibility.mockReturnValue(state);
        document.dispatchEvent(new Event("visibilitychange"));
      };

      becomes("hidden");
      await vi.advanceTimersByTimeAsync(5_000);
      becomes("visible");
      await vi.advanceTimersByTimeAsync(500);
      expect(t.db.calls.cardReads).toBe(reads);

      becomes("hidden");
      await vi.advanceTimersByTimeAsync(31_000);
      becomes("visible");
      await vi.advanceTimersByTimeAsync(500);
      expect(t.db.calls.cardReads).toBe(reads + 1);
    });

    it("when the browser comes back online, and when asked to (the command bar)", async () => {
      vi.useFakeTimers();
      const t = await open();
      const reads = t.db.calls.cardReads;

      window.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(500);
      expect(t.db.calls.cardReads).toBe(reads + 1);

      t.db.rows.set("card-7", row("card-7", { title: "Added by a command" }));
      t.sync.requestCloudCatchUp();
      await vi.advanceTimersByTimeAsync(500);
      expect(t.app().cards.some((c) => c.id === "card-7")).toBe(true);
    });

    it("not after the subscription has been taken down", async () => {
      vi.useFakeTimers();
      const t = await open();
      const reads = t.db.calls.cardReads;
      t.unsubscribe?.();

      window.dispatchEvent(new Event("online"));
      t.sync.requestCloudCatchUp();
      await vi.advanceTimersByTimeAsync(500);
      expect(t.db.calls.cardReads).toBe(reads);
    });
  });
});

describe("a save after a gap reads the server before it writes", () => {
  const withThreshold = (state: AppState, value: number): AppState => ({
    ...state,
    settings: { ...state.settings, staleCardThreshold: value as AppState["settings"]["staleCardThreshold"] },
  });
  const tagElsewhere = { id: "tag-elsewhere", name: "Elsewhere", color: "#000000", categoryId: "category-1" };
  /** The board another device saves: the one it loaded, plus a tag. */
  const boardWithTag = (from: Record<string, unknown> = nonCardsOf(baseState)) => ({ ...from, tags: [tagElsewhere] });
  const serverBoard = (db: ReturnType<typeof makeDb>) =>
    db.currentBlob() as { tags: unknown[]; settings: { staleCardThreshold: number } };
  const cannotReachServer = (db: ReturnType<typeof makeDb>) =>
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: { name: "AuthRetryableFetchError" } } as never);
  const canReachServer = (db: ReturnType<typeof makeDb>) =>
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: TEST_USER } } });
  const statusCallbacks = (db: ReturnType<typeof makeDb>) =>
    db.mockChannel.subscribe.mock.calls.map((call) => (call as unknown[])[0] as (status: string) => void);

  it("two devices: a board change made offline and one made elsewhere meanwhile both survive the reconnect", async () => {
    vi.useFakeTimers();
    const t = await open([], { handOver: true });
    vi.spyOn(console, "error").mockImplementation(() => {});

    // Offline. The owner changes a setting here; the save cannot get through.
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    cannotReachServer(t.db);
    t.sync.debouncedSaveToSupabase(t.edit((state) => withThreshold(state, 14)), t.seq(), TEST_USER);
    await vi.advanceTimersByTimeAsync(4000);
    expect(t.db.calls.blobUpserts).toHaveLength(0);

    // Meanwhile another device adds a tag. Realtime is down here: no event.
    t.db.setBlob(boardWithTag(), "2026-11-02T10:00:00.000Z");

    // Back online.
    online.mockReturnValue(true);
    canReachServer(t.db);
    window.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(10_000);

    // The other device's board was handed to the app with its base, once.
    expect(t.onBoard).toHaveBeenCalledTimes(1);
    expect(t.onBoard.mock.calls[0]![1]).not.toBeNull();
    // The server holds both changes, and so does the screen.
    expect(serverBoard(t.db).tags).toEqual([tagElsewhere]);
    expect(serverBoard(t.db).settings.staleCardThreshold).toBe(14);
    expect(t.app().tags).toEqual([tagElsewhere]);
    expect(t.app().settings.staleCardThreshold).toBe(14);
    // No write ever carried a board without the tag.
    for (const sent of t.db.calls.blobUpserts) expect((sent.state as { tags: unknown[] }).tags).toEqual([tagElsewhere]);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
  });

  it("the same when the connection comes back without a word and the retry timer fires first", async () => {
    vi.useFakeTimers();
    const t = await open([], { handOver: true });
    vi.spyOn(console, "error").mockImplementation(() => {});

    // The connection is gone but the browser has not noticed: no offline or
    // online event, no word from realtime.
    cannotReachServer(t.db);
    t.sync.debouncedSaveToSupabase(t.edit((state) => withThreshold(state, 14)), t.seq(), TEST_USER);
    await vi.advanceTimersByTimeAsync(1100); // the first attempt fails
    t.db.setBlob(boardWithTag(), "2026-11-02T10:00:00.000Z");
    canReachServer(t.db);

    await vi.advanceTimersByTimeAsync(10_000); // the retry, then the merged state's save

    expect(serverBoard(t.db).tags).toEqual([tagElsewhere]);
    expect(serverBoard(t.db).settings.staleCardThreshold).toBe(14);
    for (const sent of t.db.calls.blobUpserts) expect((sent.state as { tags: unknown[] }).tags).toEqual([tagElsewhere]);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
  });

  it("writes nothing while the read cannot be made, and saves once it can", async () => {
    vi.useFakeTimers();
    const t = await open([row("card-1")], { handOver: true });
    vi.spyOn(console, "error").mockImplementation(() => {});

    cannotReachServer(t.db);
    t.sync.debouncedSaveToSupabase(t.edit((state) => withThreshold(state, 14)), t.seq(), TEST_USER);
    await vi.advanceTimersByTimeAsync(1100);

    // Requests get through again, except the read of the cards. Writing now
    // would be writing over a server this client has not been able to read.
    canReachServer(t.db);
    t.db.hooks.failCardsRead = () => true;
    await vi.advanceTimersByTimeAsync(2100); // the first retry
    expect(t.db.calls.blobUpserts).toHaveLength(0);
    expect(t.sync.getSyncStatus().unsaved).toBe(true);

    t.db.hooks.failCardsRead = undefined;
    await vi.advanceTimersByTimeAsync(5100); // the second retry
    expect(serverBoard(t.db).settings.staleCardThreshold).toBe(14);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
  });

  it("a save made while realtime is down reads first, without waiting for the channel to come back", async () => {
    const t = await open([row("card-1", { title: "Start" })]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const report of statusCallbacks(t.db)) report("CHANNEL_ERROR");
    t.db.setBlob(boardWithTag(), "2026-11-02T10:00:00.000Z");
    t.db.rows.set("card-1", { id: "card-1", card_json: makeCard("card-1", { title: "Start", notes: "Written elsewhere" }), version: 2 });

    t.edit((state) => withThreshold(retitle("card-1", "Typed here")(state), 14));
    const stale = t.app();
    const staleSeq = t.seq();
    await t.sync.saveStateToSupabase(stale, staleSeq, TEST_USER);

    // Nothing of that state went over what the other writer had saved.
    expect(t.db.calls.blobUpserts).toHaveLength(0);
    expect(t.db.calls.cardUpdates).toHaveLength(0);
    expect(t.onBoard).toHaveBeenCalledTimes(1);
    expect(t.onCards).toHaveBeenCalledTimes(1);
    // The merged state is what gets saved.
    expect(await t.save()).toBe(true);
    expect(serverBoard(t.db).tags).toEqual([tagElsewhere]);
    expect(serverBoard(t.db).settings.staleCardThreshold).toBe(14);
    expect(t.db.rows.get("card-1")!.card_json).toMatchObject({ title: "Typed here", notes: "Written elsewhere" });
  });

  it("a save with nothing due reads nothing first", async () => {
    const t = await open([row("card-1", { title: "Start" })]);
    const reads = t.db.calls.cardReads;
    t.edit(retitle("card-1", "Typed here"));
    expect(await t.save()).toBe(true);
    expect(t.db.calls.cardReads).toBe(reads);
  });

  it("a catch-up that was asked for is done by the save that starts first, once", async () => {
    vi.useFakeTimers();
    const t = await open([row("card-1", { title: "Start" })]);
    const reads = t.db.calls.cardReads;
    t.sync.requestCloudCatchUp();
    t.edit(retitle("card-1", "Typed here"));
    expect(await t.save()).toBe(true);
    expect(t.db.calls.cardReads).toBe(reads + 1);
    await vi.advanceTimersByTimeAsync(500); // the request's own timer finds it done
    expect(t.db.calls.cardReads).toBe(reads + 1);
  });

  it("a board saved elsewhere and read by a catch-up is not undone by an older event of theirs that arrives late", async () => {
    const t = await open([]);
    const elsewhere = (value: number, at: string) => {
      const next = { ...t.db.currentBlob()!, settings: { ...serverBoard(t.db).settings, staleBacklogThreshold: value } };
      t.db.setBlob(next, at);
      return { new: { user_id: TEST_USER, state: next, updated_at: at } };
    };
    // The other device saves the board. Its event is slow.
    const older = elsewhere(11, "2026-11-02T10:00:00.000Z");
    // This client saves its own board before that event arrives (the
    // server's board has no version, so it replaces theirs).
    t.edit((state) => withThreshold(state, 14));
    expect(await t.save()).toBe(true);
    // The other device, which has taken ours in, saves the setting again.
    elsewhere(12, "2026-11-02T10:00:05.000Z");

    // A catch-up reads the server: the newer value arrives first.
    expect(await t.sync.catchUpWithCloud()).toBe(true);
    expect(t.app().settings.staleBacklogThreshold).toBe(12);
    // Then the event of their older save. It was committed before ours and
    // so before the board just read: it must not put 11 back.
    t.db.fire("UPDATE", "app_state", older);
    expect(t.app().settings.staleBacklogThreshold).toBe(12);
    expect(t.app().settings.staleCardThreshold).toBe(14);

    expect(await t.save()).toBe(true);
    const saved = t.db.currentBlob() as unknown as AppState;
    expect(saved.settings.staleBacklogThreshold).toBe(12);
    expect(saved.settings.staleCardThreshold).toBe(14);
  });

  describe("a board write that got no answer", () => {
    it("landed, and nothing replaced it: it is not sent again and not handed back", async () => {
      const t = await open([]);
      vi.spyOn(console, "error").mockImplementation(() => {});
      t.edit((state) => withThreshold(state, 14));
      t.db.hooks.loseResponse = (kind) => kind === "board";
      expect(await t.save()).toBe(false);
      t.db.hooks.loseResponse = undefined;

      expect(await t.save()).toBe(true);
      expect(t.db.calls.blobUpserts).toHaveLength(1);
      expect(t.onBoard).not.toHaveBeenCalled();
      expect(serverBoard(t.db).settings.staleCardThreshold).toBe(14);
    });

    it("did not land: it is sent again", async () => {
      const t = await open([]);
      vi.spyOn(console, "error").mockImplementation(() => {});
      t.edit((state) => withThreshold(state, 14));
      t.db.hooks.refuseWrite = (kind) => kind === "board";
      expect(await t.save()).toBe(false);
      t.db.hooks.refuseWrite = undefined;

      expect(await t.save()).toBe(true);
      expect(t.db.calls.blobUpserts).toHaveLength(2);
      expect(t.onBoard).not.toHaveBeenCalled();
      expect(serverBoard(t.db).settings.staleCardThreshold).toBe(14);
    });

    it("did not land, and another device saved the board meanwhile: theirs is merged in, not written over", async () => {
      const t = await open([]);
      vi.spyOn(console, "error").mockImplementation(() => {});
      t.edit((state) => withThreshold(state, 14));
      t.db.hooks.refuseWrite = (kind) => kind === "board";
      expect(await t.save()).toBe(false);
      t.db.hooks.refuseWrite = undefined;
      t.db.setBlob(boardWithTag(), "2026-11-02T10:00:00.000Z");

      // The state that failed is sent again as it was. Its board is left out.
      const sentBefore = t.db.calls.blobUpserts.length;
      await t.sync.saveStateToSupabase(withThreshold(baseState, 14), 1, TEST_USER);
      expect(t.db.calls.blobUpserts).toHaveLength(sentBefore);
      expect(serverBoard(t.db).tags).toEqual([tagElsewhere]);
      expect(t.onBoard).toHaveBeenCalledTimes(1);
      // The base is the board this client last knew the server to hold.
      expect((t.onBoard.mock.calls[0]![1] as { settings: { staleCardThreshold: number } }).settings.staleCardThreshold).toBe(
        baseState.settings.staleCardThreshold
      );

      expect(await t.save()).toBe(true);
      expect(serverBoard(t.db).tags).toEqual([tagElsewhere]);
      expect(serverBoard(t.db).settings.staleCardThreshold).toBe(14);
    });

    it("landed, and another device saved on top of it: theirs is merged in, and ours is not put back over it", async () => {
      const t = await open([]);
      vi.spyOn(console, "error").mockImplementation(() => {});
      t.edit((state) => withThreshold(state, 14));
      t.db.hooks.loseResponse = (kind) => kind === "board";
      expect(await t.save()).toBe(false);
      t.db.hooks.loseResponse = undefined;
      // The other device had loaded the board before ours landed, and saves
      // its own copy over it: the server no longer holds our change.
      t.db.setBlob(boardWithTag(), "2026-11-02T10:00:00.000Z");

      await t.sync.saveStateToSupabase(withThreshold(baseState, 14), 1, TEST_USER);
      expect(serverBoard(t.db).tags).toEqual([tagElsewhere]);
      expect(t.onBoard).toHaveBeenCalledTimes(1);

      expect(await t.save()).toBe(true);
      expect(serverBoard(t.db).tags).toEqual([tagElsewhere]);
      expect(serverBoard(t.db).settings.staleCardThreshold).toBe(14);
      // The late event of our own lost write is not taken for a newer board.
      const ours = t.db.calls.blobUpserts[0]!;
      t.db.fire("UPDATE", "app_state", { new: { state: ours.state, updated_at: ours.updated_at } });
      expect(t.onBoard).toHaveBeenCalledTimes(1);
      // Nor does it change what this client believes the server holds: the
      // merged board is there already and is not written a second time.
      const sent = t.db.calls.blobUpserts.length;
      expect(await t.save()).toBe(true);
      expect(t.db.calls.blobUpserts).toHaveLength(sent);
    });

    it("settled by another device's board, its late event does not bring the old belief back", async () => {
      const t = await open([]);
      vi.spyOn(console, "error").mockImplementation(() => {});
      t.edit((state) => withThreshold(state, 14));
      t.db.hooks.loseResponse = (kind) => kind === "board";
      expect(await t.save()).toBe(false);
      t.db.hooks.loseResponse = undefined;
      t.db.setBlob(boardWithTag(), "2026-11-02T10:00:00.000Z");
      expect(await t.sync.catchUpWithCloud()).toBe(true);
      expect(t.onBoard).toHaveBeenCalledTimes(1);

      // The event of the write that got no answer arrives only now. The
      // server has moved on to the other device's board, and the client must
      // go on believing that: a second read then finds nothing new, and the
      // setting changed here is not merged away against the wrong base.
      const ours = t.db.calls.blobUpserts[0]!;
      t.db.fire("UPDATE", "app_state", { new: { state: ours.state, updated_at: ours.updated_at } });
      expect(await t.sync.catchUpWithCloud()).toBe(true);
      expect(t.onBoard).toHaveBeenCalledTimes(1);
      expect(t.app().settings.staleCardThreshold).toBe(14);
      expect(t.app().tags).toEqual([tagElsewhere]);
    });

    it("landed, and another device saved a board built on it: theirs is taken and nothing is written again", async () => {
      const t = await open([]);
      vi.spyOn(console, "error").mockImplementation(() => {});
      t.edit((state) => withThreshold(state, 14));
      t.db.hooks.loseResponse = (kind) => kind === "board";
      expect(await t.save()).toBe(false);
      t.db.hooks.loseResponse = undefined;
      t.db.setBlob(boardWithTag(t.db.currentBlob()!), "2026-11-02T10:00:00.000Z");

      expect(await t.save()).toBe(true);
      expect(t.onBoard).toHaveBeenCalledTimes(1);
      expect(t.app().tags).toEqual([tagElsewhere]);
      // The server already holds both changes. The write with no answer is
      // settled, so no board is sent over the one just read.
      expect(await t.save()).toBe(true);
      expect(t.db.calls.blobUpserts).toHaveLength(1);
      expect(serverBoard(t.db).tags).toEqual([tagElsewhere]);
      expect(serverBoard(t.db).settings.staleCardThreshold).toBe(14);
    });

    it("landed, another device built on it, and the same setting was changed again here: the newer value here is kept", async () => {
      const t = await open([]);
      vi.spyOn(console, "error").mockImplementation(() => {});
      t.edit((state) => withThreshold(state, 14));
      t.db.hooks.loseResponse = (kind) => kind === "board";
      expect(await t.save()).toBe(false); // 14 landed; the answer did not come back
      t.db.hooks.loseResponse = undefined;
      // The other device loaded the board with our 14 in it and added a tag.
      t.db.setBlob(boardWithTag(t.db.currentBlob()!), "2026-11-02T10:00:00.000Z");
      // Meanwhile the owner changes the setting again here.
      t.edit((state) => withThreshold(state, 20));

      // Their board carries our own 14. That is not their change, and must
      // not replace the 20 typed since.
      expect(await t.sync.catchUpWithCloud()).toBe(true);
      expect(t.app().settings.staleCardThreshold).toBe(20);
      expect(t.app().tags).toEqual([tagElsewhere]);
      expect(await t.save()).toBe(true);
      expect(serverBoard(t.db).settings.staleCardThreshold).toBe(20);
      expect(serverBoard(t.db).tags).toEqual([tagElsewhere]);
    });

    it("whose event did arrive does not stop later catch-ups from reading the board", async () => {
      const t = await open([]);
      vi.spyOn(console, "error").mockImplementation(() => {});
      t.edit((state) => withThreshold(state, 14));
      t.db.hooks.loseResponse = (kind) => kind === "board";
      expect(await t.save()).toBe(false);
      t.db.hooks.loseResponse = undefined;
      // The write's own event arrives: it landed, and the client knows.
      const ours = t.db.calls.blobUpserts[0]!;
      t.db.fire("UPDATE", "app_state", { new: { state: ours.state, updated_at: ours.updated_at } });
      expect(await t.save()).toBe(true);
      expect(t.db.calls.blobUpserts).toHaveLength(1);

      // Much later another device changes the board and the event is missed.
      t.db.setBlob(boardWithTag(t.db.currentBlob()!), "2026-11-02T10:00:00.000Z");
      expect(await t.sync.catchUpWithCloud()).toBe(true);
      expect(t.onBoard).toHaveBeenCalledTimes(1);
      expect(t.app().tags).toEqual([tagElsewhere]);
      expect(t.app().settings.staleCardThreshold).toBe(14);
    });
  });
});

describe("a catch-up read that may have been cut short", () => {
  const manyRows = (count: number): DbRow[] =>
    Array.from({ length: count }, (_, i) => row(`other-${i}`, { title: `Invented card ${i}` }));

  it("removes no card when the read comes back at the row cap", async () => {
    const t = await open([row("card-1")]);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    // The server answers with 1000 rows, and card-1 is not among them: it may
    // be past the cut, not deleted.
    t.db.rows.clear();
    for (const r of manyRows(1000)) t.db.rows.set(r.id, r);

    expect(await t.sync.catchUpWithCloud()).toBe(true);
    expect(t.onCards.mock.calls[0]![0].removes).toEqual([]);
    expect(t.app().cards.some((c) => c.id === "card-1")).toBe(true);
    expect(errors).toHaveBeenCalled();
    // And the next save does not delete it on the server's behalf either.
    t.db.rows.set("card-1", row("card-1"));
    expect(await t.save()).toBe(true);
    expect(t.db.rows.has("card-1")).toBe(true);
  });

  it("still removes a card deleted elsewhere when the read is below the cap", async () => {
    const t = await open([row("card-1")]);
    t.db.rows.clear();
    for (const r of manyRows(999)) t.db.rows.set(r.id, r);

    expect(await t.sync.catchUpWithCloud()).toBe(true);
    expect(t.onCards.mock.calls[0]![0].removes).toEqual(["card-1"]);
  });
});

describe("a board with more cards than one read returns", () => {
  const many = (count: number): DbRow[] =>
    Array.from({ length: count }, (_, i) => row(`card-${String(i).padStart(5, "0")}`, { title: `Invented card ${i}` }));

  it("loads every card, and a save after it deletes none", async () => {
    const t = await open(many(2300), { rowCap: 1000 });
    expect(t.app().cards).toHaveLength(2300);
    expect(new Set(t.app().cards.map((c) => c.id)).size).toBe(2300);
    t.edit(retitle("card-02299", "Changed"));
    expect(await t.save()).toBe(true);
    expect(t.db.calls.cardDeletes).toHaveLength(0);
    expect(t.db.rows.size).toBe(2300);
    expect(t.db.rows.get("card-02299")!.card_json.title).toBe("Changed");
  });

  it("the catch-up sees a card added, changed and deleted elsewhere past the first thousand", async () => {
    const t = await open(many(1200), { rowCap: 1000 });
    t.db.rows.delete("card-01150");
    t.db.rows.set("card-01160", row("card-01160", { title: "Changed elsewhere" }, 2));
    t.db.rows.set("card-01999", row("card-01999", { title: "Added elsewhere" }));
    expect(await t.sync.catchUpWithCloud()).toBe(true);
    const change = t.onCards.mock.calls[0]![0];
    expect(change.removes).toEqual(["card-01150"]);
    expect(change.upserts.map((c) => c.id).sort()).toEqual(["card-01160", "card-01999"]);
  });

  it("a card deleted between two pages does not make the read miss another", async () => {
    const t = await open(many(1200), { rowCap: 1000 });
    let pages = 0;
    t.db.hooks.failCardsPage = (after) => {
      // Just before the second page is read, a card from the first one goes.
      if (after !== undefined && ++pages === 1) t.db.rows.delete("card-00003");
      return false;
    };
    expect(await t.sync.catchUpWithCloud()).toBe(true);
    expect(t.onCards).not.toHaveBeenCalled();
  });

  it("a page that fails during the load makes the load fail: the missing cards are not taken for deleted ones", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = makeDb({ blob: nonCardsOf(baseState), rows: many(1200), rowCap: 1000 });
    db.hooks.failCardsPage = (after) => after !== undefined;
    const sync = await importSyncWith(db);
    expect((await sync.loadCloudState(TEST_USER)).kind).toBe("unavailable");
    expect(sync.getSyncStatus().state).toBe("unavailable");
    db.hooks.failCardsPage = undefined;
    expect((await sync.loadCloudState(TEST_USER)).kind).toBe("loaded");
  });

  it("a page that fails during a catch-up removes nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open(many(1200), { rowCap: 1000 });
    t.db.hooks.failCardsPage = () => true;
    expect(await t.sync.catchUpWithCloud()).toBe(true);
    expect(t.onCards).not.toHaveBeenCalled();
  });
});

describe("what counts as unsaved", () => {
  const fail = (t: Awaited<ReturnType<typeof open>>) => (t.db.hooks.refuseWrite = () => true);

  it("a state that only holds what the server sent is queued without a word, and asks nothing on close", async () => {
    vi.useFakeTimers();
    const t = await open();
    t.sync.debouncedSaveToSupabase(t.app(), t.seq(), TEST_USER, false);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
    const closing = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(closing);
    expect(closing.defaultPrevented).toBe(false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
    expect(t.db.calls.blobUpserts).toHaveLength(0);
  });

  it("says Saving from the moment the save sends something, not only if it fails", async () => {
    const t = await open();
    const during: unknown[] = [];
    t.db.hooks.cardWrite = () => during.push(t.sync.getSyncStatus());
    vi.useFakeTimers();
    t.sync.debouncedSaveToSupabase(t.edit(retitle("card-1", "Merged here")), t.seq(), TEST_USER, false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(during).toEqual([{ state: "saving", unsaved: true }]);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
  });

  it("it does count once the save finds something to send, and until that lands", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open();
    fail(t);
    t.sync.debouncedSaveToSupabase(t.edit(retitle("card-1", "Merged here")), t.seq(), TEST_USER, false);
    await vi.advanceTimersByTimeAsync(1100);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saving", unsaved: true });
    t.db.hooks.refuseWrite = undefined;
    await vi.advanceTimersByTimeAsync(3000);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
    expect(t.db.rows.get("card-1")!.card_json.title).toBe("Merged here");
  });

  it("a change made here stays unsaved when a server change is queued on top of it", async () => {
    vi.useFakeTimers();
    const t = await open();
    t.sync.debouncedSaveToSupabase(t.edit(retitle("card-1", "Mine")), t.seq(), TEST_USER);
    t.sync.debouncedSaveToSupabase(t.app(), t.seq(), TEST_USER, false);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saving", unsaved: true });
    await vi.advanceTimersByTimeAsync(1500);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
  });
});

describe("another device's board, when this one cannot count on an event", () => {
  type Settings = AppState["settings"];
  const setting = (change: Partial<Record<keyof Settings, unknown>>) => (state: AppState): AppState => ({
    ...state,
    settings: { ...state.settings, ...change } as Settings,
  });
  const report = (t: Awaited<ReturnType<typeof open>>, status: string) => {
    for (const call of t.db.mockChannel.subscribe.mock.calls) ((call as unknown[])[0] as (s: string) => void)(status);
  };
  /** Another device saves the board the server holds, with one thing changed. Returns its event. */
  const elsewhere = (t: Awaited<ReturnType<typeof open>>, change: Record<string, unknown>, at: string) => {
    const now = t.db.currentBlob() as { settings: Record<string, unknown> };
    const next = { ...now, settings: { ...now.settings, ...change } };
    t.db.setBlob(next, at);
    return { new: { user_id: TEST_USER, state: next, updated_at: at } };
  };
  const server = (t: Awaited<ReturnType<typeof open>>) => t.db.currentBlob() as { settings: Settings; tags: unknown[] };
  /** The event of the last board this client sent. */
  const ownEvent = (t: Awaited<ReturnType<typeof open>>) => {
    const sent = t.db.calls.blobUpserts.at(-1)!;
    return { new: { user_id: TEST_USER, state: sent.state, updated_at: sent.updated_at } };
  };

  // Found on a live run. The first write of a new account's board is an
  // INSERT, and the subscription listens for UPDATEs: no event ever comes.
  // The client waited for one all the same, with no board to compare with,
  // and took the next board from another device whole: the change made here
  // and not yet saved was gone from the screen and from the server.
  it.each(["setting", "tag"] as const)(
    "a new account: a change that could not be saved survives another device's %s",
    async (kind) => {
      vi.useFakeTimers();
      vi.spyOn(console, "error").mockImplementation(() => {});
      const db = makeDb({ blob: null, rows: [] });
      const sync = await importSyncWith(db);
      expect((await sync.loadCloudState(TEST_USER)).kind).toBe("empty");
      let app: AppState = { ...baseState, cards: [] };
      let seq = sync.getSyncSeq();
      sync.subscribeToBoardChanges(TEST_USER, {
        onCards: () => {},
        onBoard: (board: Record<string, unknown>, base: Record<string, unknown> | null, at: number) => {
          const merged = base ? mergeRemoteChange(nonCardsOf(app), base, board) : board;
          app = { ...(merged as unknown as AppState), cards: app.cards };
          seq = Math.max(seq, at);
          sync.debouncedSaveToSupabase(app, seq, TEST_USER);
        },
      } as never);
      for (const call of db.mockChannel.subscribe.mock.calls) ((call as unknown[])[0] as (s: string) => void)("SUBSCRIBED");
      await vi.advanceTimersByTimeAsync(500);
      sync.debouncedSaveToSupabase(app, seq, TEST_USER);
      await vi.advanceTimersByTimeAsync(1500);
      expect(db.calls.blobUpserts).toHaveLength(1); // the INSERT

      // Two seconds later a setting is changed here, and the write is refused.
      await vi.advanceTimersByTimeAsync(2000);
      db.hooks.refuseWrite = (what) => what === "board";
      app = setting({ celebrations: false })(app);
      sync.debouncedSaveToSupabase(app, seq, TEST_USER);
      await vi.advanceTimersByTimeAsync(1500);

      // Another device saves something else. Its event arrives.
      const held = db.currentBlob() as { settings: Record<string, unknown> };
      const theirs =
        kind === "tag"
          ? { ...held, tags: [{ id: "tag-b", name: "B", color: "#000000", categoryId: "c" }] }
          : { ...held, settings: { ...held.settings, staleCardThreshold: 14 } };
      const at = new Date().toISOString();
      db.setBlob(theirs, at);
      db.fire("UPDATE", "app_state", { new: { user_id: TEST_USER, state: theirs, updated_at: at } });
      db.hooks.refuseWrite = undefined;
      await vi.advanceTimersByTimeAsync(10_000);

      const board = db.currentBlob() as { settings: Settings; tags: unknown[] };
      expect(app.settings.celebrations).toBe(false);
      expect(board.settings.celebrations).toBe(false);
      if (kind === "tag") expect(board.tags).toHaveLength(1);
      else expect(board.settings.staleCardThreshold).toBe(14);
    }
  );

  it("while realtime stays down, every board save reads the board first, not only the first one", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([]);
    report(t, "CHANNEL_ERROR");
    t.edit(setting({ staleCardThreshold: 14 }));
    expect(await t.save()).toBe(true);
    elsewhere(t, { staleBacklogThreshold: 14 }, "2026-11-02T10:00:00.000Z"); // no event
    t.edit(setting({ celebrations: false }));
    await t.save();
    expect(await t.save()).toBe(true); // the merged board
    expect(server(t).settings).toMatchObject({ staleCardThreshold: 14, staleBacklogThreshold: 14, celebrations: false });
  });

  it("so does a save made after the load and before realtime has joined", async () => {
    const t = await open([]);
    elsewhere(t, { staleBacklogThreshold: 14 }, "2026-11-02T10:00:00.000Z"); // no event
    t.edit(setting({ staleCardThreshold: 14 }));
    await t.save();
    expect(await t.save()).toBe(true);
    expect(server(t).settings).toMatchObject({ staleCardThreshold: 14, staleBacklogThreshold: 14 });
  });

  it("a save made before realtime joined is not waited for: a board that arrives later is newer than it", async () => {
    const t = await open([]);
    t.edit(setting({ staleCardThreshold: 14 }));
    expect(await t.save()).toBe(true); // no event will come for this
    report(t, "SUBSCRIBED");
    // Another device puts the setting back, before the catch-up has run.
    t.db.fire("UPDATE", "app_state", elsewhere(t, { staleCardThreshold: 7 }, "2026-11-02T10:00:05.000Z"));
    expect(t.app().settings.staleCardThreshold).toBe(7);
    t.edit(setting({ celebrations: false }));
    expect(await t.save()).toBe(true);
    expect(server(t).settings.staleCardThreshold).toBe(7);
  });

  it("a write whose answer was lost and whose event then came plays no part in a later catch-up", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([]);
    t.edit(setting({ staleCardThreshold: 14 }));
    t.db.hooks.loseResponse = (kind) => kind === "board";
    expect(await t.save()).toBe(false);
    t.db.hooks.loseResponse = undefined;
    t.db.fire("UPDATE", "app_state", ownEvent(t));
    expect(await t.save()).toBe(true);
    expect(t.db.calls.blobUpserts).toHaveLength(1);

    t.db.fire("UPDATE", "app_state", elsewhere(t, { staleBacklogThreshold: 14 }, "2026-11-02T10:00:00.000Z"));
    // Missed: the same device puts it back, and changes something else.
    elsewhere(t, { staleBacklogThreshold: 7, autoArchive: false }, "2026-11-02T10:05:00.000Z");
    expect(await t.sync.catchUpWithCloud()).toBe(true);
    expect(t.app().settings).toMatchObject({ autoArchive: false, staleBacklogThreshold: 7 });
  });

  it("a board built on a write whose answer was lost does not undo what was typed since", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([]);
    t.edit(setting({ staleCardThreshold: 14 }));
    t.db.hooks.loseResponse = (kind) => kind === "board";
    expect(await t.save()).toBe(false);
    t.db.hooks.loseResponse = undefined;
    t.edit(setting({ staleCardThreshold: 21 }));

    // Theirs went on top of ours, and its event is the first one seen here.
    t.db.fire("UPDATE", "app_state", elsewhere(t, { staleBacklogThreshold: 30 }, "2026-11-02T10:00:00.000Z"));
    expect(t.app().settings).toMatchObject({ staleCardThreshold: 21, staleBacklogThreshold: 30 });

    // From here on that write is known to have landed: putting a setting back
    // to the value it held is their change, and is taken.
    t.db.fire("UPDATE", "app_state", elsewhere(t, { staleBacklogThreshold: 7 }, "2026-11-02T10:01:00.000Z"));
    expect(t.app().settings).toMatchObject({ staleCardThreshold: 21, staleBacklogThreshold: 7 });
    t.db.fire("UPDATE", "app_state", elsewhere(t, { staleBacklogThreshold: 30 }, "2026-11-02T10:02:00.000Z"));
    // The same when a read finds it.
    elsewhere(t, { staleBacklogThreshold: 7, autoArchive: false }, "2026-11-02T10:03:00.000Z");
    expect(await t.sync.catchUpWithCloud()).toBe(true);
    expect(t.app().settings).toMatchObject({ staleCardThreshold: 21, staleBacklogThreshold: 7, autoArchive: false });

    expect(await t.save()).toBe(true);
    expect(server(t).settings).toMatchObject({ staleCardThreshold: 21, staleBacklogThreshold: 7, autoArchive: false });
  });

  // Found on a live run. The write that got no answer holds the whole board,
  // so it also holds every setting nobody changed here. Those say nothing
  // about whose change a value is.
  it.each(["event", "read"] as const)(
    "a setting switched off and on again elsewhere while a write here goes unanswered stays on (by %s)",
    async (by) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const t = await open([]);
      expect(t.app().settings.celebrations).toBe(true);
      t.edit(setting({ staleCardThreshold: 14 }));
      t.db.hooks.refuseWrite = (kind) => kind === "board";
      expect(await t.save()).toBe(false);
      t.db.hooks.refuseWrite = undefined;

      t.db.fire("UPDATE", "app_state", elsewhere(t, { celebrations: false }, "2027-11-02T10:00:00.000Z"));
      expect(t.app().settings).toMatchObject({ celebrations: false, staleCardThreshold: 14 });
      const on = elsewhere(t, { celebrations: true }, "2027-11-02T10:01:00.000Z");
      if (by === "event") t.db.fire("UPDATE", "app_state", on);
      else expect(await t.sync.catchUpWithCloud()).toBe(true);
      expect(t.app().settings).toMatchObject({ celebrations: true, staleCardThreshold: 14 });

      expect(await t.save()).toBe(true);
      expect(server(t).settings).toMatchObject({ celebrations: true, staleCardThreshold: 14 });
    }
  );

  it("older boards that arrive after a catch-up has read the newest do not undo what was saved here since", async () => {
    const t = await open([]);
    report(t, "SUBSCRIBED");
    await t.sync.catchUpWithCloud();
    const late = [
      elsewhere(t, { staleBacklogThreshold: 3 }, "2026-11-02T10:00:00.000Z"),
      elsewhere(t, { staleBacklogThreshold: 14 }, "2026-11-02T10:00:02.000Z"),
    ];
    expect(await t.sync.catchUpWithCloud()).toBe(true);
    expect(t.app().settings.staleBacklogThreshold).toBe(14);
    t.edit(setting({ staleBacklogThreshold: 30 }));
    expect(await t.save()).toBe(true);
    for (const event of [...late, ownEvent(t)]) t.db.fire("UPDATE", "app_state", event);
    expect(t.app().settings.staleBacklogThreshold).toBe(30);
    await t.save();
    expect(server(t).settings.staleBacklogThreshold).toBe(30);
  });

  it("a board taken for older than a save of ours is checked with a read too: the save's own event may be lost", async () => {
    vi.useFakeTimers();
    const t = await open([], { handOver: true });
    report(t, "SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(500);
    t.edit(setting({ staleBacklogThreshold: 14 }));
    expect(await t.save()).toBe(true);
    // The event of that save never comes. Another device puts the setting back.
    t.db.fire("UPDATE", "app_state", elsewhere(t, { staleBacklogThreshold: 7 }, new Date().toISOString()));
    await vi.advanceTimersByTimeAsync(3000);
    expect(t.app().settings.staleBacklogThreshold).toBe(7);
    expect(server(t).settings.staleBacklogThreshold).toBe(7);
  });

  it("a board held back as older is checked with another read: if it was newer after all, it is shown", async () => {
    vi.useFakeTimers();
    const t = await open([], { handOver: true });
    report(t, "SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(500);
    // A catch-up reads a board whose own event is then lost.
    elsewhere(t, { staleBacklogThreshold: 3 }, "2026-11-02T10:00:00.000Z");
    expect(await t.sync.catchUpWithCloud()).toBe(true);
    // The next one is newer, and arrives.
    t.db.fire("UPDATE", "app_state", elsewhere(t, { staleBacklogThreshold: 14 }, "2026-11-02T10:00:03.000Z"));
    await vi.advanceTimersByTimeAsync(500);
    expect(t.app().settings.staleBacklogThreshold).toBe(14);
  });
});

describe("a card whose earlier write or delete is still in the air", () => {
  it("a new card changed elsewhere before its lost insert was settled keeps what was typed into it here", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([]);
    t.edit((state) => ({ ...state, cards: [makeCard("new-1", { title: "New" })] }));
    t.db.hooks.loseResponse = (kind) => kind === "insert";
    expect(await t.save()).toBe(false);
    t.db.hooks.loseResponse = undefined;
    const held = t.db.rows.get("new-1")!;
    t.db.rows.set("new-1", { ...held, card_json: { ...held.card_json, tags: ["agent"] }, version: 2, updated_at: "2026-11-02T10:00:00.000Z" });
    t.edit((state) => ({ ...state, cards: state.cards.map((c) => ({ ...c, notes: "typed here" })) }));
    await t.save();
    await t.save();
    expect(t.app().cards[0]).toMatchObject({ notes: "typed here", tags: ["agent"] });
    expect(t.db.rows.get("new-1")!.card_json).toMatchObject({ notes: "typed here", tags: ["agent"] });
  });

  it("a card inserted twice before realtime joined: a change made to it elsewhere afterwards is shown", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([]);
    t.edit((state) => ({ ...state, cards: [makeCard("new-1")] }));
    t.db.hooks.refuseWrite = (kind) => kind === "insert";
    expect(await t.save()).toBe(false);
    t.db.hooks.refuseWrite = undefined;
    expect(await t.save()).toBe(true); // no event for this one either
    for (const call of t.db.mockChannel.subscribe.mock.calls) ((call as unknown[])[0] as (s: string) => void)("SUBSCRIBED");
    const next = { ...t.db.rows.get("new-1")!, version: 2, updated_at: "2026-11-02T10:00:10.000Z" };
    next.card_json = { ...next.card_json, notes: "from the phone" };
    t.db.rows.set("new-1", next);
    t.db.fire("UPDATE", "cards", { new: { ...next, user_id: TEST_USER } });
    expect(t.app().cards[0]?.notes).toBe("from the phone");
  });

  it("a card deleted and put back: the late event of a change to the deleted row is not put on the new one", async () => {
    const t = await open([row("card-1", { title: "Original" })]);
    // An agent changes the card, and its event is slow. The delete here loses
    // to it, fetches the row, and the owner deletes the card again.
    const changed = { ...row("card-1", { title: "Agent's" }, 5), updated_at: "2026-11-02T10:00:00.000Z" };
    const kept = t.app().cards;
    t.edit((state) => ({ ...state, cards: [] }));
    expect(await t.save()).toBe(true);
    // Undo: the card is created again. Its versions start over.
    t.edit((state) => ({ ...state, cards: kept }));
    expect(await t.save()).toBe(true);
    expect(t.db.rows.get("card-1")!.version).toBe(1);
    // Now the event of a change made to the row that was deleted arrives.
    t.db.fire("UPDATE", "cards", { new: { ...changed, user_id: TEST_USER } });
    expect(t.app().cards[0]?.title).toBe("Original");
  });
});

describe("before signing out, what is waiting is sent", () => {
  it("offline the answer is no at once, and nothing is sent", async () => {
    const t = await open();
    t.sync.debouncedSaveToSupabase(t.edit(retitle("card-1", "Offline")), t.seq(), TEST_USER);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    const asked = t.db.supabase.auth.getUser.mock.calls.length;
    const before = Date.now();
    expect(await t.sync.finishSaving(3000)).toBe(false);
    expect(Date.now() - before).toBeLessThan(500);
    expect(t.db.supabase.auth.getUser.mock.calls.length).toBe(asked);
  });

  it("a queued save is sent at once and the answer is yes when it lands", async () => {
    const t = await open([row("card-1", { title: "Before" })]);
    t.edit((state) => ({ ...state, cards: [makeCard("card-1", { title: "After" })] }));
    t.sync.debouncedSaveToSupabase(t.app(), t.seq(), TEST_USER);
    expect((t.db.rows.get("card-1")!.card_json as Card).title).toBe("Before");

    // Well inside the one second a queued save would otherwise wait.
    expect(await t.sync.finishSaving(300)).toBe(true);
    expect((t.db.rows.get("card-1")!.card_json as Card).title).toBe("After");
  });

  it("the answer is no when the save cannot be made, so the owner can be asked", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([row("card-1", { title: "Before" })]);
    t.edit((state) => ({ ...state, cards: [makeCard("card-1", { title: "After" })] }));
    t.db.hooks.refuseWrite = () => true;
    t.sync.debouncedSaveToSupabase(t.app(), t.seq(), TEST_USER);

    expect(await t.sync.finishSaving(120)).toBe(false);
    expect((t.db.rows.get("card-1")!.card_json as Card).title).toBe("Before");
    t.sync.endCloudSession(); // stops the retry timer
  });

  it("with nothing waiting the answer is yes and nothing is sent", async () => {
    const t = await open([row("card-1")]);
    const writes = vi.fn();
    t.db.hooks.blobWrite = writes;
    expect(await t.sync.finishSaving(1000)).toBe(true);
    expect(writes).not.toHaveBeenCalled();
  });
});

describe("an insert whose answer was lost", () => {
  it("deleted elsewhere before the next save: the card inserted again stays, here and on the server", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([]);

    // The card is added here. The insert lands, its answer is lost, its event is slow.
    const added = makeCard("card-x", { title: "Added here" });
    t.edit((state) => ({ ...state, cards: [added] }));
    t.db.hooks.loseResponse = (kind) => kind === "insert";
    expect(await t.save()).toBe(false);
    t.db.hooks.loseResponse = undefined;
    const first = { ...t.db.rows.get("card-x")! };

    await new Promise((resolve) => setTimeout(resolve, 5)); // the two inserts are not in the same millisecond
    // Another writer deletes it.
    t.db.rows.delete("card-x");

    // The next save finds no row and inserts the card again.
    expect(await t.save()).toBe(true);
    const second = { ...t.db.rows.get("card-x")! };

    // The three events, in the order they were committed.
    t.db.fire("INSERT", "cards", { new: { id: "card-x", card_json: first.card_json, version: 1, updated_at: first.updated_at } });
    t.db.fire("DELETE", "cards", { old: { id: "card-x", user_id: TEST_USER } });
    t.db.fire("INSERT", "cards", { new: { id: "card-x", card_json: second.card_json, version: 1, updated_at: second.updated_at } });

    expect(await t.save()).toBe(true);
    expect(t.db.rows.has("card-x")).toBe(true);
    expect(t.app().cards.some((c) => c.id === "card-x")).toBe(true);
    expect(t.onCards).not.toHaveBeenCalled();

    // A delete that comes after the second insert's own event is a real one.
    t.db.rows.delete("card-x");
    t.db.fire("DELETE", "cards", { old: { id: "card-x", user_id: TEST_USER } });
    expect(t.app().cards.some((c) => c.id === "card-x")).toBe(false);
    errors.mockRestore();
  });

  it("changed and then deleted elsewhere before the next save: the earlier row's change is not put on the card inserted again", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await open([]);

    const added = makeCard("card-x", { title: "Added here" });
    t.edit((state) => ({ ...state, cards: [added] }));
    t.db.hooks.loseResponse = (kind) => kind === "insert";
    expect(await t.save()).toBe(false);
    t.db.hooks.loseResponse = undefined;
    const first = { ...t.db.rows.get("card-x")! };

    await new Promise((resolve) => setTimeout(resolve, 5));
    // Another writer adds a note to it, then deletes it.
    const noted = makeCard("card-x", { title: "Added here", notes: "A note from elsewhere" });
    t.db.rows.delete("card-x");

    // The next save finds no row and inserts the card again, without the note.
    expect(await t.save()).toBe(true);
    const second = { ...t.db.rows.get("card-x")! };

    // The four events, in the order they were committed.
    t.db.fire("INSERT", "cards", { new: { id: "card-x", card_json: first.card_json, version: 1, updated_at: first.updated_at } });
    t.db.fire("UPDATE", "cards", { new: { id: "card-x", card_json: noted, version: 2, updated_at: "2026-11-02T10:00:00.000Z" } });
    t.db.fire("DELETE", "cards", { old: { id: "card-x", user_id: TEST_USER } });
    t.db.fire("INSERT", "cards", { new: { id: "card-x", card_json: second.card_json, version: 1, updated_at: second.updated_at } });

    // The note belonged to the row that was deleted. The server's card has none, and neither has this one.
    expect(t.onCards).not.toHaveBeenCalled();
    expect(t.app().cards.find((c) => c.id === "card-x")?.notes).toBeUndefined();
    expect(await t.save()).toBe(true);
    expect((t.db.rows.get("card-x")!.card_json as Card).notes).toBeUndefined();

    // A change that comes after the second insert's own event is a real one.
    t.db.fire("UPDATE", "cards", { new: { id: "card-x", card_json: noted, version: 2, updated_at: "2026-11-02T11:00:00.000Z" } });
    expect(t.app().cards.find((c) => c.id === "card-x")?.notes).toBe("A note from elsewhere");
    errors.mockRestore();
  });

  it("an ordinary insert is not waited for: a delete from elsewhere removes the card at once", async () => {
    const t = await open([]);
    t.edit((state) => ({ ...state, cards: [makeCard("card-y")] }));
    expect(await t.save()).toBe(true);

    t.db.rows.delete("card-y");
    t.db.fire("DELETE", "cards", { old: { id: "card-y", user_id: TEST_USER } });
    expect(t.app().cards).toHaveLength(0);
  });
});

describe("a delete event names the card and nothing else", () => {
  it("removes the card held here, whatever version it is at", async () => {
    // The server cuts the old row down to its key on a table with row level
    // security, so there is no version in the event to compare.
    const t = await open([row("card-1", {}, 3)]);
    t.db.fire("DELETE", "cards", { old: { id: "card-1", user_id: TEST_USER } });
    expect(t.app().cards.some((c) => c.id === "card-1")).toBe(false);
  });
});

describe("events belong to one account", () => {
  it("a row that names another account is ignored", async () => {
    const t = await open([row("card-1", { title: "Mine" })]);
    t.db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: makeCard("card-1", { title: "Theirs" }), version: 2, user_id: "user-b" } });
    t.db.fire("INSERT", "cards", { new: { id: "card-b", card_json: makeCard("card-b"), version: 1, user_id: "user-b" } });
    t.db.fire("UPDATE", "app_state", { new: { user_id: "user-b", state: { ...nonCardsOf(baseState), tags: [{ id: "t", name: "Theirs" }] } } });

    expect(t.onCards).not.toHaveBeenCalled();
    expect(t.onBoard).not.toHaveBeenCalled();
  });

  it("a subscription made for one account delivers nothing against another account's snapshot", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [row("card-1")] });
    const sync = await importSyncWith(db);
    await sync.loadStateFromSupabase(); // the snapshot is user-123's
    const onCards = vi.fn();
    const onBoard = vi.fn();
    // Still in place from the account that was signed in before.
    sync.subscribeToBoardChanges("user-a", { onCards, onBoard });

    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: makeCard("card-1", { title: "From the other account" }), version: 2 } });
    db.fire("DELETE", "cards", { old: { id: "card-1" } });
    db.fire("UPDATE", "app_state", { new: { state: { ...nonCardsOf(baseState), tags: [{ id: "t", name: "Theirs" }] } } });

    expect(onCards).not.toHaveBeenCalled();
    expect(onBoard).not.toHaveBeenCalled();
    // And the snapshot is untouched: saving the loaded state writes nothing.
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [makeCard("card-1")] }, sync.getSyncSeq(), TEST_USER)).toBe(true);
    expect(db.calls.cardUpdates).toHaveLength(0);
    expect(db.calls.cardInserts).toHaveLength(0);
  });

  it("an event kept during a load is dropped when it came from another account's subscription", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [row("card-1", { title: "Mine" })] });
    const sync = await importSyncWith(db);
    sync.subscribeToBoardChanges("user-a", { onCards: vi.fn(), onBoard: vi.fn() });

    // The second account's load is reading when the first account's
    // subscription, not yet taken down, receives events.
    db.hooks.cardsRead = () => {
      db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: makeCard("card-1", { title: "Theirs" }), version: 5 } });
      db.fire("INSERT", "cards", { new: { id: "card-a", card_json: makeCard("card-a"), version: 1 } });
      db.fire("UPDATE", "app_state", { new: { state: { ...nonCardsOf(baseState), tags: [{ id: "t", name: "Theirs" }] } } });
    };
    const loaded = (await sync.loadStateFromSupabase())!;

    expect(loaded.cards.map((c) => c.title)).toEqual(["Mine"]);
    expect(loaded.tags).toEqual([]);
  });

  it("an event kept during a load is still taken in when it is for the account being loaded", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [row("card-1", { title: "Mine" })] });
    const sync = await importSyncWith(db);
    sync.subscribeToBoardChanges(TEST_USER, { onCards: vi.fn(), onBoard: vi.fn() });
    db.hooks.cardsRead = () => {
      db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: makeCard("card-1", { title: "Edited during the load" }), version: 2 } });
    };
    const loaded = (await sync.loadStateFromSupabase())!;
    expect(loaded.cards.map((c) => c.title)).toEqual(["Edited during the load"]);
  });
});

describe("metrics are merged with the server's, never written over them", () => {
  const completed = (cardId: string, completedAt: string) => ({
    cardId,
    title: `Card ${cardId}`,
    createdAt: "2026-10-01T00:00:00.000Z",
    completedAt,
    leadTimeMs: 1000,
    cycleTimeMs: 500,
  });
  const empty: MetricsState = { completedCards: [], dailySnapshots: [], focusSessions: [], wipOverrides: [], reviewMarkers: {}, wipViolations: 0, currentStreak: 0, longestStreak: 0 };
  const history: MetricsState = {
    ...empty,
    completedCards: [completed("a", "2026-11-01T10:00:00.000Z")],
    currentStreak: 4,
    longestStreak: 12,
    lastCompletionDate: "2026-11-01",
  };

  /** A metrics table holding one row, or none. */
  async function withMetrics(stored: MetricsState | null, storageUser: string | null = null) {
    const db = makeDb({ blob: nonCardsOf(baseState) });
    const table = { row: stored, writes: [] as MetricsState[], failRead: false };
    const original = db.supabase.from.getMockImplementation()!;
    db.supabase.from.mockImplementation((name: string) => {
      if (name !== "metrics") return original(name);
      return {
        select: () => ({
          eq: () => ({
            single: async () =>
              table.failRead
                ? { data: null, error: { code: "NETWORK", message: "read failed" } }
                : table.row
                  ? { data: { metrics: table.row }, error: null }
                  : { data: null, error: { code: "PGRST116" } },
          }),
        }),
        upsert: async (written: { metrics: MetricsState }) => {
          table.writes.push(written.metrics);
          table.row = written.metrics;
          return { error: null };
        },
      } as never;
    });
    vi.doMock("./storage", () => ({ getStorageUserId: () => storageUser }));
    const sync = await importSyncWith(db);
    return { db, sync, table };
  }

  afterEach(() => {
    vi.doUnmock("./storage");
  });

  it("a new device with no metrics of its own leaves the server's history alone", async () => {
    const { sync, table } = await withMetrics(history);
    expect(await sync.saveMetricsToSupabase(empty)).toBe(true);
    expect(table.writes).toHaveLength(0);
    expect(table.row).toEqual(history);
  });

  it("what this device adds is written together with what the server already held", async () => {
    const { sync, table } = await withMetrics(history);
    const local: MetricsState = { ...empty, completedCards: [completed("b", "2026-11-05T10:00:00.000Z")], currentStreak: 1, longestStreak: 1, lastCompletionDate: "2026-11-05" };

    expect(await sync.saveMetricsToSupabase(local)).toBe(true);
    expect(table.row!.completedCards.map((c) => c.cardId)).toEqual(["b", "a"]);
    expect(table.row!.longestStreak).toBe(12);
  });

  it("writes nothing when the server's copy cannot be read", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { sync, table } = await withMetrics(history);
    table.failRead = true;
    expect(await sync.saveMetricsToSupabase({ ...empty, currentStreak: 1 })).toBe(false);
    expect(table.writes).toHaveLength(0);
    errors.mockRestore();
  });

  it("a first save, with no row on the server, writes this device's metrics", async () => {
    const { sync, table } = await withMetrics(null);
    expect(await sync.saveMetricsToSupabase(history)).toBe(true);
    expect(table.row).toEqual(history);
  });

  it("loads what the server holds, for the app to merge into its own", async () => {
    const { sync } = await withMetrics(history);
    expect(await sync.loadMetricsFromSupabase()).toEqual(history);
  });

  it("a save queued by one account is dropped when another has signed in before it runs", async () => {
    vi.useFakeTimers();
    const { db, sync, table } = await withMetrics(null, "user-a");
    sync.debouncedSaveMetricsToSupabase(history); // queued while user-a is the account
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: "user-b" } } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(table.writes).toHaveLength(0);

    // The same save for the account that is signed in goes through.
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: "user-a" } } });
    sync.debouncedSaveMetricsToSupabase(history);
    await vi.advanceTimersByTimeAsync(1500);
    expect(table.writes).toHaveLength(1);
  });

  it("before signing out, metrics that are waiting are sent and waited for", async () => {
    const { sync, table } = await withMetrics(null, TEST_USER);
    sync.debouncedSaveMetricsToSupabase(history);
    expect(await sync.finishSaving(1000)).toBe(true);
    expect(table.row).toEqual(history);
  });

  it("metrics that could not be saved count as not saved, and go with the next attempt", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { sync, table } = await withMetrics(history, TEST_USER);
    const more: MetricsState = { ...history, completedCards: [completed("b", "2026-11-05T10:00:00.000Z")] };
    table.failRead = true;
    sync.debouncedSaveMetricsToSupabase(more);
    expect(await sync.finishSaving(300)).toBe(false);
    table.failRead = false;
    expect(await sync.finishSaving(300)).toBe(true);
    expect(table.row!.completedCards.map((c) => c.cardId)).toEqual(["b", "a"]);
  });

  it("ending the session drops a metrics save that was waiting", async () => {
    vi.useFakeTimers();
    const { sync, table } = await withMetrics(null, TEST_USER);
    sync.debouncedSaveMetricsToSupabase(history);
    sync.endCloudSession();
    await vi.advanceTimersByTimeAsync(5000);
    expect(table.writes).toHaveLength(0);
  });
});
