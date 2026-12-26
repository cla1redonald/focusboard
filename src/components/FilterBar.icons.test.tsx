import { useState } from "react";
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  Archive,
  Ban,
  Brain,
  CheckCircle,
  Flame,
  Lightbulb,
  ListTodo,
  Package,
  Palette,
  Rocket,
  Target,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { FilterBar } from "./FilterBar";
import { Column as BoardColumn } from "./Column";
import { DEFAULT_COLUMN_ICONS, ICON_MAP } from "../app/constants";
import { DEFAULT_FILTER } from "../app/filters";
import type { Column, FilterState } from "../app/types";

const KNOWN: [string, LucideIcon][] = [
  ["archive", Archive],
  ["palette", Palette],
  ["list-todo", ListTodo],
  ["zap", Zap],
  ["ban", Ban],
  ["check-circle", CheckCircle],
  ["lightbulb", Lightbulb],
  ["rocket", Rocket],
  ["target", Target],
  ["package", Package],
  ["brain", Brain],
  ["flame", Flame],
];

function makeColumn(id: string, title: string, icon: string): Column {
  return { id, title, icon, color: "#a89880", wipLimit: null, isTerminal: false, order: 0 };
}

// Holds the filter in state, as the board does
function Harness({ columns, initial }: { columns: Column[]; initial: FilterState }) {
  const [filter, setFilter] = useState(initial);
  return (
    <>
      <FilterBar
        filter={filter}
        onChange={setFilter}
        columns={columns}
        allTags={[]}
        resultCount={10}
        totalCount={10}
      />
      <output data-testid="chosen-columns">{filter.columns.join(",")}</output>
    </>
  );
}

async function openPanel(columns: Column[], initial: Partial<FilterState> = {}) {
  const user = userEvent.setup();
  const view = render(<Harness columns={columns} initial={{ ...DEFAULT_FILTER, ...initial }} />);
  await user.click(screen.getByRole("button", { name: /^Filters/ }));
  return { user, ...view };
}

function renderHeader(title: string, icon: string) {
  const view = render(
    <BoardColumn
      id="col"
      title={title}
      cards={[]}
      accentColor="#a89880"
      icon={icon}
      countLabel="0"
      headerState="normal"
      onAdd={() => {}}
      onOpenCard={() => {}}
    />,
  );
  // The part of the header that holds the icon and the title
  const header = screen.getByText(title, { exact: true }).parentElement as HTMLElement;
  return { header, ...view };
}

// The drawing inside an icon, whatever its size or colour
function drawingOf(Icon: LucideIcon): string {
  const view = render(<Icon />);
  const drawing = view.container.querySelector("svg")!.innerHTML;
  view.unmount();
  return drawing;
}

function expectPictureAndTitle(element: HTMLElement, title: string, drawing: string) {
  expect(element.textContent?.trim()).toBe(title);
  const pictures = element.querySelectorAll("svg");
  expect(pictures).toHaveLength(1);
  expect(pictures[0].innerHTML).toBe(drawing);
}

describe("FilterBar column icons", () => {
  it.each(KNOWN)(
    "AC1: the button of a column with the icon %s shows its picture and is named by the title alone",
    async (name, Icon) => {
      const drawing = drawingOf(Icon);
      await openPanel([makeColumn("col", "Ideas", name)]);

      const button = screen.getByRole("button", { name: "Ideas" });

      expectPictureAndTitle(button, "Ideas", drawing);
    },
  );

  it("AC1: each column button shows the picture of its own column", async () => {
    const archive = drawingOf(Archive);
    const zap = drawingOf(Zap);
    await openPanel([makeColumn("backlog", "Backlog", "archive"), makeColumn("doing", "Doing", "zap")]);

    expectPictureAndTitle(screen.getByRole("button", { name: "Backlog" }), "Backlog", archive);
    expectPictureAndTitle(screen.getByRole("button", { name: "Doing" }), "Doing", zap);
  });

  it("AC1: a chosen column still shows its picture and is named by the title alone", async () => {
    const drawing = drawingOf(Zap);
    await openPanel([makeColumn("doing", "Doing", "zap")], { columns: ["doing"] });

    expectPictureAndTitle(screen.getByRole("button", { name: "Doing" }), "Doing", drawing);
  });

  it("AC2: x-circle is in the list of icons", () => {
    expect(ICON_MAP).toHaveProperty(["x-circle"]);
  });

  it("AC2: a column with the icon x-circle shows a picture, not the word, in its board header", () => {
    const { header } = renderHeader("Won't Do", "x-circle");

    expect(header.textContent?.trim()).toBe("Won't Do");
    expect(header.querySelectorAll("svg")).toHaveLength(1);
    expect(screen.queryByText(/x-circle/)).not.toBeInTheDocument();
  });

  it("AC2: a column with the icon x-circle shows a picture, not the word, on its filter button", async () => {
    await openPanel([makeColumn("wontdo", "Won't Do", "x-circle")]);

    const button = screen.getByRole("button", { name: "Won't Do" });

    expect(button.textContent?.trim()).toBe("Won't Do");
    expect(button.querySelectorAll("svg")).toHaveLength(1);
  });

  it("AC2: x-circle gives the same picture in the board header and on the filter button", async () => {
    const board = renderHeader("Won't Do", "x-circle");
    const onBoard = board.header.querySelector("svg")?.innerHTML;
    board.unmount();

    await openPanel([makeColumn("wontdo", "Won't Do", "x-circle")]);
    const onButton = screen.getByRole("button", { name: /Won't Do$/ }).querySelector("svg")?.innerHTML;

    expect(onBoard).toBeTruthy();
    expect(onButton).toBe(onBoard);
  });

  it.each(KNOWN)("pin: the board header draws %s as its picture", (name, Icon) => {
    const drawing = drawingOf(Icon);
    const { header } = renderHeader("Ideas", name);

    expectPictureAndTitle(header, "Ideas", drawing);
  });

  it("pin: the icons offered for a column in Settings stay the same", () => {
    expect([...DEFAULT_COLUMN_ICONS].sort()).toEqual(KNOWN.map(([name]) => name).sort());
  });

  it.each(["📋", "my-own-icon"])(
    "pin: the unknown icon %s is shown as it is beside the title",
    async (icon) => {
      await openPanel([makeColumn("todo", "To Do", icon)]);

      const button = screen.getByRole("button", { name: /To Do$/ });

      expect(button.textContent?.trim()).toMatch(new RegExp(`^${icon}\\s*To Do$`, "u"));
      expect(button).toHaveAccessibleName(new RegExp(`^${icon}\\s*To Do$`, "u"));
      expect(button.querySelector("svg")).toBeNull();
    },
  );

  it.each([
    { kind: "a known icon", icon: "archive" },
    { kind: "an emoji", icon: "📋" },
  ])("pin: pressing the button of a column with $kind turns its filter on and off", async ({ icon }) => {
    const { user } = await openPanel([makeColumn("backlog", "Backlog", icon)]);
    const button = screen.getByRole("button", { name: /Backlog$/ });
    const chosen = screen.getByTestId("chosen-columns");
    const offClasses = ["bg-gray-100", "text-gray-700", "dark:bg-gray-700", "dark:text-gray-300"];

    expect(chosen).toHaveTextContent(/^$/);
    expect(button).toHaveClass(...offClasses);
    expect(button).not.toHaveClass("bg-emerald-500");

    await user.click(button);

    expect(chosen).toHaveTextContent(/^backlog$/);
    expect(button).toHaveClass("bg-emerald-500", "text-white");
    expect(button).not.toHaveClass("bg-gray-100");

    await user.click(button);

    expect(chosen).toHaveTextContent(/^$/);
    expect(button).toHaveClass(...offClasses);
    expect(button).not.toHaveClass("bg-emerald-500");
  });
});
