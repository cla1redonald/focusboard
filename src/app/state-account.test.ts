import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

// The board hook and the account it is mounted for: what it hands to the sync
// layer, and what it does when it goes away.

function mockSync(configured = true) {
  const sync = {
    getSyncSeq: () => 3,
    loadCloudState: vi.fn(async () => ({ kind: "empty" as const })),
    saveStateToSupabase: vi.fn(async () => true),
    debouncedSaveToSupabase: vi.fn(),
    flushSaveToSupabase: vi.fn(),
    cancelPendingSaveToSupabase: vi.fn(),
    endCloudSession: vi.fn(),
    subscribeToBoardChanges: vi.fn(() => () => {}),
  };
  vi.doMock("./supabase", () => ({
    supabase: configured ? { auth: { getUser: vi.fn() }, from: vi.fn() } : null,
    isSupabaseConfigured: () => configured,
  }));
  vi.doMock("./sync", () => sync);
  return sync;
}

describe("the board and its account", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
  });

  it("every cloud save names the account the board was mounted for", async () => {
    const sync = mockSync();
    const { useAppState } = await import("./state");
    const hook = renderHook(() => useAppState("user-a"));
    await waitFor(() => expect(sync.debouncedSaveToSupabase).toHaveBeenCalled());

    act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "backlog", title: "An invented card" }));
    await waitFor(() =>
      expect(sync.debouncedSaveToSupabase.mock.calls.at(-1)![0].cards).toHaveLength(1)
    );
    for (const call of sync.debouncedSaveToSupabase.mock.calls) expect(call[2]).toBe("user-a");
  });

  it("says of each save whether it holds a change made here or only what the server sent", async () => {
    const sync = mockSync();
    const { useAppState } = await import("./state");
    const hook = renderHook(() => useAppState("user-a"));
    const lastSaidChanged = () => (sync.debouncedSaveToSupabase.mock.calls.at(-1) as unknown[])[3];
    await waitFor(() => expect(sync.debouncedSaveToSupabase).toHaveBeenCalled());
    // Opening a board changes nothing.
    expect(lastSaidChanged()).toBe(false);

    act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "backlog", title: "Mine" }));
    expect(lastSaidChanged()).toBe(true);

    const remote = { ...hook.result.current.state.cards[0], id: "remote-1", title: "Theirs" };
    act(() => hook.result.current.dispatch({ type: "APPLY_REMOTE_CARDS", upserts: [remote], removes: [], seq: 4 }));
    expect(hook.result.current.state.cards).toHaveLength(2);
    expect(lastSaidChanged()).toBe(false);

    act(() => hook.result.current.dispatch({ type: "UNDO" }));
    expect(lastSaidChanged()).toBe(true);
    act(() => hook.result.current.dispatch({ type: "REDO" }));
    expect(lastSaidChanged()).toBe(true);
  });

  it("a card added while the board was loading is a change made here", async () => {
    const sync = mockSync();
    let finish: (value: { kind: "empty" }) => void = () => {};
    sync.loadCloudState.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const { useAppState } = await import("./state");
    const hook = renderHook(() => useAppState("user-a"));
    act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "backlog", title: "Typed early" }));
    expect(sync.debouncedSaveToSupabase).not.toHaveBeenCalled();
    await act(async () => finish({ kind: "empty" }));
    expect((sync.debouncedSaveToSupabase.mock.calls.at(-1) as unknown[])[3]).toBe(true);
  });

  it.each(["loaded", "cards-only", "empty"] as const)(
    "a card added after a failed load is still a change made here when the next load answers: %s",
    async (kind) => {
      vi.useFakeTimers();
      try {
        const sync = mockSync();
        let seq = 3;
        sync.getSyncSeq = () => seq;
        const { useAppState } = await import("./state");
        const { getDefaultState } = await import("./storage");
        const answer =
          kind === "loaded" ? { kind, state: getDefaultState() } : kind === "cards-only" ? { kind, cards: [] } : { kind };
        sync.loadCloudState
          .mockResolvedValueOnce({ kind: "unavailable" } as never)
          .mockImplementation(async () => {
            seq += 1;
            return answer as never;
          });
        const hook = renderHook(() => useAppState("user-a"));
        await act(async () => {});
        act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "backlog", title: "Typed meanwhile" }));
        const queuedBefore = sync.debouncedSaveToSupabase.mock.calls.length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(2100);
        });
        expect(hook.result.current.state.cards).toHaveLength(1);
        const calls = sync.debouncedSaveToSupabase.mock.calls as unknown[][];
        expect(calls.length).toBeGreaterThan(queuedBefore);
        expect(calls.at(-1)![1]).toBe(4);
        expect(calls.at(-1)![3]).toBe(true);
        hook.unmount();
      } finally {
        vi.useRealTimers();
      }
    }
  );

  it("with nobody signed in, nothing is queued for the cloud", async () => {
    const sync = mockSync();
    const { useAppState } = await import("./state");
    const hook = renderHook(() => useAppState(undefined));
    await waitFor(() => expect(sync.loadCloudState).toHaveBeenCalled());
    act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "backlog", title: "An invented card" }));
    await act(async () => {});
    expect(sync.debouncedSaveToSupabase).not.toHaveBeenCalled();
  });

  it("going away (sign-out, or another account taking the tab) ends the cloud session", async () => {
    const sync = mockSync();
    const { useAppState } = await import("./state");
    const hook = renderHook(() => useAppState("user-a"));
    await waitFor(() => expect(sync.loadCloudState).toHaveBeenCalled());
    expect(sync.endCloudSession).not.toHaveBeenCalled();

    hook.unmount();
    expect(sync.endCloudSession).toHaveBeenCalledTimes(1);
  });
});
