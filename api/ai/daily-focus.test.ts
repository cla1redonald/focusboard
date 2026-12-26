import type { VercelRequest, VercelResponse } from "@vercel/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifySession } from "../_lib/auth.js";
import { MODELS, createMessageHealing } from "../_lib/models.js";
import handler from "./daily-focus";

vi.mock("../_lib/auth.js", () => ({ verifySession: vi.fn() }));
vi.mock("../_lib/models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../_lib/models.js")>()),
  createMessageHealing: vi.fn(),
}));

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

function modelAnswers(text: string) {
  vi.mocked(createMessageHealing).mockResolvedValue({
    content: [{ type: "text", text }],
  } as unknown as Awaited<ReturnType<typeof createMessageHealing>>);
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

function sentParams() {
  expect(createMessageHealing).toHaveBeenCalledTimes(1);
  return vi.mocked(createMessageHealing).mock.calls[0][1];
}

/** All the text the model is sent: the system prompt, if any, and every message. */
function sentText(): string {
  const { system, messages } = sentParams();
  return [system, ...messages.map((m) => m.content)]
    .flatMap((part) => {
      if (!part) return [];
      if (typeof part === "string") return [part];
      return part.map((block) => ("text" in block ? block.text : ""));
    })
    .join("\n");
}

function lineFor(id: string): string {
  const lines = sentText()
    .split("\n")
    .filter((line) => line.startsWith(`- ID: ${id} |`));
  expect(lines).toHaveLength(1);
  return lines[0];
}

async function send(...cards: Card[]) {
  const out = await call({ cards });
  expect(out.status).toBe(200);
  return out;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW));
  vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
  vi.mocked(verifySession).mockResolvedValue({ id: "user-1" } as unknown as Awaited<
    ReturnType<typeof verifySession>
  >);
  modelAnswers('{"suggestions":[]}');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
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
  ])("AC5: a card due '%s' keeps its line with no day count and the route answers 200", async (dueDate) => {
    modelAnswers('{"suggestions":[{"cardId":"bad","reason":"Quick win","priority":1}]}');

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
    expect(line).toContain(`Due: ${dueDate}`);
    expect(line).not.toMatch(PHRASES);
  });

  it("AC6: the model is told to use the day counts on the card lines and not to work them out", async () => {
    await send(card("a", { dueDate: "2026-12-21" }));

    const instructions = sentText()
      .split("\n")
      .filter((line) => !line.startsWith("- ID: "))
      .join(" ");

    // Use them ...
    expect(instructions).toMatch(/\b(use|copy|quote|repeat|rely on|take)\b/i);
    // ... the day counts given with the cards ...
    expect(instructions).toMatch(
      /day[- ]counts?|number of days|days (overdue|left)|(card['’]s|each|its) line/i,
    );
    // ... and do not do the date arithmetic.
    expect(instructions).toMatch(
      /\b(not|never|don['’]t|without|rather than|instead of)\b[^.]{0,80}?\b(work(ing)?( \w+){0,3} out|(re-?)?calculat|(re-?)?comput|subtract|(re-?)?count|deriv|figur|arithmetic|math)/i,
    );
  });
});

describe("POST /api/ai/daily-focus existing behaviour", () => {
  it("pin: the route's default export is a handler function", () => {
    expect(typeof handler).toBe("function");
  });

  it("pin: a card line keeps ID, Title, Column, Due, Urgency and Tags in that order", async () => {
    await send(
      card("a", {
        title: "Pay rent",
        column: "doing",
        dueDate: "2026-12-20T10:00:00Z",
        urgencyLevel: "high",
        tags: ["home", "money"],
      }),
    );

    const line = lineFor("a");
    const positions = [
      "- ID: a",
      'Title: "Pay rent"',
      "Column: doing",
      "Due: 2026-12-20T10:00:00Z",
      "Urgency: high",
      "Tags: home, money",
    ].map((part) => line.indexOf(part));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("pin: a card with no due date, urgency or tags has only ID, Title and Column", async () => {
    await send(card("a"));

    expect(lineFor("a")).toBe('- ID: a | Title: "Task a" | Column: todo');
  });

  it("pin: blocked and done cards are left out", async () => {
    await send(
      card("open"),
      card("done", { column: "done", dueDate: "2026-12-20" }),
      card("blocked", { column: "blocked" }),
      card("waiting", { blockedReason: "waiting on reply" }),
    );

    const ids = [...sentText().matchAll(/^- ID: (\S+)/gm)].map((m) => m[1]);
    expect(ids).toEqual(["open"]);
  });

  it("pin: the model is Haiku with max_tokens 400", async () => {
    await send(card("a"));

    expect(sentParams().model).toBe(MODELS.HAIKU);
    expect(sentParams().max_tokens).toBe(400);
  });

  it("pin: a fenced JSON answer is returned with suggestions for unknown cards removed", async () => {
    modelAnswers(
      '```json\n{"suggestions":[{"cardId":"a","reason":"Quick win","priority":1},{"cardId":"ghost","reason":"x","priority":2}],"insight":"Light day"}\n```',
    );

    const out = await send(card("a"));

    expect(out.body).toEqual({
      success: true,
      suggestions: [{ cardId: "a", reason: "Quick win", priority: 1 }],
      insight: "Light day",
    });
  });

  it("pin: an unparseable answer falls back to the top three cards by urgency", async () => {
    modelAnswers("no idea");

    const out = await send(
      card("none"),
      card("low", { urgencyLevel: "low" }),
      card("critical", { urgencyLevel: "critical", dueDate: "2026-12-20" }),
      card("high", { urgencyLevel: "high" }),
    );

    expect(out.body).toEqual({
      success: true,
      suggestions: [
        { cardId: "critical", reason: "critical priority", priority: 1 },
        { cardId: "high", reason: "high priority", priority: 2 },
        { cardId: "low", reason: "low priority", priority: 3 },
      ],
    });
  });

  it("pin: with no available cards it answers without calling the model", async () => {
    const out = await send(card("a", { column: "done" }));

    expect(out.body).toEqual({
      success: true,
      suggestions: [],
      insight: "No tasks available. Great job clearing your board!",
    });
    expect(createMessageHealing).not.toHaveBeenCalled();
  });

  it("pin: a request with no session is refused with 401", async () => {
    vi.mocked(verifySession).mockResolvedValue(null);

    const out = await call({ cards: [card("a")] });

    expect(out.status).toBe(401);
    expect(createMessageHealing).not.toHaveBeenCalled();
  });
});
