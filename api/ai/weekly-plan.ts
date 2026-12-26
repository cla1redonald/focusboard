import { aiHandler, DATA_NOT_INSTRUCTIONS, quoted } from "../_lib/ai-endpoint.js";
import { cleanString, isRecord, type JsonSchema } from "../_lib/ai-structured.js";

type PlanSuggestion = { cardId: string; suggestedDate: string; reason: string };
type WeeklyPlanResponse = { suggestions: PlanSuggestion[]; weeklyGoal?: string; capacityWarning?: string };
type PlanCard = { id: string; title: string; column: string; swimlane: string };

const MAX_CARDS = 150;
const MAX_SUGGESTIONS = 7;
const DAY_MS = 86_400_000;
const NOTHING_TO_PLACE = "There are no new dates to suggest for the days left in this week.";
/** An id longer than this is not offered. It is never cut: a cut id names no card. */
const MAX_ID_CHARS = 100;

// The short fields come after the free-text reason on purpose (see breakdown.ts).
const SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    suggestions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          reason: { type: "string" },
          suggestedDate: { type: "string", format: "date" },
          cardId: { type: "string" },
        },
        required: ["reason", "suggestedDate", "cardId"],
        additionalProperties: false,
      },
    },
    weeklyGoal: { type: ["string", "null"] },
    capacityWarning: { type: ["string", "null"] },
  },
  required: ["suggestions", "weeklyGoal", "capacityWarning"],
  additionalProperties: false,
};

const SYSTEM = [
  "You help one person plan their week on a kanban board by giving due dates to cards that have none.",
  "Give dates to at most 7 cards from <unscheduled_cards>. Cards already in progress come first, then to-do, then backlog.",
  "- Use only the dates listed in <week>, and never a date before the one in <today> or one marked as passed. If few days are left, plan fewer cards. Spread the work, and go easy on days that already have commitments.",
  "- Leave room for urgent work: do not fill every day.",
  "- Work cards go on weekdays. Personal cards can go on any day.",
  "- cardId: the id exactly as given. Never invent one. suggestedDate: YYYY-MM-DD. reason: a few words.",
  "- weeklyGoal: one short sentence, or null. capacityWarning: one sentence only if a day ends up with four or more tasks, otherwise null.",
  DATA_NOT_INSTRUCTIONS,
].join("\n");

/** The seven dates of the week, as YYYY-MM-DD in UTC, starting at `start`. */
function weekFrom(start: Date): string[] {
  const first = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  return Array.from({ length: 7 }, (_, i) => new Date(first + i * DAY_MS).toISOString().slice(0, 10));
}

/** Monday of the week `date` falls in, in UTC. */
function mondayOf(date: Date): Date {
  const day = date.getUTCDay();
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - (day === 0 ? 6 : day - 1)));
}

/** Cards in progress first, then to-do, then the rest: the order the prompt asks for. */
function columnRank(column: string): number {
  return column === "doing" ? 0 : column === "todo" ? 1 : 2;
}

export default aiHandler<WeeklyPlanResponse>({
  route: "ai/weekly-plan",
  prepare(body, now) {
    if (!Array.isArray(body.cards)) return { kind: "bad_request", error: "Cards array is required" };

    let start = mondayOf(now);
    if (body.weekStart !== undefined && body.weekStart !== null) {
      const given = typeof body.weekStart === "string" ? new Date(body.weekStart) : new Date(Number.NaN);
      if (Number.isNaN(given.getTime())) return { kind: "bad_request", error: "weekStart must be a date" };
      start = given;
    }
    const weekDays = weekFrom(start);
    // The days that can still be planned. A date that has passed would make the card overdue
    // at once. Today is the UTC date, which is also how the plan screen marks today.
    const today = now.toISOString().slice(0, 10);
    const openDays = weekDays.filter((day) => day >= today);

    let unscheduled: PlanCard[] = [];
    const commitments: Record<string, number> = Object.fromEntries(weekDays.map((day) => [day, 0]));
    for (const item of body.cards) {
      if (!isRecord(item) || typeof item.id !== "string" || !item.id || item.id.length > MAX_ID_CHARS) continue;
      const column = typeof item.column === "string" ? item.column : "";
      if (column === "done") continue;
      if (typeof item.dueDate === "string" && item.dueDate) {
        const day = item.dueDate.slice(0, 10);
        if (day in commitments) commitments[day] += 1;
        continue;
      }
      if (column === "blocked" || typeof item.title !== "string" || !item.title.trim()) continue;
      unscheduled.push({
        id: item.id,
        title: item.title.trim().slice(0, 200),
        column: column.slice(0, 60),
        swimlane: item.swimlane === "personal" ? "personal" : "work",
      });
    }
    if (unscheduled.length > MAX_CARDS) {
      // More than fit: keep the ones the plan should start with. The sort is stable, so
      // cards in the same column stay in board order.
      unscheduled = unscheduled
        .map((card) => ({ card, rank: columnRank(card.column) }))
        .sort((a, b) => a.rank - b.rank)
        .slice(0, MAX_CARDS)
        .map((entry) => entry.card);
    }
    if (Array.isArray(body.existingCommitments)) {
      for (const item of body.existingCommitments.slice(0, 100)) {
        if (!isRecord(item) || typeof item.date !== "string" || typeof item.count !== "number") continue;
        if (item.date in commitments && Number.isFinite(item.count) && item.count > 0) {
          commitments[item.date] += Math.min(Math.round(item.count), 1000);
        }
      }
    }

    if (unscheduled.length === 0) {
      return { kind: "answer", payload: { suggestions: [], weeklyGoal: "All tasks are already scheduled!" } };
    }
    if (openDays.length === 0) {
      return { kind: "answer", payload: { suggestions: [], weeklyGoal: "That week has already passed." } };
    }

    const throughput = typeof body.avgThroughput === "number" && Number.isFinite(body.avgThroughput) && body.avgThroughput > 0
      ? Math.min(Math.round(body.avgThroughput), 200)
      : 5;

    const prompt = [
      quoted("today", today),
      // Every day of the week is listed so the model sees the whole week, with the days it must not use marked.
      quoted("week", weekDays.map((day) => `${day}: ${commitments[day]} already planned${day < today ? " (this day has passed, do not use it)" : ""}`).join("\n")),
      quoted("context", `Tasks usually finished in a week: ${throughput}\nAim for at most ${Math.ceil(throughput / 5)} new tasks a day.`),
      quoted("unscheduled_cards", JSON.stringify(unscheduled)),
    ].join("\n\n");

    const ids = new Set(unscheduled.map((c) => c.id));
    return {
      kind: "model",
      system: SYSTEM,
      prompt,
      schema: SCHEMA,
      validate(value) {
        if (!isRecord(value) || !Array.isArray(value.suggestions)) return null;
        const suggestions: PlanSuggestion[] = [];
        const seen = new Set<string>();
        for (const item of value.suggestions) {
          if (!isRecord(item) || typeof item.cardId !== "string" || typeof item.suggestedDate !== "string") continue;
          // Only cards that were offered, each once, on a day of the week that has not passed.
          if (!ids.has(item.cardId) || seen.has(item.cardId) || !openDays.includes(item.suggestedDate)) continue;
          seen.add(item.cardId);
          suggestions.push({
            cardId: item.cardId,
            suggestedDate: item.suggestedDate,
            reason: cleanString(item.reason, 200) ?? "Suggested",
          });
          if (suggestions.length === MAX_SUGGESTIONS) break;
        }
        if (suggestions.length === 0 && value.suggestions.length > 0) {
          // Real cards on real days of this week, all of them passed: the model found nothing
          // for the days left. Its goal was about the dropped dates, so it is not passed on.
          const allPassed = value.suggestions.every((item) =>
            isRecord(item) && typeof item.cardId === "string" && ids.has(item.cardId)
            && typeof item.suggestedDate === "string" && weekDays.includes(item.suggestedDate) && item.suggestedDate < today);
          return allPassed ? { suggestions, weeklyGoal: NOTHING_TO_PLACE } : null;
        }
        const out: WeeklyPlanResponse = { suggestions };
        const weeklyGoal = cleanString(value.weeklyGoal, 300);
        const capacityWarning = cleanString(value.capacityWarning, 300);
        if (weeklyGoal) out.weeklyGoal = weeklyGoal;
        if (capacityWarning) out.capacityWarning = capacityWarning;
        // An empty plan always says why, so the panel is never blank.
        if (suggestions.length === 0 && !weeklyGoal && !capacityWarning) out.weeklyGoal = NOTHING_TO_PLACE;
        return out;
      },
    };
  },
});
