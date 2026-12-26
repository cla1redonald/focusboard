import React, { Suspense } from "react";
import { Analytics } from "@vercel/analytics/react";
import { SpeedInsights } from "@vercel/speed-insights/react";
import { useAppState } from "./state";
import type { AppState, Card, Column, ColumnId, FocusSessionLength, FocusSessionOutcome, MetricsState, RelationType, SwimlaneId } from "./types";
import { loadMetrics, saveMetrics, recordCompletedCard, recordFocusSession, recordWipOverride, markDailyShutdownComplete, markWeeklyReviewComplete, takeDailySnapshot } from "./metrics";
import { hasSeenOnboarding, markOnboardingSeen } from "./storage";
import { AuthProvider, useRequireAuth, useAuth } from "./AuthContext";
import { ToastProvider, useToast } from "./ToastContext";
import { isSupabaseConfigured } from "./supabase";
import { isDemoMode } from "./demoMode";
import { DemoBanner } from "../components/DemoBanner";
import { cleanupCardAttachments } from "./attachmentCleanup";
import { debouncedSaveMetricsToSupabase, appendFocusSessionToSupabase, loadMetricsFromSupabase, finishSaving } from "./sync";
import { mergeMetrics } from "./metricsMerge";
import { SyncStatus } from "../components/SyncStatus";
import { useCaptureQueue, type CaptureClient, type DecideExtra } from "./useCaptureQueue";
import type { CaptureQueueItem, ParsedCaptureCard, PossibleRepeat } from "./captureTypes";
import { cardFromSuggestion, suggestionsOf } from "./captureRules";
import { ignoreThingsLikeThis } from "./captureIgnore";
import { dateKey } from "./today";
import { Board } from "../components/Board";
import { KeyboardShortcutsModal } from "../components/KeyboardShortcutsModal";
import { ToastContainer } from "../components/ToastContainer";
import type { CardModalHandle } from "../components/CardModal";
import { LoginPage } from "../components/LoginPage";
import { SetPasswordPage } from "../components/SetPasswordPage";
import { ErrorBoundary } from "../components/ErrorBoundary";

// Lazy load heavy panel components to reduce initial bundle size
const CardModal = React.lazy(() => import("../components/CardModal").then(m => ({ default: m.CardModal })));
const SettingsPanel = React.lazy(() => import("../components/SettingsPanel").then(m => ({ default: m.SettingsPanel })));
const CommandPalette = React.lazy(() => import("../components/CommandPalette").then(m => ({ default: m.CommandPalette })));
const OnboardingModal = React.lazy(() => import("../components/OnboardingModal").then(m => ({ default: m.OnboardingModal })));
const FeedbackModal = React.lazy(() => import("../components/FeedbackModal").then(m => ({ default: m.FeedbackModal })));
const MetricsDashboard = React.lazy(() => import("../components/MetricsDashboard").then(m => ({ default: m.MetricsDashboard })));
const TimelinePanel = React.lazy(() => import("../components/TimelinePanel").then(m => ({ default: m.TimelinePanel })));
const FocusSuggestionPanel = React.lazy(() => import("../components/FocusSuggestionPanel").then(m => ({ default: m.FocusSuggestionPanel })));
const WeeklyPlanPanel = React.lazy(() => import("../components/WeeklyPlanPanel").then(m => ({ default: m.WeeklyPlanPanel })));
const ArchivePanel = React.lazy(() => import("../components/ArchivePanel").then(m => ({ default: m.ArchivePanel })));
const CaptureInbox = React.lazy(() => import("../components/CaptureInbox").then(m => ({ default: m.CaptureInbox })));
const TodayView = React.lazy(() => import("../components/TodayView").then(m => ({ default: m.TodayView })));
const FocusMode = React.lazy(() => import("../components/FocusMode").then(m => ({ default: m.FocusMode })));
const DailyShutdownPanel = React.lazy(() => import("../components/DailyShutdownPanel").then(m => ({ default: m.DailyShutdownPanel })));
const WeeklyReviewPanel = React.lazy(() => import("../components/WeeklyReviewPanel").then(m => ({ default: m.WeeklyReviewPanel })));

// Loading fallback for lazy-loaded panels
function PanelLoadingFallback() {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div className="rounded-xl bg-white p-6 shadow-xl dark:bg-gray-800">
        <div className="flex items-center gap-3">
          <div className="h-5 w-5 animate-spin rounded-full border-2 border-emerald-500 border-t-transparent" />
          <span className="text-gray-600 dark:text-gray-300">Loading...</span>
        </div>
      </div>
    </div>
  );
}

function AppContent() {
  const { user, signOut } = useAuth();
  // Pass userId to useAppState to fix race condition - ensures storage is user-scoped
  const { state, dispatch, canUndo, canRedo, cloudLoaded } = useAppState(user?.id);
  const { showToast } = useToast();
  const [openCard, setOpenCard] = React.useState<Card | null>(null);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [metricsDashboardOpen, setMetricsDashboardOpen] = React.useState(false);
  const [timelinePanelOpen, setTimelinePanelOpen] = React.useState(false);
  const [todayOpen, setTodayOpen] = React.useState(false);
  const [focusPanelOpen, setFocusPanelOpen] = React.useState(false);
  const [weeklyPlanOpen, setWeeklyPlanOpen] = React.useState(false);
  const [dailyShutdownOpen, setDailyShutdownOpen] = React.useState(false);
  const [weeklyReviewOpen, setWeeklyReviewOpen] = React.useState(false);
  const [shortcutsOpen, setShortcutsOpen] = React.useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = React.useState(false);
  const [feedbackOpen, setFeedbackOpen] = React.useState(false);
  const [archivePanelOpen, setArchivePanelOpen] = React.useState(false);
  const [captureInboxOpen, setCaptureInboxOpen] = React.useState(false);
  const [focusSessionCard, setFocusSessionCard] = React.useState<Card | null>(null);
  const [onboardingOpen, setOnboardingOpen] = React.useState(() => !hasSeenOnboarding());
  const [metrics, setMetrics] = React.useState<MetricsState>(() => loadMetrics());
  // Demo mode never touches the cloud, so its inbox runs on sample captures held
  // in memory. They are loaded on demand to keep them out of the main bundle.
  // Someone signed in has their own board and inbox, even with the demo flag set.
  const demoMode = isDemoMode() && !user;
  const [demoCaptureClient, setDemoCaptureClient] = React.useState<CaptureClient | null>(null);
  React.useEffect(() => {
    if (!demoMode) return;
    let cancelled = false;
    void import("./demoCaptures").then((m) => {
      if (!cancelled) setDemoCaptureClient(m.getDemoCaptureClient());
    });
    return () => {
      cancelled = true;
    };
  }, [demoMode]);
  const capture = useCaptureQueue(demoMode ? "demo-user" : user?.id ?? null, {
    client: demoMode ? demoCaptureClient : undefined,
    settings: state.settings.capture,
    // Demo mode keeps its settings on this device only, so they are final at once.
    settingsReady: demoMode || cloudLoaded,
  });
  const {
    decide: decideCapture,
    dismissCapture,
    dismissMatching,
    undoDismiss,
    snoozeItem,
    restoreItem,
    markShown: markCapturesShown,
    loadMore: loadMoreCaptures,
  } = capture;
  const captureItemsRef = React.useRef(capture.items);
  React.useEffect(() => {
    captureItemsRef.current = capture.items;
  }, [capture.items]);
  const hasBgImage = !!state.settings.backgroundImage;

  // Ref for accessing current state in stable callbacks without creating deps
  const stateRef = React.useRef(state);
  React.useEffect(() => {
    stateRef.current = state;
  }, [state]);

  // --- Stable callbacks (never change identity) ---
  // Every way of opening a card goes through here. Another card would replace
  // what is typed in the open editor, so with unsaved changes it is refused
  // and the editor says why.
  const editorRef = React.useRef<CardModalHandle>(null);
  const handleOpenCard = React.useCallback((c: Card) => {
    if (editorRef.current?.refuseSwitch(c.id)) return;
    setOpenCard(c);
  }, []);
  const handleSettings = React.useCallback(() => setSettingsOpen(true), []);
  const handleOpenMetrics = React.useCallback(() => setMetricsDashboardOpen(true), []);
  const handleOpenTimeline = React.useCallback(() => setTimelinePanelOpen(true), []);
  const handleOpenToday = React.useCallback(() => setTodayOpen(true), []);
  const handleOpenFocus = React.useCallback(() => setFocusPanelOpen(true), []);
  const handleOpenWeeklyPlan = React.useCallback(() => setWeeklyPlanOpen(true), []);
  const handleOpenDailyShutdown = React.useCallback(() => setDailyShutdownOpen(true), []);
  const handleOpenWeeklyReview = React.useCallback(() => setWeeklyReviewOpen(true), []);
  const handleOpenFeedback = React.useCallback(() => setFeedbackOpen(true), []);
  const handleShowTutorial = React.useCallback(() => setOnboardingOpen(true), []);
  const handleShowShortcuts = React.useCallback(() => setShortcutsOpen(true), []);
  const handleOpenArchive = React.useCallback(() => setArchivePanelOpen(true), []);
  const handleOpenCapture = React.useCallback(() => setCaptureInboxOpen(true), []);
  const handleUndo = React.useCallback(() => dispatch({ type: "UNDO" }), [dispatch]);
  const handleRedo = React.useCallback(() => dispatch({ type: "REDO" }), [dispatch]);

  const handleDailyShutdownComplete = React.useCallback(
    (date: string) => {
      setMetrics((current) => {
        const updated = markDailyShutdownComplete(current, date);
        saveMetrics(updated);
        return updated;
      });
      showToast({ type: "success", message: "Daily shutdown complete" });
    },
    [showToast]
  );

  const handleWeeklyReviewComplete = React.useCallback(
    (week: string) => {
      setMetrics((current) => {
        const updated = markWeeklyReviewComplete(current, week);
        saveMetrics(updated);
        return updated;
      });
      showToast({ type: "success", message: "Weekly review complete" });
    },
    [showToast]
  );

  const handleStartFocusSession = React.useCallback(
    (card: Card) => {
      const doingColumn = stateRef.current.columns.find((c) => c.id === "doing");
      if (doingColumn && card.column !== doingColumn.id) {
        dispatch({ type: "MOVE_CARD", id: card.id, to: doingColumn.id, toSwimlane: card.swimlane });
      }
      setTodayOpen(false);
      setFocusSessionCard(card);
      showToast({ type: "success", message: `Focus session ready for "${card.title}"` });
    },
    [dispatch, showToast]
  );

  const handleFocusSessionComplete = React.useCallback(
    (details: {
      card: Card;
      outcome: FocusSessionOutcome;
      note?: string;
      plannedMinutes: FocusSessionLength;
      startedAt: string;
      endedAt: string;
    }) => {
      const sessionId = typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${details.card.id}-${details.endedAt}`;

      const session = {
        id: sessionId,
        cardId: details.card.id,
        cardTitle: details.card.title,
        plannedMinutes: details.plannedMinutes,
        startedAt: details.startedAt,
        endedAt: details.endedAt,
        outcome: details.outcome,
        note: details.note,
      };

      setMetrics((current) => {
        const updated = recordFocusSession(session, current);
        saveMetrics(updated);
        return updated;
      });

      // Phase 3: focus_sessions table is the system of record — append there too
      // (fire-and-forget; the blob copy above keeps the dashboards working).
      void appendFocusSessionToSupabase(session);

      const latestCard = stateRef.current.cards.find((card) => card.id === details.card.id) ?? details.card;
      if (details.outcome === "completed") {
        const doneColumn = stateRef.current.columns.find((column) => column.isTerminal);
        if (doneColumn && latestCard.column !== doneColumn.id) {
          dispatch({ type: "MOVE_CARD", id: latestCard.id, to: doneColumn.id, toSwimlane: latestCard.swimlane });
        }
        showToast({ type: "success", message: `"${latestCard.title}" completed from focus mode` });
      } else if (details.outcome === "blocked") {
        const blockedColumn = stateRef.current.columns.find((column) => column.id === "blocked");
        if (blockedColumn) {
          dispatch({
            type: "MOVE_CARD",
            id: latestCard.id,
            to: blockedColumn.id,
            toSwimlane: latestCard.swimlane,
            patch: { blockedReason: details.note },
          });
        } else {
          dispatch({ type: "UPDATE_CARD", card: { ...latestCard, blockedReason: details.note } });
        }
        showToast({ type: "warning", message: `"${latestCard.title}" marked blocked` });
      } else {
        showToast({ type: "info", message: `Focus session saved for "${latestCard.title}"` });
      }

      setFocusSessionCard(null);
    },
    [dispatch, showToast]
  );

  const handleAdd = React.useCallback(
    (column: ColumnId, title: string, swimlane?: SwimlaneId) => {
      dispatch({ type: "ADD_CARD", column, title, swimlane });
      showToast({ type: "success", message: `Card "${title}" added` });
    },
    [dispatch, showToast]
  );

  const handleAddWithData = React.useCallback(
    (column: ColumnId, title: string, swimlane: SwimlaneId, data: { tags?: string[]; dueDate?: string; notes?: string }) => {
      dispatch({ type: "ADD_CARD_WITH_DATA", column, title, swimlane, data });
      showToast({ type: "success", message: `Card "${title}" added with AI` });
    },
    [dispatch, showToast]
  );

  // Accepting a suggestion is the only way a capture reaches the board from
  // here, and it can only add a card. The card is added first, under an id
  // made from the capture and the suggestion, then the suggestion is marked.
  // If the mark fails she can accept again: the same id means no second card.
  const handleAcceptSuggestion = React.useCallback(
    (item: CaptureQueueItem, suggestion: ParsedCaptureCard, edits?: DecideExtra["edits"]) => {
      const card = cardFromSuggestion(item.id, suggestion, edits, stateRef.current.columns);
      if (!card) return;
      const { id: cardId, column, title, swimlane, ...data } = card;
      const suggestionId = suggestion.id ?? "s1";
      dispatch({ type: "ADD_CARD_WITH_DATA", column, title, swimlane, data: { id: cardId, ...data } });
      showToast({ type: "success", message: `Added "${title}" from capture` });
      void decideCapture(item.id, suggestionId, "accepted", { cardId, edits }).then((result) => {
        if (!result.ok && result.reason === "error") {
          showToast({ type: "warning", message: "The card was added, but the inbox could not be updated. It may show this item again." });
        }
      });
    },
    [dispatch, showToast, decideCapture]
  );

  const reportCaptureWrite = React.useCallback(
    (result: { ok: boolean; reason?: string }) => {
      if (!result.ok && result.reason === "error") {
        showToast({ type: "warning", message: "That change to the inbox could not be saved. Try again." });
      }
    },
    [showToast]
  );

  const handleDismissSuggestion = React.useCallback(
    (item: CaptureQueueItem, suggestionId: string) => {
      void decideCapture(item.id, suggestionId, "dismissed").then(reportCaptureWrite);
    },
    [decideCapture, reportCaptureWrite]
  );

  const handleDismissCapture = React.useCallback(
    (item: CaptureQueueItem) => {
      void dismissCapture(item.id).then(reportCaptureWrite);
    },
    [dismissCapture, reportCaptureWrite]
  );

  const handleSnoozeCapture = React.useCallback(
    (captureId: string, minutes: number) => {
      void snoozeItem(captureId, minutes).then(reportCaptureWrite);
    },
    [snoozeItem, reportCaptureWrite]
  );

  const handleRestoreCapture = React.useCallback(
    (captureId: string) => {
      void restoreItem(captureId).then(reportCaptureWrite);
    },
    [restoreItem, reportCaptureWrite]
  );

  const handleCapturesShown = React.useCallback(
    (captureIds: string[]) => {
      void markCapturesShown(captureIds);
    },
    [markCapturesShown]
  );

  // "Ignore things like this" acts at once, with an Undo on the toast.
  const handleIgnoreCapture = React.useCallback(
    (item: CaptureQueueItem) => {
      ignoreThingsLikeThis(item, {
        getCapture: () => stateRef.current.settings.capture,
        setCapture: (capture) =>
          dispatch({ type: "SET_SETTINGS", settings: { ...stateRef.current.settings, capture } }),
        dismissMatching,
        undoDismiss,
        showToast,
        onWriteFailed: () => reportCaptureWrite({ ok: false, reason: "error" }),
        now: () => new Date().toISOString(),
      });
    },
    [dispatch, showToast, dismissMatching, undoDismiss, reportCaptureWrite]
  );

  const captureRepeatTitle = React.useCallback(
    (repeat: PossibleRepeat): string | undefined => {
      if (repeat.kind === "card") return stateRef.current.cards.find((c) => c.id === repeat.id)?.title;
      const other = captureItemsRef.current.find((c) => c.id === repeat.id);
      return other ? suggestionsOf(other, Number.MAX_SAFE_INTEGER)[0]?.title : undefined;
    },
    []
  );

  const handleOpenCaptureCard = React.useCallback(
    (cardId: string) => {
      const card = stateRef.current.cards.find((c) => c.id === cardId);
      if (!card) {
        showToast({ type: "info", message: "That card is no longer on the board." });
        return;
      }
      setCaptureInboxOpen(false);
      handleOpenCard(card);
    },
    [showToast, handleOpenCard]
  );

  const handleMove = React.useCallback(
    (id: string, to: ColumnId, toSwimlane?: SwimlaneId, patch?: Partial<Card>) => {
      const card = stateRef.current.cards.find((c) => c.id === id);
      const toColumn = stateRef.current.columns.find((c) => c.id === to);
      dispatch({ type: "MOVE_CARD", id, to, toSwimlane, patch });
      // Toast context is split — showToast only triggers ToastContainer re-render,
      // not AppContent, so it's safe to call synchronously (React 18 batches it)
      if (card && toColumn) {
        showToast({
          type: "info",
          message: `Moved "${card.title}" to ${toColumn.title}`,
          undoAction: () => dispatch({ type: "UNDO" }),
        });
      }
    },
    [dispatch, showToast]
  );

  const handleDelete = React.useCallback(
    (id: string) => {
      const card = stateRef.current.cards.find((c) => c.id === id);
      dispatch({ type: "DELETE_CARD", id });
      if (card) {
        showToast({
          type: "warning",
          message: `Deleted "${card.title}"`,
          undoAction: () => dispatch({ type: "UNDO" }),
        });
      }
    },
    [dispatch, showToast]
  );

  const handleArchiveCard = React.useCallback(
    (id: string) => {
      const card = stateRef.current.cards.find((c) => c.id === id);
      dispatch({ type: "ARCHIVE_CARD", id });
      if (card) {
        showToast({
          type: "info",
          message: `Archived "${card.title}"`,
          undoAction: () => dispatch({ type: "UNDO" }),
        });
      }
    },
    [dispatch, showToast]
  );

  const handleWipOverride = React.useCallback(
    ({ card, from, to, reason }: { card: Card; from: ColumnId; to: ColumnId; reason: string }) => {
      const overrideId = typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${card.id}-${Date.now()}`;
      setMetrics((current) => {
        const updated = recordWipOverride(
          {
            id: overrideId,
            cardId: card.id,
            cardTitle: card.title,
            fromColumnId: from,
            toColumnId: to,
            reason,
            createdAt: new Date().toISOString(),
          },
          current
        );
        saveMetrics(updated);
        return updated;
      });
    },
    []
  );

  const handleReorderCards = React.useCallback(
    (columnId: ColumnId, cardIds: string[], swimlane?: SwimlaneId) => {
      dispatch({ type: "REORDER_CARDS", columnId, cardIds, swimlane });
    },
    [dispatch]
  );

  const handleToggleSwimlaneCollapse = React.useCallback(
    (swimlaneId: SwimlaneId) => {
      dispatch({ type: "TOGGLE_SWIMLANE_COLLAPSE", swimlaneId });
    },
    [dispatch]
  );

  const buildDailyPlan = React.useCallback(
    (update: (plan: NonNullable<AppState["dailyPlan"]>, now: Date) => AppState["dailyPlan"]) => {
      const now = new Date();
      const today = dateKey(now);
      const current = stateRef.current.dailyPlan?.date === today
        ? stateRef.current.dailyPlan
        : {
            date: today,
            supportCardIds: [],
            createdAt: now.toISOString(),
            updatedAt: now.toISOString(),
          };
      dispatch({ type: "SET_DAILY_PLAN", plan: update(current, now) });
    },
    [dispatch],
  );

  const handleSetMainFocus = React.useCallback(
    (card: Card) => {
      buildDailyPlan((plan, now) => ({
        ...plan,
        mainCardId: card.id,
        supportCardIds: plan.supportCardIds.filter((id) => id !== card.id),
        updatedAt: now.toISOString(),
      }));
      showToast({ type: "success", message: `"${card.title}" is today's main focus` });
    },
    [buildDailyPlan, showToast],
  );

  const handleToggleSupportTask = React.useCallback(
    (card: Card) => {
      buildDailyPlan((plan, now) => {
        const isSupport = plan.supportCardIds.includes(card.id);
        return {
          ...plan,
          supportCardIds: isSupport
            ? plan.supportCardIds.filter((id) => id !== card.id)
            : [...plan.supportCardIds, card.id],
          updatedAt: now.toISOString(),
        };
      });
    },
    [buildDailyPlan],
  );

  const handleClearDailyPlan = React.useCallback(() => {
    dispatch({ type: "SET_DAILY_PLAN", plan: undefined });
    showToast({ type: "info", message: "Cleared today's plan" });
  }, [dispatch, showToast]);

  // Memoized calculations for FocusSuggestionPanel
  const completedToday = React.useMemo(() => {
    const today = new Date().toISOString().split("T")[0];
    return metrics.completedCards.filter((c) => c.completedAt.startsWith(today)).length;
  }, [metrics.completedCards]);

  const avgCycleTime = React.useMemo(() => {
    if (!metrics.completedCards.length) return undefined;
    const total = metrics.completedCards.reduce((sum, c) => sum + (c.cycleTimeMs || 0), 0);
    return total / metrics.completedCards.length;
  }, [metrics.completedCards]);

  // Memoized calculation for WeeklyPlanPanel
  const avgThroughput = React.useMemo(() => {
    const fourWeeksAgo = new Date();
    fourWeeksAgo.setDate(fourWeeksAgo.getDate() - 28);
    const recentCards = metrics.completedCards.filter(
      (c) => new Date(c.completedAt) >= fourWeeksAgo
    );
    return recentCards.length > 0 ? Math.ceil(recentCards.length / 4) : 5;
  }, [metrics.completedCards]);

  // Memoized check for whether openCard is completed
  // Signing out ends the cloud session, which drops any save still waiting.
  // So what is waiting is sent first, and the owner is asked before a change
  // that could not be sent is left behind.
  const handleSignOut = React.useCallback(async () => {
    const saved = await finishSaving();
    if (
      !saved &&
      !window.confirm("Your latest changes have not reached the server yet. If you sign out now they may be lost. Sign out anyway?")
    ) {
      return;
    }
    if (!(await signOut())) {
      showToast({ type: "warning", message: "Could not reach the server, so you are still signed in. Try again when you are online." });
    }
  }, [signOut, showToast]);

  const isOpenCardCompleted = React.useMemo(() => {
    const card = openCard ? state.cards.find((c) => c.id === openCard.id) : null;
    const col = card ? state.columns.find((c) => c.id === card.column) : null;
    return col?.isTerminal ?? false;
  }, [openCard, state.cards, state.columns]);

  // Compute active (non-archived) cards for the board
  const activeCards = React.useMemo(
    () => state.cards.filter((c) => !c.archivedAt),
    [state.cards]
  );

  // Compute archived cards once, reuse for count and ArchivePanel
  const archivedCards = React.useMemo(
    () => state.cards.filter((c) => !!c.archivedAt),
    [state.cards]
  );

  // Keyboard shortcuts for ? to show help and Cmd+K for command palette
  React.useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Cmd+K for command palette (works even in inputs)
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setCommandPaletteOpen(true);
        return;
      }

      // Cmd+Shift+C for capture inbox (works even in inputs)
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === "c") {
        e.preventDefault();
        setCaptureInboxOpen(true);
        return;
      }

      const target = e.target as HTMLElement;
      if (
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable
      ) {
        return;
      }

      if (e.key === "?" && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        setShortcutsOpen(true);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  // Track previously completed cards to detect new completions
  const prevCardsRef = React.useRef<Card[]>([]);

  // Take daily snapshot on mount
  React.useEffect(() => {
    const updated = takeDailySnapshot(activeCards, state.columns, metrics);
    if (updated !== metrics) {
      setMetrics(updated);
      saveMetrics(updated);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Track when cards move to terminal columns (completed)
  React.useEffect(() => {
    const terminalColumnIds = new Set(
      state.columns.filter((c) => c.isTerminal).map((c) => c.id)
    );

    const prevCards = prevCardsRef.current;
    const prevCardMap = new Map(prevCards.map((c) => [c.id, c]));
    let updatedMetrics = metrics;

    for (const card of state.cards) {
      if (terminalColumnIds.has(card.column)) {
        const prevCard = prevCardMap.get(card.id);
        // If card just moved to terminal column
        if (prevCard && !terminalColumnIds.has(prevCard.column)) {
          updatedMetrics = recordCompletedCard(card, state.columns, updatedMetrics);
        }
      }
    }

    if (updatedMetrics !== metrics) {
      setMetrics(updatedMetrics);
      // Defer localStorage write so it doesn't block drag animations
      requestAnimationFrame(() => saveMetrics(updatedMetrics));
    }

    prevCardsRef.current = state.cards;
  }, [state.cards, state.columns]); // eslint-disable-line react-hooks/exhaustive-deps

  // Note: Supabase sync for state is handled in useAppState (state.ts)
  // with echo suppression. Only metrics need syncing here.
  React.useEffect(() => {
    if (isSupabaseConfigured()) {
      debouncedSaveMetricsToSupabase(metrics);
    }
  }, [metrics]);

  // The server may hold metrics this device has never seen (another device,
  // or this one after its storage was cleared). They are merged in when the
  // board opens. Nothing is taken away on either side, and the save above
  // merges again before it writes.
  React.useEffect(() => {
    if (!isSupabaseConfigured() || !user?.id) return;
    let stale = false;
    void loadMetricsFromSupabase()
      .then((cloud) => {
        if (stale || !cloud) return;
        // The local write sits in the updater, as in the handlers above, so
        // it stores exactly the state it produced. React may run an updater
        // twice in development: the merge and the write both give the same
        // result the second time.
        setMetrics((current) => {
          const merged = mergeMetrics(current, cloud);
          saveMetrics(merged);
          return merged;
        });
      })
      // A read that fails leaves this device's metrics as they are.
      .catch(() => undefined);
    return () => {
      stale = true;
    };
  }, [user?.id]);

  // Apply auto-priorities when enabled
  React.useEffect(() => {
    if (!state.settings.autoPriorityFromDueDate) return;

    // Apply immediately on mount/setting change
    dispatch({ type: "APPLY_AUTO_PRIORITIES" });

    // Also run every hour to catch urgency changes
    const interval = setInterval(() => {
      dispatch({ type: "APPLY_AUTO_PRIORITIES" });
    }, 60 * 60 * 1000); // 1 hour

    return () => clearInterval(interval);
  }, [state.settings.autoPriorityFromDueDate, dispatch]);

  // Auto-archive completed cards from previous months (single effect: compute, dispatch, toast)
  const autoArchiveToastShown = React.useRef(false);
  React.useEffect(() => {
    if (autoArchiveToastShown.current) return;
    if (!state.settings.autoArchive) return;

    // Count cards that would be auto-archived before dispatch
    const now = new Date();
    const currentMonth = now.getMonth();
    const currentYear = now.getFullYear();
    const terminalColumnIds = new Set(
      state.columns.filter((c) => c.isTerminal).map((c) => c.id)
    );

    const eligibleCount = state.cards.filter((card) => {
      if (card.archivedAt) return false;
      if (!terminalColumnIds.has(card.column)) return false;
      if (!card.completedAt) return false;
      const d = new Date(card.completedAt);
      return d.getFullYear() < currentYear ||
        (d.getFullYear() === currentYear && d.getMonth() < currentMonth);
    }).length;

    autoArchiveToastShown.current = true;
    dispatch({ type: "AUTO_ARCHIVE_CARDS" });

    if (eligibleCount > 0) {
      showToast({
        type: "info",
        message: `Auto-archived ${eligibleCount} completed card${eligibleCount !== 1 ? "s" : ""} from previous months`,
        undoAction: () => dispatch({ type: "UNDO" }),
      });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="app-bg">
      {hasBgImage && (
        <div
          className="bg-photo"
          style={{ backgroundImage: `url(${state.settings.backgroundImage})` }}
        />
      )}
      <div className="bg-scrim" />
      {!hasBgImage && <div className="orb orb-1" />}
      {!hasBgImage && <div className="orb orb-2" />}
      {!hasBgImage && <div className="orb orb-3" />}
      <div className="noise" />

      <div className="app-shell h-full px-3 py-4 sm:px-6 sm:py-8">
        <div className="mx-auto flex h-full w-full max-w-[1500px] flex-col">
          {demoMode && <DemoBanner supabaseConfigured={isSupabaseConfigured()} />}
          <SyncStatus />
          <Board
            cards={activeCards}
            columns={state.columns}
            settings={state.settings}
            metrics={metrics}
            tagDefinitions={state.tags}
            archivedCount={archivedCards.length}
            onOpenArchive={handleOpenArchive}
            onOpenCapture={handleOpenCapture}
            captureCount={capture.waitingCount}
            onAdd={handleAdd}
            onAddWithData={handleAddWithData}
            onMove={handleMove}
            onDelete={handleDelete}
            onArchiveCard={handleArchiveCard}
            onWipOverride={handleWipOverride}
            onOpenCard={handleOpenCard}
            onSettings={handleSettings}
            onOpenMetrics={handleOpenMetrics}
            onOpenTimeline={handleOpenTimeline}
            onOpenToday={handleOpenToday}
            onOpenFocus={handleOpenFocus}
            onOpenWeeklyPlan={handleOpenWeeklyPlan}
            onOpenDailyShutdown={handleOpenDailyShutdown}
            onOpenWeeklyReview={handleOpenWeeklyReview}
            onOpenFeedback={handleOpenFeedback}
            onShowTutorial={handleShowTutorial}
            onShowShortcuts={handleShowShortcuts}
            canUndo={canUndo}
            canRedo={canRedo}
            onUndo={handleUndo}
            onRedo={handleRedo}
            onReorderCards={handleReorderCards}
            onToggleSwimlaneCollapse={handleToggleSwimlaneCollapse}
          />
        </div>
      </div>

      {openCard && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <CardModal
              handleRef={editorRef}
              open={!!openCard}
              card={state.cards.find((c) => c.id === openCard.id) ?? openCard}
              allCards={activeCards}
              tags={state.tags}
              tagCategories={state.tagCategories}
              userId={user?.id}
              onClose={() => setOpenCard(null)}
              onSave={(card) => {
                dispatch({ type: "UPDATE_CARD", card });
                setOpenCard(null);
              }}
              onDelete={(id) => {
                const card = state.cards.find((c) => c.id === id);
                // Cleanup attachments from Supabase Storage
                if (card?.attachments?.length) {
                  void cleanupCardAttachments(card.attachments);
                }
                dispatch({ type: "DELETE_CARD", id });
                setOpenCard(null);
              }}
              onMarkComplete={(id) => {
                const card = state.cards.find((c) => c.id === id);
                const doneColumn = state.columns.find((c) => c.isTerminal);
                if (card && doneColumn) {
                  dispatch({ type: "MOVE_CARD", id, to: doneColumn.id, toSwimlane: card.swimlane });
                  setOpenCard(null);
                  showToast({ type: "success", message: `"${card.title}" marked complete!` });
                }
              }}
              isCompleted={isOpenCardCompleted}
              onArchive={(id) => {
                handleArchiveCard(id);
                setOpenCard(null);
              }}
              onAddRelation={(cardId: string, targetCardId: string, relationType: RelationType) => {
                dispatch({ type: "ADD_RELATION", cardId, targetCardId, relationType });
              }}
              onRemoveRelation={(cardId: string, relationId: string) => {
                dispatch({ type: "REMOVE_RELATION", cardId, relationId });
              }}
              onAddTag={(tag) => dispatch({ type: "ADD_TAG", tag })}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {settingsOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <SettingsPanel
              open={settingsOpen}
              settings={state.settings}
              columns={state.columns}
              state={state}
              onClose={() => setSettingsOpen(false)}
              onChange={(settings) => dispatch({ type: "SET_SETTINGS", settings })}
              onUpdateColumn={(column: Column) => dispatch({ type: "UPDATE_COLUMN", column })}
              onAddColumn={(column: Omit<Column, "id" | "order">) => dispatch({ type: "ADD_COLUMN", column })}
              onDeleteColumn={(id: string, migrateCardsTo?: string) => dispatch({ type: "DELETE_COLUMN", id, migrateCardsTo })}
              onReorderColumns={(columns: Column[]) => dispatch({ type: "REORDER_COLUMNS", columns })}
              onImport={(newState: AppState) => dispatch({ type: "IMPORT_STATE", state: newState })}
              onSignOut={handleSignOut}
              captureExpiryAvailable={capture.expiryAvailable}
              onAddTag={(tag) => dispatch({ type: "ADD_TAG", tag })}
              onUpdateTag={(tag) => dispatch({ type: "UPDATE_TAG", tag })}
              onDeleteTag={(id) => dispatch({ type: "DELETE_TAG", id })}
              onAddTagCategory={(category) => dispatch({ type: "ADD_TAG_CATEGORY", category })}
              onUpdateTagCategory={(category) => dispatch({ type: "UPDATE_TAG_CATEGORY", category })}
              onDeleteTagCategory={(id) => dispatch({ type: "DELETE_TAG_CATEGORY", id })}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {/* Lazy-loaded panels wrapped in Suspense and ErrorBoundary */}
      {metricsDashboardOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <MetricsDashboard
              open={metricsDashboardOpen}
              metrics={metrics}
              cards={activeCards}
              columns={state.columns}
              settings={state.settings}
              onClose={() => setMetricsDashboardOpen(false)}
              onOpenCard={(card) => {
                setMetricsDashboardOpen(false);
                handleOpenCard(card);
              }}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {timelinePanelOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <TimelinePanel
              open={timelinePanelOpen}
              cards={activeCards}
              columns={state.columns}
              onClose={() => setTimelinePanelOpen(false)}
              onOpenCard={(card) => {
                setTimelinePanelOpen(false);
                handleOpenCard(card);
              }}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {todayOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <TodayView
              open={todayOpen}
              cards={activeCards}
              columns={state.columns}
              settings={state.settings}
              dailyPlan={state.dailyPlan}
              captureCount={capture.waitingCount}
              onClose={() => setTodayOpen(false)}
              onOpenCard={(card) => {
                setTodayOpen(false);
                handleOpenCard(card);
              }}
              onSetMainFocus={handleSetMainFocus}
              onToggleSupportTask={handleToggleSupportTask}
              onClearDailyPlan={handleClearDailyPlan}
              onStartFocusSession={handleStartFocusSession}
              onOpenCapture={() => {
                setTodayOpen(false);
                setCaptureInboxOpen(true);
              }}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {focusSessionCard && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <FocusMode
              open={!!focusSessionCard}
              card={focusSessionCard}
              onClose={() => setFocusSessionCard(null)}
              onComplete={handleFocusSessionComplete}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {focusPanelOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <FocusSuggestionPanel
              open={focusPanelOpen}
              cards={activeCards}
              columns={state.columns}
              onClose={() => setFocusPanelOpen(false)}
              onStartTask={(cardId) => {
                const card = state.cards.find((c) => c.id === cardId);
                const doingColumn = state.columns.find((c) => c.id === "doing");
                if (card && doingColumn) {
                  dispatch({ type: "MOVE_CARD", id: cardId, to: doingColumn.id, toSwimlane: card.swimlane });
                  showToast({ type: "success", message: `Started "${card.title}"` });
                }
              }}
              completedToday={completedToday}
              avgCycleTime={avgCycleTime}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {weeklyPlanOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <WeeklyPlanPanel
              open={weeklyPlanOpen}
              cards={activeCards}
              columns={state.columns}
              onClose={() => setWeeklyPlanOpen(false)}
              onSetDueDate={(cardId, dueDate) => {
                const card = state.cards.find((c) => c.id === cardId);
                if (card) {
                  dispatch({
                    type: "UPDATE_CARD",
                    card: { ...card, dueDate, updatedAt: new Date().toISOString() },
                  });
                  showToast({ type: "success", message: `Set "${card.title}" due ${dueDate}` });
                }
              }}
              avgThroughput={avgThroughput}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {archivePanelOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <ArchivePanel
              open={archivePanelOpen}
              archivedCards={archivedCards}
              columns={state.columns}
              tags={state.tags}
              onClose={() => setArchivePanelOpen(false)}
              onUnarchive={(id: string, toColumn: ColumnId) => {
                const card = state.cards.find((c) => c.id === id);
                dispatch({ type: "UNARCHIVE_CARD", id, toColumn });
                if (card) {
                  const col = state.columns.find((c) => c.id === toColumn);
                  showToast({
                    type: "success",
                    message: `Restored "${card.title}" to ${col?.title ?? "column"}`,
                    undoAction: () => dispatch({ type: "UNDO" }),
                  });
                }
              }}
              onOpenCard={(card) => {
                setArchivePanelOpen(false);
                handleOpenCard(card);
              }}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {dailyShutdownOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <DailyShutdownPanel
              open={dailyShutdownOpen}
              cards={activeCards}
              columns={state.columns}
              metrics={metrics}
              onClose={() => setDailyShutdownOpen(false)}
              onOpenCard={(card) => {
                setDailyShutdownOpen(false);
                handleOpenCard(card);
              }}
              onComplete={handleDailyShutdownComplete}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {weeklyReviewOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <WeeklyReviewPanel
              open={weeklyReviewOpen}
              cards={activeCards}
              columns={state.columns}
              metrics={metrics}
              onClose={() => setWeeklyReviewOpen(false)}
              onOpenCard={(card) => {
                setWeeklyReviewOpen(false);
                handleOpenCard(card);
              }}
              onComplete={handleWeeklyReviewComplete}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {captureInboxOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <CaptureInbox
              open={captureInboxOpen}
              entries={capture.entries}
              addedForYou={capture.addedForYou}
              expiredItems={capture.expiredItems}
              waitingCount={capture.waitingCount}
              notLoaded={capture.notLoaded}
              olderNotLoaded={capture.olderNotLoaded}
              nowMs={capture.nowMs}
              loadError={capture.loadError}
              columns={state.columns}
              tags={state.tags}
              settings={capture.settings}
              repeatTitle={captureRepeatTitle}
              onClose={() => setCaptureInboxOpen(false)}
              onAccept={handleAcceptSuggestion}
              onDismissSuggestion={handleDismissSuggestion}
              onDismissCapture={handleDismissCapture}
              onSnooze={handleSnoozeCapture}
              onShown={handleCapturesShown}
              onRestore={handleRestoreCapture}
              onIgnore={handleIgnoreCapture}
              onLoadMore={loadMoreCaptures}
              onLoadOlder={capture.loadOlder}
              onOpenCard={handleOpenCaptureCard}
              onOpenSettings={() => {
                setCaptureInboxOpen(false);
                setSettingsOpen(true);
              }}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      <KeyboardShortcutsModal
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
      />

      {commandPaletteOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <CommandPalette
              open={commandPaletteOpen}
              cards={activeCards}
              columns={state.columns}
              onClose={() => setCommandPaletteOpen(false)}
              onOpenCard={(card) => {
                setCommandPaletteOpen(false);
                handleOpenCard(card);
              }}
              onOpenSettings={() => {
                setCommandPaletteOpen(false);
                setSettingsOpen(true);
              }}
              onOpenMetrics={() => {
                setCommandPaletteOpen(false);
                setMetricsDashboardOpen(true);
              }}
              onOpenTimeline={() => {
                setCommandPaletteOpen(false);
                setTimelinePanelOpen(true);
              }}
              onOpenArchive={() => {
                setCommandPaletteOpen(false);
                setArchivePanelOpen(true);
              }}
              onOpenCapture={() => {
                setCommandPaletteOpen(false);
                setCaptureInboxOpen(true);
              }}
              onJumpToColumn={(columnId) => {
                const columnEl = document.querySelector(`[data-column-id="${columnId}"]`);
                if (columnEl) {
                  columnEl.scrollIntoView({ behavior: "smooth", inline: "center" });
                }
              }}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {onboardingOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <OnboardingModal
              open={onboardingOpen}
              onClose={() => {
                setOnboardingOpen(false);
                markOnboardingSeen();
              }}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      {feedbackOpen && (
        <Suspense fallback={<PanelLoadingFallback />}>
          <ErrorBoundary>
            <FeedbackModal
              open={feedbackOpen}
              onClose={() => setFeedbackOpen(false)}
              onSuccess={() => showToast({ type: "success", message: "Thanks for your feedback!" })}
            />
          </ErrorBoundary>
        </Suspense>
      )}

      <ToastContainer />
    </div>
  );
}

function AuthenticatedApp() {
  const { isAuthenticated, loading, user } = useRequireAuth();
  const [isRecoveryFlow, setIsRecoveryFlow] = React.useState(false);

  // Check for password recovery flow (Supabase adds #type=recovery to URL)
  React.useEffect(() => {
    const hash = window.location.hash;
    if (hash.includes("type=recovery")) {
      setIsRecoveryFlow(true);
    }
  }, []);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-100">
        <div className="text-gray-500">Loading...</div>
      </div>
    );
  }

  // Show password set page during recovery flow
  if (isRecoveryFlow && isAuthenticated) {
    return <SetPasswordPage onComplete={() => setIsRecoveryFlow(false)} />;
  }

  if (!isAuthenticated) {
    return <LoginPage />;
  }

  return (
    <ToastProvider>
      {/* Keyed by account: another account signing in gets a board of its own, not this one's state. */}
      <AppContent key={user?.id ?? "local"} />
    </ToastProvider>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <AuthenticatedApp />
        <Analytics />
        <SpeedInsights />
      </AuthProvider>
    </ErrorBoundary>
  );
}
