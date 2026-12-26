import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { AppState, Card, MetricsState } from "./types";

// What App.tsx itself does for the owner's data, tested on the whole App with
// its edges replaced: the board is mounted once per account (a second account
// never meets the first one's board), the sync status is on the page, and the
// metrics the server holds are read and merged into this device's. The sync
// layer, the sign-in and the board's drawing are stand-ins. Everything else
// is the app's own code. All data is invented.

// ── The signed-in account, changed from the test ──────────────────────────────
let signedIn: { id: string } | null = null;
const accountListeners = new Set<() => void>();
function signInAs(id: string | null): void {
  signedIn = id ? { id } : null;
  for (const listener of [...accountListeners]) listener();
}

const card = (id: string, title: string): Card => ({
  id,
  title,
  column: "backlog",
  order: 0,
  tags: [],
  createdAt: "2026-11-01T09:00:00.000Z",
  updatedAt: "2026-11-01T09:00:00.000Z",
});

const emptyMetrics = (): MetricsState => ({
  completedCards: [],
  dailySnapshots: [],
  wipViolations: 0,
  currentStreak: 0,
  longestStreak: 0,
});

const completed = (cardId: string, completedAt: string): MetricsState["completedCards"][number] =>
  ({ cardId, completedAt, cycleTimeMs: 3_600_000, leadTimeMs: 7_200_000 }) as MetricsState["completedCards"][number];

function mockEdges(status: { state: string; unsaved: boolean } = { state: "off", unsaved: false }) {
  const sync = {
    getSyncSeq: () => 1,
    loadCloudState: vi.fn(async (): Promise<unknown> => ({ kind: "empty" })),
    saveStateToSupabase: vi.fn(async () => true),
    debouncedSaveToSupabase: vi.fn(),
    flushSaveToSupabase: vi.fn(),
    cancelPendingSaveToSupabase: vi.fn(),
    endCloudSession: vi.fn(),
    subscribeToBoardChanges: vi.fn(() => () => {}),
    requestCloudCatchUp: vi.fn(),
    catchUpWithCloud: vi.fn(async () => true),
    retrySaveNow: vi.fn(),
    getSyncStatus: () => status,
    subscribeSyncStatus: () => () => {},
    loadMetricsFromSupabase: vi.fn(async (): Promise<MetricsState | null> => null),
    saveMetricsToSupabase: vi.fn(async () => true),
    debouncedSaveMetricsToSupabase: vi.fn(),
    flushSaveMetricsToSupabase: vi.fn(),
    appendFocusSessionToSupabase: vi.fn(async () => true),
    finishSaving: vi.fn(async () => true),
  };
  const signOut = vi.fn(async () => true);
  vi.doMock("./sync", () => sync);
  vi.doMock("./supabase", () => ({ supabase: { auth: { getUser: vi.fn() }, from: vi.fn() }, isSupabaseConfigured: () => true }));
  vi.doMock("./AuthContext", () => {
    const useAccount = () =>
      React.useSyncExternalStore(
        (listener) => {
          accountListeners.add(listener);
          return () => accountListeners.delete(listener);
        },
        () => signedIn
      );
    return {
      AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
      useAuth: () => ({ user: useAccount(), signOut }),
      useRequireAuth: () => {
        const user = useAccount();
        return { user, isAuthenticated: user !== null, loading: false };
      },
    };
  });
  // The board's drawing: the cards it was given and how many completions the
  // metrics it was given hold.
  vi.doMock("../components/Board", () => ({
    Board: ({ cards, metrics, onSettings }: { cards: Card[]; metrics: MetricsState; onSettings: () => void }) => (
      <ul data-testid="board" data-completed={metrics.completedCards.length}>
        {cards.map((c) => (
          <li key={c.id}>{c.title}</li>
        ))}
        <li>
          <button onClick={onSettings}>Settings</button>
        </li>
      </ul>
    ),
  }));
  vi.doMock("../components/SettingsPanel", () => ({
    SettingsPanel: ({ onSignOut }: { onSignOut?: () => void }) => <button onClick={onSignOut}>Sign out</button>,
  }));
  vi.doMock("../components/LoginPage", () => ({ LoginPage: () => <p>Sign in</p> }));
  vi.doMock("./useCaptureQueue", () => ({
    useCaptureQueue: () => ({
      reviewItems: [],
      processingItems: [],
      autoAddedItems: [],
      pendingCount: 0,
      dismissItem: vi.fn(),
      snoozeItem: vi.fn(),
      deleteItem: vi.fn(),
    }),
  }));
  vi.doMock("@vercel/analytics/react", () => ({ Analytics: () => null }));
  vi.doMock("@vercel/speed-insights/react", () => ({ SpeedInsights: () => null }));
  return Object.assign(sync, { signOut });
}

const boardWith = (cards: Card[], from: AppState): AppState => ({ ...from, cards });

describe("App", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    localStorage.clear();
    accountListeners.clear();
    signedIn = null;
  });

  describe("one board per account", () => {
    it("another account signing in gets a board of its own: the first one's is taken down, not handed on", async () => {
      const sync = mockEdges();
      const { loadState } = await import("./storage");
      const defaults = loadState();
      // The first account's board loads. The second account's load has not
      // answered yet: whatever is on screen then is what the tab kept.
      sync.loadCloudState.mockImplementation((...args: unknown[]) =>
        args[0] === "user-a"
          ? Promise.resolve({ kind: "loaded", state: boardWith([card("a-1", "A card of the first account")], defaults) })
          : new Promise(() => {})
      );
      signedIn = { id: "user-a" };
      const { default: App } = await import("./App");
      render(<App />);

      expect(await screen.findByText("A card of the first account")).toBeInTheDocument();
      expect(sync.loadCloudState).toHaveBeenCalledWith("user-a");
      expect(sync.endCloudSession).not.toHaveBeenCalled();

      // The account changes under the open tab, with no sign-in page between.
      act(() => signInAs("user-b"));

      // The first account's board was unmounted (its cloud session ended)...
      expect(sync.endCloudSession).toHaveBeenCalledTimes(1);
      // ...and a new one mounted for the second account, which loads its own.
      await waitFor(() => expect(sync.loadCloudState).toHaveBeenCalledWith("user-b"));
      expect(sync.subscribeToBoardChanges).toHaveBeenLastCalledWith("user-b", expect.anything());
      // Nothing of the first account is on the second one's screen...
      expect(screen.getByTestId("board")).toBeInTheDocument();
      expect(screen.queryByText("A card of the first account")).not.toBeInTheDocument();
      // ...or in anything queued to be saved under the second account.
      for (const [state, , owner] of sync.debouncedSaveToSupabase.mock.calls as unknown as [AppState, number, string][]) {
        if (owner === "user-b") expect(state.cards.map((c) => c.id)).not.toContain("a-1");
      }
    });

    it("the same account stays on the board it has: nothing is taken down on a re-render", async () => {
      const sync = mockEdges();
      signedIn = { id: "user-a" };
      const { default: App } = await import("./App");
      render(<App />);
      await waitFor(() => expect(sync.loadCloudState).toHaveBeenCalledTimes(1));

      // The session is refreshed: a new user object for the same account.
      act(() => signInAs("user-a"));
      await act(async () => {});

      expect(sync.endCloudSession).not.toHaveBeenCalled();
      expect(sync.loadCloudState).toHaveBeenCalledTimes(1);
    });
  });

  describe("the sync status", () => {
    it("is on the page with the board, so a save that keeps failing is said in words with a way to retry", async () => {
      const sync = mockEdges({ state: "failed", unsaved: true });
      signedIn = { id: "user-a" };
      const { default: App } = await import("./App");
      render(<App />);

      const status = await screen.findByTestId("sync-status");
      expect(status).toHaveTextContent("Could not save");
      screen.getByRole("button", { name: "Retry now" }).click();
      expect(sync.retrySaveNow).toHaveBeenCalledTimes(1);
    });
  });

  describe("signing out", () => {
    async function openAndSignOut(saved: boolean, answer: boolean) {
      const sync = mockEdges();
      sync.finishSaving.mockResolvedValue(saved);
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(answer);
      signedIn = { id: "user-a" };
      const { default: App } = await import("./App");
      render(<App />);
      (await screen.findByRole("button", { name: "Settings" })).click();
      (await screen.findByRole("button", { name: "Sign out" })).click();
      await waitFor(() => expect(sync.finishSaving).toHaveBeenCalledTimes(1));
      await act(async () => {});
      return { sync, confirm };
    }

    it("sends what is waiting first, and signs out without a question when it was saved", async () => {
      const { sync, confirm } = await openAndSignOut(true, false);
      expect(confirm).not.toHaveBeenCalled();
      expect(sync.signOut).toHaveBeenCalledTimes(1);
    });

    it("asks when a change could not be saved, and stays signed in on No", async () => {
      const { sync, confirm } = await openAndSignOut(false, false);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(sync.signOut).not.toHaveBeenCalled();
    });

    it("signs out on Yes", async () => {
      const { sync, confirm } = await openAndSignOut(false, true);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(sync.signOut).toHaveBeenCalledTimes(1);
    });
  });

  it("says so when signing out does not go through, which leaves the owner signed in", async () => {
    const sync = mockEdges();
    sync.signOut.mockResolvedValue(false);
    signedIn = { id: "user-a" };
    const { default: App } = await import("./App");
    render(<App />);
    (await screen.findByRole("button", { name: "Settings" })).click();
    (await screen.findByRole("button", { name: "Sign out" })).click();
    expect(await screen.findByText(/you are still signed in/i)).toBeInTheDocument();
  });

  describe("the demo flag", () => {
    async function openWithDemoFlag(account: string | null) {
      mockEdges();
      const { useCaptureQueue } = await import("./useCaptureQueue");
      const queue = vi.fn(useCaptureQueue);
      vi.doMock("./useCaptureQueue", () => ({ useCaptureQueue: queue }));
      localStorage.setItem("focusboard:demo_mode", "true");
      signedIn = account ? { id: account } : null;
      const { default: App } = await import("./App");
      render(<App />);
      await act(async () => {});
      return queue.mock.calls;
    }

    it("does not give a signed-in owner the sample inbox, or the banner that says nothing leaves the browser", async () => {
      const calls = await openWithDemoFlag("user-a");
      expect(calls.length).toBeGreaterThan(0);
      for (const [userId, options] of calls) {
        expect(userId).toBe("user-a");
        expect(options?.client).toBeUndefined();
      }
      expect(screen.queryByText("Demo mode.")).not.toBeInTheDocument();
    });

    it("still gives a visitor the sample inbox and the banner", async () => {
      // The sign-in stand-in has no demo route, so the board is let in here.
      mockEdges();
      const auth = await import("./AuthContext");
      vi.doMock("./AuthContext", () => ({ ...auth, useRequireAuth: () => ({ user: null, isAuthenticated: true, loading: false }) }));
      const queue = vi.fn((await import("./useCaptureQueue")).useCaptureQueue);
      vi.doMock("./useCaptureQueue", () => ({ useCaptureQueue: queue }));
      localStorage.setItem("focusboard:demo_mode", "true");
      const { default: App } = await import("./App");
      render(<App />);
      expect(await screen.findByText("Demo mode.")).toBeInTheDocument();
      await waitFor(() => expect(queue.mock.calls.at(-1)?.[1]?.client).toBeTruthy());
      expect(queue.mock.calls.at(-1)?.[0]).toBe("demo-user");
    });
  });

  describe("opening another card over the editor", () => {
    async function openTwoCards() {
      Element.prototype.scrollIntoView = vi.fn();
      const sync = mockEdges();
      const { loadState } = await import("./storage");
      const defaults = loadState();
      sync.loadCloudState.mockResolvedValue({ kind: "loaded", state: boardWith([card("a-1", "Card A"), card("b-1", "Card B")], defaults) });
      signedIn = { id: "user-a" };
      const { markOnboardingSeen } = await import("./storage");
      markOnboardingSeen();
      const { default: App } = await import("./App");
      render(<App />);
      await screen.findByText("Card A");
      await pick("Card A");
      expect(await screen.findByDisplayValue("Card A", {}, { timeout: 5000 })).toBeInTheDocument();
    }
    async function pick(title: string) {
      fireEvent.keyDown(window, { key: "k", metaKey: true });
      const search = await screen.findByPlaceholderText(/search cards/i, {}, { timeout: 5000 });
      fireEvent.change(search, { target: { value: title } });
      fireEvent.keyDown(search, { key: "Enter" });
      await waitFor(() => expect(screen.queryByPlaceholderText(/search cards/i)).not.toBeInTheDocument());
    }

    it("is refused while there are unsaved changes: they stay, and the editor says so", async () => {
      await openTwoCards();
      fireEvent.change(screen.getByDisplayValue("Card A"), { target: { value: "Card A, typed and not saved" } });
      await pick("Card B");
      expect(screen.getByDisplayValue("Card A, typed and not saved")).toBeInTheDocument();
      expect(screen.getByTestId("card-modal-notice")).toHaveTextContent(/unsaved changes/i);

      // Discarding them is still one press away, and then the other card opens.
      fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
      await pick("Card B");
      expect(await screen.findByDisplayValue("Card B")).toBeInTheDocument();
    });

    it("goes ahead when there is nothing to lose", async () => {
      await openTwoCards();
      await pick("Card B");
      expect(await screen.findByDisplayValue("Card B")).toBeInTheDocument();
      expect(screen.queryByDisplayValue("Card A")).not.toBeInTheDocument();
    });
  });

  describe("metrics held on the server", () => {
    async function openWithMetrics(local: MetricsState, cloud: () => Promise<MetricsState | null>) {
      const sync = mockEdges();
      sync.loadMetricsFromSupabase.mockImplementation(cloud);
      // What this device already holds for the account.
      const { setStorageUserId } = await import("./storage");
      const metricsStore = await import("./metrics");
      setStorageUserId("user-a");
      metricsStore.saveMetrics(local);
      signedIn = { id: "user-a" };
      const { default: App } = await import("./App");
      render(<App />);
      return { sync, metricsStore };
    }
    const completedIds = (metrics: MetricsState) => metrics.completedCards.map((c) => c.cardId).sort();

    it("are read when the board opens and merged into this device's: shown, kept here, and sent back whole", async () => {
      const local = { ...emptyMetrics(), completedCards: [completed("done-here", "2026-11-03T10:00:00.000Z")] };
      const cloud = {
        ...emptyMetrics(),
        completedCards: [completed("done-elsewhere", "2026-11-02T10:00:00.000Z")],
        longestStreak: 6,
      };
      const { sync, metricsStore } = await openWithMetrics(local, () => Promise.resolve(cloud));

      // The board is given both devices' completions.
      await waitFor(() => expect(screen.getByTestId("board").getAttribute("data-completed")).toBe("2"));
      expect(sync.loadMetricsFromSupabase).toHaveBeenCalledTimes(1);
      // The copy on this device holds both.
      expect(completedIds(metricsStore.loadMetrics())).toEqual(["done-elsewhere", "done-here"]);
      expect(metricsStore.loadMetrics().longestStreak).toBe(6);
      // And what is queued for the server is the merged record, never this
      // device's alone.
      await waitFor(() =>
        expect(completedIds(sync.debouncedSaveMetricsToSupabase.mock.calls.at(-1)![0] as MetricsState)).toEqual([
          "done-elsewhere",
          "done-here",
        ])
      );
    });

    it("that arrive after another account has signed in are not added to that account's", async () => {
      const local = { ...emptyMetrics(), completedCards: [completed("done-here", "2026-11-03T10:00:00.000Z")] };
      let answer: (cloud: MetricsState) => void = () => {};
      const { sync, metricsStore } = await openWithMetrics(local, () => new Promise((resolve) => (answer = resolve)));
      await waitFor(() => expect(sync.loadMetricsFromSupabase).toHaveBeenCalledTimes(1));

      sync.loadMetricsFromSupabase.mockResolvedValue(null);
      act(() => signInAs("user-b"));
      await waitFor(() => expect(sync.loadMetricsFromSupabase).toHaveBeenCalledTimes(2));
      const before = metricsStore.loadMetrics();
      await act(async () => answer({ ...emptyMetrics(), completedCards: [completed("user-a-card", "2026-11-02T10:00:00.000Z")] }));
      expect(metricsStore.loadMetrics()).toEqual(before);
      expect(completedIds(metricsStore.loadMetrics())).not.toContain("user-a-card");
    });

    it("that cannot be read leave this device's metrics as they are", async () => {
      const local = { ...emptyMetrics(), completedCards: [completed("done-here", "2026-11-03T10:00:00.000Z")] };
      const { sync, metricsStore } = await openWithMetrics(local, () => Promise.reject(new Error("offline")));

      await waitFor(() => expect(sync.loadMetricsFromSupabase).toHaveBeenCalledTimes(1));
      await act(async () => {});
      expect(screen.getByTestId("board").getAttribute("data-completed")).toBe("1");
      expect(completedIds(metricsStore.loadMetrics())).toEqual(["done-here"]);
    });
  });
});
