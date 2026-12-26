import type { MetricsState } from "./types";

// The same limits metrics.ts keeps its lists to.
const MAX_COMPLETED_CARDS = 500;
const MAX_DAILY_SNAPSHOTS = 90;
const MAX_FOCUS_SESSIONS = 500;
const MAX_WIP_OVERRIDES = 500;

/** Both lists' records, one per key (the first list's wins), newest first, cut to `max`. */
function union<T>(mine: T[] | undefined, theirs: T[] | undefined, keyOf: (item: T) => string, dateOf: (item: T) => string, max: number): T[] {
  const byKey = new Map<string, T>();
  for (const item of [...(mine ?? []), ...(theirs ?? [])]) {
    if (!item || typeof item !== "object") continue;
    const key = keyOf(item);
    if (!byKey.has(key)) byKey.set(key, item);
  }
  // A stable sort: records with the same date keep the order they came in.
  return [...byKey.values()].sort((a, b) => String(dateOf(b) ?? "").localeCompare(String(dateOf(a) ?? ""))).slice(0, max);
}

const later = (a: string | undefined, b: string | undefined): string | undefined =>
  a === undefined ? b : b === undefined ? a : a >= b ? a : b;

/**
 * Two copies of the metrics, from two devices or from this device and the
 * cloud, as one. Metrics are a record of things that happened (cards
 * completed, focus sessions, daily snapshots), so nothing is ever taken away:
 * the result holds every record either copy holds. Where both hold the same
 * record, `mine` is kept. Merging a copy with itself, or twice, changes
 * nothing.
 */
export function mergeMetrics(mine: MetricsState, theirs: MetricsState): MetricsState {
  const out: MetricsState = {
    completedCards: union(
      mine.completedCards,
      theirs.completedCards,
      (c) => `${c.cardId}|${c.completedAt}`,
      (c) => c.completedAt,
      MAX_COMPLETED_CARDS
    ),
    dailySnapshots: union(mine.dailySnapshots, theirs.dailySnapshots, (s) => s.date, (s) => s.date, MAX_DAILY_SNAPSHOTS),
    focusSessions: union(mine.focusSessions, theirs.focusSessions, (s) => s.id, (s) => s.endedAt, MAX_FOCUS_SESSIONS),
    wipOverrides: union(mine.wipOverrides, theirs.wipOverrides, (o) => o.id, (o) => o.createdAt, MAX_WIP_OVERRIDES),
    reviewMarkers: {},
    wipViolations: Math.max(mine.wipViolations ?? 0, theirs.wipViolations ?? 0),
    currentStreak: 0,
    longestStreak: Math.max(mine.longestStreak ?? 0, theirs.longestStreak ?? 0),
  };

  const shutdown = later(mine.reviewMarkers?.dailyShutdownDate, theirs.reviewMarkers?.dailyShutdownDate);
  const weekly = later(mine.reviewMarkers?.weeklyReviewWeek, theirs.reviewMarkers?.weeklyReviewWeek);
  if (shutdown !== undefined) out.reviewMarkers!.dailyShutdownDate = shutdown;
  if (weekly !== undefined) out.reviewMarkers!.weeklyReviewWeek = weekly;

  const snapshot = later(mine.lastSnapshotDate, theirs.lastSnapshotDate);
  if (snapshot !== undefined) out.lastSnapshotDate = snapshot;

  // The running streak goes with the most recent completion. On the same day,
  // the longer one.
  const mineDate = mine.lastCompletionDate;
  const theirDate = theirs.lastCompletionDate;
  const longerIsMine = (mine.currentStreak ?? 0) >= (theirs.currentStreak ?? 0);
  const useMine =
    mineDate === theirDate
      ? longerIsMine
      : theirDate === undefined || (mineDate !== undefined && mineDate > theirDate);
  const streakFrom = useMine ? mine : theirs;
  out.currentStreak = streakFrom.currentStreak ?? 0;
  if (streakFrom.lastCompletionDate !== undefined) out.lastCompletionDate = streakFrom.lastCompletionDate;
  out.longestStreak = Math.max(out.longestStreak, out.currentStreak);
  return out;
}
