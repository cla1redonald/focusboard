import React from "react";
import { X, Sparkles, Loader2, Play, XCircle, AlertCircle } from "lucide-react";
import type { Card, Column } from "../app/types";
import { AI_LIMIT_STATUS, useAI } from "../app/useAI";
import { getUrgencyLevel } from "../app/urgency";

type FocusSuggestion = {
  cardId: string;
  reason: string;
  priority: 1 | 2 | 3;
};

type Props = {
  open: boolean;
  cards: Card[];
  columns: Column[];
  onClose: () => void;
  onStartTask: (cardId: string) => void;
  completedToday?: number;
  avgCycleTime?: number;
};

export function FocusSuggestionPanel({
  open,
  cards,
  columns,
  onClose,
  onStartTask,
  completedToday = 0,
  avgCycleTime,
}: Props) {
  const { getDailyFocus, isLoading, error: aiError, errorStatus } = useAI();
  // One request at a time. Without this the load below is sent twice when its effect
  // runs twice (React's development double run, or the cards changing while it loads),
  // and each one counts against the daily limit.
  const loadingRef = React.useRef(false);
  // Goes up each time the panel closes: an answer belongs to the opening that asked for it.
  const openingRef = React.useRef(0);
  // Goes up when an answer is thrown away, so the board as it is now is asked about in its place.
  const [discardedAnswers, setDiscardedAnswers] = React.useState(0);
  const [suggestions, setSuggestions] = React.useState<FocusSuggestion[]>([]);
  const [insight, setInsight] = React.useState<string | undefined>();
  const [dismissed, setDismissed] = React.useState<Set<string>>(new Set());
  const [hasLoaded, setHasLoaded] = React.useState(false);
  // Distinguish a genuine "nothing to focus on" from a failed AI call — without
  // this, an error renders as the cheerful empty state ("Great job!").
  const [loadFailed, setLoadFailed] = React.useState(false);

  // Get the "doing" column's WIP limit
  const doingColumn = columns.find((c) => c.id === "doing");
  const wipLimit = doingColumn?.wipLimit ?? 3;

  const loadSuggestions = React.useCallback(async () => {
    const cardData = cards.map((c) => ({
      id: c.id,
      title: c.title,
      column: c.column,
      dueDate: c.dueDate,
      tags: c.tags ?? [],
      urgencyLevel: getUrgencyLevel(c),
      createdAt: c.createdAt,
      blockedReason: c.blockedReason,
    }));

    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoadFailed(false);
    const opening = openingRef.current;
    let result: Awaited<ReturnType<typeof getDailyFocus>>;
    try {
      result = await getDailyFocus(cardData, {
        completedToday,
        avgCycleTime,
        wipLimit,
      });
    } finally {
      loadingRef.current = false;
    }

    if (opening !== openingRef.current) {
      setDiscardedAnswers((n) => n + 1);
      return;
    }

    if (result) {
      setSuggestions(result.suggestions);
      setInsight(result.insight);
      setHasLoaded(true);
    } else {
      // getDailyFocus returns null on any API error — surface it, don't pretend
      // there's nothing to do.
      setLoadFailed(true);
    }
  }, [cards, getDailyFocus, completedToday, avgCycleTime, wipLimit]);

  // Load suggestions when the panel opens (once).
  React.useEffect(() => {
    // A failed load waits for "Try again". It is not sent again by itself.
    if (!open || hasLoaded || loadFailed) return;
    void loadSuggestions();
  }, [open, hasLoaded, loadFailed, loadSuggestions, discardedAnswers]);

  // Reset when panel closes
  React.useEffect(() => {
    if (!open) {
      openingRef.current += 1;
      setHasLoaded(false);
      setSuggestions([]);
      setInsight(undefined);
      setDismissed(new Set());
      setLoadFailed(false);
    }
  }, [open]);

  if (!open) return null;

  const visibleSuggestions = suggestions.filter((s) => !dismissed.has(s.cardId));

  const getUrgencyBadge = (card: Card) => {
    const level = getUrgencyLevel(card);
    switch (level) {
      case "critical":
        return <span className="text-xs px-2 py-0.5 rounded-full bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400">Overdue</span>;
      case "high":
        return <span className="text-xs px-2 py-0.5 rounded-full bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400">Due soon</span>;
      case "medium":
        return <span className="text-xs px-2 py-0.5 rounded-full bg-yellow-100 text-yellow-700 dark:bg-yellow-900/30 dark:text-yellow-400">This week</span>;
      default:
        return null;
    }
  };

  return (
    <div className="fixed inset-0 z-[1200] flex items-center justify-center">
      <div
        className="absolute inset-0 bg-gray-900/30 backdrop-blur-sm"
        onClick={onClose}
      />
      <div className="relative w-[480px] max-w-[92vw] max-h-[85vh] flex flex-col rounded-xl border border-gray-200 bg-white shadow-xl dark:border-gray-700 dark:bg-gray-900">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-gray-100 px-5 py-4 dark:border-gray-800">
          <div className="flex items-center gap-2">
            <Sparkles className="text-emerald-500" size={20} />
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Today's Focus</h2>
          </div>
          <button
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-300"
          >
            <X size={20} />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-5">
          {isLoading ? (
            <div className="flex flex-col items-center justify-center py-12">
              <Loader2 size={32} className="animate-spin text-emerald-500" />
              <p className="mt-3 text-sm text-gray-500 dark:text-gray-400">
                Analyzing your tasks...
              </p>
            </div>
          ) : loadFailed ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <AlertCircle size={32} className="text-amber-500" />
              <p role="alert" className="mt-3 text-gray-700 dark:text-gray-300">
                {/* The server's own sentence when it sent one: the daily limit, a refusal, or a fault with its reference. */}
                {aiError ?? "Couldn't load suggestions right now."}
              </p>
              {/* Over the daily limit, asking again cannot work until it resets. */}
              {errorStatus !== AI_LIMIT_STATUS && (
                <button
                  onClick={() => void loadSuggestions()}
                  className="mt-4 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-emerald-700"
                >
                  Try again
                </button>
              )}
            </div>
          ) : visibleSuggestions.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <div className="mb-3 text-4xl">🎉</div>
              <p className="text-gray-600 dark:text-gray-400">
                {insight ?? "No tasks to focus on. Great job!"}
              </p>
            </div>
          ) : (
            <>
              <p className="mb-4 text-sm text-gray-600 dark:text-gray-400">
                Based on your deadlines and workload, here's what to focus on:
              </p>

              <div className="space-y-3">
                {visibleSuggestions.map((suggestion, idx) => {
                  const card = cards.find((c) => c.id === suggestion.cardId);
                  if (!card) return null;

                  return (
                    <div
                      key={suggestion.cardId}
                      className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-800"
                    >
                      <div className="flex items-start gap-3">
                        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-sm font-semibold text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-400">
                          {idx + 1}
                        </div>
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            {card.icon && <span className="text-base">{card.icon}</span>}
                            <span className="font-medium text-gray-900 dark:text-white truncate">
                              {card.title}
                            </span>
                            {getUrgencyBadge(card)}
                          </div>
                          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                            {suggestion.reason}
                          </p>
                        </div>
                      </div>
                      <div className="mt-3 flex gap-2">
                        {card.column === "doing" ? (
                          <span className="flex items-center px-3 py-1.5 text-sm font-medium text-emerald-700 dark:text-emerald-400">
                            In progress
                          </span>
                        ) : (
                          <button
                            onClick={() => {
                              onStartTask(card.id);
                              setDismissed((prev) => new Set([...prev, card.id]));
                            }}
                            className="flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-emerald-700"
                          >
                            <Play size={14} />
                            Start Task
                          </button>
                        )}
                        <button
                          onClick={() => setDismissed((prev) => new Set([...prev, card.id]))}
                          className="flex items-center gap-1.5 rounded-md border border-gray-200 bg-white px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-300 dark:hover:bg-gray-600"
                        >
                          <XCircle size={14} />
                          Not now
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {insight && (
                <div className="mt-4 rounded-lg bg-emerald-50 p-3 text-sm text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-400">
                  💡 {insight}
                </div>
              )}
            </>
          )}
        </div>

        {/* Footer */}
        <div className="shrink-0 border-t border-gray-100 px-5 py-3 dark:border-gray-800">
          <div className="flex items-center justify-between text-xs text-gray-500 dark:text-gray-400">
            <span>Completed today: {completedToday}</span>
            <button
              onClick={() => {
                setHasLoaded(false);
                setSuggestions([]);
                setDismissed(new Set());
                setLoadFailed(false);
              }}
              className="text-emerald-600 hover:text-emerald-700 dark:text-emerald-400"
            >
              Refresh suggestions
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
