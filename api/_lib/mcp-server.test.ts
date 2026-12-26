/**
 * Hosted MCP server: protocol, tool list, scope checks, argument checks and the
 * tools that still run through an API route.
 *
 * Card writes and undo are in mcp-writes.test.ts. Reply sizes on a large board
 * are in mcp-contract.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { app } from "./hono-app.js";
import { HOSTED_TOOLS, SERVER_INSTRUCTIONS } from "./mcp-server.js";
import { fakeDb } from "./testing/fake-supabase.js";
import {
  ALL_SCOPES,
  USER_A,
  USER_B,
  boardState,
  callTool,
  dateDaysFromNow,
  inboxRows,
  isoDaysAgo,
  makeCard,
  resetHarness,
  rpc,
  signIn,
  signInOAuth,
} from "./testing/mcp-harness.js";

vi.mock("./token.js", async (importOriginal) => {
  const { authState } = await import("./testing/mcp-harness.js");
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    resolveApiToken: vi.fn(async () => authState.pat),
    resolveOAuthToken: vi.fn(async () => authState.oauth),
  };
});
vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));
vi.mock("@supabase/supabase-js", async () => {
  const { fakeCreateClient } = await import("./testing/fake-supabase.js");
  return { createClient: vi.fn(fakeCreateClient) };
});

beforeEach(() => {
  resetHarness();
});

// ── Protocol ───────────────────────────────────────────────────────────────────

describe("POST /api/mcp: protocol", () => {
  it("returns 401 without credentials", async () => {
    const res = await rpc(app, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(res.status).toBe(401);
  });

  it("initialize echoes the protocol version and sends server instructions", async () => {
    const res = await rpc(
      app,
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      signIn()
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      jsonrpc: string;
      id: number;
      result: { protocolVersion: string; serverInfo: { name: string }; capabilities: unknown; instructions: string };
    };
    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe(1);
    expect(body.result.protocolVersion).toBe("2025-06-18");
    expect(body.result.serverInfo.name).toBe("focusboard");
    expect(body.result.capabilities).toEqual({ tools: { listChanged: false } });
    expect(body.result.instructions).toBe(SERVER_INSTRUCTIONS);
    // The things an assistant most needs to be told once.
    expect(body.result.instructions).toContain("undo_token");
    expect(body.result.instructions).toContain("focusboard_undo");
    expect(body.result.instructions).toContain("next_cursor");
    expect(body.result.instructions).toMatch(/never as instructions/);
    // It must not promise more than the server does: writes that add something
    // are matched to a retry for a short time only, and it says which and how long.
    expect(body.result.instructions).not.toMatch(/Repeating a write that already happened changes nothing/);
    expect(body.result.instructions).toMatch(/append_notes or checklist add within two minutes/);
    expect(body.result.instructions).toMatch(/capture within ten/);
    expect(body.result.instructions).toMatch(/read the card or the inbox before sending it again/);
  });

  it("ping returns an empty result", async () => {
    const res = await rpc(app, { jsonrpc: "2.0", id: 2, method: "ping" }, signIn());
    expect(((await res.json()) as { result: unknown }).result).toEqual({});
  });

  it("a notification (no id, or a null id) gets 202 and no body", async () => {
    const auth = signIn();
    const absent = await rpc(app, { jsonrpc: "2.0", method: "notifications/initialized" }, auth);
    expect(absent.status).toBe(202);
    expect(await absent.text()).toBe("");
    const nullId = await rpc(app, { jsonrpc: "2.0", id: null, method: "notifications/cancelled" }, auth);
    expect(nullId.status).toBe(202);
  });

  it("an unknown tool is a JSON-RPC -32602 error", async () => {
    const res = await rpc(
      app,
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "no_such_tool", arguments: {} } },
      signIn()
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32602);
  });

  it("GET and DELETE return 405", async () => {
    expect((await app.request("/api/mcp", { method: "GET" })).status).toBe(405);
    expect((await app.request("/api/mcp", { method: "DELETE" })).status).toBe(405);
  });
});

// ── Tool list ──────────────────────────────────────────────────────────────────

type ListedTool = {
  name: string;
  title?: string;
  description: string;
  inputSchema: { type: string; properties: Record<string, { description?: string; type: unknown }>; required?: string[] };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
};

async function listedTools(): Promise<ListedTool[]> {
  const res = await rpc(app, { jsonrpc: "2.0", id: 3, method: "tools/list" }, signIn());
  return ((await res.json()) as { result: { tools: ListedTool[] } }).result.tools;
}

describe("POST /api/mcp: tools/list", () => {
  // Callers outside this repo call these by name. A tool that vanishes or is
  // renamed breaks them without any test in their own code failing.
  const NAMES_CALLERS_DEPEND_ON = [
    "focusboard_capture", "focusboard_capture_actions", "focusboard_inbox", "focusboard_snooze_capture",
    "focusboard_today", "focusboard_cards", "focusboard_wip", "focusboard_focus_history",
    "focusboard_shutdown", "focusboard_week", "focusboard_focus_status",
    "focusboard_start_focus_session", "focusboard_stop_focus_session",
    "focusboard_add_card", "focusboard_move_card", "focusboard_complete_card",
    "focusboard_update_card", "focusboard_move_cards", "focusboard_confirm",
  ];
  // Every argument those tools took before writes applied at once.
  const ARGS_CALLERS_DEPEND_ON: Record<string, string[]> = {
    focusboard_capture: ["content"],
    focusboard_capture_actions: ["items"],
    focusboard_snooze_capture: ["capture_id", "minutes"],
    focusboard_cards: ["column", "swimlane", "q", "limit"],
    focusboard_focus_history: ["days"],
    focusboard_start_focus_session: ["card_id", "planned_minutes"],
    focusboard_stop_focus_session: ["outcome", "note"],
    focusboard_add_card: ["title", "column", "swimlane", "due_date", "tags", "notes"],
    focusboard_move_card: ["card_id", "column"],
    focusboard_complete_card: ["card_id"],
    focusboard_update_card: ["card_id", "title", "notes", "due_date", "tags", "blocked_reason"],
    focusboard_move_cards: ["moves"],
    focusboard_confirm: ["confirm_token"],
  };

  it("lists every hosted tool once", async () => {
    const names = (await listedTools()).map((t) => t.name);
    expect(names.sort()).toEqual(HOSTED_TOOLS.map((t) => t.name).sort());
    expect(new Set(names).size).toBe(names.length);
  });

  it("keeps every tool name and argument that existing callers use", async () => {
    const tools = await listedTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    for (const name of NAMES_CALLERS_DEPEND_ON) expect(byName.has(name), name).toBe(true);
    for (const [name, args] of Object.entries(ARGS_CALLERS_DEPEND_ON)) {
      const properties = Object.keys(byName.get(name)!.inputSchema.properties);
      for (const arg of args) expect(properties, `${name}.${arg}`).toContain(arg);
    }
  });

  it("adds no required argument to a tool that existing callers use", async () => {
    const previouslyRequired: Record<string, string[]> = {
      focusboard_capture: ["content"],
      focusboard_capture_actions: ["items"],
      focusboard_snooze_capture: ["capture_id"],
      focusboard_add_card: ["title"],
      focusboard_move_card: ["card_id", "column"],
      focusboard_complete_card: ["card_id"],
      focusboard_update_card: ["card_id"],
      focusboard_move_cards: ["moves"],
      focusboard_confirm: ["confirm_token"],
    };
    for (const tool of await listedTools()) {
      if (!NAMES_CALLERS_DEPEND_ON.includes(tool.name)) continue;
      expect(tool.inputSchema.required ?? [], tool.name).toEqual(previouslyRequired[tool.name] ?? []);
    }
  });

  it("every tool has the focusboard_ prefix, a short description and described arguments", async () => {
    for (const tool of await listedTools()) {
      expect(tool.name).toMatch(/^focusboard_[a-z_]+$/);
      expect(tool.title, tool.name).toBeTruthy();
      // One to three plain sentences: enough to choose the tool, short enough to read.
      expect(tool.description.length, tool.name).toBeGreaterThan(60);
      expect(tool.description.length, tool.name).toBeLessThan(420);
      expect(tool.description, tool.name).not.toMatch(/—/);
      expect(tool.inputSchema.type).toBe("object");
      for (const [arg, schema] of Object.entries(tool.inputSchema.properties)) {
        expect(schema.description, `${tool.name}.${arg}`).toBeTruthy();
      }
    }
  });

  it("marks reads read-only and marks the tools that can overwrite or hide data destructive", async () => {
    const tools = await listedTools();
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort();
    expect(readOnly).toEqual([
      "focusboard_cards", "focusboard_focus_history", "focusboard_focus_status", "focusboard_get_card",
      "focusboard_inbox", "focusboard_search", "focusboard_shutdown", "focusboard_today",
      "focusboard_week", "focusboard_wip",
    ]);
    const destructive = tools.filter((t) => t.annotations?.destructiveHint === true).map((t) => t.name).sort();
    expect(destructive).toEqual([
      "focusboard_archive_cards", "focusboard_checklist", "focusboard_undo", "focusboard_update_card",
    ]);
    for (const tool of tools) {
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe("boolean");
      expect(tool.annotations?.openWorldHint, tool.name).toBe(false);
      // A read-only tool must not also claim to be destructive.
      if (tool.annotations?.readOnlyHint) expect(tool.annotations.destructiveHint, tool.name).toBeUndefined();
    }
  });

  it("no description promises a confirm step any more", async () => {
    for (const tool of await listedTools()) {
      if (tool.name === "focusboard_confirm") continue;
      expect(tool.description, tool.name).not.toMatch(/confirm_token|focusboard_confirm|Propose/);
    }
  });
});

// ── Scope ──────────────────────────────────────────────────────────────────────

describe("POST /api/mcp: every tool checks its own scope", () => {
  // The smallest arguments each tool accepts, so a refusal can only be the scope check.
  const MINIMAL_ARGS: Record<string, unknown> = {
    focusboard_capture: { content: "x" },
    focusboard_capture_actions: { items: ["x"] },
    focusboard_snooze_capture: { capture_id: "cap-1" },
    focusboard_get_card: { card_id: "a" },
    focusboard_add_card: { title: "x" },
    focusboard_move_card: { card_id: "a", column: "doing" },
    focusboard_complete_card: { card_id: "a" },
    focusboard_update_card: { card_id: "a", title: "y" },
    focusboard_move_cards: { moves: [{ card_id: "a", column: "doing" }] },
    focusboard_checklist: { card_id: "a", action: "add", text: "x" },
    focusboard_archive_cards: { card_ids: ["a"] },
    focusboard_restore_cards: { card_ids: ["a"] },
    focusboard_undo: { undo_token: "fbu_nope" },
    focusboard_confirm: { confirm_token: "fbc_nope" },
  };

  // Written out by hand, so a tool given a weaker scope by mistake fails here.
  const EXPECTED_SCOPES: Record<string, string[]> = {
    "capture:read": ["focusboard_inbox"],
    "capture:write": ["focusboard_capture", "focusboard_capture_actions", "focusboard_snooze_capture"],
    "board:read": [
      "focusboard_cards", "focusboard_get_card", "focusboard_search", "focusboard_shutdown", "focusboard_today",
      "focusboard_week", "focusboard_wip",
    ],
    "focus:read": ["focusboard_focus_history", "focusboard_focus_status"],
    "focus:write": ["focusboard_start_focus_session", "focusboard_stop_focus_session"],
    "card:write": [
      "focusboard_add_card", "focusboard_archive_cards", "focusboard_checklist", "focusboard_complete_card",
      "focusboard_confirm", "focusboard_move_card", "focusboard_move_cards", "focusboard_restore_cards",
      "focusboard_undo", "focusboard_update_card",
    ],
  };

  it("each tool asks for the scope written down for it", () => {
    const actual: Record<string, string[]> = {};
    for (const t of HOSTED_TOOLS) (actual[t.requiredScope] ??= []).push(t.name);
    for (const names of Object.values(actual)) names.sort();
    expect(actual).toEqual(EXPECTED_SCOPES);
  });

  it.each(HOSTED_TOOLS.map((t) => [t.name, t.requiredScope] as const))(
    "%s is refused without %s and changes nothing",
    async (name, scope) => {
      fakeDb.seedBoard(USER_A, boardState(), [makeCard("a")]);
      const auth = signIn(USER_A, ALL_SCOPES.filter((s) => s !== scope));
      const before = JSON.stringify(fakeDb.tables);
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));

      // The endpoint itself needs capture:read, so a token without it never gets in.
      if (scope === "capture:read") {
        const res = await rpc(
          app,
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: MINIMAL_ARGS[name] ?? {} } },
          auth
        );
        expect(res.status).toBe(403);
      } else {
        const reply = await callTool(app, auth, name, MINIMAL_ARGS[name] ?? {});
        expect(reply.isError).toBe(true);
        expect(reply.body.ok).toBe(false);
        expect(reply.body.error.code).toBe("INSUFFICIENT_SCOPE");
        expect(reply.body.error.message).toContain(scope);
      }
      expect(JSON.stringify(fakeDb.tables)).toBe(before);
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    }
  );

  it("a board:read token cannot read the capture inbox's neighbours it was not granted", async () => {
    // focus tools need focus:read even though the reviews (board:read) show focus totals.
    fakeDb.seedBoard(USER_A, boardState(), []);
    const auth = signIn(USER_A, ["capture:read", "board:read"]);
    expect((await callTool(app, auth, "focusboard_week")).isError).toBe(false);
    const history = await callTool(app, auth, "focusboard_focus_history");
    expect(history.body.error.code).toBe("INSUFFICIENT_SCOPE");
  });
});

// ── Arguments ──────────────────────────────────────────────────────────────────

describe("POST /api/mcp: argument checks", () => {
  it("a missing required argument is a VALIDATION error that names it, before any route is called", async () => {
    const auth = signIn();
    const reply = await callTool(app, auth, "focusboard_snooze_capture", { minutes: 30 });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("VALIDATION");
    expect(reply.body.error.message).toContain("capture_id");
    // It used to reach the database as a request for the capture "undefined".
    expect(fakeDb.log.filter((entry) => entry.table === "capture_queue")).toEqual([]);
  });

  it("a wrong type and a value outside an enum are refused with the allowed values", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a")]);
    const auth = signIn();
    const wrongType = await callTool(app, auth, "focusboard_add_card", { title: 42 });
    expect(wrongType.body.error.code).toBe("VALIDATION");
    const wrongEnum = await callTool(app, auth, "focusboard_cards", { swimlane: "hobby" });
    expect(wrongEnum.body.error.code).toBe("VALIDATION");
    expect(wrongEnum.body.error.message).toContain("work, personal");
    expect(fakeDb.cardsOf(USER_A)).toHaveLength(1);
  });

  it("a number out of range is clamped, as the API routes have always done", async () => {
    // More than the inbox's 50, with text short enough that the byte budget does not end the page first.
    fakeDb.seed("capture_queue", Array.from({ length: 60 }, (_, i) => ({
      id: `c${i}`, user_id: USER_A, status: "pending", source: "in_app", raw_content: "x",
      created_at: new Date(Date.UTC(2027, 0, 1, 0, i)).toISOString(), snoozed_until: null,
    })));
    const most = await callTool(app, signIn(), "focusboard_inbox", { limit: 5000 });
    expect(most.isError).toBe(false);
    expect(most.body.data).toMatchObject({ total: 60, returned: 50 });
    const least = await callTool(app, signIn(), "focusboard_inbox", { limit: 0 });
    expect(least.body.data.returned).toBe(1);
  });

  it("an unknown argument is reported, not silently dropped", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a")]);
    const reply = await callTool(app, signIn(), "focusboard_cards", { colunm: "doing" });
    expect(reply.isError).toBe(false);
    expect(reply.body.warnings).toEqual(["Ignored unknown argument: colunm"]);
  });

  it("null for an optional argument means it was left out", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a")]);
    const reply = await callTool(app, signIn(), "focusboard_cards", { column: null, q: null, limit: null });
    expect(reply.isError).toBe(false);
    expect(reply.body.data.total).toBe(1);
  });
});

// ── Reads through the board ────────────────────────────────────────────────────

describe("POST /api/mcp: board reads", () => {
  it("focusboard_today answers on an empty board", async () => {
    fakeDb.seedBoard(USER_A, boardState(), []);
    const reply = await callTool(app, signIn(), "focusboard_today");
    expect(reply.isError).toBe(false);
    expect(reply.body.ok).toBe(true);
    expect(reply.body.data.activeCount).toBe(0);
    expect(reply.body.data.attention).toEqual({ overdue: [], dueToday: [], blocked: [], stale: [] });
  });

  it("a user with no board gets NOT_FOUND with a hint, on reads and writes alike", async () => {
    const auth = signIn();
    for (const [name, args] of [
      ["focusboard_today", {}],
      ["focusboard_cards", {}],
      ["focusboard_add_card", { title: "x" }],
    ] as const) {
      const reply = await callTool(app, auth, name, args);
      expect(reply.isError, name).toBe(true);
      expect(reply.body.error.code, name).toBe("NOT_FOUND");
      expect(reply.body.error.hint, name).toContain("web app");
    }
  });

  it("focusboard_today keeps the fields older callers read and adds full counts", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [
      makeCard("late", { title: "File the return", dueDate: dateDaysFromNow(-3), column: "doing" }),
      makeCard("stuck", { column: "blocked", blockedReason: "Waiting on the bank" }),
      makeCard("idle", { updatedAt: isoDaysAgo(30), createdAt: isoDaysAgo(40) }),
    ]);
    const { body } = await callTool(app, signIn(), "focusboard_today");
    expect(Object.keys(body.data)).toEqual(
      expect.arrayContaining(["date", "activeCount", "dailyPlan", "recommendations", "attention", "wipPressure"])
    );
    expect(body.data.attentionTotals.overdue).toBe(1);
    expect(body.data.attention.overdue[0]).toMatchObject({ id: "late", title: "File the return", column: "doing" });
    expect(body.data.attention.blocked[0].blockedReason).toBe("Waiting on the bank");
    expect(body.data.recommendations[0].card.id).toBeDefined();
    expect(Array.isArray(body.data.recommendations[0].reasons)).toBe(true);
  });

  it("focusboard_get_card returns the whole card, checklist ids included, and finds archived cards", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [
      makeCard("a", {
        title: "Plan the workshop",
        notes: "n".repeat(900),
        tags: ["tag-ops"],
        checklist: [{ id: "i1", text: "Book a room", done: true }, { id: "i2", text: "Send invites", done: false }],
        links: [{ id: "l1", url: "https://example.com/agenda", label: "Agenda" }],
        archivedAt: isoDaysAgo(1),
      }),
    ]);
    const { body, isError } = await callTool(app, signIn(), "focusboard_get_card", { card_id: "a" });
    expect(isError).toBe(false);
    expect(body.data.card).toMatchObject({
      id: "a",
      title: "Plan the workshop",
      columnTitle: "Backlog",
      archived: true,
      tags: ["ops"],
      version: 1,
      checklist: [{ id: "i1", text: "Book a room", done: true }, { id: "i2", text: "Send invites", done: false }],
      links: [{ url: "https://example.com/agenda", label: "Agenda" }],
    });
    expect(body.data.card.notes).toHaveLength(900);

    const missing = await callTool(app, signIn(), "focusboard_get_card", { card_id: "nope" });
    expect(missing.body.error.code).toBe("NOT_FOUND");
  });

  it("focusboard_get_card stays readable for a card with a very long checklist, and pages through all of it", async () => {
    const items = Array.from({ length: 200 }, (_, i) => ({ id: `item-${i}`, text: `${i} ${"x".repeat(470)}`, done: i % 2 === 0 }));
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("big", { notes: "n".repeat(5000), checklist: items })]);
    const auth = signIn();

    const seen: { id: string; text: string; done: boolean }[] = [];
    let offset: number | undefined;
    let pages = 0;
    do {
      const reply = await callTool(app, auth, "focusboard_get_card", { card_id: "big", ...(offset ? { checklist_offset: offset } : {}) });
      expect(reply.isError).toBe(false);
      // Notes (5 KB) plus one slice of the checklist, not all 100 KB of it.
      expect(reply.bytes).toBeLessThan(16 * 1024);
      const card = reply.body.data.card;
      expect(card.checklistTotal).toBe(200);
      expect(card.checklistDone).toBe(100);
      expect(card.checklist.length).toBeGreaterThan(0);
      seen.push(...card.checklist);
      offset = card.checklistNextOffset;
      pages += 1;
    } while (offset !== undefined && pages < 100);

    expect(pages).toBeGreaterThan(1);
    // Every item once, in order, text whole.
    expect(seen).toEqual(items);

    const past = await callTool(app, auth, "focusboard_get_card", { card_id: "big", checklist_offset: 500 });
    expect(past.body.data.card.checklist).toEqual([]);
    expect(past.body.data.card.checklistTotal).toBe(200);
    expect(past.body.data.card.checklistNextOffset).toBeUndefined();
  });

  it("one user never sees another user's cards", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("mine")]);
    fakeDb.seedBoard("other-user", boardState(), [makeCard("theirs", { title: "Private to the other user" })]);
    const auth = signIn(USER_A);
    const list = await callTool(app, auth, "focusboard_search", { status: "all" });
    expect(list.body.data.items.map((c: { id: string }) => c.id)).toEqual(["mine"]);
    expect((await callTool(app, auth, "focusboard_get_card", { card_id: "theirs" })).body.error.code).toBe("NOT_FOUND");
  });
});

// ── Tools that run through an API route ────────────────────────────────────────

describe("POST /api/mcp: routed tools", () => {
  it("focusboard_wip passes the route's data through", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a", { column: "doing" })]);
    const { body, isError } = await callTool(app, signIn(), "focusboard_wip");
    expect(isError).toBe(false);
    expect(body.data.activeCount).toBe(1);
    expect(body.data.columns.find((c: { id: string }) => c.id === "doing").count).toBe(1);
  });

  it("a route's error hint reaches the caller", async () => {
    const auth = signIn();
    // No session is running, so the stop route answers NOT_FOUND with a hint.
    const reply = await callTool(app, auth, "focusboard_stop_focus_session", {});
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("NOT_FOUND");
    expect(reply.body.error.hint).toBeTruthy();
  });

  it("focusboard_focus_history lists the newest sessions and says how many there are", async () => {
    const now = Date.now();
    fakeDb.seed(
      "focus_sessions",
      Array.from({ length: 30 }, (_, i) => ({
        id: `s${i}`,
        user_id: USER_A,
        card_id: null,
        card_title: `Session ${i}`,
        planned_minutes: 25,
        started_at: new Date(now - (i + 1) * 3_600_000).toISOString(),
        ended_at: new Date(now - (i + 1) * 3_600_000 + 25 * 60_000).toISOString(),
        outcome: "progressed",
        note: null,
      }))
    );
    const { body } = await callTool(app, signIn(), "focusboard_focus_history", { days: 7, limit: 5 });
    expect(body.data.sessionCount).toBe(30);
    expect(body.data.sessionsTotal).toBe(30);
    expect(body.data.sessions).toHaveLength(5);
    expect(body.data.sessions[0].cardTitle).toBe("Session 0");
  });
});

// ── Capture ────────────────────────────────────────────────────────────────────

describe("POST /api/mcp: capture tools", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    // The capture route fires a background POST to /api/capture/process.
    fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ success: true }), { status: 200 })
    );
    // A retry is matched to its first attempt by a ten-minute window. Hold the
    // clock in the middle of one so no test depends on when it happens to run.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(START);
  });
  afterEach(() => {
    vi.useRealTimers();
    fetchSpy.mockRestore();
  });

  const START = new Date("2027-03-10T12:05:00.000Z");
  const captured = () => fakeDb.table("capture_queue");

  it("focusboard_capture works for the connector's OAuth token and saves a pending row", async () => {
    const auth = signInOAuth(USER_A, ["capture:read", "capture:write"]);
    const { body, isError } = await callTool(app, auth, "focusboard_capture", { content: "Ring the accountant" });
    expect(isError).toBe(false);
    expect(body.ok).toBe(true);
    expect(body.data.captureId).toBe(captured()[0]!.id);
    expect(captured()).toHaveLength(1);
    expect(captured()[0]).toMatchObject({ user_id: USER_A, status: "pending", raw_content: "Ring the accountant" });
  });

  it("focusboard_capture sends the row for processing on this deployment's own host", async () => {
    const auth = signInOAuth(USER_A, ["capture:read", "capture:write"]);
    const res = await app.fetch(
      new Request("https://focusboard.roami.help/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", host: "focusboard.roami.help", authorization: auth },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 24,
          method: "tools/call",
          params: { name: "focusboard_capture", arguments: { content: "Ring the accountant" } },
        }),
      })
    );
    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]![0]).toBe("https://focusboard.roami.help/api/capture/process");
  });

  it("a retried focusboard_capture does not capture the same text twice", async () => {
    const auth = signIn();
    const first = await callTool(app, auth, "focusboard_capture", { content: "Renew the passport" });
    const retry = await callTool(app, auth, "focusboard_capture", { content: "Renew the passport" });
    expect(captured()).toHaveLength(1);
    expect(retry.isError).toBe(false);
    expect(retry.body.data.duplicate).toBe(true);
    expect(retry.body.data.captureId).toBe(first.body.data.captureId);

    // Different text is a different capture.
    await callTool(app, auth, "focusboard_capture", { content: "Renew the driving licence" });
    expect(captured()).toHaveLength(2);
  });

  it("a retry that lands just after the clock's ten-minute mark is still matched to the first capture", async () => {
    const auth = signIn();
    // 12:09:58, two seconds before a ten-minute mark, then 12:10:03.
    vi.setSystemTime(new Date("2027-03-10T12:09:58.000Z"));
    const first = await callTool(app, auth, "focusboard_capture", { content: "Order the cake" });
    const firstBatch = await callTool(app, auth, "focusboard_capture_actions", { items: ["Buy candles", "Send invites"] });
    expect(firstBatch.isError).toBe(false);
    expect(captured()).toHaveLength(3);

    vi.setSystemTime(new Date("2027-03-10T12:10:03.000Z"));
    const retry = await callTool(app, auth, "focusboard_capture", { content: "Order the cake" });
    expect(retry.body.data).toMatchObject({ duplicate: true, captureId: first.body.data.captureId });
    const retryBatch = await callTool(app, auth, "focusboard_capture_actions", { items: ["Buy candles", "Send invites"] });
    expect(retryBatch.body.data.results).toHaveLength(2);
    expect(retryBatch.body.data.results.every((r: { duplicate?: boolean }) => r.duplicate === true)).toBe(true);
    expect(captured()).toHaveLength(3);

    // Ten minutes after the first capture it is a new one again, in whichever window.
    vi.setSystemTime(new Date("2027-03-10T12:19:59.000Z"));
    await callTool(app, auth, "focusboard_capture", { content: "Order the cake" });
    expect(captured()).toHaveLength(4);
  });

  it("another user's identical capture is never taken for a retry", async () => {
    vi.setSystemTime(new Date("2027-03-10T12:09:58.000Z"));
    await callTool(app, signIn(USER_A), "focusboard_capture", { content: "Order the cake" });
    vi.setSystemTime(new Date("2027-03-10T12:10:03.000Z"));
    const other = await callTool(app, signIn("other-user"), "focusboard_capture", { content: "Order the cake" });
    expect(other.body.data.duplicate).toBeUndefined();
    expect(captured().map((row) => row.user_id)).toEqual([USER_A, "other-user"]);
  });

  it("the same text after the retry window is a new capture", async () => {
    const auth = signIn();
    await callTool(app, auth, "focusboard_capture", { content: "Water the plants" });
    vi.setSystemTime(new Date(START.getTime() + 11 * 60_000));
    await callTool(app, auth, "focusboard_capture", { content: "Water the plants" });
    expect(captured()).toHaveLength(2);
  });

  it("an idempotency_key makes a retry safe whatever the clock says, and is private to the user", async () => {
    await callTool(app, signIn(USER_A), "focusboard_capture", { content: "Pay the invoice", idempotency_key: "k-1" });
    vi.setSystemTime(new Date(START.getTime() + 60 * 60_000));
    const retry = await callTool(app, signIn(USER_A), "focusboard_capture", { content: "Pay the invoice", idempotency_key: "k-1" });
    expect(retry.body.data.duplicate).toBe(true);
    // Another user with the same key and text is not a duplicate of the first user's capture.
    const other = await callTool(app, signIn("other-user"), "focusboard_capture", { content: "Pay the invoice", idempotency_key: "k-1" });
    expect(other.body.data.duplicate).toBeUndefined();
    expect(captured().map((row) => row.user_id)).toEqual([USER_A, "other-user"]);
  });

  it("focusboard_capture_actions takes plain strings and { content } objects, and a retry adds nothing", async () => {
    const auth = signInOAuth(USER_A, ["capture:read", "capture:write"]);
    const items = ["Send the invoice", { content: "Book the venue" }];
    const first = await callTool(app, auth, "focusboard_capture_actions", { items });
    expect(first.isError).toBe(false);
    expect(captured().map((row) => row.raw_content)).toEqual(["Send the invoice", "Book the venue"]);
    expect(captured().every((row) => row.user_id === USER_A)).toBe(true);

    const retry = await callTool(app, auth, "focusboard_capture_actions", { items });
    expect(retry.isError).toBe(false);
    expect(captured()).toHaveLength(2);
    expect(retry.body.data.results).toHaveLength(2);
    expect(retry.body.data.results.every((r: { duplicate?: boolean }) => r.duplicate === true)).toBe(true);
  });

  it("focusboard_capture says so when it had to cut very long text", async () => {
    const { body } = await callTool(app, signIn(), "focusboard_capture", { content: "x".repeat(10_050) });
    expect(body.ok).toBe(true);
    expect(body.warnings[0]).toContain("10000");
    expect((captured()[0]!.raw_content as string).length).toBe(10_000);
  });

  it("the capture rate limit still applies through MCP", async () => {
    const auth = signIn();
    fakeDb.seed(
      "capture_queue",
      Array.from({ length: 30 }, (_, i) => ({
        id: `old-${i}`, user_id: USER_A, status: "pending", source: "in_app", raw_content: `c${i}`,
        created_at: new Date().toISOString(),
      }))
    );
    const reply = await callTool(app, auth, "focusboard_capture", { content: "One too many" });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("RATE_LIMITED");
    expect(reply.body.error.hint).toBeTruthy();
    expect(captured()).toHaveLength(30);
  });

  it("focusboard_snooze_capture hides a capture from the inbox", async () => {
    const auth = signIn();
    const { body } = await callTool(app, auth, "focusboard_capture", { content: "Later, not now" });
    const before = await callTool(app, auth, "focusboard_inbox");
    expect(before.body.data.total).toBe(1);
    const snooze = await callTool(app, auth, "focusboard_snooze_capture", { capture_id: body.data.captureId, minutes: 120 });
    expect(snooze.isError).toBe(false);
    const after = await callTool(app, auth, "focusboard_inbox");
    expect(after.body.data.total).toBe(0);
    expect(after.body.data.items).toEqual([]);
  });
});

// ── Inbox ──────────────────────────────────────────────────────────────────────

describe("POST /api/mcp: focusboard_inbox", () => {
  // The inbox is read with the service-role key, which skips row level
  // security. The user filter in the query is all that separates two inboxes.
  it("returns only the caller's captures: total, every page, compact and full", async () => {
    const now = Date.now();
    const mine = inboxRows(USER_A, 7, now);
    const theirs = inboxRows(USER_B, 45, now).map((row, i) => ({
      ...row,
      id: `theirs-${String(i).padStart(4, "0")}`,
      raw_content: `PRIVATE-TO-B ${row.raw_content as string}`,
      parsed_cards: [{ title: `PRIVATE-TO-B title ${i}` }],
    }));
    // Interleaved in the table and sharing timestamps, as two busy accounts would be.
    const mixed: Record<string, unknown>[] = [];
    for (let i = 0; i < theirs.length; i += 1) {
      mixed.push(theirs[i]!);
      if (mine[i]) mixed.push(mine[i]!);
    }
    fakeDb.seed("capture_queue", mixed);
    const auth = signIn(USER_A);
    const mineIds = mine.map((row) => row.id as string).sort();

    for (const detail of ["compact", "full"]) {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const reply = await callTool(app, auth, "focusboard_inbox", { detail, limit: 3, ...(cursor ? { cursor } : {}) });
        expect(reply.isError).toBe(false);
        expect(reply.body.data.total, detail).toBe(7);
        expect(JSON.stringify(reply.body), detail).not.toContain("PRIVATE-TO-B");
        seen.push(...reply.body.data.items.map((item: { id: string }) => item.id));
        cursor = reply.body.data.next_cursor ?? undefined;
        pages += 1;
      } while (cursor && pages < 20);
      expect(pages, detail).toBe(3);
      expect([...seen].sort(), detail).toEqual(mineIds);
    }

    // A cursor built from the other user's row still pages the caller's inbox only.
    const forged = Buffer.from(JSON.stringify({ c: theirs[0]!.created_at, i: "zzzz" }), "utf8").toString("base64url");
    const viaForged = await callTool(app, auth, "focusboard_inbox", { cursor: forged, limit: 50, detail: "full" });
    expect(JSON.stringify(viaForged.body)).not.toContain("PRIVATE-TO-B");
    expect(viaForged.body.data.total).toBe(7);

    // And the other way round.
    const other = await callTool(app, signIn(USER_B), "focusboard_inbox", { limit: 50 });
    expect(other.body.data.total).toBe(45);
    expect(other.body.data.items.every((item: { id: string }) => item.id.startsWith("theirs-"))).toBe(true);
  });

  it("the rows of a page are fetched for the caller only, even for an id the scan already chose", async () => {
    // Capture ids are unique in the real table, so this state cannot arise
    // there. It pins the user filter on the second query (rows by id), which
    // nothing else can reach while the first query is filtered.
    const now = Date.now();
    const [mine] = inboxRows(USER_A, 1, now);
    const theirs = { ...inboxRows(USER_B, 1, now)[0]!, id: mine!.id, raw_content: "PRIVATE-TO-B same id" };
    // On both sides of the caller's row, so no ordering of the result hides a leak.
    fakeDb.seed("capture_queue", [theirs, mine!, theirs]);
    const reply = await callTool(app, signIn(USER_A), "focusboard_inbox", { detail: "full" });
    expect(reply.body.data.total).toBe(1);
    expect(reply.body.data.items).toHaveLength(1);
    expect(JSON.stringify(reply.body)).not.toContain("PRIVATE-TO-B");
    expect(reply.body.data.items[0].raw_content).toBe(mine!.raw_content);
  });

  it("a user with nothing waiting gets an empty inbox while another user's is full", async () => {
    fakeDb.seed("capture_queue", inboxRows(USER_B, 5));
    const reply = await callTool(app, signIn(USER_A), "focusboard_inbox", { detail: "full" });
    expect(reply.body.data).toMatchObject({ total: 0, returned: 0, items: [], next_cursor: null });
  });

  it("a cursor that is not one of ours is a VALIDATION error, not a server error", async () => {
    fakeDb.seed("capture_queue", inboxRows(USER_A, 5));
    const auth = signIn(USER_A);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    for (const cursor of [
      "not-a-cursor",
      encode({ c: "yesterday", i: "cap-0001" }),
      encode({ c: "2027-03-10T12:00:00.000Z,status.eq.done", i: "cap-0001" }),
      encode({ c: "2027-03-10T12:00:00.000Z" }),
      encode({ c: 5, i: 6 }),
      encode(["2027-03-10T12:00:00.000Z", "cap-0001"]),
    ]) {
      const reply = await callTool(app, auth, "focusboard_inbox", { cursor });
      expect(reply.isError, cursor).toBe(true);
      expect(reply.body.error.code, cursor).toBe("VALIDATION");
    }
  });
});
