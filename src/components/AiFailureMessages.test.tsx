/**
 * What each AI screen shows when the server says no: the daily limit, a refusal, a
 * fault with its reference. Before this the command bar was the only place that showed
 * the server's sentence. The others showed a fixed line and a "Try again" button that
 * could not work, or nothing at all.
 */
import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_COLUMNS, DEFAULT_SETTINGS, DEFAULT_TAGS, DEFAULT_TAG_CATEGORIES } from "../app/constants";
import { ToastProvider, useToastData } from "../app/ToastContext";
import type { Card } from "../app/types";
import { Board } from "./Board";
import { CardModal } from "./CardModal";
import { FocusSuggestionPanel } from "./FocusSuggestionPanel";
import { TodayView } from "./TodayView";
import { WeeklyPlanPanel } from "./WeeklyPlanPanel";

const LIMIT = "You have used all 3 AI requests for today. The limit resets at midnight UTC.";
const FAULT = "The assistant could not complete this request. (ref req_0123456789abcdef)";

const ai = vi.hoisted(() => ({
  error: null as string | null,
  errorStatus: null as number | null,
  getDailyFocus: vi.fn(),
  getWeeklyPlan: vi.fn(),
  breakdownTask: vi.fn(),
  parseCard: vi.fn(),
}));

vi.mock("../app/useAI", () => ({
  AI_LIMIT_STATUS: 429,
  useAI: () => ({
    getDailyFocus: ai.getDailyFocus,
    getWeeklyPlan: ai.getWeeklyPlan,
    breakdownTask: ai.breakdownTask,
    parseCard: ai.parseCard,
    isLoading: false,
    error: ai.error,
    errorStatus: ai.errorStatus,
    lastError: () => ai.error,
  }),
}));

/** Make every AI call fail the way the hook reports it: null, with the message and status set. */
function failWith(message: string, status: number) {
  const fail = async () => {
    ai.error = message;
    ai.errorStatus = status;
    return null;
  };
  ai.getDailyFocus.mockImplementation(fail);
  ai.getWeeklyPlan.mockImplementation(fail);
  ai.breakdownTask.mockImplementation(fail);
  ai.parseCard.mockImplementation(fail);
}

function card(overrides: Partial<Card> = {}): Card {
  return {
    id: "c1",
    column: "todo",
    title: "Write the report",
    order: 0,
    createdAt: "2026-06-01T09:00:00.000Z",
    updatedAt: "2026-06-01T09:00:00.000Z",
    tags: [],
    checklist: [],
    ...overrides,
  };
}

beforeEach(() => {
  ai.error = null;
  ai.errorStatus = null;
  for (const mock of [ai.getDailyFocus, ai.getWeeklyPlan, ai.breakdownTask, ai.parseCard]) mock.mockReset();
});

describe("Daily Focus panel", () => {
  const props = { open: true, cards: [card()], columns: DEFAULT_COLUMNS, onClose: vi.fn(), onStartTask: vi.fn() };

  it("shows the daily limit sentence and offers no Try again, because it cannot work", async () => {
    failWith(LIMIT, 429);
    render(<FocusSuggestionPanel {...props} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(LIMIT);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows a server fault with its reference, and Try again asks once more", async () => {
    failWith(FAULT, 502);
    const user = userEvent.setup();
    render(<FocusSuggestionPanel {...props} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(FAULT);
    expect(ai.getDailyFocus).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(ai.getDailyFocus).toHaveBeenCalledTimes(2));
  });

  it("sends one request when it opens, even when React runs its effects twice", async () => {
    ai.getDailyFocus.mockResolvedValue({ suggestions: [], insight: undefined });
    render(
      <React.StrictMode>
        <FocusSuggestionPanel {...props} />
      </React.StrictMode>,
    );
    await waitFor(() => expect(ai.getDailyFocus).toHaveBeenCalled());
    await act(async () => {});
    expect(ai.getDailyFocus).toHaveBeenCalledTimes(1);
  });

  it("does not ask again by itself after a failure when the board changes underneath it", async () => {
    failWith(LIMIT, 429);
    const { rerender } = render(<FocusSuggestionPanel {...props} />);
    await screen.findByRole("alert");
    // A card arriving from another tab gives the panel a new cards list.
    rerender(<FocusSuggestionPanel {...props} cards={[card(), card({ id: "c2", title: "Another" })]} />);
    await act(async () => {});
    expect(ai.getDailyFocus).toHaveBeenCalledTimes(1);
  });

  it("asks again for the board as it is now when it was closed and reopened during a load", async () => {
    const requests: ((value: unknown) => void)[] = [];
    ai.getDailyFocus.mockImplementation(() => new Promise((resolve) => { requests.push(resolve); }));
    const { rerender } = render(<FocusSuggestionPanel {...props} />);
    rerender(<FocusSuggestionPanel {...props} open={false} />);
    const now = [card({ id: "c2", title: "Call the bank" })];
    rerender(<FocusSuggestionPanel {...props} cards={now} />);
    // Still one request at a time.
    expect(requests).toHaveLength(1);
    await act(async () => { requests[0]({ suggestions: [], insight: "Old answer" }); });
    expect(screen.queryByText("Old answer")).toBeNull();
    expect(requests).toHaveLength(2);
    expect(ai.getDailyFocus.mock.calls[1][0]).toEqual([expect.objectContaining({ id: "c2" })]);
    await act(async () => { requests[1]({ suggestions: [{ cardId: "c2", reason: "Due today", priority: 1 }] }); });
    expect(screen.getByText("Call the bank")).toBeInTheDocument();
  });

  it("does not keep an answer that lands while it is closed for the next time it opens", async () => {
    const requests: ((value: unknown) => void)[] = [];
    ai.getDailyFocus.mockImplementation(() => new Promise((resolve) => { requests.push(resolve); }));
    const { rerender } = render(<FocusSuggestionPanel {...props} />);
    rerender(<FocusSuggestionPanel {...props} open={false} />);
    await act(async () => { requests[0]({ suggestions: [], insight: "Old answer" }); });
    expect(requests).toHaveLength(1);
    rerender(<FocusSuggestionPanel {...props} />);
    expect(screen.queryByText("Old answer")).toBeNull();
    expect(requests).toHaveLength(2);
  });
});

describe("Weekly Plan panel", () => {
  const props = { open: true, cards: [card()], columns: DEFAULT_COLUMNS, onClose: vi.fn(), onSetDueDate: vi.fn() };

  it("shows the daily limit sentence and offers no Try again", async () => {
    failWith(LIMIT, 429);
    render(<WeeklyPlanPanel {...props} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(LIMIT);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows a server fault with its reference and keeps Try again", async () => {
    failWith(FAULT, 502);
    render(<WeeklyPlanPanel {...props} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(FAULT);
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("sends one request when it opens, even when React runs its effects twice", async () => {
    ai.getWeeklyPlan.mockResolvedValue({ suggestions: [] });
    render(
      <React.StrictMode>
        <WeeklyPlanPanel {...props} />
      </React.StrictMode>,
    );
    await waitFor(() => expect(ai.getWeeklyPlan).toHaveBeenCalled());
    await act(async () => {});
    expect(ai.getWeeklyPlan).toHaveBeenCalledTimes(1);
  });

  describe("changing week or refreshing", () => {
    type Pending = { week: string; answer: (value: unknown) => Promise<void> };
    /** Every request stays open until the test answers it. */
    function holdAnswers(): Pending[] {
      const requests: Pending[] = [];
      ai.getWeeklyPlan.mockImplementation((_cards: unknown, options: { weekStart: string }) =>
        new Promise((resolve) => {
          requests.push({ week: options.weekStart, answer: (value) => act(async () => { resolve(value); }) });
        }));
      return requests;
    }
    /** The next-week and previous-week buttons are the two on either side of the dates. */
    const weekButtons = () => {
      const dates = screen.getByText(/^\d{4}-\d{2}-\d{2} - \d{4}-\d{2}-\d{2}$/);
      return { previous: dates.previousElementSibling as HTMLElement, next: dates.nextElementSibling as HTMLElement };
    };
    const plan = (goal: string) => ({ suggestions: [{ cardId: "c1", suggestedDate: "2026-01-01", reason: goal }], weeklyGoal: goal });

    it("changing week while a plan is loading ends with the new week's plan, and never shows the old week's", async () => {
      const requests = holdAnswers();
      const user = userEvent.setup();
      render(<WeeklyPlanPanel {...props} />);
      expect(requests).toHaveLength(1);
      await user.click(weekButtons().next);
      await requests[0].answer(plan("Old week goal"));
      expect(screen.queryByText(/Old week goal/)).toBeNull();
      expect(screen.queryByRole("button", { name: "Apply" })).toBeNull();
      expect(requests).toHaveLength(2);
      expect(requests[1].week).not.toBe(requests[0].week);
      expect(screen.getByText(new RegExp(`^${requests[1].week} - `))).toBeInTheDocument();
      await requests[1].answer(plan("New week goal"));
      expect(screen.getAllByText(/New week goal/)).not.toHaveLength(0);
      expect(screen.queryByText(/Old week goal/)).toBeNull();
      expect(requests).toHaveLength(2);
    });

    it("changing week while a plan is loading does not show the old week's failure either", async () => {
      const requests = holdAnswers();
      const user = userEvent.setup();
      render(<WeeklyPlanPanel {...props} />);
      await user.click(weekButtons().next);
      await requests[0].answer(null);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(requests).toHaveLength(2);
    });

    it("changing week and back again while a plan is loading keeps the one request, whose answer still fits", async () => {
      const requests = holdAnswers();
      const user = userEvent.setup();
      render(<WeeklyPlanPanel {...props} />);
      await user.click(weekButtons().next);
      await user.click(weekButtons().previous);
      await requests[0].answer(plan("This week goal"));
      expect(screen.getAllByText(/This week goal/)).not.toHaveLength(0);
      expect(requests).toHaveLength(1);
    });

    it("closing and reopening while a plan is loading asks again for the board as it is now", async () => {
      const requests = holdAnswers();
      const { rerender } = render(<WeeklyPlanPanel {...props} />);
      rerender(<WeeklyPlanPanel {...props} open={false} />);
      rerender(<WeeklyPlanPanel {...props} cards={[card({ id: "c2", title: "Call the bank" })]} />);
      expect(requests).toHaveLength(1);
      await requests[0].answer(plan("Old goal"));
      expect(screen.queryByText(/Old goal/)).toBeNull();
      expect(requests).toHaveLength(2);
      expect(ai.getWeeklyPlan.mock.calls[1][0]).toEqual([expect.objectContaining({ id: "c2" })]);
    });

    it("changing week after a plan has loaded takes the old plan off the screen, even if the new week fails", async () => {
      const requests = holdAnswers();
      const user = userEvent.setup();
      render(<WeeklyPlanPanel {...props} />);
      await requests[0].answer(plan("Old week goal"));
      await user.click(weekButtons().next);
      expect(requests).toHaveLength(2);
      await requests[1].answer(null);
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(screen.queryByText(/Old week goal/)).toBeNull();
    });

    it("refreshing takes the old suggestions, goal and warning off the screen, even if it fails", async () => {
      const requests = holdAnswers();
      const user = userEvent.setup();
      render(<WeeklyPlanPanel {...props} />);
      await requests[0].answer({ ...plan("Old goal"), capacityWarning: "Old warning" });
      expect(screen.getByText("Old warning")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Refresh suggestions" }));
      expect(requests).toHaveLength(2);
      await requests[1].answer(null);
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(screen.queryByText(/Old goal/)).toBeNull();
      expect(screen.queryByText("Old warning")).toBeNull();
    });
  });
});

describe("Card modal: Break down with AI", () => {
  it("shows the server's sentence under the button", async () => {
    failWith(LIMIT, 429);
    const user = userEvent.setup();
    render(
      <CardModal open card={card()} tags={DEFAULT_TAGS} tagCategories={DEFAULT_TAG_CATEGORIES} onClose={vi.fn()} onSave={vi.fn()} onDelete={vi.fn()} />,
    );
    await user.click(screen.getByRole("button", { name: /Break down with AI/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(LIMIT);
  });
});

describe("Today view", () => {
  const today = (cards: Card[]) => (
    <TodayView
      open
      cards={cards}
      columns={DEFAULT_COLUMNS}
      settings={DEFAULT_SETTINGS}
      captureCount={0}
      onClose={vi.fn()}
      onOpenCard={vi.fn()}
      onStartFocusSession={vi.fn()}
      onSetMainFocus={vi.fn()}
      onToggleSupportTask={vi.fn()}
      onClearDailyPlan={vi.fn()}
      onOpenCapture={vi.fn()}
    />
  );

  it("says the AI ranking was not used, and why, in place of falling back without a word", async () => {
    failWith(LIMIT, 429);
    render(today([card({ dueDate: "2026-06-08" })]));
    const note = await screen.findByRole("status");
    expect(note).toHaveTextContent("AI ranking was not used");
    expect(note).toHaveTextContent(LIMIT);
    expect(screen.getByText("Rules ranked")).toBeInTheDocument();
  });

  it("still says so when React runs its effects twice, with one request", async () => {
    failWith(LIMIT, 429);
    render(<React.StrictMode>{today([card({ dueDate: "2026-06-08" })])}</React.StrictMode>);
    expect(await screen.findByRole("status")).toHaveTextContent(LIMIT);
    expect(ai.getDailyFocus).toHaveBeenCalledTimes(1);
  });

  it("uses the AI ranking even if the board changed while it was being worked out", async () => {
    let answer!: (value: unknown) => void;
    ai.getDailyFocus.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const first = card({ dueDate: "2026-06-08" });
    const { rerender } = render(today([first]));
    await waitFor(() => expect(ai.getDailyFocus).toHaveBeenCalledTimes(1));
    // A card arrives from another tab before the answer does.
    rerender(today([first, card({ id: "c2", title: "Another" })]));
    await act(async () => {
      answer({ suggestions: [{ cardId: "c1", reason: "Due first", priority: 1 }], insight: "One thing matters today." });
    });
    expect(await screen.findByText("AI ranked")).toBeInTheDocument();
    expect(ai.getDailyFocus).toHaveBeenCalledTimes(1);
  });

  it("shows the ranked cards as they are now, and leaves out one that has been finished since", async () => {
    let answer!: (value: unknown) => void;
    ai.getDailyFocus.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const first = card({ title: "Finish the slides" });
    const second = card({ id: "c2", title: "Old title" });
    const { rerender } = render(today([first, second]));
    rerender(today([{ ...first, column: "done" }, { ...second, title: "New title" }]));
    await act(async () => {
      answer({ suggestions: [{ cardId: "c1", reason: "Do first", priority: 1 }, { cardId: "c2", reason: "Do next", priority: 2 }] });
    });
    expect(screen.getByText("AI ranked")).toBeInTheDocument();
    expect(screen.queryByText("Do first")).toBeNull();
    expect(screen.getByText("Do next")).toBeInTheDocument();
    expect(screen.getByText("New title")).toBeInTheDocument();
    expect(screen.queryByText("Old title")).toBeNull();
    // The same holds for a change made after the answer arrived.
    rerender(today([{ ...first, column: "done" }, { ...second, column: "done" }]));
    expect(screen.getByText("Rules ranked")).toBeInTheDocument();
    expect(screen.queryByText("Do next")).toBeNull();
  });
});

describe("Board: the sparkle button on a column's add box", () => {
  function Toasts() {
    const toasts = useToastData();
    return <div data-testid="toasts">{toasts.map((toast) => toast.message).join("|")}</div>;
  }

  it("adds the card as typed and says AI did not read it, with the reason", async () => {
    failWith(LIMIT, 429);
    const onAdd = vi.fn();
    const onAddWithData = vi.fn();
    const user = userEvent.setup();
    const { container } = render(
      <ToastProvider>
        <Board
          cards={[]}
          columns={DEFAULT_COLUMNS}
          settings={DEFAULT_SETTINGS}
          metrics={{ completedCards: [], dailySnapshots: [], wipViolations: 0, currentStreak: 0, longestStreak: 0 }}
          onAdd={onAdd}
          onAddWithData={onAddWithData}
          onMove={vi.fn()}
          onDelete={vi.fn()}
          onOpenCard={vi.fn()}
          onSettings={vi.fn()}
          onOpenMetrics={vi.fn()}
          onOpenTimeline={vi.fn()}
          canUndo={false}
          canRedo={false}
          onUndo={vi.fn()}
          onRedo={vi.fn()}
          onReorderCards={vi.fn()}
          onToggleSwimlaneCollapse={vi.fn()}
        />
        <Toasts />
      </ToastProvider>,
    );
    const input = container.querySelector<HTMLInputElement>('[data-column-input="todo"]')!;
    await user.type(input, "call the venue on Friday");
    await user.click(screen.getByTitle("Use AI to parse this as natural language"));
    await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(1));
    expect(onAdd.mock.calls[0].slice(0, 2)).toEqual(["todo", "call the venue on Friday"]);
    expect(onAddWithData).not.toHaveBeenCalled();
    expect(screen.getByTestId("toasts")).toHaveTextContent(`Added as typed, without AI. ${LIMIT}`);
  });
});
