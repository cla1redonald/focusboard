import { describe, expect, it, vi } from "vitest";
import { ignoreThingsLikeThis, type IgnoreDeps } from "./captureIgnore";
import { MAX_IGNORE_RULES, normalizeCaptureSettings, type CaptureSettings } from "./captureRules";
import type { CaptureQueueItem } from "./captureTypes";
import type { DismissUndo } from "./useCaptureQueue";

const SHOP = "news@shop.example";

function item(overrides: Partial<CaptureQueueItem> = {}): CaptureQueueItem {
  return {
    id: "cap-1",
    user_id: "user-1",
    status: "ready",
    confidence: null,
    source: "email",
    raw_content: "Winter sale starts Friday",
    raw_metadata: { from: `Shop <${SHOP}>` },
    parsed_cards: [{ id: "s1", title: "Look at the winter sale", confidence: 0.6 }],
    created_at: "2026-12-20T10:00:00.000Z",
    processed_at: "2026-12-20T10:00:05.000Z",
    snoozed_until: null,
    ...overrides,
  };
}

const token = (captureId: string): DismissUndo => ({
  captureId,
  at: "2026-12-25T10:00:00.000Z",
  status: "ready",
  processedAt: null,
  hadSuggestions: true,
});

type Toast = Parameters<IgnoreDeps["showToast"]>[0];

function harness(stored: unknown = undefined, dismissed = { undo: [token("cap-1"), token("cap-2")], failed: 0 }) {
  let capture: unknown = stored;
  const toasts: Toast[] = [];
  const deps = {
    getCapture: () => capture,
    setCapture: vi.fn((next: CaptureSettings) => {
      capture = next;
    }),
    dismissMatching: vi.fn(async () => dismissed),
    undoDismiss: vi.fn(async (): Promise<{ ok: boolean; reason?: string }> => ({ ok: true })),
    showToast: vi.fn((toast: Toast) => {
      toasts.push(toast);
    }),
    onWriteFailed: vi.fn(),
    now: () => "2026-12-25T10:00:00.000Z",
  };
  const settings = () => normalizeCaptureSettings(capture);
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return { deps, toasts, settings, flush, set: (next: unknown) => (capture = next) };
}

describe("ignoreThingsLikeThis", () => {
  it("adds the sender as a rule, dismisses what is waiting from them, and offers an undo", async () => {
    const h = harness({ modes: { slack: "digest" }, retentionDays: 7 });
    ignoreThingsLikeThis(item(), h.deps);
    await h.flush();

    expect(h.settings().ignore).toEqual([
      { id: `email:sender:${SHOP}`, source: "email", kind: "sender", value: SHOP, createdAt: "2026-12-25T10:00:00.000Z" },
    ]);
    // The rest of her capture settings are untouched.
    expect(h.settings().modes).toEqual({ slack: "digest" });
    expect(h.settings().retentionDays).toBe(7);
    expect(h.deps.dismissMatching).toHaveBeenCalledWith({ source: "email", kind: "sender", value: SHOP });
    expect(h.toasts).toHaveLength(1);
    expect(h.toasts[0].message).toBe(`Ignoring sender ${SHOP}.`);
    expect(typeof h.toasts[0].undoAction).toBe("function");
    expect(h.deps.onWriteFailed).not.toHaveBeenCalled();
  });

  it("undo takes the rule out again and puts back exactly the captures that tap dismissed", async () => {
    const h = harness({ ignore: [{ id: "r0", source: "slack", kind: "channel", value: "deploys" }] });
    ignoreThingsLikeThis(item(), h.deps);
    await h.flush();
    expect(h.settings().ignore.map((r) => r.value)).toEqual(["deploys", SHOP]);

    h.toasts[0].undoAction?.();
    await h.flush();
    expect(h.settings().ignore.map((r) => r.value)).toEqual(["deploys"]);
    expect(h.deps.undoDismiss.mock.calls.map((c) => (c as unknown as [DismissUndo])[0].captureId)).toEqual(["cap-1", "cap-2"]);
    expect(h.deps.onWriteFailed).not.toHaveBeenCalled();
  });

  it("undo takes the rule out for a long address too", async () => {
    const h = harness();
    ignoreThingsLikeThis(item({ raw_metadata: { from: "notifications.no-reply.customer-orders@mail.shop.example.com" } }), h.deps);
    await h.flush();
    expect(h.settings().ignore).toHaveLength(1);
    // As an earlier version stored it, with the id cut short.
    h.set({ ...h.settings(), ignore: h.settings().ignore.map((r) => ({ ...r, id: r.id.slice(0, 64) })) });

    h.toasts[0].undoAction?.();
    await h.flush();
    expect(h.settings().ignore).toEqual([]);
  });

  it("undo keeps a rule she added in the meantime", async () => {
    const h = harness();
    ignoreThingsLikeThis(item(), h.deps);
    await h.flush();
    const withAnother = h.settings();
    h.set({ ...withAnother, ignore: [...withAnother.ignore, { id: "r9", source: "whatsapp", kind: "sender", value: "sam@friends.example" }] });

    h.toasts[0].undoAction?.();
    await h.flush();
    expect(h.settings().ignore.map((r) => r.value)).toEqual(["sam@friends.example"]);
  });

  it("undo pressed before the dismissals have finished still puts them all back", async () => {
    const h = harness();
    let finish: (value: { undo: DismissUndo[]; failed: number }) => void = () => {};
    h.deps.dismissMatching.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    ignoreThingsLikeThis(item(), h.deps);
    h.toasts[0].undoAction?.();
    await h.flush();
    expect(h.deps.undoDismiss).not.toHaveBeenCalled();

    finish({ undo: [token("cap-1")], failed: 0 });
    await h.flush();
    expect(h.deps.undoDismiss).toHaveBeenCalledTimes(1);
    expect(h.settings().ignore).toEqual([]);
  });

  it("leaves a rule that was already there in place when she undoes", async () => {
    const existing = { id: "r1", source: "email", kind: "sender", value: SHOP };
    const h = harness({ ignore: [existing] });
    ignoreThingsLikeThis(item(), h.deps);
    await h.flush();
    // Nothing to add, but what is waiting from them is still cleared.
    expect(h.deps.setCapture).not.toHaveBeenCalled();
    expect(h.deps.dismissMatching).toHaveBeenCalledTimes(1);

    h.toasts[0].undoAction?.();
    await h.flush();
    expect(h.deps.setCapture).not.toHaveBeenCalled();
    expect(h.settings().ignore.map((r) => r.value)).toEqual([SHOP]);
    expect(h.deps.undoDismiss).toHaveBeenCalledTimes(2);
  });

  it("says the list is full, and dismisses nothing, when the rule cannot be added", async () => {
    const full = Array.from({ length: MAX_IGNORE_RULES }, (_, i) => ({
      id: `r${i}`, source: "email", kind: "sender", value: `sender${i}@list.example`,
    }));
    const h = harness({ ignore: full });
    ignoreThingsLikeThis(item(), h.deps);
    await h.flush();
    expect(h.toasts.map((t) => t.type)).toEqual(["warning"]);
    expect(h.toasts[0].undoAction).toBeUndefined();
    expect(h.deps.setCapture).not.toHaveBeenCalled();
    expect(h.deps.dismissMatching).not.toHaveBeenCalled();
  });

  it("does nothing for a capture with nobody to match on", async () => {
    const h = harness();
    ignoreThingsLikeThis(item({ raw_metadata: {} }), h.deps);
    await h.flush();
    expect(h.deps.showToast).not.toHaveBeenCalled();
    expect(h.deps.setCapture).not.toHaveBeenCalled();
    expect(h.deps.dismissMatching).not.toHaveBeenCalled();
  });

  it("reports a dismissal that could not be saved, once", async () => {
    const h = harness(undefined, { undo: [token("cap-1")], failed: 2 });
    ignoreThingsLikeThis(item(), h.deps);
    await h.flush();
    expect(h.deps.onWriteFailed).toHaveBeenCalledTimes(1);
  });

  it("reports an undo that could not be saved, and not one that had nothing left to undo", async () => {
    const h = harness();
    h.deps.undoDismiss
      .mockResolvedValueOnce({ ok: false, reason: "already" })
      .mockResolvedValueOnce({ ok: false, reason: "gone" });
    ignoreThingsLikeThis(item(), h.deps);
    await h.flush();
    h.toasts[0].undoAction?.();
    await h.flush();
    expect(h.deps.onWriteFailed).not.toHaveBeenCalled();

    const h2 = harness();
    h2.deps.undoDismiss.mockResolvedValueOnce({ ok: false, reason: "error" });
    ignoreThingsLikeThis(item(), h2.deps);
    await h2.flush();
    h2.toasts[0].undoAction?.();
    await h2.flush();
    expect(h2.deps.onWriteFailed).toHaveBeenCalledTimes(1);
  });

  it("names a Slack channel as a channel", async () => {
    const h = harness();
    ignoreThingsLikeThis(item({ source: "slack", raw_metadata: { channel: "#deploys", from: "me" } }), h.deps);
    await h.flush();
    expect(h.toasts[0].message).toBe("Ignoring channel deploys.");
    expect(h.settings().ignore[0]).toMatchObject({ source: "slack", kind: "channel", value: "deploys" });
  });

  // From the review of pull request 98.
  it("undo leaves a rule for the same sender that she removed and added again herself", async () => {
    const h = harness();
    ignoreThingsLikeThis(item(), h.deps);
    await h.flush();
    // In Settings, while the toast is still up: she removes the rule, then adds it back.
    const hers = { ...h.settings().ignore[0], createdAt: "2026-12-25T10:00:03.000Z" };
    h.set({ ...h.settings(), ignore: [hers] });
    h.toasts[0].undoAction?.();
    await h.flush();
    expect(h.settings().ignore).toEqual([hers]);
  });

  it("reports a dismissal that threw, instead of leaving the error unhandled", async () => {
    const h = harness();
    h.deps.dismissMatching.mockRejectedValueOnce(new Error("offline"));
    ignoreThingsLikeThis(item(), h.deps);
    await h.flush();
    expect(h.deps.onWriteFailed).toHaveBeenCalledTimes(1);
    // Undo after that still takes the rule out, and has nothing to put back.
    h.toasts[0].undoAction?.();
    await h.flush();
    expect(h.settings().ignore).toEqual([]);
    expect(h.deps.undoDismiss).not.toHaveBeenCalled();
    expect(h.deps.onWriteFailed).toHaveBeenCalledTimes(1);
  });

  it("reports an undo that threw", async () => {
    const h = harness();
    h.deps.undoDismiss.mockRejectedValue(new Error("offline"));
    ignoreThingsLikeThis(item(), h.deps);
    await h.flush();
    h.toasts[0].undoAction?.();
    await h.flush();
    expect(h.deps.onWriteFailed).toHaveBeenCalledTimes(1);
  });
});
