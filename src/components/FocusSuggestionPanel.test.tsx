import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COLUMNS } from "../app/constants";
import type { Card, Column } from "../app/types";
import { FocusSuggestionPanel } from "./FocusSuggestionPanel";

const aiMocks = vi.hoisted(() => ({
  getDailyFocus: vi.fn(),
}));

vi.mock("../app/useAI", () => ({
  useAI: () => ({
    getDailyFocus: aiMocks.getDailyFocus,
    isLoading: false,
  }),
}));

function card(overrides: Partial<Card>): Card {
  return {
    id: overrides.id ?? "card",
    column: overrides.column ?? "todo",
    title: overrides.title ?? "Card",
    order: overrides.order ?? 0,
    createdAt: overrides.createdAt ?? "2026-06-01T09:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-06-01T09:00:00.000Z",
    tags: [],
    checklist: [],
    ...overrides,
  };
}

const doingCard = card({ id: "card-doing", title: "Current task", column: "doing" });
const todoCard = card({ id: "card-todo", title: "Next task", column: "todo" });

const reasonFor = (c: Card) => `Reason for ${c.title}`;

async function renderPanel(cards: Card[], columns: Column[] = DEFAULT_COLUMNS) {
  aiMocks.getDailyFocus.mockResolvedValue({
    suggestions: cards.map((c) => ({ cardId: c.id, reason: reasonFor(c), priority: 1 })),
    insight: "Keep going",
  });
  const onStartTask = vi.fn();
  render(
    <FocusSuggestionPanel
      open={true}
      cards={cards}
      columns={columns}
      onClose={vi.fn()}
      onStartTask={onStartTask}
    />,
  );
  for (const c of cards) {
    await screen.findByText(reasonFor(c));
  }
  return { onStartTask };
}

/** The smallest element around a suggestion's title that also holds its "Not now" button. */
function suggestionFor(c: Card): HTMLElement {
  let element: HTMLElement | null = screen.getByText(c.title);
  while (element && !within(element).queryByRole("button", { name: "Not now" })) {
    element = element.parentElement;
  }
  if (!element) throw new Error(`No "Not now" button for ${c.title}`);
  return element;
}

const startButtons = () => screen.queryAllByRole("button", { name: "Start Task" });

function expectInProgressInPlaceOfStart(c: Card) {
  const suggestion = within(suggestionFor(c));
  expect(suggestion.queryByRole("button", { name: "Start Task" })).not.toBeInTheDocument();

  const label = suggestion.getByText("In progress");
  const notNow = suggestion.getByRole("button", { name: "Not now" });
  expect(label.closest("button, a")).toBeNull();
  expect(label.parentElement).toBe(notNow.parentElement);
  expect(label.compareDocumentPosition(notNow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

describe("FocusSuggestionPanel", () => {
  beforeEach(() => {
    aiMocks.getDailyFocus.mockReset();
  });

  it("AC1: a suggested card in Doing shows In progress where Start Task would be", async () => {
    await renderPanel([doingCard]);

    expectInProgressInPlaceOfStart(doingCard);
    expect(startButtons()).toHaveLength(0);
  });

  it("AC1: goes by the column id when the Doing column has been renamed", async () => {
    const columns = DEFAULT_COLUMNS.map((column) =>
      column.id === "doing" ? { ...column, title: "Building" } : column,
    );

    await renderPanel([doingCard], columns);

    expectInProgressInPlaceOfStart(doingCard);
  });

  it("AC2: starting the other card leaves the Doing card in progress with nothing to start", async () => {
    const user = userEvent.setup();
    const { onStartTask } = await renderPanel([doingCard, todoCard]);

    await user.click(within(suggestionFor(todoCard)).getByRole("button", { name: "Start Task" }));

    expect(onStartTask).toHaveBeenCalledTimes(1);
    expect(onStartTask).toHaveBeenCalledWith("card-todo");
    expect(screen.queryByText("Next task")).not.toBeInTheDocument();
    expectInProgressInPlaceOfStart(doingCard);
    expect(startButtons()).toHaveLength(0);
  });

  it("AC3: Not now removes an in-progress suggestion without starting it", async () => {
    const user = userEvent.setup();
    const { onStartTask } = await renderPanel([doingCard, todoCard]);
    expectInProgressInPlaceOfStart(doingCard);

    await user.click(within(suggestionFor(doingCard)).getByRole("button", { name: "Not now" }));

    expect(screen.queryByText("Current task")).not.toBeInTheDocument();
    expect(screen.queryByText("In progress")).not.toBeInTheDocument();
    expect(screen.getByText("Next task")).toBeInTheDocument();
    expect(onStartTask).not.toHaveBeenCalled();
  });

  it.each([
    ["first", [doingCard, todoCard]],
    ["last", [todoCard, doingCard]],
  ])(
    "AC4: only the card outside Doing has Start Task when the Doing card is listed %s",
    async (_position, cards) => {
      await renderPanel(cards);

      expect(startButtons()).toHaveLength(1);
      expect(suggestionFor(todoCard)).toContainElement(startButtons()[0]);
      expectInProgressInPlaceOfStart(doingCard);
    },
  );

  it.each(DEFAULT_COLUMNS.filter((column) => column.id !== "doing").map((column) => column.id))(
    "pin: a card in %s has Start Task, which starts it once and removes the suggestion",
    async (columnId) => {
      const user = userEvent.setup();
      const other = card({ id: "card-other", title: "Other task", column: columnId });
      const { onStartTask } = await renderPanel([other]);
      expect(screen.queryByText("In progress")).not.toBeInTheDocument();

      await user.click(screen.getByRole("button", { name: "Start Task" }));

      expect(onStartTask).toHaveBeenCalledTimes(1);
      expect(onStartTask).toHaveBeenCalledWith("card-other");
      expect(screen.queryByText("Other task")).not.toBeInTheDocument();
    },
  );

  it("pin: a column titled Doing with another id still offers Start Task", async () => {
    const columns = DEFAULT_COLUMNS.map((column) =>
      column.id === "todo" ? { ...column, title: "Doing" } : column,
    );

    await renderPanel([todoCard], columns);

    expect(screen.getByRole("button", { name: "Start Task" })).toBeInTheDocument();
    expect(screen.queryByText("In progress")).not.toBeInTheDocument();
  });

  it.each([
    ["in Doing", doingCard],
    ["outside Doing", todoCard],
  ])("pin: Not now removes a suggestion %s without starting it", async (_where, suggested) => {
    const user = userEvent.setup();
    const { onStartTask } = await renderPanel([suggested]);

    await user.click(screen.getByRole("button", { name: "Not now" }));

    expect(screen.queryByText(suggested.title)).not.toBeInTheDocument();
    expect(onStartTask).not.toHaveBeenCalled();
  });

  it.each([
    ["in Doing", doingCard],
    ["outside Doing", todoCard],
  ])("pin: a suggestion %s shows its number, title, urgency badge and reason", async (_where, base) => {
    const overdue = { ...base, dueDate: "2000-01-01" };

    await renderPanel([overdue]);

    const suggestion = within(suggestionFor(overdue));
    expect(suggestion.getByText("1")).toBeInTheDocument();
    expect(suggestion.getByText(overdue.title)).toBeInTheDocument();
    expect(suggestion.getByText("Overdue")).toBeInTheDocument();
    expect(suggestion.getByText(reasonFor(overdue))).toBeInTheDocument();
  });
});
