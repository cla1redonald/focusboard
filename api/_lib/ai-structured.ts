/**
 * One structured model call, for the single-shot endpoints under api/ai.
 *
 * The reply is requested as JSON that follows a schema (`output_config.format`, the
 * documented way), and then checked here anyway: a schema makes a normal reply valid, but
 * a refusal, a cut-off reply or an empty one is still a 200 from the API. So the order is
 * fixed: look at `stop_reason`, pick the text block by type, parse, then validate. Each
 * way of not getting an answer comes back as a value, never as a throw, so the route can
 * give a clear reply instead of a 500. Only a failed API call throws.
 *
 * Nothing here makes up an answer. If the model gave nothing usable, the caller is told
 * so and can say that to the user.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { MODELS, createMessageHealing, finalText, type MessagesClient } from "./models.js";

/** A JSON Schema object for `output_config.format`. Every object in it needs `additionalProperties: false`. */
export type JsonSchema = { [key: string]: unknown };

export type StructuredFailure = "refusal" | "truncated" | "empty" | "invalid" | "unexpected_stop";

export type StructuredResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: StructuredFailure; stopReason: string | null };

export type StructuredRequest<T> = {
  client: MessagesClient;
  /** Instructions. Kept apart from the user's text, which goes in `prompt`. */
  system: string;
  prompt: string;
  schema: JsonSchema;
  /**
   * Checks the parsed JSON and returns the value to use, or null to reject it. The schema
   * cannot express everything (string lengths, ids that must come from a list), and a
   * fallback model or a refusal can return something else entirely.
   */
  validate: (value: unknown) => T | null;
};

// Haiku 5.5 thinks before it answers and thinking counts toward the limit, so this
// leaves several times the room the longest answer here needs.
export const STRUCTURED_MAX_TOKENS = 4096;
// Two attempts of 20 seconds stay inside the 45 seconds the browser waits.
export const STRUCTURED_REQUEST_OPTIONS = { timeout: 20_000, maxRetries: 1 } as const;

export async function callStructured<T>(request: StructuredRequest<T>): Promise<StructuredResult<T>> {
  const params: Anthropic.Messages.MessageCreateParamsNonStreaming = {
    model: MODELS.HAIKU_5_5,
    max_tokens: STRUCTURED_MAX_TOKENS,
    system: request.system,
    messages: [{ role: "user", content: request.prompt }],
    output_config: {
      // These are short extraction and ranking jobs: the cheapest level is enough.
      effort: "low",
      format: { type: "json_schema", schema: request.schema },
    },
  };
  const response = await createMessageHealing(request.client, params, STRUCTURED_REQUEST_OPTIONS);

  const stopReason = response.stop_reason ?? null;
  const fail = (reason: StructuredFailure): StructuredResult<T> => ({ ok: false, reason, stopReason });

  if (stopReason === "refusal") return fail("refusal");
  if (stopReason === "max_tokens" || stopReason === "model_context_window_exceeded") return fail("truncated");
  // Only a reply that ended normally is safe to parse. This also covers
  // schema_enforcement_failed, where the JSON can be cut short, and any value added later.
  if (stopReason !== "end_turn") return fail("unexpected_stop");

  const text = finalText(response);
  if (text === null || text.trim() === "") return fail("empty");

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("invalid");
  }
  const data = request.validate(parsed);
  return data === null ? fail("invalid") : { ok: true, data };
}

// ── Small validators shared by the endpoints ──────────────────────────────────

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** At most `max` characters, never ending in half an emoji: neither the database nor the model takes one. */
export function cut(text: string, max: number): string {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

/** A trimmed, non-empty string no longer than `max`, or null. */
export function cleanString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text === "" ? null : cut(text, max);
}
