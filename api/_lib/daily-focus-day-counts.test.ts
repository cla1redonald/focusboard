/**
 * The day counts Daily Focus sends to the model (.factory/focus-reason-day-counts/spec.md).
 * This file lives in _lib with the other AI endpoint tests. The rest of the route is
 * covered in ai-endpoints.test.ts.
 */

import type { VercelRequest, VercelResponse } from "@vercel/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { aiDeps } from "./ai-endpoint.js";
import handler from "../ai/daily-focus.js";

/** Late in the UTC day, so a local-time "today" differs in zones east of UTC. */
const NOW = "2026-12-26T23:30:00Z";
const PHRASES = /Overdue by|Due today|Due in/i;

type Card = {
  id: string;
  title: string;
  column: string;
  dueDate?: string;
  tags: string[];
  urgencyLevel: string;
  createdAt: string;
  blockedReason?: string;
};

function card(id: string, extra: Partial<Card> = {}): Card {
  return {
    id,
    title: `Task ${id}`,
    column: "todo",
    tags: [],
    urgencyLevel: "none",
    createdAt: "2026-12-01T09:00:00Z",
    ...extra,
  };
}

const original = { ...aiDeps };
let create: ReturnType<typeof vi.fn>;

function modelAnswers(value: unknown) {
  create.mockResolvedValue({ stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(value) }] });
}

async function call(body: unknown, method = "POST") {
  const req = { method, headers: {}, body } as unknown as VercelRequest;
  const out = { status: 0, body: undefined as unknown };
  const res = {
    setHeader() {
      return res;
    },
    status(code: number) {
      out.status = code;
      return res;
    },
    json(payload: unknown) {
      out.body = payload;
      return res;
    },
    end() {
      return res;
    },
  };
  await handler(req, res as unknown as VercelResponse);
  return out;
}

function sentParams(): { system: string; messages: { content: string }[] } {
  expect(create).toHaveBeenCalledTimes(1);
  return create.mock.calls[0][0];
}

/** The cards as the model is sent them. */
function sentCards(): Record<string, unknown>[] {
  const block = /<cards>\n([\s\S]*?)\n<\/cards>/.exec(sentParams().messages[0].content);
  expect(block).not.toBeNull();
  return JSON.parse(block![1]);
}

/** One card as the model is sent it, as text. */
function lineFor(id: string): string {
  const found = sentCards().filter((c) => c.id === id);
  expect(found).toHaveLength(1);
  return JSON.stringify(found[0]);
}

async function send(...cards: Card[]) {
  const out = await call({ cards });
  expect(out.status).toBe(200);
  return out;
}

beforeEach(() => {
  create = vi.fn();
  aiDeps.verifySession = vi.fn().mockResolvedValue({ id: "user-1" });
  aiDeps.makeClient = () => ({ messages: { create } }) as never;
  aiDeps.consumeAiCall = vi.fn().mockResolvedValue({ allowed: true, used: 1, limit: 100, resetAt: "x", durable: true }) as never;
  aiDeps.now = () => new Date(NOW);
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  // By default the model suggests the first card it was sent.
  create.mockImplementation(async (params: { messages: { content: string }[] }) => {
    const id = /"id":"([^"]+)"/.exec(params.messages[0].content)?.[1];
    const reply = { suggestions: [{ reason: "Quick win", priority: "1", cardId: id }], insight: null };
    return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(reply) }] };
  });
});

afterEach(() => {
  Object.assign(aiDeps, original);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/ai/daily-focus day counts", () => {
  it.each([
    ["2026-12-21", "Overdue by 5 days"],
    ["2026-12-25", "Overdue by 1 day"],
    ["2026-11-26", "Overdue by 30 days"],
    ["2025-12-26", "Overdue by 365 days"],
    ["2026-12-25T23:59:00Z", "Overdue by 1 day"],
    ["2026-12-20T23:00:00-05:00", "Overdue by 6 days"],
  ])("AC1: a card due %s reads '%s'", async (dueDate, phrase) => {
    await send(card("a", { dueDate }));

    const line = lineFor("a");
    expect(line).toMatch(new RegExp(`${phrase}(?![a-z])`));
    expect(line).not.toMatch(/Due today|Due in/i);
  });

  it.each(["2026-12-26", "2026-12-26T00:00:00Z", "2026-12-26T23:59:59"])(
    "AC2: a card due %s reads 'Due today'",
    async (dueDate) => {
      await send(card("a", { dueDate }));

      const line = lineFor("a");
      expect(line).toContain("Due today");
      expect(line).not.toMatch(/Overdue by|Due in/i);
    },
  );

  it.each([
    ["2026-12-27", "Due in 1 day"],
    ["2026-12-27T00:00:00Z", "Due in 1 day"],
    ["2026-12-29", "Due in 3 days"],
    ["2027-01-01", "Due in 6 days"],
    ["2028-02-29", "Due in 430 days"],
  ])("AC3: a card due %s reads '%s'", async (dueDate, phrase) => {
    await send(card("a", { dueDate }));

    const line = lineFor("a");
    expect(line).toMatch(new RegExp(`${phrase}(?![a-z])`));
    expect(line).not.toMatch(/Overdue by|Due today/i);
  });

  it.each(["Pacific/Kiritimati", "America/New_York"])(
    "AC1: days are counted between calendar dates from the UTC date when the server is in %s",
    async (zone) => {
      vi.stubEnv("TZ", zone);

      // The spans cross daylight saving changes in New York.
      await send(
        card("past", { dueDate: "2026-10-26" }),
        card("now", { dueDate: "2026-12-26" }),
        card("future", { dueDate: "2027-04-10" }),
      );

      expect(lineFor("past")).toMatch(/Overdue by 61 days/);
      expect(lineFor("now")).toContain("Due today");
      expect(lineFor("future")).toMatch(/Due in 105 days/);
    },
  );

  it("AC4: a card with no due date gets no day count, beside a dated card that does", async () => {
    await send(
      card("undated", { urgencyLevel: "high", tags: ["home"] }),
      card("dated", { dueDate: "2026-12-21" }),
    );

    expect(lineFor("dated")).toContain("Overdue by 5 days");
    expect(lineFor("undated")).not.toMatch(PHRASES);
  });

  it.each([
    "someday",
    "next Friday",
    "week 5",
    "2026-13-45",
    "2026-02-30",
    "2026-11-31",
    "2027-02-29",
  ])("AC5: a card due '%s' is still sent, with no day count and the route answers 200", async (dueDate) => {
    modelAnswers({ suggestions: [{ reason: "Quick win", priority: "1", cardId: "bad" }], insight: null });

    const out = await call({
      cards: [card("bad", { dueDate }), card("good", { dueDate: "2026-12-21" })],
    });

    expect(out.status).toBe(200);
    expect(out.body).toEqual({
      success: true,
      suggestions: [{ cardId: "bad", reason: "Quick win", priority: 1 }],
    });
    expect(lineFor("good")).toContain("Overdue by 5 days");
    const line = lineFor("bad");
    expect(line).toContain(`"dueDate":"${dueDate}"`);
    expect(line).not.toMatch(PHRASES);
  });

  it("AC6: the model is told to use the day counts on the cards and not to work them out", async () => {
    await send(card("a", { dueDate: "2026-12-21" }));

    const instructions = sentParams().system;

    // Use them ...
    expect(instructions).toMatch(/\b(use|copy|quote|repeat|rely on|take)\b/i);
    // ... the day counts given with the cards ...
    expect(instructions).toMatch(
      /day[- ]?counts?|number of days|days (overdue|left)|(card['’]s|each|its) line/i,
    );
    // ... and do not do the date arithmetic.
    expect(instructions).toMatch(
      /\b(not|never|don['’]t|without|rather than|instead of)\b[^.]{0,80}?\b(work(ing)?( \w+){0,3} out|(re-?)?calculat|(re-?)?comput|subtract|(re-?)?count|deriv|figur|arithmetic|math)/i,
    );
  });
});
