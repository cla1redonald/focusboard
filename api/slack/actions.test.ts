/**
 * Tests for the Slack message-action signature verification — the security
 * boundary of the "right-click → Add to FocusBoard" endpoint. The endpoint
 * trusts Slack's HMAC over the raw body; if this is wrong, anyone could post
 * captures. (The capture insert itself mirrors the proven /api/capture path.)
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import { createHmac } from "crypto";
import { Readable } from "stream";
import type { VercelRequest, VercelResponse } from "@vercel/node";
import { FakeDb, type Row } from "../../src/app/memoryDb";
import handler, { verifySlack } from "./actions.js";

let db: FakeDb;
vi.mock("@supabase/supabase-js", () => ({ createClient: () => db.client() }));
vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));

const SECRET = "test-signing-secret";
const now = () => Math.floor(Date.now() / 1000);

function sign(body: string, ts: number, secret = SECRET): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;
}

describe("verifySlack", () => {
  const body = "payload=%7B%22type%22%3A%22message_action%22%7D";

  it("accepts a correctly-signed, fresh request", () => {
    const ts = now();
    expect(verifySlack(body, sign(body, ts), String(ts), SECRET)).toBe(true);
  });

  it("rejects a wrong signature", () => {
    const ts = now();
    expect(verifySlack(body, sign(body, ts, "wrong-secret"), String(ts), SECRET)).toBe(false);
  });

  it("rejects a tampered body (signature no longer matches)", () => {
    const ts = now();
    const sig = sign(body, ts);
    expect(verifySlack(body + "&injected=1", sig, String(ts), SECRET)).toBe(false);
  });

  it("rejects a stale timestamp (replay protection, >5 min)", () => {
    const ts = now() - 600;
    expect(verifySlack(body, sign(body, ts), String(ts), SECRET)).toBe(false);
  });

  it("rejects a future timestamp beyond the window", () => {
    const ts = now() + 600;
    expect(verifySlack(body, sign(body, ts), String(ts), SECRET)).toBe(false);
  });

  it("rejects missing signature or timestamp", () => {
    const ts = now();
    expect(verifySlack(body, undefined, String(ts), SECRET)).toBe(false);
    expect(verifySlack(body, sign(body, ts), undefined, SECRET)).toBe(false);
  });

  it("rejects a non-numeric timestamp", () => {
    expect(verifySlack(body, sign(body, now()), "not-a-number", SECRET)).toBe(false);
  });
});

// What a signed message action becomes. The handler shares the intake rules
// with every other inbound route, so it follows her setting for Slack.
describe("Slack message action", () => {
  const USER = "11111111-1111-4111-8111-111111111111";
  const HOST = "focusboard.roami.help";
  let fetchSpy: MockInstance;

  const action = (over: Record<string, unknown> = {}) => ({
    type: "message_action",
    team: { domain: "studio" },
    channel: { id: "C1", name: "ops" },
    user: { username: "me" },
    message: { text: "Send the agenda to the venue", ts: "1700000000.000100", permalink: "https://chat.example/p/1" },
    ...over,
  });

  async function post(payload: unknown, opts: { secret?: string; host?: string } = {}) {
    const raw = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const ts = now();
    const req = Object.assign(Readable.from([Buffer.from(raw)]), {
      method: "POST",
      headers: {
        host: opts.host ?? HOST,
        "x-slack-signature": sign(raw, ts, opts.secret ?? SECRET),
        "x-slack-request-timestamp": String(ts),
      },
    });
    const out: { status: number; body: Row } = { status: 0, body: {} };
    const res = {
      status(code: number) {
        out.status = code;
        return res;
      },
      json(body: Row) {
        out.body = body;
        return res;
      },
    };
    await handler(req as unknown as VercelRequest, res as unknown as VercelResponse);
    return out;
  }

  async function processCalls(): Promise<Row[]> {
    const { waitUntil } = await import("@vercel/functions");
    for (const call of (vi.mocked(waitUntil) as MockInstance).mock.calls) await call[0];
    return fetchSpy.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body));
  }

  const queue = () => db.rows("capture_queue");
  const setCapture = (capture: Row) => {
    db.tables.app_state = [{ user_id: USER, state: { settings: { capture } } }];
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("SLACK_SIGNING_SECRET", SECRET);
    vi.stubEnv("FOCUSBOARD_USER_ID", USER);
    vi.stubEnv("SUPABASE_URL", "http://localhost");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "placeholder");
    vi.stubEnv("CAPTURE_INTERNAL_SECRET", "placeholder-internal");
    db = new FakeDb();
    db.uniques.capture_queue = [["user_id", "idempotency_key"]];
    db.seed("app_state", [{ user_id: USER, state: { settings: {} } }]);
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("queues the message for review, with where it came from, and hands it to processing", async () => {
    const out = await post(action());
    expect(out.status).toBe(200);
    expect(String(out.body.text)).toContain("Captured to FocusBoard");
    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({
      user_id: USER,
      status: "pending",
      source: "slack",
      raw_content: "Send the agenda to the venue",
      raw_metadata: { channel: "ops", from: "me", permalink: "https://chat.example/p/1" },
    });
    const calls = await processCalls();
    expect(calls).toEqual([
      { capture_id: queue()[0].id, user_id: USER, internal_secret: "placeholder-internal", allow_auto_add: true },
    ]);
    expect(String(fetchSpy.mock.calls[0][0])).toBe(`https://${HOST}/api/capture/process`);
  });

  it("stores nothing for a request signed with the wrong secret", async () => {
    const out = await post(action(), { secret: "wrong-secret" });
    expect(out.status).toBe(401);
    expect(queue()).toEqual([]);
    expect(await processCalls()).toEqual([]);
  });

  it("inserts the same message once and processes it once", async () => {
    await post(action());
    const again = await post(action());
    expect(again.status).toBe(200);
    expect(queue()).toHaveLength(1);
    expect(await processCalls()).toHaveLength(1);
  });

  it("does not call processing from an address that is not FocusBoard's own", async () => {
    const out = await post(action(), { host: "evil.example" });
    expect(out.status).toBe(200);
    expect(queue()).toHaveLength(1);
    expect(await processCalls()).toEqual([]);
  });

  it("stores the message out of sight when Slack is off, and tells her", async () => {
    setCapture({ modes: { slack: "off" } });
    const out = await post(action());
    expect(String(out.body.text)).toContain("switched off");
    expect(queue()[0].status).toBe("dismissed");
    expect(await processCalls()).toEqual([]);
  });

  it("takes a message she sends again after turning Slack back on", async () => {
    setCapture({ modes: { slack: "off" } });
    await post(action());
    expect(queue().map((r) => r.status)).toEqual(["dismissed"]);

    setCapture({ modes: {} });
    const out = await post(action());
    expect(String(out.body.text)).toContain("Captured to FocusBoard");
    expect(queue().map((r) => r.status)).toEqual(["dismissed", "pending"]);
    expect(await processCalls()).toHaveLength(1);

    // And only once from here on.
    await post(action());
    expect(queue()).toHaveLength(2);
    expect(await processCalls()).toHaveLength(1);
  });

  it("takes a message she sends again after removing the channel from her ignore list", async () => {
    setCapture({ ignore: [{ id: "r1", source: "slack", kind: "channel", value: "ops" }] });
    await post(action());
    setCapture({ ignore: [] });
    await post(action());
    expect(queue().map((r) => r.status)).toEqual(["dismissed", "pending"]);
  });

  it("ignores a channel on her ignore list, and only that channel", async () => {
    setCapture({ ignore: [{ id: "r1", source: "slack", kind: "channel", value: "ops" }] });
    const out = await post(action());
    expect(String(out.body.text)).toContain("ignore list");
    expect(queue()[0].status).toBe("dismissed");

    await post(action({ channel: { id: "C2", name: "planning" } }));
    expect(queue()[1].status).toBe("pending");
    expect(await processCalls()).toHaveLength(1);
  });

  it("rolls the message into the digest, with no model call, when Slack is set to Digest", async () => {
    setCapture({ modes: { slack: "digest" } });
    await post(action());
    expect(queue()[0].status).toBe("ready");
    expect((queue()[0].raw_metadata as Row).fb_mode).toBe("digest");
    expect(await processCalls()).toEqual([]);
  });

  it("never writes to the board", async () => {
    setCapture({ modes: { slack: "add" } });
    await post(action());
    expect(db.rpcCalls).toEqual([]);
    expect(db.log.filter((e) => e.table === "cards")).toEqual([]);
  });

  it("acknowledges other interaction types and empty messages without storing anything", async () => {
    expect((await post({ type: "block_actions" })).status).toBe(200);
    expect((await post(action({ message: { text: "   ", ts: "1" } }))).status).toBe(200);
    expect(queue()).toEqual([]);
  });
});
