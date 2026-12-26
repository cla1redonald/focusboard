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
  // Made-up Slack ids for the owner and her workspace.
  const OWNER = "U0OWNER001";
  const TEAM = "T0TEAM0001";
  let fetchSpy: MockInstance;

  const action = (over: Record<string, unknown> = {}) => ({
    type: "message_action",
    team: { id: TEAM, domain: "studio" },
    channel: { id: "C1", name: "ops" },
    user: { id: OWNER, username: "me" },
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
    vi.stubEnv("SLACK_OWNER_USER_ID", OWNER);
    vi.stubEnv("SLACK_OWNER_TEAM_ID", TEAM);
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

  // A valid signature proves the request came from Slack, not who clicked.
  // Anyone in a workspace with the app can use the shortcut, so only the
  // owner's own Slack user, in her own workspace, may let a card be added
  // without review. Everyone else's message still goes to the inbox.
  describe("who may have a card added without review", () => {
    const allowed = async () => (await processCalls()).map((c) => c.allow_auto_add);

    it("the owner, in her workspace", async () => {
      await post(action());
      expect(await allowed()).toEqual([true]);
    });

    it.each<[string, Record<string, unknown>]>([
      ["another person in her workspace", { user: { id: "U0OTHER001", username: "someone" } }],
      ["her user id in another workspace", { team: { id: "T0OTHER001", domain: "elsewhere" } }],
      ["a request with no user id", { user: { username: "me" } }],
      ["a request with no workspace id", { team: { domain: "studio" } }],
      ["a request with no user or workspace at all", { user: undefined, team: undefined }],
      ["ids that are not text", { user: { id: [OWNER] }, team: { id: { toString: () => TEAM } } }],
    ])("not %s: the message is queued for review only", async (_who, over) => {
      const out = await post(action(over));
      expect(out.status).toBe(200);
      expect(queue()).toHaveLength(1);
      expect(queue()[0]).toMatchObject({ status: "pending", source: "slack" });
      expect(await allowed()).toEqual([false]);
    });

    it.each<[string, string | undefined, string | undefined]>([
      ["neither id is set", undefined, undefined],
      ["only the user id is set", OWNER, undefined],
      ["only the workspace id is set", undefined, TEAM],
      ["both are set but empty", "", ""],
      ["both are set to spaces", "  ", "  "],
    ])("nobody, when %s", async (_case, ownerId, teamId) => {
      if (ownerId === undefined) vi.stubEnv("SLACK_OWNER_USER_ID", undefined as unknown as string);
      else vi.stubEnv("SLACK_OWNER_USER_ID", ownerId);
      if (teamId === undefined) vi.stubEnv("SLACK_OWNER_TEAM_ID", undefined as unknown as string);
      else vi.stubEnv("SLACK_OWNER_TEAM_ID", teamId);

      await post(action());
      expect(queue()).toHaveLength(1);
      expect(await allowed()).toEqual([false]);
    });

    it("nobody, when the ids are not set and the request carries none either", async () => {
      vi.stubEnv("SLACK_OWNER_USER_ID", "");
      vi.stubEnv("SLACK_OWNER_TEAM_ID", "");
      await post(action({ user: { id: "", username: "me" }, team: { id: "", domain: "studio" } }));
      expect(await allowed()).toEqual([false]);
    });

    it("accepts the configured ids with stray spaces around them", async () => {
      vi.stubEnv("SLACK_OWNER_USER_ID", ` ${OWNER}\n`);
      vi.stubEnv("SLACK_OWNER_TEAM_ID", ` ${TEAM} `);
      await post(action());
      expect(await allowed()).toEqual([true]);
    });
  });

  // The replies about Slack being off, or a channel being ignored, describe
  // the owner's private settings. Slack shows the reply to whoever used the
  // shortcut, so anyone else gets one fixed line that says nothing about them.
  describe("what someone other than the owner is told", () => {
    const NEUTRAL = { response_type: "ephemeral", text: "Sent to FocusBoard." };
    const someoneElse = { user: { id: "U0OTHER001", username: "someone" } };
    const ignoreOps = { ignore: [{ id: "r1", source: "slack", kind: "channel", value: "ops" }] };

    it.each<[string, Row, string]>([
      ["Slack capture is on", {}, "pending"],
      ["Slack capture is switched off", { modes: { slack: "off" } }, "dismissed"],
      ["the channel is on her ignore list", ignoreOps, "dismissed"],
      ["Slack is set to Digest", { modes: { slack: "digest" } }, "ready"],
      ["Slack is set to Add when clear", { modes: { slack: "add" } }, "pending"],
    ])("the same one line when %s", async (_case, capture, stored) => {
      setCapture(capture);
      const out = await post(action(someoneElse));
      expect(out.status).toBe(200);
      expect(out.body).toEqual(NEUTRAL);
      // What is stored still follows her settings: only the reply changes.
      expect(queue().map((r) => r.status)).toEqual([stored]);
    });

    it("the same one line for a message that was already captured", async () => {
      await post(action());
      const out = await post(action(someoneElse));
      expect(out.body).toEqual(NEUTRAL);
      expect(queue()).toHaveLength(1);
    });

    it("the same one line for everyone while the owner ids are not set", async () => {
      vi.stubEnv("SLACK_OWNER_USER_ID", "");
      vi.stubEnv("SLACK_OWNER_TEAM_ID", "");
      setCapture(ignoreOps);
      expect((await post(action())).body).toEqual(NEUTRAL);
    });

    it("the owner is still told why a message was not added to the inbox", async () => {
      setCapture(ignoreOps);
      expect(String((await post(action())).body.text)).toContain("ignore list");
    });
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

  // From the review of pull request 98: an error answer from the processing
  // function was treated as success, and a repeat never tried again.
  it("tries the hand-off again when processing answers with an error", async () => {
    fetchSpy.mockImplementationOnce(async () => new Response("{}", { status: 500 }));
    await post(action());
    expect(await processCalls()).toHaveLength(2);
  });

  it("hands the message over again when she sends it again and the first copy is still unread", async () => {
    await post(action());
    queue()[0].created_at = new Date(Date.now() - 10 * 60_000).toISOString();
    await post(action());
    const calls = await processCalls();
    expect(queue()).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ capture_id: queue()[0].id, allow_auto_add: true });
  });

  it("keeps someone else's message review only when she sends it again", async () => {
    await post(action({ user: { id: "U0SOMEONE", username: "sam" } }));
    queue()[0].created_at = new Date(Date.now() - 10 * 60_000).toISOString();
    await post(action());
    expect((await processCalls()).map((c) => c.allow_auto_add)).toEqual([false, false]);
  });

  // From the security review of pull request 98.
  it("records that the owner's own message may be added, and nobody else's", async () => {
    await post(action());
    expect(queue()[0].raw_metadata).toMatchObject({ fb_may_add: true });
    await post(action({ user: { id: "U0OTHER001", username: "someone" }, message: { text: "Another one", ts: "2" } }));
    expect(queue()[1].raw_metadata).not.toHaveProperty("fb_may_add");
  });

  it("keeps a stored message with no record review only, even when the owner repeats it", async () => {
    await post(action());
    queue()[0].raw_metadata = { channel: "ops" };
    queue()[0].created_at = new Date(Date.now() - 10 * 60_000).toISOString();
    await post(action());
    expect((await processCalls()).map((c) => c.allow_auto_add)).toEqual([true, false]);
  });

  it("does not cut the reply through the words left for a secret", async () => {
    const key = ["sk", "ant", "z9y8x7w6v5u4t3s2r1q0p9o8"].join("-");
    const out = await post(action({ message: { text: `${"b".repeat(60)} ${key}`, ts: "1" } }));
    expect(String(out.body.text)).not.toContain("[rem");
    expect(JSON.stringify([out.body, queue()])).not.toContain("sk-");
  });

  it("treats a message of characters that cannot be stored as empty", async () => {
    const out = await post(action({ message: { text: "\u0000", ts: "1" } }));
    expect(out.body.text).toBe("Nothing to capture: the message had no text.");
    expect(queue()).toEqual([]);
  });

  it("tells her plainly when a message has no text", async () => {
    const out = await post(action({ message: { text: "   ", ts: "1" } }));
    expect(out.body.text).toBe("Nothing to capture: the message had no text.");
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
