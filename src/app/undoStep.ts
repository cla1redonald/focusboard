// Which step would Undo take back right now?
//
// A toast offers "Undo" for the step it names ("Moved X to Done"). The board's
// undo takes back the most recent step, whatever it is, so once anything else
// has happened the toast's button would undo the wrong thing. Every action the
// board dispatches gets a number here; the reducer remembers the number of the
// step at the top of the undo history, and the board publishes it. A toast
// keeps its button only while that number is its own.

let dispatched = 0;
let undoable: number | null = null;
const listeners = new Set<() => void>();

/** A number for the action about to be dispatched. */
export function nextStep(): number {
  dispatched += 1;
  return dispatched;
}

/** The number given to the most recent dispatch, or 0 if there has been none. */
export function lastDispatchedStep(): number {
  return dispatched;
}

/** Called by the board after each change: the step Undo would take back, if it is known. */
export function publishUndoableStep(step: number | null): void {
  if (step === undoable) return;
  undoable = step;
  for (const listener of [...listeners]) listener();
}

export function getUndoableStep(): number | null {
  return undoable;
}

export function subscribeUndoableStep(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Tests only. */
export function resetUndoSteps(): void {
  dispatched = 0;
  undoable = null;
}
