// "Ignore things like this" on an inbox item: remember its sender or channel
// as her own rule, clear what is already waiting from it, and offer an undo.
// It lives outside App so it can be tested without mounting the app.

import {
  addIgnoreRule,
  ignoreRuleFor,
  matchIgnore,
  normalizeCaptureSettings,
  removeIgnoreRule,
  type CaptureSettings,
  type IgnoreKind,
} from "./captureRules";
import type { CaptureQueueItem, CaptureSource } from "./captureTypes";
import type { DismissUndo } from "./useCaptureQueue";

type Rule = { source: CaptureSource; kind: IgnoreKind; value: string };

export type IgnoreDeps = {
  /** Her capture settings as stored right now. Read again at undo, so a change made in between is kept. */
  getCapture: () => unknown;
  setCapture: (next: CaptureSettings) => void;
  dismissMatching: (rule: Rule) => Promise<{ undo: DismissUndo[]; failed: number }>;
  undoDismiss: (undo: DismissUndo) => Promise<{ ok: boolean; reason?: string }>;
  showToast: (toast: {
    type: "info" | "warning";
    message: string;
    duration?: number;
    undoAction?: () => void;
    independentUndo?: boolean;
  }) => void;
  /** Called once when a write did not save. */
  onWriteFailed: () => void;
  now: () => string;
};

/** How long the undo stays on screen. After that the rule can still be removed in Settings. */
export const IGNORE_UNDO_MS = 8000;

export function ignoreThingsLikeThis(item: CaptureQueueItem, deps: IgnoreDeps): void {
  const rule = ignoreRuleFor(item.source, item.raw_metadata);
  if (!rule) return;

  const current = normalizeCaptureSettings(deps.getCapture());
  const withRule = addIgnoreRule(current, rule, deps.now());
  // No rule added and none already there means the list is full. Dismissing
  // now would hide these while the next one from them still arrived.
  if (!withRule && !matchIgnore(current, item.source, item.raw_metadata)) {
    deps.showToast({ type: "warning", message: "The ignore list is full. Remove a rule in Settings first." });
    return;
  }
  if (withRule) deps.setCapture(withRule);

  // The rule exactly as this tap stored it, so undo can tell it from one she
  // adds herself for the same sender while the toast is still up.
  const added = withRule ? matchIgnore(withRule, item.source, item.raw_metadata) : null;

  // A dismissal that throws is reported like one that did not save, and
  // leaves undo with nothing to put back.
  const dismissed = deps.dismissMatching(rule).catch(() => ({ undo: [] as DismissUndo[], failed: 1 }));
  void dismissed.then(({ failed }) => {
    if (failed > 0) deps.onWriteFailed();
  });

  deps.showToast({
    type: "info",
    message: `Ignoring ${rule.kind === "channel" ? "channel" : "sender"} ${rule.value}.`,
    duration: IGNORE_UNDO_MS,
    // Takes back this rule and these captures only, so it is safe after any other step.
    independentUndo: true,
    undoAction: () => {
      // Only take the rule out if this tap put it in, and it is still the one
      // this tap put in.
      if (added) {
        const now = normalizeCaptureSettings(deps.getCapture());
        const stored = now.ignore.find(
          (r) => r.source === added.source && r.kind === added.kind && r.value === added.value
        );
        if (stored?.createdAt === added.createdAt) deps.setCapture(removeIgnoreRule(now, rule));
      }
      // Waits for the dismissals, so an early undo still puts every one back.
      void dismissed
        .then(({ undo }) => Promise.all(undo.map((entry) => deps.undoDismiss(entry))))
        .then((results) => {
          if (results.some((r) => !r.ok && r.reason === "error")) deps.onWriteFailed();
        })
        .catch(() => deps.onWriteFailed());
    },
  });
}
