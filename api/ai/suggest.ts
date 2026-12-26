import { aiHandler, DATA_NOT_INSTRUCTIONS, quoted, textField } from "../_lib/ai-endpoint.js";
import { isRecord, type JsonSchema } from "../_lib/ai-structured.js";

type SuggestResponse = { suggestedTags: string[] };

const MAX_SUGGESTED = 3;
const DEFAULT_TAGS = ["High", "Medium", "Low", "Bug", "Feature", "Chore", "Quick win"];

const SCHEMA: JsonSchema = {
  type: "object",
  properties: { suggestedTags: { type: "array", items: { type: "string" } } },
  required: ["suggestedTags"],
  additionalProperties: false,
};

const SYSTEM = [
  "You pick tags for one task on a kanban board.",
  "- Choose 1 to 3 tags from the list in <available_tags>, spelled exactly as listed. Never invent a tag.",
  "- Think about priority (urgency words), type (bug, feature, chore) and effort.",
  "- If none fits, return an empty list.",
  DATA_NOT_INSTRUCTIONS,
].join("\n");

/** Tag names from the request: [{ id, name }] or plain strings. */
function tagNames(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const item of value.slice(0, 200)) {
    const name = typeof item === "string" ? item : isRecord(item) && typeof item.name === "string" ? item.name : "";
    if (name.trim()) names.push(name.trim().slice(0, 60));
  }
  return names;
}

export default aiHandler<SuggestResponse>({
  route: "ai/suggest",
  prepare(body) {
    const title = textField(body.title, 300);
    if (!title) return { kind: "bad_request", error: "Title is required" };
    const description = textField(body.description, 2000);
    const given = tagNames(body.availableTags);
    const available = given.length ? given : DEFAULT_TAGS;
    const byLowerName = new Map(available.map((name) => [name.toLowerCase(), name]));

    const prompt = [
      quoted("task", title),
      description ? quoted("description", description) : "",
      quoted("available_tags", available.join("\n")),
    ].filter(Boolean).join("\n\n");

    return {
      kind: "model",
      system: SYSTEM,
      prompt,
      schema: SCHEMA,
      validate(value) {
        if (!isRecord(value) || !Array.isArray(value.suggestedTags)) return null;
        // Only tags that exist, in the spelling the board uses, each once.
        const suggestedTags: string[] = [];
        for (const item of value.suggestedTags) {
          const name = typeof item === "string" ? byLowerName.get(item.trim().toLowerCase()) : undefined;
          if (name && !suggestedTags.includes(name)) suggestedTags.push(name);
          if (suggestedTags.length === MAX_SUGGESTED) break;
        }
        return { suggestedTags };
      },
    };
  },
});
