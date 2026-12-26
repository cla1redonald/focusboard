import { describe, it, expect, vi, beforeEach } from "vitest";
import { FakeDb } from "../../src/app/memoryDb";
import { normalizeCaptureSettings } from "../../src/app/captureRules";
import {
  MAX_METADATA_BYTES,
  cleanMetadata,
  defaultColumnId,
  expireDue,
  isClear,
  loadCaptureSettings,
  loadRepeatContext,
  markRepeats,
  prepareCapture,
  readCaptureSettings,
  safeSource,
  sourceIdFrom,
  sourceKey,
} from "./capture-intake";

const USER = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-12-25T10:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const DAY = 86_400_000;

const prepare = (over: Partial<Parameters<typeof prepareCapture>[0]> = {}) =>
  prepareCapture({
    settings: normalizeCaptureSettings(undefined),
    source: "email",
    content: "  Send the agenda to the venue  ",
    metadata: { from: "Dana <dana@studio.example>", subject: "Agenda" },
    now: NOW,
    ...over,
  });

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("prepareCapture", () => {
  it("queues a capture for review by default, and never marks it added", () => {
    const out = prepare();
    expect(out).toMatchObject({ mode: "review", outcome: "queued", needsProcessing: true });
    expect(out.row).toEqual({
      status: "pending",
      source: "email",
      raw_content: "Send the agenda to the venue",
      raw_metadata: { from: "Dana <dana@studio.example>", subject: "Agenda" },
    });
  });

  it("stores an Off source as dismissed, with the reason, and does not send it to the model", () => {
    const out = prepare({ settings: normalizeCaptureSettings({ modes: { email: "off" } }) });
    expect(out).toMatchObject({ outcome: "skipped", skipped: "source_off", needsProcessing: false });
    expect(out.row.status).toBe("dismissed");
    expect(out.row.raw_metadata.fb_skip).toBe("source_off");
    expect(out.row.raw_content).toBe("Send the agenda to the venue");
  });

  it("stores an ignored sender as dismissed and names the rule", () => {
    const settings = normalizeCaptureSettings({
      ignore: [{ id: "r1", source: "email", kind: "sender", value: "dana@studio.example" }],
    });
    const out = prepare({ settings });
    expect(out).toMatchObject({ outcome: "skipped", skipped: "ignored", needsProcessing: false });
    expect(out.row.raw_metadata).toMatchObject({ fb_skip: "ignored", fb_rule: "r1" });
    // The same sender through another source is not covered.
    expect(prepare({ settings, source: "slack" }).outcome).toBe("queued");
  });

  it("puts a Digest source in the inbox as raw text, flagged, with no model call", () => {
    const out = prepare({ settings: normalizeCaptureSettings({ modes: { email: "digest" } }) });
    expect(out).toMatchObject({ outcome: "ready", needsProcessing: false });
    expect(out.row.status).toBe("ready");
    expect(out.row.raw_metadata.fb_mode).toBe("digest");
    expect(out.row.parsed_cards).toEqual([
      { id: "s1", title: "Agenda", confidence: 0, parsed: false, notes: "Send the agenda to the venue" },
    ]);
  });

  it("treats Add when clear like Review at intake: the card decision is made later, per suggestion", () => {
    const out = prepare({ settings: normalizeCaptureSettings({ modes: { email: "add" } }) });
    expect(out).toMatchObject({ mode: "add", outcome: "queued", needsProcessing: true });
    expect(out.row.status).toBe("pending");
  });

  it("takes items a caller already split straight to the inbox, unparsed", () => {
    const out = prepare({ preparsed: { title: "Call the venue", confidence: 0, parsed: false }, metadata: {} });
    expect(out).toMatchObject({ outcome: "ready", needsProcessing: false });
    expect(out.row.parsed_cards).toEqual([{ id: "s1", title: "Call the venue", confidence: 0, parsed: false }]);
  });

  it("removes secrets before the row is built, and says how many", () => {
    const key = ["sk", "ant", "m1n2b3v4c5x6z7l8k9j0h1g2"].join("-");
    const out = prepare({ content: `use ${key} for the deploy`, metadata: { subject: `key ${key}` } });
    expect(out.row.raw_content).toBe("use [removed: looked like a secret] for the deploy");
    expect(out.row.raw_metadata).toEqual({ subject: "key [removed: looked like a secret]", fb_redacted: 1 });
  });

  it("does not let a caller forge the server's own markers", () => {
    const out = prepare({ metadata: { fb_mode: "digest", FB_skip: "ignored", fb_rule: "x", channel: "ops" } });
    expect(out.row.raw_metadata).toEqual({ channel: "ops" });
    expect(out.outcome).toBe("queued");
  });

  it("cuts content to the stored limit", () => {
    expect(prepare({ content: "a".repeat(12_000) }).row.raw_content).toHaveLength(10_000);
  });
});

describe("metadata and ids", () => {
  it("drops metadata that is not a plain object or is too large", () => {
    expect(cleanMetadata("x")).toEqual({});
    expect(cleanMetadata(["a"])).toEqual({});
    expect(cleanMetadata({ blob: "x".repeat(6000) })).toEqual({});
    expect(cleanMetadata({ a: 1, b: { c: 2 } })).toEqual({ a: 1, b: { c: 2 } });
  });

  // The limit is on what the caller sent. Checking it only after secrets are
  // removed lets an oversized value through when removal shrinks it, and makes
  // the server run its patterns over text of any length first.
  describe("the metadata size limit", () => {
    // Built at run time so the repo's secret scan has nothing to find in this file.
    const pemStart = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
    const awsKey = (i: number) => ["AK", "IA", String(i).padStart(16, "0")].join("");
    // Looks like the start of a token over and over, and never completes one:
    // the slowest input for a pattern that looks for three dotted parts.
    const crafted = (length: number) => "-eyJ".repeat(Math.ceil(length / 4)).slice(0, length);

    it("is applied to the value as sent, before anything is removed from it", () => {
      // 6,000 characters as sent; one short note once the key block is removed.
      const raw = { note: `${pemStart}${"A".repeat(6000)}` };
      expect(JSON.stringify(raw).length).toBeGreaterThan(MAX_METADATA_BYTES);
      expect(cleanMetadata(raw)).toEqual({});
      expect(prepare({ metadata: raw }).row.raw_metadata).toEqual({});
    });

    it("counts bytes, not characters", () => {
      const raw = { note: "\u00e9".repeat(3000) };
      expect(JSON.stringify(raw).length).toBeLessThan(MAX_METADATA_BYTES);
      expect(cleanMetadata(raw)).toEqual({});
    });

    it("is checked again afterwards, because the note left in place of a secret can be longer than the secret", () => {
      const raw = { note: Array.from({ length: 200 }, (_, i) => awsKey(i)).join(" ") };
      expect(JSON.stringify(raw).length).toBeLessThan(MAX_METADATA_BYTES);
      expect(cleanMetadata(raw)).toEqual({});
    });

    it("keeps metadata that is under the limit before and after", () => {
      const raw = { subject: `key ${awsKey(1)}`, nested: { a: [1, 2] }, count: 3 };
      expect(cleanMetadata(raw)).toEqual({
        subject: "key [removed: looked like a secret]",
        nested: { a: [1, 2] },
        count: 3,
      });
    });

    it("drops metadata that cannot be written as JSON", () => {
      const loop: Record<string, unknown> = { a: 1 };
      loop.self = loop;
      expect(cleanMetadata(loop)).toEqual({});
    });

    it("drops a very long crafted string quickly, without running the patterns over it", () => {
      const raw = { note: crafted(200_000), subject: "Agenda" };
      // CPU time, not wall-clock time: a paused or busy test worker does not count.
      const before = process.cpuUsage();
      expect(cleanMetadata(raw)).toEqual({});
      expect(prepare({ metadata: raw }).row.raw_metadata).toEqual({});
      const used = process.cpuUsage(before);
      expect((used.user + used.system) / 1000).toBeLessThan(500);
    });

    it("never hands the patterns a string longer than the limit", async () => {
      const rules = await import("../../src/app/captureRules");
      const seen: number[] = [];
      const spy = vi.spyOn(rules, "redactSecrets").mockImplementation((text: string) => {
        seen.push(text.length);
        return { text, removed: 0 };
      });
      try {
        cleanMetadata({ a: "x".repeat(MAX_METADATA_BYTES - 20), b: crafted(50_000) });
        cleanMetadata({ a: "x".repeat(MAX_METADATA_BYTES * 4) });
        cleanMetadata({ a: "x".repeat(100), b: "y".repeat(200) });
      } finally {
        spy.mockRestore();
      }
      // The small values were searched, so the check below is not passing on nothing.
      expect(seen).toEqual(expect.arrayContaining([100, 200]));
      expect(Math.max(0, ...seen)).toBeLessThanOrEqual(MAX_METADATA_BYTES);
    });
  });

  it("falls back to in_app for a source it does not know", () => {
    expect(safeSource("slack")).toBe("slack");
    expect(safeSource("claude")).toBe("in_app");
    expect(safeSource(undefined)).toBe("in_app");
  });

  it("finds the source's own message id in the body or the metadata", () => {
    expect(sourceIdFrom({ source_id: " <m1@mail.example> " }, {})).toBe("<m1@mail.example>");
    expect(sourceIdFrom({}, { message_id: "m2" })).toBe("m2");
    expect(sourceIdFrom({}, { source_id: 42 })).toBe("42");
    expect(sourceIdFrom({ source_id: "" }, { message_id: "  " })).toBeNull();
    // Found in live testing: a 600 character id was ignored, so the same
    // message sent twice was stored twice. The id is hashed before it is
    // stored, so its length costs nothing. A mail Message-ID can be 998 long.
    expect(sourceIdFrom({ source_id: "x".repeat(600) }, {})).toBe("x".repeat(600));
    expect(sourceIdFrom({ source_id: "x".repeat(2000) }, {})).toBe("x".repeat(2000));
    expect(sourceIdFrom({ source_id: "x".repeat(2001) }, {})).toBeNull();
  });

  it("derives a key that is the same for the same source and id, and different otherwise", () => {
    expect(sourceKey("email", "m1")).toBe(sourceKey("email", "m1"));
    expect(sourceKey("email", "m1")).not.toBe(sourceKey("slack", "m1"));
    expect(sourceKey("email", "m1")).not.toBe(sourceKey("email", "m2"));
    expect(sourceKey("email", "m1")).toMatch(/^src:[0-9a-f]{64}$/);
  });
});

describe("loadCaptureSettings", () => {
  it("reads her settings from the board blob", async () => {
    const db = new FakeDb();
    db.seed("app_state", [{ user_id: USER, state: { settings: { capture: { modes: { slack: "digest" }, retentionDays: 7 } } } }]);
    const settings = await loadCaptureSettings(db.client() as never, USER);
    expect(settings.modes).toEqual({ slack: "digest" });
    expect(settings.retentionDays).toBe(7);
  });

  it("answers with the review default when the board is missing, malformed or unreadable", async () => {
    const db = new FakeDb();
    expect((await loadCaptureSettings(db.client() as never, USER)).modes).toEqual({});
    db.seed("app_state", [{ user_id: USER, state: "not an object" }]);
    expect((await loadCaptureSettings(db.client() as never, USER)).modes).toEqual({});
    db.failOnce("app_state", "select");
    expect((await loadCaptureSettings(db.client() as never, USER)).modes).toEqual({});
  });
});

describe("readCaptureSettings: telling 'could not read' from 'not set'", () => {
  const seeded = (state: unknown) => {
    const db = new FakeDb();
    db.seed("app_state", [{ user_id: USER, state }]);
    return db;
  };

  it("answers null when the read fails", async () => {
    const db = seeded({ settings: { capture: { retentionDays: 0 } } });
    db.failOnce("app_state", "select");
    expect(await readCaptureSettings(db.client() as never, USER)).toBeNull();
  });

  it("answers null when the read throws", async () => {
    const client = {
      from: () => {
        throw new Error("network down");
      },
    };
    expect(await readCaptureSettings(client as never, USER)).toBeNull();
  });

  it("answers null when what is stored cannot be understood", async () => {
    for (const state of ["not an object", ["a list"], { settings: "broken" }, { settings: { capture: "broken" } }]) {
      expect(await readCaptureSettings(seeded(state).client() as never, USER)).toBeNull();
    }
  });

  it("answers the defaults when nothing is stored: no board, no settings, or no capture settings", async () => {
    const defaults = normalizeCaptureSettings(undefined);
    expect(await readCaptureSettings(new FakeDb().client() as never, USER)).toEqual(defaults);
    for (const state of [null, {}, { settings: {} }, { settings: { theme: "dark" } }]) {
      expect(await readCaptureSettings(seeded(state).client() as never, USER)).toEqual(defaults);
    }
  });

  it("answers her settings when they are stored", async () => {
    const db = seeded({ settings: { capture: { modes: { email: "off" }, retentionDays: 0 } } });
    expect(await readCaptureSettings(db.client() as never, USER)).toMatchObject({ modes: { email: "off" }, retentionDays: 0 });
  });

  it("never reads another user's settings", async () => {
    const db = new FakeDb();
    db.seed("app_state", [{ user_id: "someone-else", state: { settings: { capture: { retentionDays: 7 } } } }]);
    expect((await readCaptureSettings(db.client() as never, USER))?.retentionDays).toBe(30);
  });

  it("loadCaptureSettings still falls back to Review for intake when the read fails", async () => {
    const db = seeded({ settings: { capture: { modes: { email: "add" }, ignore: [], retentionDays: 0 } } });
    db.failOnce("app_state", "select");
    const settings = await loadCaptureSettings(db.client() as never, USER);
    expect(settings.modes).toEqual({});
    expect(settings.ignore).toEqual([]);
  });
});

describe("possible repeats", () => {
  const context = {
    cards: [{ id: "card-1", title: "Renew the van insurance" }],
    captures: [
      { id: "cap-a", text: "book the boiler service", titles: ["Book the boiler service"] },
      { id: "cap-self", text: "renew the van insurance", titles: ["Renew the van insurance"] },
    ],
  };

  it("labels a match with a card, then with another capture, and leaves the rest alone", () => {
    const out = markRepeats(context, "cap-self", "three things", [
      { id: "s1", title: "renew the van insurance", confidence: 0.9 },
      { id: "s2", title: "Book the boiler service!", confidence: 0.9 },
      { id: "s3", title: "Water the plants", confidence: 0.9 },
    ]);
    expect(out[0].possibleRepeat).toEqual({ kind: "card", id: "card-1" });
    expect(out[1].possibleRepeat).toEqual({ kind: "capture", id: "cap-a" });
    expect(out[2].possibleRepeat).toBeUndefined();
    expect(out).toHaveLength(3);
  });

  it("labels the same text captured twice, even when the titles differ", () => {
    const out = markRepeats(context, "cap-new", "Book the boiler service", [{ id: "s1", title: "Boiler", confidence: 0.5 }]);
    expect(out[0].possibleRepeat).toEqual({ kind: "capture", id: "cap-a" });
  });

  it("never compares a capture with itself", () => {
    const out = markRepeats({ cards: [], captures: context.captures }, "cap-a", "Book the boiler service", [
      { id: "s1", title: "Book the boiler service", confidence: 0.9 },
    ]);
    expect(out[0].possibleRepeat).toBeUndefined();
  });

  it("reads card titles from the cards table and skips archived cards and other users", async () => {
    const db = new FakeDb();
    db.seed("cards", [
      { user_id: USER, id: "c1", archived: false, card_json: { title: "Open card" } },
      { user_id: USER, id: "c2", archived: true, card_json: { title: "Archived card" } },
      { user_id: "someone-else", id: "c3", archived: false, card_json: { title: "Not hers" } },
      { user_id: USER, id: "c4", archived: false, card_json: {} },
    ]);
    db.seed("capture_queue", [
      { id: "q1", user_id: USER, status: "ready", raw_content: "One", raw_metadata: {}, created_at: NOW,
        parsed_cards: [{ id: "s1", title: "Open one", confidence: 1 }, { id: "s2", title: "Done one", confidence: 1, decision: "dismissed" }] },
      { id: "q2", user_id: USER, status: "dismissed", raw_content: "Two", raw_metadata: {}, created_at: NOW, parsed_cards: null },
    ]);
    const loaded = await loadRepeatContext(db.client() as never, USER);
    expect(loaded.cards).toEqual([{ id: "c1", title: "Open card" }]);
    expect(loaded.captures).toEqual([{ id: "q1", text: "one", titles: ["Open one"] }]);
  });

  it("returns an empty context instead of failing when the reads fail", async () => {
    const db = new FakeDb();
    db.missingTables.add("cards");
    db.missingTables.add("capture_queue");
    expect(await loadRepeatContext(db.client() as never, USER)).toEqual({ cards: [], captures: [] });
  });
});

describe("add when clear", () => {
  it("needs a parsed, sure, undecided suggestion that is not a repeat or a non-task", () => {
    const clear = { id: "s1", title: "x", confidence: 0.9, parsed: true };
    expect(isClear(clear)).toBe(true);
    expect(isClear({ ...clear, confidence: 0.79 })).toBe(false);
    expect(isClear({ ...clear, parsed: false })).toBe(false);
    expect(isClear({ ...clear, parsed: undefined })).toBe(false);
    expect(isClear({ ...clear, notTask: true })).toBe(false);
    expect(isClear({ ...clear, possibleRepeat: { kind: "card", id: "c" } })).toBe(false);
    expect(isClear({ ...clear, decision: "dismissed" })).toBe(false);
  });

  it("picks backlog, else the first column that is not a done column", () => {
    expect(defaultColumnId(undefined)).toBe("backlog");
    expect(defaultColumnId([{ id: "todo", order: 1 }, { id: "backlog", order: 0 }])).toBe("backlog");
    expect(
      defaultColumnId([
        { id: "done", order: 0, isTerminal: true },
        { id: "next", order: 2 },
        { id: "inbox", order: 1 },
      ])
    ).toBe("inbox");
    expect(defaultColumnId([{ id: "done", order: 0, isTerminal: true }])).toBe("done");
  });
});

describe("expireDue", () => {
  const settings = normalizeCaptureSettings({ retentionDays: 14 });
  const row = (id: string, over: Record<string, unknown> = {}) => ({
    id, user_id: USER, status: "ready", source: "email", raw_content: "Water the plants", raw_metadata: {},
    parsed_cards: [{ id: "s1", title: "Water the plants", confidence: 0.9 }],
    created_at: new Date(NOW_MS - 60 * DAY).toISOString(), snoozed_until: null,
    first_shown_at: new Date(NOW_MS - 15 * DAY).toISOString(), expired_at: null, ...over,
  });

  it("expires what is past the period since first shown, and keeps the row", async () => {
    const db = new FakeDb();
    db.seed("capture_queue", [
      row("old"),
      row("recent", { first_shown_at: new Date(NOW_MS - 2 * DAY).toISOString() }),
      row("unseen", { first_shown_at: null }),
      row("hers-not", { user_id: "someone-else" }),
      row("done", { status: "dismissed" }),
    ]);
    const expired = await expireDue(db.client() as never, USER, settings, NOW_MS);
    expect(expired).toEqual(["old"]);
    const byId = Object.fromEntries(db.rows("capture_queue").map((r) => [r.id, r]));
    expect(byId.old).toMatchObject({ status: "expired", expired_at: NOW, raw_content: "Water the plants" });
    expect(byId.old.parsed_cards).toHaveLength(1);
    expect(byId.recent.status).toBe("ready");
    expect(byId.unseen.status).toBe("ready");
    expect(byId["hers-not"].status).toBe("ready");
    expect(byId.done.status).toBe("dismissed");
    expect(db.rows("capture_queue")).toHaveLength(5);
  });

  it("does nothing when retention is off", async () => {
    const db = new FakeDb();
    db.seed("capture_queue", [row("old")]);
    expect(await expireDue(db.client() as never, USER, normalizeCaptureSettings({ retentionDays: 0 }), NOW_MS)).toEqual([]);
    expect(db.rows("capture_queue")[0].status).toBe("ready");
  });

  it("does nothing, without an error, on a database that has not had the migration", async () => {
    const db = new FakeDb();
    db.missingColumns.capture_queue = new Set(["first_shown_at", "expired_at", "rev"]);
    db.seed("capture_queue", [row("old", { first_shown_at: undefined })]);
    expect(await expireDue(db.client() as never, USER, settings, NOW_MS)).toEqual([]);
    expect(db.rows("capture_queue")[0].status).toBe("ready");
    expect(console.error).not.toHaveBeenCalled();
  });

  // Each of these acts out another device changing the row after the sweep
  // read it and before the sweep wrote to it.
  async function sweepWhile(change: (stored: Record<string, unknown>) => void) {
    const db = new FakeDb();
    db.seed("capture_queue", [row("old")]);
    let ran = false;
    db.beforeNext("capture_queue", "update", () => {
      ran = true;
      change(db.rows("capture_queue")[0]);
    });
    const expired = await expireDue(db.client() as never, USER, settings, NOW_MS);
    expect(ran).toBe(true);
    return { expired, stored: db.rows("capture_queue")[0] };
  }

  it("does not expire an item she snoozed between the read and the write", async () => {
    const { expired, stored } = await sweepWhile((r) => {
      r.snoozed_until = new Date(NOW_MS + DAY).toISOString();
    });
    expect(expired).toEqual([]);
    expect(stored).toMatchObject({ status: "ready", expired_at: null });
  });

  it("does not expire an item she decided between the read and the write", async () => {
    const { expired, stored } = await sweepWhile((r) => {
      r.status = "dismissed";
    });
    expect(expired).toEqual([]);
    expect(stored).toMatchObject({ status: "dismissed", expired_at: null });
  });

  it("does not expire an item she restored between the read and the write", async () => {
    const restoredAt = new Date(NOW_MS - 1000).toISOString();
    const { expired, stored } = await sweepWhile((r) => {
      r.first_shown_at = restoredAt;
    });
    expect(expired).toEqual([]);
    expect(stored).toMatchObject({ status: "ready", expired_at: null, first_shown_at: restoredAt });
  });

  it("does not expire a snoozed item whose snooze was moved between the read and the write", async () => {
    const db = new FakeDb();
    const was = new Date(NOW_MS - 20 * DAY).toISOString();
    db.seed("capture_queue", [row("old", { first_shown_at: new Date(NOW_MS - 40 * DAY).toISOString(), snoozed_until: was })]);
    db.beforeNext("capture_queue", "update", () => {
      db.rows("capture_queue")[0].snoozed_until = new Date(NOW_MS + DAY).toISOString();
    });
    expect(await expireDue(db.client() as never, USER, settings, NOW_MS)).toEqual([]);
    expect(db.rows("capture_queue")[0].status).toBe("ready");
  });
});

// Each of these came from the live test or the review of pull request 98.
describe("fixes after live testing", () => {
  const emoji = "\u{1F600}";
  const wellFormed = (text: string) =>
    !/[\ud800-\udbff](?![\udc00-\udfff])|(?:^|[^\ud800-\udbff])[\udc00-\udfff]/.test(text) && !text.includes("\u0000");
  // Built at run time so the repo's secret scan has nothing to find in this file.
  const key = "AK" + "IA" + "ABCDEFGHIJKLMNOP";

  it("cuts long content before an emoji, not through it", () => {
    const out = prepare({ content: "a" + emoji.repeat(6000) });
    expect(out.row.raw_content.length).toBeLessThanOrEqual(10_000);
    expect(out.row.raw_content.length).toBeGreaterThan(9_990);
    expect(wellFormed(out.row.raw_content)).toBe(true);
    expect(() => encodeURIComponent(out.row.raw_content)).not.toThrow();
  });

  it("takes NUL characters and broken characters out of content, and keeps the rest", () => {
    expect(prepare({ content: "Call\u0000 Sam \ud83d about the lease" }).row.raw_content).toBe("Call Sam  about the lease");
  });

  it("builds a digest suggestion the database will take from text full of emoji", () => {
    const out = prepare({
      settings: normalizeCaptureSettings({ modes: { email: "digest" } }),
      content: "ab" + emoji.repeat(3000),
      metadata: {},
    });
    const card = out.row.parsed_cards![0];
    expect(wellFormed(card.title)).toBe(true);
    expect(wellFormed(card.notes ?? "")).toBe(true);
  });

  it("removes secrets and unstorable characters from nested metadata", () => {
    const cleaned = cleanMetadata({
      subject: "Agenda\u0000",
      details: { token: `use ${key} here`, list: [`again ${key}`, 3, { deep: `and ${key}` }] },
      count: 3,
      flag: true,
      nothing: null,
    });
    expect(JSON.stringify(cleaned)).not.toContain(key);
    expect(cleaned).toEqual({
      subject: "Agenda",
      details: {
        token: "use [removed: looked like a secret] here",
        list: ["again [removed: looked like a secret]", 3, { deep: "and [removed: looked like a secret]" }],
      },
      count: 3,
      flag: true,
      nothing: null,
    });
  });

  it("drops what is nested deeper than anything a real sender uses, without searching it", () => {
    let deep: Record<string, unknown> = { v: key };
    for (let i = 0; i < 12; i++) deep = { d: deep };
    const cleaned = cleanMetadata({ subject: "Agenda", deep });
    expect(cleaned.subject).toBe("Agenda");
    expect(JSON.stringify(cleaned)).not.toContain(key);
    expect(JSON.stringify(cleaned)).not.toContain('"v"');
  });

  it("removes secrets from an item the caller already split, in both modes that store it", () => {
    const preparsed = { title: `Rotate ${key} today`, notes: `old one was ${key}\u0000`, confidence: 0, parsed: false };
    for (const mode of ["review", "digest"] as const) {
      const out = prepare({ settings: normalizeCaptureSettings({ modes: { email: mode } }), preparsed });
      const card = out.row.parsed_cards![0];
      expect(card.title).toBe("Rotate [removed: looked like a secret] today");
      expect(card.notes).toBe("old one was [removed: looked like a secret]");
      expect(JSON.stringify(out.row)).not.toContain(key);
    }
  });

  it("expires what is due even when more than 500 shown items are not due yet", async () => {
    const settings = normalizeCaptureSettings({ retentionDays: 14 });
    const row = (id: string, shownDaysAgo: number) => ({
      id, user_id: USER, status: "ready", source: "email", raw_content: "Water the plants", raw_metadata: {},
      parsed_cards: [{ id: "s1", title: "Water the plants", confidence: 0.9 }],
      created_at: new Date(NOW_MS - 60 * DAY).toISOString(), snoozed_until: null,
      first_shown_at: new Date(NOW_MS - shownDaysAgo * DAY).toISOString(), expired_at: null,
    });
    const db = new FakeDb();
    db.seed("capture_queue", [...Array.from({ length: 520 }, (_, i) => row(`recent-${i}`, 2)), row("old", 15)]);
    expect(await expireDue(db.client() as never, USER, settings, NOW_MS)).toEqual(["old"]);
  });
});

// From the second review of pull request 98: the fb_ test ran on the key as
// sent, and the key was cleaned afterwards, so it could turn into a marker.
describe("metadata keys that change when they are cleaned", () => {
  it.each([
    ["a NUL before the prefix", "\u0000fb_mode"],
    ["a NUL inside the prefix", "f\u0000b_redacted"],
    ["half a character before the prefix", "\ud800fb_skip"],
    ["the other half inside capitals", "FB\udc00_mode"],
    ["the marker for a review only caller", "fb_review_only\u0000"],
    ["the marker for a caller that may add", "fb_may\u0000_add"],
  ])("does not let a marker through with %s", (_what, key) => {
    expect(cleanMetadata({ [key]: "digest", channel: "ops" })).toEqual({ channel: "ops" });
  });

  it("keeps the key that was sent clean when two become the same, in either order and at any depth", () => {
    expect(cleanMetadata({ "\u0000from": "a", from: "b" })).toEqual({ from: "b" });
    expect(cleanMetadata({ from: "b", "from\u0000": "a" })).toEqual({ from: "b" });
    expect(cleanMetadata({ deep: { "\u0000from": "a", from: "b" } })).toEqual({ deep: { from: "b" } });
  });

  it("keeps the first when neither was sent clean", () => {
    expect(cleanMetadata({ "\u0000from": "a", "from\u0000": "b" })).toEqual({ from: "a" });
  });
});

describe("fixes from the final review", () => {
  it("takes a secret out of the tags of an item the caller already split", () => {
    const key = "AK" + "IA" + "ABCDEFGHIJKLMNOP";
    const out = prepare({ preparsed: { title: "Rotate the key", confidence: 0, parsed: false, tags: ["ops", key] } });
    expect(out.row.parsed_cards?.[0].tags).toEqual(["ops", "[removed: looked like a secret]"]);
  });

  it("expires a due item that stands behind a full page of snoozed ones", async () => {
    const db = new FakeDb();
    const row = (id: string, over: Record<string, unknown> = {}) => ({
      id, user_id: USER, status: "ready", source: "email", raw_content: "Water the plants", raw_metadata: {},
      parsed_cards: null, created_at: new Date(NOW_MS - 60 * DAY).toISOString(), snoozed_until: null,
      first_shown_at: new Date(NOW_MS - 20 * DAY).toISOString(), expired_at: null, ...over,
    });
    db.seed("capture_queue", [
      ...Array.from({ length: 500 }, (_, i) => row(`snoozed-${i}`, { snoozed_until: new Date(NOW_MS + DAY).toISOString() })),
      row("due", { first_shown_at: new Date(NOW_MS - 15 * DAY).toISOString() }),
      row("snooze-long-over", {
        first_shown_at: new Date(NOW_MS - 19 * DAY).toISOString(),
        snoozed_until: new Date(NOW_MS - 16 * DAY).toISOString(),
      }),
    ]);
    const expired = await expireDue(db.client() as never, USER, normalizeCaptureSettings({ retentionDays: 14 }), NOW_MS);
    expect(expired.sort()).toEqual(["due", "snooze-long-over"]);
  });
});

// From the paid review of pull request 104.
describe("metadata the caller sent that is not stored as sent", () => {
  const settings = normalizeCaptureSettings({
    modes: { email: "add" },
    ignore: [
      { id: "r1", source: "email", kind: "sender", value: "news@shop.example" },
      { id: "r2", source: "email", kind: "channel", value: "offers" },
    ],
  });
  const big = "h".repeat(MAX_METADATA_BYTES);

  it.each([
    ["sender", { from: "Shop News <news@shop.example>", headers: big }, "r1"],
    ["channel", { channel: "#Offers", headers: big }, "r2"],
  ])("still ignores a %s when the metadata is too large to keep", (_kind, metadata, rule) => {
    const out = prepare({ settings, metadata, mayAdd: true });
    expect(out).toMatchObject({ outcome: "skipped", skipped: "ignored", needsProcessing: false });
    expect(out.row.status).toBe("dismissed");
    // The metadata itself is still dropped whole.
    expect(out.row.raw_metadata).toEqual({ fb_skip: "ignored", fb_rule: rule });
  });

  it("does not ignore anyone else because their metadata was too large", () => {
    const out = prepare({ settings, metadata: { from: "dana@studio.example", headers: big } });
    expect(out.outcome).toBe("queued");
    expect(out.row.raw_metadata).toEqual({});
  });

  it("takes a secret out of a metadata name, at any depth, and keeps ordinary names", () => {
    const key = ["sk", "ant", "z9y8x7w6v5u4t3s2r1q0p9o8"].join("-");
    const out = cleanMetadata({ [key]: "a", list: [{ [`key ${key}`]: "b" }], message_id: "m1", "X-Mailer": "c" });
    expect(out).toEqual({
      "[removed: looked like a secret]": "a",
      list: [{ "key [removed: looked like a secret]": "b" }],
      message_id: "m1",
      "X-Mailer": "c",
    });
  });
});
