import { aiHandler, DATA_NOT_INSTRUCTIONS, quoted, textField } from "../_lib/ai-endpoint.js";
import { cleanString, isRecord, type JsonSchema } from "../_lib/ai-structured.js";
import { NOTES_MAX_LENGTH } from "../_lib/constants.js";

type ParsedCard = {
  title: string;
  column?: string;
  tags?: string[];
  dueDate?: string;
  swimlane?: "work" | "personal";
  notes?: string;
};
type ParseCardResponse = { card: ParsedCard };
type Option = { id: string; label: string };

const DEFAULT_COLUMNS: Option[] = ["backlog", "design", "todo", "doing", "blocked", "done"].map((id) => ({ id, label: id }));
const DEFAULT_TAGS: Option[] = [
  { id: "high", label: "High" },
  { id: "medium", label: "Medium" },
  { id: "low", label: "Low" },
  { id: "bug", label: "Bug" },
  { id: "feature", label: "Feature" },
  { id: "chore", label: "Chore" },
];

// Every field is required and the optional ones may be null: that is how the schema
// says "nothing found" without letting the model leave a key out.
//
// How null is allowed follows Anthropic's schema rules for structured outputs: a type
// list (["string", "null"]) for a plain field, and for a field with an enum or a format,
// an anyOf with that as one branch and { type: "null" } as the other. An anyOf must be
// the only keyword in its object, and a type list next to `enum` is not a documented form.
const SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    title: { type: "string" },
    column: { type: ["string", "null"] },
    tags: { type: "array", items: { type: "string" } },
    dueDate: { anyOf: [{ type: "string", format: "date" }, { type: "null" }] },
    swimlane: { anyOf: [{ type: "string", enum: ["work", "personal"] }, { type: "null" }] },
    notes: { type: ["string", "null"] },
  },
  required: ["title", "column", "tags", "dueDate", "swimlane", "notes"],
  additionalProperties: false,
};

const SYSTEM = [
  "You turn one line a person typed into a card for their kanban board.",
  "- title: the task itself, short and clean. Leave out the date, priority and column words you used elsewhere.",
  "- column: the id of the column it belongs in, from <columns>. Null when the text does not say.",
  "- tags: ids from <tags> that fit the priority or type hinted at. Empty when none fits. Never invent an id.",
  "- dueDate: YYYY-MM-DD if a date or day is mentioned, worked out from the date in <today>. A weekday name means the next one on or after today. Null when no date is mentioned.",
  '- swimlane: "personal" for home, family or errands, "work" for work. Null when unclear.',
  "- notes: any extra detail that does not belong in the title. Null when there is none.",
  DATA_NOT_INSTRUCTIONS,
].join("\n");

const MAX_ID_CHARS = 100;

/** [{ id, title }] or [{ id, name }] from the request, as id and label. */
function options(value: unknown, labelKey: "title" | "name"): Option[] {
  if (!Array.isArray(value)) return [];
  const out: Option[] = [];
  for (const item of value.slice(0, 200)) {
    if (!isRecord(item) || typeof item.id !== "string") continue;
    const id = item.id.trim();
    // An id too long to offer is left out. Cutting it would offer an id the board does not have.
    if (!id || id.length > MAX_ID_CHARS) continue;
    const label = item[labelKey];
    out.push({ id, label: typeof label === "string" && label.trim() ? label.trim().slice(0, 100) : id });
  }
  return out;
}

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export default aiHandler<ParseCardResponse>({
  route: "ai/parse-card",
  prepare(body, now) {
    const input = textField(body.input, 1000);
    if (!input) return { kind: "bad_request", error: "Input is required" };

    // The defaults are for a caller that sent no list. A list with nothing usable in it stays
    // empty: a default id would name a column or tag that the board does not have.
    const columns = Array.isArray(body.availableColumns) ? options(body.availableColumns, "title") : DEFAULT_COLUMNS;
    const tags = Array.isArray(body.availableTags) ? options(body.availableTags, "name") : DEFAULT_TAGS;
    const today = now.toISOString().slice(0, 10);

    const list = (items: Option[]) => items.map((item) => `${item.id} (${item.label})`).join("\n");
    const prompt = [
      quoted("today", today),
      quoted("columns", list(columns)),
      quoted("tags", list(tags)),
      quoted("input", input),
    ].join("\n\n");

    return {
      kind: "model",
      system: SYSTEM,
      prompt,
      schema: SCHEMA,
      validate(value) {
        if (!isRecord(value)) return null;
        const title = cleanString(value.title, 300);
        if (!title) return null;
        const card: ParsedCard = { title };

        // An id the board does not have is dropped, not passed on.
        const column = typeof value.column === "string" ? value.column.trim() : "";
        if (columns.some((c) => c.id === column)) card.column = column;

        if (Array.isArray(value.tags)) {
          const picked = [...new Set(value.tags.filter((t): t is string => typeof t === "string").map((t) => t.trim()))]
            .filter((id) => tags.some((t) => t.id === id));
          if (picked.length) card.tags = picked;
        }

        if (typeof value.dueDate === "string" && isRealDate(value.dueDate)) card.dueDate = value.dueDate;
        // Haiku 5.5 can return an enum value with different capitals, so compare without them.
        const swimlane = typeof value.swimlane === "string" ? value.swimlane.trim().toLowerCase() : "";
        if (swimlane === "work" || swimlane === "personal") card.swimlane = swimlane;
        const notes = cleanString(value.notes, NOTES_MAX_LENGTH);
        if (notes) card.notes = notes;
        return { card };
      },
    };
  },
});
