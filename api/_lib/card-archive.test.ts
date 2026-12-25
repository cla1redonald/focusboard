/**
 * Tests for POST /api/cards/:id/archive. The change itself goes through the
 * fb_mutate_card Postgres function; here we verify the API contract around it:
 * what is sent to the function, what comes back, and when it is not called.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { app } from "./hono-app.js";

const DB_NOW = "2026-06-10T12:00:00.000Z";
const ARCHIVED_AT = "2026-06-05T08:00:00.000Z";

let mockResolvedToken: { userId: string; scopes: string[]; tokenId: string } | null = null;
let mockBoardState: Record<string, unknown> | null = null;
let mockVersionRows: { id: string; version: number }[] = [];
let mockRpcError: string | null = null;
let rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];

vi.mock("./token.js", () => ({
  resolveApiToken: vi.fn(async () => mockResolvedToken),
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
  isPat: vi.fn((token: string | undefined) =>
    typeof token === "string" && token.startsWith("fb_pat_")
  ),
  isOAuthToken: vi.fn((token: string | undefined) =>
    typeof token === "string" && token.startsWith("fb_oat_")
  ),
  resolveOAuthToken: vi.fn(async () => null),
  generateToken: vi.fn(() => ({ plaintext: "fb_pat_generated", hash: "hashed" })),
  hashToken: vi.fn((t: string) => t + "_hashed"),
  bearerToken: vi.fn((authHeader: string | undefined | null) =>
    typeof authHeader === "string" ? authHeader.replace(/^Bearer\s+/i, "") : undefined
  ),
}));

vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    // Since 4b loadBoard reads cards from the cards table: serve
    // mockBoardState.cards as rows, joined with mockVersionRows versions.
    from: vi.fn((table: string) => {
      if (table === "cards") {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn(async () => ({
            data: ((mockBoardState?.cards as Record<string, unknown>[] | undefined) ?? []).map((c) => ({
              id: c.id,
              card_json: c,
              version: mockVersionRows.find((v) => v.id === c.id)?.version ?? 1,
            })),
            error: null,
          })),
        };
      }
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn(async () => ({
          data: mockBoardState ? { state: mockBoardState } : null,
          error: null,
        })),
      };
    }),
    // Stands in for fb_mutate_card: merges the patch into the stored card,
    // stamps updatedAt and raises the version, so an answer built before the
    // change (old version, old card) cannot pass.
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (mockRpcError) return { data: null, error: { message: mockRpcError } };
      if (fn === "fb_add_card") return { data: args.p_card, error: null };
      const cards = mockBoardState?.cards as Record<string, unknown>[];
      const stored = cards.find((c) => c.id === args.p_card_id)!;
      Object.assign(stored, args.p_patch as Record<string, unknown>, { updatedAt: DB_NOW });
      if (args.p_move_to) stored.column = args.p_move_to;
      mockVersionRows.find((v) => v.id === args.p_card_id)!.version += 1;
      return { data: { ...stored }, error: null };
    }),
    auth: {
      getUser: vi.fn(async () => ({ data: { user: null }, error: { message: "no user" } })),
    },
  })),
}));

type OkBody<T> = { ok: true; data: T };
type ErrBody = { ok: false; error: { code: string; message: string; hint?: string } };

const PAT = "Bearer fb_pat_cardtoken";

const COLUMNS = [
  { id: "backlog", title: "Backlog", icon: "i", color: "c", wipLimit: null, isTerminal: false, order: 0 },
  { id: "doing", title: "Doing", icon: "i", color: "c", wipLimit: 2, isTerminal: false, order: 1 },
  { id: "done", title: "Done", icon: "i", color: "c", wipLimit: null, isTerminal: true, order: 2 },
];

function card(id: string, over: Record<string, unknown> = {}) {
  return {
    id, column: "backlog", title: `Card ${id}`, order: 1,
    createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-09T00:00:00.000Z", ...over,
  };
}

function boardState(cards: unknown[]) {
  return {
    cards, columns: COLUMNS, templates: [], settings: {}, tagCategories: [],
    tags: [{ id: "tag-1", name: "roami", color: "#fff", categoryId: "cat" }],
  };
}

function req(method: string, path: string, body?: Record<string, unknown>) {
  const withBody = method !== "GET" && method !== "HEAD";
  return app.request(path, {
    method,
    headers: { "Content-Type": "application/json", Authorization: PAT },
    ...(withBody ? { body: JSON.stringify(body ?? {}) } : {}),
  });
}

// Every optional field is filled, so a change to any of them shows.
const FULL = {
  column: "doing", swimlane: "personal", order: 4, notes: "Some notes",
  dueDate: "2026-06-12", tags: ["tag-1"], blockedReason: "waiting",
};

/** The card "a" as the API answers it, apart from version, updatedAt and archived. */
const SLIM_A = {
  id: "a", title: "Card a", column: "doing", swimlane: "personal", order: 4,
  notes: "Some notes", dueDate: "2026-06-12", tags: ["roami"], blockedReason: "waiting",
  createdAt: "2026-06-01T00:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  process.env.SUPABASE_URL = "https://test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
  mockResolvedToken = { userId: "user-abc", scopes: ["board:read", "card:write"], tokenId: "t1" };
  mockBoardState = boardState([
    card("a", FULL),
    card("z", { column: "done", archivedAt: ARCHIVED_AT }),
  ]);
  mockVersionRows = [{ id: "a", version: 3 }, { id: "z", version: 7 }];
  mockRpcError = null;
  rpcCalls = [];
});

describe("POST /api/cards/:id/archive — a card on the board", () => {
  it.each([
    ["the current version", 3],
    ["a null version", null],
  ])("AC8: with %s stamps the archive time and changes nothing else", async (_label, version) => {
    const before = Date.now();
    const res = await req("POST", "/api/cards/a/archive", { version });
    const after = Date.now();

    expect(res.status).toBe(200);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].fn).toBe("fb_mutate_card");
    expect(rpcCalls[0].args.p_user).toBe("user-abc");
    expect(rpcCalls[0].args.p_card_id).toBe("a");
    expect(rpcCalls[0].args.p_expected_version).toBe(version);
    expect(rpcCalls[0].args.p_move_to).toBeNull();

    const patch = { ...(rpcCalls[0].args.p_patch as Record<string, unknown>) };
    delete patch.updatedAt; // the last-updated time may change
    expect(Object.keys(patch)).toEqual(["archivedAt"]);
    const stamp = patch.archivedAt as string;
    expect(new Date(stamp).toISOString()).toBe(stamp);
    expect(Date.parse(stamp)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(stamp)).toBeLessThanOrEqual(after);
  });

  it("AC8: returns the card with archived: true and its new version", async () => {
    const res = await req("POST", "/api/cards/a/archive", { version: 3 });

    expect(res.status).toBe(200);
    const body = await res.json() as OkBody<{ card: Record<string, unknown> }>;
    expect(body.ok).toBe(true);
    expect(body.data.card).toEqual({ ...SLIM_A, updatedAt: DB_NOW, archived: true, version: 4 });
  });
});

describe("POST /api/cards/:id/archive — a card already archived", () => {
  it.each([
    ["the current version", 7],
    ["an old version", 2],
    ["zero", 0],
    ["a version ahead of the card", 99],
    ["a null version", null],
  ])("AC9: with %s answers 200 with the card and changes nothing", async (_label, version) => {
    // The database would refuse a stale version, so it must not be asked.
    mockRpcError = "STALE_STATE";
    const res = await req("POST", "/api/cards/z/archive", { version });

    expect(res.status).toBe(200);
    const body = await res.json() as OkBody<{ card: Record<string, unknown> }>;
    expect(body.data.card).toEqual({
      id: "z", title: "Card z", column: "done", swimlane: "work", order: 1, tags: [],
      createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-09T00:00:00.000Z",
      archived: true, version: 7,
    });
    expect(rpcCalls).toEqual([]);
  });
});

describe("POST /api/cards/:id/archive — refusals", () => {
  it.each([
    ["a card on the board, no version", "a", {}],
    ["a card on the board, a text version", "a", { version: "3" }],
    ["a card on the board, a fractional version", "a", { version: 3.5 }],
    ["an archived card, no version", "z", {}],
    ["an archived card, a text version", "z", { version: "7" }],
    ["an archived card, a fractional version", "z", { version: 7.5 }],
  ])("AC10: answers 400 for %s", async (_label, id, sent) => {
    const res = await req("POST", `/api/cards/${id}/archive`, sent);

    expect(res.status).toBe(400);
    const body = await res.json() as ErrBody;
    expect(body.error.code).toBe("VALIDATION");
    expect(body.error.message).toContain("version");
    expect(rpcCalls).toEqual([]);
  });

  it("AC10: answers 409 STALE_STATE for an old version of a card that is not archived", async () => {
    mockRpcError = "STALE_STATE";
    const res = await req("POST", "/api/cards/a/archive", { version: 2 });

    expect(res.status).toBe(409);
    const body = await res.json() as ErrBody;
    expect(body.error.code).toBe("STALE_STATE");
    // One attempt, carrying the caller's version: no retry that skips the check.
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].args.p_expected_version).toBe(2);
  });

  it("AC10: answers 404 NOT_FOUND for a card that does not exist", async () => {
    const res = await req("POST", "/api/cards/ghost/archive", { version: 1 });

    expect(res.status).toBe(404);
    const body = await res.json() as ErrBody;
    expect(body.error.code).toBe("NOT_FOUND");
    expect(rpcCalls).toEqual([]);
  });

  it("AC10: answers 404 NOT_FOUND when the user has no board", async () => {
    mockBoardState = null;
    const res = await req("POST", "/api/cards/a/archive", { version: 3 });

    expect(res.status).toBe(404);
    const body = await res.json() as ErrBody;
    expect(body.error.code).toBe("NOT_FOUND");
    expect(rpcCalls).toEqual([]);
  });

  it.each(["a", "z"])("AC10: answers 403 for a token without card:write (card %s)", async (id) => {
    mockResolvedToken = { userId: "user-abc", scopes: ["board:read"], tokenId: "t1" };
    const res = await req("POST", `/api/cards/${id}/archive`, { version: 3 });

    expect(res.status).toBe(403);
    expect(rpcCalls).toEqual([]);
  });
});

describe("the other card routes", () => {
  it.each([
    ["PATCH", "/api/cards/a", { version: 3, title: "Renamed" }],
    ["POST", "/api/cards/a/move", { version: 3, column: "backlog" }],
    ["POST", "/api/cards/a/done", { version: 3 }],
  ])("pin: %s %s answers without an archived field", async (method, path, sent) => {
    const res = await req(method, path, sent);

    expect(res.status).toBe(200);
    const body = await res.json() as OkBody<{ card: Record<string, unknown> }>;
    expect(body.data.card.version).toBe(4);
    expect(body.data.card).not.toHaveProperty("archived");
  });

  it("pin: POST /api/cards answers without an archived field", async () => {
    const res = await req("POST", "/api/cards", { title: "Fresh" });

    expect(res.status).toBe(201);
    const body = await res.json() as OkBody<{ card: Record<string, unknown> }>;
    expect(body.data.card.title).toBe("Fresh");
    expect(body.data.card).not.toHaveProperty("archived");
  });

  it.each([
    ["a", false, 3],
    ["z", true, 7],
  ])("pin: GET /api/cards/%s reports archived: %s", async (id, archived, version) => {
    const res = await req("GET", `/api/cards/${id}`);

    expect(res.status).toBe(200);
    const body = await res.json() as OkBody<{ card: Record<string, unknown> }>;
    expect(body.data.card.archived).toBe(archived);
    expect(body.data.card.version).toBe(version);
  });

  it("pin: PATCH does not accept an archive field", async () => {
    const res = await req("PATCH", "/api/cards/a", {
      version: 3, archivedAt: ARCHIVED_AT, archived: true,
    });

    expect(res.status).toBe(400);
    const body = await res.json() as ErrBody;
    expect(body.error.message).toBe("Nothing to update");
    expect(rpcCalls).toEqual([]);
  });

  it("pin: PATCH on an archived card edits it and leaves it archived", async () => {
    const res = await req("PATCH", "/api/cards/z", { version: 7, title: "Renamed" });

    expect(res.status).toBe(200);
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0].args.p_patch).toEqual({ title: "Renamed" });
  });
});
