import { describe, it, expect } from "vitest";
import { compareCardsByDueDate } from "./utils";
import type { Card } from "./types";

const makeCard = (overrides: Partial<Card> = {}): Card => ({
  id: "c",
  column: "backlog",
  title: "Card",
  order: 0,
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
  ...overrides,
});

describe("compareCardsByDueDate", () => {
  it("sorts the earlier due date first", () => {
    const early = makeCard({ dueDate: "2024-01-10" });
    const late = makeCard({ dueDate: "2024-02-01" });
    expect(compareCardsByDueDate(early, late)).toBe(-1);
    expect(compareCardsByDueDate(late, early)).toBe(1);
  });

  it("sorts cards with a due date before cards without", () => {
    const dated = makeCard({ dueDate: "2030-01-01" });
    const undated = makeCard();
    expect(compareCardsByDueDate(dated, undated)).toBe(-1);
    expect(compareCardsByDueDate(undated, dated)).toBe(1);
  });

  it("falls back to order when due dates are equal", () => {
    const a = makeCard({ dueDate: "2024-01-10", order: 1 });
    const b = makeCard({ dueDate: "2024-01-10", order: 4 });
    expect(compareCardsByDueDate(a, b)).toBe(-3);
    expect(compareCardsByDueDate(b, a)).toBe(3);
  });

  it("falls back to order when neither card has a due date", () => {
    const a = makeCard({ order: 5 });
    const b = makeCard({ order: 2 });
    expect(compareCardsByDueDate(a, b)).toBe(3);
  });
});
