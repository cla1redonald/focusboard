/**
 * Single source of truth for Anthropic model ids + a runtime self-heal wrapper.
 *
 * Why this file exists: every AI endpoint used to hardcode its own model id, so
 * when `claude-3-5-haiku-20241022` reached end-of-life the whole app 500'd and
 * each endpoint had to be fixed separately. Now there is ONE place to change a
 * model, and a wrapper that survives a model going away.
 *
 * Defense in depth against EOL'd / removed models:
 *   1. Centralised ids (here): one edit, not six.
 *   2. createMessageHealing(): if the chosen model 404s ("not_found_error"),
 *      automatically retry with a fallback and log loudly, so users never see a
 *      500. The log line is the signal to update the id properly.
 *   3. scripts/check-models.mts: pings every id below; run in CI/manually to
 *      catch a dead model BEFORE it reaches users.
 */

import type Anthropic from "@anthropic-ai/sdk";

/** Current model ids. Update HERE when a model is deprecated. */
export const MODELS = {
  /** The command bar agent (api/_lib/agent.ts). */
  SONNET: "claude-sonnet-5-6",
  /** The single-shot parsing and planning endpoints under api/ai. */
  HAIKU_5_5: "claude-haiku-5-5",
  /**
   * api/capture/process.ts only. It reads the first content block as the answer, which is
   * a thinking block on Haiku 5.5, so it stays on this model until that read picks the
   * text block by type. Then point it at HAIKU_5_5 and delete this entry and the next.
   */
  HAIKU: "claude-haiku-4-5-20251001",
  /** Where HAIKU heals to. Like HAIKU, it answers with text first. */
  SONNET_4_6: "claude-sonnet-4-6",
} as const;

export type ModelId = (typeof MODELS)[keyof typeof MODELS];

/**
 * The model to retry with when one is gone. Each pair accepts the same request shape:
 * the two current models both take `output_config` (effort and JSON schema) and think by
 * default, and the two older ones take neither. Crossing the pairs would turn a missing
 * model into a 400 or into an answer the caller cannot read.
 */
export const MODEL_FALLBACK: Readonly<Record<string, ModelId>> = {
  [MODELS.SONNET]: MODELS.HAIKU_5_5,
  [MODELS.HAIKU_5_5]: MODELS.SONNET,
  [MODELS.HAIKU]: MODELS.SONNET_4_6,
  [MODELS.SONNET_4_6]: MODELS.HAIKU,
};

/** Just the part of the SDK client the wrapper uses, so tests can pass a fake. */
export type MessagesClient = {
  messages: {
    create(
      params: Anthropic.Messages.MessageCreateParamsNonStreaming,
      options?: Anthropic.RequestOptions
    ): PromiseLike<Anthropic.Message>;
  };
};

/** True for the Anthropic error you get when a model id is gone (EOL/removed). */
export function isModelNotFound(err: unknown): boolean {
  const e = err as { status?: number; error?: { error?: { type?: string } } };
  return e?.status === 404 && e?.error?.error?.type === "not_found_error";
}

/**
 * client.messages.create with self-heal: on a model-not-found error, retry once
 * with that model's entry in MODEL_FALLBACK. Any other error propagates unchanged.
 *
 * This degrades gracefully (a dead model → a fallback answer, not a 500) while
 * emitting a loud console.error that surfaces in runtime logs as the prompt to
 * fix the id. Non-model failures (auth, rate limit, billing) are NOT healed:
 * they rethrow so the real cause isn't masked.
 *
 * `options` (timeout, retries, abort signal) go to both attempts.
 */
export async function createMessageHealing(
  client: MessagesClient,
  params: Anthropic.Messages.MessageCreateParamsNonStreaming,
  options?: Anthropic.RequestOptions
): Promise<Anthropic.Message> {
  // Called with one argument when there are no options, as before.
  const create = (p: Anthropic.Messages.MessageCreateParamsNonStreaming) =>
    options === undefined ? client.messages.create(p) : client.messages.create(p, options);
  try {
    return await create(params);
  } catch (err) {
    if (!isModelNotFound(err)) throw err;

    // An own entry only: a plain lookup would also find what every object inherits
    // ("constructor", "toString"), and retry with that as the model.
    const fallback = Object.hasOwn(MODEL_FALLBACK, params.model) ? MODEL_FALLBACK[params.model] : undefined;
    if (!fallback) throw err; // nothing else to try

    console.error(
      `[model-heal] model "${params.model}" is unavailable (not_found): ` +
        `retrying with "${fallback}". Update its id in api/_lib/models.ts.`
    );
    return await create({ ...params, model: fallback });
  }
}

/**
 * The answer text of a reply: its last text block, chosen by type. Never read
 * `content[0]`: on a model that thinks, the first block is a thinking block.
 */
export function finalText(message: Pick<Anthropic.Message, "content">): string | null {
  const blocks = message.content.filter((block): block is Anthropic.TextBlock => block.type === "text");
  return blocks.length > 0 ? blocks[blocks.length - 1].text : null;
}
