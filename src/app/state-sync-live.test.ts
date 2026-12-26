import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { DEFAULT_COLUMNS, DEFAULT_SETTINGS, DEFAULT_TAGS, DEFAULT_TAG_CATEGORIES } from "./constants";
import { importSyncWith, makeCard, makeDb, TEST_USER, type DbRow } from "./syncHarness";
import type { AppState, Settings } from "./types";

// The real board hook on the real sync.ts, against the fake server. Everything
// else that tests the two replaces one of them, and hands a change over in the
// same step. In the app React renders later: a save can finish before the
// state it was merged into has been queued. So nothing here runs inside act().

type Board = Omit<AppState, "cards">;
const defaultBoard: Board = {
  columns: DEFAULT_COLUMNS,
  templates: [],
  settings: DEFAULT_SETTINGS,
  tagCategories: DEFAULT_TAG_CATEGORIES,
  tags: DEFAULT_TAGS,
};
const withSettings = (change: Partial<Settings>): Record<string, unknown> => ({
  ...defaultBoard,
  settings: { ...DEFAULT_SETTINGS, ...change },
});

const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
let close: (() => void) | null = null;

/** The board, open in a tab, with the first load answered. */
async function openBoard(server: { blob: Record<string, unknown> | null; rows?: DbRow[] }, realtime: "joined" | "not yet") {
  const db = makeDb(server);
  const sync = await importSyncWith(db);
  const { useAppState } = await import("./state");
  const hook = renderHook(() => useAppState(TEST_USER));
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  await waitFor(() => expect(sync.getSyncStatus().state).toBe("saved"));
  if (realtime === "joined") {
    for (const call of db.mockChannel.subscribe.mock.calls) ((call as unknown[])[0] as (s: string) => void)("SUBSCRIBED");
    await sync.catchUpWithCloud();
  }
  // Every status shown, with what was true at that moment.
  const shown: { state: string; asksOnClose: boolean; settings: Settings | undefined; title: string | undefined }[] = [];
  const look = () => ({
    state: sync.getSyncStatus().state,
    asksOnClose: asksOnClose(),
    settings: (db.currentBlob() as Board | null)?.settings,
    title: db.rows.get("card-1")?.card_json.title,
  });
  const stop = sync.subscribeSyncStatus(() => shown.push(look()));
  close = () => {
    stop();
    hook.unmount();
  };
  return { db, sync, hook, shown, dispatch: hook.result.current.dispatch, state: () => hook.result.current.state };
}

/** Would the browser ask before closing the tab now? */
function asksOnClose(): boolean {
  const listeners = vi.mocked(window.addEventListener).mock.calls.filter(([type]) => type === "beforeunload").length;
  const removed = vi.mocked(window.removeEventListener).mock.calls.filter(([type]) => type === "beforeunload").length;
  return listeners > removed;
}

const card: DbRow = {
  id: "card-1",
  card_json: makeCard("card-1", { title: "Old title" }),
  version: 1,
  updated_at: "2026-11-01T09:00:00.000Z",
};

/** Another device edits the notes of the card, and no event has reached this one. */
function notesChangedElsewhere(db: ReturnType<typeof makeDb>) {
  const row = db.rows.get("card-1")!;
  row.card_json = { ...row.card_json, notes: "Theirs" };
  row.version += 1;
  row.updated_at = "2026-11-02T10:00:00.000Z";
}

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  vi.spyOn(window, "addEventListener");
  vi.spyOn(window, "removeEventListener");
});

afterEach(() => {
  close?.();
  close = null;
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  vi.restoreAllMocks();
});

describe("a save that met another device's change", () => {
  it("a card: Saved is not shown, and the tab asks before closing, until the merged edit has landed", async () => {
    const t = await openBoard({ blob: { ...defaultBoard }, rows: [{ ...card }] }, "joined");
    notesChangedElsewhere(t.db);
    t.dispatch({ type: "UPDATE_CARD", card: { ...t.state().cards[0]!, title: "New title" } });
    await waitFor(() => expect(t.db.calls.cardUpdates).toHaveLength(2), { timeout: 5000 });
    await waitFor(() => expect(t.shown.at(-1)?.state).toBe("saved"));

    expect(t.shown.map((s) => s.state)).toEqual(["saving", "saved"]);
    expect(t.shown[0]!.asksOnClose).toBe(true);
    expect(t.shown[1]).toMatchObject({ asksOnClose: false, title: "New title" });
    expect(t.db.rows.get("card-1")!.card_json).toMatchObject({ title: "New title", notes: "Theirs" });
  }, 10_000);

  it("a card: signing out straight after the edit waits for the merged edit", async () => {
    const t = await openBoard({ blob: { ...defaultBoard }, rows: [{ ...card }] }, "joined");
    notesChangedElsewhere(t.db);
    t.dispatch({ type: "UPDATE_CARD", card: { ...t.state().cards[0]!, title: "New title" } });
    await waitFor(() => expect(t.sync.getSyncStatus().unsaved).toBe(true));
    const started = Date.now();
    expect(await t.sync.finishSaving()).toBe(true);
    // Sent as soon as the app has queued it. Waiting out the usual delay could
    // use up the time signing out allows, and ask about a save that was fine.
    expect(Date.now() - started).toBeLessThan(900);
    expect(t.db.rows.get("card-1")!.card_json).toMatchObject({ title: "New title", notes: "Theirs" });
  }, 10_000);

  it("a board setting: the same, for the status, closing the tab and signing out", async () => {
    // Realtime has not joined, so the save reads the board first and finds theirs.
    const t = await openBoard({ blob: { ...defaultBoard } }, "not yet");
    t.db.setBlob(withSettings({ staleCardThreshold: 14 }), "2026-11-02T10:00:00.000Z");
    t.dispatch({ type: "SET_SETTINGS", settings: { ...DEFAULT_SETTINGS, celebrations: false } });
    await waitFor(() => expect(t.sync.getSyncStatus().unsaved).toBe(true));
    expect(await t.sync.finishSaving()).toBe(true);

    expect(t.shown.map((s) => s.state)).toEqual(["saving", "saved"]);
    expect(t.shown[0]!.asksOnClose).toBe(true);
    expect(t.shown[1]).toMatchObject({ asksOnClose: false, settings: { celebrations: false, staleCardThreshold: 14 } });
  }, 10_000);

  it("a device that only receives a change never says it has something unsaved", async () => {
    const t = await openBoard({ blob: { ...defaultBoard }, rows: [{ ...card }] }, "joined");
    notesChangedElsewhere(t.db);
    const row = t.db.rows.get("card-1")!;
    t.db.fire("UPDATE", "cards", { new: { ...row, user_id: TEST_USER } });
    const theirs = withSettings({ staleCardThreshold: 14 });
    t.db.setBlob(theirs, "2026-11-02T10:00:01.000Z");
    t.db.fire("UPDATE", "app_state", { new: { user_id: TEST_USER, state: theirs, updated_at: "2026-11-02T10:00:01.000Z" } });
    await waitFor(() => expect(t.state().settings.staleCardThreshold).toBe(14));
    expect(t.state().cards[0]!.notes).toBe("Theirs");
    // Long enough for the queued save to have run.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(t.shown).toEqual([]);
    expect(t.sync.getSyncStatus()).toEqual({ state: "saved", unsaved: false });
    expect(asksOnClose()).toBe(false);
    expect(t.db.calls.cardUpdates).toHaveLength(0);
    expect(t.db.calls.blobUpserts).toHaveLength(0);
  }, 10_000);
});

describe("a new account opened on two devices", () => {
  it("the first board write fails and the other device creates the board: the setting changed here is kept", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const t = await openBoard({ blob: null }, "joined");
    t.db.hooks.refuseWrite = (what) => what === "board";
    t.dispatch({ type: "SET_SETTINGS", settings: { ...DEFAULT_SETTINGS, celebrations: false } });
    await waitFor(() => expect(t.db.calls.blobUpserts).toHaveLength(1), { timeout: 3000 });
    t.db.setBlob(withSettings({ staleCardThreshold: 14 }), "2026-11-02T10:00:00.000Z");
    t.db.hooks.refuseWrite = undefined;
    t.sync.retrySaveNow();
    await waitFor(() => expect(t.shown.at(-1)?.state).toBe("saved"), { timeout: 5000 });

    expect(t.state().settings).toMatchObject({ celebrations: false, staleCardThreshold: 14 });
    expect((t.db.currentBlob() as Board).settings).toMatchObject({ celebrations: false, staleCardThreshold: 14 });
  }, 12_000);

  it("the other device created the board before this one's first write: both changes are kept", async () => {
    const t = await openBoard({ blob: null }, "joined");
    // An INSERT: the subscription listens for updates, so there is no event.
    t.db.setBlob(withSettings({ staleCardThreshold: 14 }), "2026-11-02T10:00:00.000Z");
    t.dispatch({ type: "SET_SETTINGS", settings: { ...DEFAULT_SETTINGS, celebrations: false } });
    await waitFor(() => expect(t.shown.at(-1)?.state).toBe("saved"), { timeout: 5000 });

    expect(t.state().settings).toMatchObject({ celebrations: false, staleCardThreshold: 14 });
    expect((t.db.currentBlob() as Board).settings).toMatchObject({ celebrations: false, staleCardThreshold: 14 });
  }, 12_000);

  it("the other device's board arrives as an event before this one's first write: both changes are kept", async () => {
    const t = await openBoard({ blob: null }, "joined");
    t.dispatch({ type: "SET_SETTINGS", settings: { ...DEFAULT_SETTINGS, celebrations: false } });
    const theirs = withSettings({ staleCardThreshold: 14 });
    t.db.setBlob(theirs, "2026-11-02T10:00:00.000Z");
    t.db.fire("UPDATE", "app_state", { new: { user_id: TEST_USER, state: theirs, updated_at: "2026-11-02T10:00:00.000Z" } });
    await waitFor(() => expect(t.shown.at(-1)?.state).toBe("saved"), { timeout: 5000 });

    expect(t.state().settings).toMatchObject({ celebrations: false, staleCardThreshold: 14 });
    expect((t.db.currentBlob() as Board).settings).toMatchObject({ celebrations: false, staleCardThreshold: 14 });
  }, 12_000);
});

describe("work done while the first load is still reading", () => {
  it("counts as unsaved as soon as the load answers with a board", async () => {
    const db = makeDb({ blob: { ...defaultBoard }, rows: [{ ...card }] });
    let answer: () => void = () => {};
    const held = new Promise<void>((resolve) => (answer = resolve));
    db.supabase.auth.getUser.mockImplementationOnce(async () => {
      await held;
      return { data: { user: { id: TEST_USER } } };
    });
    const sync = await importSyncWith(db);
    const { useAppState } = await import("./state");
    const hook = renderHook(() => useAppState(TEST_USER));
    close = () => hook.unmount();
    environment.IS_REACT_ACT_ENVIRONMENT = false;
    hook.result.current.dispatch({ type: "SET_SETTINGS", settings: { ...DEFAULT_SETTINGS, celebrations: false } });
    await waitFor(() => expect(hook.result.current.state.settings.celebrations).toBe(false));
    answer();
    await waitFor(() => expect(hook.result.current.state.cards).toHaveLength(1));
    // The save is still a second away.
    await waitFor(() => expect(sync.getSyncStatus()).toEqual({ state: "saving", unsaved: true }), { timeout: 500 });
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(asksOnClose()).toBe(true);
  });
});
