/**
 * The older "add this title" webhook. It used to create a card with no review.
 * It now follows the Shortcut source's mode, and review is the default.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { FakeDb, type Row } from "../../src/app/memoryDb";
import handler from "./add-card";

const USER = "11111111-1111-4111-8111-111111111111";
const HOOK = ["hook", "value", "for", "tests"].join("-");

let db: FakeDb;

vi.mock("@supabase/supabase-js", () => ({ createClient: () => db.client() }));

function call(body: Record<string, unknown> | undefined, method = "POST") {
  const out: { status: number; body: Row } = { status: 0, body: {} };
  const res = {
    setHeader: () => res,
    status(code: number) {
      out.status = code;
      return res;
    },
    json(payload: Row) {
      out.body = payload;
      return res;
    },
    end: () => res,
  };
  const req = { method, headers: {}, body };
  return handler(req as unknown as VercelRequest, res as unknown as VercelResponse).then(() => out);
}

function setMode(mode: string, extra: Record<string, unknown> = {}) {
  db.tables.app_state = [{
    user_id: USER,
    state: {
      columns: [
        { id: "backlog", order: 0 },
        { id: "doing", order: 1 },
        { id: "done", order: 2, isTerminal: true },
      ],
      settings: { capture: { modes: { shortcut: mode }, ...extra } },
    },
  }];
}

const queue = () => db.rows("capture_queue");

beforeEach(() => {
  vi.stubEnv("SUPABASE_URL", "http://localhost");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "placeholder");
  vi.stubEnv("WEBHOOK_SECRET", HOOK);
  vi.stubEnv("FOCUSBOARD_USER_ID", USER);
  db = new FakeDb();
  db.rpc.fb_add_card = (args, d) => {
    d.rows("cards").push({ user_id: args.p_user, id: (args.p_card as Row).id, card_json: args.p_card });
    return { data: null };
  };
  db.seed("app_state", [{ user_id: USER, state: { columns: [{ id: "backlog", order: 0 }], settings: {} } }]);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("POST /api/webhook/add-card", () => {
  it("sends the title to the inbox for review by default, and creates no card", async () => {
    const out = await call({ title: "  Order the   name badges ", secret: HOOK, source: "Shortcut", swimlane: "personal", column: "doing" });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ success: true, queued: true, captureId: queue()[0].id });
    expect(out.body).not.toHaveProperty("cardId");
    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({
      user_id: USER,
      status: "ready",
      source: "shortcut",
      raw_content: "Order the name badges",
      raw_metadata: { via: "Shortcut" },
    });
    expect(queue()[0].parsed_cards).toEqual([
      { id: "s1", title: "Order the name badges", confidence: 0, parsed: false, swimlane: "personal", suggestedColumn: "doing" },
    ]);
    expect(db.rpcCalls).toEqual([]);
    expect(db.rows("cards")).toEqual([]);
  });

  it("creates the card at once only when she set Shortcut to Add when clear", async () => {
    setMode("add");
    const out = await call({ title: "Order the name badges", secret: HOOK, column: "doing" });
    expect(out.body).toMatchObject({ success: true, queued: false });
    expect(db.rpcCalls).toHaveLength(1);
    const card = db.rpcCalls[0].args.p_card as Row;
    expect(card).toMatchObject({ title: "Order the name badges", column: "doing", swimlane: "work" });
    expect(out.body.cardId).toBe(card.id);
    expect(queue()).toEqual([]);
  });

  it("falls back to the default column when the board has no such column", async () => {
    setMode("add");
    await call({ title: "Order the name badges", secret: HOOK, column: "nowhere" });
    expect((db.rpcCalls[0].args.p_card as Row).column).toBe("backlog");
  });

  it("stores it out of sight when Shortcut is off, and says so", async () => {
    setMode("off");
    const out = await call({ title: "Order the name badges", secret: HOOK });
    expect(out.body).toMatchObject({ success: true, queued: false, skipped: "source_off" });
    expect(queue()[0].status).toBe("dismissed");
    expect(db.rpcCalls).toEqual([]);
  });

  it("puts it in the daily digest when Shortcut is set to Digest", async () => {
    setMode("digest");
    const out = await call({ title: "Order the name badges", secret: HOOK });
    expect(out.body).toMatchObject({ success: true, queued: true });
    expect(queue()[0].status).toBe("ready");
    expect((queue()[0].raw_metadata as Row).fb_mode).toBe("digest");
    expect(db.rpcCalls).toEqual([]);
  });

  it("removes a secret from the title before storing it", async () => {
    const key = ["sk", "ant", "z9y8x7w6v5u4t3s2r1q0p9o8"].join("-");
    await call({ title: `Rotate ${key}`, secret: HOOK });
    expect(JSON.stringify(queue())).not.toContain(key);
  });

  // Found in live testing: the "source" label went onto the card as it was sent.
  it("removes a secret from the source label too, in both paths", async () => {
    const key = ["sk", "ant", "z9y8x7w6v5u4t3s2r1q0p9o8"].join("-");
    await call({ title: "Rotate the key", source: `Shortcut ${key}`, secret: HOOK });
    setMode("add");
    await call({ title: "Rotate the other key", source: `Shortcut ${key}`, secret: HOOK });
    expect(db.rows("cards")).toHaveLength(1);
    expect(JSON.stringify(queue())).not.toContain(key);
    expect(JSON.stringify(db.rows("cards"))).not.toContain(key);
  });

  it("cuts a long title between characters, and stores no NUL", async () => {
    setMode("add");
    await call({ title: "ab" + "\u{1F600}".repeat(400) + "\u0000", secret: HOOK });
    const title = (db.rows("cards")[0].card_json as { title: string }).title;
    expect(() => encodeURIComponent(title)).not.toThrow();
    expect(title).not.toContain("\u0000");
  });

  it.each([
    ["a wrong secret", { title: "x", secret: "nope" }],
    ["a secret of the right length but wrong value", { title: "x", secret: "x".repeat(HOOK.length) }],
    ["no secret", { title: "x" }],
    ["a secret that is not a string", { title: "x", secret: { length: HOOK.length } }],
    ["no body", undefined],
  ])("rejects %s and stores nothing", async (_name, body) => {
    const out = await call(body as Record<string, unknown> | undefined);
    expect(out.status).toBe(401);
    expect(queue()).toEqual([]);
    expect(db.rpcCalls).toEqual([]);
  });

  describe("the secret", () => {
    const wrong: [string, unknown][] = [
      ["one shorter than the real one (a prefix of it)", HOOK.slice(0, -1)],
      ["the first character only", HOOK.slice(0, 1)],
      ["one longer than the real one", `${HOOK}x`],
      ["the right length with one character changed", `${HOOK.slice(0, -1)}X`],
      ["the right length in other characters", "\u00e9".repeat(HOOK.length)],
      ["an empty string", ""],
      ["a number", 12345],
      ["a list holding the real one", [HOOK]],
      ["an object", { secret: HOOK }],
      ["true", true],
    ];

    it.each(wrong)("rejects %s, and stores nothing", async (_name, secret) => {
      setMode("add");
      const out = await call({ title: "Order the name badges", secret });
      expect(out.status).toBe(401);
      expect(out.body).toEqual({ error: "Invalid secret" });
      expect(queue()).toEqual([]);
      expect(db.rows("cards")).toEqual([]);
      // Rejected before the database is touched at all.
      expect(db.log).toEqual([]);
      expect(db.rpcCalls).toEqual([]);
    });

    it("rejects a request with no secret or no body", async () => {
      expect((await call({ title: "Order the name badges" })).status).toBe(401);
      expect((await call(undefined)).status).toBe(401);
      expect(db.log).toEqual([]);
    });

    it("refuses everything when no secret is configured, even an empty one", async () => {
      vi.stubEnv("WEBHOOK_SECRET", "");
      expect((await call({ title: "Order the name badges", secret: "" })).status).toBe(500);
      expect((await call({ title: "Order the name badges" })).status).toBe(500);
      expect(db.log).toEqual([]);
    });
  });

  it("rejects a missing or non-text title", async () => {
    expect((await call({ secret: HOOK, title: "   " })).status).toBe(400);
    expect((await call({ secret: HOOK, title: 42 })).status).toBe(400);
    expect(queue()).toEqual([]);
  });

  it("rejects other methods", async () => {
    expect((await call({ title: "x", secret: HOOK }, "GET")).status).toBe(405);
  });

  it("reports a failed save instead of claiming success", async () => {
    db.failOnce("capture_queue", "insert");
    const out = await call({ title: "Order the name badges", secret: HOOK });
    expect(out.status).toBe(500);
    expect(out.body).not.toHaveProperty("success");
  });
});

// From the security review of pull request 98: the title was cut to 500 before
// secrets were removed, so half a key no longer looked like one and was stored.
describe("a secret that lies across the length limit", () => {
  const key = ["sk", "ant", "z9y8x7w6v5u4t3s2r1q0p9o8"].join("-");

  it.each(["review", "digest", "off", "add"])("is not stored in part, or sent back, when Shortcut is on %s", async (mode) => {
    setMode(mode);
    for (const at of [470, 480, 490, 495]) {
      const out = await call({ title: `${"b".repeat(at)} ${key}`, source: `${"c".repeat(at - 425)} ${key}`, column: key, secret: HOOK });
      expect(out.status).toBe(200);
      expect(JSON.stringify(out.body)).not.toContain("sk-");
    }
    const stored = JSON.stringify([queue(), db.rows("cards")]);
    expect(stored).not.toContain("sk-");
    // The note is whole or absent, never cut short.
    expect(stored.replaceAll("[removed: looked like a secret]", "")).not.toContain("[rem");
  });

  it("keeps an ordinary long title up to the limit", async () => {
    await call({ title: "b".repeat(900), secret: HOOK });
    expect(queue()[0].raw_content).toBe("b".repeat(500));
  });

  // The webhook never leaves a capture waiting for the model, so nothing here
  // can be handed to processing by a repeat, and no permission is recorded.
  it.each(["review", "digest", "off", "add"])("leaves nothing waiting for the model on %s", async (mode) => {
    setMode(mode);
    await call({ title: "Order the name badges", secret: HOOK });
    expect(queue().filter((r) => r.status === "pending" || r.status === "processing")).toEqual([]);
    expect(JSON.stringify(queue())).not.toContain("fb_may_add");
  });
});
