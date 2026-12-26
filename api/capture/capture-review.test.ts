/**
 * The capture routes against an in-memory database: what a capture becomes
 * under each source mode, exact repeats, the inbox listing, and batches.
 * (Auth, rate limits and the hand-rolled chain behaviour stay covered by
 * capture-pat.test.ts and capture-address.test.ts.)
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import { FakeDb, type Row } from "../../src/app/memoryDb";
import { app } from "../_lib/hono-app.js";

const USER = "11111111-1111-4111-8111-111111111111";
const HOOK = ["hook", "value", "for", "tests"].join("-");
const HOST = "focusboard.roami.help";
const PAT = "Bearer fb_pat_" + "t".repeat(12);

let db: FakeDb;
let signedIn = false;
let patScopes: string[] = ["capture:read", "capture:write"];

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({
    ...db.client(),
    auth: {
      getUser: async () =>
        signedIn
          ? { data: { user: { id: "11111111-1111-4111-8111-111111111111" } }, error: null }
          : { data: { user: null }, error: { message: "no session" } },
    },
  }),
}));
vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));
vi.mock("../_lib/token.js", () => {
  const bearer = (h: string | undefined | null) => {
    if (typeof h !== "string") return undefined;
    const stripped = h.replace(/^Bearer\s+/i, "");
    return stripped === h ? undefined : stripped;
  };
  const isPat = (t: string | undefined | null) => typeof t === "string" && t.startsWith("fb_pat_");
  const isOAuthToken = (t: string | undefined | null) => typeof t === "string" && t.startsWith("fb_oat_");
  return {
    resolveApiToken: vi.fn(async (h: string | undefined | null) =>
      isPat(bearer(h)) ? { userId: "11111111-1111-4111-8111-111111111111", scopes: patScopes, tokenId: "t1" } : null
    ),
    resolveOAuthToken: vi.fn(async () => null),
    hasScope: vi.fn((r: { scopes: string[] }, s: string) => r.scopes.includes(s)),
    SCOPES: { CAPTURE_READ: "capture:read", CAPTURE_WRITE: "capture:write", CARD_WRITE: "card:write" },
    isPat: vi.fn(isPat),
    isOAuthToken: vi.fn(isOAuthToken),
    generateToken: vi.fn(),
    hashToken: vi.fn(),
    bearerToken: vi.fn(bearer),
  };
});

let fetchSpy: MockInstance;

function setCapture(capture: Record<string, unknown>) {
  db.tables.app_state = [{ user_id: USER, state: { columns: [], settings: { capture } } }];
}

async function post(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await app.request("/api/capture", {
    method: "POST",
    headers: { "Content-Type": "application/json", Host: HOST, ...headers },
    body: JSON.stringify({ secret: HOOK, ...body }),
  });
  return { status: res.status, body: (await res.json()) as { ok: boolean; data: Record<string, unknown> } };
}

async function get(query = "") {
  const res = await app.request(`/api/capture${query}`, { method: "GET", headers: { Authorization: PAT } });
  return { status: res.status, body: (await res.json()) as { ok: boolean; data: { items: Row[]; total: number; has_more: boolean } } };
}

/** The bodies sent to the processing function, once the deferred calls have run. */
async function processCalls(): Promise<Record<string, unknown>[]> {
  const { waitUntil } = await import("@vercel/functions");
  for (const call of (vi.mocked(waitUntil) as MockInstance).mock.calls) await call[0];
  return fetchSpy.mock.calls.map((c) => JSON.parse((c[1] as { body: string }).body));
}

const queue = () => db.rows("capture_queue");

beforeEach(() => {
  vi.clearAllMocks();
  signedIn = false;
  patScopes = ["capture:read", "capture:write"];
  vi.stubEnv("SUPABASE_URL", "http://localhost");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "placeholder");
  vi.stubEnv("WEBHOOK_SECRET", HOOK);
  vi.stubEnv("FOCUSBOARD_USER_ID", USER);
  vi.stubEnv("CAPTURE_INTERNAL_SECRET", "placeholder-internal");
  db = new FakeDb();
  db.uniques.capture_queue = [["user_id", "idempotency_key"]];
  db.seed("app_state", [{ user_id: USER, state: { columns: [], settings: {} } }]);
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 200 }));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("POST /api/capture: what a capture becomes", () => {
  it("goes to review by default: stored pending and handed to the model", async () => {
    const { body } = await post({ content: "Send the agenda", source: "email", metadata: { from: "dana@studio.example" } });
    expect(body.data).toMatchObject({ source: "email", status: "queued" });
    expect(queue()).toHaveLength(1);
    expect(queue()[0]).toMatchObject({ status: "pending", source: "email", raw_content: "Send the agenda" });
    const calls = await processCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ capture_id: queue()[0].id, user_id: USER, allow_auto_add: true });
  });

  it("never lets an agent token allow adding, whatever the source is set to", async () => {
    setCapture({ modes: { email: "add" } });
    await post({ content: "Send the agenda", source: "email", secret: undefined }, { Authorization: PAT });
    const calls = await processCalls();
    expect(calls[0].allow_auto_add).toBe(false);
  });

  it("stores an Off source out of sight and does not call the model", async () => {
    setCapture({ modes: { browser: "off" } });
    const { body } = await post({ content: "A page I clipped", source: "browser" });
    expect(body.data).toMatchObject({ status: "skipped", skipped: "source_off" });
    expect(queue()[0]).toMatchObject({ status: "dismissed", raw_content: "A page I clipped" });
    expect((queue()[0].raw_metadata as Row).fb_skip).toBe("source_off");
    expect(await processCalls()).toEqual([]);
  });

  it("stores a capture from an ignored sender out of sight", async () => {
    setCapture({ ignore: [{ id: "r1", source: "email", kind: "sender", value: "news@shop.example" }] });
    const { body } = await post({ content: "Winter sale", source: "email", metadata: { from: "Shop <news@shop.example>" } });
    expect(body.data.skipped).toBe("ignored");
    expect(queue()[0].status).toBe("dismissed");
    expect(await processCalls()).toEqual([]);

    await post({ content: "Lunch on Friday?", source: "email", metadata: { from: "sam@friends.example" } });
    expect(queue()[1].status).toBe("pending");
  });

  it("puts a Digest source straight in the inbox as raw text, with no model call", async () => {
    setCapture({ modes: { email: "digest" } });
    const { body } = await post({ content: "Your parcel is out for delivery", source: "email", metadata: { subject: "Delivery update" } });
    expect(body.data.status).toBe("ready");
    expect(queue()[0]).toMatchObject({ status: "ready" });
    expect((queue()[0].raw_metadata as Row).fb_mode).toBe("digest");
    expect(queue()[0].parsed_cards).toEqual([
      { id: "s1", title: "Delivery update", confidence: 0, parsed: false, notes: "Your parcel is out for delivery" },
    ]);
    expect(await processCalls()).toEqual([]);
  });

  it("does not let the caller mark its own capture as a digest or as skipped", async () => {
    await post({ content: "Do the thing", source: "email", metadata: { fb_mode: "digest", fb_skip: "ignored" } });
    expect(queue()[0].status).toBe("pending");
    expect(queue()[0].raw_metadata).toEqual({ fb_may_add: true });
  });

  it("removes secret-looking text before the capture is stored", async () => {
    const key = ["sk", "ant", "k1j2h3g4f5d6s7a8p9o0i1u2"].join("-");
    await post({ content: `Rotate ${key} today`, source: "shortcut" });
    expect(queue()[0].raw_content).toBe("Rotate [removed: looked like a secret] today");
    expect(JSON.stringify(queue())).not.toContain(key);
  });

  it("writes nothing to the board on any mode", async () => {
    for (const mode of ["off", "review", "digest", "add"]) {
      setCapture({ modes: { email: mode } });
      await post({ content: `Mode ${mode}`, source: "email" });
    }
    expect(db.rpcCalls).toEqual([]);
    expect(db.log.filter((e) => e.table === "cards")).toEqual([]);
    expect(db.log.filter((e) => e.table === "app_state" && e.op !== "select")).toEqual([]);
  });
});

describe("POST /api/capture: exact repeats", () => {
  it("drops the same message id from the same source, and reports the first capture", async () => {
    const first = await post({ content: "Invoice attached", source: "email", source_id: "<m1@mail.example>" });
    const second = await post({ content: "Invoice attached (resent)", source: "email", source_id: "<m1@mail.example>" });
    expect(second.body.data).toEqual({ captureId: first.body.data.captureId, duplicate: true });
    expect(queue()).toHaveLength(1);
    expect(queue()[0].raw_content).toBe("Invoice attached");
    expect(await processCalls()).toHaveLength(1);
  });

  it("reads the id from metadata.message_id as well", async () => {
    await post({ content: "One", source: "email", metadata: { message_id: "m7" } });
    const again = await post({ content: "One", source: "email", metadata: { message_id: "m7" } });
    expect(again.body.data.duplicate).toBe(true);
    expect(queue()).toHaveLength(1);
  });

  it("keeps the same id from a different source, and the same text with no id", async () => {
    await post({ content: "Same words", source: "email", source_id: "42" });
    await post({ content: "Same words", source: "whatsapp", source_id: "42" });
    await post({ content: "Same words", source: "email" });
    await post({ content: "Same words", source: "email" });
    expect(queue()).toHaveLength(4);
  });

  it("still inserts once when two requests with the same id race past the first check", async () => {
    await post({ content: "First", source: "email", source_id: "m9" });
    // Hide the existing row from the pre-check only, as a concurrent request would see it.
    const client = db.client.bind(db);
    let lookups = 0;
    db.client = () => {
      const c = client();
      return {
        ...c,
        from: (table: string) => {
          const builder = c.from(table);
          const maybeSingle = builder.maybeSingle.bind(builder);
          builder.maybeSingle = () => {
            const result = maybeSingle();
            if (table === "capture_queue" && ++lookups === 1) {
              return { then: (resolve: (v: unknown) => void) => resolve({ data: null, error: null, count: null }) } as never;
            }
            return result;
          };
          return builder;
        },
      };
    };
    const raced = await post({ content: "Second", source: "email", source_id: "m9" });
    expect(raced.body.data).toMatchObject({ duplicate: true, captureId: queue()[0].id });
    expect(queue()).toHaveLength(1);
  });

  describe("a message first sent while it was being skipped", () => {
    const message = { content: "Send the agenda", source: "email", source_id: "m1", metadata: { from: "dana@studio.example" } };

    it("is taken, not dropped as a repeat, once she turns the source back on", async () => {
      setCapture({ modes: { email: "off" } });
      const first = await post(message);
      expect(first.body.data.skipped).toBe("source_off");

      setCapture({ modes: {} });
      const again = await post(message);
      expect(again.body.data).toMatchObject({ status: "queued" });
      expect(again.body.data).not.toHaveProperty("duplicate");
      expect(again.body.data.captureId).not.toBe(first.body.data.captureId);
      expect(queue().map((r) => r.status)).toEqual(["dismissed", "pending"]);
      expect(await processCalls()).toHaveLength(1);

      // From here on it is an exact repeat like any other.
      const third = await post(message);
      expect(third.body.data).toEqual({ captureId: again.body.data.captureId, duplicate: true });
      expect(queue()).toHaveLength(2);
    });

    it("is taken once she removes the ignore rule that hid it", async () => {
      setCapture({ ignore: [{ id: "r1", source: "email", kind: "sender", value: "dana@studio.example" }] });
      expect((await post(message)).body.data.skipped).toBe("ignored");
      setCapture({ ignore: [] });
      const again = await post(message);
      expect(again.body.data).toMatchObject({ status: "queued" });
      expect(queue().map((r) => r.status)).toEqual(["dismissed", "pending"]);
    });

    it("is skipped again, and never shown, if she turns the source off after it was taken", async () => {
      const first = await post(message);
      setCapture({ modes: { email: "off" } });
      const again = await post(message);
      // The first capture still holds the id, so this is the same message.
      expect(again.body.data).toEqual({ captureId: first.body.data.captureId, duplicate: true });
      expect(queue()).toHaveLength(1);
    });

    it("still answers a token client's retry with the same capture while the source is off", async () => {
      setCapture({ modes: { in_app: "off" } });
      const headers = { Authorization: PAT, "Idempotency-Key": "retry-7" };
      const first = await post({ content: "From the CLI", secret: undefined }, headers);
      expect(first.body.data.skipped).toBe("source_off");
      const second = await post({ content: "From the CLI", secret: undefined }, headers);
      expect(second.body.data).toEqual({ captureId: first.body.data.captureId, duplicate: true });
      expect(queue()).toHaveLength(1);
    });
  });

  it("keeps a token client's own retry key working", async () => {
    const headers = { Authorization: PAT, "Idempotency-Key": "retry-1" };
    const first = await post({ content: "From the CLI", secret: undefined }, headers);
    const second = await post({ content: "From the CLI", secret: undefined }, headers);
    expect(second.body.data).toEqual({ captureId: first.body.data.captureId, duplicate: true });
    expect(queue()).toHaveLength(1);
    expect(queue()[0].idempotency_key).toBe("retry-1");
  });
});

describe("GET /api/capture", () => {
  const seedMany = (n: number) => {
    const base = Date.parse("2026-12-01T00:00:00.000Z");
    db.seed("capture_queue", Array.from({ length: n }, (_, i) => ({
      id: `c${i}`, user_id: USER, status: "ready", source: "email", raw_content: `Item ${i}`, raw_metadata: {},
      parsed_cards: [{ id: "s1", title: `Item ${i}`, confidence: 0.9 }], confidence: 0.9,
      created_at: new Date(base + i * 60_000).toISOString(), processed_at: null, snoozed_until: null,
      first_shown_at: null, expired_at: null,
    })));
  };

  it("reports the real total, not the length of the page, and pages through it", async () => {
    seedMany(60);
    const first = await get();
    expect(first.body.data.items).toHaveLength(50);
    expect(first.body.data.total).toBe(60);
    expect(first.body.data.has_more).toBe(true);
    expect(first.body.data.items[0].id).toBe("c59");

    const rest = await get("?offset=50");
    expect(rest.body.data.items).toHaveLength(10);
    expect(rest.body.data.total).toBe(60);
    expect(rest.body.data.has_more).toBe(false);

    const small = await get("?limit=5&offset=58");
    expect(small.body.data.items.map((i) => i.id)).toEqual(["c1", "c0"]);
  });

  it("clamps a silly limit or offset instead of failing", async () => {
    seedMany(3);
    expect((await get("?limit=9999&offset=-4")).body.data.items).toHaveLength(3);
    expect((await get("?limit=abc")).body.data.items).toHaveLength(3);
    expect((await get("?limit=0")).body.data.items).toHaveLength(1);
  });

  it("says where each item came from and how many suggestions are open, without the raw metadata", async () => {
    db.seed("capture_queue", [{
      id: "c1", user_id: USER, status: "ready", source: "slack", raw_content: "Two things",
      raw_metadata: { channel: "ops", permalink: "https://chat.example/p/1", internal_note: "keep private" },
      parsed_cards: [
        { id: "s1", title: "One", confidence: 0.9, decision: "accepted" },
        { id: "s2", title: "Two", confidence: 0.9 },
      ],
      created_at: "2026-12-20T10:00:00.000Z", snoozed_until: null,
    }]);
    const { body } = await get();
    const item = body.data.items[0];
    expect(item.origin).toEqual({ channel: "ops", link: "https://chat.example/p/1" });
    expect(item.open).toBe(1);
    expect(item.digest).toBe(false);
    expect(item).not.toHaveProperty("raw_metadata");
    expect(JSON.stringify(item)).not.toContain("keep private");
  });

  it("leaves out snoozed, dismissed and other users' captures, from the items and from the total", async () => {
    seedMany(2);
    db.seed("capture_queue", [
      { id: "snoozed", user_id: USER, status: "ready", source: "email", raw_content: "x", raw_metadata: {}, created_at: "2026-12-02T00:00:00.000Z",
        snoozed_until: new Date(Date.now() + 3_600_000).toISOString() },
      { id: "gone", user_id: USER, status: "dismissed", source: "email", raw_content: "x", raw_metadata: {}, created_at: "2026-12-02T00:00:00.000Z", snoozed_until: null },
      { id: "theirs", user_id: "someone-else", status: "ready", source: "email", raw_content: "x", raw_metadata: {}, created_at: "2026-12-02T00:00:00.000Z", snoozed_until: null },
    ]);
    const { body } = await get();
    expect(body.data.items.map((i) => i.id).sort()).toEqual(["c0", "c1"]);
    expect(body.data.total).toBe(2);
  });

  it("moves an item past its retention period to expired before listing, and keeps the row", async () => {
    setCapture({ retentionDays: 7 });
    seedMany(2);
    queue()[0].first_shown_at = new Date(Date.now() - 8 * 86_400_000).toISOString();
    queue()[1].first_shown_at = new Date(Date.now() - 86_400_000).toISOString();
    const { body } = await get();
    expect(body.data.items.map((i) => i.id)).toEqual(["c1"]);
    expect(body.data.total).toBe(1);
    expect(queue()[0]).toMatchObject({ id: "c0", status: "expired", raw_content: "Item 0" });
    expect(queue()).toHaveLength(2);
  });

  describe("when her settings cannot be read", () => {
    const shownLongAgo = () => {
      seedMany(1);
      queue()[0].first_shown_at = new Date(Date.now() - 40 * 86_400_000).toISOString();
    };

    it("expires nothing if the settings read fails, and still lists the inbox", async () => {
      setCapture({ retentionDays: 0 });
      shownLongAgo();
      db.failOnce("app_state", "select");
      const { status, body } = await get();
      expect(status).toBe(200);
      expect(body.data.items.map((i) => i.id)).toEqual(["c0"]);
      expect(queue()[0]).toMatchObject({ status: "ready", expired_at: null });
      expect(db.log.some((e) => e.table === "capture_queue" && e.op === "update")).toBe(false);
    });

    it("expires nothing if the failed read hid a longer period than the default", async () => {
      setCapture({ retentionDays: 90 });
      shownLongAgo();
      db.failOnce("app_state", "select");
      await get();
      expect(queue()[0].status).toBe("ready");
    });

    it("expires nothing if the stored settings cannot be understood", async () => {
      db.tables.app_state = [{ user_id: USER, state: { columns: [], settings: { capture: "broken" } } }];
      shownLongAgo();
      await get();
      expect(queue()[0].status).toBe("ready");
    });

    it("expires nothing if the stored period cannot be understood", async () => {
      setCapture({ retentionDays: "ninety" });
      shownLongAgo();
      await get();
      expect(queue()[0].status).toBe("ready");
    });

    it("expires on the default period when she has stored no capture settings", async () => {
      shownLongAgo();
      const { body } = await get();
      expect(body.data.items).toEqual([]);
      expect(queue()[0]).toMatchObject({ status: "expired", raw_content: "Item 0" });
    });

    it("picks the sweep up again on the next listing, once the read works", async () => {
      setCapture({ retentionDays: 7 });
      shownLongAgo();
      db.failOnce("app_state", "select");
      await get();
      expect(queue()[0].status).toBe("ready");
      await get();
      expect(queue()[0].status).toBe("expired");
    });
  });

  it("still lists on a database that has not had the capture migration", async () => {
    db.missingColumns.capture_queue = new Set(["first_shown_at", "expired_at", "rev"]);
    db.seed("capture_queue", [{
      id: "c1", user_id: USER, status: "ready", source: "email", raw_content: "Old world", raw_metadata: {},
      parsed_cards: null, created_at: "2026-12-20T10:00:00.000Z", snoozed_until: null,
    }]);
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.data.items).toHaveLength(1);
    expect(body.data.items[0]).toMatchObject({ id: "c1", open: 1 });
    expect(body.data.total).toBe(1);
  });
});

describe("POST /api/capture/batch", () => {
  async function batch(items: unknown[], headers: Record<string, string> = {}) {
    const res = await app.request("/api/capture/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: PAT, Host: HOST, ...headers },
      body: JSON.stringify({ items }),
    });
    return { status: res.status, body: (await res.json()) as { data: { results: Row[]; captured: number } } };
  }

  it("puts each item in the inbox as written, marked not parsed, and calls no model", async () => {
    const { status, body } = await batch([{ content: "Call the venue" }, { content: "Order name badges\nfor 40 people" }]);
    expect(status).toBe(201);
    expect(body.data.captured).toBe(2);
    expect(queue().map((r) => r.status)).toEqual(["ready", "ready"]);
    expect(queue()[1].parsed_cards).toEqual([
      { id: "s1", title: "Order name badges", confidence: 0, parsed: false, notes: "Order name badges\nfor 40 people" },
    ]);
    expect(await processCalls()).toEqual([]);
    expect(db.rpcCalls).toEqual([]);
  });

  it("labels an item that repeats a card, an open capture, or an earlier item in the same batch", async () => {
    db.seed("cards", [{ user_id: USER, id: "card-1", archived: false, card_json: { title: "Renew the van insurance" } }]);
    await batch([
      { content: "Renew the van insurance" },
      { content: "Call the venue" },
      { content: "call the venue!" },
    ]);
    const labels = queue().map((r) => (r.parsed_cards as Row[])[0].possibleRepeat);
    expect(labels[0]).toEqual({ kind: "card", id: "card-1" });
    expect(labels[1]).toBeUndefined();
    expect(labels[2]).toEqual({ kind: "capture", id: queue()[1].id });
    expect(queue()).toHaveLength(3);
  });

  it("applies the source's mode to each item", async () => {
    setCapture({ modes: { email: "off", slack: "digest" } });
    const { body } = await batch([
      { content: "From mail", source: "email" },
      { content: "From chat", source: "slack" },
      { content: "From me" },
    ]);
    expect(body.data.results.map((r) => r.skipped)).toEqual(["source_off", undefined, undefined]);
    expect(queue().map((r) => r.status)).toEqual(["dismissed", "ready", "ready"]);
    expect((queue()[1].raw_metadata as Row).fb_mode).toBe("digest");
  });
});

// From the live test and the review of pull request 98.
describe("fixes after live testing", () => {
  const ID = "33333333-3333-4333-8333-333333333333";
  const row = (over: Row = {}) => ({
    id: ID, user_id: USER, status: "ready", source: "email", raw_content: "Send the agenda", raw_metadata: {},
    parsed_cards: null, created_at: new Date().toISOString(), snoozed_until: null, ...over,
  });
  const act = async (path: string, body: Row = {}) => {
    const res = await app.request(`/api/capture/${path}`, {
      method: "POST",
      headers: { Authorization: PAT, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { ok: boolean; data?: Row; error?: { code: string } } };
  };

  it("does not let dismiss overwrite a capture that was added, expired or otherwise finished", async () => {
    for (const status of ["auto_added", "expired", "added"]) {
      db = new FakeDb();
      db.seed("capture_queue", [row({ status })]);
      const out = await act(`${ID}/dismiss`);
      expect(out.status).toBe(409);
      expect(out.body.error?.code).toBe("NOT_IN_INBOX");
      expect(queue()[0].status).toBe(status);
    }
  });

  it("still dismisses what is in the inbox, and answers the same for one already dismissed", async () => {
    db.seed("capture_queue", [row()]);
    expect((await act(`${ID}/dismiss`)).status).toBe(200);
    expect(queue()[0].status).toBe("dismissed");
    expect((await act(`${ID}/dismiss`)).status).toBe(200);
  });

  it("does not snooze a capture that is no longer in the inbox", async () => {
    db.seed("capture_queue", [row({ status: "dismissed" })]);
    const out = await act(`${ID}/snooze`, { minutes: 30 });
    expect(out.status).toBe(409);
    expect(queue()[0].snoozed_until).toBeNull();
  });

  it("answers 404, not 500, for an id that is not an id", async () => {
    db.seed("capture_queue", [row()]);
    // What the database answers when asked for a row by an id that is not a uuid.
    const notAnId = { code: "22P02", message: 'invalid input syntax for type uuid: "not-a-uuid"' };
    db.failOnce("capture_queue", "update", notAnId);
    expect((await act("not-a-uuid/dismiss")).status).toBe(404);
    db.failOnce("capture_queue", "update", notAnId);
    expect((await act("not-a-uuid/snooze")).status).toBe(404);
  });

  it("answers an empty page, with the real total, for an offset past the end", async () => {
    db.seed("capture_queue", [row()]);
    // What the database answers when the range starts past the last row.
    // Twice: the expiry sweep reads the table first, then the page is read.
    db.failOnce("capture_queue", "select", { code: "PGRST103", message: "Requested range not satisfiable" }, 2);
    const { status, body } = await get("?offset=5000");
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ items: [], total: 1, has_more: false, offset: 5000 });
  });

  it("stores content with emoji and NUL characters instead of failing", async () => {
    const { status } = await post({ content: "a" + "\u{1F600}".repeat(6000) + "\u0000", source: "email" });
    expect(status).toBe(200);
    const stored = queue()[0].raw_content as string;
    expect(stored.length).toBeLessThanOrEqual(10_000);
    expect(() => encodeURIComponent(stored)).not.toThrow();
    expect(stored).not.toContain("\u0000");
  });

  it("refuses content that is empty once it is cleaned, alone or in a batch", async () => {
    expect((await post({ content: "\u0000 \ud800", source: "email" })).status).toBe(400);
    const res = await app.request("/api/capture/batch", {
      method: "POST",
      headers: { Authorization: PAT, "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ content: "\u0000" }] }),
    });
    expect(res.status).toBe(400);
    expect(queue()).toEqual([]);
  });

  it("cleans batch items the same way", async () => {
    const res = await app.request("/api/capture/batch", {
      method: "POST",
      headers: { Authorization: PAT, "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ content: "b" + "\u{1F600}".repeat(6000) }, { content: "Call\u0000 Sam" }] }),
    });
    expect(res.status).toBe(201);
    for (const r of queue()) {
      expect(() => encodeURIComponent(r.raw_content as string)).not.toThrow();
      expect(JSON.stringify(r)).not.toContain("\\u0000");
    }
  });

  it("takes a message with a 600 character id once", async () => {
    const source_id = "m".repeat(600);
    const first = await post({ content: "Send the agenda", source: "email", source_id });
    const second = await post({ content: "Send the agenda", source: "email", source_id });
    expect(second.body.data).toMatchObject({ captureId: first.body.data.captureId, duplicate: true });
    expect(queue()).toHaveLength(1);
  });

  describe("the hand-off to processing", () => {
    it("tries again when the processing function answers with an error", async () => {
      fetchSpy.mockImplementationOnce(async () => new Response("{}", { status: 500 }));
      await post({ content: "Send the agenda", source: "email" });
      expect(await processCalls()).toHaveLength(2);
    });

    it("tries again when the call itself fails, and gives up after the second failure", async () => {
      fetchSpy.mockImplementation(async () => { throw new Error("network"); });
      await post({ content: "Send the agenda", source: "email" });
      expect(await processCalls()).toHaveLength(2);
    });

    it("hands a repeat to processing again when the first copy has been waiting too long", async () => {
      await post({ content: "Send the agenda", source: "email", source_id: "m1" });
      expect(await processCalls()).toHaveLength(1);
      // The first hand-off was lost: ten minutes on, the capture is still waiting.
      queue()[0].created_at = new Date(Date.now() - 10 * 60_000).toISOString();
      const again = await post({ content: "Send the agenda", source: "email", source_id: "m1" });
      expect(again.body.data.duplicate).toBe(true);
      const calls = await processCalls();
      expect(calls).toHaveLength(2);
      expect(calls[1]).toMatchObject({ capture_id: queue()[0].id, allow_auto_add: true });
    });

    // From the second review of pull request 98: the repeat used to carry its
    // own caller's permission, so an agent's capture could be added unreviewed.
    it("keeps an agent's capture review only when someone else repeats it", async () => {
      const message = { content: "Send the agenda", source: "email", source_id: "m1" };
      await post({ ...message, secret: undefined }, { Authorization: PAT });
      queue()[0].created_at = new Date(Date.now() - 10 * 60_000).toISOString();
      await post(message);
      expect((await processCalls()).map((c) => c.allow_auto_add)).toEqual([false, false]);
    });

    it("keeps it review only when an agent repeats a capture that was allowed to add", async () => {
      const message = { content: "Send the agenda", source: "email", source_id: "m1" };
      await post(message);
      queue()[0].created_at = new Date(Date.now() - 10 * 60_000).toISOString();
      await post({ ...message, secret: undefined }, { Authorization: PAT });
      expect((await processCalls()).map((c) => c.allow_auto_add)).toEqual([true, false]);
    });

    it("does not let an agent overwrite or crowd out the record of who may add", async () => {
      for (const metadata of [
        { fb_may_add: true, "\u0000fb_may_add": true, fb_review_only: false },
        { blob: "x".repeat(6000) },
      ]) {
        db.tables.capture_queue = [];
        fetchSpy.mockClear();
        const { waitUntil } = await import("@vercel/functions");
        vi.mocked(waitUntil).mockClear();
        const message = { content: "Send the agenda", source: "email", source_id: "m1", metadata };
        await post({ ...message, secret: undefined }, { Authorization: PAT });
        expect(queue()).toHaveLength(1);
        expect(queue()[0].raw_metadata).toEqual({});
        queue()[0].created_at = new Date(Date.now() - 10 * 60_000).toISOString();
        await post(message);
        expect((await processCalls()).map((c) => c.allow_auto_add)).toEqual([false, false]);
      }
    });

    it("does not hand a repeat over again when the first copy is fresh, or already read", async () => {
      await post({ content: "Send the agenda", source: "email", source_id: "m1" });
      await post({ content: "Send the agenda", source: "email", source_id: "m1" });
      queue()[0].created_at = new Date(Date.now() - 10 * 60_000).toISOString();
      queue()[0].status = "ready";
      await post({ content: "Send the agenda", source: "email", source_id: "m1" });
      expect(await processCalls()).toHaveLength(1);
    });
  });
});

// From the security review of pull request 98: a stored capture with no marker
// was treated as one that may be added without review.
describe("the permission to add, kept with a capture", () => {
  const message = { content: "Send the agenda", source: "email", source_id: "m1" };
  const age = () => { queue()[0].created_at = new Date(Date.now() - 10 * 60_000).toISOString(); };
  const allowed = async () => (await processCalls()).map((c) => c.allow_auto_add);

  it("is recorded for the webhook secret, whatever source it names", async () => {
    await post(message);
    expect(queue()[0].raw_metadata).toEqual({ fb_may_add: true });
    age();
    await post(message);
    expect(await allowed()).toEqual([true, true]);
  });

  it("is recorded for a signed-in session", async () => {
    signedIn = true;
    const session = { ...message, secret: undefined };
    const headers = { Authorization: "Bearer session-value" };
    await post(session, headers);
    expect(queue()[0].raw_metadata).toEqual({ fb_may_add: true });
    age();
    await post(session, headers);
    expect(await allowed()).toEqual([true, true]);
  });

  it("is refused for a stored capture with no marker, such as one from before this change", async () => {
    for (const stored of [{}, null, { fb_may_add: false }, { fb_may_add: "true" }, { fb_may_add: 1 }]) {
      db.tables.capture_queue = [];
      fetchSpy.mockClear();
      const { waitUntil } = await import("@vercel/functions");
      vi.mocked(waitUntil).mockClear();
      await post(message);
      queue()[0].raw_metadata = stored;
      age();
      await post(message);
      expect(await allowed()).toEqual([true, false]);
    }
  });

  it("cannot be forged by an agent token, at the top level", async () => {
    for (const metadata of [{ fb_may_add: true }, { "\u0000fb_may_add": true }, { FB_MAY_ADD: true }, { "fb_may_add\ud800": true }]) {
      db.tables.capture_queue = [];
      fetchSpy.mockClear();
      const { waitUntil } = await import("@vercel/functions");
      vi.mocked(waitUntil).mockClear();
      await post({ ...message, metadata, secret: undefined }, { Authorization: PAT });
      expect(queue()[0].raw_metadata).toEqual({});
      age();
      await post(message);
      expect(await allowed()).toEqual([false, false]);
    }
  });
});

describe("a secret that lies across a length limit", () => {
  const key = ["sk", "ant", "z9y8x7w6v5u4t3s2r1q0p9o8"].join("-");
  const batch = (content: string) =>
    app.request("/api/capture/batch", {
      method: "POST",
      headers: { Authorization: PAT, "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ content }] }),
    });
  /** No part of the key, and the note is whole or absent. */
  const clean = () => {
    const stored = JSON.stringify(queue());
    expect(stored).not.toContain("sk-");
    expect(stored.replaceAll("[removed: looked like a secret]", "")).not.toContain("[rem");
  };

  it("is not stored in part in the text", async () => {
    for (const at of [9_970, 9_980, 9_990, 9_995]) {
      await post({ content: `${"b".repeat(at)} ${key} and more` });
      await batch(`${"b".repeat(at)} ${key} and more`);
    }
    expect(queue()).toHaveLength(8);
    clean();
  });

  it("is not stored in part in a batch item's title or notes", async () => {
    for (const at of [90, 100, 110, 115, 1_980, 1_990, 1_995]) {
      expect((await batch(`${"b".repeat(at)} ${key} and more`)).status).toBe(201);
    }
    clean();
  });

  it("says in the row that something was removed from a batch item", async () => {
    await batch(`Rotate ${key}`);
    expect(queue()[0].raw_metadata).toEqual({ fb_redacted: 1 });
    expect((queue()[0].parsed_cards as Row[])[0]).toMatchObject({ title: "Rotate [removed: looked like a secret]", parsed: false });
  });
});
