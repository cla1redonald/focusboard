/**
 * Tests for the command bar's result: safe formatting, a link per changed card, one Undo,
 * and no confirmation step. The real useAI hook runs against a stubbed fetch.
 */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Card, Column } from "../app/types";
import { CommandBar } from "./CommandBar";

vi.mock("../app/supabase", () => ({ supabase: null }));
vi.mock("../app/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

const COLUMNS = [
  { id: "todo", title: "To Do", order: 0 },
  { id: "doing", title: "In Progress", order: 1 },
  { id: "done", title: "Done", order: 2, isTerminal: true },
] as unknown as Column[];

const card = (id: string, title: string, column = "todo") =>
  ({ id, title, column, order: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", tags: [] }) as unknown as Card;

type Sent = { url: string; body: Record<string, unknown> };
let sent: Sent[];
let answers: unknown[];

const agentResult = (over: Record<string, unknown> = {}) => ({
  ok: true,
  data: { summary: "Done.", steps: [], stoppedAtCap: false, outcome: "done", changes: [], runId: "run-12345678", undoable: false, ...over },
});

beforeEach(() => {
  sent = [];
  answers = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(init.body as string) as Record<string, unknown> });
      const next = answers.shift() as { status?: number; body: unknown; headers?: Record<string, string> } | undefined;
      if (!next) throw new Error(`unexpected request to ${url}`);
      return Promise.resolve(new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: next.headers }));
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function submit(instruction: string) {
  fireEvent.change(screen.getByLabelText("Natural-language board command"), { target: { value: instruction } });
  fireEvent.click(screen.getByRole("button", { name: "Run" }));
  return screen.findByRole("status", { name: "Command result" });
}

function renderBar(props: Partial<React.ComponentProps<typeof CommandBar>> = {}) {
  const onOpenCard = vi.fn();
  render(<CommandBar columns={COLUMNS} onOpenCard={onOpenCard} {...props} />);
  return { onOpenCard };
}

describe("CommandBar: the reply as formatted text", () => {
  it("shows bold, italic and code as formatting, with no raw asterisks or backticks", async () => {
    renderBar();
    answers.push({ body: agentResult({ summary: "Moved **Write report** to *In Progress* and set `dueDate`." }) });
    const panel = await submit("move the report");
    const reply = within(panel).getByTestId("command-reply");
    expect(reply.textContent).toBe("Moved Write report to In Progress and set dueDate.");
    expect(reply.querySelector("strong")?.textContent).toBe("Write report");
    expect(reply.querySelector("em")?.textContent).toBe("In Progress");
    expect(reply.querySelector("code")?.textContent).toBe("dueDate");
  });

  it("shows lists as lists and keeps paragraphs apart", async () => {
    renderBar();
    answers.push({ body: agentResult({ summary: "## Summary\nI did two things:\n\n- Added **Book the venue**\n- Moved *Write report*\n\n1. First\n2. Second\n\nAll done." }) });
    const reply = within(await submit("tidy up")).getByTestId("command-reply");
    expect([...reply.querySelectorAll("ul > li")].map((li) => li.textContent)).toEqual(["Added Book the venue", "Moved Write report"]);
    expect([...reply.querySelectorAll("ol > li")].map((li) => li.textContent)).toEqual(["First", "Second"]);
    expect([...reply.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Summary", "I did two things:", "All done."]);
    expect(reply.textContent).not.toMatch(/[#*]/);
  });

  it("never turns the reply into HTML: tags are shown as the characters they are", async () => {
    renderBar();
    const hostile = 'Done <img src=x onerror="window.__pwned = true"> <script>window.__pwned = true</script> <a href="https://example.test">click</a> **<b>bold</b>**';
    answers.push({ body: agentResult({ summary: hostile }) });
    const reply = within(await submit("tidy up")).getByTestId("command-reply");
    expect(reply.querySelector("img, script, a, b, iframe")).toBeNull();
    expect(reply.textContent).toBe(hostile.replace(/\*\*/g, ""));
    expect((window as unknown as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it("shows a Markdown link as its words only: nothing the model writes becomes clickable", async () => {
    renderBar();
    answers.push({ body: agentResult({ summary: "See [the venue page](https://example.test/steal?x=1) and javascript:alert(1) and https://example.test" }) });
    const reply = within(await submit("tidy up")).getByTestId("command-reply");
    expect(reply.querySelector("a")).toBeNull();
    expect(reply.textContent).toBe("See the venue page and javascript:alert(1) and https://example.test");
  });

  it("leaves lone asterisks and unfinished markers alone", async () => {
    renderBar();
    answers.push({ body: agentResult({ summary: "2 * 3 * 4 is 24, and **this never closes" }) });
    const reply = within(await submit("sum")).getByTestId("command-reply");
    expect(reply.textContent).toBe("2 * 3 * 4 is 24, and **this never closes");
    expect(reply.querySelector("strong, em")).toBeNull();
  });
});

describe("CommandBar: the cards that changed", () => {
  const changes = [
    { cardId: "c1", title: "Book the venue", kind: "added" },
    { cardId: "c2", title: "Write report", kind: "updated" },
    { cardId: "c2", title: "Write report", kind: "moved", to: "doing" },
    { cardId: "c3", title: "Send invites", kind: "completed", to: "done" },
  ];

  it("lists each changed card once, as a link that opens that card", async () => {
    const cards = [card("c1", "Book the venue"), card("c2", "Write report", "doing"), card("c3", "Send invites", "done")];
    const { onOpenCard } = renderBar({ cards });
    answers.push({ body: agentResult({ changes, undoable: true }) });
    const list = within(await submit("tidy up")).getByRole("list", { name: "Cards changed" });
    const rows = within(list).getAllByRole("listitem").map((li) => li.textContent);
    expect(rows).toEqual(["AddedBook the venue", "Updated, Moved to In ProgressWrite report", "CompletedSend invites"]);

    fireEvent.click(within(list).getByRole("button", { name: "Write report" }));
    expect(onOpenCard).toHaveBeenCalledTimes(1);
    expect(onOpenCard).toHaveBeenCalledWith(cards[1]);
  });

  it("shows a card that has not reached this browser yet as plain text, then as a link once it has", async () => {
    const onOpenCard = vi.fn();
    const { rerender } = render(<CommandBar columns={COLUMNS} cards={[]} onOpenCard={onOpenCard} />);
    answers.push({ body: agentResult({ changes: [changes[0]] }) });
    const panel = await submit("add a card");
    expect(within(panel).getByText("Book the venue").tagName).toBe("SPAN");
    expect(within(panel).queryByRole("button", { name: "Book the venue" })).toBeNull();

    // The card arrives over realtime, with the title it has now.
    rerender(<CommandBar columns={COLUMNS} cards={[card("c1", "Book the venue (Friday)")]} onOpenCard={onOpenCard} />);
    fireEvent.click(within(panel).getByRole("button", { name: "Book the venue (Friday)" }));
    expect(onOpenCard).toHaveBeenCalledTimes(1);
  });

  it("shows a card title as text even when it contains markup", async () => {
    renderBar({ cards: [] });
    answers.push({ body: agentResult({ changes: [{ cardId: "c9", title: "<img src=x onerror=alert(1)> **x**", kind: "added" }] }) });
    const panel = await submit("add a card");
    expect(panel.querySelector("img")).toBeNull();
    expect(within(panel).getByText("<img src=x onerror=alert(1)> **x**")).toBeInTheDocument();
  });
});

describe("CommandBar: acting at once, with one Undo", () => {
  it("sends the instruction straight away, with no confirmation step", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    renderBar();
    answers.push({ body: agentResult() });
    await submit("archive everything in Done");
    expect(sent).toEqual([{ url: "/api/ai/agent", body: { instruction: "archive everything in Done" } }]);
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    confirmSpy.mockRestore();
  });

  it("offers one Undo for the whole run, sends only the run id, and shows what was put back", async () => {
    renderBar({ cards: [card("c1", "Book the venue")] });
    answers.push({ body: agentResult({ undoable: true, changes: [
      { cardId: "c1", title: "Book the venue", kind: "added" },
      { cardId: "c2", title: "Write report", kind: "moved", to: "doing" },
    ] }) });
    const panel = await submit("tidy up");
    expect(within(panel).getAllByRole("button", { name: "Undo this command" })).toHaveLength(1);
    expect(within(panel).getByRole("button", { name: "Undo this command" })).toHaveTextContent("Undo");

    answers.push({ body: { ok: true, data: {
      runId: "run-12345678",
      summary: "Undid the changes to 1 card. 1 card was left alone because it has changed since.",
      undone: [{ cardId: "c1", title: "Book the venue" }],
      skipped: [{ cardId: "c2", title: "Write report", reason: "changed" }],
    } } });
    fireEvent.click(within(panel).getByRole("button", { name: "Undo this command" }));

    expect(await within(panel).findByText("Undid the changes to 1 card. 1 card was left alone because it has changed since.")).toBeInTheDocument();
    expect(sent[1]).toEqual({ url: "/api/ai/agent/undo", body: { runId: "run-12345678" } });
    expect(within(panel).getByRole("list", { name: "Cards not put back" }).textContent).toBe("Write report: changed since, so it was left alone");
    // Undone once: the button and the list of changes are gone.
    expect(within(panel).queryByRole("button", { name: "Undo this command" })).toBeNull();
    expect(within(panel).queryByRole("list", { name: "Cards changed" })).toBeNull();
  });

  it("keeps Undo available when the undo request fails, so it can be pressed again", async () => {
    renderBar();
    answers.push({ body: agentResult({ undoable: true, changes: [{ cardId: "c1", title: "Book the venue", kind: "added" }] }) });
    const panel = await submit("add a card");
    answers.push({ status: 503, body: { ok: false, error: { code: "INTERNAL", message: "Undo could not finish. Try again in a minute." } } });
    fireEvent.click(within(panel).getByRole("button", { name: "Undo this command" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Undo could not finish. Try again in a minute.");
    expect(within(panel).getByRole("button", { name: "Undo this command" })).toBeEnabled();
    // The error is about this result, so it is not labelled as an earlier one.
    expect(within(panel).queryByText("From your earlier command")).toBeNull();
  });

  it("keeps Undo when a card could not be put back, so the retry the message asks for can be made", async () => {
    renderBar();
    answers.push({ body: agentResult({ undoable: true, changes: [
      { cardId: "c1", title: "Book the venue", kind: "added" },
      { cardId: "c2", title: "Write report", kind: "moved", to: "doing" },
    ] }) });
    const panel = await submit("tidy up");

    answers.push({ body: { ok: true, data: {
      runId: "run-12345678",
      summary: "Undid the changes to 1 card. 1 card could not be put back. Try again.",
      undone: [{ cardId: "c1", title: "Book the venue" }],
      skipped: [{ cardId: "c2", title: "Write report", reason: "failed" }],
      retryable: true,
    } } });
    fireEvent.click(within(panel).getByRole("button", { name: "Undo this command" }));
    expect(await within(panel).findByText("Undid the changes to 1 card. 1 card could not be put back. Try again.")).toBeInTheDocument();
    expect(within(panel).getByRole("list", { name: "Cards not put back" }).textContent).toBe("Write report: could not be put back");
    // "Try again" needs something to press.
    const again = within(panel).getByRole("button", { name: "Undo this command" });
    expect(again).toBeEnabled();

    answers.push({ body: { ok: true, data: {
      runId: "run-12345678", summary: "Undid the changes to 2 cards.",
      undone: [{ cardId: "c1", title: "Book the venue" }, { cardId: "c2", title: "Write report" }], skipped: [], retryable: false,
    } } });
    fireEvent.click(again);
    expect(await within(panel).findByText("Undid the changes to 2 cards.")).toBeInTheDocument();
    expect(sent[2]).toEqual({ url: "/api/ai/agent/undo", body: { runId: "run-12345678" } });
    expect(within(panel).queryByText(/could not be put back/)).toBeNull();
    expect(within(panel).queryByRole("button", { name: "Undo this command" })).toBeNull();
  });

  it("keeps the last result and its Undo when the next command fails", async () => {
    renderBar({ cards: [card("c1", "Book the venue")] });
    answers.push({ body: agentResult({ summary: "Added the card.", undoable: true, changes: [{ cardId: "c1", title: "Book the venue", kind: "added" }] }) });
    await submit("add a card to book the venue");

    answers.push({ status: 503, body: { ok: false, error: { code: "AI_UNAVAILABLE", message: "The assistant is busy right now. Try again in a minute." } } });
    fireEvent.change(screen.getByLabelText("Natural-language board command"), { target: { value: "move it to done" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The assistant is busy right now.");

    // The first run really happened. Its result and its Undo must still be reachable,
    // and the panel says it is not the answer to the command that just failed.
    const panel = screen.getByRole("status", { name: "Command result" });
    expect(within(panel).getByText("From your earlier command")).toBeInTheDocument();
    expect(within(panel).getByTestId("command-reply").textContent).toBe("Added the card.");
    expect(within(panel).getByRole("button", { name: "Undo this command" })).toBeEnabled();
    answers.push({ body: { ok: true, data: { runId: "run-12345678", summary: "Undid the changes to 1 card.", undone: [{ cardId: "c1", title: "Book the venue" }], skipped: [], retryable: false } } });
    fireEvent.click(within(panel).getByRole("button", { name: "Undo this command" }));
    expect(await within(panel).findByText("Undid the changes to 1 card.")).toBeInTheDocument();
    expect(sent[2]).toEqual({ url: "/api/ai/agent/undo", body: { runId: "run-12345678" } });
  });

  it("says when the result on show is what the first attempt did", async () => {
    renderBar();
    answers.push({ body: agentResult({ summary: "Added it." }), headers: { "Idempotent-Replayed": "true" } }, { body: agentResult({ summary: "Added another." }) });
    expect(await submit("add a card")).toHaveTextContent("From your first attempt. Nothing was run again.");
    await submit("add a card");
    await waitFor(() => expect(screen.getByRole("status", { name: "Command result" })).toHaveTextContent("Added another."));
    expect(screen.queryByText(/From your first attempt/)).toBeNull();
  });

  it("replaces the last result, and what was undone, when the next command succeeds", async () => {
    renderBar();
    answers.push({ body: agentResult({ summary: "Added the card.", undoable: true, changes: [{ cardId: "c1", title: "Book the venue", kind: "added" }] }) });
    const panel = await submit("add a card to book the venue");
    answers.push({ body: { ok: true, data: { runId: "run-12345678", summary: "Undid the changes to 1 card.", undone: [{ cardId: "c1", title: "Book the venue" }], skipped: [], retryable: false } } });
    fireEvent.click(within(panel).getByRole("button", { name: "Undo this command" }));
    await within(panel).findByText("Undid the changes to 1 card.");

    answers.push({ body: agentResult({ summary: "Moved it.", runId: "run-87654321", undoable: true, changes: [{ cardId: "c2", title: "Write report", kind: "moved", to: "doing" }] }) });
    fireEvent.change(screen.getByLabelText("Natural-language board command"), { target: { value: "move the report" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByText("Moved it.")).toBeInTheDocument();
    const next = screen.getByRole("status", { name: "Command result" });
    expect(within(next).queryByText("From your earlier command")).toBeNull();
    expect(within(next).queryByText("Undid the changes to 1 card.")).toBeNull();
    expect(within(next).queryByText("Added the card.")).toBeNull();
    expect(within(next).getByRole("button", { name: "Undo this command" })).toBeEnabled();
  });

  it("offers no Undo when the run changed nothing that can be put back", async () => {
    renderBar();
    answers.push({ body: agentResult({ summary: "You have 3 cards in To Do.", undoable: false }) });
    const panel = await submit("how many cards are in To Do?");
    expect(within(panel).queryByRole("button", { name: "Undo this command" })).toBeNull();
  });

  it("says when a run did not finish and how many steps failed", async () => {
    renderBar();
    answers.push({ body: agentResult({
      summary: "Ran out of time before finishing. The changes listed below were made. Check the board before trying again.",
      stoppedAtCap: true, outcome: "out_of_time",
      steps: [{ tool: "add_card", args: {}, ok: true }, { tool: "move_card", args: {}, ok: false, error: "Card not found" }],
    }) });
    const panel = await submit("tidy up");
    expect(within(panel).getByText("did not finish")).toBeInTheDocument();
    expect(within(panel).getByText("1 failed")).toBeInTheDocument();
  });

  it("shows the server's plain message when the command fails, and keeps what was typed", async () => {
    renderBar();
    answers.push({ status: 429, body: { ok: false, error: { code: "RATE_LIMITED", message: "You have used all 100 AI requests for today. The limit resets at midnight UTC." } } });
    fireEvent.change(screen.getByLabelText("Natural-language board command"), { target: { value: "tidy up" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("You have used all 100 AI requests for today. The limit resets at midnight UTC.");
    expect(screen.getByLabelText("Natural-language board command")).toHaveValue("tidy up");
    expect(screen.queryByRole("status", { name: "Command result" })).toBeNull();
  });

  it("can be dismissed", async () => {
    renderBar();
    answers.push({ body: agentResult() });
    const panel = await submit("tidy up");
    fireEvent.click(within(panel).getByRole("button", { name: "Dismiss result" }));
    await waitFor(() => expect(screen.queryByRole("status", { name: "Command result" })).toBeNull());
  });
});
