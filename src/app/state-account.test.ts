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
