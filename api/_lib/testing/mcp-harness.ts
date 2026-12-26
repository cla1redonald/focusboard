/**
 * Shared pieces for the MCP tests: who is signed in, how to call a tool, and
 * invented board data. Imported by test files only.
 *
 * All names, titles and notes here are made up. No real card text belongs in
 * this repo.
 */

import { fakeDb } from "./fake-supabase.js";

// "Today" and "this week" are worked out from the local date. Pin the zone so a
// test that completes a card now finds it in today's review on any machine.
process.env.TZ = "UTC";

// ── Who is signed in ───────────────────────────────────────────────────────────

type Resolved = { userId: string; scopes: string[]; tokenId: string };

/** What the mocked token resolvers return. Tests set these; null means "not signed in". */
export const authState: { pat: Resolved | null; oauth: Resolved | null } = { pat: null, oauth: null };

export const ALL_SCOPES = ["capture:read", "capture:write", "board:read", "focus:read", "focus:write", "card:write"];
export const USER_A = "11111111-1111-4111-8111-111111111111";
export const USER_B = "22222222-2222-4222-8222-222222222222";

/** Sign in with a personal access token and return its Authorization header. */
export function signIn(userId: string = USER_A, scopes: string[] = ALL_SCOPES): string {
  authState.pat = { userId, scopes, tokenId: `tok-${userId.slice(0, 4)}` };
  authState.oauth = null;
  return "Bearer fb_pat_test_token";
}

/** Sign in the way the claude.ai connector does, with an OAuth access token. */
export function signInOAuth(userId: string = USER_A, scopes: string[] = ALL_SCOPES): string {
  authState.pat = null;
  authState.oauth = { userId, scopes, tokenId: "oat-1" };
  return "Bearer fb_oat_test_token";
}

export function resetHarness(): void {
  authState.pat = null;
  authState.oauth = null;
  fakeDb.reset();
  process.env.SUPABASE_URL = "https://test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
}

// ── Calling the server ─────────────────────────────────────────────────────────

type AppLike = { request: (path: string, init?: RequestInit) => Response | Promise<Response> };

export async function rpc(app: AppLike, body: unknown, authHeader?: string): Promise<Response> {
  return app.request("/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", ...(authHeader ? { authorization: authHeader } : {}) },
    body: JSON.stringify(body),
  });
}

export type ToolReply = {
  isError: boolean;
  /** The parsed JSON text of the result. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  /** Size of the result text, as a model would receive it. */
  bytes: number;
};

let nextId = 1;

export async function callTool(app: AppLike, authHeader: string, name: string, args: unknown = {}): Promise<ToolReply> {
  const res = await rpc(app, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, authHeader);
  const parsed = (await res.json()) as {
    result?: { content: { type: string; text: string }[]; isError?: boolean };
    error?: { code: number; message: string };
  };
  if (!parsed.result) throw new Error(`JSON-RPC error ${parsed.error?.code}: ${parsed.error?.message}`);
  const text = parsed.result.content[0]!.text;
  // MCP lets a successful result leave isError out.
  return { isError: parsed.result.isError ?? false, body: JSON.parse(text), bytes: Buffer.byteLength(text, "utf8") };
}

// ── A small board ──────────────────────────────────────────────────────────────

export const COLUMNS = [
  { id: "backlog", title: "Backlog", icon: "", color: "#888", wipLimit: null, isTerminal: false, order: 0 },
  { id: "todo-col-7f3a", title: "To Do", icon: "", color: "#888", wipLimit: null, isTerminal: false, order: 1 },
  { id: "doing", title: "Doing", icon: "", color: "#888", wipLimit: 3, isTerminal: false, order: 2 },
  { id: "blocked", title: "Blocked", icon: "", color: "#888", wipLimit: null, isTerminal: false, order: 3 },
  { id: "done", title: "Done", icon: "", color: "#888", wipLimit: null, isTerminal: true, order: 4 },
];

export const TAGS = [
  { id: "tag-ops", name: "ops", color: "#111", categoryId: "cat-1" },
  { id: "tag-home", name: "home", color: "#222", categoryId: "cat-1" },
  { id: "tag-writing", name: "writing", color: "#333", categoryId: "cat-1" },
];

export function boardState(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { columns: COLUMNS, tags: TAGS, tagCategories: [], templates: [], settings: {}, ...extra };
}

export const DAY_MS = 86_400_000;

export function isoDaysAgo(days: number, now: number = Date.now()): string {
  return new Date(now - days * DAY_MS).toISOString();
}

export function dateDaysFromNow(days: number, now: number = Date.now()): string {
  const d = new Date(now + days * DAY_MS);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function makeCard(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const created = isoDaysAgo(3);
  return {
    id,
    column: "backlog",
    swimlane: "work",
    title: `Card ${id}`,
    order: 0,
    checklist: [],
    createdAt: created,
    updatedAt: created,
    columnHistory: [{ from: null, to: (over.column as string | undefined) ?? "backlog", at: created }],
    ...over,
  };
}

// ── A board the size of a real one ─────────────────────────────────────────────

const VERBS = ["Draft", "Review", "Send", "Book", "Chase", "Tidy", "Plan", "Check", "Update", "Renew"];
const THINGS = [
  "the quarterly report", "travel for the spring workshop", "the supplier invoice", "notes from the planning call",
  "the garden shed roof", "the conference talk outline", "the insurance renewal", "the onboarding checklist",
  "the reading list", "the budget spreadsheet", "the newsletter draft", "the dentist appointment",
];
const DETAILS = [
  "before the end of the month", "with the figures from last week", "and reply to the open questions",
  "after the review meeting", "so the team can sign it off", "including the appendix and the summary table",
];
const NOTE_LINES = [
  "Waiting on a reply before this can move.",
  "Second paragraph needs a rewrite; the numbers changed after the last revision.",
  "Checked the earlier version and most of it still holds.",
  "Follow up on Thursday if nothing has arrived.",
  "Three options were discussed. The second is cheapest but takes longest.",
  "Remember to attach the signed copy and keep the receipt.",
];

function pick<T>(list: T[], n: number): T {
  return list[n % list.length]!;
}

export const BIG_BOARD = { inPlay: 221, done: 45, archived: 25, all: 291 } as const;

/**
 * A board shaped like one in real use: 221 cards in play, plus 45 done and 25
 * archived, with long titles, long notes, tags, checklists and a spread of due
 * dates. The reply budgets are about the cards in play, so that is the number
 * held at 221. Deterministic, so a byte-budget failure reproduces.
 */
export function bigBoardCards(now: number = Date.now()): Record<string, unknown>[] {
  const cards: Record<string, unknown>[] = [];
  for (let i = 0; i < BIG_BOARD.all; i += 1) {
    const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    let title = `${pick(VERBS, i)} ${pick(THINGS, i * 7)} ${pick(DETAILS, i * 3)}`;
    // Some titles run long, as pasted email subjects do.
    if (i % 9 === 0) title = `${title}, ${pick(DETAILS, i + 1)}, ${pick(DETAILS, i + 2)} (${pick(THINGS, i + 5)})`;

    // 221 in play, then 45 done, then 25 archived.
    const archived = i >= BIG_BOARD.inPlay + BIG_BOARD.done;
    const done = !archived && i >= BIG_BOARD.inPlay;
    const column = done ? "done" : archived ? pick(["backlog", "done", "doing"], i) : pick(["backlog", "backlog", "todo-col-7f3a", "doing", "blocked", "backlog"], i);
    const created = isoDaysAgo(5 + (i % 90), now);
    const touched = isoDaysAgo(i % 40, now);

    const card: Record<string, unknown> = {
      id,
      column,
      swimlane: i % 4 === 0 ? "personal" : "work",
      title,
      order: i,
      checklist: [],
      createdAt: created,
      updatedAt: touched,
      columnHistory: [{ from: null, to: "backlog", at: created }],
    };

    // Notes on most cards, some of them long.
    if (i % 5 !== 0) {
      const lines = 1 + (i % 7 === 0 ? 30 : i % 4);
      card.notes = Array.from({ length: lines }, (_, n) => pick(NOTE_LINES, i + n)).join("\n");
    }
    if (i % 3 === 0) card.tags = [pick(["tag-ops", "tag-home", "tag-writing"], i)];
    if (i % 11 === 0) card.tags = ["tag-ops", "tag-writing"];
    if (i % 6 === 0) {
      card.checklist = Array.from({ length: 2 + (i % 5) }, (_, n) => ({
        id: `item-${i}-${n}`,
        text: `${pick(VERBS, n)} ${pick(THINGS, i + n)}`,
        done: n % 2 === 0,
      }));
    }

    // Due dates: a third late, some today, some ahead, the rest undated.
    if (i % 3 === 1) card.dueDate = dateDaysFromNow(-(1 + (i % 20)), now);
    else if (i % 17 === 0) card.dueDate = dateDaysFromNow(0, now);
    else if (i % 4 === 2) card.dueDate = dateDaysFromNow(2 + (i % 30), now);

    if (column === "blocked" || i % 23 === 0) card.blockedReason = `Waiting on ${pick(THINGS, i + 3)} ${pick(DETAILS, i)}`;
    if (done || (archived && column === "done")) {
      const completedAt = new Date(now - (i % 6) * 3_600_000).toISOString();
      card.completedAt = completedAt;
      card.columnHistory = [
        { from: null, to: "backlog", at: created },
        { from: "backlog", to: "doing", at: isoDaysAgo(2, now) },
        { from: "doing", to: "done", at: completedAt },
      ];
    }
    if (archived) card.archivedAt = isoDaysAgo(1, now);
    cards.push(card);
  }
  return cards;
}

/** Captures for the inbox: `count` waiting, with long pasted text on some. */
export function inboxRows(userId: string, count: number, now: number = Date.now()): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `cap-${String(i).padStart(4, "0")}`,
    user_id: userId,
    status: i % 3 === 0 ? "ready" : "pending",
    source: pick(["email", "in_app", "shortcut"], i),
    raw_content:
      i % 4 === 0
        ? Array.from({ length: 40 }, (_, n) => pick(NOTE_LINES, i + n)).join("\n")
        : `${pick(VERBS, i)} ${pick(THINGS, i)} ${pick(DETAILS, i)}`,
    raw_metadata: {},
    // Batches share a timestamp, so several rows carry the same created_at.
    created_at: new Date(now - Math.floor(i / 3) * 60_000).toISOString(),
    snoozed_until: null,
    confidence: i % 3 === 0 ? 0.8 : null,
    parsed_cards: i % 3 === 0 ? [{ title: `${pick(VERBS, i + 1)} ${pick(THINGS, i + 2)}` }] : null,
    processed_at: i % 3 === 0 ? new Date(now).toISOString() : null,
  }));
}
