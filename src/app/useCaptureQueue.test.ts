import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { FakeDb, type Row } from "./memoryDb";
import { isCaptureVisible, shownCandidates, useCaptureQueue, type CaptureClient } from "./useCaptureQueue";
import { buildEntries } from "./captureRules";
import type { CaptureQueueItem } from "./captureTypes";

vi.mock("./supabase", () => ({ supabase: null }));

const USER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const NOW = Date.parse("2026-12-25T10:00:00.000Z");
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

let db: FakeDb;
let clock: number;
const now = () => clock;

function capture(id: string, over: Row = {}): Row {
  return {
    id,
    user_id: USER,
    status: "ready",
    source: "email",
    confidence: 0.9,
    raw_content: `Raw text of ${id}`,
    raw_metadata: {},
    parsed_cards: [{ id: "s1", title: `Task from ${id}`, confidence: 0.9, parsed: true }],
    created_at: iso(NOW - 3_600_000),
    processed_at: iso(NOW - 3_500_000),
    snoozed_until: null,
    first_shown_at: null,
    expired_at: null,
    rev: 0,
    ...over,
  };
}

const two = (id: string, over: Row = {}) =>
  capture(id, {
    parsed_cards: [
      { id: "s1", title: "Send the agenda", confidence: 0.9, parsed: true },
      { id: "s2", title: "Book the room", confidence: 0.5, parsed: true },
    ],
    ...over,
  });

function mount(userId: string | null = USER, settings: unknown = undefined, ready = true) {
  const client = db.client() as unknown as CaptureClient;
  return renderHook(
    ({ uid, cfg, ok }) => useCaptureQueue(uid, { client, settings: cfg, settingsReady: ok, now }),
    { initialProps: { uid: userId, cfg: settings, ok: ready } }
  );
}

/** Let queued promise work and timers that are already due run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const ids = (hook: ReturnType<typeof mount>) => hook.result.current.items.map((i) => i.id);
const updates = () => db.log.filter((e) => e.table === "capture_queue" && e.op === "update").length;

async function loaded(hook: ReturnType<typeof mount>, count: number) {
  await waitFor(() => expect(hook.result.current.items).toHaveLength(count));
}

const stored = (id: string) => db.rows("capture_queue").find((r) => r.id === id) as Row;

beforeEach(() => {
  clock = NOW;
  db = new FakeDb();
  // What the capture migration's trigger does.
  db.beforeUpdate.capture_queue = (next, old) => {
    next.rev = (typeof old.rev === "number" ? old.rev : 0) + 1;
  };
});

describe("isCaptureVisible", () => {
  const at = new Date("2026-06-08T12:00:00.000Z").getTime();

  it("keeps unsnoozed captures visible", () => {
    expect(isCaptureVisible({ snoozed_until: null }, at)).toBe(true);
  });

  it("hides captures until their snooze expires", () => {
    expect(isCaptureVisible({ snoozed_until: "2026-06-08T12:15:00.000Z" }, at)).toBe(false);
  });

  it("shows captures when their snooze has expired", () => {
    expect(isCaptureVisible({ snoozed_until: "2026-06-08T11:59:00.000Z" }, at)).toBe(true);
  });
});

describe("loading and counting", () => {
  it("loads only her open, auto-added and expired captures", async () => {
    db.seed("capture_queue", [
      capture("a"),
      capture("b", { status: "pending", parsed_cards: null }),
      capture("c", { status: "auto_added" }),
      capture("d", { status: "expired" }),
      capture("e", { status: "dismissed" }),
      capture("f", { user_id: OTHER }),
    ]);
    const hook = mount();
    await loaded(hook, 4);
    expect(hook.result.current.items.map((i) => i.id).sort()).toEqual(["a", "b", "c", "d"]);
    expect(hook.result.current.expiredItems.map((i) => i.id)).toEqual(["d"]);
  });

  it("counts every open suggestion, not one per capture", async () => {
    db.seed("capture_queue", [two("a"), capture("b"), capture("c", { status: "auto_added" })]);
    const hook = mount();
    await loaded(hook, 3);
    expect(hook.result.current.waitingCount).toBe(3);
  });

  it("counts a digest as one entry and a capture still parsing as one", async () => {
    db.seed("capture_queue", [
      capture("d1", { raw_metadata: { fb_mode: "digest" }, source: "slack" }),
      capture("d2", { raw_metadata: { fb_mode: "digest" }, source: "slack" }),
      capture("p", { status: "pending", parsed_cards: null, created_at: iso(NOW - 5_000) }),
    ]);
    const hook = mount();
    await loaded(hook, 3);
    expect(hook.result.current.waitingCount).toBe(2);
    expect(hook.result.current.entries.map((e) => e.kind).sort()).toEqual(["capture", "digest"]);
  });

  it("leaves a snoozed capture out of the entries and the count", async () => {
    db.seed("capture_queue", [capture("a"), capture("b", { snoozed_until: iso(NOW + 3_600_000) })]);
    const hook = mount();
    await loaded(hook, 2);
    expect(hook.result.current.entries.map((e) => e.key)).toEqual(["a"]);
    expect(hook.result.current.waitingCount).toBe(1);
  });

  it("adds the captures it has not loaded to the count, and loads them on request", async () => {
    db.seed(
      "capture_queue",
      Array.from({ length: 205 }, (_, i) => capture(`c${i}`, { created_at: iso(NOW - i * 60_000) }))
    );
    const hook = mount();
    await loaded(hook, 200);
    expect(hook.result.current.notLoaded).toBe(5);
    expect(hook.result.current.waitingCount).toBe(205);
    act(() => hook.result.current.loadMore());
    await loaded(hook, 205);
    expect(hook.result.current.notLoaded).toBe(0);
    expect(hook.result.current.waitingCount).toBe(205);
  });

  it("does nothing without a client or without a user", async () => {
    db.seed("capture_queue", [capture("a")]);
    const signedOut = mount(null);
    const noCloud = renderHook(() => useCaptureQueue(USER, { client: null, now }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(signedOut.result.current.items).toEqual([]);
    expect(noCloud.result.current.items).toEqual([]);
    expect(await noCloud.result.current.decide("a", "s1", "dismissed")).toEqual({ ok: false, reason: "offline" });
    expect(db.log).toEqual([]);
  });

  it("drops the previous account's captures at once when the user changes", async () => {
    db.seed("capture_queue", [capture("mine"), capture("theirs", { user_id: OTHER })]);
    const hook = mount();
    await loaded(hook, 1);
    hook.rerender({ uid: OTHER, cfg: undefined, ok: true });
    expect(hook.result.current.items.map((i) => i.id)).not.toContain("mine");
    await waitFor(() => expect(hook.result.current.items.map((i) => i.id)).toEqual(["theirs"]));
  });
});

describe("deciding one suggestion at a time", () => {
  it("accepts one suggestion and leaves its sibling open", async () => {
    db.seed("capture_queue", [two("a")]);
    const hook = mount();
    await loaded(hook, 1);
    let result;
    await act(async () => {
      result = await hook.result.current.decide("a", "s1", "accepted", { cardId: "cap_a_s1" });
    });
    expect(result).toEqual({ ok: true });
    const row = stored("a");
    expect(row.status).toBe("ready");
    expect(row.parsed_cards).toEqual([
      { id: "s1", title: "Send the agenda", confidence: 0.9, parsed: true, decision: "accepted", decidedAt: iso(NOW), cardId: "cap_a_s1" },
      { id: "s2", title: "Book the room", confidence: 0.5, parsed: true },
    ]);
    expect(hook.result.current.waitingCount).toBe(1);
    expect(hook.result.current.entries).toHaveLength(1);
  });

  it("closes the capture when the last open suggestion is decided, and keeps the row", async () => {
    db.seed("capture_queue", [two("a")]);
    const hook = mount();
    await loaded(hook, 1);
    await act(async () => {
      await hook.result.current.decide("a", "s1", "accepted", { cardId: "cap_a_s1" });
      await hook.result.current.decide("a", "s2", "dismissed");
    });
    expect(stored("a").status).toBe("dismissed");
    expect((stored("a").parsed_cards as Row[]).map((s) => s.decision)).toEqual(["accepted", "dismissed"]);
    expect(db.rows("capture_queue")).toHaveLength(1);
    expect(hook.result.current.entries).toEqual([]);
    expect(hook.result.current.waitingCount).toBe(0);
  });

  it("stores the edits she made before accepting", async () => {
    db.seed("capture_queue", [capture("a")]);
    const hook = mount();
    await loaded(hook, 1);
    await act(async () => {
      await hook.result.current.decide("a", "s1", "accepted", {
        cardId: "cap_a_s1",
        edits: { title: "Send the final agenda", swimlane: "personal" },
      });
    });
    expect((stored("a").parsed_cards as Row[])[0]).toMatchObject({
      title: "Send the final agenda",
      swimlane: "personal",
      decision: "accepted",
    });
  });

  it("can decide a capture the model never parsed, from its raw text", async () => {
    db.seed("capture_queue", [capture("a", { status: "pending", parsed_cards: null, processed_at: null, created_at: iso(NOW - 10 * 60_000) })]);
    const hook = mount();
    await loaded(hook, 1);
    await act(async () => {
      await hook.result.current.decide("a", "s1", "dismissed");
    });
    expect(stored("a")).toMatchObject({ status: "dismissed", processed_at: iso(NOW) });
    expect((stored("a").parsed_cards as Row[])[0]).toMatchObject({ id: "s1", parsed: false, decision: "dismissed" });
  });

  it("keeps both decisions when two are made back to back on the same capture", async () => {
    db.seed("capture_queue", [two("a")]);
    const hook = mount();
    await loaded(hook, 1);
    await act(async () => {
      const first = hook.result.current.decide("a", "s1", "dismissed");
      const second = hook.result.current.decide("a", "s2", "dismissed");
      await Promise.all([first, second]);
    });
    expect((stored("a").parsed_cards as Row[]).map((s) => s.decision)).toEqual(["dismissed", "dismissed"]);
    expect(stored("a").status).toBe("dismissed");
  });

  it("does not overwrite a decision another device made in the meantime", async () => {
    db.seed("capture_queue", [two("a")]);
    const hook = mount();
    await loaded(hook, 1);
    // Another device accepts s2. This tab still holds rev 0.
    const row = stored("a");
    row.parsed_cards = [
      { id: "s1", title: "Send the agenda", confidence: 0.9, parsed: true },
      { id: "s2", title: "Book the room", confidence: 0.5, parsed: true, decision: "accepted", decidedAt: iso(NOW - 1000), cardId: "cap_a_s2" },
    ];
    row.rev = 1;
    await act(async () => {
      expect(await hook.result.current.decide("a", "s1", "dismissed")).toEqual({ ok: true });
    });
    const after = stored("a").parsed_cards as Row[];
    expect(after[0]).toMatchObject({ id: "s1", decision: "dismissed" });
    expect(after[1]).toMatchObject({ id: "s2", decision: "accepted", cardId: "cap_a_s2" });
    expect(stored("a").status).toBe("dismissed");
  });

  it("reports an accept as done when another device already accepted the same suggestion", async () => {
    db.seed("capture_queue", [capture("a")]);
    const hook = mount();
    await loaded(hook, 1);
    const row = stored("a");
    row.parsed_cards = [{ id: "s1", title: "Task from a", confidence: 0.9, parsed: true, decision: "accepted", decidedAt: iso(NOW - 1000), cardId: "cap_a_s1" }];
    row.status = "dismissed";
    row.rev = 1;
    let result;
    await act(async () => {
      result = await hook.result.current.decide("a", "s1", "accepted", { cardId: "cap_a_s1" });
    });
    expect(result).toEqual({ ok: true });
    expect((stored("a").parsed_cards as Row[])[0].decidedAt).toBe(iso(NOW - 1000));
    expect(hook.result.current.entries).toEqual([]);
  });

  it("records an accept over a dismissal made elsewhere, because her card now exists", async () => {
    db.seed("capture_queue", [capture("a")]);
    const hook = mount();
    await loaded(hook, 1);
    const row = stored("a");
    row.parsed_cards = [{ id: "s1", title: "Task from a", confidence: 0.9, parsed: true, decision: "dismissed", decidedAt: iso(NOW - 1000) }];
    row.status = "dismissed";
    row.rev = 1;
    await act(async () => {
      expect(await hook.result.current.decide("a", "s1", "accepted", { cardId: "cap_a_s1" })).toEqual({ ok: true });
    });
    expect((stored("a").parsed_cards as Row[])[0]).toMatchObject({ decision: "accepted", cardId: "cap_a_s1", decidedAt: iso(NOW) });
  });

  it("puts the suggestion back when the write fails", async () => {
    db.seed("capture_queue", [capture("a")]);
    const hook = mount();
    await loaded(hook, 1);
    db.failOnce("capture_queue", "update");
    let result;
    await act(async () => {
      result = await hook.result.current.decide("a", "s1", "dismissed");
    });
    expect(result).toEqual({ ok: false, reason: "error" });
    expect((stored("a").parsed_cards as Row[])[0].decision).toBeUndefined();
    await waitFor(() => expect(hook.result.current.waitingCount).toBe(1));
  });

  it("says so when the capture is gone", async () => {
    db.seed("capture_queue", [capture("a")]);
    const hook = mount();
    await loaded(hook, 1);
    db.tables.capture_queue = [];
    let result;
    await act(async () => {
      result = await hook.result.current.decide("a", "s1", "dismissed");
    });
    expect(result).toEqual({ ok: false, reason: "gone" });
    expect(hook.result.current.items).toEqual([]);
  });

  it("still works on a database without the rev column", async () => {
    db.beforeUpdate = {};
    db.missingColumns.capture_queue = new Set(["rev", "first_shown_at", "expired_at"]);
    const legacy = two("a");
    delete legacy.rev;
    delete legacy.first_shown_at;
    delete legacy.expired_at;
    db.seed("capture_queue", [legacy]);
    const hook = mount();
    await loaded(hook, 1);
    await act(async () => {
      expect(await hook.result.current.decide("a", "s1", "dismissed")).toEqual({ ok: true });
    });
    expect((stored("a").parsed_cards as Row[])[0].decision).toBe("dismissed");
    expect(hook.result.current.expiryAvailable).toBe(false);
  });

  it("never writes to another user's capture", async () => {
    db.seed("capture_queue", [capture("a"), capture("theirs", { user_id: OTHER })]);
    const hook = mount();
    await loaded(hook, 1);
    await act(async () => {
      await hook.result.current.decide("theirs", "s1", "dismissed");
      await hook.result.current.dismissCapture("theirs");
      await hook.result.current.markShown(["theirs"]);
    });
    expect(stored("theirs")).toMatchObject({ status: "ready", first_shown_at: null, rev: 0 });
  });
});

describe("dismiss, snooze and restore", () => {
  it("dismisses every open suggestion on a capture and keeps the accepted ones", async () => {
    db.seed("capture_queue", [
      capture("a", {
        parsed_cards: [
          { id: "s1", title: "One", confidence: 0.9, decision: "accepted", decidedAt: iso(NOW - 5000), cardId: "cap_a_s1" },
          { id: "s2", title: "Two", confidence: 0.9 },
          { id: "s3", title: "Three", confidence: 0.9 },
        ],
      }),
    ]);
    const hook = mount();
    await loaded(hook, 1);
    await act(async () => {
      await hook.result.current.dismissCapture("a");
    });
    expect((stored("a").parsed_cards as Row[]).map((s) => s.decision)).toEqual(["accepted", "dismissed", "dismissed"]);
    expect(stored("a").status).toBe("dismissed");
    expect(db.log.some((e) => e.op === "delete")).toBe(false);
  });

  it("snoozes a capture and hides it until then", async () => {
    db.seed("capture_queue", [capture("a")]);
    const hook = mount();
    await loaded(hook, 1);
    await act(async () => {
      await hook.result.current.snoozeItem("a", 60);
    });
    expect(stored("a").snoozed_until).toBe(iso(NOW + 3_600_000));
    expect(hook.result.current.entries).toEqual([]);
    expect(hook.result.current.waitingCount).toBe(0);
  });

  it("restores an expired capture and restarts its clock", async () => {
    db.seed("capture_queue", [
      capture("a", { status: "expired", first_shown_at: iso(NOW - 40 * DAY), expired_at: iso(NOW - 10 * DAY) }),
    ]);
    const hook = mount(USER, { retentionDays: 30 });
    await loaded(hook, 1);
    expect(hook.result.current.entries).toEqual([]);
    await act(async () => {
      expect(await hook.result.current.restoreItem("a")).toEqual({ ok: true });
    });
    expect(stored("a")).toMatchObject({ status: "ready", expired_at: null, first_shown_at: iso(NOW) });
    expect(hook.result.current.entries).toHaveLength(1);
    expect(hook.result.current.expiredItems).toEqual([]);
  });
});

describe("expiry", () => {
  it("starts the clock when an item is marked shown, once", async () => {
    db.seed("capture_queue", [capture("a"), capture("b")]);
    const hook = mount();
    await loaded(hook, 2);
    await act(async () => {
      await hook.result.current.markShown(["a"]);
    });
    expect(stored("a").first_shown_at).toBe(iso(NOW));
    expect(stored("b").first_shown_at).toBeNull();
    clock = NOW + 5 * DAY;
    await act(async () => {
      await hook.result.current.markShown(["a", "b"]);
    });
    expect(stored("a").first_shown_at).toBe(iso(NOW));
    expect(stored("b").first_shown_at).toBe(iso(NOW + 5 * DAY));
  });

  it("does not expire an old item that was never shown", async () => {
    db.seed("capture_queue", [capture("a", { created_at: iso(NOW - 400 * DAY) })]);
    const hook = mount(USER, { retentionDays: 7 });
    await loaded(hook, 1);
    await act(async () => {
      await Promise.resolve();
    });
    expect(stored("a").status).toBe("ready");
    expect(hook.result.current.entries).toHaveLength(1);
  });

  it("expires an item whose period since first shown has passed, into a state she can restore from", async () => {
    db.seed("capture_queue", [
      capture("old", { first_shown_at: iso(NOW - 8 * DAY) }),
      capture("recent", { first_shown_at: iso(NOW - 2 * DAY) }),
    ]);
    const hook = mount(USER, { retentionDays: 7 });
    await waitFor(() => expect(stored("old").status).toBe("expired"));
    expect(stored("old")).toMatchObject({ expired_at: iso(NOW), raw_content: "Raw text of old" });
    expect(stored("recent").status).toBe("ready");
    await waitFor(() => expect(hook.result.current.expiredItems.map((i) => i.id)).toEqual(["old"]));
    expect(hook.result.current.entries.map((e) => e.key)).toEqual(["recent"]);
    expect(db.rows("capture_queue")).toHaveLength(2);
  });

  it("keeps everything when retention is set to 0", async () => {
    db.seed("capture_queue", [capture("old", { first_shown_at: iso(NOW - 800 * DAY) })]);
    const hook = mount(USER, { retentionDays: 0 });
    await loaded(hook, 1);
    await act(async () => {
      await Promise.resolve();
    });
    expect(stored("old").status).toBe("ready");
  });

  it("does not mark shown or expire anything before the migration", async () => {
    db.beforeUpdate = {};
    db.missingColumns.capture_queue = new Set(["rev", "first_shown_at", "expired_at"]);
    const legacy = capture("a", { created_at: iso(NOW - 400 * DAY) });
    delete legacy.rev;
    delete legacy.first_shown_at;
    delete legacy.expired_at;
    db.seed("capture_queue", [legacy]);
    const hook = mount(USER, { retentionDays: 7 });
    await loaded(hook, 1);
    const writesBefore = db.log.filter((e) => e.op === "update").length;
    await act(async () => {
      await hook.result.current.markShown(["a"]);
    });
    expect(db.log.filter((e) => e.op === "update").length).toBe(writesBefore);
    expect(stored("a").status).toBe("ready");
  });
});

describe("expiry waits for her settings", () => {
  const old = () => capture("old", { first_shown_at: iso(NOW - 40 * DAY) });

  it("expires nothing while her settings have not loaded, and keeps to her choice when they do", async () => {
    db.seed("capture_queue", [old()]);
    // What the app has on a new browser: no capture settings yet, board still loading.
    const hook = mount(USER, undefined, false);
    await loaded(hook, 1);
    await act(settle);
    expect(stored("old")).toMatchObject({ status: "ready", expired_at: null });
    expect(updates()).toBe(0);

    // Her board arrives: she had chosen to keep everything.
    hook.rerender({ uid: USER, cfg: { retentionDays: 0 }, ok: true });
    await act(settle);
    expect(stored("old")).toMatchObject({ status: "ready", expired_at: null });
    expect(updates()).toBe(0);
    expect(hook.result.current.entries.map((e) => e.key)).toEqual(["old"]);
  });

  it("treats settings as not loaded unless it is told they are", async () => {
    db.seed("capture_queue", [old()]);
    const client = db.client() as unknown as CaptureClient;
    const hook = renderHook(() => useCaptureQueue(USER, { client, settings: { retentionDays: 7 }, now }));
    await waitFor(() => expect(hook.result.current.items).toHaveLength(1));
    await act(settle);
    expect(stored("old").status).toBe("ready");
    expect(updates()).toBe(0);
  });

  it("uses her period, not the default, once it has loaded", async () => {
    db.seed("capture_queue", [old()]);
    const hook = mount(USER, undefined, false);
    await loaded(hook, 1);
    hook.rerender({ uid: USER, cfg: { retentionDays: 90 }, ok: true });
    await act(settle);
    expect(stored("old").status).toBe("ready");
    expect(updates()).toBe(0);
  });

  it("expires on the default period once her settings have loaded and she never chose one", async () => {
    db.seed("capture_queue", [old()]);
    const hook = mount(USER, undefined, false);
    await loaded(hook, 1);
    await act(settle);
    expect(stored("old").status).toBe("ready");
    hook.rerender({ uid: USER, cfg: undefined, ok: true });
    await waitFor(() => expect(stored("old").status).toBe("expired"));
  });

  it("keeps everything when the period she stored cannot be read", async () => {
    db.seed("capture_queue", [old()]);
    const hook = mount(USER, { retentionDays: "ninety" }, true);
    await loaded(hook, 1);
    await act(settle);
    expect(stored("old").status).toBe("ready");
    expect(updates()).toBe(0);
  });
});

describe("answers that arrive after she switched account", () => {
  it("drops an inbox answer for the earlier account", async () => {
    db.seed("capture_queue", [capture("mine"), capture("theirs", { user_id: OTHER })]);
    const release = db.hold("capture_queue", "select");
    const hook = mount();
    await act(settle);
    expect(ids(hook)).toEqual([]);
    hook.rerender({ uid: OTHER, cfg: undefined, ok: true });
    await waitFor(() => expect(ids(hook)).toEqual(["theirs"]));
    await act(async () => {
      release();
      await settle();
    });
    expect(ids(hook)).toEqual(["theirs"]);
    expect(hook.result.current.loadError).toBe(false);
  });

  it("does not show the earlier account's capture when its write answers late", async () => {
    db.seed("capture_queue", [two("mine"), capture("theirs", { user_id: OTHER })]);
    const hook = mount();
    await loaded(hook, 1);
    const release = db.hold("capture_queue", "update");
    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    act(() => {
      first = hook.result.current.decide("mine", "s1", "dismissed");
      // Queued behind the first, so it has not started when the account changes.
      second = hook.result.current.decide("mine", "s2", "dismissed");
    });
    await act(settle);
    hook.rerender({ uid: OTHER, cfg: undefined, ok: true });
    await waitFor(() => expect(ids(hook)).toEqual(["theirs"]));
    let results: unknown[] = [];
    await act(async () => {
      release();
      results = await Promise.all([first, second]);
    });
    expect(results).toEqual([
      { ok: false, reason: "gone" },
      { ok: false, reason: "gone" },
    ]);
    expect(ids(hook)).toEqual(["theirs"]);
    // The first write was already on its way. The queued one was never sent.
    expect(updates()).toBe(1);
    expect((stored("mine").parsed_cards as Row[]).map((s) => s.decision)).toEqual(["dismissed", undefined]);
    expect(stored("theirs")).toMatchObject({ status: "ready", rev: 0 });
  });

  it("does not start a queued write once the account has changed, even on a capture with the same id", async () => {
    // Real ids never collide across accounts. This is the only way to reach
    // the check at the top of a queued write, so the test builds one.
    db.seed("capture_queue", [two("same"), two("same", { user_id: OTHER })]);
    const hook = mount();
    await loaded(hook, 1);
    const release = db.hold("capture_queue", "update");
    let second: Promise<unknown> = Promise.resolve();
    act(() => {
      void hook.result.current.decide("same", "s1", "dismissed");
      second = hook.result.current.decide("same", "s2", "dismissed");
    });
    await act(settle);
    hook.rerender({ uid: OTHER, cfg: undefined, ok: true });
    await waitFor(() => expect(hook.result.current.items[0]?.user_id).toBe(OTHER));
    let result: unknown;
    await act(async () => {
      release();
      result = await second;
    });
    expect(result).toEqual({ ok: false, reason: "gone" });
    expect(updates()).toBe(1);
    expect(hook.result.current.items).toHaveLength(1);
    expect(hook.result.current.items[0].user_id).toBe(OTHER);
    expect((hook.result.current.items[0].parsed_cards ?? []).some((s) => s.decision)).toBe(false);
    expect(hook.result.current.waitingCount).toBe(2);
  });

  it("does not show the earlier account's capture when its re-read answers late", async () => {
    db.seed("capture_queue", [two("mine"), capture("theirs", { user_id: OTHER })]);
    const hook = mount();
    await loaded(hook, 1);
    // Another device changed the row, so the write matches nothing and the
    // hook reads the row again. That second read is the one held back.
    stored("mine").rev = 5;
    let release: () => void = () => {};
    db.beforeNext("capture_queue", "update", () => {
      release = db.hold("capture_queue", "select");
    });
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = hook.result.current.decide("mine", "s1", "dismissed");
    });
    await act(settle);
    hook.rerender({ uid: OTHER, cfg: undefined, ok: true });
    await waitFor(() => expect(ids(hook)).toEqual(["theirs"]));
    let result: unknown;
    await act(async () => {
      release();
      result = await pending;
    });
    expect(result).toEqual({ ok: false, reason: "gone" });
    expect(ids(hook)).toEqual(["theirs"]);
    expect((stored("mine").parsed_cards as Row[])[0].decision).toBeUndefined();
  });
});

describe("answers that arrive after she switched account: counting and expiry", () => {
  it("drops the earlier account's list when its count of waiting captures answers late", async () => {
    db.seed("capture_queue", [
      ...Array.from({ length: 205 }, (_, i) => capture(`c${i}`, { created_at: iso(NOW - i * 60_000) })),
      capture("theirs", { user_id: OTHER }),
    ]);
    // The first two reads are the two lists. The third is the count, held back.
    db.beforeNext("capture_queue", "select", () => undefined);
    db.beforeNext("capture_queue", "select", () => undefined);
    const release = db.hold("capture_queue", "select");
    const hook = mount();
    await act(settle);
    hook.rerender({ uid: OTHER, cfg: undefined, ok: true });
    await waitFor(() => expect(ids(hook)).toEqual(["theirs"]));
    await act(async () => {
      release();
      await settle();
    });
    expect(ids(hook)).toEqual(["theirs"]);
    expect(hook.result.current.notLoaded).toBe(0);
    expect(hook.result.current.waitingCount).toBe(1);
  });

  it("does not show the earlier account's capture when its expiry write answers late", async () => {
    db.seed("capture_queue", [
      capture("old", { first_shown_at: iso(NOW - 8 * DAY) }),
      capture("theirs", { user_id: OTHER }),
    ]);
    const release = db.hold("capture_queue", "update");
    const hook = mount(USER, { retentionDays: 7 });
    await loaded(hook, 1);
    await act(settle);
    hook.rerender({ uid: OTHER, cfg: { retentionDays: 7 }, ok: true });
    await waitFor(() => expect(ids(hook)).toEqual(["theirs"]));
    await act(async () => {
      release();
      await settle();
    });
    // The write was already on its way and is the earlier account's own.
    expect(stored("old").status).toBe("expired");
    expect(ids(hook)).toEqual(["theirs"]);
    expect(hook.result.current.expiredItems).toEqual([]);
  });
});

describe("a refetch in the middle of a write", () => {
  it("keeps the decision she just made on screen until the write has answered", async () => {
    db.seed("capture_queue", [two("a"), capture("b")]);
    const hook = mount();
    await loaded(hook, 2);
    expect(hook.result.current.waitingCount).toBe(3);
    const release = db.hold("capture_queue", "update");
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = hook.result.current.decide("a", "s1", "dismissed");
    });
    await act(settle);
    expect(hook.result.current.waitingCount).toBe(2);
    // The database still has the old row. A refetch now must not undo what she sees.
    await act(async () => {
      await hook.result.current.fetchItems();
    });
    expect(hook.result.current.waitingCount).toBe(2);
    expect((hook.result.current.items.find((i) => i.id === "a")?.parsed_cards ?? [])[0].decision).toBe("dismissed");
    await act(async () => {
      release();
      expect(await pending).toEqual({ ok: true });
    });
    expect(hook.result.current.waitingCount).toBe(2);
    expect((stored("a").parsed_cards as Row[])[0].decision).toBe("dismissed");
  });
});

describe("expiry against a change made on another device", () => {
  const due = () => capture("old", { first_shown_at: iso(NOW - 8 * DAY) });

  async function expireWhile(change: (row: Row) => void) {
    db.seed("capture_queue", [due()]);
    let ran = false;
    db.beforeNext("capture_queue", "update", () => {
      ran = true;
      change(stored("old"));
    });
    const hook = mount(USER, { retentionDays: 7 });
    await waitFor(() => expect(ran).toBe(true));
    await act(settle);
    return hook;
  }

  it("does not expire an item she decided elsewhere a moment before", async () => {
    const hook = await expireWhile((row) => {
      row.status = "dismissed";
    });
    expect(stored("old")).toMatchObject({ status: "dismissed", expired_at: null });
    expect(hook.result.current.expiredItems).toEqual([]);
  });

  it("does not expire an item she restored elsewhere a moment before", async () => {
    const hook = await expireWhile((row) => {
      row.first_shown_at = iso(NOW - 1000);
    });
    expect(stored("old")).toMatchObject({ status: "ready", expired_at: null, first_shown_at: iso(NOW - 1000) });
    await waitFor(() => expect(hook.result.current.entries.map((e) => e.key)).toEqual(["old"]));
    expect(hook.result.current.expiredItems).toEqual([]);
  });

  it("does not expire an item she snoozed elsewhere a moment before", async () => {
    const hook = await expireWhile((row) => {
      row.snoozed_until = iso(NOW + DAY);
    });
    expect(stored("old")).toMatchObject({ status: "ready", expired_at: null });
    expect(hook.result.current.expiredItems).toEqual([]);
  });

  it("does not expire with a period she changed while the expiry was waiting its turn", async () => {
    db.seed("capture_queue", [two("old", { first_shown_at: iso(NOW - 8 * DAY) })]);
    const hook = mount(USER, { retentionDays: 7 }, false);
    await loaded(hook, 1);
    // A write to the same capture is in flight, so the expiry queues behind it.
    const release = db.hold("capture_queue", "update");
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = hook.result.current.decide("old", "s1", "accepted", { cardId: "cap_old_s1" });
    });
    await act(settle);
    hook.rerender({ uid: USER, cfg: { retentionDays: 7 }, ok: true });
    await act(settle);
    // She switches to "Keep until I decide" before the queue reaches the expiry.
    hook.rerender({ uid: USER, cfg: { retentionDays: 0 }, ok: true });
    await act(async () => {
      release();
      await pending;
      await settle();
    });
    expect(stored("old")).toMatchObject({ status: "ready", expired_at: null });
    expect(updates()).toBe(1);
  });

  it("does not move the start of the clock when another device already set it", async () => {
    db.seed("capture_queue", [capture("a")]);
    const hook = mount();
    await loaded(hook, 1);
    // Another device showed it three days ago. This tab still has it as unseen.
    stored("a").first_shown_at = iso(NOW - 3 * DAY);
    await act(async () => {
      await hook.result.current.markShown(["a"]);
    });
    expect(stored("a").first_shown_at).toBe(iso(NOW - 3 * DAY));
  });
});

describe("the count when more than a page is waiting", () => {
  it("leaves out snoozed captures that are not loaded", async () => {
    db.seed(
      "capture_queue",
      Array.from({ length: 205 }, (_, i) =>
        capture(`c${i}`, {
          created_at: iso(NOW - i * 60_000),
          // Three of the five oldest, which are beyond the first page, are snoozed.
          snoozed_until: i >= 202 ? iso(NOW + DAY) : null,
        })
      )
    );
    const hook = mount();
    await loaded(hook, 200);
    await waitFor(() => expect(hook.result.current.waitingCount).toBe(202));
    expect(hook.result.current.notLoaded).toBe(2);
  });

  it("falls back to counting every unloaded capture when the second count fails", async () => {
    db.seed(
      "capture_queue",
      Array.from({ length: 205 }, (_, i) => capture(`c${i}`, { created_at: iso(NOW - i * 60_000) }))
    );
    db.beforeNext("capture_queue", "select", () => undefined);
    db.beforeNext("capture_queue", "select", () => undefined);
    db.beforeNext("capture_queue", "select", () => {
      db.failOnce("capture_queue", "select");
    });
    const hook = mount();
    await loaded(hook, 200);
    expect(hook.result.current.notLoaded).toBe(5);
    expect(hook.result.current.loadError).toBe(false);
  });
});

describe("added for you", () => {
  const mixed = () =>
    capture("m", {
      parsed_cards: [
        { id: "s1", title: "Pay the deposit", confidence: 0.95, parsed: true, auto: true, decision: "accepted", decidedAt: iso(NOW - 5000), cardId: "cap_m_s1" },
        { id: "s2", title: "Maybe call the venue", confidence: 0.4, parsed: true },
      ],
    });

  it("stays listed after she decides the rest of the same capture", async () => {
    db.seed("capture_queue", [mixed()]);
    const hook = mount();
    await loaded(hook, 1);
    expect(hook.result.current.addedForYou.map((a) => a.suggestion.title)).toEqual(["Pay the deposit"]);
    await act(async () => {
      await hook.result.current.decide("m", "s2", "dismissed");
    });
    expect(stored("m").status).toBe("auto_added");
    expect(hook.result.current.entries).toEqual([]);
    expect(hook.result.current.waitingCount).toBe(0);
    expect(hook.result.current.addedForYou.map((a) => a.suggestion.title)).toEqual(["Pay the deposit"]);
    // And it is still there after the list is fetched again.
    await act(async () => {
      await hook.result.current.fetchItems();
    });
    expect(hook.result.current.addedForYou.map((a) => a.suggestion.title)).toEqual(["Pay the deposit"]);
  });

  it("stays listed after she dismisses the whole capture", async () => {
    db.seed("capture_queue", [mixed()]);
    const hook = mount();
    await loaded(hook, 1);
    await act(async () => {
      await hook.result.current.dismissCapture("m");
    });
    expect(stored("m").status).toBe("auto_added");
    expect((stored("m").parsed_cards as Row[]).map((s) => s.decision)).toEqual(["accepted", "dismissed"]);
    expect(hook.result.current.addedForYou).toHaveLength(1);
    expect(hook.result.current.entries).toEqual([]);
  });
});

describe("ignore things like this, and its undo", () => {
  const SHOP = "news@shop.example";
  const rule = { source: "email", kind: "sender", value: SHOP } as const;
  const from = (id: string, sender: string, over: Row = {}) => capture(id, { raw_metadata: { from: sender }, ...over });

  function seedInbox() {
    db.seed("capture_queue", [
      from("a", `Shop <${SHOP}>`),
      from("b", SHOP, {
        parsed_cards: [
          { id: "s1", title: "Pay the deposit", confidence: 0.9, parsed: true, decision: "accepted", decidedAt: iso(NOW - 9000), cardId: "cap_b_s1" },
          { id: "s2", title: "Skip this one", confidence: 0.9, parsed: true, decision: "dismissed", decidedAt: iso(NOW - 8000) },
          { id: "s3", title: "Check the invoice total", confidence: 0.9, parsed: true },
        ],
      }),
      from("p", SHOP, { status: "pending", parsed_cards: null, processed_at: null, created_at: iso(NOW - 5 * 60_000) }),
      from("other", "sam@friends.example"),
      from("slack", SHOP, { source: "slack" }),
      from("gone", SHOP, { status: "expired", first_shown_at: iso(NOW - 40 * DAY), expired_at: iso(NOW - DAY) }),
    ]);
  }

  it("dismisses every loaded open capture from that sender, and nothing else", async () => {
    seedInbox();
    const hook = mount(USER, { retentionDays: 0 });
    await loaded(hook, 6);
    let out = { undo: [] as unknown[], failed: -1 };
    await act(async () => {
      out = await hook.result.current.dismissMatching(rule);
    });
    expect(out.failed).toBe(0);
    expect(out.undo).toHaveLength(3);
    expect(["a", "b", "p", "other", "slack", "gone"].map((id) => stored(id).status)).toEqual([
      "dismissed", "dismissed", "dismissed", "ready", "ready", "expired",
    ]);
    expect(hook.result.current.entries.map((e) => e.key).sort()).toEqual(["other", "slack"]);
    expect(db.log.some((e) => e.op === "delete")).toBe(false);
  });

  it("undo puts back exactly what that tap dismissed", async () => {
    seedInbox();
    const before = JSON.parse(JSON.stringify(db.rows("capture_queue"))) as Row[];
    const hook = mount(USER, { retentionDays: 0 });
    await loaded(hook, 6);
    const waiting = hook.result.current.waitingCount;
    let out: Awaited<ReturnType<typeof hook.result.current.dismissMatching>> = { undo: [], failed: 0 };
    await act(async () => {
      out = await hook.result.current.dismissMatching(rule);
    });
    expect(hook.result.current.waitingCount).toBeLessThan(waiting);
    let results: unknown[] = [];
    await act(async () => {
      results = await Promise.all(out.undo.map((u) => hook.result.current.undoDismiss(u)));
      await settle();
    });
    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }]);
    // Every row is as it was, apart from the change counter.
    for (const was of before) {
      const now = { ...stored(was.id as string) };
      delete now.rev;
      const then = { ...was };
      delete then.rev;
      expect(now).toEqual(then);
    }
    // The one she had dismissed by hand before the tap is still dismissed.
    expect((stored("b").parsed_cards as Row[]).map((s) => s.decision)).toEqual(["accepted", "dismissed", undefined]);
    expect(hook.result.current.waitingCount).toBe(waiting);
    expect(hook.result.current.entries.map((e) => e.key).sort()).toEqual(["a", "b", "other", "p", "slack"]);
  });

  it("undo leaves a capture alone if it has been changed since the tap", async () => {
    db.seed("capture_queue", [from("a", SHOP)]);
    const hook = mount();
    await loaded(hook, 1);
    let out: Awaited<ReturnType<typeof hook.result.current.dismissMatching>> = { undo: [], failed: 0 };
    await act(async () => {
      out = await hook.result.current.dismissMatching(rule);
    });
    // Another device reopened it and she dismissed its suggestion by hand there.
    const row = stored("a");
    row.status = "dismissed";
    row.parsed_cards = [{ id: "s1", title: "Task from a", confidence: 0.9, parsed: true, decision: "dismissed", decidedAt: iso(NOW + 60_000) }];
    const writes = updates();
    let result: unknown;
    await act(async () => {
      result = await hook.result.current.undoDismiss(out.undo[0]);
    });
    expect(result).toEqual({ ok: false, reason: "already" });
    expect(updates()).toBe(writes);
    expect(stored("a").status).toBe("dismissed");
  });

  it("undo never reopens another account's capture, or one that no longer exists", async () => {
    db.seed("capture_queue", [from("theirs", SHOP, { user_id: OTHER, status: "dismissed", parsed_cards: [{ id: "s1", title: "x", confidence: 0.9, decision: "dismissed", decidedAt: iso(NOW) }] })]);
    const hook = mount();
    await act(settle);
    const token = { captureId: "theirs", at: iso(NOW), status: "ready" as const, processedAt: null, hadSuggestions: true };
    let results: unknown[] = [];
    await act(async () => {
      results = [
        await hook.result.current.undoDismiss(token),
        await hook.result.current.undoDismiss({ ...token, captureId: "nowhere" }),
      ];
    });
    expect(results).toEqual([{ ok: false, reason: "gone" }, { ok: false, reason: "gone" }]);
    expect(stored("theirs").status).toBe("dismissed");
    expect(updates()).toBe(0);
  });

  it("undo does nothing once she has switched account, even if its read answers late", async () => {
    db.seed("capture_queue", [from("a", SHOP), capture("theirs", { user_id: OTHER })]);
    const hook = mount();
    await loaded(hook, 1);
    let out: Awaited<ReturnType<typeof hook.result.current.dismissMatching>> = { undo: [], failed: 0 };
    await act(async () => {
      out = await hook.result.current.dismissMatching(rule);
    });
    const writes = updates();
    const release = db.hold("capture_queue", "select");
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = hook.result.current.undoDismiss(out.undo[0]);
    });
    await act(settle);
    hook.rerender({ uid: OTHER, cfg: undefined, ok: true });
    await waitFor(() => expect(ids(hook)).toEqual(["theirs"]));
    let result: unknown;
    await act(async () => {
      release();
      result = await pending;
    });
    expect(result).toEqual({ ok: false, reason: "gone" });
    expect(updates()).toBe(writes);
    expect(stored("a").status).toBe("dismissed");
    expect(ids(hook)).toEqual(["theirs"]);
  });

  it("undo says nothing to the new account when its read fails after she switched", async () => {
    db.seed("capture_queue", [from("a", SHOP), capture("theirs", { user_id: OTHER })]);
    const hook = mount();
    await loaded(hook, 1);
    let out: Awaited<ReturnType<typeof hook.result.current.dismissMatching>> = { undo: [], failed: 0 };
    await act(async () => {
      out = await hook.result.current.dismissMatching(rule);
    });
    const release = db.hold("capture_queue", "select");
    let pending: Promise<unknown> = Promise.resolve();
    act(() => {
      pending = hook.result.current.undoDismiss(out.undo[0]);
    });
    await act(settle);
    hook.rerender({ uid: OTHER, cfg: undefined, ok: true });
    await waitFor(() => expect(ids(hook)).toEqual(["theirs"]));
    db.failOnce("capture_queue", "select");
    let result: unknown;
    await act(async () => {
      release();
      result = await pending;
    });
    // "error" would put a "could not be saved" message in front of the wrong account.
    expect(result).toEqual({ ok: false, reason: "gone" });
    expect(ids(hook)).toEqual(["theirs"]);
  });

  it("counts a dismissal that could not be saved, and leaves it out of the undo", async () => {
    db.seed("capture_queue", [from("a", SHOP), from("b", SHOP)]);
    const hook = mount();
    await loaded(hook, 2);
    db.failOnce("capture_queue", "update");
    let out: Awaited<ReturnType<typeof hook.result.current.dismissMatching>> = { undo: [], failed: 0 };
    await act(async () => {
      out = await hook.result.current.dismissMatching(rule);
      await settle();
    });
    expect(out.failed).toBe(1);
    expect(out.undo).toHaveLength(1);
    expect([stored("a").status, stored("b").status].sort()).toEqual(["dismissed", "ready"]);
  });
});

// From the review of pull request 98.
describe("fixes after review", () => {
  it("tries an expiry again after its write failed", async () => {
    db.seed("capture_queue", [capture("old", { first_shown_at: iso(NOW - 8 * DAY) })]);
    db.failOnce("capture_queue", "update");
    const hook = mount(USER, { retentionDays: 7 });
    await loaded(hook, 1);
    await waitFor(() => expect(updates()).toBe(1));
    expect(stored("old").status).toBe("ready");
    // The next look at the list (a tick, or a change from the server) tries again.
    await act(async () => {
      await hook.result.current.fetchItems();
    });
    await waitFor(() => expect(stored("old").status).toBe("expired"));
  });

  it("shows the newest answer when two fetches answer out of order", async () => {
    type Answer = { data: unknown; error: null; count: number | null };
    const gates: ((answer: Answer) => void)[] = [];
    const chain: Record<string, unknown> = {};
    const proxy: unknown = new Proxy(chain, {
      get: (_target, key) =>
        key === "then"
          ? (resolve: (answer: Answer) => void) => {
              gates.push(resolve);
            }
          : () => proxy,
    });
    const client = { from: () => proxy } as unknown as CaptureClient;
    const hook = renderHook(() => useCaptureQueue(USER, { client, now }));
    await waitFor(() => expect(gates).toHaveLength(2));
    let second: Promise<void> | undefined;
    act(() => {
      second = hook.result.current.fetchItems();
    });
    await waitFor(() => expect(gates).toHaveLength(4));
    const open = (id: string): Answer => ({ data: [capture(id)], error: null, count: 1 });
    const none: Answer = { data: [], error: null, count: null };
    // The later fetch answers first, then the earlier one arrives with older rows.
    await act(async () => {
      gates[2](open("newer"));
      gates[3](none);
      await second;
    });
    expect(ids(hook)).toEqual(["newer"]);
    await act(async () => {
      gates[0](open("older"));
      gates[1](none);
      await settle();
    });
    expect(ids(hook)).toEqual(["newer"]);
    expect(hook.result.current.loading).toBe(false);
  });

  it("keeps what was added for her on screen when that part of the list fails to load", async () => {
    db.seed("capture_queue", [
      capture("open"),
      capture("auto", {
        status: "auto_added",
        parsed_cards: [{ id: "s1", title: "Pay the deposit", confidence: 0.95, parsed: true, auto: true, decision: "accepted", cardId: "cap_auto_s1" }],
      }),
    ]);
    const hook = mount();
    await loaded(hook, 2);
    // The first read of the next fetch (open captures) works, the second
    // fails. The failure is set only once the first read has gone through.
    db.beforeNext("capture_queue", "select", () => undefined);
    db.beforeNext("capture_queue", "select", async () => {
      await settle();
      db.failOnce("capture_queue", "select");
    });
    await act(async () => {
      await hook.result.current.fetchItems();
    });
    expect(hook.result.current.addedForYou.map((a) => a.suggestion.title)).toEqual(["Pay the deposit"]);
    expect(ids(hook).sort()).toEqual(["auto", "open"]);
    expect(hook.result.current.loadError).toBe(true);
  });

  it("stops saying it is loading when she signs out in the middle of a fetch", async () => {
    db.seed("capture_queue", [capture("a")]);
    const release = db.hold("capture_queue", "select");
    const hook = mount();
    await waitFor(() => expect(hook.result.current.loading).toBe(true));
    hook.rerender({ uid: null, cfg: undefined, ok: true });
    expect(hook.result.current.loading).toBe(false);
    release();
    await act(settle);
    expect(hook.result.current.loading).toBe(false);
    expect(hook.result.current.items).toEqual([]);
  });

  it("counts captures beyond the loaded page again as time passes, so one whose snooze ends is counted", async () => {
    // Collect the hook's own 30 second ticks so the test can fire them by hand.
    const ticks: (() => void)[] = [];
    const real = window.setInterval.bind(window);
    const spy = vi.spyOn(window, "setInterval").mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== 30_000) return real(run, ms);
      ticks.push(run);
      return 0;
    }) as unknown as typeof window.setInterval);
    try {
      db.seed(
        "capture_queue",
        Array.from({ length: 205 }, (_, i) =>
          capture(`c${i}`, {
            created_at: iso(NOW - i * 60_000),
            snoozed_until: i >= 202 ? iso(NOW + 3_600_000) : null,
          })
        )
      );
      const hook = mount();
      await loaded(hook, 200);
      await waitFor(() => expect(hook.result.current.notLoaded).toBe(2));
      expect(ticks.length).toBeGreaterThan(0);
      clock = NOW + 2 * 3_600_000;
      await act(async () => {
        ticks.forEach((run) => run());
        await settle();
      });
      await waitFor(() => expect(hook.result.current.notLoaded).toBe(5));
      expect(hook.result.current.waitingCount).toBe(205);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("fixes from the final review", () => {
  it("does not bring back a capture dismissed while an older read was on its way", async () => {
    db.seed("capture_queue", [capture("a"), capture("b")]);
    const client = db.client() as unknown as CaptureClient;
    // Holds one answer back after the rows have been read, as a slow network would.
    let holdNext = false;
    let release: () => void = () => undefined;
    const slow = {
      from: (table: string) => {
        const query = client.from(table) as unknown as { select: (...args: unknown[]) => PromiseLike<unknown> };
        const select = query.select.bind(query);
        query.select = (...args: unknown[]) => {
          const built = select(...args);
          if (!holdNext) return built;
          holdNext = false;
          const then = built.then.bind(built);
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          built.then = ((ok: (value: unknown) => unknown, bad: (reason: unknown) => unknown) =>
            then(async (answer: unknown) => {
              await gate;
              return answer;
            }).then(ok, bad)) as typeof built.then;
          return built;
        };
        return query;
      },
    } as unknown as CaptureClient;
    const hook = renderHook(() => useCaptureQueue(USER, { client: slow, now }));
    await waitFor(() => expect(hook.result.current.items).toHaveLength(2));
    holdNext = true;
    let older: Promise<void> | undefined;
    act(() => {
      older = hook.result.current.fetchItems();
    });
    await act(settle);
    await act(async () => {
      expect(await hook.result.current.dismissCapture("a")).toMatchObject({ ok: true });
    });
    await act(async () => {
      release();
      await older;
    });
    expect(hook.result.current.items.map((i) => i.id)).toEqual(["b"]);
    expect(stored("a").status).toBe("dismissed");
    // A read that starts afterwards is believed again.
    stored("a").status = "ready";
    await act(async () => {
      await hook.result.current.fetchItems();
    });
    expect(hook.result.current.items.map((i) => i.id).sort()).toEqual(["a", "b"]);
  });

  it("can reach an old expired capture that stands behind 50 newer ones", async () => {
    db.seed("capture_queue", [
      ...Array.from({ length: 50 }, (_, i) => capture(`auto${i}`, { status: "auto_added" })),
      capture("old", { status: "expired", created_at: iso(NOW - 40 * DAY), expired_at: iso(NOW - 60_000) }),
    ]);
    const hook = mount();
    await loaded(hook, 50);
    expect(hook.result.current.olderNotLoaded).toBe(1);
    act(() => hook.result.current.loadOlder());
    await loaded(hook, 51);
    expect(hook.result.current.expiredItems.map((i) => i.id)).toEqual(["old"]);
    expect(hook.result.current.olderNotLoaded).toBe(0);
    await act(async () => {
      expect(await hook.result.current.restoreItem("old")).toEqual({ ok: true });
    });
    expect(stored("old").status).toBe("ready");
  });

  it("looks again when every capture beyond the page is snoozed, so the first to wake is counted", async () => {
    const ticks: (() => void)[] = [];
    const real = window.setInterval.bind(window);
    const spy = vi.spyOn(window, "setInterval").mockImplementation(((run: () => void, ms?: number) => {
      if (ms !== 30_000) return real(run, ms);
      ticks.push(run);
      return 0;
    }) as unknown as typeof window.setInterval);
    try {
      db.seed(
        "capture_queue",
        Array.from({ length: 202 }, (_, i) =>
          capture(`c${i}`, { created_at: iso(NOW - i * 60_000), snoozed_until: i >= 200 ? iso(NOW + 3_600_000) : null })
        )
      );
      const hook = mount();
      await loaded(hook, 200);
      expect(hook.result.current.notLoaded).toBe(0);
      clock = NOW + 2 * 3_600_000;
      await act(async () => {
        ticks.forEach((run) => run());
        await settle();
      });
      await waitFor(() => expect(hook.result.current.waitingCount).toBe(202));
    } finally {
      spy.mockRestore();
    }
  });
});

describe("shownCandidates", () => {
  const item = (id: string, over: Partial<CaptureQueueItem> = {}): CaptureQueueItem =>
    ({ ...capture(id, { raw_metadata: { fb_mode: "digest" }, source: "slack" }), ...over }) as unknown as CaptureQueueItem;

  it("marks a single capture as shown", () => {
    const [entry] = buildEntries([{ ...item("a"), raw_metadata: {} }]);
    expect(shownCandidates(entry, false, NOW)).toEqual(["a"]);
  });

  it("holds back money, tax, legal, security and dated items while a digest is closed", () => {
    const [entry] = buildEntries([
      item("routine", { raw_content: "The bins go out on Thursday" }),
      item("money", { raw_content: "Your invoice for £40 is ready" }),
      item("dated", { raw_content: "Renewal is due 2027-03-01", parsed_cards: null }),
    ]);
    expect(shownCandidates(entry, false, NOW)).toEqual(["routine"]);
    expect(shownCandidates(entry, true, NOW).sort()).toEqual(["dated", "money", "routine"]);
  });
});
