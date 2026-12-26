/**
 * Unit tests for the pure helpers in board.ts that shape what an agent reads:
 * compact rows, search, paging, key-order-free comparison, and completions
 * taken from the cards themselves. No database and no HTTP.
 */

import { describe, it, expect } from "vitest";
import type { Card, Column, MetricsState } from "../../src/app/types.js";
import {
  COMPACT_TITLE_MAX,
  cardPosition,
  clampTitle,
  compactCard,
  fullCard,
  pageOf,
  projectionContext,
  queryCards,
  queryKey,
  sameJson,
  stableJson,
  withCardCompletions,
  type BoardData,
} from "./board.js";

const NOW = new Date(2027, 2, 10, 12, 0, 0); // 10 March 2027, local noon
const TODAY = "2027-03-10";
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

const COLUMNS: Column[] = [
  { id: "backlog", title: "Backlog", icon: "", color: "", wipLimit: null, isTerminal: false, order: 0 },
  { id: "doing", title: "Doing", icon: "", color: "", wipLimit: 3, isTerminal: false, order: 1 },
  { id: "blocked", title: "Blocked", icon: "", color: "", wipLimit: null, isTerminal: false, order: 2 },
  { id: "done", title: "Done", icon: "", color: "", wipLimit: null, isTerminal: true, order: 3 },
  { id: "shipped", title: "Shipped", icon: "", color: "", wipLimit: null, isTerminal: true, order: 4 },
];

function card(id: string, over: Partial<Card> = {}): Card {
  return {
    id,
    column: "backlog",
    title: `Card ${id}`,
    order: 0,
    createdAt: ago(10),
    updatedAt: ago(2),
    ...over,
  } as Card;
}

function board(cards: Card[]): BoardData {
  return {
    cards,
    columns: COLUMNS,
    state: {
      columns: COLUMNS,
      tags: [
        { id: "t-ops", name: "ops", color: "", categoryId: "c" },
        { id: "t-home", name: "home", color: "", categoryId: "c" },
      ],
    },
  } as unknown as BoardData;
}

const ctxFor = (cards: Card[]) => projectionContext(board(cards), NOW);

// ── Compact rows ───────────────────────────────────────────────────────────────

describe("compactCard", () => {
  it("keeps the fields needed to pick a card and drops the long ones", () => {
    const c = card("a", {
      title: "Write the report",
      column: "doing",
      swimlane: "personal",
      dueDate: "2027-03-12",
      tags: ["t-ops", "t-unknown"],
      notes: "n".repeat(4000),
      checklist: [
        { id: "1", text: "x", done: true },
        { id: "2", text: "y", done: false },
      ],
    } as Partial<Card>);
    expect(compactCard(c, ctxFor([c]))).toEqual({
      id: "a",
      title: "Write the report",
      column: "doing",
      swimlane: "personal",
      dueDate: "2027-03-12",
      // A tag that no longer exists is shown by its id, as the older projection does.
      tags: ["ops", "t-unknown"],
      touchedDays: 2,
      flags: ["notes", "checklist:1/2"],
    });
  });

  it("leaves out empty optional fields and defaults the swimlane to work", () => {
    const c = card("a");
    expect(compactCard(c, ctxFor([c]))).toEqual({
      id: "a", title: "Card a", column: "backlog", swimlane: "work", touchedDays: 2,
    });
  });

  it("flags late, due today, blocked, done and archived", () => {
    const flagsOf = (over: Partial<Card>) => compactCard(card("a", over), ctxFor([])).flags ?? [];
    expect(flagsOf({ dueDate: "2027-03-09" })).toEqual(["late"]);
    expect(flagsOf({ dueDate: TODAY })).toEqual(["due_today"]);
    expect(flagsOf({ dueDate: "2027-03-11" })).toEqual([]);
    expect(flagsOf({ blockedReason: "Waiting" })).toEqual(["blocked"]);
    expect(flagsOf({ column: "blocked" })).toEqual(["blocked"]);
    // A finished or archived card is not late, whatever its due date.
    expect(flagsOf({ column: "done", dueDate: "2027-01-01" })).toEqual(["done"]);
    expect(flagsOf({ archivedAt: ago(1), dueDate: "2027-01-01" } as Partial<Card>)).toEqual(["archived"]);
  });

  it("cuts a long title by code point and marks the cut", () => {
    const long = "é".repeat(COMPACT_TITLE_MAX + 50);
    const cut = clampTitle(long);
    expect(Array.from(cut)).toHaveLength(COMPACT_TITLE_MAX);
    expect(cut.endsWith("…")).toBe(true);
    // An emoji is two UTF-16 units; the cut must not leave half of one.
    const emoji = "😀".repeat(COMPACT_TITLE_MAX + 5);
    expect(clampTitle(emoji)).not.toMatch(/[\uD800-\uDBFF]$|[\uD800-\uDBFF]…$/);
    expect(clampTitle("short")).toBe("short");
    expect(clampTitle(undefined)).toBe("");
  });
});

describe("fullCard", () => {
  it("adds the column title, checklist ids, links and the version", () => {
    const c = card("a", {
      column: "doing",
      notes: "Some notes",
      checklist: [{ id: "i1", text: "Step", done: false }],
      links: [{ id: "l1", url: "https://example.com", label: "Ref" }],
    } as Partial<Card>);
    expect(fullCard(c, ctxFor([c]), 7)).toMatchObject({
      id: "a",
      columnTitle: "Doing",
      archived: false,
      notes: "Some notes",
      checklist: [{ id: "i1", text: "Step", done: false }],
      links: [{ url: "https://example.com", label: "Ref" }],
      version: 7,
    });
  });

  it("says when notes were cut, so a caller does not write the cut text back", () => {
    const c = card("a", { notes: "n".repeat(6000) });
    const full = fullCard(c, ctxFor([c]), 1);
    expect(full.notesTruncated).toBe(true);
    expect((full.notes as string).length).toBeLessThan(6000);
    expect(fullCard(card("b", { notes: "short" }), ctxFor([]), 1).notesTruncated).toBeUndefined();
  });
});

// ── Search ─────────────────────────────────────────────────────────────────────

describe("queryCards", () => {
  const cards = [
    card("a", { title: "Plan the offsite", column: "doing", order: 2, dueDate: "2027-03-01" }),
    card("b", { title: "Buy paint", swimlane: "personal", tags: ["t-home"], order: 1 } as Partial<Card>),
    card("c", { title: "File expenses", column: "done", completedAt: ago(1), dueDate: "2027-02-01" } as Partial<Card>),
    card("d", { title: "Old idea", archivedAt: ago(3), updatedAt: ago(40) } as Partial<Card>),
    card("e", { title: "Review notes", notes: "mentions the offsite venue", order: 0, updatedAt: ago(30), tags: ["t-ops"] } as Partial<Card>),
  ];
  const ids = (query: Parameters<typeof queryCards>[1]) => queryCards(board(cards), query, NOW).map((c) => c.id);

  it("defaults to cards in play, in board order", () => {
    // backlog (work lane first, then by order), then doing.
    expect(ids({})).toEqual(["e", "b", "a"]);
  });

  it("selects by status", () => {
    expect(ids({ status: "done" })).toEqual(["c"]);
    expect(ids({ status: "archived" })).toEqual(["d"]);
    expect(ids({ status: "all" }).sort()).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("matches text in titles and notes, and matches tag names", () => {
    expect(ids({ q: "offsite" }).sort()).toEqual(["a", "e"]);
    expect(ids({ q: "HOME" })).toEqual(["b"]);
    expect(ids({ q: "nothing like this" })).toEqual([]);
  });

  it("filters by column, swimlane, tag, late, undated, due before and untouched", () => {
    expect(ids({ column: "doing" })).toEqual(["a"]);
    expect(ids({ swimlane: "personal" })).toEqual(["b"]);
    expect(ids({ tagId: "t-ops" })).toEqual(["e"]);
    expect(ids({ late: true })).toEqual(["a"]);
    // The done card's old due date does not make it late.
    expect(ids({ late: true, status: "all" })).toEqual(["a"]);
    expect(ids({ undated: true })).toEqual(["e", "b"]);
    expect(ids({ dueBefore: "2027-03-05" })).toEqual(["a"]);
    expect(ids({ untouchedDays: 14 })).toEqual(["e"]);
  });

  it("combines filters with AND", () => {
    expect(ids({ q: "offsite", column: "doing" })).toEqual(["a"]);
    expect(ids({ q: "offsite", late: true, swimlane: "personal" })).toEqual([]);
  });

  it("sorts by due date with undated last, by least recently touched, and by newest", () => {
    expect(ids({ sort: "due" })).toEqual(["a", "e", "b"]);
    expect(ids({ sort: "touched" })[0]).toBe("e");
    const dated = [card("x", { createdAt: ago(1) }), card("y", { createdAt: ago(5) }), card("z", { createdAt: ago(3) })];
    expect(queryCards(board(dated), { sort: "newest" }, NOW).map((c) => c.id)).toEqual(["x", "z", "y"]);
  });

  it("orders cards that tie on everything by id, so the order never flips between calls", () => {
    const same = ["m", "k", "p", "a"].map((id) => card(id));
    const first = queryCards(board(same), {}, NOW).map((c) => c.id);
    const second = queryCards(board([...same].reverse()), {}, NOW).map((c) => c.id);
    expect(first).toEqual(["a", "k", "m", "p"]);
    expect(second).toEqual(first);
  });
});

// ── Paging ─────────────────────────────────────────────────────────────────────

describe("pageOf", () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: `r${String(i).padStart(2, "0")}` }));
  const page = (list: { id: string }[], cursor?: string, limit = 10, budgetBytes = 100_000, key = "k1") =>
    pageOf(list, { limit, cursor, key, budgetBytes, render: (i) => ({ id: list[i]!.id }) });
  type Ok = Exclude<ReturnType<typeof page>, { error: string }>;
  const ok = (result: ReturnType<typeof page>): Ok => {
    if ("error" in result) throw new Error(result.error);
    return result;
  };

  it("walks the whole list once, with the full total on every page", () => {
    const seen: string[] = [];
    let cursor: string | undefined;
    let calls = 0;
    do {
      const p = ok(page(rows, cursor));
      expect(p.total).toBe(25);
      expect(p.returned).toBe(p.items.length);
      seen.push(...p.items.map((r) => r.id));
      cursor = p.nextCursor ?? undefined;
      calls += 1;
    } while (cursor && calls < 10);
    expect(calls).toBe(3);
    expect(seen).toEqual(rows.map((r) => r.id));
  });

  it("gives no cursor on the last page or for an empty list", () => {
    expect(ok(page(rows, undefined, 25)).nextCursor).toBeNull();
    expect(ok(page([])).nextCursor).toBeNull();
    expect(ok(page([]))).toMatchObject({ items: [], total: 0, returned: 0 });
  });

  it("ends a page at the byte budget, but always returns at least one row", () => {
    const rowBytes = Buffer.byteLength(JSON.stringify({ id: "r00" })) + 1;
    const p = ok(page(rows, undefined, 10, rowBytes * 3));
    expect(p.items).toHaveLength(3);
    expect(p.nextCursor).toBeTruthy();
    const tiny = ok(page(rows, undefined, 10, 1));
    expect(tiny.items).toHaveLength(1);
    // And the next page moves on: a small budget cannot loop on one row.
    expect(ok(page(rows, tiny.nextCursor!, 10, 1)).items[0]!.id).toBe("r01");
  });

  it("resumes after the last row returned when rows were added or removed before it", () => {
    const first = ok(page(rows, undefined, 10));
    expect(first.items.at(-1)!.id).toBe("r09");

    const inserted = [{ id: "new-1" }, { id: "new-2" }, ...rows];
    expect(ok(page(inserted, first.nextCursor!, 10)).items[0]!.id).toBe("r10");

    const removed = rows.filter((r) => !["r02", "r05"].includes(r.id));
    expect(ok(page(removed, first.nextCursor!, 10)).items[0]!.id).toBe("r10");
  });

  it("falls back to the saved position when the last row itself has gone", () => {
    const first = ok(page(rows, undefined, 10));
    const withoutAnchor = rows.filter((r) => r.id !== "r09");
    const next = ok(page(withoutAnchor, first.nextCursor!, 10));
    // Offset 10 in the shorter list is r11: r10 is skipped, nothing repeats.
    expect(next.items[0]!.id).toBe("r11");
    expect(next.items.map((r) => r.id)).not.toContain("r08");
  });

  describe("with the sort position in the cursor", () => {
    const cards = Array.from({ length: 30 }, (_, i) =>
      card(`c${String(i).padStart(2, "0")}`, { column: i < 20 ? "backlog" : "doing", order: i })
    );
    const walkFrom = (list: Card[], cursor?: string, limit = 10) => {
      const b = board(list);
      const sorted = queryCards(b, {}, NOW);
      const result = pageOf(sorted, {
        limit, cursor, key: "k", budgetBytes: 100_000,
        render: (i) => sorted[i]!.id,
        position: cardPosition(b, "board"),
      });
      if ("error" in result) throw new Error(result.error);
      return result;
    };

    it("starts the next page after the last row's place when that row has left the list", () => {
      const first = walkFrom(cards);
      expect(first.items.at(-1)).toBe("c09");
      const next = walkFrom(cards.filter((c) => c.id !== "c09"), first.nextCursor!);
      expect(next.items[0]).toBe("c10");
    });

    it("skips nothing when every row of the page has left the list", () => {
      const first = walkFrom(cards);
      const next = walkFrom(cards.slice(10), first.nextCursor!);
      expect(next.items).toEqual(cards.slice(10, 20).map((c) => c.id));
    });

    it("carries on from the old place when the last row has moved later in the list", () => {
      const first = walkFrom(cards);
      const moved = cards.map((c) => (c.id === "c09" ? { ...c, column: "blocked" } : c));
      const next = walkFrom(moved, first.nextCursor!);
      expect(next.items[0]).toBe("c10");
    });

    it("repeats nothing when the last row has moved earlier in the list", () => {
      const first = walkFrom(cards);
      const second = walkFrom(cards, first.nextCursor!);
      expect(second.items.at(-1)).toBe("c19");
      const moved = cards.map((c) => (c.id === "c19" ? { ...c, order: -5 } : c));
      const third = walkFrom(moved, second.nextCursor!);
      expect(third.items).toEqual(cards.slice(20).map((c) => c.id));
    });

    it("a cursor whose position has been altered falls back to the row id", () => {
      const first = walkFrom(cards);
      const payload = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8"));
      const broken = Buffer.from(JSON.stringify({ ...payload, p: { id: 4, c: null } })).toString("base64url");
      expect(walkFrom(cards, broken).items[0]).toBe("c10");
    });
  });

  it("refuses a cursor from another query and a cursor that is not one", () => {
    const first = ok(page(rows, undefined, 10));
    expect(page(rows, first.nextCursor!, 10, 100_000, "other-key")).toHaveProperty("error");
    expect(page(rows, "garbage")).toHaveProperty("error");
    expect(page(rows, Buffer.from('{"k":"k1","a":"r01","o":-4}').toString("base64url"))).toHaveProperty("error");
    expect(page(rows, Buffer.from('{"k":"k1"}').toString("base64url"))).toHaveProperty("error");
  });

  it("queryKey ignores key order and changes with any value", () => {
    expect(queryKey({ a: 1, b: "x" })).toBe(queryKey({ b: "x", a: 1 }));
    expect(queryKey({ a: 1, b: "x" })).not.toBe(queryKey({ a: 2, b: "x" }));
  });
});

// ── Comparing JSON that came back from Postgres ────────────────────────────────

describe("sameJson", () => {
  it("treats objects with the same values in another key order as equal, at any depth", () => {
    const a = { id: "a", title: "T", checklist: [{ id: "1", text: "x", done: false }], meta: { x: 1, y: [1, 2] } };
    const b = { meta: { y: [1, 2], x: 1 }, checklist: [{ done: false, text: "x", id: "1" }], title: "T", id: "a" };
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(b));
    expect(sameJson(a, b)).toBe(true);
    expect(stableJson(a)).toBe(stableJson(b));
  });

  it("still sees real differences: a value, a missing key, array order", () => {
    expect(sameJson({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameJson({ a: 1 }, { a: 1, b: null })).toBe(false);
    expect(sameJson({ list: [1, 2] }, { list: [2, 1] })).toBe(false);
    expect(sameJson({ a: "1" }, { a: 1 })).toBe(false);
  });
});

// ── Completions ────────────────────────────────────────────────────────────────

describe("withCardCompletions", () => {
  const empty: MetricsState = {
    completedCards: [], dailySnapshots: [], wipViolations: 0, currentStreak: 0, longestStreak: 0,
  } as unknown as MetricsState;
  const doneAt = ago(1);
  const finished = (id: string, over: Partial<Card> = {}) =>
    card(id, {
      column: "done",
      completedAt: doneAt,
      createdAt: ago(10),
      columnHistory: [
        { from: null, to: "backlog", at: ago(10) },
        { from: "backlog", to: "doing", at: ago(4) },
        { from: "doing", to: "done", at: doneAt },
      ],
      ...over,
    } as Partial<Card>);
  const recorded = (cardId: string, completedAt: string) => ({
    cardId, title: "Recorded", createdAt: ago(10), completedAt, leadTimeMs: 5, cycleTimeMs: 5,
  });

  it("adds a card that sits in a done column but was never recorded", () => {
    const out = withCardCompletions(empty, [finished("a")], COLUMNS);
    expect(out.completedCards).toHaveLength(1);
    expect(out.completedCards[0]).toMatchObject({
      cardId: "a",
      completedAt: doneAt,
      leadTimeMs: 9 * DAY,
      cycleTimeMs: 3 * DAY,
      firstActiveAt: ago(4),
    });
  });

  it("does not add a card the browser already recorded, even with a slightly different clock", () => {
    const browserClock = new Date(new Date(doneAt).getTime() - 20_000).toISOString();
    const metrics = { ...empty, completedCards: [recorded("a", browserClock)] } as MetricsState;
    const out = withCardCompletions(metrics, [finished("a")], COLUMNS);
    expect(out.completedCards).toEqual(metrics.completedCards);
  });

  it("does not count a card again after it moves between two done columns", () => {
    const moved = finished("a", {
      column: "shipped",
      // Moving between done columns restamps completedAt without completing the card again.
      completedAt: ago(0.2),
      columnHistory: [
        { from: null, to: "backlog", at: ago(10) },
        { from: "backlog", to: "done", at: doneAt },
        { from: "done", to: "shipped", at: ago(0.2) },
      ],
    } as Partial<Card>);
    const metrics = { ...empty, completedCards: [recorded("a", doneAt)] } as MetricsState;
    expect(withCardCompletions(metrics, [moved], COLUMNS).completedCards).toHaveLength(1);
  });

  it("does not count a card again after it is restored from the archive into a done column", () => {
    const restored = finished("a", {
      columnHistory: [
        { from: null, to: "backlog", at: ago(10) },
        { from: "backlog", to: "done", at: doneAt },
        { from: null, to: "done", at: ago(0.1) },
      ],
    } as Partial<Card>);
    const metrics = { ...empty, completedCards: [recorded("a", doneAt)] } as MetricsState;
    expect(withCardCompletions(metrics, [restored], COLUMNS).completedCards).toHaveLength(1);
  });

  it("counts a second completion of a card that was reopened and finished again", () => {
    const again = finished("a", {
      completedAt: ago(0.5),
      columnHistory: [
        { from: null, to: "backlog", at: ago(10) },
        { from: "backlog", to: "done", at: ago(6) },
        { from: "done", to: "doing", at: ago(3) },
        { from: "doing", to: "done", at: ago(0.5) },
      ],
    } as Partial<Card>);
    const metrics = { ...empty, completedCards: [recorded("a", ago(6))] } as MetricsState;
    const out = withCardCompletions(metrics, [again], COLUMNS);
    expect(out.completedCards.map((c) => c.completedAt)).toEqual([ago(0.5), ago(6)]);
  });

  it("counts a second completion made within a minute of a recorded first one", () => {
    // Completed in the browser (recorded), reopened ten seconds later, and
    // completed again through MCP thirty seconds after the first.
    const base = new Date(NOW.getTime() - DAY).getTime();
    const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
    const again = finished("a", {
      completedAt: at(30),
      columnHistory: [
        { from: null, to: "backlog", at: ago(10) },
        { from: "backlog", to: "done", at: at(0) },
        { from: "done", to: "doing", at: at(10) },
        { from: "doing", to: "done", at: at(30) },
      ],
    } as Partial<Card>);
    const metrics = { ...empty, completedCards: [recorded("a", at(0))] } as MetricsState;
    const out = withCardCompletions(metrics, [again], COLUMNS);
    expect(out.completedCards.map((c) => c.completedAt)).toEqual([at(30), at(0)]);
  });

  it("ignores cards that are not finished, and cards with no usable completion date", () => {
    const cards = [
      card("open", { column: "doing", completedAt: ago(1) } as Partial<Card>),
      card("no-date", { column: "done" }),
      card("bad-date", { column: "done", completedAt: "not a date" } as Partial<Card>),
    ];
    expect(withCardCompletions(empty, cards, COLUMNS).completedCards).toEqual([]);
  });

  it("counts an archived card that was finished, as the browser would have", () => {
    const out = withCardCompletions(empty, [finished("a", { archivedAt: ago(0.5) } as Partial<Card>)], COLUMNS);
    expect(out.completedCards).toHaveLength(1);
  });

  it("never changes or drops what was recorded, keeps other metrics, and sorts newest first", () => {
    const old = recorded("gone-from-board", ago(20));
    const metrics = { ...empty, completedCards: [old], currentStreak: 4 } as MetricsState;
    const out = withCardCompletions(metrics, [finished("a")], COLUMNS);
    expect(out.currentStreak).toBe(4);
    expect(out.completedCards).toContainEqual(old);
    expect(out.completedCards.map((c) => c.cardId)).toEqual(["a", "gone-from-board"]);
    // The input is not mutated.
    expect(metrics.completedCards).toEqual([old]);
  });

  it("copes with a metrics blob that has no completions list", () => {
    const out = withCardCompletions({} as MetricsState, [finished("a")], COLUMNS);
    expect(out.completedCards).toHaveLength(1);
  });
});
