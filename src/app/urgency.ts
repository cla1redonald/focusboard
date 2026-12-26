import type { Card, UrgencyLevel } from "./types";
import { parseLocalDate } from "./utils";

/**
 * Calculate urgency level based on due date proximity
 * - critical: overdue
 * - high: due within 3 days
 * - medium: due within 7 days
 * - low: due within 14 days
 * - none: no due date, completed, or due > 14 days
 */
/**
 * Whether a card that carries a completion date has been moved on since.
 *
 * The board clears the date itself when a card leaves a finishing column, but
 * a card reopened through the API or the MCP server keeps it, and so do cards
 * reopened before the board cleared it. The column history tells the two
 * apart: the move made nearest the completion date is the completion, and any
 * move recorded after it reopened the card. A restore from the archive
 * (`from: null`) is not a move between columns and does not count.
 *
 * With no usable history the card is taken at its word: completed.
 *
 * The two timestamps can come from different clocks: the completion date is
 * written by whichever writer completed the card (this browser, or the API
 * server), a move's time by whichever recorded the move (this browser, or the
 * database). "Nearest" allows for a difference between them, but only up to
 * half the time between two moves: a card moved twice within a few seconds by
 * writers whose clocks disagree by more than that could be read the wrong
 * way round, and would then show as late when it is done, or the reverse.
 */
export function wasReopened(card: Card): boolean {
  if (!card.completedAt) return false;
  const history = card.columnHistory;
  if (!Array.isArray(history) || history.length === 0) return false;
  const completed = Date.parse(card.completedAt);
  if (Number.isNaN(completed)) return false;

  let nearest = -1;
  let nearestGap = Infinity;
  history.forEach((move, i) => {
    const at = Date.parse(move?.at);
    if (Number.isNaN(at)) return;
    const gap = Math.abs(at - completed);
    // On a tie the later move is the completion, which leaves the card done.
    if (gap <= nearestGap) {
      nearest = i;
      nearestGap = gap;
    }
  });
  if (nearest === -1) return false;
  return history.slice(nearest + 1).some((move) => move && move.from !== null);
}

/** Done, and not reopened since. */
export function isCompleted(card: Card): boolean {
  return Boolean(card.completedAt) && !wasReopened(card);
}

export function getUrgencyLevel(card: Card): UrgencyLevel {
  // Completed cards don't have urgency
  if (isCompleted(card)) return "none";
  if (!card.dueDate) return "none";

  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const dueDate = parseLocalDate(card.dueDate);
  dueDate.setHours(0, 0, 0, 0);

  const daysUntilDue = Math.ceil(
    (dueDate.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)
  );

  if (daysUntilDue < 0) return "critical"; // Overdue
  if (daysUntilDue <= 3) return "high";
  if (daysUntilDue <= 7) return "medium";
  if (daysUntilDue <= 14) return "low";
  return "none";
}

/**
 * Get days until due date (negative if overdue)
 */
export function getDaysUntilDue(card: Card): number | null {
  if (!card.dueDate) return null;

  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const dueDate = parseLocalDate(card.dueDate);
  dueDate.setHours(0, 0, 0, 0);

  return Math.ceil(
    (dueDate.getTime() - now.getTime()) / (24 * 60 * 60 * 1000)
  );
}

/**
 * Get urgency color for visual indicators
 */
export function getUrgencyColor(level: UrgencyLevel): string {
  switch (level) {
    case "critical":
      return "#DC2626"; // Red
    case "high":
      return "#F97316"; // Orange
    case "medium":
      return "#EAB308"; // Yellow
    case "low":
      return "#3B82F6"; // Blue
    default:
      return "transparent";
  }
}

/**
 * Get subtle background color for card based on urgency
 */
export function getUrgencyBackgroundColor(level: UrgencyLevel): string | undefined {
  switch (level) {
    case "critical":
      return "rgba(220, 38, 38, 0.08)"; // Very subtle red
    case "high":
      return "rgba(249, 115, 22, 0.08)"; // Very subtle orange
    case "medium":
      return "rgba(234, 179, 8, 0.06)"; // Very subtle yellow
    case "low":
      return "rgba(59, 130, 246, 0.05)"; // Very subtle blue
    default:
      return undefined;
  }
}

/**
 * Get urgency label for display
 */
export function getUrgencyLabel(level: UrgencyLevel): string {
  switch (level) {
    case "critical":
      return "Overdue";
    case "high":
      return "Due soon";
    case "medium":
      return "This week";
    case "low":
      return "Upcoming";
    default:
      return "";
  }
}

/**
 * Get priority tag ID that corresponds to urgency level
 */
export function getUrgencyPriorityTag(level: UrgencyLevel): string | null {
  switch (level) {
    case "critical":
    case "high":
      return "high";
    case "medium":
      return "medium";
    case "low":
      return "low";
    default:
      return null;
  }
}

/**
 * Check if a card should have auto-priority applied
 * Returns the tag ID to apply, or null if no change needed
 * Does NOT override existing priority tags
 */
export function calculateAutoPriority(
  card: Card,
  existingTags: string[]
): string | null {
  const urgency = getUrgencyLevel(card);
  const priorityTagId = getUrgencyPriorityTag(urgency);

  if (!priorityTagId) return null;

  // Check if already has a priority tag - don't override manual assignments
  const priorityTags = ["high", "medium", "low"];
  const hasPriorityTag = existingTags.some((t) => priorityTags.includes(t));

  if (hasPriorityTag) return null;

  return priorityTagId;
}

/**
 * Check if a backlog card is stale (no due date and not updated recently)
 */
export function isStaleBacklogCard(
  card: Card,
  columnId: string,
  thresholdDays: number
): boolean {
  // Must be in backlog column
  if (columnId !== "backlog") return false;

  // If card has a due date, it's not considered stale (they're being proactive)
  if (card.dueDate) return false;

  const now = Date.now();
  const lastUpdate = new Date(card.updatedAt).getTime();
  const daysSinceUpdate = (now - lastUpdate) / (24 * 60 * 60 * 1000);

  return daysSinceUpdate >= thresholdDays;
}

/**
 * Get number of days a backlog card has been stale
 */
export function getStaleBacklogDays(card: Card): number {
  const now = Date.now();
  const lastUpdate = new Date(card.updatedAt).getTime();
  return Math.floor((now - lastUpdate) / (24 * 60 * 60 * 1000));
}
