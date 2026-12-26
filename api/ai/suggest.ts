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

const MAX_SHOWN_CHARS = 60;
type TagName = { shown: string; name: string };

/**
 * Tag names from the request: [{ id, name }] or plain strings. `shown` is what the model
 * sees, cut to MAX_SHOWN_CHARS. `name` is the board's own spelling, whole, and is what
 * goes back to the caller: a cut name would be a tag the board does not have.
 */
function tagNames(value: unknown): TagName[] {
  if (!Array.isArray(value)) return [];
  const names: TagName[] = [];
  for (const item of value.slice(0, 200)) {
    const raw = typeof item === "string" ? item : isRecord(item) && typeof item.name === "string" ? item.name : "";
    const trimmed = raw.trim();
    // Names over 200 characters are not offered at all.
    if (trimmed && trimmed.length <= 200) names.push({ shown: trimmed.slice(0, MAX_SHOWN_CHARS), name: raw });
  }
  return names;
}

export default aiHandler<SuggestResponse>({
  route: "ai/suggest",
  prepare(body) {
    const title = textField(body.title, 300);
    if (!title) return { kind: "bad_request", error: "Title is required" };
    const description = textField(body.description, 2000);
    // The defaults are for a caller that sent no list, not for a board with no tags.
    const available: TagName[] = Array.isArray(body.availableTags)
      ? tagNames(body.availableTags)
      : DEFAULT_TAGS.map((name) => ({ shown: name, name }));
    if (available.length === 0) return { kind: "answer", payload: { suggestedTags: [] } };
    // Two names that are the same once cut: the first keeps the entry.
    const byLowerName = new Map<string, string>();
    for (const tag of available) {
      const lower = tag.shown.toLowerCase();
      if (!byLowerName.has(lower)) byLowerName.set(lower, tag.name);
    }

    const prompt = [
      quoted("task", title),
      description ? quoted("description", description) : "",
      quoted("available_tags", available.map((tag) => tag.shown).join("\n")),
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
          const name = typeof item === "string" ? byLowerName.get(item.trim().slice(0, MAX_SHOWN_CHARS).toLowerCase()) : undefined;
          if (name && !suggestedTags.includes(name)) suggestedTags.push(name);
          if (suggestedTags.length === MAX_SUGGESTED) break;
        }
        return { suggestedTags };
      },
    };
  },
});
