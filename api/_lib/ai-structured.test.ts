/**
 * Tests for the structured model call (api/_lib/ai-structured.ts) and the error mapping
 * (api/_lib/ai-errors.ts). The Anthropic client is a fake: nothing here uses the network.
 */

import { describe, expect, it, vi } from "vitest";
import { AI_ERROR_CODES, describeAiError, newRequestId } from "./ai-errors.js";
import { STRUCTURED_MAX_TOKENS, STRUCTURED_REQUEST_OPTIONS, callStructured, cleanString, isRecord } from "./ai-structured.js";
import { MODELS, type MessagesClient } from "./models.js";

const SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

const validate = (value: unknown) => (isRecord(value) && typeof value.answer === "string" ? { answer: value.answer } : null);

function clientReturning(message: unknown) {
  const create = vi.fn().mockResolvedValue(message);
  return { create, client: { messages: { create } } as unknown as MessagesClient };
}

const run = (client: MessagesClient) =>
  callStructured({ client, system: "Be brief.", prompt: "<task>\nSay hi\n</task>", schema: SCHEMA, validate });

const text = (value: string) => ({ type: "text", text: value });
const thinking = { type: "thinking", thinking: "", signature: "sig" };

describe("callStructured: the request", () => {
  it("asks Haiku 5.5 for JSON that follows the schema, with the instructions in the system prompt", async () => {
    const { client, create } = clientReturning({ stop_reason: "end_turn", content: [text('{"answer":"hi"}')] });
    await run(client);
    const [params, options] = create.mock.calls[0];
    expect(params.model).toBe(MODELS.HAIKU_5_5);
    expect(params.model).toBe("claude-haiku-5-5");
    expect(params.output_config).toEqual({ effort: "low", format: { type: "json_schema", schema: SCHEMA } });
    expect(params.system).toBe("Be brief.");
    expect(params.messages).toEqual([{ role: "user", content: "<task>\nSay hi\n</task>" }]);
    expect(params.max_tokens).toBe(STRUCTURED_MAX_TOKENS);
    // Removed in the current API version: sending any of them is a 400.
    expect(params).not.toHaveProperty("temperature");
    expect(params).not.toHaveProperty("thinking");
    expect(options).toEqual(STRUCTURED_REQUEST_OPTIONS);
  });

  it("gives the reply room for thinking as well as the answer", () => {
    expect(STRUCTURED_MAX_TOKENS).toBeGreaterThanOrEqual(2048);
  });
});

describe("callStructured: reading the reply", () => {
  it("returns the validated JSON", async () => {
    const { client } = clientReturning({ stop_reason: "end_turn", content: [text('{"answer":"hi"}')] });
    expect(await run(client)).toEqual({ ok: true, data: { answer: "hi" } });
  });

  it("finds the answer after a thinking block instead of reading the first block", async () => {
    const { client } = clientReturning({ stop_reason: "end_turn", content: [thinking, text('{"answer":"hi"}')] });
    expect(await run(client)).toEqual({ ok: true, data: { answer: "hi" } });
  });

  it.each([
    ["a refusal", { stop_reason: "refusal", content: [] }, "refusal"],
    ["a refusal that still carries text", { stop_reason: "refusal", content: [text('{"answer":"no"}')] }, "refusal"],
    ["a reply cut off at the token limit", { stop_reason: "max_tokens", content: [text('{"answer":"hi')] }, "truncated"],
    ["a full context window", { stop_reason: "model_context_window_exceeded", content: [] }, "truncated"],
    ["a schema failure", { stop_reason: "schema_enforcement_failed", content: [text('{"answer":"hi"}')] }, "unexpected_stop"],
    ["a stop reason nobody has seen yet", { stop_reason: "something_new", content: [text('{"answer":"hi"}')] }, "unexpected_stop"],
    ["no stop reason", { stop_reason: null, content: [text('{"answer":"hi"}')] }, "unexpected_stop"],
    ["no content", { stop_reason: "end_turn", content: [] }, "empty"],
    ["only a thinking block", { stop_reason: "end_turn", content: [thinking] }, "empty"],
    ["blank text", { stop_reason: "end_turn", content: [text("  \n")] }, "empty"],
    ["text that is not JSON", { stop_reason: "end_turn", content: [text("Sure! Here you go")] }, "invalid"],
    ["JSON of the wrong shape", { stop_reason: "end_turn", content: [text('{"other":1}')] }, "invalid"],
  ])("reports %s as a value and does not throw", async (_name, message, reason) => {
    const { client } = clientReturning(message);
    const result = await run(client);
    expect(result).toEqual({ ok: false, reason, stopReason: message.stop_reason });
  });

  it("lets a failed API call throw, for the route to map", async () => {
    const err = Object.assign(new Error("overloaded"), { status: 529 });
    const client = { messages: { create: vi.fn().mockRejectedValue(err) } } as unknown as MessagesClient;
    await expect(run(client)).rejects.toBe(err);
  });
});

describe("cleanString", () => {
  it("trims, cuts to the limit and rejects blanks and non-strings", () => {
    expect(cleanString("  hello  ", 10)).toBe("hello");
    expect(cleanString("abcdef", 3)).toBe("abc");
    // Never half an emoji: the database refuses a card that holds one.
    expect(cleanString("a\u{1F600}", 2)).toBe("a");
    expect(cleanString("a\u{1F600}b", 3)).toBe("a\u{1F600}");
    expect(cleanString("   ", 10)).toBeNull();
    expect(cleanString(42, 10)).toBeNull();
    expect(cleanString(null, 10)).toBeNull();
  });
});

describe("describeAiError", () => {
  it.each([
    [{ status: 429 }, 503, AI_ERROR_CODES.BUSY],
    [{ status: 529 }, 503, AI_ERROR_CODES.BUSY],
    [{ name: "APIConnectionTimeoutError" }, 504, AI_ERROR_CODES.TIMEOUT],
    [{ name: "TimeoutError" }, 504, AI_ERROR_CODES.TIMEOUT],
    [{ status: 401, message: "invalid x-api-key sk-ant-secret" }, 502, AI_ERROR_CODES.FAILED],
    [new Error("connect ECONNREFUSED 10.0.0.1"), 502, AI_ERROR_CODES.FAILED],
    [undefined, 502, AI_ERROR_CODES.FAILED],
    ["a string", 502, AI_ERROR_CODES.FAILED],
  ])("maps %o to a fixed failure", (err, status, code) => {
    const failure = describeAiError(err);
    expect(failure.status).toBe(status);
    expect(failure.code).toBe(code);
    // Nothing from the error reaches the message.
    expect(failure.message).not.toMatch(/sk-ant|ECONNREFUSED|x-api-key/);
  });
});

describe("newRequestId", () => {
  it("makes a different id each time", () => {
    const a = newRequestId();
    expect(a).toMatch(/^req_[0-9a-f]{16}$/);
    expect(newRequestId()).not.toBe(a);
  });
});
