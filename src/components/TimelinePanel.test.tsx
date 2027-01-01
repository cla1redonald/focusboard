import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_COLUMNS } from "../app/constants";
import type { Card } from "../app/types";
import { TimelinePanel } from "./TimelinePanel";

const terminalColumn = DEFAULT_COLUMNS.find((column) => column.isTerminal)!;

const completedCard: Card = {
  id: "card-1",
  column: terminalColumn.id,
  title: "Ship it",
  order: 0,
  createdAt: "2026-06-08T09:00:00.000Z",
  updatedAt: "2026-06-08T09:00:00.000Z",
  tags: [],
  checklist: [],
};

// Matches the empty message before and after the rewording, for behaviour that must not change.
const EITHER_MESSAGE = /^No cards to (display|show)$/;

function renderPanel(cards: Card[] = [], onClose = vi.fn()) {
  return render(
    <TimelinePanel open cards={cards} columns={DEFAULT_COLUMNS} onClose={onClose} onOpenCard={vi.fn()} />,
  );
}

function expectNewMessage(container: HTMLElement) {
  expect(screen.getAllByText("No cards to show", { exact: true })).toHaveLength(1);
  expect(screen.getByText("No cards to show").textContent).toBe("No cards to show");
  expect(container).not.toHaveTextContent("No cards to display");
}

describe("TimelinePanel", () => {
  it("AC1: shows \"No cards to show\" for no cards under By Column and By Urgency", async () => {
    const user = userEvent.setup();
    const { container } = renderPanel();

    expectNewMessage(container);

    await user.click(screen.getByRole("button", { name: "By Urgency" }));

    expectNewMessage(container);
  });

  it("AC2: shows \"No cards to show\" when the only card is completed and hidden", () => {
    const { container } = renderPanel([completedCard]);

    expect(screen.getByRole("checkbox", { name: "Show completed" })).not.toBeChecked();
    expectNewMessage(container);
  });

  it("pin: Flat with no cards shows the All Cards (0) heading and no message", async () => {
    const user = userEvent.setup();
    renderPanel();

    await user.click(screen.getByRole("button", { name: "Flat" }));

    expect(screen.getByText("All Cards (0)")).toBeInTheDocument();
    expect(screen.queryByText(EITHER_MESSAGE)).not.toBeInTheDocument();
  });

  it("pin: ticking Show completed draws the completed card and removes the message", async () => {
    const user = userEvent.setup();
    renderPanel([completedCard]);

    expect(screen.getByText(EITHER_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByText("Ship it")).not.toBeInTheDocument();

    await user.click(screen.getByRole("checkbox", { name: "Show completed" }));

    expect(screen.getByText("Ship it")).toBeInTheDocument();
    expect(screen.queryByText(EITHER_MESSAGE)).not.toBeInTheDocument();
  });

  it("pin: no message under any grouping when a card is drawn", async () => {
    const user = userEvent.setup();
    renderPanel([{ ...completedCard, column: "todo" }]);

    for (const grouping of ["By Column", "By Urgency", "Flat"]) {
      await user.click(screen.getByRole("button", { name: grouping }));

      expect(screen.getByText("Ship it")).toBeInTheDocument();
      expect(screen.queryByText(EITHER_MESSAGE)).not.toBeInTheDocument();
    }
  });

  it("pin: the calendar picture sits above the message and both keep their styling", () => {
    renderPanel();

    const message = screen.getByText(EITHER_MESSAGE);
    const picture = message.previousElementSibling;

    expect(message).toHaveAttribute("class", "text-sm");
    expect(message.parentElement).toHaveAttribute(
      "class",
      "flex flex-col items-center justify-center py-12 text-gray-400 dark:text-gray-500",
    );
    expect(picture?.tagName.toLowerCase()).toBe("svg");
    expect(picture).toHaveAttribute("class", "mb-3 h-12 w-12");
    expect(picture?.querySelector("path")?.getAttribute("d")).toMatch(/^M6\.75 3v2\.25M17\.25 3v2\.25/);
  });

  it("pin: the controls, legend and close button are unchanged", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderPanel([], onClose);

    expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(
      ["Close", "By Column", "By Urgency", "Flat", "Week", "Month", "Quarter"],
    );
    expect(screen.getByRole("checkbox", { name: "Show completed" })).not.toBeChecked();
    for (const label of ["Overdue", "Due in 3 days", "Due in 7 days", "Due in 14 days", "No due date"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }

    await user.click(screen.getByRole("button", { name: "Close" }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
