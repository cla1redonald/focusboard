import { aiHandler, DATA_NOT_INSTRUCTIONS, quoted, stringList, textField } from "../_lib/ai-endpoint.js";
import { cleanString, isRecord, type JsonSchema } from "../_lib/ai-structured.js";
import { NOTES_MAX_LENGTH } from "../_lib/constants.js";

type Subtask = { text: string; estimatedEffort?: "quick" | "medium" | "large" };
type BreakdownResponse = { subtasks: Subtask[]; suggestion?: string };

const MAX_SUBTASKS = 10;
const EFFORTS = ["quick", "medium", "large"] as const;

// The short enum comes last in each item on purpose: an item that ends in long free text
// can make the array stop after its first entry.
const SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    subtasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          text: { type: "string" },
          estimatedEffort: { type: "string", enum: [...EFFORTS] },
        },
        required: ["text", "estimatedEffort"],
        additionalProperties: false,
      },
    },
    suggestion: { type: ["string", "null"] },
  },
  required: ["subtasks", "suggestion"],
  additionalProperties: false,
};

const SYSTEM = [
  "You break one task from a kanban board into subtasks.",
  "- Give 3 to 8 specific subtasks, in the order to do them.",
  "- Each should take less than a day. Keep the text short, under 50 characters where you can.",
  "- For a bug: reproduce, investigate, fix, test. For a feature: design, build, test, document.",
  "- Do not repeat a subtask the task already has.",
  "- estimatedEffort is quick, medium or large.",
  "- suggestion: one sentence only if the task is too big for one card and should be split. Otherwise null.",
  DATA_NOT_INSTRUCTIONS,
].join("\n");

function validate(value: unknown): BreakdownResponse | null {
  if (!isRecord(value) || !Array.isArray(value.subtasks)) return null;
  const subtasks: Subtask[] = [];
  for (const item of value.subtasks) {
    if (!isRecord(item)) continue;
    const text = cleanString(item.text, 200);
    if (!text) continue;
    // Haiku 5.5 can return an enum value with different capitals, so compare without them.
    const given = typeof item.estimatedEffort === "string" ? item.estimatedEffort.trim().toLowerCase() : "";
    const effort = EFFORTS.find((e) => e === given);
    subtasks.push(effort ? { text, estimatedEffort: effort } : { text });
    if (subtasks.length === MAX_SUBTASKS) break;
  }
  const suggestion = cleanString(value.suggestion, 300);
  // No usable subtask is not a breakdown, whether the list came back empty or every
  // entry in it was unusable. The caller is told there was no answer.
  if (subtasks.length === 0) return null;
  return suggestion ? { subtasks, suggestion } : { subtasks };
}

export default aiHandler<BreakdownResponse>({
  route: "ai/breakdown",
  prepare(body) {
    const title = textField(body.title, 300);
    if (!title) return { kind: "bad_request", error: "Title is required" };
    const notes = textField(body.notes, NOTES_MAX_LENGTH);
    const tags = stringList(body.tags, 20, 60);
    const existing = stringList(body.existingChecklist, 50, 200);
    const prompt = [
      quoted("task", title),
      tags.length ? quoted("tags", tags.join(", ")) : "",
      notes ? quoted("notes", notes) : "",
      existing.length ? quoted("existing_subtasks", existing.map((item) => `- ${item}`).join("\n")) : "",
    ].filter(Boolean).join("\n\n");
    return { kind: "model", system: SYSTEM, prompt, schema: SCHEMA, validate };
  },
});
