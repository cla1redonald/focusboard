import React from "react";
import { Undo2, Redo2, Calendar, Sparkles, CalendarDays, HelpCircle, BookOpen, Keyboard, MessageSquarePlus, Archive, Inbox, Focus, Moon, Repeat } from "lucide-react";
import type { Card, MetricsState } from "../app/types";
import { MetricsWidget } from "./MetricsWidget";
import { PomodoroTimer } from "./PomodoroTimer";

export function TopStrip({
  doingCard,
  blockedCount,
  dueTodayCount,
  metrics,
  archivedCount = 0,
  captureCount = 0,
  onOpenMetrics,
  onOpenTimeline,
  onOpenToday,
  onOpenFocus,
  onOpenWeeklyPlan,
  onOpenDailyShutdown,
  onOpenWeeklyReview,
  onOpenFeedback,
  onOpenArchive,
  onOpenCapture,
  onShowTutorial,
  onShowShortcuts,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
}: {
  doingCard?: Card;
  blockedCount: number;
  dueTodayCount: number;
  metrics: MetricsState;
  archivedCount?: number;
  captureCount?: number;
  onOpenMetrics: () => void;
  onOpenTimeline: () => void;
  onOpenToday?: () => void;
  onOpenFocus?: () => void;
  onOpenWeeklyPlan?: () => void;
  onOpenDailyShutdown?: () => void;
  onOpenWeeklyReview?: () => void;
  onOpenFeedback?: () => void;
  onOpenArchive?: () => void;
  onOpenCapture?: () => void;
  onShowTutorial?: () => void;
  onShowShortcuts?: () => void;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
}) {
  // relative z-20: backdrop-blur makes this bar a stacking context with z-auto,
  // which traps every child dropdown's z-index inside it — the board (a later
  // sibling) then paints OVER the Pomodoro panel and the completed-cards menu.
  // Elevating the bar itself lets its popovers overlay the board; modals use
  // z-[1200]+ fixed overlays, so they still cover the bar.
  return (
    <div className="relative z-20 mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-gray-200 bg-white/80 px-4 py-2 text-sm text-gray-700 shadow-sm backdrop-blur dark:border-gray-700 dark:bg-gray-800/80 dark:text-gray-300">
      <div className="flex items-center gap-0.5">
        <button
          onClick={onUndo}
          disabled={!canUndo}
          className="rounded-md p-1.5 text-gray-500 transition hover:bg-gray-100 hover:text-gray-700 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-200"
          title="Undo (Cmd+Z)"
          aria-label="Undo"
        >
          <Undo2 size={15} />
        </button>
        <button
          onClick={onRedo}
          disabled={!canRedo}
          className="rounded-md p-1.5 text-gray-500 transition hover:bg-gray-100 hover:text-gray-700 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-200"
          title="Redo (Cmd+Shift+Z)"
          aria-label="Redo"
        >
          <Redo2 size={15} />
        </button>
      </div>
      <div className="h-5 w-px bg-gray-200 dark:bg-gray-600" />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <div className="flex items-baseline gap-1.5">
          <span className="text-xs uppercase tracking-wider text-gray-500 dark:text-gray-400">Doing</span>
          <span className="max-w-[18ch] truncate font-semibold text-gray-900 dark:text-gray-100">{doingCard ? doingCard.title : "—"}</span>
        </div>
        <div className="flex items-baseline gap-1.5">
          <span className="text-xs uppercase tracking-wider text-gray-500 dark:text-gray-400">Blocked</span>
          <span className={blockedCount > 0 ? "font-medium tabular-nums text-red-600 dark:text-red-400" : "tabular-nums text-gray-700 dark:text-gray-300"}>{blockedCount}</span>
        </div>
        <div className="flex items-baseline gap-1.5">
          <span className="text-xs uppercase tracking-wider text-gray-500 dark:text-gray-400">Due today</span>
          <span className={dueTodayCount > 0 ? "font-medium tabular-nums text-sky-600 dark:text-sky-400" : "tabular-nums text-gray-700 dark:text-gray-300"}>{dueTodayCount}</span>
        </div>
      </div>
      {metrics.currentStreak > 0 && (
        <div
          className="flex items-center gap-1 rounded-full bg-emerald-100 px-2.5 py-0.5 text-sm font-medium text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-400"
          title={`Longest streak: ${metrics.longestStreak} day${metrics.longestStreak !== 1 ? "s" : ""}`}
        >
          <span>🔥</span>
          <span>{metrics.currentStreak} day{metrics.currentStreak !== 1 ? "s" : ""}</span>
        </div>
      )}
      <div className="ml-auto h-4 w-px bg-gray-200 dark:bg-gray-600" />
      <PomodoroTimer />
      <div className="h-4 w-px bg-gray-200 dark:bg-gray-600" />
      {onOpenToday && (
        <button
          onClick={onOpenToday}
          className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-gray-600 transition hover:bg-emerald-50 hover:text-emerald-700 dark:text-gray-400 dark:hover:bg-emerald-900/30 dark:hover:text-emerald-400"
          title="Open Today's workspace"
          aria-label="Today"
        >
          <Focus size={16} />
          <span className="text-sm">Today</span>
        </button>
      )}
      {onOpenFocus && (
        <button
          onClick={onOpenFocus}
          className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-gray-600 transition hover:bg-emerald-50 hover:text-emerald-700 dark:text-gray-400 dark:hover:bg-emerald-900/30 dark:hover:text-emerald-400"
          title="Get AI focus suggestions"
          aria-label="Daily Focus"
        >
          <Sparkles size={16} />
          <span className="text-sm">Focus</span>
        </button>
      )}
      {onOpenWeeklyPlan && (
        <button
          onClick={onOpenWeeklyPlan}
          className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-gray-600 transition hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-white"
          title="Plan your week"
          aria-label="Weekly Plan"
        >
          <CalendarDays size={16} />
          <span className="text-sm">Plan Week</span>
        </button>
      )}
      {onOpenDailyShutdown && (
        <button
          onClick={onOpenDailyShutdown}
          className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-gray-600 transition hover:bg-emerald-50 hover:text-emerald-700 dark:text-gray-400 dark:hover:bg-emerald-900/30 dark:hover:text-emerald-400"
          title="Daily shutdown"
          aria-label="Daily Shutdown"
        >
          <Moon size={16} />
          <span className="text-sm">Shutdown</span>
        </button>
      )}
      {onOpenWeeklyReview && (
        <button
          onClick={onOpenWeeklyReview}
          className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-gray-600 transition hover:bg-emerald-50 hover:text-emerald-700 dark:text-gray-400 dark:hover:bg-emerald-900/30 dark:hover:text-emerald-400"
          title="Weekly review"
          aria-label="Weekly Review"
        >
          <Repeat size={16} />
          <span className="text-sm">Review</span>
        </button>
      )}
      <button
        onClick={onOpenTimeline}
        className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-gray-600 transition hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-white"
        title="Open Timeline"
        aria-label="Open Timeline"
      >
        <Calendar size={16} />
        <span className="text-sm">Timeline</span>
      </button>
      <MetricsWidget metrics={metrics} onOpenDashboard={onOpenMetrics} />
      {onOpenArchive && (
        <button
          onClick={onOpenArchive}
          className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-gray-600 transition hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-white"
          title="Open Archive"
          aria-label="Archive"
        >
          <Archive size={16} />
          <span className="text-sm">Archive</span>
          {archivedCount > 0 && (
            <span className="rounded-full bg-gray-200 dark:bg-gray-600 px-1.5 py-0.5 text-xs font-medium text-gray-600 dark:text-gray-300">
              {archivedCount}
            </span>
          )}
        </button>
      )}
      {onOpenCapture && (
        <button
          onClick={onOpenCapture}
          className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-gray-600 transition hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-white"
          title="Capture Inbox"
          aria-label="Capture Inbox"
        >
          <Inbox size={16} />
          <span className="text-sm">Capture</span>
          {captureCount > 0 && (
            <span className="rounded-full bg-emerald-500 px-1.5 py-0.5 text-xs font-medium text-white">
              {captureCount}
            </span>
          )}
        </button>
      )}
      {onOpenFeedback && (
        <button
          onClick={onOpenFeedback}
          className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-gray-600 transition hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-white"
          title="Send feedback"
          aria-label="Feedback"
        >
          <MessageSquarePlus size={16} />
          <span className="text-sm">Feedback</span>
        </button>
      )}
      {(onShowTutorial ?? onShowShortcuts) && (
        <HelpMenu onShowTutorial={onShowTutorial} onShowShortcuts={onShowShortcuts} />
      )}
    </div>
  );
}

function HelpMenu({
  onShowTutorial,
  onShowShortcuts,
}: {
  onShowTutorial?: () => void;
  onShowShortcuts?: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const menuRef = React.useRef<HTMLDivElement>(null);

  // Close menu when clicking outside
  React.useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [open]);

  return (
    <div ref={menuRef} className="relative">
      <button
        onClick={() => setOpen(!open)}
        className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-gray-600 transition hover:bg-gray-100 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-white"
        title="Help & Support"
        aria-label="Help"
        aria-expanded={open}
      >
        <HelpCircle size={16} />
        <span className="text-sm">Help</span>
      </button>

      {open && (
        <div className="absolute right-0 top-full z-50 mt-1 w-56 rounded-xl border border-gray-200 bg-white py-1 shadow-lg dark:border-gray-700 dark:bg-gray-800">
          {onShowTutorial && (
            <button
              onClick={() => {
                setOpen(false);
                onShowTutorial();
              }}
              className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm text-gray-700 transition hover:bg-gray-50 dark:text-gray-300 dark:hover:bg-gray-700"
            >
              <BookOpen size={16} className="text-emerald-600 dark:text-emerald-400" />
              <div>
                <div className="font-medium">Getting Started</div>
                <div className="text-xs text-gray-500 dark:text-gray-400">Learn how to use Focusboard</div>
              </div>
            </button>
          )}
          {onShowShortcuts && (
            <button
              onClick={() => {
                setOpen(false);
                onShowShortcuts();
              }}
              className="flex w-full items-center gap-3 px-3 py-2 text-left text-sm text-gray-700 transition hover:bg-gray-50 dark:text-gray-300 dark:hover:bg-gray-700"
            >
              <Keyboard size={16} className="text-gray-500 dark:text-gray-400" />
              <div>
                <div className="font-medium">Keyboard Shortcuts</div>
                <div className="text-xs text-gray-500 dark:text-gray-400">Press ? to view anytime</div>
              </div>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
