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
      loadStateFromSupabase: vi.fn(() => cloudLoadPromise),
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
      loadStateFromSupabase: vi.fn(async () => null),
      saveStateToSupabase: vi.fn(async () => true),
      debouncedSaveToSupabase: vi.fn(),
      flushSaveToSupabase: vi.fn(),
      cancelPendingSaveToSupabase: cancelMock,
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
    function mockCloud(load: () => Promise<AppState | null>, hasCloud = true) {
      vi.doMock("./supabase", () => ({
        supabase: hasCloud ? { auth: { getUser: vi.fn() }, from: vi.fn() } : null,
        isSupabaseConfigured: () => hasCloud,
      }));
      vi.doMock("./sync", () => ({
        loadStateFromSupabase: vi.fn(load),
        saveStateToSupabase: vi.fn(async () => true),
        debouncedSaveToSupabase: vi.fn(),
        flushSaveToSupabase: vi.fn(),
        cancelPendingSaveToSupabase: vi.fn(),
        subscribeToBoardChanges: vi.fn(() => null),
        debouncedSaveMetricsToSupabase: vi.fn(),
      }));
    }

    it("is false until the board has loaded, and turns true together with her settings", async () => {
      let resolveLoad: (state: AppState | null) => void = () => {};
      mockCloud(() => new Promise<AppState | null>((res) => (resolveLoad = res)));
      const { useAppState } = await import("./state");
      const seen: { loaded: boolean; retention: number | undefined }[] = [];
      const hook = renderHook(() => {
        const app = useAppState("user-s");
        seen.push({ loaded: app.cloudLoaded, retention: app.state.settings.capture?.retentionDays });
        return app;
      });
      expect(hook.result.current.cloudLoaded).toBe(false);
      expect(hook.result.current.state.settings.capture).toBeUndefined();

      const stored = { ...DEFAULT_SETTINGS, capture: { modes: {}, ignore: [], retentionDays: 0 } };
      await act(async () => {
        resolveLoad({ ...cloudCardsState, settings: stored });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(hook.result.current.cloudLoaded).toBe(true);
      expect(hook.result.current.state.settings.capture?.retentionDays).toBe(0);
      // No render may say "loaded" while still holding the settings from before the load.
      expect(seen.filter((s) => s.loaded && s.retention !== 0)).toEqual([]);
    });

    it("stays false when the load fails or finds no board", async () => {
      const cancel = vi.fn();
      mockCloud(async () => null);
      vi.doMock("./sync", () => ({
        loadStateFromSupabase: vi.fn(async () => null),
        saveStateToSupabase: vi.fn(async () => true),
        debouncedSaveToSupabase: vi.fn(),
        flushSaveToSupabase: vi.fn(),
        cancelPendingSaveToSupabase: cancel,
        subscribeToBoardChanges: vi.fn(() => null),
        debouncedSaveMetricsToSupabase: vi.fn(),
      }));
      const { useAppState } = await import("./state");
      const hook = renderHook(() => useAppState("user-s"));
      await waitFor(() => expect(cancel).toHaveBeenCalled());
      expect(hook.result.current.cloudLoaded).toBe(false);
    });

    it("is true from the start when there is no cloud, because this device's copy is the only one", async () => {
      mockCloud(async () => null, false);
      const { useAppState } = await import("./state");
      const hook = renderHook(() => useAppState());
      expect(hook.result.current.cloudLoaded).toBe(true);
    });
  });

  // Saving is a diff against the server, so any undo that restores a state
  // from before a cloud load or a remote change deletes or reverts server data.
  describe("undo never reaches behind what the server sent", () => {
    type Handlers = {
      onCards: (change: { upserts: AppState["cards"]; removes: string[] }) => void;
      onBoard: (board: Omit<AppState, "cards">) => void;
    };

    async function mountWithCloud(cloud: AppState | null) {
      let handlers: Handlers | null = null;
      vi.doMock("./supabase", () => ({
        supabase: { auth: { getUser: vi.fn() }, from: vi.fn() },
        isSupabaseConfigured: () => true,
      }));
      vi.doMock("./sync", () => ({
        loadStateFromSupabase: vi.fn(async () => cloud),
        saveStateToSupabase: vi.fn(async () => true),
        debouncedSaveToSupabase: vi.fn(),
        flushSaveToSupabase: vi.fn(),
        cancelPendingSaveToSupabase: vi.fn(),
        subscribeToBoardChanges: vi.fn((_userId: string, h: Handlers) => {
          handlers = h;
          return () => {};
        }),
        debouncedSaveMetricsToSupabase: vi.fn(),
      }));
      const { useAppState } = await import("./state");
      const hook = renderHook(() => useAppState("user-z"));
      if (cloud) {
        await waitFor(() => expect(hook.result.current.state.cards).toHaveLength(cloud.cards.length));
      }
      await waitFor(() => expect(handlers).not.toBeNull());
      return { hook, remote: () => handlers! };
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
        remote().onBoard({
          ...board,
          columns: board.columns.slice(0, 3),
          settings: { ...board.settings, celebrations: !board.settings.celebrations },
        })
      );

      pressUndo();

      expect(hook.result.current.state.columns).toHaveLength(3);
      expect(hook.result.current.state.settings.celebrations).toBe(!board.settings.celebrations);
      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
    });

    it("an echo of our own save leaves the undo step in place", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      const mine = hook.result.current.state.cards.find((c) => c.title === "Mine")!;
      act(() => remote().onCards({ upserts: [structuredClone(mine)], removes: [] }));

      pressUndo();

      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
    });

    // The server stores cards as jsonb, which returns keys in its own order.
    const reordered = <T extends object>(value: T): T =>
      Object.fromEntries(Object.entries(value).reverse()) as T;

    it("an echo with its keys in a different order still leaves the undo step in place", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      const mine = hook.result.current.state.cards.find((c) => c.title === "Mine")!;
      act(() => remote().onCards({ upserts: [reordered(mine)], removes: [] }));

      pressUndo();

      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
    });

    it("an echo of a local edit in the same batch as a remote card does not block undoing the edit", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);

      const original = hook.result.current.state.cards[0]!;
      act(() => hook.result.current.dispatch({ type: "UPDATE_CARD", card: { ...original, title: "Edited here" } }));
      const edited = hook.result.current.state.cards.find((c) => c.id === "cloud-card-1")!;
      expect(edited.title).toBe("Edited here");

      act(() => remote().onCards({ upserts: [reordered(edited), remoteCard], removes: [] }));

      pressUndo();

      const cards = hook.result.current.state.cards;
      expect(cards.find((c) => c.id === "cloud-card-1")!.title).toBe("Real cloud card");
      expect(cards.some((c) => c.id === "remote-card")).toBe(true);
    });

    it("undoing a local step keeps a remote edit to another card", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const original = hook.result.current.state.cards[0]!;

      act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Mine" }));
      act(() =>
        remote().onCards({
          upserts: [{ ...original, title: "Renamed elsewhere", updatedAt: "2026-12-25T10:00:00Z" }],
          removes: [],
        })
      );

      pressUndo();

      const cards = hook.result.current.state.cards;
      expect(cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
      expect(cards[0]!.title).toBe("Renamed elsewhere");
    });

    it("a remote edit to one field leaves a local edit to another field undoable", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const original = hook.result.current.state.cards[0]!;

      act(() => hook.result.current.dispatch({ type: "UPDATE_CARD", card: { ...original, title: "Title edited here" } }));
      const edited = hook.result.current.state.cards[0]!;
      // Elsewhere, someone adds notes to the card as it now stands.
      act(() =>
        remote().onCards({
          upserts: [reordered({ ...edited, notes: "Notes added elsewhere", updatedAt: "2026-12-25T10:00:00Z" })],
          removes: [],
        })
      );

      pressUndo();

      const card = hook.result.current.state.cards[0]!;
      expect(card.title).toBe("Real cloud card");
      expect(card.notes).toBe("Notes added elsewhere");
    });

    it("a late echo of an earlier save is dropped, and every local step can still be undone", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const original = hook.result.current.state.cards[0]!;

      act(() => hook.result.current.dispatch({ type: "UPDATE_CARD", card: { ...original, title: "Second" } }));
      const second = hook.result.current.state.cards[0]!;
      act(() => hook.result.current.dispatch({ type: "UPDATE_CARD", card: { ...second, title: "Third" } }));

      // The echo of the save of "Second" arrives after the edit to "Third".
      act(() => remote().onCards({ upserts: [reordered(second)], removes: [] }));
      expect(hook.result.current.state.cards[0]!.title).toBe("Third");

      pressUndo();
      expect(hook.result.current.state.cards[0]!.title).toBe("Second");
      pressUndo();
      expect(hook.result.current.state.cards[0]!.title).toBe("Real cloud card");
    });

    it("a card deleted here and elsewhere does not come back on undo", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "DELETE_CARD", id: "cloud-card-1" }));
      expect(hook.result.current.state.cards).toHaveLength(0);
      act(() => remote().onCards({ upserts: [], removes: ["cloud-card-1"] }));

      pressUndo();

      expect(hook.result.current.state.cards).toHaveLength(0);
    });

    it("a remote settings change leaves a local column change undoable", async () => {
      const { hook, remote } = await mountWithCloud(cloudCardsState);
      const before = hook.result.current.state;

      act(() => hook.result.current.dispatch({ type: "REORDER_COLUMNS", columns: [...before.columns].reverse() }));
      const { cards: _cards, ...boardNow } = hook.result.current.state;
      void _cards;
      act(() =>
        remote().onBoard({ ...boardNow, settings: { ...boardNow.settings, celebrations: !boardNow.settings.celebrations } })
      );

      pressUndo();

      const after = hook.result.current.state;
      expect(after.columns.map((c) => c.id)).toEqual(before.columns.map((c) => c.id));
      expect(after.settings.celebrations).toBe(!before.settings.celebrations);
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

    it("a board imported by hand from Settings can still be undone", async () => {
      const { hook } = await mountWithCloud(cloudCardsState);

      act(() => hook.result.current.dispatch({ type: "IMPORT_STATE", state: { ...cloudCardsState, cards: [] } }));
      expect(hook.result.current.state.cards).toHaveLength(0);

      pressUndo();

      expect(hook.result.current.state.cards.map((c) => c.id)).toEqual(["cloud-card-1"]);
    });
  });
});
