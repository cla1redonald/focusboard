/**
 * Tests for the command bar routes (api/_lib/agent-route.ts) through the real Hono app,
 * the real agent loop, the real card routes and the real executor.
 *
 * Only the edges are fakes: the Anthropic client (a scripted `create`), the token lookup,
 * and Supabase, which is stood in for by a small in-memory cards table that applies
 * fb_add_card and fb_mutate_card the way the SQL does (version check included). So
 * "a retry does not add the card twice" is checked by counting rows, not by counting calls.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = { card_json: Record<string, unknown>; version: number };
const db = {
  cards: new Map<string, Row>(),
  writes: [] as string[],
  failNextMutation: false,
};
let tokenUser: { userId: string; scopes: string[]; tokenId: string } | null = null;
const modelCreate = vi.fn();

vi.mock("@anthropic-ai/sdk", () => ({
  default: class FakeAnthropic {
    messages = { create: (...args: unknown[]) => modelCreate(...args) };
  },
}));

vi.mock("./token.js", () => ({
  resolveApiToken: vi.fn(async () => tokenUser),
  hasScope: vi.fn((resolved: { scopes: string[] }, scope: string) => resolved.scopes.includes(scope)),
  SCOPES: {
    CAPTURE_READ: "capture:read", CAPTURE_WRITE: "capture:write", BOARD_READ: "board:read",
    FOCUS_READ: "focus:read", FOCUS_WRITE: "focus:write", CARD_WRITE: "card:write",
  },
  isPat: vi.fn((token: string | undefined) => typeof token === "string" && token.startsWith("fb_pat_")),
  isOAuthToken: vi.fn(() => false),
  resolveOAuthToken: vi.fn(async () => null),
  generateToken: vi.fn(() => ({ plaintext: "fb_pat_generated", hash: "hashed" })),
  hashToken: vi.fn((t: string) => t + "_hashed"),
  bearerToken: vi.fn((header: string | undefined | null) => (typeof header === "string" ? header.replace(/^Bearer\s+/i, "") : undefined)),
}));

vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));

const COLUMNS = [
  { id: "backlog", title: "Backlog", icon: "i", color: "c", wipLimit: null, isTerminal: false, order: 0 },
  { id: "doing", title: "Doing", icon: "i", color: "c", wipLimit: null, isTerminal: false, order: 1 },
  { id: "done", title: "Done", icon: "i", color: "c", wipLimit: null, isTerminal: true, order: 2 },
];
const STATE = { columns: COLUMNS, templates: [], settings: {}, tagCategories: [], tags: [{ id: "tag-1", name: "Urgent", color: "#fff", categoryId: "cat" }] };

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    from: (table: string) => ({
      select: () => ({
        eq: (_column: string, userId: string) => {
          const rows = async () => ({
            data: userId === "user-1" ? [...db.cards.entries()].map(([id, row]) => ({ id, card_json: structuredClone(row.card_json), version: row.version })) : [],
            error: null,
          });
          if (table === "cards") return rows();
          return { maybeSingle: async () => ({ data: userId === "user-1" ? { state: structuredClone(STATE) } : null, error: null }) };
        },
      }),
    }),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (fn === "fb_add_card") {
        const card = args.p_card as Record<string, unknown>;
        db.cards.set(card.id as string, { card_json: structuredClone(card), version: 1 });
        db.writes.push(`add ${card.title}`);
        return { data: card, error: null };
      }
      if (fn === "fb_mutate_card") {
        if (db.failNextMutation) {
          db.failNextMutation = false;
          return { data: null, error: { message: "connection reset" } };
        }
        const row = db.cards.get(args.p_card_id as string);
        if (!row || args.p_user !== "user-1") return { data: null, error: { message: "CARD_NOT_FOUND" } };
        if (args.p_expected_version !== null && args.p_expected_version !== row.version) return { data: null, error: { message: "STALE_STATE" } };
        if (args.p_move_to && args.p_move_to !== row.card_json.column) row.card_json.column = args.p_move_to;
        Object.assign(row.card_json, args.p_patch as object);
        row.version += 1;
        db.writes.push(`mutate ${args.p_card_id}`);
        return { data: structuredClone(row.card_json), error: null };
      }
      // The run-record and usage functions are not in this fake database: the routes are
      // given their stores directly below.
      return { data: null, error: { code: "PGRST202", message: `no function ${fn}` } };
    },
    auth: { getUser: async () => ({ data: { user: null }, error: { message: "no user" } }) },
  })),
}));

import { app } from "./hono-app.js";
import { agentRouteDeps } from "./agent-route.js";
import { MemoryRunStore, RUN_STALE_SECONDS, UNDO_STALE_SECONDS, mutateCardDirect, type AgentRunStore } from "./agent-runs.js";
import { loadBoard } from "./board.js";

// ── Helpers ───────────────────────────────────────────────────────────────────

const text = (value: string) => ({ type: "text", text: value });
const toolUse = (id: string, name: string, input: Record<string, unknown>) => ({ type: "tool_use", id, name, input });
const turn = (content: unknown[], stop_reason: string) => ({ content, stop_reason });
/** A model that adds one card and then says so. */
const addsOneCard = () =>
  modelCreate
    .mockResolvedValueOnce(turn([toolUse("t1", "add_card", { title: "Book the venue" })], "tool_use"))
    .mockResolvedValueOnce(turn([text("Added **Book the venue**.")], "end_turn"));
/** A model that would add the card again every time it is asked from the start. */
const addsACardWheneverAsked = () =>
  modelCreate.mockImplementation(async (params: { messages: unknown[] }) =>
    params.messages.length === 1
      ? turn([toolUse("t1", "add_card", { title: "Book the venue" })], "tool_use")
      : turn([text("Added it.")], "end_turn")
  );

type Body = {
  ok: boolean;
  data?: {
    summary: string; steps: { tool: string; ok: boolean; error?: string }[]; stoppedAtCap: boolean; outcome: string;
    changes: { cardId: string; title: string; kind: string; to?: string }[]; runId: string; undoable: boolean;
    undone?: { cardId: string; title: string }[]; skipped?: { cardId: string | null; title: string; reason: string }[];
    retryable?: boolean;
  };
  error?: { code: string; message: string; requestId?: string; hint?: string };
};

async function post(path: string, body: unknown, submissionId?: string) {
  const res = await app.fetch(new Request(`https://x.test/api${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer fb_pat_test", ...(submissionId ? { "Idempotency-Key": submissionId } : {}) },
    body: JSON.stringify(body),
  }));
  return { status: res.status, headers: res.headers, body: (await res.json()) as Body };
}
const runCommand = (instruction: string, submissionId?: string) => post("/ai/agent", { instruction }, submissionId);
const undo = (runId: string) => post("/ai/agent/undo", { runId });

/** What the browser sends as Idempotency-Key for one submission. */
const SUBMISSION = "0b9f6c1e-1111-4222-8333-444455556666";
const titles = () => [...db.cards.values()].filter((row) => !row.card_json.archivedAt).map((row) => row.card_json.title);
const seed = (id: string, over: Record<string, unknown> = {}, version = 1) =>
  db.cards.set(id, {
    card_json: { id, column: "backlog", swimlane: "work", title: `Card ${id}`, order: 1, createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z", ...over },
    version,
  });
const BOTH_SCOPES = ["board:read", "card:write"];

let clock: number;
let store: MemoryRunStore;
let consume: ReturnType<typeof vi.fn>;
const original = { ...agentRouteDeps };

beforeEach(() => {
  db.cards.clear();
  db.writes = [];
  db.failNextMutation = false;
  modelCreate.mockReset();
  tokenUser = { userId: "user-1", scopes: BOTH_SCOPES, tokenId: "t" };
  clock = Date.parse("2026-03-10T12:00:00Z");
  store = new MemoryRunStore(() => clock);
  consume = vi.fn(async () => ({ allowed: true, used: 1, limit: 100, resetAt: "2026-03-11T00:00:00.000Z", durable: true }));
  agentRouteDeps.store = store;
  agentRouteDeps.consumeAiCall = consume as never;
  agentRouteDeps.loadBoardFn = loadBoard;
  agentRouteDeps.mutate = mutateCardDirect;
  vi.stubEnv("ANTHROPIC_API_KEY", "placeholder");
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "placeholder");
});

afterEach(() => {
  Object.assign(agentRouteDeps, original);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// ── Running a command ─────────────────────────────────────────────────────────

describe("POST /api/ai/agent", () => {
  it("runs the instruction and reports each card that changed, with the run id for undo", async () => {
    addsOneCard();
    const res = await runCommand("add a card to book the venue", SUBMISSION);
    expect(res.status).toBe(200);
    const data = res.body.data!;
    expect(data).toMatchObject({ summary: "Added **Book the venue**.", stoppedAtCap: false, outcome: "done", runId: SUBMISSION, undoable: true });
    expect(data.changes).toEqual([{ cardId: expect.any(String), title: "Book the venue", kind: "added" }]);
    expect(db.cards.has(data.changes[0].cardId)).toBe(true);
    expect(titles()).toEqual(["Book the venue"]);
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
  });

  it("gives a run id even when the caller sent no key", async () => {
    addsOneCard();
    const res = await runCommand("add a card to book the venue");
    expect(res.body.data!.runId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each(["short", "has spaces in it", "x".repeat(129), "semi;colon;value"])("rejects the malformed key %j before anything runs", async (bad) => {
    const res = await runCommand("add a card", bad);
    expect(res.status).toBe(400);
    expect(res.body.error!.code).toBe("VALIDATION");
    expect(modelCreate).not.toHaveBeenCalled();
  });

  it("keeps the old validation: an instruction is required and at most 1000 characters", async () => {
    expect((await runCommand("   ", SUBMISSION)).status).toBe(400);
    expect((await runCommand("x".repeat(1001), SUBMISSION)).status).toBe(400);
    expect((await post("/ai/agent", "not an object", SUBMISSION)).status).toBe(400);
    expect(modelCreate).not.toHaveBeenCalled();
  });
});

// ── A retry of the same submission ────────────────────────────────────────────

describe("POST /api/ai/agent: a retry of the same submission is safe", () => {
  it("does not add the card twice when the same submission is sent again after it finished", async () => {
    addsACardWheneverAsked();
    const first = await runCommand("add a card to book the venue", SUBMISSION);
    const callsAfterFirst = modelCreate.mock.calls.length;
    const second = await runCommand("add a card to book the venue", SUBMISSION);

    expect(titles()).toEqual(["Book the venue"]);
    expect(db.writes).toEqual(["add Book the venue"]);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    // The replay cost nothing: no model call, nothing counted against the daily limit.
    expect(modelCreate.mock.calls.length).toBe(callsAfterFirst);
    expect(consume).toHaveBeenCalledTimes(1);
  });

  it("adds the card twice without a key: that is the old behaviour the key exists to stop", async () => {
    addsACardWheneverAsked();
    await runCommand("add a card to book the venue");
    await runCommand("add a card to book the venue");
    expect(titles()).toEqual(["Book the venue", "Book the venue"]);
  });

  it("answers 'still running' to a retry that arrives while the first request is working, and starts nothing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    modelCreate
      .mockImplementationOnce(async () => { await gate; return turn([toolUse("t1", "add_card", { title: "Book the venue" })], "tool_use"); })
      .mockResolvedValueOnce(turn([text("Added it.")], "end_turn"));

    const first = runCommand("add a card to book the venue", SUBMISSION);
    await vi.waitFor(() => expect(modelCreate).toHaveBeenCalledTimes(1));
    const retry = await runCommand("add a card to book the venue", SUBMISSION);
    expect(retry.status).toBe(409);
    expect(retry.body.error).toMatchObject({ code: "ALREADY_ACTIVE", message: "This command is still running. Try again in a moment." });
    expect(retry.headers.get("retry-after")).toBe("5");
    expect(modelCreate).toHaveBeenCalledTimes(1);

    release();
    expect((await first).status).toBe(200);
    expect(titles()).toEqual(["Book the venue"]);
    // Once it has finished, the same retry gets the result.
    expect((await runCommand("add a card to book the venue", SUBMISSION)).body.data!.changes).toHaveLength(1);
    expect(titles()).toEqual(["Book the venue"]);
  });

  it("stops a run that was taken for dead from making any further change", async () => {
    // The first request adds one card, then its next model call hangs for longer than a
    // run may go silent. The retry closes it. When the model finally answers and asks for
    // a second card, that card must not be created.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    modelCreate
      .mockResolvedValueOnce(turn([toolUse("t1", "add_card", { title: "First card" })], "tool_use"))
      .mockImplementationOnce(async () => { await gate; return turn([toolUse("t2", "add_card", { title: "Second card" })], "tool_use"); });

    const first = runCommand("add two cards", SUBMISSION);
    await vi.waitFor(() => expect(modelCreate).toHaveBeenCalledTimes(2));
    expect(titles()).toEqual(["First card"]);

    clock += (RUN_STALE_SECONDS + 1) * 1000;
    const retry = await runCommand("add two cards", SUBMISSION);
    expect(retry.status).toBe(200);
    expect(retry.body.data).toMatchObject({ outcome: "interrupted", stoppedAtCap: true, runId: SUBMISSION, undoable: true });
    expect(retry.body.data!.changes).toEqual([{ cardId: expect.any(String), title: "First card", kind: "added" }]);
    expect(modelCreate).toHaveBeenCalledTimes(2); // the retry called no model

    release();
    const late = await first;
    expect(late.body.data!.outcome).toBe("stopped");
    expect(titles()).toEqual(["First card"]);
    expect(db.writes).toEqual(["add First card"]);
    // Whoever asks again gets the same account of the run.
    expect((await runCommand("add two cards", SUBMISSION)).body.data!.outcome).toBe("interrupted");
  });

  it("refuses a key that was used for a different instruction", async () => {
    addsOneCard();
    await runCommand("add a card to book the venue", SUBMISSION);
    const res = await runCommand("move everything to done", SUBMISSION);
    expect(res.status).toBe(422);
    expect(res.body.error!.code).toBe("VALIDATION");
    expect(titles()).toEqual(["Book the venue"]);
  });

  it("keeps one user's key from replaying into another user's request", async () => {
    addsOneCard();
    await runCommand("add a card to book the venue", SUBMISSION);
    tokenUser = { userId: "user-2", scopes: BOTH_SCOPES, tokenId: "t2" };
    modelCreate.mockResolvedValueOnce(turn([text("You have no board.")], "end_turn"));
    const res = await runCommand("add a card to book the venue", SUBMISSION);
    expect(res.headers.get("idempotent-replayed")).toBeNull();
    expect(res.body.data!.summary).toBe("You have no board.");
  });

  it("replays a failure too, so a retry cannot turn one failed attempt into two runs", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    modelCreate.mockRejectedValueOnce(Object.assign(new Error("Overloaded"), { status: 529 }));
    const first = await runCommand("add a card", SUBMISSION);
    const second = await runCommand("add a card", SUBMISSION);
    expect(first.status).toBe(503);
    expect(second.status).toBe(503);
    expect(second.body).toEqual(first.body);
    expect(modelCreate).toHaveBeenCalledTimes(1);
  });

  it("runs nothing if the claim cannot be made", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const broken: AgentRunStore = {
      claim: async () => { throw new Error("database timeout at 10.1.2.3"); },
      append: (...args) => store.append(...args),
      finish: (...args) => store.finish(...args),
      abandon: (...args) => store.abandon(...args),
      beginUndo: (...args) => store.beginUndo(...args),
      finishUndo: (...args) => store.finishUndo(...args),
      releaseUndo: (...args) => store.releaseUndo(...args),
    };
    agentRouteDeps.store = broken;
    const res = await runCommand("add a card", SUBMISSION);
    expect(res.status).toBe(503);
    expect(res.body.error!.code).toBe("AI_UNAVAILABLE");
    expect(JSON.stringify(res.body)).not.toContain("10.1.2.3");
    expect(modelCreate).not.toHaveBeenCalled();
    expect(consume).not.toHaveBeenCalled();
  });
});

// ── The daily limit ───────────────────────────────────────────────────────────

describe("POST /api/ai/agent: the daily limit", () => {
  it("answers 429 with a plain message and calls no model", async () => {
    consume.mockResolvedValue({ allowed: false, used: 100, limit: 100, resetAt: "2099-01-01T00:00:00.000Z", durable: true });
    const res = await runCommand("add a card", SUBMISSION);
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({
      code: "RATE_LIMITED",
      message: "You have used all 100 AI requests for today. The limit resets at midnight UTC.",
    });
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(consume).toHaveBeenCalledWith("user-1");
    expect(modelCreate).not.toHaveBeenCalled();
    expect(titles()).toEqual([]);
  });

  it("does not keep the refusal against the key: the same submission runs once the limit allows", async () => {
    consume.mockResolvedValueOnce({ allowed: false, used: 100, limit: 100, resetAt: "2099-01-01T00:00:00.000Z", durable: true });
    const refused = await runCommand("add a card to book the venue", SUBMISSION);
    expect(refused.status).toBe(429);

    // Same key, after the limit has reset. A stored 429 would be replayed here for a week.
    addsOneCard();
    const res = await runCommand("add a card to book the venue", SUBMISSION);
    expect(res.status).toBe(200);
    expect(res.headers.get("idempotent-replayed")).toBeNull();
    expect(titles()).toEqual(["Book the venue"]);

    // And from here the key behaves as usual: one run, then replays.
    const again = await runCommand("add a card to book the venue", SUBMISSION);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(titles()).toEqual(["Book the venue"]);
  });

  it("answers a repeat of a refused submission with 429 and Retry-After while the limit still stands", async () => {
    consume.mockResolvedValue({ allowed: false, used: 100, limit: 100, resetAt: "2099-01-01T00:00:00.000Z", durable: true });
    await runCommand("add a card", SUBMISSION);
    const res = await runCommand("add a card", SUBMISSION);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(modelCreate).not.toHaveBeenCalled();
  });

  it("does not keep a failed limit check against the key: nothing ran, so the same submission runs next time", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    consume.mockRejectedValueOnce(new Error("boom"));
    const failed = await runCommand("add a card to book the venue", SUBMISSION);
    expect(failed.status).toBe(502);
    expect(modelCreate).not.toHaveBeenCalled();

    addsOneCard();
    const res = await runCommand("add a card to book the venue", SUBMISSION);
    expect(res.status).toBe(200);
    expect(titles()).toEqual(["Book the venue"]);
  });

  it("counts one request per run, however many model calls the run makes", async () => {
    modelCreate
      .mockResolvedValueOnce(turn([toolUse("t1", "list_cards", {})], "tool_use"))
      .mockResolvedValueOnce(turn([toolUse("t2", "add_card", { title: "One" })], "tool_use"))
      .mockResolvedValueOnce(turn([text("Done.")], "end_turn"));
    await runCommand("add a card", SUBMISSION);
    expect(modelCreate).toHaveBeenCalledTimes(3);
    expect(consume).toHaveBeenCalledTimes(1);
  });
});

// ── Errors ────────────────────────────────────────────────────────────────────

describe("POST /api/ai/agent: errors", () => {
  it("never sends the raw error to the browser: a generic message and a request id, with the detail in the log", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = Object.assign(new Error("401 authentication_error for org acme-internal via host 10.9.8.7"), { status: 401 });
    modelCreate.mockRejectedValue(raw);
    const res = await runCommand("add a card", SUBMISSION);
    expect(res.status).toBe(502);
    expect(res.body.error).toEqual({
      code: "AI_UNAVAILABLE",
      message: "The assistant could not complete this request.",
      requestId: expect.stringMatching(/^req_[0-9a-f]{16}$/),
    });
    expect(JSON.stringify(res.body)).not.toMatch(/authentication_error|acme-internal|10\.9\.8\.7/);
    expect(res.headers.get("x-request-id")).toBe(res.body.error!.requestId);
    expect(errorLog.mock.calls.some((args) => String(args[0]).includes(res.body.error!.requestId!) && args[1] === raw)).toBe(true);
  });

  it("says the assistant is busy when the model service is overloaded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    modelCreate.mockRejectedValue(Object.assign(new Error("Overloaded"), { status: 529 }));
    const res = await runCommand("add a card", SUBMISSION);
    expect(res.status).toBe(503);
    expect(res.body.error!.message).toBe("The assistant is busy right now. Try again in a minute.");
  });

  it("still reports the cards it changed when the model fails part way", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    modelCreate
      .mockResolvedValueOnce(turn([toolUse("t1", "add_card", { title: "Book the venue" })], "tool_use"))
      .mockRejectedValueOnce(Object.assign(new Error("internal detail"), { status: 500 }));
    const res = await runCommand("add two cards", SUBMISSION);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ outcome: "model_error", stoppedAtCap: true, undoable: true });
    expect(res.body.data!.changes).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toContain("internal detail");
  });

  it("answers 503 without naming the variable when the server has no model key", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const res = await runCommand("add a card", SUBMISSION);
    expect(res.status).toBe(503);
    expect(res.body.error!.code).toBe("AI_UNAVAILABLE");
    expect(res.body.error!.message).not.toMatch(/ANTHROPIC/);
  });

  it("still reports the cards it changed, with the run id, when the server itself fails part way", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    modelCreate
      .mockResolvedValueOnce(turn([toolUse("t1", "add_card", { title: "Book the venue" })], "tool_use"))
      // A reply this code cannot read: the agent loop throws after the card was added.
      .mockResolvedValueOnce({ content: null, stop_reason: "tool_use" });
    const res = await runCommand("add two cards", SUBMISSION);
    expect(titles()).toEqual(["Book the venue"]);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ outcome: "interrupted", stoppedAtCap: true, runId: SUBMISSION, undoable: true });
    expect(res.body.data!.changes).toEqual([expect.objectContaining({ title: "Book the venue", kind: "added" })]);
    // A retry gets the same reply, and Undo works from it.
    const again = await runCommand("add two cards", SUBMISSION);
    expect(again.body.data).toMatchObject({ runId: SUBMISSION, undoable: true });
    expect(modelCreate).toHaveBeenCalledTimes(2);
    expect((await undo(SUBMISSION)).body.data!.undone).toHaveLength(1);
    expect(titles()).toEqual([]);
  });

  it("replays a finished run even if the model key has gone since", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    addsOneCard();
    const first = await runCommand("add a card for the venue", SUBMISSION);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const again = await runCommand("add a card for the venue", SUBMISSION);
    expect(again.status).toBe(200);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(again.body).toEqual(first.body);
  });

  it("keeps no claim on an id it refused for want of a model key", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect((await runCommand("add a card", SUBMISSION)).status).toBe(503);
    expect(store.has("user-1", SUBMISSION)).toBe(false);
    expect(consume).not.toHaveBeenCalled();
    // With the key back, the same submission runs.
    vi.stubEnv("ANTHROPIC_API_KEY", "placeholder");
    addsOneCard();
    expect((await runCommand("add a card", SUBMISSION)).status).toBe(200);
    expect(titles()).toEqual(["Book the venue"]);
  });

  it("reports a refusal as an unfinished run with a plain reason", async () => {
    modelCreate.mockResolvedValue(turn([], "refusal"));
    const res = await runCommand("do something odd", SUBMISSION);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ outcome: "refused", stoppedAtCap: true, changes: [], undoable: false });
    expect(res.body.data!.summary).toMatch(/declined/);
  });
});

// ── Undo ──────────────────────────────────────────────────────────────────────

describe("POST /api/ai/agent/undo", () => {
  /** A run that adds a card, completes one, and retitles and re-dates another. */
  async function mixedRun() {
    seed("a", { title: "Write report", column: "doing" }, 3);
    seed("b", { title: "Old title", notes: "keep me", column: "backlog" }, 5);
    modelCreate
      .mockResolvedValueOnce(turn([
        toolUse("t1", "add_card", { title: "Book the venue" }),
        toolUse("t2", "done_card", { card_id: "a" }),
        toolUse("t3", "update_card", { card_id: "b", title: "New title", dueDate: "2026-04-01", tags: ["Urgent"] }),
      ], "tool_use"))
      .mockResolvedValueOnce(turn([text("Done.")], "end_turn"));
    const res = await runCommand("tidy the board", SUBMISSION);
    expect(res.body.data!.changes.map((c) => c.kind)).toEqual(["added", "completed", "updated"]);
    return res.body.data!;
  }

  it("puts everything back in one go: the added card is archived, the others get their old values", async () => {
    const data = await mixedRun();
    const addedId = data.changes[0].cardId;
    expect(db.cards.get("a")!.card_json).toMatchObject({ column: "done", completedAt: expect.any(String) });
    expect(db.cards.get("b")!.card_json).toMatchObject({ title: "New title", dueDate: "2026-04-01", tags: ["tag-1"] });

    const res = await undo(SUBMISSION);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ runId: SUBMISSION, summary: "Undid the changes to 3 cards.", skipped: [] });
    expect(res.body.data!.undone!.map((c) => c.title).sort()).toEqual(["Book the venue", "Old title", "Write report"]);

    // The added card is archived, not deleted.
    expect(db.cards.get(addedId)!.card_json.archivedAt).toEqual(expect.any(String));
    expect(db.cards.get("a")!.card_json).toMatchObject({ column: "doing", completedAt: null });
    expect(db.cards.get("b")!.card_json).toMatchObject({ title: "Old title", dueDate: null, tags: [], notes: "keep me" });
    expect(db.cards.size).toBe(3);
  });

  it("does nothing more when Undo is pressed twice", async () => {
    await mixedRun();
    const first = await undo(SUBMISSION);
    const writes = db.writes.length;
    const second = await undo(SUBMISSION);
    expect(second.body).toEqual(first.body);
    expect(second.headers.get("idempotent-replayed")).toBe("true");
    expect(db.writes.length).toBe(writes);
  });

  it("leaves alone a card that was edited after the run, and says so", async () => {
    await mixedRun();
    // Someone edits card b by hand after the run.
    const row = db.cards.get("b")!;
    row.card_json.title = "Edited by hand";
    row.version += 1;

    const res = await undo(SUBMISSION);
    expect(res.body.data!.skipped).toEqual([{ cardId: "b", title: "Old title", reason: "changed" }]);
    expect(res.body.data!.undone).toHaveLength(2);
    expect(res.body.data!.summary).toBe("Undid the changes to 2 cards. 1 card was left alone because it has changed since.");
    expect(db.cards.get("b")!.card_json).toMatchObject({ title: "Edited by hand", dueDate: "2026-04-01" });
  });

  it("cannot be used on another user's run, or to name cards directly", async () => {
    const data = await mixedRun();
    const writes = db.writes.length;
    tokenUser = { userId: "user-2", scopes: BOTH_SCOPES, tokenId: "t2" };
    const res = await post("/ai/agent/undo", { runId: SUBMISSION, cardIds: ["a", "b"], plan: [{ cardId: "a", archive: true }] });
    expect(res.status).toBe(404);
    expect(db.writes.length).toBe(writes);
    expect(db.cards.get(data.changes[0].cardId)!.card_json.archivedAt).toBeUndefined();
  });

  it("ignores cards named by the run's own user: only the run's journal decides", async () => {
    seed("z", { title: "Not in the run", column: "doing" }, 5);
    addsOneCard();
    await runCommand("add a card to book the venue", SUBMISSION);
    const res = await post("/ai/agent/undo", { runId: SUBMISSION, cardIds: ["z"], plan: [{ cardId: "z", archive: true }] });
    expect(res.body.data!.undone!.map((c) => c.title)).toEqual(["Book the venue"]);
    expect(db.cards.get("z")).toMatchObject({ version: 5, card_json: { title: "Not in the run", column: "doing" } });
  });

  it("does not let an undo that was taken over close the one that replaced it", async () => {
    await mixedRun();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    // The first undo stalls while it reads the board, for long enough to be taken for dead.
    let stalled = false;
    agentRouteDeps.loadBoardFn = async () => { stalled = true; await gate; throw new Error("Failed to load board"); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const slow = undo(SUBMISSION);
    await vi.waitFor(() => expect(stalled).toBe(true));
    clock += (UNDO_STALE_SECONDS + 1) * 1000;
    // Another press takes over. While it holds the undo, the first one fails and lets go.
    const second = await store.beginUndo("user-1", SUBMISSION);
    expect(second.outcome).toBe("claimed");
    release();
    expect((await slow).status).toBe(503);
    expect((await undo(SUBMISSION)).status).toBe(409);
  });

  it("answers 404 for a run that does not exist and 400 for a missing run id", async () => {
    expect((await undo("11111111-2222-4333-8444-555555555555")).status).toBe(404);
    expect((await post("/ai/agent/undo", {})).status).toBe(400);
  });

  it("needs both scopes, like the command itself", async () => {
    await mixedRun();
    tokenUser = { userId: "user-1", scopes: ["card:write"], tokenId: "t" };
    expect((await undo(SUBMISSION)).status).toBe(403);
    tokenUser = { userId: "user-1", scopes: ["board:read"], tokenId: "t" };
    expect((await undo(SUBMISSION)).status).toBe(403);
    expect(db.cards.get("a")!.card_json.column).toBe("done");
  });

  it("waits for a run that is still going", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    modelCreate.mockImplementationOnce(async () => { await gate; return turn([text("Nothing to do.")], "end_turn"); });
    const running = runCommand("tidy the board", SUBMISSION);
    await vi.waitFor(() => expect(modelCreate).toHaveBeenCalledTimes(1));
    const res = await undo(SUBMISSION);
    expect(res.status).toBe(409);
    expect(res.body.error!.code).toBe("ALREADY_ACTIVE");
    release();
    await running;
  });

  it("can undo what an interrupted run managed to do", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    modelCreate
      .mockResolvedValueOnce(turn([toolUse("t1", "add_card", { title: "First card" })], "tool_use"))
      .mockImplementationOnce(async () => { await gate; return turn([text("Done.")], "end_turn"); });
    const first = runCommand("add two cards", SUBMISSION);
    await vi.waitFor(() => expect(modelCreate).toHaveBeenCalledTimes(2));
    clock += (RUN_STALE_SECONDS + 1) * 1000;

    const res = await undo(SUBMISSION);
    expect(res.body.data!.undone).toEqual([{ cardId: expect.any(String), title: "First card" }]);
    expect(titles()).toEqual([]);
    release();
    await first;
    expect(titles()).toEqual([]);
  });

  it("reports a card it could not put back, without an error page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    seed("a", { title: "Write report", column: "doing" }, 3);
    modelCreate
      .mockResolvedValueOnce(turn([toolUse("t1", "move_card", { card_id: "a", column: "done" })], "tool_use"))
      .mockResolvedValueOnce(turn([text("Done.")], "end_turn"));
    await runCommand("finish the report", SUBMISSION);
    db.failNextMutation = true;
    const res = await undo(SUBMISSION);
    expect(res.status).toBe(200);
    expect(res.body.data!.skipped).toEqual([{ cardId: "a", title: "Write report", reason: "failed" }]);
    expect(db.cards.get("a")!.card_json.column).toBe("done");
  });

  it("can be pressed again after a card failed to go back: the second Undo puts it back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    seed("a", { title: "Write report", column: "doing" }, 3);
    modelCreate
      .mockResolvedValueOnce(turn([toolUse("t1", "move_card", { card_id: "a", column: "done" })], "tool_use"))
      .mockResolvedValueOnce(turn([text("Done.")], "end_turn"));
    await runCommand("finish the report", SUBMISSION);

    db.failNextMutation = true;
    const first = await undo(SUBMISSION);
    expect(first.body.data).toMatchObject({
      summary: "Nothing was undone. 1 card could not be put back. Try again.",
      retryable: true,
    });
    expect(db.cards.get("a")!.card_json.column).toBe("done");

    // The sentence says "Try again", so trying again has to work, straight away.
    const second = await undo(SUBMISSION);
    expect(second.status).toBe(200);
    expect(second.headers.get("idempotent-replayed")).toBeNull();
    expect(second.body.data).toMatchObject({ summary: "Undid the changes to 1 card.", skipped: [], retryable: false });
    expect(db.cards.get("a")!.card_json.column).toBe("doing");

    // Now it is done for good: a third press replays and writes nothing.
    const writes = db.writes.length;
    const third = await undo(SUBMISSION);
    expect(third.headers.get("idempotent-replayed")).toBe("true");
    expect(third.body).toEqual(second.body);
    expect(db.writes.length).toBe(writes);
  });

  it("on the second press writes only the card that failed, and reports all of them as put back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await mixedRun();
    db.failNextMutation = true; // the first card undo writes to
    const first = await undo(SUBMISSION);
    expect(first.body.data!.undone).toHaveLength(2);
    expect(first.body.data!.skipped!.map((s) => s.reason)).toEqual(["failed"]);
    expect(first.body.data!.retryable).toBe(true);

    const writes = db.writes.length;
    const second = await undo(SUBMISSION);
    // The two cards the first press put back are at a newer version now. They are back,
    // so they are reported as back, not as "changed since".
    expect(second.body.data).toMatchObject({ summary: "Undid the changes to 3 cards.", skipped: [], retryable: false });
    expect(db.writes.length).toBe(writes + 1);
    expect(db.cards.get("a")!.card_json).toMatchObject({ column: "doing", completedAt: null });
    expect(db.cards.get("b")!.card_json).toMatchObject({ title: "Old title", dueDate: null, tags: [] });
    expect(titles().sort()).toEqual(["Old title", "Write report"]);
  });

  it("can be pressed again at once when the board could not be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await mixedRun();
    agentRouteDeps.loadBoardFn = async () => { throw new Error("Failed to load board at 10.1.2.3"); };
    const first = await undo(SUBMISSION);
    expect(first.status).toBe(503);
    expect(JSON.stringify(first.body)).not.toContain("10.1.2.3");

    agentRouteDeps.loadBoardFn = loadBoard;
    const second = await undo(SUBMISSION);
    expect(second.status).toBe(200);
    expect(second.body.data!.summary).toBe("Undid the changes to 3 cards.");
  });

  it("keeps the undo open if it cannot be released, and never stores a half-done result as final", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    seed("a", { title: "Write report", column: "doing" }, 3);
    modelCreate
      .mockResolvedValueOnce(turn([toolUse("t1", "move_card", { card_id: "a", column: "done" })], "tool_use"))
      .mockResolvedValueOnce(turn([text("Done.")], "end_turn"));
    await runCommand("finish the report", SUBMISSION);
    const finishUndo = vi.spyOn(store, "finishUndo");
    vi.spyOn(store, "releaseUndo").mockRejectedValueOnce(new Error("database timeout"));
    db.failNextMutation = true;
    const first = await undo(SUBMISSION);
    expect(first.status).toBe(200);
    expect(first.body.data!.retryable).toBe(true);
    expect(finishUndo).not.toHaveBeenCalled();
    // The claim was not released, so it has to go stale first. Then Undo works.
    expect((await undo(SUBMISSION)).status).toBe(409);
    clock += (UNDO_STALE_SECONDS + 1) * 1000;
    const later = await undo(SUBMISSION);
    expect(later.body.data!.summary).toBe("Undid the changes to 1 card.");
    expect(db.cards.get("a")!.card_json.column).toBe("doing");
  });
});
