import React from "react";
import { getSyncStatus, retrySaveNow, subscribeSyncStatus, type SyncStatus as Status } from "../app/sync";

// What each state says. A notice is a state the owner needs to know about:
// it stays on screen, in words, for as long as it is true.
const VIEWS: Record<Exclude<Status["state"], "off">, (unsaved: boolean) => { text: string; notice: boolean }> = {
  saved: () => ({ text: "Saved", notice: false }),
  saving: () => ({ text: "Saving…", notice: false }),
  connecting: () => ({ text: "Loading your board. Changes are not saved until it has loaded.", notice: true }),
  unavailable: () => ({
    text: "Could not reach the server. This is the copy kept on this device, and changes are not being saved. Trying again.",
    notice: true,
  }),
  offline: (unsaved) =>
    unsaved
      ? { text: "Offline. Your changes are kept in this tab and will be saved when you are back online. Keep this tab open.", notice: true }
      : { text: "Offline", notice: true },
  failed: () => ({ text: "Could not save. Trying again.", notice: true }),
};

/**
 * The one place the board says whether the owner's work has reached the
 * server. Quiet while it has; a plain notice while it has not.
 *
 * Every edit goes through "Saving" and "Saved", so a screen reader is not told
 * about those: it hears the notices, and "Saved" once when one is over.
 */
export function SyncStatus() {
  const status = React.useSyncExternalStore(subscribeSyncStatus, getSyncStatus, getSyncStatus);
  const view = status.state === "off" ? null : VIEWS[status.state](status.unsaved);

  const [spoken, setSpoken] = React.useState("");
  const toSay = !view ? "" : view.notice ? view.text : status.state === "saved" && spoken ? view.text : spoken;
  if (toSay !== spoken) setSpoken(toSay);

  // Always on the page, so that it is already there when its text changes.
  const announcer = (
    <div role="status" aria-live="polite" className="sr-only">
      {toSay}
    </div>
  );
  if (!view) return announcer;

  return (
    <>
    {announcer}
    <div
      data-testid="sync-status"
      data-state={status.state}
      className={
        view.notice
          ? "fixed bottom-3 left-3 z-40 flex max-w-[min(24rem,calc(100vw-1.5rem))] items-center gap-2 rounded-lg border border-amber-500/40 bg-white/95 px-3 py-2 text-xs text-amber-800 shadow-sm backdrop-blur dark:border-amber-400/40 dark:bg-gray-900/95 dark:text-amber-300"
          : "fixed bottom-3 left-3 z-40 rounded-lg bg-white/70 px-2 py-1 text-xs text-gray-500 backdrop-blur dark:bg-gray-900/70 dark:text-gray-400"
      }
    >
      {/* A notice is in the announcer already; reading it twice helps nobody. */}
      <span aria-hidden={view.notice}>{view.text}</span>
      {status.state === "failed" && (
        <button
          type="button"
          onClick={retrySaveNow}
          className="shrink-0 rounded-md border border-amber-500/40 px-2 py-0.5 font-medium transition hover:bg-amber-50 dark:border-amber-400/40 dark:hover:bg-amber-900/30"
        >
          Retry now
        </button>
      )}
    </div>
    </>
  );
}
