/**
 * Integration tests for the useAppState ↔ Supabase sync wiring.
 *
 * Regression target: the empty-default-state queued at mount used to
 * wipe a populated cloud row after IMPORT_STATE arrived, because the
 * queued save survived the isExternalUpdate guard. These tests pin the
 * fix in place.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import type { AppState } from "./types";
import { DEFAULT_SETTINGS, DEFAULT_COLUMNS, DEFAULT_TAG_CATEGORIES, DEFAULT_TAGS } from "./constants";

const cloudCardsState: AppState = {
  cards: [
    {
      id: "cloud-card-1",
      title: "Real cloud card",
      column: "todo",
      order: 0,
      createdAt: "2026-04-01T00:00:00Z",
      updatedAt: "2026-04-01T00:00:00Z",
    },
  ],
  columns: DEFAULT_COLUMNS,
  templates: [],
  settings: DEFAULT_SETTINGS,
  tagCategories: DEFAULT_TAG_CATEGORIES,
  tags: DEFAULT_TAGS,
};

// Each test creates its own mocks; resetModules between tests so the
// dynamic import of state.ts picks up the latest mock implementations.
describe("useAppState ↔ Supabase sync", () => {
  beforeEach(() => {
    vi.resetModules();
    // The real storage module, minus its one-second debounced write: a write
    // left pending by one test would otherwise land in localStorage while a
    // later test is mounting, and be read back as that test's stored board.
    vi.doMock("./storage", async () => ({
      ...(await vi.importActual<typeof import("./storage")>("./storage")),
      debouncedSaveState: vi.fn(),
      flushSaveState: vi.fn(),
    }));
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("does NOT flush an empty save before cloud load completes", async () => {
    const saveStateCalls: AppState[] = [];

    // Resolve the cloud load on demand so the test controls timing.
    let resolveCloudLoad: (state: AppState | null) => void = () => {};
    const cloudLoadPromise = new Promise<AppState | null>((res) => {
      resolveCloudLoad = res;
    });

    vi.doMock("./supabase", () => ({
      supabase: { auth: { getUser: vi.fn() }, from: vi.fn() },
      isSupabaseConfigured: () => true,
    }));

    vi.doMock("./sync", () => ({
        getSyncSeq: () => 7,
      loadCloudState: vi.fn(() =>
        cloudLoadPromise.then((s) => (s ? { kind: "loaded", state: s } : { kind: "empty" }))
      ),
      saveStateToSupabase: vi.fn(async (state: AppState) => {
        saveStateCalls.push(state);
        return true;
      }),
      // debouncedSaveToSupabase calls saveStateToSupabase synchronously
      // in this test so we can assert call count without dealing with
      // real timers — the actual debounce is covered in sync.test.ts.
      debouncedSaveToSupabase: vi.fn((state: AppState) => {
        saveStateCalls.push(state);
      }),
      flushSaveToSupabase: vi.fn(),
      cancelPendingSaveToSupabase: vi.fn(),
      endCloudSession: vi.fn(),
      subscribeToBoardChanges: vi.fn(() => null),
      debouncedSaveMetricsToSupabase: vi.fn(),
    }));

    const { useAppState } = await import("./state");

    renderHook(() => useAppState("user-x"));

    // Mount has happened, but cloud load is still pending. The bug would
    // queue saveStateCalls[0] = empty default state here.
    expect(saveStateCalls).toHaveLength(0);

    // Resolve the cloud load with real cards.
    await act(async () => {
      resolveCloudLoad(cloudCardsState);
      // Give React a tick to flush effects.
      await Promise.resolve();
      await Promise.resolve();
    });

    // The pinned regression: the EMPTY default state from mount must never
    // reach the sync layer. (Since 4b, the imported cloud state itself IS
    // queued after load — deliberately: saves are diffs against the
    // last-seen server state, so it no-ops server-side.)
    const emptySaves = saveStateCalls.filter((s) => s.cards.length === 0);
    expect(emptySaves, "no empty-state save should ever be queued").toHaveLength(0);
  });

  it("calls cancelPendingSaveToSupabase when cloud load finishes", async () => {
    const cancelMock = vi.fn();

    vi.doMock("./supabase", () => ({
      supabase: { auth: { getUser: vi.fn() }, from: vi.fn() },
      isSupabaseConfigured: () => true,
    }));

    vi.doMock("./sync", () => ({
        getSyncSeq: () => 7,
      loadCloudState: vi.fn(async () => ({ kind: "empty" })),
      saveStateToSupabase: vi.fn(async () => true),
      debouncedSaveToSupabase: vi.fn(),
      flushSaveToSupabase: vi.fn(),
      cancelPendingSaveToSupabase: cancelMock,
      endCloudSession: vi.fn(),
      subscribeToBoardChanges: vi.fn(() => null),
      debouncedSaveMetricsToSupabase: vi.fn(),
    }));

    const { useAppState } = await import("./state");

    renderHook(() => useAppState("user-y"));

    await waitFor(() => {
      expect(cancelMock).toHaveBeenCalled();
    });
  });

  // The capture inbox waits for this flag before it expires anything, so that
  // a period she chose is never overridden by the defaults a device starts from.
  describe("cloudLoaded: whether settings are the stored ones yet", () => {
    type Load =
      | { kind: "loaded"; state: AppState }
      | { kind: "cards-only"; cards: AppState["cards"] }
      | { kind: "empty" }
      | { kind: "unavailable" };

    function mockCloud(load: () => Load | Promise<Load>, hasCloud = true) {
      const loads = { count: 0 };
      vi.doMock("./supabase", () => ({
        supabase: hasCloud ? { auth: { getUser: vi.fn() }, from: vi.fn() } : null,
        isSupabaseConfigured: () => hasCloud,
      }));
      vi.doMock("./sync", () => ({
        getSyncSeq: () => 7,
        loadCloudState: vi.fn(async () => {
          loads.count++;
          return load();
        }),
        saveStateToSupabase: vi.fn(async () => true),
        debouncedSaveToSupabase: vi.fn(),
        flushSaveToSupabase: vi.fn(),
        cancelPendingSaveToSupabase: vi.fn(),
        subscribeToBoardChanges: vi.fn(() => null),
        endCloudSession: vi.fn(),
        debouncedSaveMetricsToSupabase: vi.fn(),
      }));
      return loads;
    }

    const stored = { ...DEFAULT_SETTINGS, capture: { modes: {}, ignore: [], retentionDays: 0 } };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("is false until the board has loaded, and turns true together with her settings", async () => {
      let resolveLoad: (load: Load) => void = () => {};
      mockCloud(() => new Promise<Load>((res) => (resolveLoad = res)));
      const { useAppState } = await import("./state");
      const seen: { loaded: boolean; retention: number | undefined }[] = [];
      const hook = renderHook(() => {
        const app = useAppState("user-s");
        seen.push({ loaded: app.cloudLoaded, retention: app.state.settings.capture?.retentionDays });
        return app;
      });
      expect(hook.result.current.cloudLoaded).toBe(false);
      expect(hook.result.current.state.settings.capture).toBeUndefined();

      await act(async () => {
        resolveLoad({ kind: "loaded", state: { ...cloudCardsState, settings: stored } });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(hook.result.current.cloudLoaded).toBe(true);
      expect(hook.result.current.state.settings.capture?.retentionDays).toBe(0);
      // No render may say "loaded" while still holding the settings from before the load.
      expect(seen.filter((s) => s.loaded && s.retention !== 0)).toEqual([]);
    });

    // In both cases the server holds no board row, so it holds no settings
    // that could differ from this device's: they are the ones that get saved.
    it.each<[string, Load]>([
      ["finds an empty account", { kind: "empty" }],
      ["finds cards but no board row", { kind: "cards-only", cards: cloudCardsState.cards }],
    ])("turns true when the load %s", async (_name, answer) => {
      let resolveLoad: (load: Load) => void = () => {};
      mockCloud(() => new Promise<Load>((res) => (resolveLoad = res)));
      const { useAppState } = await import("./state");
      const hook = renderHook(() => useAppState("user-s"));
      expect(hook.result.current.cloudLoaded).toBe(false);

      await act(async () => {
        resolveLoad(answer);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(hook.result.current.cloudLoaded).toBe(true);
    });

    it("stays false while the load fails, and turns true when a later attempt is answered", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      const answers: Load[] = [
        { kind: "unavailable" },
        { kind: "unavailable" },
        { kind: "loaded", state: { ...cloudCardsState, settings: stored } },
      ];
      const loads = mockCloud(() => answers.shift() ?? { kind: "unavailable" });
      const { useAppState } = await import("./state");
      const hook = renderHook(() => useAppState("user-s"));

      await tick(0);
      expect(loads.count).toBe(1);
      expect(hook.result.current.cloudLoaded).toBe(false);

      // The second attempt fails as well: an attempt is not an answer.
      await tick(2_000);
      expect(loads.count).toBe(2);
      expect(hook.result.current.cloudLoaded).toBe(false);
      expect(hook.result.current.state.settings.capture).toBeUndefined();

      await tick(5_000);
      expect(loads.count).toBe(3);
      expect(hook.result.current.cloudLoaded).toBe(true);
      expect(hook.result.current.state.settings.capture?.retentionDays).toBe(0);
    });

    it("stays false when nobody is signed in, so no load is ever answered", async () => {
      mockCloud(() => ({ kind: "unavailable" }));
      const { useAppState } = await import("./state");
      const hook = renderHook(() => useAppState(null));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(hook.result.current.cloudLoaded).toBe(false);
    });

    it("is true from the start when there is no cloud, because this device's copy is the only one", async () => {
      mockCloud(() => ({ kind: "unavailable" }), false);
      const { useAppState } = await import("./state");
      const hook = renderHook(() => useAppState());
      expect(hook.result.current.cloudLoaded).toBe(true);
    });
  });

  // Saving is a diff against the server, so any undo that restores a state
  // from before a cloud load or a remote change deletes or reverts server data.
  describe("undo never reaches behind what the server sent", () => {
    type Board = Omit<AppState, "cards">;
    type Handlers = {
      onCards: (change: {
        upserts: AppState["cards"];
        removes: string[];
        bases?: Record<string, AppState["cards"][number]>;
        seq?: number;
      }) => void;
      onBoard: (board: Board, base: Board | null, seq?: number) => void;
    };

    type Load =
      | { kind: "loaded"; state: AppState }
      | { kind: "cards-only"; cards: AppState["cards"] }
      | { kind: "empty" }
      | { kind: "unavailable" };

    // `cloud` is what the load answers; a function is asked once per attempt.
    // `stored` is the copy this browser kept from an earlier session.
    async function mountWithCloud(
      cloud: AppState | Load | null | Promise<Load> | (() => Load | Promise<Load>),
      stored?: AppState
    ) {
      let handlers: Handlers | null = null;
      let loadCount = 0;
      const debouncedSave = vi.fn();
      if (stored) {
        vi.doMock("./storage", () => ({
          loadState: () => stored,
          debouncedSaveState: vi.fn(),
          flushSaveState: vi.fn(),
          setStorageUserId: vi.fn(),
        }));
      }
      vi.doMock("./supabase", () => ({
        supabase: { auth: { getUser: vi.fn() }, from: vi.fn() },
        isSupabaseConfigured: () => true,
      }));
      vi.doMock("./sync", () => ({
        getSyncSeq: () => 7,
        loadCloudState: vi.fn(async () => {
          loadCount++;
          const found = await (typeof cloud === "function" ? cloud() : cloud);
          return found && "kind" in found ? found : found ? { kind: "loaded", state: found } : { kind: "empty" };
        }),
        saveStateToSupabase: vi.fn(async () => true),
        debouncedSaveToSupabase: debouncedSave,
        flushSaveToSupabase: vi.fn(),
        cancelPendingSaveToSupabase: vi.fn(),
        endCloudSession: vi.fn(),
        subscribeToBoardChanges: vi.fn((_userId: string, h: Handlers) => {
          handlers = h;
          return () => {};
        }),
        debouncedSaveMetricsToSupabase: vi.fn(),
      }));
      const { useAppState } = await import("./state");
      const hook = renderHook(() => useAppState("user-z"));
      const expected =
        cloud === null || cloud instanceof Promise || typeof cloud === "function" ? null
        : !("kind" in cloud) ? cloud.cards
        : cloud.kind === "loaded" ? cloud.state.cards
        : cloud.kind === "cards-only" ? cloud.cards
        : null;
      if (expected) {
        await waitFor(() => expect(hook.result.current.state.cards).toHaveLength(expected.length));
      }
      await waitFor(() => expect(handlers).not.toBeNull());
      return { hook, remote: () => handlers!, debouncedSave, loads: () => loadCount };
    }

    const pressUndo = (target: EventTarget = window) =>
      act(() => {
        target.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }));
      });

    const remoteCard = {
      id: "remote-card",
      title: "Added by an agent",
      column: "todo",
      order: 5,
      createdAt: "2026-12-25T00:00:00Z",
      updatedAt: "2026-12-25T00:00:00Z",
    };

    it("Cmd+Z right after the cloud load changes nothing", async () => {
      const { hook } = await mountWithCloud(cloudCardsState);
      expect(hook.result.current.canUndo).toBe(false);

      pressUndo();

      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
    });

    it("the Undo button's action right after the cloud load changes nothing", async () => {
      const { hook } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "UNDO" }));

      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
    });

    it("undoing a local step keeps a card that arrived from elsewhere after it", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      act(() => remote().onCards({ upserts: [remoteCard], removes: [] }));
      expect(hook.result.current.state.cards).toHaveLength(3);

      pressUndo();

      // Only the local add is undone.
      expect(hook.result.current.state.cards.map((c) => c.id).sort()).toEqual(["cloud-card-1", "remote-card"]);
    });

    it("a card that arrives from elsewhere is not itself an undo step", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);

      act(() => remote().onCards({ upserts: [remoteCard], removes: [] }));
      expect(hook.result.current.canUndo).toBe(false);

      pressUndo();

      expect(hook.result.current.state.cards).toHaveLength(2);
    });

    it("undoing a local step does not bring back a card deleted elsewhere", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      act(() => remote().onCards({ upserts: [], removes: ["cloud-card-1"] }));

      pressUndo();

      expect(hook.result.current.state.cards).toHaveLength(0);
    });

    it("undoing a local step keeps columns and settings changed elsewhere", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const { cards: _cards, ...board } = cloudCardsState;
      void _cards;

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      act(() =>
        remote().onBoard(
          {
            ...board,
            columns: board.columns.slice(0, 3),
            settings: { ...board.settings, celebrations: !board.settings.celebrations },
          },
          board
        )
      );

      pressUndo();

      expect(hook.result.current.state.columns).toHaveLength(3);
      expect(hook.result.current.state.settings.celebrations).toBe(!board.settings.celebrations);
      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
    });

    // The server stores cards as jsonb, which returns keys in its own order.
    const reordered = <T extends object>(value: T): T =>
      Object.fromEntries(Object.entries(value).reverse()) as T;

    // sync.ts drops echoes of this client's own saves (see sync.test.ts), so
    // everything below is a real change from elsewhere, delivered with the
    // server's previous version of the card as its base.

    it("undoing a local step keeps a remote edit to another card", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const original = hook.result.current.state.cards[0]!;

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      act(() =>
        remote().onCards({
          upserts: [reordered({ ...original, title: "Renamed elsewhere" })],
          removes: [],
          bases: { [original.id]: original },
        })
      );

      pressUndo();

      const cards = hook.result.current.state.cards;
      expect(cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
      expect(cards[0]!.title).toBe("Renamed elsewhere");
    });

    it("a remote edit to one field keeps an unsaved local edit to another, and that edit can still be undone", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const original = hook.result.current.state.cards[0]!;

      // Typed here, not saved yet. Elsewhere, notes are added to the card as
      // the server still has it, with the old title.
      act(() => hook.result.current.dispatch({ type: "UPDATE_CARD", card: { ...original, title: "Title edited here" } }));
      act(() =>
        remote().onCards({
          upserts: [reordered({ ...original, notes: "Notes added elsewhere" })],
          removes: [],
          bases: { [original.id]: original },
        })
      );

      const merged = hook.result.current.state.cards[0]!;
      expect(merged.title).toBe("Title edited here");
      expect(merged.notes).toBe("Notes added elsewhere");

      pressUndo();

      const card = hook.result.current.state.cards[0]!;
      expect(card.title).toBe("Real cloud card");
      expect(card.notes).toBe("Notes added elsewhere");
    });

    it("a remote edit that puts back an earlier value is applied, not mistaken for an old save", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const original = hook.result.current.state.cards[0]!;

      // Renamed here and saved, so the server's version (the base) has the new title.
      act(() => hook.result.current.dispatch({ type: "UPDATE_CARD", card: { ...original, title: "Second" } }));
      const second = hook.result.current.state.cards[0]!;
      // Another device renames it back to the first title.
      act(() =>
        remote().onCards({ upserts: [{ ...second, title: original.title }], removes: [], bases: { [second.id]: second } })
      );

      expect(hook.result.current.state.cards[0]!.title).toBe("Real cloud card");
      pressUndo();
      expect(hook.result.current.state.cards[0]!.title).toBe("Real cloud card");
    });

    it("a card deleted here and then deleted elsewhere does not come back on undo", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "DELETE_CARD", id: "cloud-card-1" }));
      expect(hook.result.current.state.cards).toHaveLength(0);
      expect(hook.result.current.canUndo).toBe(true);
      // Not our own delete coming back (sync.ts drops that): another device's.
      act(() => remote().onCards({ upserts: [], removes: ["cloud-card-1"] }));

      pressUndo();

      // The server no longer has the card, so undo must not show it again.
      expect(hook.result.current.state.cards).toHaveLength(0);
    });

    it("a card created here is not copied into earlier undo states by a remote change to it", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      const mine = hook.result.current.state.cards.find((c) => c.title === "Mine")!;
      // Saved, then tagged by an agent.
      act(() =>
        remote().onCards({ upserts: [{ ...mine, notes: "Tagged elsewhere" }], removes: [], bases: { [mine.id]: mine } })
      );
      expect(hook.result.current.state.cards.find((c) => c.id === mine.id)!.notes).toBe("Tagged elsewhere");

      pressUndo();

      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
    });

    it("a card deleted here comes back when the server changes it, and undo and redo both keep the server's change", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const original = hook.result.current.state.cards[0]!;

      act(() => hook.result.current.dispatch({ type: "DELETE_CARD", id: original.id }));
      act(() =>
        remote().onCards({
          upserts: [{ ...original, notes: "Changed elsewhere" }],
          removes: [],
          bases: { [original.id]: original },
        })
      );

      // The server's version wins over the unsaved local delete.
      expect(hook.result.current.state.cards.map((c) => c.notes)).toEqual(["Changed elsewhere"]);

      // Undo goes back to before the delete, with the server's change merged in.
      pressUndo();
      expect(hook.result.current.state.cards.map((c) => c.notes)).toEqual(["Changed elsewhere"]);

      // Redo returns to the state the user saw: the card is still there.
      act(() => hook.result.current.dispatch({ type: "REDO" }));
      expect(hook.result.current.state.cards.map((c) => c.notes)).toEqual(["Changed elsewhere"]);
    });

    it("every save says which server change its state includes", async () => {
      const { hook, remote, debouncedSave } = await mountWithCloud(cloudCardsState);
      const lastSeq = () => debouncedSave.mock.calls.at(-1)![1] as number;

      // After the load: the number the load reported.
      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      expect(lastSeq()).toBe(7);

      // A remote change moves it on, together with the state that includes it.
      act(() => remote().onCards({ upserts: [remoteCard], removes: [], seq: 9 }));
      expect(debouncedSave.mock.calls.at(-1)![0].cards.some((c: { id: string }) => c.id === "remote-card")).toBe(true);
      expect(lastSeq()).toBe(9);

      // Undo keeps it: the earlier state had the remote change folded in too.
      pressUndo();
      expect(lastSeq()).toBe(9);

      // It never goes backwards: a change numbered 8 arrives, and the save
      // of the next local edit still carries 9.
      const { cards: _cards, ...board } = hook.result.current.state;
      void _cards;
      act(() => remote().onBoard({ ...board, columns: board.columns.slice(0, 2) }, board, 8));
      const before = debouncedSave.mock.calls.length;
      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Another of mine" }));
      expect(debouncedSave.mock.calls.length).toBeGreaterThan(before);
      expect(lastSeq()).toBe(9);

      // A board change moves it on as a card change does.
      const { cards: _cardsNow, ...boardNow } = hook.result.current.state;
      void _cardsNow;
      act(() => remote().onBoard({ ...boardNow, columns: boardNow.columns.slice(0, 1) }, boardNow, 11));
      expect(lastSeq()).toBe(11);

      // Undo and redo both keep it. A redone state saved with no number
      // would be taken as up to date with everything.
      pressUndo();
      expect(lastSeq()).toBe(11);
      act(() => hook.result.current.dispatch({ type: "REDO" }));
      expect(lastSeq()).toBe(11);
    });

    it("a card whose creation was undone here, and which the server then changes, survives undoing an older step", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "An older step" }));
      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      const mine = hook.result.current.state.cards.find((c) => c.title === "Mine")!;
      // Saved, then the creation is undone. Before that delete is saved, an
      // agent edits the card: the server's change wins and the card is back.
      pressUndo();
      expect(hook.result.current.state.cards.some((c) => c.id === mine.id)).toBe(false);
      act(() => remote().onCards({ upserts: [{ ...mine, notes: "Edited by an agent" }], removes: [], seq: 9 }));
      expect(hook.result.current.state.cards.some((c) => c.id === mine.id)).toBe(true);

      // Undoing the older step must not land on a state without the card:
      // saved, that state would delete the agent's card on the server.
      pressUndo();
      expect(hook.result.current.state.cards.some((c) => c.title === "An older step")).toBe(false);
      expect(hook.result.current.state.cards.find((c) => c.id === mine.id)?.notes).toBe("Edited by an agent");
    });

    it("a server change to a card deleted here survives undoing a later, unrelated step", async () => {
      const { hook, remote, debouncedSave } = await mountWithCloud(cloudCardsState);
      const cardA = hook.result.current.state.cards[0]!;

      act(() => hook.result.current.dispatch({ type: "DELETE_CARD", id: cardA.id }));
      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Card B" }));
      // The server changes A before the local delete lands: its version wins.
      const changed = { ...cardA, notes: "Changed elsewhere" };
      act(() => remote().onCards({ upserts: [changed], removes: [], bases: { [cardA.id]: cardA }, seq: 9 }));
      expect(hook.result.current.state.cards.map((c) => c.title).sort()).toEqual(["Card B", cardA.title].sort());

      // Undo the unrelated addition of B. A, as the server has it, is still
      // there: a state without it would make the next save delete it.
      pressUndo();
      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual([cardA.id]);
      expect(hook.result.current.state.cards[0]!.notes).toBe("Changed elsewhere");
      expect(debouncedSave.mock.calls.at(-1)![0].cards.map((c: { id: string }) => c.id)).toEqual([cardA.id]);

      // Undo again, to before the delete: still there, with the server's change.
      pressUndo();
      expect(hook.result.current.state.cards.map((c) => c.notes)).toEqual(["Changed elsewhere"]);
    });

    it("an edit made while the load of a new account is in progress is saved once the load finishes", async () => {
      let finish: (load: Load) => void = () => {};
      const pending = new Promise<Load>((resolve) => { finish = resolve; });
      const { hook, debouncedSave } = await mountWithCloud(pending);

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Typed during the load" }));
      expect(debouncedSave).not.toHaveBeenCalled(); // held until the load is done

      await act(async () => { finish({ kind: "empty" }); await pending; });

      await waitFor(() => expect(debouncedSave).toHaveBeenCalled());
      const [saved, seq] = debouncedSave.mock.calls.at(-1)!;
      expect(saved.cards.map((c: { title: string }) => c.title)).toEqual(["Typed during the load"]);
      expect(seq).toBe(7);
    });

    it("a server change that leaves the state as it is still queues the save again with the new number", async () => {
      const { hook, remote, debouncedSave } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      const queued = debouncedSave.mock.calls.at(-1)!;
      expect(queued[1]).toBe(7);

      // The queued save would skip any card this change touched. Nothing in
      // the state moves, so only the number can trigger the save again.
      act(() => remote().onCards({ upserts: [], removes: [], seq: 12 }));

      const requeued = debouncedSave.mock.calls.at(-1)!;
      expect(requeued[1]).toBe(12);
      expect(requeued[0]).toBe(queued[0]);
    });

    it("cards on the server with no board row are shown, not undoable, and kept by the next save", async () => {
      const serverCards = cloudCardsState.cards;
      const { hook, debouncedSave } = await mountWithCloud({ kind: "cards-only", cards: serverCards });

      await waitFor(() => expect(hook.result.current.state.cards).toEqual(serverCards));
      expect(hook.result.current.canUndo).toBe(false);
      pressUndo();
      expect(hook.result.current.state.cards).toEqual(serverCards);

      // Every state handed to a save holds the server's cards. A state without
      // them, marked up to date, would delete them.
      await waitFor(() => expect(debouncedSave).toHaveBeenCalled());
      for (const [saved, seq] of debouncedSave.mock.calls) {
        expect(saved.cards).toEqual(serverCards);
        expect(seq).toBe(7);
      }
    });

    it("a load with no answer leaves the state marked as never having seen the server", async () => {
      const { hook, debouncedSave } = await mountWithCloud({ kind: "unavailable" });

      await waitFor(() => expect(hook.result.current.canUndo).toBe(false));
      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Typed while offline" }));

      // sync.ts refuses a save whose number is below the load's.
      await waitFor(() => expect(debouncedSave).toHaveBeenCalled());
      for (const call of debouncedSave.mock.calls) expect(call[1]).toBe(0);
    });

    // The load replaces the stored copy, which may be out of date. What the
    // user did in this session before the load answered is theirs and stays.
    describe("what the user did before the load answered is carried across", () => {
      const card = (id: string, over: Partial<AppState["cards"][number]> = {}): AppState["cards"][number] => ({
        id,
        title: `Card ${id}`,
        column: "todo",
        order: 0,
        createdAt: "2026-04-01T00:00:00Z",
        updatedAt: "2026-04-01T00:00:00Z",
        ...over,
      });
      const columns = [
        { id: "todo", title: "To Do", order: 0, icon: "inbox", color: "#10b981", wipLimit: null, isTerminal: false },
        { id: "done", title: "Done", order: 1, icon: "check", color: "#10b981", wipLimit: null, isTerminal: true },
      ] as AppState["columns"];
      const board = { ...cloudCardsState, columns, settings: { ...DEFAULT_SETTINGS, autoArchive: true } };

      function held() {
        let answer: (load: Load) => void = () => {};
        const pending = new Promise<Load>((resolve) => {
          answer = resolve;
        });
        return { pending, answer: (load: Load) => act(async () => { answer(load); await pending; }) };
      }
      const titles = (hook: { result: { current: { state: AppState } } }) =>
        hook.result.current.state.cards.map((c) => c.title);

      it("a card added while the load was reading is kept and saved, and stored cards the server lacks still go", async () => {
        const stored = { ...board, cards: [card("a"), card("gone-elsewhere")] };
        const { pending, answer } = held();
        const { hook, debouncedSave } = await mountWithCloud(pending, stored);

        act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Typed while loading" }));
        await answer({ kind: "loaded", state: { ...board, cards: [card("a", { notes: "From the server" }), card("b")] } });

        expect(titles(hook)).toEqual(["Card a", "Card b", "Typed while loading"]);
        expect(hook.result.current.state.cards[0]!.notes).toBe("From the server");
        // The state with the new card is saved as having seen the load.
        const [saved, seq] = debouncedSave.mock.calls.at(-1) as [AppState, number];
        expect(saved.cards.map((c) => c.title)).toContain("Typed while loading");
        expect(seq).toBe(7);

        // What was carried across is one undo step, back to the board exactly
        // as the server sent it. Nothing older can be reached.
        expect(hook.result.current.canUndo).toBe(true);
        pressUndo();
        expect(titles(hook)).toEqual(["Card a", "Card b"]);
        expect(hook.result.current.state.cards[0]!.notes).toBe("From the server");
        expect(hook.result.current.canUndo).toBe(false);
        pressUndo();
        expect(titles(hook)).toEqual(["Card a", "Card b"]);
      });

      it("a load with nothing to carry leaves no undo step", async () => {
        const stored = { ...board, cards: [card("a"), card("gone-elsewhere")] };
        const { pending, answer } = held();
        const { hook } = await mountWithCloud(pending, stored);
        await answer({ kind: "loaded", state: { ...board, cards: [card("a", { notes: "From the server" }), card("b")] } });
        expect(titles(hook)).toEqual(["Card a", "Card b"]);
        expect(hook.result.current.canUndo).toBe(false);
      });

      it("the load is asked for the account the board was mounted for", async () => {
        await mountWithCloud({ ...board, cards: [card("a")] });
        const sync = await import("./sync");
        expect(sync.loadCloudState).toHaveBeenCalledWith("user-z");
      });

      it("a card changed while loading keeps the change on top of the server's copy; where both changed a field, the server's wins", async () => {
        const stored = { ...board, cards: [card("a", { notes: "Old notes" }), card("b")] };
        const { pending, answer } = held();
        const { hook } = await mountWithCloud(pending, stored);

        act(() => hook.result.current.dispatch({ type: "UPDATE_CARD", card: { ...stored.cards[0]!, title: "Renamed here" } }));
        act(() => hook.result.current.dispatch({ type: "UPDATE_CARD", card: { ...stored.cards[1]!, title: "Renamed here too" } }));
        await answer({
          kind: "loaded",
          state: { ...board, cards: [card("a", { notes: "Server notes" }), card("b", { title: "Renamed on the server" })] },
        });

        const [a, b] = hook.result.current.state.cards;
        expect(a).toMatchObject({ title: "Renamed here", notes: "Server notes" });
        expect(b!.title).toBe("Renamed on the server");
      });

      it("a card removed while loading stays removed, unless the server's copy is not the one removed", async () => {
        const stored = { ...board, cards: [card("a"), card("b")] };
        const { pending, answer } = held();
        const { hook } = await mountWithCloud(pending, stored);

        act(() => hook.result.current.dispatch({ type: "DELETE_CARD", id: "a" }));
        act(() => hook.result.current.dispatch({ type: "DELETE_CARD", id: "b" }));
        await answer({ kind: "loaded", state: { ...board, cards: [card("a"), card("b", { notes: "Changed elsewhere" })] } });

        expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["b"]);
        expect(hook.result.current.state.cards[0]!.notes).toBe("Changed elsewhere");
      });

      it("the app's own housekeeping on the stored copy is not carried across, with or without edits around it", async () => {
        const finished = card("old-done", { column: "done", completedAt: "2020-01-15T00:00:00Z" });
        const stored = { ...board, cards: [finished, card("a")] };
        const { pending, answer } = held();
        const { hook } = await mountWithCloud(pending, stored);

        act(() => hook.result.current.dispatch({ type: "UPDATE_CARD", card: { ...finished, title: "Renamed here" } }));
        act(() => hook.result.current.dispatch({ type: "AUTO_ARCHIVE_CARDS" }));
        expect(hook.result.current.state.cards[0]!.archivedAt).toBeTruthy();
        act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Typed while loading" }));
        await answer({ kind: "loaded", state: { ...board, cards: [finished, card("a")] } });

        // The user's rename and new card are there; the archiving, done by
        // the app on a copy that may be out of date, is not.
        const [done] = hook.result.current.state.cards;
        expect(done!.title).toBe("Renamed here");
        expect(done!.archivedAt).toBeUndefined();
        expect(titles(hook)).toContain("Typed while loading");
      });

      it("housekeeping alone leaves the loaded state exactly as the server sent it", async () => {
        const finished = card("old-done", { column: "done", completedAt: "2020-01-15T00:00:00Z" });
        const { pending, answer } = held();
        const { hook } = await mountWithCloud(pending, { ...board, cards: [finished] });

        act(() => hook.result.current.dispatch({ type: "AUTO_ARCHIVE_CARDS" }));
        const fromServer = { ...board, cards: [finished, card("b")] };
        await answer({ kind: "loaded", state: fromServer });
        expect(hook.result.current.state).toBe(fromServer);
      });

      it("a setting changed while loading is kept, next to what the server changed", async () => {
        const stored = { ...board, cards: [card("a")] };
        const { pending, answer } = held();
        const { hook } = await mountWithCloud(pending, stored);

        act(() =>
          hook.result.current.dispatch({ type: "SET_SETTINGS", settings: { ...stored.settings, celebrations: !stored.settings.celebrations } })
        );
        await answer({
          kind: "loaded",
          state: { ...stored, settings: { ...stored.settings, staleCardThreshold: 14 } },
        });

        expect(hook.result.current.state.settings).toMatchObject({
          celebrations: !stored.settings.celebrations,
          staleCardThreshold: 14,
        });
      });

      it("the same holds when the server has cards and no board", async () => {
        const stored = { ...board, cards: [card("a"), card("gone-elsewhere")] };
        const { pending, answer } = held();
        const { hook } = await mountWithCloud(pending, stored);

        act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Typed while loading" }));
        await answer({ kind: "cards-only", cards: [card("a"), card("b")] });
        expect(titles(hook)).toEqual(["Card a", "Card b", "Typed while loading"]);
        // One undo step, back to the server's cards.
        expect(hook.result.current.canUndo).toBe(true);
        pressUndo();
        expect(titles(hook)).toEqual(["Card a", "Card b"]);
        expect(hook.result.current.canUndo).toBe(false);
      });

      it("cards and no board, with nothing to carry, leaves no undo step", async () => {
        const stored = { ...board, cards: [card("a"), card("gone-elsewhere")] };
        const { pending, answer } = held();
        const { hook } = await mountWithCloud(pending, stored);
        await answer({ kind: "cards-only", cards: [card("a"), card("b")] });
        expect(titles(hook)).toEqual(["Card a", "Card b"]);
        expect(hook.result.current.canUndo).toBe(false);
      });

      it("after the load, undoing back to before an edit is a normal undo again", async () => {
        const { hook } = await mountWithCloud({ ...board, cards: [card("a")] }, { ...board, cards: [card("a")] });
        act(() => hook.result.current.dispatch({ type: "AUTO_ARCHIVE_CARDS" }));
        act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Later" }));
        expect(hook.result.current.state.cards).toHaveLength(2);
        pressUndo();
        expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["a"]);
      });
    });

    describe("a load that got no answer is tried again", () => {
      const stored = { ...cloudCardsState, cards: [] };
      const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

      beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it("after two seconds, and its answer is taken together with what the user did meanwhile", async () => {
        const answers: Load[] = [{ kind: "unavailable" }, { kind: "loaded", state: cloudCardsState }];
        const { hook, loads, debouncedSave } = await mountWithCloud(() => answers.shift() ?? { kind: "unavailable" }, stored);
        await tick(10);
        expect(loads()).toBe(1);

        act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Typed while offline" }));
        await tick(1_900);
        expect(loads()).toBe(1);
        await tick(200);
        expect(loads()).toBe(2);

        expect(hook.result.current.state.cards.map((c) => c.title)).toEqual(["Real cloud card", "Typed while offline"]);
        const [saved] = debouncedSave.mock.calls.at(-1) as [AppState, number];
        expect(saved.cards.map((c) => c.title)).toEqual(["Real cloud card", "Typed while offline"]);

        // Once a load has answered, there is nothing more to try.
        await tick(300_000);
        expect(loads()).toBe(2);
      });

      it("keeps trying, more slowly, and then once a minute", async () => {
        const { loads } = await mountWithCloud(() => ({ kind: "unavailable" }), stored);
        await tick(10);
        expect(loads()).toBe(1);
        await tick(2_000 + 5_000 + 15_000 + 30_000 + 100);
        expect(loads()).toBe(5);
        await tick(59_000);
        expect(loads()).toBe(5);
        await tick(1_100);
        expect(loads()).toBe(6);
        await tick(180_000);
        expect(loads()).toBe(9);
      });

      it("an answer of nothing on the server ends the retries and lets the local state be saved", async () => {
        const answers: Load[] = [{ kind: "unavailable" }, { kind: "empty" }];
        const { hook, loads, debouncedSave } = await mountWithCloud(() => answers.shift() ?? { kind: "unavailable" }, stored);
        await tick(10);
        act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Typed while offline" }));
        await tick(2_100);
        expect(loads()).toBe(2);
        const [saved, seq] = debouncedSave.mock.calls.at(-1) as [AppState, number];
        expect(saved.cards.map((c) => c.title)).toEqual(["Typed while offline"]);
        expect(seq).toBe(7);
        await tick(300_000);
        expect(loads()).toBe(2);
      });

      it("stops when the board is closed", async () => {
        const { hook, loads } = await mountWithCloud(() => ({ kind: "unavailable" }), stored);
        await tick(10);
        hook.unmount();
        await tick(300_000);
        expect(loads()).toBe(1);
      });

      it("is not tried again when nobody is signed in", async () => {
        let loads = 0;
        vi.doMock("./supabase", () => ({
          supabase: { auth: { getUser: vi.fn() }, from: vi.fn() },
          isSupabaseConfigured: () => true,
        }));
        vi.doMock("./sync", () => ({
          getSyncSeq: () => 7,
          loadCloudState: vi.fn(async () => {
            loads++;
            return { kind: "unavailable" };
          }),
          saveStateToSupabase: vi.fn(async () => true),
          debouncedSaveToSupabase: vi.fn(),
          flushSaveToSupabase: vi.fn(),
          cancelPendingSaveToSupabase: vi.fn(),
          endCloudSession: vi.fn(),
          subscribeToBoardChanges: vi.fn(() => null),
          debouncedSaveMetricsToSupabase: vi.fn(),
        }));
        const { useAppState } = await import("./state");
        renderHook(() => useAppState(null));
        await tick(300_000);
        expect(loads).toBe(1);
      });
    });

    it("a new account, with nothing to load, still marks its state as up to date with the load", async () => {
      const { hook, debouncedSave } = await mountWithCloud(null);

      await waitFor(() => expect(hook.result.current.canUndo).toBe(false));
      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "First card" }));

      await waitFor(() => expect(debouncedSave.mock.calls.at(-1)?.[1]).toBe(7));
    });

    it("a remote settings change keeps an unsaved local column change, which can still be undone", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const before = hook.result.current.state;
      const { cards: _cards, ...serverBoard } = before;
      void _cards;

      act(() => hook.result.current.dispatch({ type: "REORDER_COLUMNS", columns: [...before.columns].reverse() }));
      const reversedIds = hook.result.current.state.columns.map((c) => c.id);
      act(() =>
        remote().onBoard(
          reordered({ ...serverBoard, settings: { ...serverBoard.settings, celebrations: !serverBoard.settings.celebrations } }),
          serverBoard
        )
      );

      expect(hook.result.current.state.columns.map((c) => c.id)).toEqual(reversedIds);
      expect(hook.result.current.state.settings.celebrations).toBe(!before.settings.celebrations);

      pressUndo();

      const after = hook.result.current.state;
      expect(after.columns.map((c) => c.id)).toEqual(before.columns.map((c) => c.id));
      expect(after.settings.celebrations).toBe(!before.settings.celebrations);
    });

    it("a remote change to one setting keeps an unsaved local change to another setting", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const before = hook.result.current.state;
      const { cards: _cards, ...serverBoard } = before;
      void _cards;

      act(() =>
        hook.result.current.dispatch({
          type: "SET_SETTINGS",
          settings: { ...before.settings, celebrations: !before.settings.celebrations },
        })
      );
      act(() =>
        remote().onBoard(
          { ...serverBoard, settings: { ...serverBoard.settings, reducedMotionOverride: !serverBoard.settings.reducedMotionOverride } },
          serverBoard
        )
      );

      const settings = hook.result.current.state.settings;
      expect(settings.celebrations).toBe(!before.settings.celebrations);
      expect(settings.reducedMotionOverride).toBe(!before.settings.reducedMotionOverride);
    });

    it("a remote board with no base replaces the board and leaves the cards alone", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const { cards: _cards, ...serverBoard } = hook.result.current.state;
      void _cards;

      act(() => remote().onBoard({ ...serverBoard, columns: serverBoard.columns.slice(0, 2) }, null));

      expect(hook.result.current.state.columns).toHaveLength(2);
      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
      expect(hook.result.current.canUndo).toBe(false);
    });

    it("Cmd+Z in a text box is left to the browser", async () => {
      const { hook } = await mountWithCloud(cloudCardsState);
      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));

      const input = document.createElement("input");
      document.body.appendChild(input);
      const event = new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true });
      act(() => {
        input.dispatchEvent(event);
      });
      input.remove();

      expect(event.defaultPrevented).toBe(false);
      expect(hook.result.current.state.cards).toHaveLength(2);
    });

    it("Cmd+Z on a checkbox or a slider still undoes the last board step", async () => {
      const { hook } = await mountWithCloud(cloudCardsState);
      for (const type of ["checkbox", "range"]) {
        act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
        expect(hook.result.current.state.cards).toHaveLength(2);

        const input = document.createElement("input");
        input.type = type;
        document.body.appendChild(input);
        const event = new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true });
        act(() => {
          input.dispatchEvent(event);
        });
        input.remove();

        expect(event.defaultPrevented).toBe(true);
        expect(hook.result.current.state.cards).toHaveLength(1);
      }
    });

    it("a board imported by hand from Settings can still be undone", async () => {
      const { hook } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "IMPORT_STATE", state: { ...cloudCardsState, cards: [] } }));
      expect(hook.result.current.state.cards).toHaveLength(0);

      pressUndo();

      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
    });
  });
});
