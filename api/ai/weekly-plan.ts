import { aiHandler, DATA_NOT_INSTRUCTIONS, quoted } from "../_lib/ai-endpoint.js";
import { cleanString, isRecord, type JsonSchema } from "../_lib/ai-structured.js";

type PlanSuggestion = { cardId: string; suggestedDate: string; reason: string };
type WeeklyPlanResponse = { suggestions: PlanSuggestion[]; weeklyGoal?: string; capacityWarning?: string };
type PlanCard = { id: string; title: string; column: string; swimlane: string };

const MAX_CARDS = 150;
const MAX_SUGGESTIONS = 7;
const DAY_MS = 86_400_000;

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
  "- Use only the dates listed in <week>. Spread the work, and go easy on days that already have commitments.",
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

    const unscheduled: PlanCard[] = [];
    const commitments: Record<string, number> = Object.fromEntries(weekDays.map((day) => [day, 0]));
    for (const item of body.cards) {
      if (!isRecord(item) || typeof item.id !== "string" || !item.id) continue;
      const column = typeof item.column === "string" ? item.column : "";
      if (column === "done") continue;
      if (typeof item.dueDate === "string" && item.dueDate) {
        const day = item.dueDate.slice(0, 10);
        if (day in commitments) commitments[day] += 1;
        continue;
      }
      if (column === "blocked" || typeof item.title !== "string" || !item.title.trim()) continue;
      if (unscheduled.length < MAX_CARDS) {
        unscheduled.push({
          id: item.id.slice(0, 100),
          title: item.title.trim().slice(0, 200),
          column: column.slice(0, 60),
          swimlane: item.swimlane === "personal" ? "personal" : "work",
        });
      }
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

    const throughput = typeof body.avgThroughput === "number" && Number.isFinite(body.avgThroughput) && body.avgThroughput > 0
      ? Math.min(Math.round(body.avgThroughput), 200)
      : 5;

    const prompt = [
      quoted("week", weekDays.map((day) => `${day}: ${commitments[day]} already planned`).join("\n")),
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
          // Only cards that were offered, each once, on a day inside the week.
          if (!ids.has(item.cardId) || seen.has(item.cardId) || !weekDays.includes(item.suggestedDate)) continue;
          seen.add(item.cardId);
          suggestions.push({
            cardId: item.cardId,
            suggestedDate: item.suggestedDate,
            reason: cleanString(item.reason, 200) ?? "Suggested",
          });
          if (suggestions.length === MAX_SUGGESTIONS) break;
        }
        if (suggestions.length === 0 && value.suggestions.length > 0) return null;
        const out: WeeklyPlanResponse = { suggestions };
        const weeklyGoal = cleanString(value.weeklyGoal, 300);
        const capacityWarning = cleanString(value.capacityWarning, 300);
        if (weeklyGoal) out.weeklyGoal = weeklyGoal;
        if (capacityWarning) out.capacityWarning = capacityWarning;
        return out;
      },
    };
  },
});
