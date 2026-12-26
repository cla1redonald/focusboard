/**
 * MCP contract tests. They run locally and in CI, never against a live board.
 *
 * 1. Tool names. Every tool the CLI's stdio server offers is also offered by
 *    the hosted server, under the same name, so an agent can move between the
 *    two. The hosted server may offer more: those are listed here by name, so
 *    adding one is a deliberate edit and not an accident.
 *
 * 2. Reply sizes. On a board with 221 cards in play, every read has to fit
 *    comfortably in a model's context. The budgets below are the contract; the
 *    fixture is invented data shaped like a board in real use (long titles,
 *    long notes), with done and archived cards on top of the 221.
 *
 * The CLI import is allowed here: the rule against importing cli/ applies to
 * api/ runtime code, and test files are left out of the Vercel build.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { app } from "./hono-app.js";
import { HOSTED_TOOLS } from "./mcp-server.js";
import { fakeDb } from "./testing/fake-supabase.js";
import {
  BIG_BOARD,
  USER_A,
  bigBoardCards,
  boardState,
  callTool,
  inboxRows,
  resetHarness,
  signIn,
  type ToolReply,
} from "./testing/mcp-harness.js";
// @ts-expect-error cli/ is outside the api tsconfig; the import works at runtime.
import { MCP_TOOLS } from "../../cli/src/mcp-tools.js";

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

// ── Tool names ─────────────────────────────────────────────────────────────────

/** Tools only the hosted server has. The CLI can gain them later. */
const HOSTED_ONLY = [
  "focusboard_archive_cards",
  "focusboard_checklist",
  "focusboard_get_card",
  "focusboard_restore_cards",
  "focusboard_search",
  "focusboard_undo",
];

describe("MCP surface contract: hosted tools cover the CLI tools", () => {
  const hosted = HOSTED_TOOLS.map((t) => t.name);
  const cli = (MCP_TOOLS as { name: string }[]).map((t) => t.name);

  it("every CLI tool exists on the hosted server under the same name", () => {
    const missing = cli.filter((name) => !hosted.includes(name));
    expect(missing, `CLI tools missing from the hosted server: ${missing.join(", ")}`).toEqual([]);
  });

  it("the hosted server adds exactly the tools listed as hosted-only", () => {
    const extra = hosted.filter((name) => !cli.includes(name)).sort();
    expect(extra).toEqual(HOSTED_ONLY);
    expect(hosted.length).toBe(cli.length + HOSTED_ONLY.length);
  });
});

// ── Reply sizes on a board with 221 cards in play ──────────────────────────────

const SUMMARY_BUDGET = 5 * 1024;
const PAGE_BUDGET = 10 * 1024;
const INBOX_COUNT = 137;

type Item = { id: string; title?: string };

describe("MCP reply sizes on a board with 221 cards in play", () => {
  let auth = "";
  const tool = (name: string, args: unknown = {}) => callTool(app, auth, name, args);

  beforeEach(() => {
    // A fixed Wednesday noon: "today" and "this week" then mean the same thing
    // on every run, and a size failure reproduces byte for byte.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-10T12:00:00.000Z"));
    resetHarness();
    auth = signIn(USER_A);
    const now = Date.now();
    fakeDb.seedBoard(USER_A, boardState(), bigBoardCards(now));
    fakeDb.seed("capture_queue", inboxRows(USER_A, INBOX_COUNT, now));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("the fixture is the size the budgets are written for", () => {
    const all = fakeDb.cardsOf(USER_A);
    expect(all).toHaveLength(BIG_BOARD.all);
    const inPlay = all.filter((c) => !("archivedAt" in c) && c.column !== "done");
    // The number the budgets are about: cards on the board and not finished.
    expect(inPlay).toHaveLength(221);
    // Sending the cards in play whole would be well over ten times a page budget.
    expect(Buffer.byteLength(JSON.stringify(inPlay), "utf8")).toBeGreaterThan(120 * 1024);
    expect(all.filter((c) => "archivedAt" in c)).toHaveLength(25);
    expect(all.filter((c) => !("archivedAt" in c) && c.column === "done")).toHaveLength(45);
  });

  it.each(["focusboard_today", "focusboard_week", "focusboard_shutdown"])("%s fits in 5 KB", async (name) => {
    const reply = await tool(name);
    expect(reply.isError).toBe(false);
    expect(reply.bytes).toBeLessThan(SUMMARY_BUDGET);
    // Small because it is trimmed, not because it is empty.
    expect(reply.bytes).toBeGreaterThan(800);
  });

  it("today caps each list and gives the full count beside it", async () => {
    const { body } = await tool("focusboard_today");
    const data = body.data;
    expect(data.activeCount).toBe(221);
    expect(data.attentionTotals.overdue).toBeGreaterThan(data.attention.overdue.length);
    expect(data.attention.overdue.length).toBeGreaterThan(0);
    expect(data.recommendations.length).toBeGreaterThan(0);
    for (const row of data.attention.overdue as Item[]) {
      expect(row.id).toBeTruthy();
      expect(row.title).toBeTruthy();
    }
    // The true number of late cards, checked against the search tool.
    const late = await tool("focusboard_search", { late: true, limit: 1 });
    expect(data.attentionTotals.overdue).toBe(late.body.data.total);
  });

  it("the week reports every completion in its count while listing only some", async () => {
    const { body } = await tool("focusboard_week");
    // Every finished card was completed in the last few hours and none is in the
    // metrics blob. Finished cards that were archived afterwards still count.
    const finished = fakeDb.cardsOf(USER_A).filter((c) => c.column === "done" && typeof c.completedAt === "string");
    expect(finished.length).toBeGreaterThan(45);
    expect(body.data.completedCount).toBe(finished.length);
    expect(body.data.completedThisWeek.length).toBeLessThan(body.data.completedCount);
  });

  // What each call should match, worked out from the fixture rows and not by the
  // code under test, so a reply that leaves rows out and counts what is left fails.
  type Fixture = Record<string, unknown>;
  const onBoard = (c: Fixture) => !c.archivedAt;
  const inPlay = (c: Fixture) => onBoard(c) && c.column !== "done";
  const due = (c: Fixture) => (typeof c.dueDate === "string" ? c.dueDate : null);
  const everyCapture = () => fakeDb.table("capture_queue").map((r) => r.id as string);
  const cardsWhere = (keep: (c: Fixture) => boolean) => () => fakeDb.cardsOf(USER_A).filter(keep).map((c) => c.id as string);

  const LIST_CALLS: [string, string, Record<string, unknown>, () => string[]][] = [
    ["cards, default", "focusboard_cards", {}, cardsWhere(inPlay)],
    ["cards, largest limit", "focusboard_cards", { limit: 200 }, cardsWhere(inPlay)],
    ["cards, full detail", "focusboard_cards", { detail: "full" }, cardsWhere(inPlay)],
    ["cards, full detail, largest limit", "focusboard_cards", { detail: "full", limit: 200 }, cardsWhere(inPlay)],
    ["cards in one column", "focusboard_cards", { column: "backlog", limit: 200 }, cardsWhere((c) => inPlay(c) && c.column === "backlog")],
    ["search, everything", "focusboard_search", { status: "all", limit: 200 }, cardsWhere(() => true)],
    ["search, everything, full detail", "focusboard_search", { status: "all", detail: "full", limit: 200 }, cardsWhere(() => true)],
    ["search, text", "focusboard_search", { q: "report", status: "all", limit: 200 }, cardsWhere((c) => /report/i.test(`${String(c.title)} ${String(c.notes ?? "")}`))],
    ["search, late", "focusboard_search", { late: true, limit: 200 }, cardsWhere((c) => inPlay(c) && due(c) !== null && due(c)! < "2027-03-10")],
    ["search, undated", "focusboard_search", { undated: true, limit: 200 }, cardsWhere((c) => inPlay(c) && due(c) === null)],
    ["search, by tag", "focusboard_search", { tag: "ops", status: "all", limit: 200 }, cardsWhere((c) => ((c.tags as string[] | undefined) ?? []).includes("tag-ops"))],
    ["search, done", "focusboard_search", { status: "done", sort: "touched", limit: 200 }, cardsWhere((c) => onBoard(c) && c.column === "done")],
    ["search, archived", "focusboard_search", { status: "archived", limit: 200 }, cardsWhere((c) => !onBoard(c))],
    ["inbox, default", "focusboard_inbox", {}, everyCapture],
    ["inbox, largest limit", "focusboard_inbox", { limit: 200 }, everyCapture],
    ["inbox, full detail", "focusboard_inbox", { detail: "full", limit: 200 }, everyCapture],
  ];

  it.each(LIST_CALLS)("%s: every page fits in 10 KB and paging reaches every row once", async (_label, name, args, matching) => {
    const expected = matching();
    expect(expected.length).toBeGreaterThan(0);
    const seen: string[] = [];
    let cursor: string | undefined;
    let total = -1;
    let pages = 0;
    do {
      const reply: ToolReply = await tool(name, cursor ? { ...args, cursor } : args);
      expect(reply.isError).toBe(false);
      expect(reply.bytes).toBeLessThan(PAGE_BUDGET);
      const data = reply.body.data;
      if (total === -1) total = data.total;
      // The total is the same on every page: it counts the matches, not the page.
      expect(data.total).toBe(total);
      expect(data.returned).toBe(data.items.length);
      expect(data.items.length).toBeGreaterThan(0);
      seen.push(...(data.items as Item[]).map((row) => row.id));
      cursor = data.next_cursor ?? undefined;
      pages += 1;
    } while (cursor && pages < 100);

    expect(cursor).toBeUndefined();
    expect(total).toBe(expected.length);
    expect([...seen].sort()).toEqual([...expected].sort());
  });

  it("list totals are the real counts", async () => {
    expect((await tool("focusboard_cards")).body.data.total).toBe(221);
    expect((await tool("focusboard_search", { status: "all" })).body.data.total).toBe(BIG_BOARD.all);
    expect((await tool("focusboard_search", { status: "archived" })).body.data.total).toBe(25);
    expect((await tool("focusboard_search", { status: "done" })).body.data.total).toBe(45);
  });

  it("the inbox reports its true total, not the size of the page", async () => {
    const first = await tool("focusboard_inbox");
    expect(first.body.data.total).toBe(INBOX_COUNT);
    expect(first.body.data.returned).toBeLessThan(INBOX_COUNT);
    expect(first.body.data.next_cursor).toBeTruthy();

    // It was capped at 50 before, with the cap reported as the total.
    const small = await tool("focusboard_inbox", { limit: 3 });
    expect(small.body.data.returned).toBe(3);
    expect(small.body.data.total).toBe(INBOX_COUNT);
  });

  it("a compact row carries what is needed to pick a card and nothing long", async () => {
    const { body } = await tool("focusboard_cards", { limit: 200 });
    for (const row of body.data.items as Record<string, unknown>[]) {
      expect(Object.keys(row).sort().filter((k) => !["dueDate", "tags", "flags"].includes(k))).toEqual([
        "column", "id", "swimlane", "title", "touchedDays",
      ]);
      expect((row.title as string).length).toBeLessThanOrEqual(101);
      expect(row.notes).toBeUndefined();
    }
    // Column ids and titles come once, not on every row.
    expect(body.data.columns.map((c: { id: string }) => c.id)).toContain("todo-col-7f3a");
  });

  it("a cursor from one query is refused by another", async () => {
    const first = await tool("focusboard_cards", { limit: 10 });
    const wrong = await tool("focusboard_search", { late: true, cursor: first.body.data.next_cursor });
    expect(wrong.isError).toBe(true);
    expect(wrong.body.error.code).toBe("VALIDATION");
    const garbage = await tool("focusboard_cards", { cursor: "not-a-cursor" });
    expect(garbage.body.error.code).toBe("VALIDATION");
  });

  it("paging does not skip or repeat a row when a card is added or archived between pages", async () => {
    const first = await tool("focusboard_cards", { limit: 20 });
    const firstIds = (first.body.data.items as Item[]).map((row) => row.id);
    // The board changes under the reader: one row on the first page goes, a new card arrives.
    const archived = await tool("focusboard_archive_cards", { card_ids: [firstIds[3]] });
    expect(archived.isError).toBe(false);
    expect(archived.body.archived).toBe(1);
    const added = await tool("focusboard_add_card", { title: "Arrived while paging", position: "top" });
    expect(added.isError).toBe(false);
    expect(added.body.changed).toBe(true);
    // The cards on the board from the first call to the last, the archived one included
    // (it was listed before it went). The new card sits before the cursor and is not due.
    const throughout = new Set(
      fakeDb.cardsOf(USER_A).filter((c) => c.id !== added.body.card.id && c.column !== "done" && (!c.archivedAt || c.id === firstIds[3])).map((c) => c.id as string)
    );

    const rest: string[] = [];
    let cursor: string | undefined = first.body.data.next_cursor;
    for (let calls = 0; cursor; calls += 1) {
      if (calls > 50) throw new Error("paging did not end");
      const page: ToolReply = await tool("focusboard_cards", { limit: 20, cursor });
      rest.push(...(page.body.data.items as Item[]).map((row) => row.id));
      cursor = page.body.data.next_cursor ?? undefined;
    }
    const all = [...firstIds, ...rest];
    expect(new Set(all).size).toBe(all.length);
    // Every card that was on the board throughout is seen exactly once.
    expect(all).toHaveLength(221);
    expect(new Set(all)).toEqual(throughout);
  });

  it("one whole card, however long its notes, still fits in a page", async () => {
    const longest = fakeDb
      .cardsOf(USER_A)
      .sort((a, b) => String(b.notes ?? "").length - String(a.notes ?? "").length)[0]!;
    const reply = await tool("focusboard_get_card", { card_id: longest.id });
    expect(reply.isError).toBe(false);
    expect(reply.body.data.card.notes).toBe(longest.notes);
    expect(reply.bytes).toBeLessThan(PAGE_BUDGET);
  });
});
