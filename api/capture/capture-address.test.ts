/**
 * Which addresses a saved capture is sent for AI processing on (issue #85).
 *
 * The processing call carries the internal secret, so it may only go to one of
 * FocusBoard's own addresses, taken from the request's Host header. Everything
 * here goes through the routes, with global fetch stubbed so nothing reaches the
 * network.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from "vitest";
import { app } from "../_lib/hono-app.js";

// ── Mock state ────────────────────────────────────────────────────────────────

let mockResolvedToken: { userId: string; scopes: string[]; tokenId: string } | null = null;
let mockResolvedOAuthToken: { userId: string; scopes: string[]; tokenId: string } | null = null;
let mockCaptureInserts: Record<string, unknown>[] = [];

const CAPTURE_ID = "capture-7f3a9c";
const INTERNAL_SECRET = "internal-secret-SENTINEL-41d8";
const CAPTURE_TEXT = "Ring the accountant about SENTINEL-TEXT";

// ── Mocks ─────────────────────────────────────────────────────────────────────

vi.mock("../_lib/token.js", () => {
  const bearer = (authHeader: string | undefined | null) => {
    if (typeof authHeader !== "string") return undefined;
    const stripped = authHeader.replace(/^Bearer\s+/i, "");
    return stripped === authHeader ? undefined : stripped;
  };
  const isPat = (token: string | undefined | null) =>
    typeof token === "string" && token.startsWith("fb_pat_");
  const isOAuthToken = (token: string | undefined | null) =>
    typeof token === "string" && token.startsWith("fb_oat_");
  return {
    resolveApiToken: vi.fn(async (authHeader: string | undefined | null) =>
      isPat(bearer(authHeader)) ? mockResolvedToken : null
    ),
    resolveOAuthToken: vi.fn(async (authHeader: string | undefined | null) =>
      isOAuthToken(bearer(authHeader)) ? mockResolvedOAuthToken : null
    ),
    hasScope: vi.fn((resolved: { scopes: string[] }, scope: string) =>
      resolved.scopes.includes(scope)
    ),
    SCOPES: {
      CAPTURE_READ: "capture:read",
      CAPTURE_WRITE: "capture:write",
      BOARD_READ: "board:read",
      FOCUS_READ: "focus:read",
      FOCUS_WRITE: "focus:write",
      CARD_WRITE: "card:write",
    },
    isPat: vi.fn(isPat),
    isOAuthToken: vi.fn(isOAuthToken),
    generateToken: vi.fn(() => ({ plaintext: "fb_pat_generated", hash: "hashed" })),
    hashToken: vi.fn((t: string) => t + "_hashed"),
    bearerToken: vi.fn(bearer),
  };
});

vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(() => {
      const filter: Record<string, unknown> = {};
      filter.eq = vi.fn(() => filter);
      filter.in = vi.fn(() => filter);
      // Awaited directly by the rate-limit count. The MCP capture tool's look-up
      // for an earlier copy of the same text goes on to .limit(), and finds none.
      filter.gte = vi.fn(() =>
        Object.assign(Promise.resolve({ count: 0, error: null }), {
          limit: vi.fn(async () => ({ data: [], error: null })),
        })
      );
      filter.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
      return {
        select: vi.fn(() => filter),
        insert: vi.fn((payload: Record<string, unknown>) => {
          mockCaptureInserts.push(payload);
          return {
            select: vi.fn(() => ({
              single: vi.fn(async () => ({ data: { id: CAPTURE_ID }, error: null })),
            })),
          };
        }),
      };
    }),
    auth: {
      getUser: vi.fn(async () => ({ data: { user: null }, error: { message: "no session" } })),
    },
  })),
}));

// ── Setup ─────────────────────────────────────────────────────────────────────

let fetchSpy: MockInstance;
let errorSpy: MockInstance;

beforeEach(() => {
  vi.clearAllMocks();
  mockResolvedToken = { userId: "user-abc", scopes: ["capture:read", "capture:write"], tokenId: "token-1" };
  mockResolvedOAuthToken = null;
  mockCaptureInserts = [];
  vi.stubEnv("SUPABASE_URL", "https://test.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
  vi.stubEnv("WEBHOOK_SECRET", "webhook-secret-value");
  vi.stubEnv("FOCUSBOARD_USER_ID", "webhook-user-id");
  vi.stubEnv("CAPTURE_INTERNAL_SECRET", INTERNAL_SECRET);
  fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    new Response(JSON.stringify({ success: true }), { status: 200 })
  );
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  fetchSpy.mockRestore();
  errorSpy.mockRestore();
  vi.unstubAllEnvs();
});

// ── Helpers ───────────────────────────────────────────────────────────────────

/** POST /api/capture with the given Host header; undefined sends none. */
async function capture(host: string | undefined, body: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: "Bearer fb_pat_testtokenvalue",
  };
  if (host !== undefined) headers.host = host;
  return app.fetch(new Request("http://request.invalid/api/capture", {
    method: "POST",
    headers,
    body: JSON.stringify({ content: CAPTURE_TEXT, source: "shortcut", ...body }),
  }));
}

/** focusboard_capture through POST /api/mcp, as the claude.ai connector. */
async function mcpCapture(host: string | undefined) {
  mockResolvedToken = null;
  mockResolvedOAuthToken = { userId: "user-oauth", scopes: ["capture:read", "capture:write"], tokenId: "oat-1" };
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: "Bearer fb_oat_connector",
  };
  if (host !== undefined) headers.host = host;
  const res = await app.fetch(new Request("http://request.invalid/api/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "focusboard_capture", arguments: { content: CAPTURE_TEXT } },
    }),
  }));
  expect(res.status).toBe(200);
  const rpc = await res.json() as { result: { content: { text: string }[]; isError: boolean } };
  return {
    isError: rpc.result.isError,
    envelope: JSON.parse(rpc.result.content[0].text) as { ok: boolean; data?: { captureId: string } },
  };
}

function processUrls(): unknown[] {
  return fetchSpy.mock.calls.map((call) => call[0]);
}

function sentBody(): Record<string, unknown> {
  return JSON.parse((fetchSpy.mock.calls[0][1] as { body: string }).body);
}

const NOT_FOCUSBOARD: [string, string | undefined][] = [
  ["no Host header", undefined],
  ["an empty Host", ""],
  ["focusboard.vercel.app", "focusboard.vercel.app"],
  ["focusboard-alpha.vercel.app", "focusboard-alpha.vercel.app"],
  ["localhost", "localhost"],
  ["localhost:3000", "localhost:3000"],
  ["localhost:5173", "localhost:5173"],
  ["127.0.0.1", "127.0.0.1"],
  ["an unrelated domain", "evil.example"],
  ["the parent domain", "roami.help"],
  ["a subdomain of a live address", "x.focusboard.roami.help"],
  ["a live address followed by another domain", "focusboard.roami.help.evil.example"],
  ["a live address with a prefix", "evilfocusboard.roami.help"],
  ["a look-alike with the dots replaced", "focusboardxroami.help"],
  ["a look-alike of the vercel.app address", "focusboardappxvercel.app"],
  ["a live address with a port", "focusboard.roami.help:443"],
  ["a live address with a trailing dot", "focusboard.roami.help."],
  ["a live address with a path", "focusboard.roami.help/x"],
  ["a live address with a query", "focusboard.roami.help?x=1"],
  ["a live address with a fragment", "focusboardapp.vercel.app#x"],
  ["a live address with a user name", "user@focusboard.roami.help"],
  ["a live address used as a user name", "focusboard.roami.help@evil.example"],
  ["two addresses in one header", "focusboard.roami.help, evil.example"],
  ["a deployment address with a port", "focusboard-claire-donalds-projects.vercel.app:8080"],
  ["a deployment address followed by another domain", "focusboard-claire-donalds-projects.vercel.app.evil.example"],
  ["a deployment address not starting with focusboard", "notfocusboard-claire-donalds-projects.vercel.app"],
  ["a deployment address with a dot in the middle part", "focusboard.evil-claire-donalds-projects.vercel.app"],
  ["a deployment address with an underscore", "focusboard_x-claire-donalds-projects.vercel.app"],
  ["another host with a path that looks like a deployment", "focusboard.evil.example/-claire-donalds-projects.vercel.app"],
  ["a deployment look-alike with the dot replaced", "focusboard-claire-donalds-projectsxvercel.app"],
  ["another team's deployment", "focusboard-someone-elses-projects.vercel.app"],
];

// ── POST /api/capture ─────────────────────────────────────────────────────────

describe("POST /api/capture — processing on FocusBoard's own addresses", () => {
  it.each([
    ["focusboard.roami.help", "FocusBoard.Roami.HELP"],
    ["focusboardapp.vercel.app", "FOCUSBOARDAPP.VERCEL.APP"],
    ["focusboard-claire-donalds-projects.vercel.app", "FocusBoard-Claire-Donalds-Projects.Vercel.App"],
    ["focusboard-git-fix-85-claire-donalds-projects.vercel.app", "FocusBoard-Git-Fix-85-claire-donalds-projects.vercel.app"],
    ["focusboard9x2k-claire-donalds-projects.vercel.app", "FOCUSBOARD9X2K-CLAIRE-DONALDS-PROJECTS.VERCEL.APP"],
  ])("AC1: a capture sent to %s, in small or capital letters, is processed once on the small-letter address", async (small, capitals) => {
    for (const host of [small, capitals]) {
      fetchSpy.mockClear();
      const res = await capture(host);
      expect(res.status).toBe(200);
      expect(processUrls()).toEqual([`https://${small}/api/capture/process`]);
    }
  });

  it.each(NOT_FOCUSBOARD)("AC2: a capture sent with %s makes no processing call", async (_label, host) => {
    const res = await capture(host);
    expect(res.status).toBe(200);
    expect(mockCaptureInserts).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("AC3: a capture on another address is still saved and gets the usual success response", async () => {
    const res = await capture("evil.example");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { captureId: CAPTURE_ID, source: "shortcut", status: "queued" } });
    expect(mockCaptureInserts).toHaveLength(1);
    expect(mockCaptureInserts[0]).toMatchObject({
      user_id: "user-abc",
      status: "pending",
      source: "shortcut",
      raw_content: CAPTURE_TEXT,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["another address", "evil.example"],
    ["no address", undefined],
  ])("AC4: a capture with %s logs one error with the capture id, without the secret or the text", async (_label, host) => {
    const res = await capture(host);
    expect(res.status).toBe(200);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = errorSpy.mock.calls[0]
      .map((arg: unknown) =>
        arg instanceof Error ? `${arg.message} ${arg.stack}` : typeof arg === "string" ? arg : JSON.stringify(arg)
      )
      .join(" ");
    expect(logged).toContain(CAPTURE_ID);
    expect(logged).not.toContain(INTERNAL_SECRET);
    expect(logged).not.toContain("SENTINEL-TEXT");
  });

  it("pin: the processing call for a PAT capture sends the same four fields", async () => {
    await capture("focusboard.roami.help");
    expect(processUrls()).toEqual(["https://focusboard.roami.help/api/capture/process"]);
    expect(sentBody()).toEqual({
      capture_id: CAPTURE_ID,
      user_id: "user-abc",
      internal_secret: INTERNAL_SECRET,
      allow_auto_add: false,
    });
  });

  it("pin: the processing call for a webhook capture leaves adding to the source's mode", async () => {
    const res = await app.fetch(new Request("http://request.invalid/api/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json", host: "focusboardapp.vercel.app" },
      body: JSON.stringify({ content: CAPTURE_TEXT, secret: "webhook-secret-value" }),
    }));
    expect(res.status).toBe(200);
    expect(processUrls()).toEqual(["https://focusboardapp.vercel.app/api/capture/process"]);
    expect(sentBody()).toEqual({
      capture_id: CAPTURE_ID,
      user_id: "webhook-user-id",
      internal_secret: INTERNAL_SECRET,
      allow_auto_add: true,
    });
  });

  it("pin: a processing call that fails does not change the response", async () => {
    fetchSpy.mockImplementation(async () => {
      throw new Error("network down");
    });
    const res = await capture("focusboard.roami.help");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { captureId: CAPTURE_ID, source: "shortcut", status: "queued" } });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

// ── POST /api/mcp ─────────────────────────────────────────────────────────────

describe("POST /api/mcp — captures follow the same address rule", () => {
  it("AC5: an MCP capture is processed on a FocusBoard address and only saved on another", async () => {
    const own = await mcpCapture("FocusBoard.Roami.Help");
    expect(own.isError).toBe(false);
    expect(processUrls()).toEqual(["https://focusboard.roami.help/api/capture/process"]);

    fetchSpy.mockClear();
    const other = await mcpCapture("evil.example");
    expect(other.isError).toBe(false);
    expect(other.envelope).toMatchObject({ ok: true, data: { captureId: CAPTURE_ID } });
    expect(mockCaptureInserts).toHaveLength(2);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["focusboard.vercel.app", "focusboard.vercel.app"],
    ["focusboard-alpha.vercel.app", "focusboard-alpha.vercel.app"],
    ["localhost", "localhost"],
    ["no Host header", undefined],
  ])("AC5: an MCP capture sent with %s is saved but not processed", async (_label, host) => {
    const result = await mcpCapture(host);
    expect(result.isError).toBe(false);
    expect(result.envelope).toMatchObject({ ok: true, data: { captureId: CAPTURE_ID } });
    expect(mockCaptureInserts).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("pin: an MCP capture on a FocusBoard address is processed once", async () => {
    const result = await mcpCapture("focusboardapp.vercel.app");
    expect(result.isError).toBe(false);
    expect(processUrls()).toEqual(["https://focusboardapp.vercel.app/api/capture/process"]);
  });
});
