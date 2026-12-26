/**
 * Card writes through the hosted MCP server: they apply at once, can be undone,
 * keep the per-card version check, and never make a second card or delete one.
 *
 * Runs against the in-memory database in testing/fake-supabase.ts, so each test
 * checks what is actually stored afterwards, not what a mock was told to say.
 */

import { createHash } from "crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { app } from "./hono-app.js";
import { fakeDb } from "./testing/fake-supabase.js";
import {
  USER_A,
  USER_B,
  boardState,
  callTool,
  dateDaysFromNow,
  isoDaysAgo,
  makeCard,
  resetHarness,
  signIn,
} from "./testing/mcp-harness.js";
import { ADD_RETRY_WINDOW_MS, ARCHIVE_MAX } from "./mcp-writes.js";
import { UNDO_TTL_SECONDS } from "./mcp-store.js";

vi.mock("./token.js", async (importOriginal) => {
  const { authState } = await import("./testing/mcp-harness.js");
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    resolveApiToken: vi.fn(async () => authState.pat),
    resolveOAuthToken: vi.fn(async () => authState.oauth),
  };
});
vi.mock("@vercel/functions", () => ({ waitUntil: vi.fn() }));
vi.mock("@supabase/supabase-js", async () => {
  const { fakeCreateClient } = await import("./testing/fake-supabase.js");
  return { createClient: vi.fn(fakeCreateClient) };
});

const TODO = "todo-col-7f3a";
let auth = "";

type Row = Record<string, unknown>;
const stored = (id: string, user = USER_A) => fakeDb.cardRow(user, id)!;
const cards = (user = USER_A) => fakeDb.cardsOf(user);
const records = () => fakeDb.table("mcp_confirmations");
const tool = (name: string, args: unknown = {}) => callTool(app, auth, name, args);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function seed(...list: Row[]) {
  fakeDb.seedBoard(USER_A, boardState(), list);
}

beforeEach(() => {
  resetHarness();
  auth = signIn(USER_A);
});

afterEach(() => {
  // Nothing an agent does may delete a card row. Archive is the furthest it goes.
  expect(fakeDb.log.filter((entry) => entry.table === "cards" && entry.op === "delete")).toEqual([]);
});

// ── Add ────────────────────────────────────────────────────────────────────────

describe("focusboard_add_card", () => {
  it("adds the card at once and returns it with an undo_token and a confirm_token", async () => {
    seed(makeCard("x", { column: TODO, order: 4 }));
    const { body, isError } = await tool("focusboard_add_card", {
      title: "  Book the venue  ",
      column: TODO,
      swimlane: "work",
      due_date: dateDaysFromNow(5),
      tags: ["ops", "Writing"],
      notes: "Ask about parking.",
    });

    expect(isError).toBe(false);
    expect(body).toMatchObject({ ok: true, status: "applied", changed: true });
    expect(body.undo_token).toMatch(/^fbu_/);
    expect(body.confirm_token).toMatch(/^fbc_/);
    expect(body.expires_in_seconds).toBe(UNDO_TTL_SECONDS);
    expect(body.preview).toContain("Book the venue");
    expect(body.card).toMatchObject({ title: "Book the venue", column: TODO, swimlane: "work", tags: ["ops", "writing"], version: 1 });

    expect(cards()).toHaveLength(2);
    const added = stored(body.card.id);
    expect(added.version).toBe(1);
    expect(added.card).toMatchObject({
      title: "Book the venue",
      column: TODO,
      swimlane: "work",
      dueDate: dateDaysFromNow(5),
      tags: ["tag-ops", "tag-writing"],
      notes: "Ask about parking.",
      checklist: [],
      order: 5,
    });
    expect(added.card.columnHistory).toEqual([{ from: null, to: TODO, at: added.card.createdAt }]);
    expect(added.card.completedAt).toBeUndefined();
  });

  it("accepts the column by its title, defaults to backlog and work, and can add at the top", async () => {
    seed(makeCard("x", { column: TODO, order: -2 }));
    const byTitle = await tool("focusboard_add_card", { title: "By title", column: "to do", position: "top" });
    expect(stored(byTitle.body.card.id).card).toMatchObject({ column: TODO, order: -3 });
    const plain = await tool("focusboard_add_card", { title: "Plain" });
    expect(stored(plain.body.card.id).card).toMatchObject({ column: "backlog", swimlane: "work" });
  });

  it("a card added straight to a done column is stamped as completed", async () => {
    seed();
    const { body } = await tool("focusboard_add_card", { title: "Already finished", column: "done" });
    expect(typeof stored(body.card.id).card.completedAt).toBe("string");
  });

  it("an old caller that adds and then confirms ends with exactly one card and a normal success reply", async () => {
    seed();
    const added = await tool("focusboard_add_card", { title: "Call the plumber", column: TODO });
    expect(cards()).toHaveLength(1);

    const confirmed = await tool("focusboard_confirm", { confirm_token: added.body.confirm_token });
    expect(confirmed.isError).toBe(false);
    expect(confirmed.body.ok).toBe(true);
    expect(confirmed.body.data.card.id).toBe(added.body.card.id);
    expect(confirmed.body.data.card.title).toBe("Call the plumber");
    expect(confirmed.body.data.status).toBe("already_applied");
    expect(cards()).toHaveLength(1);
    expect(stored(added.body.card.id).version).toBe(1);

    // A retried confirm is the same answer and still one card.
    const again = await tool("focusboard_confirm", { confirm_token: added.body.confirm_token });
    expect(again.isError).toBe(false);
    expect(again.body.data.card.id).toBe(added.body.card.id);
    expect(cards()).toHaveLength(1);
    expect(stored(added.body.card.id).version).toBe(1);
  });

  it("a retried add makes no second card, and either call's token confirms", async () => {
    seed();
    const args = { title: "Call the plumber", column: TODO, notes: "Leak under the sink" };
    const first = await tool("focusboard_add_card", args);
    const retry = await tool("focusboard_add_card", args);

    expect(cards()).toHaveLength(1);
    expect(retry.isError).toBe(false);
    expect(retry.body).toMatchObject({ ok: true, changed: false, deduplicated: true });
    expect(retry.body.card.id).toBe(first.body.card.id);

    for (const issued of [first.body.confirm_token, retry.body.confirm_token]) {
      const confirmed = await tool("focusboard_confirm", { confirm_token: issued });
      expect(confirmed.isError).toBe(false);
      expect(confirmed.body.data.card.id).toBe(first.body.card.id);
    }
    expect(cards()).toHaveLength(1);
  });

  it("two identical adds sent at the same moment make one card", async () => {
    seed();
    const args = { title: "Order printer ink" };
    const replies = await Promise.all([tool("focusboard_add_card", args), tool("focusboard_add_card", args), tool("focusboard_add_card", args)]);
    expect(cards()).toHaveLength(1);
    expect(replies.every((r) => !r.isError)).toBe(true);
    expect(new Set(replies.map((r) => r.body.card.id)).size).toBe(1);
    expect(replies.filter((r) => r.body.changed).length).toBe(1);
  });

  it("the same details again after the retry window are a new card, and that card dedupes its own retries", async () => {
    seed();
    const args = { title: "Weekly shop" };
    const first = await tool("focusboard_add_card", args);
    // Age the first card past the window.
    const row = fakeDb.table("cards")[0]!;
    row.card_json = { ...(row.card_json as Row), createdAt: new Date(Date.now() - ADD_RETRY_WINDOW_MS - 1000).toISOString() };

    const second = await tool("focusboard_add_card", args);
    expect(second.body.changed).toBe(true);
    expect(second.body.card.id).not.toBe(first.body.card.id);
    expect(cards()).toHaveLength(2);

    const retryOfSecond = await tool("focusboard_add_card", args);
    expect(retryOfSecond.body.deduplicated).toBe(true);
    expect(retryOfSecond.body.card.id).toBe(second.body.card.id);
    expect(cards()).toHaveLength(2);
  });

  it("cards that differ in any detail are different cards", async () => {
    seed();
    await tool("focusboard_add_card", { title: "Pay the invoice" });
    await tool("focusboard_add_card", { title: "Pay the invoice", due_date: dateDaysFromNow(3) });
    await tool("focusboard_add_card", { title: "Pay the invoice", swimlane: "personal" });
    expect(cards()).toHaveLength(3);
  });

  it("an idempotency_key dedupes with no time limit, and a new key adds an identical card on purpose", async () => {
    seed();
    const first = await tool("focusboard_add_card", { title: "Renew the domain", idempotency_key: "job-41" });
    const row = fakeDb.table("cards")[0]!;
    row.card_json = { ...(row.card_json as Row), createdAt: isoDaysAgo(30) };

    const retry = await tool("focusboard_add_card", { title: "Renew the domain", idempotency_key: "job-41" });
    expect(retry.body.deduplicated).toBe(true);
    expect(retry.body.card.id).toBe(first.body.card.id);
    expect(cards()).toHaveLength(1);

    const onPurpose = await tool("focusboard_add_card", { title: "Renew the domain", idempotency_key: "job-42" });
    expect(onPurpose.body.changed).toBe(true);
    expect(cards()).toHaveLength(2);
  });

  it("the same key from two users makes a card for each", async () => {
    seed();
    fakeDb.seedBoard(USER_B, boardState(), []);
    await tool("focusboard_add_card", { title: "Shared wording", idempotency_key: "k" });
    const other = await callTool(app, signIn(USER_B), "focusboard_add_card", { title: "Shared wording", idempotency_key: "k" });
    expect(other.body.changed).toBe(true);
    expect(cards(USER_A)).toHaveLength(1);
    expect(cards(USER_B)).toHaveLength(1);
  });

  // An identical add is a retry only while the first card is still what was
  // asked for. Otherwise "add it back" would report success and add nothing.
  it.each([
    ["undone", async (first: Row) => tool("focusboard_undo", { undo_token: first.undo_token })],
    ["archived", async (first: Row) => tool("focusboard_archive_cards", { card_ids: [(first.card as Row).id] })],
    ["completed", async (first: Row) => tool("focusboard_complete_card", { card_id: (first.card as Row).id })],
    ["moved to another column", async (first: Row) => tool("focusboard_move_card", { card_id: (first.card as Row).id, column: "doing" })],
    ["renamed on another device", async (first: Row) => fakeDb.touchCard(USER_A, (first.card as Row).id as string, { title: "Book the dentist for May" })],
    ["given notes", async (first: Row) => tool("focusboard_update_card", { card_id: (first.card as Row).id, append_notes: "Ask about the crown." })],
  ])("after the first card was %s, the same add inside two minutes makes a new card on the board", async (_label, change) => {
    seed();
    const args = { title: "Book the dentist" };
    const first = await tool("focusboard_add_card", args);
    await change(first.body);

    const again = await tool("focusboard_add_card", args);
    expect(again.isError).toBe(false);
    expect(again.body).toMatchObject({ ok: true, changed: true });
    expect(again.body.deduplicated).toBeUndefined();
    expect(again.body.card.id).not.toBe(first.body.card.id);
    expect(again.body.card.flags ?? []).not.toContain("archived");
    expect(again.body.card.flags ?? []).not.toContain("done");
    expect(again.body.undo_token).toMatch(/^fbu_/);
    expect(cards()).toHaveLength(2);
    expect(stored(again.body.card.id).card).toMatchObject({ title: "Book the dentist", column: "backlog" });

    // The new card is what a retry of this call lands on, not a third card.
    const retry = await tool("focusboard_add_card", args);
    expect(retry.body).toMatchObject({ changed: false, deduplicated: true });
    expect(retry.body.card.id).toBe(again.body.card.id);
    expect(cards()).toHaveLength(2);
  });

  it("a retry still lands on the first card after an open web tab wrote it back, and no second card is made", async () => {
    seed();
    const args = { title: "Book the dentist", column: TODO, tags: ["home", "ops"], due_date: "2027-04-02", notes: "Morning if possible" };
    const first = await tool("focusboard_add_card", args);
    // The web app writes a card back whenever its JSON differs from the stored row. Here: a new position.
    fakeDb.touchCard(USER_A, first.body.card.id, { order: -3, updatedAt: new Date().toISOString() });
    expect(stored(first.body.card.id).version).toBe(2);

    const retry = await tool("focusboard_add_card", { ...args, tags: ["ops", "home"] });
    expect(retry.body).toMatchObject({ ok: true, changed: false, deduplicated: true });
    expect(retry.body.card.id).toBe(first.body.card.id);
    expect(cards()).toHaveLength(1);
    // No undo is offered for a card at a later version; the note says what to do instead.
    expect(retry.body.undo_token).toBeNull();
    expect(retry.body.note).toContain("focusboard_archive_cards");
  });

  it("add, undo, add again leaves the card on the board", async () => {
    seed();
    const first = await tool("focusboard_add_card", { title: "Book the dentist" });
    await tool("focusboard_undo", { undo_token: first.body.undo_token });
    expect((await tool("focusboard_cards")).body.data.total).toBe(0);
    await tool("focusboard_add_card", { title: "Book the dentist" });
    const list = await tool("focusboard_cards");
    expect(list.body.data.total).toBe(1);
    expect(list.body.data.items[0].title).toBe("Book the dentist");
  });

  it("when the first card is archived between this call's read of the board and its reply, a new card is still added", async () => {
    seed();
    const args = { title: "Book the dentist" };
    const first = await tool("focusboard_add_card", args);
    // The board read sees the first card untouched. Another device archives it
    // before the single-card read that follows.
    let reads = 0;
    fakeDb.beforeSelect = (table) => {
      if (table !== "cards") return;
      reads += 1;
      if (reads === 2) fakeDb.touchCard(USER_A, first.body.card.id, { archivedAt: new Date().toISOString() });
    };
    const again = await tool("focusboard_add_card", args);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(again.body.changed).toBe(true);
    expect(again.body.card.id).not.toBe(first.body.card.id);
    expect(cards().filter((c) => !("archivedAt" in c))).toHaveLength(1);
  });

  it("an idempotency_key still returns the first card after it was undone, and says it is archived", async () => {
    seed();
    const args = { title: "Renew the passport", idempotency_key: "job-7" };
    const first = await tool("focusboard_add_card", args);
    await tool("focusboard_undo", { undo_token: first.body.undo_token });

    const again = await tool("focusboard_add_card", args);
    expect(again.isError).toBe(false);
    expect(again.body).toMatchObject({ ok: true, changed: false, deduplicated: true, card_state: "archived", undo_token: null });
    expect(again.body.card.id).toBe(first.body.card.id);
    expect(again.body.summary).toContain("archived");
    expect(again.body.summary).toContain("No card was added");
    expect(again.body.hint).toContain("focusboard_restore_cards");
    expect(again.body.hint).toContain("idempotency_key");
    expect(cards()).toHaveLength(1);
  });

  it("an idempotency_key still returns the first card after it was completed or edited, and says so", async () => {
    seed();
    const done = await tool("focusboard_add_card", { title: "Send the form", idempotency_key: "k-done" });
    await tool("focusboard_complete_card", { card_id: done.body.card.id });
    const doneAgain = await tool("focusboard_add_card", { title: "Send the form", idempotency_key: "k-done" });
    expect(doneAgain.body).toMatchObject({ changed: false, deduplicated: true, card_state: "done", undo_token: null });
    expect(doneAgain.body.summary).toContain("done");

    const edited = await tool("focusboard_add_card", { title: "Draft the note", idempotency_key: "k-edit" });
    await tool("focusboard_update_card", { card_id: edited.body.card.id, title: "Draft the long note" });
    const editedAgain = await tool("focusboard_add_card", { title: "Draft the note", idempotency_key: "k-edit" });
    expect(editedAgain.body).toMatchObject({ changed: false, deduplicated: true, card_state: "changed", undo_token: null });
    expect(editedAgain.body.card.title).toBe("Draft the long note");
    expect(cards()).toHaveLength(2);
  });

  it.each([
    ["an unknown column", { title: "x", column: "nowhere" }, "Valid columns"],
    ["an unknown tag", { title: "x", tags: ["ops", "no-such-tag"] }, "Existing tags"],
    ["a date that does not exist", { title: "x", due_date: "2026-02-30" }, ""],
    ["a title over 300 characters", { title: "t".repeat(301) }, ""],
    ["notes over the limit", { title: "x", notes: "n".repeat(5001) }, "Nothing was changed"],
    ["an empty title", { title: "   " }, ""],
  ])("refuses %s and adds nothing", async (_label, args, hint) => {
    seed();
    const reply = await tool("focusboard_add_card", args);
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("VALIDATION");
    if (hint) expect(reply.body.error.hint).toContain(hint);
    expect(cards()).toHaveLength(0);
    expect(records()).toHaveLength(0);
  });

  it("still adds the card when the undo record cannot be stored, and says undo is unavailable", async () => {
    seed();
    fakeDb.failNext.add("mcp_confirmations:insert");
    const { body, isError } = await tool("focusboard_add_card", { title: "Post the parcel" });
    expect(isError).toBe(false);
    expect(body.ok).toBe(true);
    expect(body.undo_token).toBeNull();
    expect(body.undo_unavailable).toBeTruthy();
    expect(cards()).toHaveLength(1);

    // The old flow still completes: the token it got back confirms.
    const confirmed = await tool("focusboard_confirm", { confirm_token: body.confirm_token });
    expect(confirmed.isError).toBe(false);
    expect(confirmed.body.ok).toBe(true);
    expect(cards()).toHaveLength(1);
  });

  it("reports a failed insert as an error and leaves no card and no undo record", async () => {
    seed();
    fakeDb.failNext.add("rpc:fb_add_card");
    const reply = await tool("focusboard_add_card", { title: "Post the parcel" });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("INTERNAL");
    expect(cards()).toHaveLength(0);
    expect(records()).toHaveLength(0);
    // Trying again after the failure adds it once.
    await tool("focusboard_add_card", { title: "Post the parcel" });
    expect(cards()).toHaveLength(1);
  });
});

// ── Move and complete ──────────────────────────────────────────────────────────

describe("focusboard_move_card and focusboard_complete_card", () => {
  it("moves the card at once, behind the version it read", async () => {
    seed(makeCard("a", { title: "Write the brief" }));
    const seen: unknown[] = [];
    fakeDb.beforeRpc = (name, params) => {
      if (name === "fb_mutate_card") seen.push(params.p_expected_version);
    };
    const { body, isError } = await tool("focusboard_move_card", { card_id: "a", column: "doing" });

    expect(isError).toBe(false);
    expect(body).toMatchObject({ ok: true, status: "applied", changed: true });
    expect(body.summary).toBe('Moved "Write the brief" from Backlog to Doing');
    expect(body.card).toMatchObject({ id: "a", column: "doing", version: 2 });
    expect(body.undo_token).toMatch(/^fbu_/);
    // The write named the version it had read: the compare-and-swap is still there.
    expect(seen).toEqual([1]);

    const after = stored("a");
    expect(after.version).toBe(2);
    expect(after.card.column).toBe("doing");
    expect((after.card.columnHistory as Row[]).at(-1)).toMatchObject({ from: "backlog", to: "doing" });
  });

  it("accepts the column by its title", async () => {
    seed(makeCard("a"));
    await tool("focusboard_move_card", { card_id: "a", column: "To Do" });
    expect(stored("a").card.column).toBe(TODO);
  });

  it("moving a card to where it already is changes nothing and stores nothing", async () => {
    seed(makeCard("a", { column: "doing" }));
    const { body, isError } = await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    expect(isError).toBe(false);
    expect(body).toMatchObject({ ok: true, changed: false, undo_token: null });
    expect(stored("a").version).toBe(1);
    expect(records()).toHaveLength(0);
    // The token an old caller would send on still confirms.
    expect((await tool("focusboard_confirm", { confirm_token: body.confirm_token })).isError).toBe(false);
  });

  it("a retried move is the same move: one history entry, one version bump", async () => {
    seed(makeCard("a"));
    await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    const retry = await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    expect(retry.body.changed).toBe(false);
    expect(stored("a").version).toBe(2);
    expect((stored("a").card.columnHistory as Row[]).filter((h) => h.to === "doing")).toHaveLength(1);
  });

  it("complete moves the card to the done column and stamps it; completing again changes nothing", async () => {
    seed(makeCard("a", { column: "doing", title: "Ship the fix" }));
    const done = await tool("focusboard_complete_card", { card_id: "a" });
    expect(done.body.summary).toContain("Completed");
    expect(stored("a").card.column).toBe("done");
    const completedAt = stored("a").card.completedAt;
    expect(typeof completedAt).toBe("string");

    const again = await tool("focusboard_complete_card", { card_id: "a" });
    expect(again.body).toMatchObject({ ok: true, changed: false });
    expect(stored("a").version).toBe(2);
    expect(stored("a").card.completedAt).toBe(completedAt);
  });

  it("an unknown card is NOT_FOUND with a hint, and an unknown column lists the valid ones", async () => {
    seed(makeCard("a"));
    const missing = await tool("focusboard_complete_card", { card_id: "ghost" });
    expect(missing.isError).toBe(true);
    expect(missing.body.error).toMatchObject({ code: "NOT_FOUND" });
    expect(missing.body.error.hint).toContain("focusboard_search");

    const badColumn = await tool("focusboard_move_card", { card_id: "a", column: "nope" });
    expect(badColumn.body.error.code).toBe("VALIDATION");
    expect(badColumn.body.error.hint).toContain("todo-col-7f3a (To Do)");
    expect(stored("a").version).toBe(1);
  });

  it("an archived card is not moved or completed; the reply says to restore it first", async () => {
    seed(makeCard("a", { archivedAt: isoDaysAgo(1) }));
    for (const [name, args] of [
      ["focusboard_move_card", { card_id: "a", column: "doing" }],
      ["focusboard_complete_card", { card_id: "a" }],
    ] as const) {
      const reply = await tool(name, args);
      expect(reply.body.error.code).toBe("VALIDATION");
      expect(reply.body.error.hint).toContain("focusboard_restore_cards");
    }
    expect(stored("a").version).toBe(1);
  });

  it("when another device changes the card mid-write, the move is redone on the fresh card and neither change is lost", async () => {
    seed(makeCard("a", { title: "Old title" }));
    let rivals = 0;
    fakeDb.beforeRpc = (name) => {
      if (name === "fb_mutate_card" && rivals === 0) {
        rivals += 1;
        fakeDb.touchCard(USER_A, "a", { title: "Renamed on the phone" });
      }
    };
    const { body, isError } = await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    expect(isError).toBe(false);
    expect(stored("a").card).toMatchObject({ title: "Renamed on the phone", column: "doing" });
    expect(stored("a").version).toBe(3);
    // The undo record holds the card as it was just before our write, rival edit included.
    const undone = await tool("focusboard_undo", { undo_token: body.undo_token });
    expect(undone.isError).toBe(false);
    expect(stored("a").card).toMatchObject({ title: "Renamed on the phone", column: "backlog" });
  });

  it("when the card keeps changing, the move gives up with STALE_STATE and applies nothing", async () => {
    seed(makeCard("a"));
    let edits = 0;
    fakeDb.beforeRpc = (name) => {
      if (name === "fb_mutate_card") fakeDb.touchCard(USER_A, "a", { notes: `edit ${(edits += 1)}` });
    };
    const reply = await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("STALE_STATE");
    expect(stored("a").card.column).toBe("backlog");
    expect(records()).toHaveLength(0);
  });
});

// ── Update ─────────────────────────────────────────────────────────────────────

describe("focusboard_update_card", () => {
  const base = () =>
    makeCard("a", { title: "Draft the plan", notes: "First thoughts.", dueDate: "2027-01-10", tags: ["tag-ops"], blockedReason: "Waiting" });

  it("changes only the fields passed", async () => {
    seed(base());
    const { body, isError } = await tool("focusboard_update_card", { card_id: "a", title: "Draft the plan v2" });
    expect(isError).toBe(false);
    expect(body.changed).toBe(true);
    expect(stored("a").card).toMatchObject({
      title: "Draft the plan v2", notes: "First thoughts.", dueDate: "2027-01-10", tags: ["tag-ops"], blockedReason: "Waiting",
    });
    expect(stored("a").version).toBe(2);
  });

  it("null clears the due date, the notes and the blocked reason", async () => {
    seed(base());
    const { isError } = await tool("focusboard_update_card", { card_id: "a", due_date: null, notes: null, blocked_reason: null });
    expect(isError).toBe(false);
    const card = stored("a").card;
    expect(card.dueDate ?? null).toBeNull();
    expect(card.notes ?? null).toBeNull();
    expect(card.blockedReason ?? null).toBeNull();
    // And the board no longer treats it as dated or blocked.
    const list = await tool("focusboard_search", { undated: true });
    expect(list.body.data.items.map((c: Row) => c.id)).toEqual(["a"]);
    expect(list.body.data.items[0].flags ?? []).not.toContain("blocked");
  });

  it("append_notes adds to the notes and keeps what was there", async () => {
    seed(base());
    await tool("focusboard_update_card", { card_id: "a", append_notes: "Second thoughts." });
    expect(stored("a").card.notes).toBe("First thoughts.\n\nSecond thoughts.");
  });

  it("append_notes sent twice is appended once: the second call is recognised as a retry", async () => {
    seed(base());
    const args = { card_id: "a", append_notes: "Called the supplier, waiting." };
    const first = await tool("focusboard_update_card", args);
    const retry = await tool("focusboard_update_card", args);

    expect(first.body.changed).toBe(true);
    expect(retry.isError).toBe(false);
    expect(retry.body).toMatchObject({ ok: true, changed: false, deduplicated: true });
    expect(retry.body.summary).toContain("already end");
    expect(retry.body.note).toContain("allow_repeat");
    expect(stored("a").card.notes).toBe("First thoughts.\n\nCalled the supplier, waiting.");
    expect(stored("a").version).toBe(2);
    // The retry has a token of its own, in case the first reply never arrived.
    expect(records()).toHaveLength(2);
    expect(retry.body.undo_token).not.toBe(first.body.undo_token);
    await tool("focusboard_undo", { undo_token: retry.body.undo_token });
    expect(stored("a").card.notes).toBe("First thoughts.");
  });

  it("the first note on a card is also appended once", async () => {
    seed(makeCard("a"));
    const args = { card_id: "a", append_notes: "Only line." };
    await tool("focusboard_update_card", args);
    const retry = await tool("focusboard_update_card", args);
    expect(retry.body).toMatchObject({ changed: false, deduplicated: true });
    expect(stored("a").card.notes).toBe("Only line.");
  });

  it("two identical appends sent at the same moment append once", async () => {
    seed(base());
    const args = { card_id: "a", append_notes: "Chased by phone." };
    const replies = await Promise.all([tool("focusboard_update_card", args), tool("focusboard_update_card", args)]);
    expect(replies.every((r) => !r.isError)).toBe(true);
    expect(replies.filter((r) => r.body.changed)).toHaveLength(1);
    expect(stored("a").card.notes).toBe("First thoughts.\n\nChased by phone.");
  });

  it("a retried call that also changes another field applies that field and skips the repeated append", async () => {
    seed(base());
    await tool("focusboard_update_card", { card_id: "a", append_notes: "Chased by phone." });
    const reply = await tool("focusboard_update_card", { card_id: "a", append_notes: "Chased by phone.", title: "Draft the plan v2" });
    expect(reply.body.changed).toBe(true);
    expect(reply.body.summary).toContain("not appended again");
    expect(stored("a").card).toMatchObject({ title: "Draft the plan v2", notes: "First thoughts.\n\nChased by phone." });
  });

  it("the same text appended again after the retry window, or with allow_repeat, is added again", async () => {
    seed(base());
    const args = { card_id: "a", append_notes: "No answer." };
    await tool("focusboard_update_card", args);

    const onPurpose = await tool("focusboard_update_card", { ...args, allow_repeat: true });
    expect(onPurpose.body.changed).toBe(true);
    expect(stored("a").card.notes).toBe("First thoughts.\n\nNo answer.\n\nNo answer.");

    // Age the card's last change, and the records of these writes, past the window: the same line is a new entry.
    const row = fakeDb.table("cards")[0]!;
    row.card_json = { ...(row.card_json as Row), updatedAt: new Date(Date.now() - ADD_RETRY_WINDOW_MS - 1000).toISOString() };
    for (const r of records()) r.created_at = new Date(Date.now() - ADD_RETRY_WINDOW_MS - 1000).toISOString();
    const later = await tool("focusboard_update_card", args);
    expect(later.body.changed).toBe(true);
    expect(stored("a").card.notes).toBe("First thoughts.\n\nNo answer.\n\nNo answer.\n\nNo answer.");
  });

  it("text that only resembles the end of the notes is still appended", async () => {
    seed(makeCard("a", { notes: "First.\n\nNot answered." }));
    // A recent change, so only the text decides.
    await tool("focusboard_update_card", { card_id: "a", title: "Touched just now" });
    const reply = await tool("focusboard_update_card", { card_id: "a", append_notes: "answered." });
    expect(reply.body.changed).toBe(true);
    expect(stored("a").card.notes).toBe("First.\n\nNot answered.\n\nanswered.");
  });

  it("append_notes that would pass the limit is refused whole: the notes are not cut", async () => {
    seed(makeCard("a", { notes: "n".repeat(4990) }));
    const reply = await tool("focusboard_update_card", { card_id: "a", append_notes: "This will not fit in what is left." });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("VALIDATION");
    expect(stored("a").card.notes).toBe("n".repeat(4990));
    expect(stored("a").version).toBe(1);
  });

  it("notes over the limit are refused, not silently cut", async () => {
    seed(base());
    const reply = await tool("focusboard_update_card", { card_id: "a", notes: "n".repeat(5001) });
    expect(reply.body.error.code).toBe("VALIDATION");
    expect(stored("a").card.notes).toBe("First thoughts.");
  });

  it("tags replaces the set; add_tags and remove_tags change it; an unknown tag changes nothing", async () => {
    seed(base());
    await tool("focusboard_update_card", { card_id: "a", tags: ["home", "writing"] });
    expect(stored("a").card.tags).toEqual(["tag-home", "tag-writing"]);
    await tool("focusboard_update_card", { card_id: "a", add_tags: ["ops"], remove_tags: ["home"] });
    expect(stored("a").card.tags).toEqual(["tag-writing", "tag-ops"]);
    await tool("focusboard_update_card", { card_id: "a", tags: [] });
    expect(stored("a").card.tags).toEqual([]);

    const version = stored("a").version;
    const bad = await tool("focusboard_update_card", { card_id: "a", title: "Should not stick", tags: ["nope"] });
    expect(bad.body.error.code).toBe("VALIDATION");
    expect(stored("a").version).toBe(version);
    expect(stored("a").card.title).toBe("Draft the plan");
  });

  it("values the card already has are a no-op, so a retry is safe", async () => {
    seed(base());
    const reply = await tool("focusboard_update_card", { card_id: "a", title: "Draft the plan", due_date: "2027-01-10", tags: ["ops"] });
    expect(reply.body).toMatchObject({ ok: true, changed: false, undo_token: null });
    expect(stored("a").version).toBe(1);
  });

  it("refuses contradictory or empty requests", async () => {
    seed(base());
    for (const args of [
      { card_id: "a" },
      { card_id: "a", notes: "x", append_notes: "y" },
      { card_id: "a", tags: ["ops"], add_tags: ["home"] },
      { card_id: "a", due_date: "next tuesday" },
    ]) {
      const reply = await tool("focusboard_update_card", args);
      expect(reply.body.error.code, JSON.stringify(args)).toBe("VALIDATION");
    }
    expect(stored("a").version).toBe(1);
  });

  it("a rival edit to another field during the write survives it", async () => {
    seed(base());
    let once = false;
    fakeDb.beforeRpc = (name) => {
      if (name === "fb_mutate_card" && !once) {
        once = true;
        fakeDb.touchCard(USER_A, "a", { notes: "Edited on the laptop." });
      }
    };
    await tool("focusboard_update_card", { card_id: "a", title: "New title" });
    expect(stored("a").card).toMatchObject({ title: "New title", notes: "Edited on the laptop." });
  });
});

// ── Bulk move ──────────────────────────────────────────────────────────────────

describe("focusboard_move_cards", () => {
  it("moves each card, reports each one, and one stale card does not stop the others", async () => {
    seed(makeCard("a"), makeCard("b"), makeCard("c", { column: "doing" }));
    fakeDb.beforeRpc = (name, params) => {
      // Another device edits b just before its move lands.
      if (name === "fb_mutate_card" && params.p_card_id === "b") fakeDb.touchCard(USER_A, "b", { title: "Edited elsewhere" });
    };
    const { body } = await tool("focusboard_move_cards", {
      moves: [
        { card_id: "a", column: "doing" },
        { card_id: "b", column: "doing" },
        { card_id: "c", column: "doing" },
      ],
    });

    expect(body.results).toEqual([
      expect.objectContaining({ id: "a", ok: true, changed: true }),
      expect.objectContaining({ id: "b", ok: false, error: "STALE_STATE" }),
      expect.objectContaining({ id: "c", ok: true, changed: false }),
    ]);
    expect(stored("a").card.column).toBe("doing");
    expect(stored("b").card).toMatchObject({ column: "backlog", title: "Edited elsewhere" });

    // One token for the batch, and it only reverses what actually moved.
    fakeDb.beforeRpc = null;
    const undone = await tool("focusboard_undo", { undo_token: body.undo_token });
    expect(undone.isError).toBe(false);
    expect(undone.body.results.map((r: Row) => r.id)).toEqual(["a"]);
    expect(stored("a").card.column).toBe("backlog");
    expect(stored("b").card.title).toBe("Edited elsewhere");
  });

  it("still takes the argument names the older tool used", async () => {
    seed(makeCard("a"));
    const { isError } = await tool("focusboard_move_cards", { moves: [{ id: "a", to: "doing" }] });
    expect(isError).toBe(false);
    expect(stored("a").card.column).toBe("doing");
  });

  it("an archived card in the list stops the whole call, and nothing moves", async () => {
    seed(makeCard("a"), makeCard("gone", { archivedAt: isoDaysAgo(2) }));
    const reply = await tool("focusboard_move_cards", {
      moves: [{ card_id: "a", column: "doing" }, { card_id: "gone", column: "doing" }],
    });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("VALIDATION");
    expect(reply.body.error.hint).toContain("focusboard_restore_cards");
    expect(stored("a").version).toBe(1);
    expect(stored("gone").version).toBe(1);
    expect(stored("gone").card.column).toBe("backlog");
  });

  it("checks the whole plan before moving anything", async () => {
    seed(makeCard("a"), makeCard("b"));
    for (const moves of [
      [{ card_id: "a", column: "doing" }, { card_id: "ghost", column: "doing" }],
      [{ card_id: "a", column: "doing" }, { card_id: "b", column: "nowhere" }],
      [{ card_id: "a", column: "doing" }, { card_id: "a", column: "done" }],
      [],
    ]) {
      const reply = await tool("focusboard_move_cards", { moves });
      expect(reply.isError, JSON.stringify(moves)).toBe(true);
    }
    expect(stored("a").version).toBe(1);
    expect(stored("b").version).toBe(1);
    expect(records()).toHaveLength(0);
  });
});

// ── Checklist ──────────────────────────────────────────────────────────────────

describe("focusboard_checklist", () => {
  const withList = () =>
    makeCard("a", {
      title: "Pack for the trip",
      checklist: [
        { id: "i1", text: "Passport", done: false },
        { id: "i2", text: "Charger", done: true },
        { id: "i3", text: "Tickets", done: false },
      ],
    });
  type Item = { id: string; text: string; done: boolean };
  const list = () => stored("a").card.checklist as Item[];

  it("adds one item or several, each with its own id, after the existing ones", async () => {
    seed(withList());
    const one = await tool("focusboard_checklist", { card_id: "a", action: "add", text: "Sun cream" });
    expect(one.isError).toBe(false);
    await tool("focusboard_checklist", { card_id: "a", action: "add", items: ["Adapter", "Book"] });
    expect(list().map((i) => i.text)).toEqual(["Passport", "Charger", "Tickets", "Sun cream", "Adapter", "Book"]);
    expect(new Set(list().map((i) => i.id)).size).toBe(6);
    expect(list().slice(3).every((i) => i.done === false)).toBe(true);
  });

  it("the same add sent twice adds the items once: the second call is recognised as a retry", async () => {
    seed(withList());
    for (const args of [
      { card_id: "a", action: "add", text: "Book room" },
      { card_id: "a", action: "add", items: ["Adapter", "Book"] },
    ]) {
      const first = await tool("focusboard_checklist", args);
      const size = list().length;
      const version = stored("a").version;
      const retry = await tool("focusboard_checklist", args);
      expect(first.body.changed).toBe(true);
      expect(retry.isError).toBe(false);
      expect(retry.body).toMatchObject({ ok: true, changed: false, deduplicated: true });
      expect(retry.body.undo_token).toMatch(/^fbu_/);
      expect(retry.body.note).toContain("allow_repeat");
      // The retry still returns the checklist, so the caller has the item ids.
      expect(retry.body.checklist).toHaveLength(size);
      expect(list()).toHaveLength(size);
      expect(stored("a").version).toBe(version);
    }
    expect(list().map((i) => i.text)).toEqual(["Passport", "Charger", "Tickets", "Book room", "Adapter", "Book"]);
  });

  it("two identical adds sent at the same moment add the item once", async () => {
    seed(withList());
    const args = { card_id: "a", action: "add", text: "Book room" };
    const replies = await Promise.all([tool("focusboard_checklist", args), tool("focusboard_checklist", args)]);
    expect(replies.every((r) => !r.isError)).toBe(true);
    expect(list().filter((i) => i.text === "Book room")).toHaveLength(1);
  });

  it("the same item added again after the retry window, or with allow_repeat, is a second item", async () => {
    seed(withList());
    const args = { card_id: "a", action: "add", text: "Spare key" };
    await tool("focusboard_checklist", args);
    const onPurpose = await tool("focusboard_checklist", { ...args, allow_repeat: true });
    expect(onPurpose.body.changed).toBe(true);
    expect(list().filter((i) => i.text === "Spare key")).toHaveLength(2);

    const row = fakeDb.table("cards")[0]!;
    row.card_json = { ...(row.card_json as Row), updatedAt: new Date(Date.now() - ADD_RETRY_WINDOW_MS - 1000).toISOString() };
    for (const r of records()) r.created_at = new Date(Date.now() - ADD_RETRY_WINDOW_MS - 1000).toISOString();
    const later = await tool("focusboard_checklist", args);
    expect(later.body.changed).toBe(true);
    expect(list().filter((i) => i.text === "Spare key")).toHaveLength(3);
  });

  it("an add is not mistaken for a retry when the list only ends with part of it, or in another order", async () => {
    seed(withList());
    await tool("focusboard_checklist", { card_id: "a", action: "add", items: ["Adapter", "Book"] });
    const partial = await tool("focusboard_checklist", { card_id: "a", action: "add", items: ["Maps", "Adapter", "Book"] });
    expect(partial.body.changed).toBe(true);
    const reordered = await tool("focusboard_checklist", { card_id: "a", action: "add", items: ["Book", "Adapter"] });
    expect(reordered.body.changed).toBe(true);
    expect(list()).toHaveLength(10);
  });

  it("ticks, unticks and removes by item id", async () => {
    seed(withList());
    await tool("focusboard_checklist", { card_id: "a", action: "tick", item_id: "i1" });
    await tool("focusboard_checklist", { card_id: "a", action: "untick", item_ids: ["i2"] });
    expect(list()).toEqual([
      { id: "i1", text: "Passport", done: true },
      { id: "i2", text: "Charger", done: false },
      { id: "i3", text: "Tickets", done: false },
    ]);
    await tool("focusboard_checklist", { card_id: "a", action: "remove", item_ids: ["i1", "i3"] });
    expect(list()).toEqual([{ id: "i2", text: "Charger", done: false }]);
  });

  it("names one item by its exact text, and refuses text that two items share", async () => {
    seed(makeCard("a", {
      checklist: [
        { id: "i1", text: "Tickets", done: false },
        { id: "i2", text: "Call", done: false },
        { id: "i3", text: "call ", done: false },
      ],
    }));
    await tool("focusboard_checklist", { card_id: "a", action: "tick", text: "tickets" });
    expect(list()[0]).toEqual({ id: "i1", text: "Tickets", done: true });

    const ambiguous = await tool("focusboard_checklist", { card_id: "a", action: "remove", text: "Call" });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.body.error.code).toBe("VALIDATION");
    // The hint lists the items, so the caller can pick one by id.
    expect(ambiguous.body.error.hint).toContain("i2");
    expect(list()).toHaveLength(3);
  });

  it("ticking a ticked item changes nothing", async () => {
    seed(withList());
    const reply = await tool("focusboard_checklist", { card_id: "a", action: "tick", item_id: "i2" });
    expect(reply.body).toMatchObject({ ok: true, changed: false });
    expect(stored("a").version).toBe(1);
  });

  it("an unknown item, or no item at all, is refused and the card is untouched", async () => {
    seed(withList());
    const unknown = await tool("focusboard_checklist", { card_id: "a", action: "tick", item_id: "nope" });
    expect(unknown.isError).toBe(true);
    expect(unknown.body.error.code).toBe("VALIDATION");
    const nothing = await tool("focusboard_checklist", { card_id: "a", action: "remove" });
    expect(nothing.body.error.code).toBe("VALIDATION");
    expect(stored("a").version).toBe(1);
  });

  it("undo puts a removed item back where it was", async () => {
    seed(withList());
    const before = list();
    const removed = await tool("focusboard_checklist", { card_id: "a", action: "remove", item_id: "i2" });
    expect(list()).toHaveLength(2);
    await tool("focusboard_undo", { undo_token: removed.body.undo_token });
    expect(list()).toEqual(before);
  });
});

// ── Archive and restore ────────────────────────────────────────────────────────

describe("focusboard_archive_cards and focusboard_restore_cards", () => {
  it("archives by setting archivedAt, as the web app does, and deletes nothing", async () => {
    seed(makeCard("a"), makeCard("b"), makeCard("c"));
    const { body, isError } = await tool("focusboard_archive_cards", { card_ids: ["a", "b"] });
    expect(isError).toBe(false);
    expect(body.ok).toBe(true);
    expect(fakeDb.table("cards")).toHaveLength(3);
    for (const id of ["a", "b"]) {
      expect(Number.isNaN(Date.parse(stored(id).card.archivedAt as string))).toBe(false);
      expect(stored(id).version).toBe(2);
    }
    expect("archivedAt" in stored("c").card).toBe(false);

    // Off the board, still findable.
    const active = await tool("focusboard_cards");
    expect(active.body.data.items.map((c: Row) => c.id)).toEqual(["c"]);
    const archived = await tool("focusboard_search", { status: "archived" });
    expect(archived.body.data.items.map((c: Row) => c.id).sort()).toEqual(["a", "b"]);
    expect(archived.body.data.items[0].flags).toContain("archived");
  });

  it(`refuses more than ${ARCHIVE_MAX} cards in one call and archives none of them`, async () => {
    const many = Array.from({ length: ARCHIVE_MAX + 1 }, (_, i) => makeCard(`c${i}`));
    seed(...many);
    const reply = await tool("focusboard_archive_cards", { card_ids: many.map((c) => c.id) });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("VALIDATION");
    expect(cards().some((c) => "archivedAt" in c)).toBe(false);

    const atTheCap = await tool("focusboard_archive_cards", { card_ids: many.slice(0, ARCHIVE_MAX).map((c) => c.id) });
    expect(atTheCap.isError).toBe(false);
    expect(cards().filter((c) => "archivedAt" in c)).toHaveLength(ARCHIVE_MAX);
  });

  it("an unknown id or a repeated id stops the call before anything is archived", async () => {
    seed(makeCard("a"));
    expect((await tool("focusboard_archive_cards", { card_ids: ["a", "ghost"] })).isError).toBe(true);
    expect((await tool("focusboard_archive_cards", { card_ids: ["a", "a"] })).isError).toBe(true);
    expect((await tool("focusboard_archive_cards", { card_ids: [] })).isError).toBe(true);
    expect("archivedAt" in stored("a").card).toBe(false);
  });

  it("archiving an archived card changes nothing, so a retry is safe", async () => {
    seed(makeCard("a", { archivedAt: "2026-01-01T00:00:00.000Z" }));
    const reply = await tool("focusboard_archive_cards", { card_ids: ["a"] });
    expect(reply.body).toMatchObject({ ok: true, changed: false });
    expect(stored("a").card.archivedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(stored("a").version).toBe(1);
  });

  it("an archive names the version it read: a card that changed underneath is reported stale and the others go through", async () => {
    seed(makeCard("a"), makeCard("b"));
    fakeDb.beforeRpc = (name, params) => {
      if (name === "fb_mutate_card" && params.p_card_id === "a") {
        fakeDb.beforeRpc = null;
        fakeDb.touchCard(USER_A, "a", { title: "Edited on the phone" });
      }
    };
    const { body } = await tool("focusboard_archive_cards", { card_ids: ["a", "b"] });
    expect(body.results).toEqual([
      expect.objectContaining({ id: "a", ok: false, changed: false, error: "STALE_STATE" }),
      expect.objectContaining({ id: "b", ok: true, changed: true }),
    ]);
    expect(body).toMatchObject({ archived: 1, failed: 1 });
    expect(stored("a").card.title).toBe("Edited on the phone");
    expect("archivedAt" in stored("a").card).toBe(false);
    expect(stored("a").version).toBe(2);
    expect("archivedAt" in stored("b").card).toBe(true);
  });

  it("undo of an archive puts the card back exactly, with no archivedAt key left behind", async () => {
    seed(makeCard("a", { notes: "Keep me", tags: ["tag-ops"], order: 7 }));
    const before = stored("a").card;
    const archived = await tool("focusboard_archive_cards", { card_ids: ["a"] });
    const undone = await tool("focusboard_undo", { undo_token: archived.body.undo_token });
    expect(undone.isError).toBe(false);
    expect(stored("a").card).toEqual(before);
    expect("archivedAt" in stored("a").card).toBe(false);
    expect(stored("a").version).toBe(3);
  });

  it("restore removes archivedAt, puts the card on top of its column and records the move", async () => {
    seed(
      makeCard("top", { column: "doing", order: -4 }),
      makeCard("a", { column: "doing", order: 9, archivedAt: isoDaysAgo(2) }),
      makeCard("b", { column: "doing", order: 3, archivedAt: isoDaysAgo(2) })
    );
    const { body, isError } = await tool("focusboard_restore_cards", { card_ids: ["a", "b"] });
    expect(isError).toBe(false);
    expect(body.ok).toBe(true);
    for (const id of ["a", "b"]) {
      const card = stored(id).card;
      expect("archivedAt" in card).toBe(false);
      expect(card.column).toBe("doing");
      expect((card.columnHistory as Row[]).at(-1)).toMatchObject({ from: null, to: "doing" });
      expect(stored(id).version).toBe(2);
    }
    // Above the card that was on top, and not sharing a position with each other.
    const orders = [stored("a").card.order as number, stored("b").card.order as number];
    expect(Math.max(...orders)).toBeLessThan(-4);
    expect(orders[0]).not.toBe(orders[1]);
  });

  it("restoring a completed card into a working column clears its completion; into a done column keeps it", async () => {
    seed(
      makeCard("a", { column: "done", completedAt: isoDaysAgo(3), archivedAt: isoDaysAgo(2) }),
      makeCard("b", { column: "done", completedAt: isoDaysAgo(3), archivedAt: isoDaysAgo(2) })
    );
    await tool("focusboard_restore_cards", { card_ids: ["a"], column: "Doing" });
    expect(stored("a").card.column).toBe("doing");
    expect("completedAt" in stored("a").card).toBe(false);
    await tool("focusboard_restore_cards", { card_ids: ["b"] });
    expect(stored("b").card.column).toBe("done");
    expect(typeof stored("b").card.completedAt).toBe("string");
  });

  it("a card whose column was removed needs a column to restore into", async () => {
    seed(makeCard("a", { column: "gone", archivedAt: isoDaysAgo(2) }));
    const reply = await tool("focusboard_restore_cards", { card_ids: ["a"] });
    expect(reply.isError).toBe(true);
    expect("archivedAt" in stored("a").card).toBe(true);
    await tool("focusboard_restore_cards", { card_ids: ["a"], column: "backlog" });
    expect(stored("a").card.column).toBe("backlog");
    expect("archivedAt" in stored("a").card).toBe(false);
  });

  it("restoring a card that is not archived changes nothing", async () => {
    seed(makeCard("a"));
    const reply = await tool("focusboard_restore_cards", { card_ids: ["a"] });
    expect(reply.body).toMatchObject({ ok: true, changed: false });
    expect(stored("a").version).toBe(1);
  });

  it("a restore that loses a race with another device fails for that card and overwrites nothing", async () => {
    seed(makeCard("a", { archivedAt: isoDaysAgo(2) }));
    fakeDb.beforeUpdate = (table) => {
      if (table === "cards") {
        fakeDb.beforeUpdate = null;
        fakeDb.touchCard(USER_A, "a", { title: "Edited in the archive view" });
      }
    };
    const reply = await tool("focusboard_restore_cards", { card_ids: ["a"] });
    expect(reply.body.results[0]).toMatchObject({ ok: false, error: "STALE_STATE" });
    expect(stored("a").card.title).toBe("Edited in the archive view");
    expect("archivedAt" in stored("a").card).toBe(true);
  });
});

// ── Undo ───────────────────────────────────────────────────────────────────────

describe("focusboard_undo", () => {
  it("puts a moved card back exactly as it was", async () => {
    seed(makeCard("a", { notes: "Untouched", order: 3 }));
    const before = stored("a").card;
    const moved = await tool("focusboard_complete_card", { card_id: "a" });
    expect(stored("a").card.column).toBe("done");

    const { body, isError } = await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    expect(isError).toBe(false);
    expect(body).toMatchObject({ ok: true, status: "undone" });
    // Same values. Not the same text: the database reorders the keys.
    expect(stored("a").card).toEqual(before);
    expect("completedAt" in stored("a").card).toBe(false);
    expect(stored("a").version).toBe(3);
  });

  it("undoes an update, removing fields the update added and restoring the ones it cleared", async () => {
    seed(makeCard("a", { notes: "Original notes", dueDate: "2027-03-01" }));
    const before = stored("a").card;
    const updated = await tool("focusboard_update_card", { card_id: "a", notes: null, due_date: null, blocked_reason: "Stuck", title: "Renamed" });
    expect(stored("a").card.blockedReason).toBe("Stuck");
    await tool("focusboard_undo", { undo_token: updated.body.undo_token });
    expect(stored("a").card).toEqual(before);
    expect("blockedReason" in stored("a").card).toBe(false);
  });

  it("refuses cleanly when the card has changed since, and leaves that change alone", async () => {
    seed(makeCard("a"));
    const moved = await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    fakeDb.touchCard(USER_A, "a", { title: "Edited after the move" });
    const versionBefore = stored("a").version;

    const reply = await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    expect(reply.isError).toBe(true);
    expect(reply.body.ok).toBe(false);
    expect(reply.body.error.code).toBe("STALE_STATE");
    expect(reply.body.error.hint).toBeTruthy();
    expect(reply.body.results[0]).toMatchObject({ id: "a", ok: false });
    expect(stored("a").card).toMatchObject({ column: "doing", title: "Edited after the move" });
    expect(stored("a").version).toBe(versionBefore);
  });

  it("a second undo of the same token changes nothing", async () => {
    seed(makeCard("a"));
    const moved = await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    // Move it again by hand; a replayed undo must not drag it back a second time.
    await tool("focusboard_move_card", { card_id: "a", column: "blocked" });
    const version = stored("a").version;

    const again = await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    expect(again.isError).toBe(false);
    expect(again.body.status).toBe("already_undone");
    expect(stored("a").card.column).toBe("blocked");
    expect(stored("a").version).toBe(version);
  });

  it("two undos sent at once restore the card once", async () => {
    seed(makeCard("a"));
    const moved = await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    const replies = await Promise.all([
      tool("focusboard_undo", { undo_token: moved.body.undo_token }),
      tool("focusboard_undo", { undo_token: moved.body.undo_token }),
    ]);
    expect(replies.every((r) => !r.isError)).toBe(true);
    expect(stored("a").card.column).toBe("backlog");
    expect(stored("a").version).toBe(3);
  });

  it("undoing an add archives the new card; it does not delete it", async () => {
    seed();
    const added = await tool("focusboard_add_card", { title: "Added by mistake" });
    const { isError } = await tool("focusboard_undo", { undo_token: added.body.undo_token });
    expect(isError).toBe(false);
    expect(fakeDb.table("cards")).toHaveLength(1);
    expect(typeof stored(added.body.card.id).card.archivedAt).toBe("string");
    expect((await tool("focusboard_cards")).body.data.total).toBe(0);
  });

  it("undoing an add is refused once the new card has been worked on", async () => {
    seed();
    const added = await tool("focusboard_add_card", { title: "Kept after all" });
    await tool("focusboard_update_card", { card_id: added.body.card.id, append_notes: "Started on this." });
    const reply = await tool("focusboard_undo", { undo_token: added.body.undo_token });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("STALE_STATE");
    expect("archivedAt" in stored(added.body.card.id).card).toBe(false);
  });

  it("an undo cut short by a failure can be finished with the same token", async () => {
    seed(makeCard("a"), makeCard("b"));
    const moved = await tool("focusboard_move_cards", {
      moves: [{ card_id: "a", column: "doing" }, { card_id: "b", column: "doing" }],
    });
    fakeDb.failNext.add("cards:update");
    const first = await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    expect(first.isError).toBe(true);
    expect(first.body.status).toBe("incomplete");
    expect([stored("a").card.column, stored("b").card.column].sort()).toEqual(["backlog", "doing"]);

    const second = await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    expect(second.isError).toBe(false);
    expect(second.body.status).toBe("undone");
    expect(stored("a").card.column).toBe("backlog");
    expect(stored("b").card.column).toBe("backlog");
    // The card restored in the first pass was recognised, not written again.
    expect(stored("a").version).toBe(3);
    expect(stored("b").version).toBe(3);
  });

  it("recognises a card that is already back even though the stored JSON has its keys in another order", async () => {
    seed(makeCard("a", { notes: "n", tags: ["tag-ops"], links: [{ id: "l", url: "https://example.com", label: "x" }] }));
    const moved = await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    // The undo works but the record cannot be marked as used.
    fakeDb.failNext.add("mcp_confirmations:update");
    await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    expect(stored("a").version).toBe(3);

    // Give the saved copy the opposite key order to the stored card, at every depth.
    const reversed = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reversed)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(Object.entries(value as Row).reverse().map(([k, v]) => [k, reversed(v)]))
          : value;
    const saved = records()[0]!.args as { cards: { before: Row }[] };
    saved.cards[0]!.before = reversed(saved.cards[0]!.before) as Row;
    expect(JSON.stringify(saved.cards[0]!.before)).not.toBe(JSON.stringify(stored("a").card));

    const again = await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    expect(again.isError).toBe(false);
    expect(stored("a").card.column).toBe("backlog");
    expect(stored("a").version).toBe(3);
  });

  it("rejects a token that is not an undo token, is unknown, is too old, or belongs to someone else", async () => {
    seed(makeCard("a"));
    fakeDb.seedBoard(USER_B, boardState(), []);
    const moved = await tool("focusboard_move_card", { card_id: "a", column: "doing" });

    expect((await tool("focusboard_undo", { undo_token: moved.body.confirm_token })).isError).toBe(true);
    expect((await tool("focusboard_undo", { undo_token: "not-a-token" })).isError).toBe(true);
    expect((await tool("focusboard_undo", { undo_token: "fbu_unknown" })).isError).toBe(true);

    const asOther = await callTool(app, signIn(USER_B), "focusboard_undo", { undo_token: moved.body.undo_token });
    expect(asOther.isError).toBe(true);
    expect(stored("a").card.column).toBe("doing");

    auth = signIn(USER_A);
    records()[0]!.expires_at = new Date(Date.now() - 1000).toISOString();
    const expired = await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    expect(expired.isError).toBe(true);
    expect(stored("a").card.column).toBe("doing");
    expect(stored("a").version).toBe(2);
  });
});

// ── Confirm ────────────────────────────────────────────────────────────────────

describe("focusboard_confirm", () => {
  it("does not acknowledge another user's token", async () => {
    seed();
    fakeDb.seedBoard(USER_B, boardState(), []);
    const added = await tool("focusboard_add_card", { title: "Mine alone" });
    const reply = await callTool(app, signIn(USER_B), "focusboard_confirm", { confirm_token: added.body.confirm_token });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("CONFIRM_NOT_FOUND");
    expect(JSON.stringify(reply.body)).not.toContain("Mine alone");
  });

  it("says when the confirmed change has since been undone", async () => {
    seed(makeCard("a"));
    const moved = await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    const reply = await tool("focusboard_confirm", { confirm_token: moved.body.confirm_token });
    expect(reply.body.data).toMatchObject({ status: "already_applied", undone: true });
    expect(stored("a").card.column).toBe("backlog");
  });

  it("still runs a proposal made the old way, once", async () => {
    seed();
    // A pending row as POST /api/confirmations writes it (the CLI still does).
    const legacy = "legacy-proposal-1";
    fakeDb.seed("mcp_confirmations", [{
      id: "legacy-row", user_id: USER_A, token_hash: sha(legacy), tool: "add_card", args: { title: "Proposed earlier" },
      preview: 'Add card "Proposed earlier"', created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(), used_at: null,
    }]);
    const first = await tool("focusboard_confirm", { confirm_token: legacy });
    expect(first.isError).toBe(false);
    expect(first.body.data.card.title).toBe("Proposed earlier");
    expect(cards()).toHaveLength(1);

    const replay = await tool("focusboard_confirm", { confirm_token: legacy });
    expect(replay.isError).toBe(true);
    expect(cards()).toHaveLength(1);
  });

  it("an old proposal for a card that has since gone answers NOT_FOUND, not a server error", async () => {
    seed();
    const legacy = "legacy-proposal-2";
    fakeDb.seed("mcp_confirmations", [{
      id: "legacy-row-2", user_id: USER_A, token_hash: sha(legacy), tool: "move_card",
      args: { card_id: "no-longer-here", column: "doing" }, preview: "Move a card",
      created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 60_000).toISOString(), used_at: null,
    }]);
    const reply = await tool("focusboard_confirm", { confirm_token: legacy });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("NOT_FOUND");
    expect(reply.body.error.message).toContain("no-longer-here");
    expect(reply.body.error.hint).toBeTruthy();
  });

  it("the REST confirm route cannot claim or re-run a write made here", async () => {
    seed();
    const added = await tool("focusboard_add_card", { title: "Only once" });
    const issued: string[] = [added.body.confirm_token, added.body.undo_token, added.body.undo_token.slice(4)];
    for (const value of issued) {
      const res = await app.request("/api/confirmations/confirm", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: auth },
        body: JSON.stringify({ confirm_token: value }),
      });
      expect(res.status).toBe(404);
    }
    expect(cards()).toHaveLength(1);
    expect(records()[0]!.used_at).toBeNull();
  });

  it("an unknown token is CONFIRM_NOT_FOUND", async () => {
    seed();
    const reply = await tool("focusboard_confirm", { confirm_token: "fbc_never-issued" });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("CONFIRM_NOT_FOUND");
    expect(reply.body.error.hint).toBeTruthy();
  });
});

// ── Housekeeping and isolation ─────────────────────────────────────────────────

describe("write records", () => {
  it("never store the token itself, and old expired rows are cleared for this user only", async () => {
    seed(makeCard("a"));
    const longAgo = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const row = (id: string, user: string, hash: string, expires: string) => ({
      id, user_id: user, token_hash: hash, tool: "applied:move_card", args: {}, preview: "p",
      created_at: longAgo, expires_at: expires, used_at: null,
    });
    fakeDb.seed("mcp_confirmations", [
      row("old-a", USER_A, "h1", longAgo),
      row("old-b", USER_B, "h2", longAgo),
      row("live-a", USER_A, "h3", new Date(Date.now() + 60_000).toISOString()),
    ]);
    const moved = await tool("focusboard_move_card", { card_id: "a", column: "doing" });

    const ids = records().map((r) => r.id);
    expect(ids).not.toContain("old-a");
    expect(ids).toContain("old-b");
    expect(ids).toContain("live-a");

    const tail = (moved.body.undo_token as string).slice(4);
    expect(moved.body.confirm_token).toBe(`fbc_${tail}`);
    expect(JSON.stringify(records())).not.toContain(tail);
    const mine = records().find((r) => !["old-b", "live-a"].includes(r.id as string))!;
    expect(mine.user_id).toBe(USER_A);
    expect(mine.tool).toMatch(/^applied:move_card:[0-9a-f]{32}$/);
    expect(mine.token_hash).toBe(`w:${sha(tail)}`);
    expect(Date.parse(mine.expires_at as string)).toBeGreaterThan(Date.now() + (UNDO_TTL_SECONDS - 60) * 1000);
  });

  it("one user cannot change another user's card by its id", async () => {
    seed(makeCard("a"));
    fakeDb.seedBoard(USER_B, boardState(), [makeCard("b")]);
    const other = signIn(USER_B);
    for (const [name, args] of [
      ["focusboard_move_card", { card_id: "a", column: "doing" }],
      ["focusboard_complete_card", { card_id: "a" }],
      ["focusboard_update_card", { card_id: "a", title: "Taken over" }],
      ["focusboard_checklist", { card_id: "a", action: "add", text: "x" }],
      ["focusboard_archive_cards", { card_ids: ["a"] }],
      ["focusboard_restore_cards", { card_ids: ["a"] }],
      ["focusboard_move_cards", { moves: [{ card_id: "a", column: "doing" }] }],
    ] as const) {
      const reply = await callTool(app, other, name, args);
      expect(reply.isError, name).toBe(true);
      expect(reply.body.error.code, name).toBe("NOT_FOUND");
    }
    expect(stored("a").version).toBe(1);
    expect(stored("a").card.title).toBe("Card a");
  });

  it("when two accounts hold a card with the same id, each account's writes and undos reach only its own", async () => {
    // Card ids are unique per user, not across users.
    seed(
      makeCard("shared", { title: "Mine", notes: "Private to A", checklist: [{ id: "i1", text: "Step", done: false }] }),
      makeCard("twin", { title: "Mine, archived", archivedAt: isoDaysAgo(2) })
    );
    fakeDb.seedBoard(USER_B, boardState(), [
      makeCard("shared", { title: "Theirs", notes: "Private to B" }),
      makeCard("twin", { title: "Theirs, archived", archivedAt: isoDaysAgo(2) }),
    ]);
    const theirs = JSON.stringify(stored("shared", USER_B));
    const theirTwin = JSON.stringify(stored("twin", USER_B));

    // Both twins are at version 1, so only the user filter keeps a restore
    // (a whole-row replace behind a version check) off the other account's row.
    const restored = await tool("focusboard_restore_cards", { card_ids: ["twin"] });
    expect(restored.body.changed).toBe(true);
    expect("archivedAt" in stored("twin").card).toBe(false);
    expect(JSON.stringify(stored("twin", USER_B))).toBe(theirTwin);

    const tokens: string[] = [];
    for (const [name, args] of [
      ["focusboard_move_card", { card_id: "shared", column: "doing" }],
      ["focusboard_update_card", { card_id: "shared", title: "Mine, renamed", append_notes: "More." }],
      ["focusboard_checklist", { card_id: "shared", action: "tick", item_id: "i1" }],
      ["focusboard_move_cards", { moves: [{ card_id: "shared", column: "blocked" }] }],
      ["focusboard_archive_cards", { card_ids: ["shared"] }],
      ["focusboard_restore_cards", { card_ids: ["shared"] }],
      ["focusboard_complete_card", { card_id: "shared" }],
    ] as const) {
      const reply = await tool(name, args);
      expect(reply.isError, name).toBe(false);
      expect(reply.body.changed, name).toBe(true);
      tokens.push(reply.body.undo_token);
      expect(JSON.stringify(stored("shared", USER_B)), name).toBe(theirs);
    }
    expect(stored("shared").version).toBe(8);

    // Undo reads and rewrites one card by id, so it is the path most exposed here.
    const undone = await tool("focusboard_undo", { undo_token: tokens.at(-1)! });
    expect(undone.isError).toBe(false);
    expect(stored("shared").card.column).toBe("blocked");
    expect(JSON.stringify(stored("shared", USER_B))).toBe(theirs);

    // And B, signed in, sees and changes only B's card.
    const other = signIn(USER_B);
    const read = await callTool(app, other, "focusboard_get_card", { card_id: "shared" });
    expect(read.body.data.card).toMatchObject({ title: "Theirs", notes: "Private to B" });
    await callTool(app, other, "focusboard_update_card", { card_id: "shared", title: "Theirs, renamed" });
    expect(stored("shared").card.title).toBe("Mine, renamed");
    expect(stored("shared", USER_B).card.title).toBe("Theirs, renamed");
  });

  it("an add that repeats is matched against the caller's own cards only", async () => {
    seed();
    fakeDb.seedBoard(USER_B, boardState(), []);
    const args = { title: "Same wording, two people" };
    const a = await tool("focusboard_add_card", args);
    const b = await callTool(app, signIn(USER_B), "focusboard_add_card", args);
    expect(b.body.changed).toBe(true);
    expect(b.body.card.id).not.toBe(a.body.card.id);
    expect(cards(USER_A)).toHaveLength(1);
    expect(cards(USER_B)).toHaveLength(1);
  });

  it("an undo record that is already closed is not rewritten by a second undo finishing late", async () => {
    const { markRecordUndone } = await import("./mcp-store.js");
    const first = { summary: "first outcome" };
    fakeDb.seed("mcp_confirmations", [{
      id: "rec-1", user_id: USER_A, token_hash: "w:abc", tool: "applied:move_card",
      args: { v: 1, op: "move_card", cards: [], reply: {}, undone: first },
      preview: "p", expires_at: new Date(Date.now() + 60_000).toISOString(), used_at: "2027-01-01T00:00:00.000Z",
    }]);
    const marked = await markRecordUndone(USER_A, "rec-1", { v: 1, op: "move_card", cards: [], reply: {} }, { summary: "second outcome" });
    expect(marked).toBe(false);
    const row = records().find((r) => r.id === "rec-1")!;
    expect((row.args as Row).undone).toEqual(first);
    expect(row.used_at).toBe("2027-01-01T00:00:00.000Z");
  });
});

// ── Completions and the reviews ────────────────────────────────────────────────

describe("a card completed through MCP shows up in the reviews", () => {
  // Midweek, midday: "today" and "this week" cannot roll over during a test.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-03-10T12:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is counted in the week and the daily shutdown with no browser tab open to record it", async () => {
    seed(makeCard("a", { title: "Send the proposal", column: "doing" }));
    // No metrics row at all: the browser has recorded nothing.
    await tool("focusboard_complete_card", { card_id: "a" });

    const week = await tool("focusboard_week");
    expect(week.body.data.completedCount).toBe(1);
    expect(JSON.stringify(week.body.data.completedThisWeek)).toContain("Send the proposal");

    const shutdown = await tool("focusboard_shutdown");
    expect(shutdown.body.data.completedCount).toBe(1);

    // The CLI reads the same reviews through the REST routes.
    for (const [path, key] of [["/api/review/weekly", "completedThisWeek"], ["/api/review/daily", "completedToday"]] as const) {
      const res = await app.request(path, { headers: { authorization: auth } });
      const body = (await res.json()) as { data: Record<string, { cardId: string }[]> };
      expect(body.data[key]!.map((c) => c.cardId), path).toEqual(["a"]);
    }
  });

  it.each([
    ["focusboard_move_card", { card_id: "a", column: "done" }],
    ["focusboard_move_card, by column title", { card_id: "a", column: "Done" }],
    ["focusboard_move_cards", { moves: [{ card_id: "a", column: "done" }] }],
  ] as const)("a card moved into the done column with %s is stamped and counted, like a completed one", async (label, args) => {
    seed(makeCard("a", { title: "File the return", column: "doing" }));
    const reply = await tool(label.split(",")[0]!, args);
    expect(reply.isError).toBe(false);
    expect(stored("a").card.column).toBe("done");
    expect(stored("a").card.completedAt).toBe("2027-03-10T12:00:00.000Z");

    const week = await tool("focusboard_week");
    expect(week.body.data.completedCount).toBe(1);
    expect((await tool("focusboard_shutdown")).body.data.completedCount).toBe(1);
  });

  it("a move between two working columns stamps no completion", async () => {
    seed(makeCard("a", { column: "backlog" }), makeCard("b", { column: "backlog" }));
    await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    await tool("focusboard_move_cards", { moves: [{ card_id: "b", column: "doing" }] });
    expect([stored("a").card.column, stored("b").card.column]).toEqual(["doing", "doing"]);
    expect("completedAt" in stored("a").card).toBe(false);
    expect("completedAt" in stored("b").card).toBe(false);
    expect((await tool("focusboard_week")).body.data.completedCount).toBe(0);
  });

  it("is counted once when the browser did record it", async () => {
    seed(makeCard("a", { column: "doing" }));
    await tool("focusboard_complete_card", { card_id: "a" });
    const card = stored("a").card;
    fakeDb.seed("metrics", [{
      user_id: USER_A,
      metrics: {
        completedCards: [{ cardId: "a", title: card.title, createdAt: card.createdAt, completedAt: card.completedAt, leadTimeMs: 1, cycleTimeMs: 1 }],
        dailySnapshots: [], wipViolations: 0, currentStreak: 0, longestStreak: 0,
      },
    }]);
    expect((await tool("focusboard_week")).body.data.completedCount).toBe(1);
  });

  it("stops counting when the completion is undone", async () => {
    seed(makeCard("a", { column: "doing" }));
    const done = await tool("focusboard_complete_card", { card_id: "a" });
    await tool("focusboard_undo", { undo_token: done.body.undo_token });
    expect((await tool("focusboard_week")).body.data.completedCount).toBe(0);
  });
});
