import { aiHandler, DATA_NOT_INSTRUCTIONS, quoted } from "../_lib/ai-endpoint.js";
import { cleanString, isRecord, type JsonSchema } from "../_lib/ai-structured.js";

type FocusSuggestion = { cardId: string; reason: string; priority: 1 | 2 | 3 };
type DailyFocusResponse = { suggestions: FocusSuggestion[]; insight?: string };
type FocusCard = { id: string; title: string; column: string; dueDate?: string; dayCount?: string; urgency?: string; tags: string[] };

const MAX_CARDS = 150;
const MAX_SUGGESTIONS = 5;
/** An id longer than this is not offered. It is never cut: a cut id names no card. */
const MAX_ID_CHARS = 100;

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
  "Pick 3 to 5 cards from <cards>, or all of them if there are fewer. Never return an empty list. Prefer, in this order: overdue cards, cards due today, urgent cards, cards already in progress, then quick wins.",
  "- cardId: the id exactly as given in <cards>. Never invent one.",
  '- reason: a few words, such as the dayCount of the card, "Urgent" or "Quick win".',
  "- dayCount on a card says how many days it is overdue or has left. Use it as given. Do not work out day counts from the dates.",
  "- priority: 1 to do first, 2 second, 3 third.",
  "- insight: one short sentence about today's workload, or null.",
  DATA_NOT_INSTRUCTIONS,
].join("\n");

/**
 * The calendar days between today and the due date's date part, in words: a small model
 * gets the subtraction wrong. Undefined when the due date does not start with a real
 * YYYY-MM-DD date.
 */
function dayCount(dueDate: string, today: string): string | undefined {
  const key = /^\d{4}-\d{2}-\d{2}(?=$|[T ])/.exec(dueDate)?.[0];
  if (!key) return undefined;

  const due = new Date(`${key}T00:00:00Z`);
  // Date rolls 2026-02-30 over into March, so check that it reads back unchanged.
  if (Number.isNaN(due.getTime()) || !due.toISOString().startsWith(key)) return undefined;

  const days = (due.getTime() - Date.parse(today)) / 86_400_000;
  if (days === 0) return "Due today";

  const count = Math.abs(days);
  const unit = count === 1 ? "day" : "days";
  return days < 0 ? `Overdue by ${count} ${unit}` : `Due in ${count} ${unit}`;
}

/** The board's urgency levels, most urgent first. */
const URGENCY_ORDER = ["critical", "high", "medium", "low"];

/**
 * How early a card should be offered when the board has more cards than fit: the order
 * the prompt asks the model to prefer. Lower comes first.
 */
function rank(card: FocusCard, today: string): number {
  const due = card.dueDate?.slice(0, 10);
  if (due && due < today) return 0; // overdue
  if (due === today) return 1;
  if (card.urgency) {
    // 2 to 2.4: the most urgent first, a level this code does not know last.
    const level = URGENCY_ORDER.indexOf(card.urgency);
    return 2 + (level === -1 ? URGENCY_ORDER.length : level) / 10;
  }
  if (card.column === "doing") return 3;
  if (due) return 4;
  return 5;
}

/**
 * The cards worth offering: not blocked, not done, with an id and a title. At most
 * MAX_CARDS. On a bigger board the most pressing are kept, not simply the first ones.
 */
function usableCards(value: unknown[], today: string): FocusCard[] {
  const cards: FocusCard[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id || item.id.length > MAX_ID_CHARS) continue;
    if (typeof item.title !== "string" || !item.title.trim()) continue;
    const column = typeof item.column === "string" ? item.column : "";
    if (column === "blocked" || column === "done" || item.blockedReason) continue;
    const dueDate = typeof item.dueDate === "string" && item.dueDate ? item.dueDate.slice(0, 30) : undefined;
    cards.push({
      id: item.id,
      title: item.title.trim().slice(0, 200),
      column: column.slice(0, 60),
      dueDate,
      dayCount: dueDate && dayCount(dueDate, today),
      urgency: typeof item.urgencyLevel === "string" && item.urgencyLevel !== "none" ? item.urgencyLevel.slice(0, 20) : undefined,
      tags: Array.isArray(item.tags) ? item.tags.filter((t): t is string => typeof t === "string").slice(0, 10).map((t) => t.slice(0, 40)) : [],
    });
  }
  if (cards.length <= MAX_CARDS) return cards;
  // The sort is stable, so cards of equal rank stay in board order.
  return cards
    .map((card) => ({ card, rank: rank(card, today) }))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, MAX_CARDS)
    .map((entry) => entry.card);
}

const wholeNumber = (value: unknown, fallback: number, max: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), max) : fallback;

export default aiHandler<DailyFocusResponse>({
  route: "ai/daily-focus",
  prepare(body, now) {
    if (!Array.isArray(body.cards)) return { kind: "bad_request", error: "Cards array is required" };
    const today = now.toISOString().slice(0, 10);
    const cards = usableCards(body.cards, today);
    if (cards.length === 0) {
      return { kind: "answer", payload: { suggestions: [], insight: "No tasks available. Great job clearing your board!" } };
    }

    const wipLimit = wholeNumber(body.wipLimit, 3, 20);
    const completedToday = wholeNumber(body.completedToday, 0, 1000);
    const cycleDays = typeof body.avgCycleTime === "number" && body.avgCycleTime > 0
      ? `${Math.round(body.avgCycleTime / 86_400_000)} days`
      : "unknown";

    const prompt = [
      quoted("today", today),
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
        // No usable suggestion is not an answer, with or without a remark: there were cards
        // to pick from, and the panel would tell the person that they have nothing to do.
        if (suggestions.length === 0) return null;
        const insight = cleanString(value.insight, 300);
        return insight ? { suggestions, insight } : { suggestions };
      },
    };
  },
});
