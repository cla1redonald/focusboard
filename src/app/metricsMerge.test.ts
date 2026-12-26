import { describe, it, expect } from "vitest";
import { mergeMetrics } from "./metricsMerge";
import type { MetricsState } from "./types";

const empty: MetricsState = {
  completedCards: [],
  dailySnapshots: [],
  focusSessions: [],
  wipOverrides: [],
  reviewMarkers: {},
  wipViolations: 0,
  currentStreak: 0,
  longestStreak: 0,
};

const completed = (cardId: string, completedAt: string) => ({
  cardId,
  title: `Card ${cardId}`,
  createdAt: "2026-10-01T00:00:00.000Z",
  completedAt,
  leadTimeMs: 1000,
  cycleTimeMs: 500,
});
const snapshot = (date: string, completedCount: number) => ({ date, columnCounts: { todo: 1 }, completedCount, wipViolations: 0 });
const session = (id: string, endedAt: string) => ({
  id,
  cardId: "c",
  cardTitle: "Card",
  plannedMinutes: 25 as const,
  startedAt: endedAt,
  endedAt,
  outcome: "progressed" as const,
});

const cloud: MetricsState = {
  completedCards: [completed("b", "2026-11-03T10:00:00.000Z"), completed("a", "2026-11-01T10:00:00.000Z")],
  dailySnapshots: [snapshot("2026-11-03", 2), snapshot("2026-11-02", 1)],
  focusSessions: [session("s1", "2026-11-02T09:00:00.000Z")],
  wipOverrides: [{ id: "w1", cardId: "a", cardTitle: "Card a", fromColumnId: "todo", toColumnId: "doing", reason: "Urgent", createdAt: "2026-11-01T08:00:00.000Z" }],
  reviewMarkers: { dailyShutdownDate: "2026-11-03", weeklyReviewWeek: "2026-W44" },
  wipViolations: 4,
  lastSnapshotDate: "2026-11-03",
  currentStreak: 3,
  longestStreak: 9,
  lastCompletionDate: "2026-11-03",
};

describe("mergeMetrics", () => {
  it("a new device with no metrics takes everything the cloud holds", () => {
    expect(mergeMetrics(empty, cloud)).toEqual(cloud);
    expect(mergeMetrics(cloud, empty)).toEqual(cloud);
  });

  it("merging a copy with itself changes nothing", () => {
    expect(mergeMetrics(cloud, cloud)).toEqual(cloud);
  });

  it("keeps every record from both copies, newest first, each once", () => {
    const local: MetricsState = {
      ...empty,
      completedCards: [completed("c", "2026-11-04T10:00:00.000Z"), completed("a", "2026-11-01T10:00:00.000Z")],
      dailySnapshots: [snapshot("2026-11-04", 1), snapshot("2026-11-03", 5)],
      focusSessions: [session("s2", "2026-11-04T09:00:00.000Z")],
      reviewMarkers: { dailyShutdownDate: "2026-11-04" },
      wipViolations: 1,
      lastSnapshotDate: "2026-11-04",
      currentStreak: 1,
      longestStreak: 1,
      lastCompletionDate: "2026-11-04",
    };
    const merged = mergeMetrics(local, cloud);

    expect(merged.completedCards.map((c) => c.cardId)).toEqual(["c", "b", "a"]);
    expect(merged.dailySnapshots.map((s) => s.date)).toEqual(["2026-11-04", "2026-11-03", "2026-11-02"]);
    // The same day on both: this device's own snapshot is the one kept.
    expect(merged.dailySnapshots[1].completedCount).toBe(5);
    expect(merged.focusSessions?.map((s) => s.id)).toEqual(["s2", "s1"]);
    expect(merged.wipOverrides?.map((o) => o.id)).toEqual(["w1"]);
    expect(merged.reviewMarkers).toEqual({ dailyShutdownDate: "2026-11-04", weeklyReviewWeek: "2026-W44" });
    expect(merged.wipViolations).toBe(4);
    expect(merged.lastSnapshotDate).toBe("2026-11-04");
    // The streak follows the latest completion; the record streak is never lowered.
    expect(merged.currentStreak).toBe(1);
    expect(merged.lastCompletionDate).toBe("2026-11-04");
    expect(merged.longestStreak).toBe(9);
  });

  it("a card completed twice counts twice", () => {
    const again = { ...empty, completedCards: [completed("a", "2026-11-05T10:00:00.000Z")] };
    expect(mergeMetrics(again, cloud).completedCards.filter((c) => c.cardId === "a").map((c) => c.completedAt)).toEqual([
      "2026-11-05T10:00:00.000Z",
      "2026-11-01T10:00:00.000Z",
    ]);
  });

  it("cuts each list to the length the app keeps, oldest first to go", () => {
    const at = (i: number) => new Date(Date.UTC(2020, 0, 1) + i * 86_400_000).toISOString();
    const lists = (from: number, to: number): MetricsState => {
      const n = Array.from({ length: to - from }, (_, i) => from + i);
      return {
        ...empty,
        completedCards: n.map((i) => completed(`c${i}`, at(i))),
        dailySnapshots: n.map((i) => snapshot(at(i).slice(0, 10), 1)),
        focusSessions: n.map((i) => session(`s${i}`, at(i))),
        wipOverrides: n.map((i) => ({ ...cloud.wipOverrides![0], id: `w${i}`, createdAt: at(i) })),
      };
    };
    const merged = mergeMetrics(lists(0, 400), lists(300, 700));
    expect(merged.completedCards).toHaveLength(500);
    expect(merged.dailySnapshots).toHaveLength(90);
    expect(merged.focusSessions).toHaveLength(500);
    expect(merged.wipOverrides).toHaveLength(500);
    expect(merged.completedCards[0].cardId).toBe("c699");
    expect(merged.completedCards.at(-1)!.cardId).toBe("c200");
  });

  it("copes with copies stored before some lists existed", () => {
    const old = { completedCards: [completed("a", "2026-11-01T10:00:00.000Z")], dailySnapshots: [], wipViolations: 0, currentStreak: 2, longestStreak: 2 } as MetricsState;
    const merged = mergeMetrics(empty, old);
    expect(merged.completedCards).toHaveLength(1);
    expect(merged.focusSessions).toEqual([]);
    expect(merged.currentStreak).toBe(2);
  });
});
