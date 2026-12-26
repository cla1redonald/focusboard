/**
 * Tests for the model self-heal wrapper (api/_lib/models.ts).
 *
 * The whole point: a dead/EOL model id (Anthropic 404 not_found_error) must NOT
 * 500 the endpoint — it should transparently fall back to a live model and log.
 * Non-model errors must propagate untouched (don't mask auth/billing failures).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import { createMessageHealing, finalText, isModelNotFound, MODEL_FALLBACK, MODELS } from "./models.js";

function notFound(model: string) {
  return {
    status: 404,
    error: { error: { type: "not_found_error", message: `model: ${model}` } },
  };
}

const baseParams = {
  model: MODELS.HAIKU,
  max_tokens: 10,
  messages: [{ role: "user" as const, content: "hi" }],
};

describe("isModelNotFound", () => {
  it("detects the Anthropic model-not-found shape", () => {
    expect(isModelNotFound(notFound("x"))).toBe(true);
    expect(isModelNotFound({ status: 401 })).toBe(false);
    expect(isModelNotFound({ status: 404, error: { error: { type: "overloaded_error" } } })).toBe(false);
    expect(isModelNotFound(new Error("boom"))).toBe(false);
  });
});

describe("createMessageHealing", () => {
  let create: ReturnType<typeof vi.fn>;
  let client: Anthropic;

  beforeEach(() => {
    create = vi.fn();
    client = { messages: { create } } as unknown as Anthropic;
  });

  it("passes through on success (no fallback)", async () => {
    create.mockResolvedValueOnce({ id: "msg_1", model: MODELS.HAIKU });
    const res = await createMessageHealing(client, baseParams);
    expect(res).toEqual({ id: "msg_1", model: MODELS.HAIKU });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("falls back to another model when the requested one is gone", async () => {
    create
      .mockRejectedValueOnce(notFound(MODELS.HAIKU)) // primary EOL'd
      .mockResolvedValueOnce({ id: "msg_2", model: MODELS.SONNET_4_6 });
    const res = await createMessageHealing(client, baseParams);
    expect(res).toEqual({ id: "msg_2", model: MODELS.SONNET_4_6 });
    expect(create).toHaveBeenCalledTimes(2);
    // second attempt used a DIFFERENT model than the one that failed
    expect(create.mock.calls[1][0].model).not.toBe(MODELS.HAIKU);
    expect(create.mock.calls[1][0].model).toBe(MODELS.SONNET_4_6);
  });

  it("heals each current model to the other current model, with the request unchanged", async () => {
    const params = {
      model: MODELS.HAIKU_5_5,
      max_tokens: 4096,
      output_config: { effort: "low" as const },
      messages: [{ role: "user" as const, content: "hi" }],
    };
    create.mockRejectedValueOnce(notFound(MODELS.HAIKU_5_5)).mockResolvedValueOnce({ id: "msg_3" });
    await createMessageHealing(client, params);
    expect(create.mock.calls[1][0]).toEqual({ ...params, model: MODELS.SONNET });

    create.mockRejectedValueOnce(notFound(MODELS.SONNET)).mockResolvedValueOnce({ id: "msg_4" });
    await createMessageHealing(client, { ...params, model: MODELS.SONNET });
    expect(create.mock.calls[3][0].model).toBe(MODELS.HAIKU_5_5);
  });

  it("gives up after one retry when the fallback is gone too", async () => {
    const second = notFound(MODELS.SONNET_4_6);
    create.mockRejectedValueOnce(notFound(MODELS.HAIKU)).mockRejectedValueOnce(second);
    await expect(createMessageHealing(client, baseParams)).rejects.toBe(second);
    expect(create).toHaveBeenCalledTimes(2);
  });

  it("rethrows for a model with no fallback", async () => {
    const err = notFound("claude-unknown");
    create.mockRejectedValueOnce(err);
    await expect(createMessageHealing(client, { ...baseParams, model: "claude-unknown" })).rejects.toBe(err);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("rethrows for a model id that is only a name every object inherits", async () => {
    for (const model of ["constructor", "toString", "__proto__"]) {
      create.mockReset();
      const err = notFound(model);
      create.mockRejectedValue(err);
      await expect(createMessageHealing(client, { ...baseParams, model })).rejects.toBe(err);
      expect(create).toHaveBeenCalledTimes(1);
    }
  });

  it("passes request options to both attempts, and none when there are none", async () => {
    const options = { timeout: 1234, maxRetries: 1 };
    create.mockRejectedValueOnce(notFound(MODELS.HAIKU)).mockResolvedValueOnce({ id: "msg_5" });
    await createMessageHealing(client, baseParams, options);
    expect(create.mock.calls[0][1]).toBe(options);
    expect(create.mock.calls[1][1]).toBe(options);

    create.mockResolvedValueOnce({ id: "msg_6" });
    await createMessageHealing(client, baseParams);
    expect(create.mock.calls[2]).toHaveLength(1);
  });

  it("does NOT heal non-model errors (auth/billing/rate-limit propagate)", async () => {
    const authErr = { status: 401, error: { error: { type: "authentication_error" } } };
    create.mockRejectedValueOnce(authErr);
    await expect(createMessageHealing(client, baseParams)).rejects.toBe(authErr);
    expect(create).toHaveBeenCalledTimes(1); // no retry
  });
});

describe("MODEL_FALLBACK", () => {
  it("gives every model a fallback that is a different, known model", () => {
    const ids = Object.values(MODELS) as string[];
    for (const id of ids) {
      expect(ids).toContain(MODEL_FALLBACK[id]);
      expect(MODEL_FALLBACK[id]).not.toBe(id);
    }
  });

  it("never crosses between the models that think by default and the ones that do not", () => {
    // A request built for one pair is a 400, or an unreadable answer, on the other.
    const current: string[] = [MODELS.SONNET, MODELS.HAIKU_5_5];
    for (const [from, to] of Object.entries(MODEL_FALLBACK)) {
      expect(current.includes(to)).toBe(current.includes(from));
    }
  });

  it("uses the models the product asks for", () => {
    expect(MODELS.SONNET).toBe("claude-sonnet-5-6");
    expect(MODELS.HAIKU_5_5).toBe("claude-haiku-5-5");
  });
});

describe("finalText", () => {
  const content = (blocks: unknown[]) => ({ content: blocks as Anthropic.ContentBlock[] });

  it("skips a leading thinking block and returns the text", () => {
    expect(finalText(content([
      { type: "thinking", thinking: "", signature: "sig" },
      { type: "text", text: "the answer" },
    ]))).toBe("the answer");
  });

  it("returns the last text block when there are several", () => {
    expect(finalText(content([{ type: "text", text: "first" }, { type: "text", text: "last" }]))).toBe("last");
  });

  it("returns null when there is no text block", () => {
    expect(finalText(content([]))).toBeNull();
    expect(finalText(content([{ type: "thinking", thinking: "", signature: "sig" }]))).toBeNull();
  });
});
