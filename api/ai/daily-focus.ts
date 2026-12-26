import { aiHandler, DATA_NOT_INSTRUCTIONS, quoted } from "../_lib/ai-endpoint.js";
import { cleanString, isRecord, type JsonSchema } from "../_lib/ai-structured.js";

type FocusSuggestion = { cardId: string; reason: string; priority: 1 | 2 | 3 };
type DailyFocusResponse = { suggestions: FocusSuggestion[]; insight?: string };
type FocusCard = { id: string; title: string; column: string; dueDate?: string; urgency?: string; tags: string[] };

const MAX_CARDS = 150;
const MAX_SUGGESTIONS = 5;

// cardId, the short field, comes after the free-text reason on purpose (see breakdown.ts).
// priority is a string enum because the schema cannot hold a number range.
const SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    suggestions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          reason: { type: "string" },
          priority: { type: "string", enum: ["1", "2", "3"] },
          cardId: { type: "string" },
        },
        required: ["reason", "priority", "cardId"],
        additionalProperties: false,
      },
    },
    insight: { type: ["string", "null"] },
  },
  required: ["suggestions", "insight"],
  additionalProperties: false,
};

const SYSTEM = [
  "You help one person choose what to work on today from their kanban board.",
  "Pick 3 to 5 cards from <cards>. Prefer, in this order: overdue cards, cards due today, urgent cards, cards already in progress, then quick wins.",
  "- cardId: the id exactly as given in <cards>. Never invent one.",
  '- reason: a few words, such as "Overdue by 2 days" or "Due today".',
  "- priority: 1 to do first, 2 second, 3 third.",
  "- insight: one short sentence about today's workload, or null.",
  DATA_NOT_INSTRUCTIONS,
].join("\n");

/** The cards worth offering: not blocked, not done, with an id and a title. */
function usableCards(value: unknown[]): FocusCard[] {
  const cards: FocusCard[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id) continue;
    if (typeof item.title !== "string" || !item.title.trim()) continue;
    const column = typeof item.column === "string" ? item.column : "";
    if (column === "blocked" || column === "done" || item.blockedReason) continue;
    cards.push({
      id: item.id.slice(0, 100),
      title: item.title.trim().slice(0, 200),
      column: column.slice(0, 60),
      dueDate: typeof item.dueDate === "string" ? item.dueDate.slice(0, 30) : undefined,
      urgency: typeof item.urgencyLevel === "string" && item.urgencyLevel !== "none" ? item.urgencyLevel.slice(0, 20) : undefined,
      tags: Array.isArray(item.tags) ? item.tags.filter((t): t is string => typeof t === "string").slice(0, 10).map((t) => t.slice(0, 40)) : [],
    });
    if (cards.length === MAX_CARDS) break;
  }
  return cards;
}

const wholeNumber = (value: unknown, fallback: number, max: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), max) : fallback;

export default aiHandler<DailyFocusResponse>({
  route: "ai/daily-focus",
  prepare(body, now) {
    if (!Array.isArray(body.cards)) return { kind: "bad_request", error: "Cards array is required" };
    const cards = usableCards(body.cards);
    if (cards.length === 0) {
      return { kind: "answer", payload: { suggestions: [], insight: "No tasks available. Great job clearing your board!" } };
    }

    const wipLimit = wholeNumber(body.wipLimit, 3, 20);
    const completedToday = wholeNumber(body.completedToday, 0, 1000);
    const cycleDays = typeof body.avgCycleTime === "number" && body.avgCycleTime > 0
      ? `${Math.round(body.avgCycleTime / 86_400_000)} days`
      : "unknown";

    const prompt = [
      quoted("today", now.toISOString().slice(0, 10)),
      quoted("context", `Most tasks to have in progress at once: ${wipLimit}\nTasks finished today: ${completedToday}\nUsual time to finish a task: ${cycleDays}`),
      quoted("cards", JSON.stringify(cards)),
    ].join("\n\n");

    const ids = new Set(cards.map((c) => c.id));
    return {
      kind: "model",
      system: SYSTEM,
      prompt,
      schema: SCHEMA,
      validate(value) {
        if (!isRecord(value) || !Array.isArray(value.suggestions)) return null;
        const suggestions: FocusSuggestion[] = [];
        const seen = new Set<string>();
        for (const item of value.suggestions) {
          if (!isRecord(item) || typeof item.cardId !== "string") continue;
          // Only cards that were offered, each once.
          if (!ids.has(item.cardId) || seen.has(item.cardId)) continue;
          const priority = Number(item.priority);
          if (priority !== 1 && priority !== 2 && priority !== 3) continue;
          seen.add(item.cardId);
          suggestions.push({ cardId: item.cardId, reason: cleanString(item.reason, 200) ?? "Suggested", priority });
          if (suggestions.length === MAX_SUGGESTIONS) break;
        }
        // Suggestions that all pointed at cards we never sent are not an answer.
        if (suggestions.length === 0 && value.suggestions.length > 0) return null;
        const insight = cleanString(value.insight, 300);
        return insight ? { suggestions, insight } : { suggestions };
      },
    };
  },
});
