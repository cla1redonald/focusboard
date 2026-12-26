import { useState } from "react";
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FilterBar } from "./FilterBar";
import { DEFAULT_FILTER } from "../app/filters";
import type { Column, FilterState } from "../app/types";

const columns: Column[] = [
  { id: "todo", title: "To Do", icon: "📋" },
  { id: "doing", title: "Doing", icon: "🔨" },
] as Column[];

function makeFilter(overrides: Partial<FilterState> = {}): FilterState {
  return { ...DEFAULT_FILTER, ...overrides };
}

// Holds the filter in state, as the board does
function Harness({ initial }: { initial: FilterState }) {
  const [filter, setFilter] = useState(initial);
  const isDefault = JSON.stringify(filter) === JSON.stringify(DEFAULT_FILTER);
  return (
    <FilterBar
      filter={filter}
      onChange={setFilter}
      columns={columns}
      allTags={["urgent", "home"]}
      resultCount={isDefault ? 10 : 3}
      totalCount={10}
    />
  );
}

const filtersButton = () => screen.getByRole("button", { name: /^Filters/ });
const searchBox = () => screen.getByPlaceholderText(/Search cards/);

function expectCount(count: number) {
  expect(filtersButton()).toHaveTextContent(new RegExp(`^Filters\\s*${count}$`));
}

function expectNoCount() {
  expect(filtersButton()).toHaveTextContent(/^Filters$/);
}

const cases: { label: string; filter: Partial<FilterState>; count: number }[] = [
  { label: "a column", filter: { columns: ["todo"] }, count: 1 },
  { label: "a tag", filter: { tags: ["urgent"] }, count: 1 },
  { label: "a due date", filter: { dueDate: "overdue" }, count: 1 },
  { label: "blocked", filter: { hasBlocker: true }, count: 1 },
  { label: "not blocked", filter: { hasBlocker: false }, count: 1 },
  { label: "two columns", filter: { columns: ["todo", "doing"] }, count: 1 },
  { label: "two tags", filter: { tags: ["urgent", "home"] }, count: 1 },
  { label: "a column and a tag", filter: { columns: ["todo"], tags: ["urgent"] }, count: 2 },
  {
    label: "a tag, a due date and blocked",
    filter: { tags: ["urgent"], dueDate: "today", hasBlocker: true },
    count: 3,
  },
  {
    label: "all four kinds",
    filter: {
      columns: ["todo", "doing"],
      tags: ["urgent", "home"],
      dueDate: "this-week",
      hasBlocker: false,
    },
    count: 4,
  },
];

describe("FilterBar filter count", () => {
  it.each(cases)(
    "AC1: with search text, $label shows $count on the Filters button",
    ({ filter, count }) => {
      render(<Harness initial={makeFilter({ ...filter, search: "CI" })} />);

      expectCount(count);
    },
  );

  it("AC1: the number stays while typing in the search box", async () => {
    const user = userEvent.setup();
    render(<Harness initial={makeFilter({ hasBlocker: true })} />);
    expectCount(1);

    await user.type(searchBox(), "CI");

    expect(searchBox()).toHaveValue("CI");
    expectCount(1);
  });

  it("AC1: choosing a filter with text already in the search box shows the number", async () => {
    const user = userEvent.setup();
    render(<Harness initial={makeFilter({ search: "CI" })} />);

    await user.click(filtersButton());
    await user.click(screen.getByRole("button", { name: "Blocked" }));

    expectCount(1);
  });

  it.each(cases)(
    "pin: with an empty search box, $label shows $count on the Filters button",
    ({ filter, count }) => {
      render(<Harness initial={makeFilter(filter)} />);

      expectCount(count);
    },
  );

  it("pin: with no filter and no search text the button shows no number", () => {
    render(<Harness initial={makeFilter()} />);

    expectNoCount();
  });

  it("pin: search text alone adds no number", async () => {
    const user = userEvent.setup();
    render(<Harness initial={makeFilter()} />);

    await user.type(searchBox(), "CI");

    expectNoCount();
  });

  it("pin: Clear all removes the number and empties the search box", async () => {
    const user = userEvent.setup();
    render(<Harness initial={makeFilter({ hasBlocker: true, search: "CI" })} />);

    await user.click(screen.getByRole("button", { name: "Clear all" }));

    expect(searchBox()).toHaveValue("");
    expectNoCount();
  });

  it("pin: the Showing line reports the result and total counts", () => {
    render(
      <FilterBar
        filter={makeFilter({ hasBlocker: true, search: "CI" })}
        onChange={vi.fn()}
        columns={columns}
        allTags={[]}
        resultCount={3}
        totalCount={10}
      />,
    );

    expect(screen.getByText(/^Showing/)).toHaveTextContent("Showing 3 of 10 cards");
  });

  it("pin: the number keeps its look", () => {
    render(<Harness initial={makeFilter({ hasBlocker: true })} />);

    expect(screen.getByText("1")).toHaveClass(
      "flex", "h-5", "w-5", "items-center", "justify-center",
      "rounded-full", "bg-emerald-500", "text-xs", "text-white",
    );
  });

  it.each([
    { label: "a filter", filter: { hasBlocker: true } },
    { label: "a filter and search text", filter: { hasBlocker: true, search: "CI" } },
    { label: "search text only", filter: { search: "CI" } },
  ])("pin: the button is highlighted with $label", ({ filter }) => {
    render(<Harness initial={makeFilter(filter)} />);

    expect(filtersButton()).toHaveClass("border-emerald-500", "bg-emerald-50", "text-emerald-700");
  });

  it("pin: the button is not highlighted with nothing on", () => {
    render(<Harness initial={makeFilter()} />);

    expect(filtersButton()).toHaveClass("border-gray-200", "bg-white", "text-gray-700");
    expect(filtersButton()).not.toHaveClass("border-emerald-500");
  });
});
