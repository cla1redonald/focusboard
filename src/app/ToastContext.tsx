import React from "react";
import { getUndoableStep, lastDispatchedStep, subscribeUndoableStep } from "./undoStep";

export type ToastType = "success" | "error" | "info" | "warning";

export type Toast = {
  id: string;
  type: ToastType;
  message: string;
  duration?: number;
  undoAction?: () => void;
  /**
   * Set when undoAction is not the board's undo but takes back exactly what
   * this toast names, whatever has happened since. Its button then stays for
   * as long as the toast does.
   */
  independentUndo?: boolean;
  /**
   * The board step this toast offers to undo: the action dispatched just
   * before the toast was shown. Set here, not by callers.
   */
  undoStep?: number;
};

type ToastActions = {
  showToast: (toast: Omit<Toast, "id">) => void;
  dismissToast: (id: string) => void;
};

// Separate contexts: actions (stable, never triggers re-renders) vs data (volatile)
const ToastActionContext = React.createContext<ToastActions | null>(null);
const ToastDataContext = React.createContext<Toast[]>([]);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<Toast[]>([]);

  const showToast = React.useCallback((toast: Omit<Toast, "id">) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const newToast: Toast = { id, ...toast };
    // An Undo button names one step ("Moved X to Done"), but the board's undo
    // takes back whatever happened last. The toast is shown straight after
    // its step is dispatched, so that step is the latest one now. The button
    // works, and shows, only while it is still the step Undo would take back.
    // (With no board step ever dispatched there is nothing to tie it to, and
    // the action is left as it was given.)
    const step = lastDispatchedStep();
    if (toast.undoAction && !toast.independentUndo && step > 0) {
      const undo = toast.undoAction;
      newToast.undoStep = step;
      newToast.undoAction = () => {
        if (getUndoableStep() === step) undo();
      };
    }
    setToasts((prev) => [...prev, newToast]);

    // Auto-dismiss after duration (default 3000ms)
    const duration = toast.duration ?? 3000;
    if (duration > 0) {
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, duration);
    }
  }, []);

  const dismissToast = React.useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // Actions object is stable (both functions are useCallback with empty deps)
  const actions = React.useMemo(
    () => ({ showToast, dismissToast }),
    [showToast, dismissToast]
  );

  // Once something else has happened on the board, a toast's Undo would take
  // back the wrong step: its button is removed.
  const undoableStep = React.useSyncExternalStore(subscribeUndoableStep, getUndoableStep, getUndoableStep);
  const shown = React.useMemo(
    () =>
      toasts.map((t) =>
        t.undoStep !== undefined && t.undoStep !== undoableStep ? { ...t, undoAction: undefined } : t
      ),
    [toasts, undoableStep]
  );

  return (
    <ToastActionContext.Provider value={actions}>
      <ToastDataContext.Provider value={shown}>
        {children}
      </ToastDataContext.Provider>
    </ToastActionContext.Provider>
  );
}

/** Use in components that SHOW toasts — stable, never causes re-render */
export function useToast() {
  const context = React.useContext(ToastActionContext);
  if (!context) {
    throw new Error("useToast must be used within a ToastProvider");
  }
  return context;
}

/** As useToast, but null when there is no provider above (a component rendered on its own). */
export function useOptionalToast() {
  return React.useContext(ToastActionContext);
}

/** Use in components that DISPLAY toasts — re-renders when toasts change */
export function useToastData() {
  return React.useContext(ToastDataContext);
}
