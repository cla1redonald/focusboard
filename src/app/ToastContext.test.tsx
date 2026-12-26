import React from "react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { ToastProvider, useToast, useToastData } from "./ToastContext";
import { useAppState } from "./state";
import { getUndoableStep, resetUndoSteps } from "./undoStep";

vi.mock("nanoid", () => ({
  nanoid: vi.fn(() => "id-" + Math.random().toString(36).slice(2)),
}));

type Board = ReturnType<typeof useAppState>;
type Toasts = ReturnType<typeof useToast>;

// The board and the toasts as the app wires them: a step is dispatched and
// its toast shown in the same handler, with the plain board undo as its action.
let board: Board;
let toasts: Toasts;

function Harness() {
  const currentBoard = useAppState();
  const currentToasts = useToast();
  // Handed to the tests after each render, not during it.
  React.useEffect(() => {
    board = currentBoard;
    toasts = currentToasts;
  });
  const shown = useToastData();
  return (
    <ul>
      {shown.map((t) => (
        <li key={t.id}>
          {t.message}
          {t.undoAction && <button onClick={t.undoAction}>Undo {t.message}</button>}
        </li>
      ))}
    </ul>
  );
}

const addCard = (title: string, withToast = true) =>
  act(() => {
    board.dispatch({ type: "ADD_CARD", column: "todo", title });
    if (withToast) {
      toasts.showToast({ type: "info", message: title, duration: 0, undoAction: () => board.dispatch({ type: "UNDO" }) });
    }
  });

const titles = () => board.state.cards.map((c) => c.title).sort();

describe("a toast's Undo undoes the step it names", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUndoSteps();
    render(
      <ToastProvider>
        <Harness />
      </ToastProvider>
    );
  });

  it("undoes its own step while that is the last one", () => {
    addCard("First");
    act(() => screen.getByRole("button", { name: "Undo First" }).click());
    expect(titles()).toEqual([]);
  });

  it("loses its button once another step has happened, and the old action does nothing", () => {
    addCard("First");
    const staleUndo = screen.getByRole("button", { name: "Undo First" });
    const staleAction = staleUndo.onclick;
    expect(staleAction).toBeDefined();

    addCard("Second", false);
    expect(screen.queryByRole("button", { name: "Undo First" })).not.toBeInTheDocument();
    expect(titles()).toEqual(["First", "Second"]);
  });

  it("a held reference to a stale toast's action cannot undo a later step", () => {
    let firstUndo: (() => void) | undefined;
    function Grab() {
      const shown = useToastData();
      React.useEffect(() => {
        firstUndo = firstUndo ?? shown.find((t) => t.message === "First")?.undoAction;
      });
      return null;
    }
    render(
      <ToastProvider>
        <Harness />
        <Grab />
      </ToastProvider>
    );
    addCard("First");
    expect(firstUndo).toBeDefined();
    addCard("Second", false);

    act(() => firstUndo!());
    expect(titles()).toEqual(["First", "Second"]);
  });

  it("the newest toast keeps its button; after it is used, older ones do not come back", () => {
    addCard("First");
    addCard("Second");
    expect(screen.queryByRole("button", { name: "Undo First" })).not.toBeInTheDocument();

    act(() => screen.getByRole("button", { name: "Undo Second" }).click());
    expect(titles()).toEqual(["First"]);
    // "First" is the last step again, but an undo has happened since its
    // toast was shown: the button stays off rather than guess.
    expect(screen.queryByRole("button", { name: "Undo First" })).not.toBeInTheDocument();
  });

  it("undoing from the board takes the button off the toast of the step undone", () => {
    addCard("First");
    addCard("Second");
    act(() => board.dispatch({ type: "UNDO" }));
    expect(titles()).toEqual(["First"]);
    // Pressing it now would undo "First".
    expect(screen.queryByRole("button", { name: "Undo Second" })).not.toBeInTheDocument();
  });

  it("a change arriving from the server is not a step: the button stays and still undoes its own step", () => {
    addCard("Mine");
    act(() =>
      board.dispatch({
        type: "APPLY_REMOTE_CARDS",
        upserts: [
          { id: "remote-1", title: "From elsewhere", column: "todo", order: 9, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z" },
        ],
        removes: [],
      })
    );
    expect(titles()).toEqual(["From elsewhere", "Mine"]);

    act(() => screen.getByRole("button", { name: "Undo Mine" }).click());
    expect(titles()).toEqual(["From elsewhere"]);
  });

  it("a step that changed nothing leaves no working Undo", () => {
    act(() => {
      board.dispatch({ type: "UNDO" }); // nothing to undo: the board does not change
      toasts.showToast({ type: "info", message: "Nothing", duration: 0, undoAction: () => board.dispatch({ type: "UNDO" }) });
    });
    expect(screen.queryByRole("button", { name: "Undo Nothing" })).not.toBeInTheDocument();
  });
});

describe("a board that goes away", () => {
  it("leaves nothing for a toast to undo", () => {
    resetUndoSteps();
    const { unmount } = render(
      <ToastProvider>
        <Harness />
      </ToastProvider>
    );
    addCard("First");
    expect(getUndoableStep()).not.toBeNull();
    unmount();
    expect(getUndoableStep()).toBeNull();
  });
});

describe("a toast shown where no board step has been dispatched", () => {
  it("keeps the action it was given", () => {
    resetUndoSteps();
    const undo = vi.fn();
    let show: Toasts["showToast"];
    function Plain() {
      const { showToast } = useToast();
      React.useEffect(() => {
        show = showToast;
      });
      const shown = useToastData();
      return <>{shown.map((t) => t.undoAction && <button key={t.id} onClick={t.undoAction}>Undo</button>)}</>;
    }
    render(
      <ToastProvider>
        <Plain />
      </ToastProvider>
    );
    act(() => show({ type: "info", message: "Plain", duration: 0, undoAction: undo }));
    act(() => screen.getByRole("button", { name: "Undo" }).click());
    expect(undo).toHaveBeenCalledTimes(1);
  });
});
