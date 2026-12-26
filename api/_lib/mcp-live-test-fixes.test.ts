/**
 * Regression tests for faults found when the hosted MCP server was run against
 * a real database and a real MCP client, and by the reviews of that change.
 * Each test states the call that went wrong and what it must do now.
 *
 * All card and capture text here is invented.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { app } from "./hono-app.js";
import { fakeDb } from "./testing/fake-supabase.js";
import {
  USER_A,
  bigBoardCards,
  boardState,
  callTool,
  makeCard,
  resetHarness,
  rpc,
  signIn,
  type ToolReply,
} from "./testing/mcp-harness.js";
import { RETRY_WINDOW_MS, addCard } from "./mcp-writes.js";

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

type Row = Record<string, unknown>;
type Item = { id: string; column: string };
const TODO = "todo-col-7f3a";
let auth = "";
const tool = (name: string, args: unknown = {}) => callTool(app, auth, name, args);
const stored = (id: string) => fakeDb.cardRow(USER_A, id)!;

beforeEach(() => {
  resetHarness();
  auth = signIn(USER_A);
});

afterEach(() => {
  expect(fakeDb.log.filter((entry) => entry.table === "cards" && entry.op === "delete")).toEqual([]);
});

/** Cards in play right now, straight from the table. */
function inPlay(): string[] {
  return fakeDb
    .cardsOf(USER_A)
    .filter((c) => !c.archivedAt && c.column !== "done")
    .map((c) => c.id as string);
}

// ── Paging while the board changes ─────────────────────────────────────────────

describe("paging through a list while changing the cards just listed", () => {
  beforeEach(() => {
    fakeDb.seedBoard(USER_A, boardState(), bigBoardCards());
  });

  /** Read every page, calling `between` with each page's rows before asking for the next. */
  async function walk(
    name: string,
    args: Row,
    between: (rows: Item[], pageNumber: number) => Promise<void>
  ): Promise<string[]> {
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pageNumber = 1; pageNumber <= 100; pageNumber += 1) {
      const page: ToolReply = await tool(name, { ...args, ...(cursor ? { cursor } : {}) });
      expect(page.isError).toBe(false);
      const rows = page.body.data.items as Item[];
      seen.push(...rows.map((r) => r.id));
      cursor = page.body.data.next_cursor ?? undefined;
      if (!cursor) return seen;
      await between(rows, pageNumber);
    }
    throw new Error("paging did not end");
  }

  it("archiving each page as it is read still reaches every card", async () => {
    const before = (await tool("focusboard_search", { column: "backlog", limit: 200 })).body.data.total as number;
    expect(before).toBeGreaterThan(30);

    const seen = await walk("focusboard_search", { column: "backlog", limit: 10 }, async (rows) => {
      const archived = await tool("focusboard_archive_cards", { card_ids: rows.map((r) => r.id) });
      expect(archived.isError).toBe(false);
      expect(archived.body.archived).toBe(rows.length);
    });

    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(before);
  });

  it("moving the last card of a page to a later column does not end the list early", async () => {
    const all = inPlay();
    const seen = await walk("focusboard_cards", { limit: 20 }, async (rows, pageNumber) => {
      if (pageNumber !== 1) return;
      const moved = await tool("focusboard_move_card", { card_id: rows.at(-1)!.id, column: "blocked" });
      expect(moved.body.changed).toBe(true);
    });
    // Every card is listed. The one that was moved is listed again where it now sits.
    expect(new Set(seen)).toEqual(new Set(all));
    expect(seen.length).toBeLessThanOrEqual(all.length + 1);
  });

  it("archiving only the last card of a page skips nothing", async () => {
    const all = inPlay();
    const seen = await walk("focusboard_cards", { limit: 20 }, async (rows, pageNumber) => {
      if (pageNumber !== 1) return;
      const archived = await tool("focusboard_archive_cards", { card_ids: [rows.at(-1)!.id] });
      expect(archived.body.archived).toBe(1);
    });
    expect(seen).toHaveLength(all.length);
    expect(new Set(seen)).toEqual(new Set(all));
  });

  it("moving the last card of a later page back to the first column repeats nothing", async () => {
    const all = inPlay();
    let moves = 0;
    const seen = await walk("focusboard_cards", { limit: 20 }, async (rows, pageNumber) => {
      if (pageNumber !== 7) return;
      const moved = await tool("focusboard_move_card", { card_id: rows.at(-1)!.id, column: "backlog" });
      expect(moved.body.changed).toBe(true);
      moves += 1;
    });
    expect(moves).toBe(1);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(all.length);
  });

  it("removing the column the last card was in still reaches the columns after it", async () => {
    // Page to a card in To Do, then remove To Do as the web app does: its cards
    // go to another column and the columns left are numbered again.
    let removed = false;
    const later = fakeDb
      .cardsOf(USER_A)
      .filter((c) => !c.archivedAt && (c.column === "doing" || c.column === "blocked"))
      .map((c) => c.id as string);
    expect(later.length).toBeGreaterThan(20);
    const seen = await walk("focusboard_cards", { limit: 20 }, async (rows) => {
      if (removed || rows.at(-1)!.column !== TODO) return;
      removed = true;
      for (const c of fakeDb.cardsOf(USER_A)) {
        if (c.column === TODO) fakeDb.touchCard(USER_A, c.id as string, { column: "backlog" });
      }
      const state = fakeDb.table("app_state")[0]!.state as { columns: { id: string; order: number }[] };
      state.columns = state.columns.filter((c) => c.id !== TODO).map((c, order) => ({ ...c, order }));
    });
    expect(removed).toBe(true);
    for (const id of later) expect(seen.filter((x) => x === id)).toHaveLength(1);
  });

  it("holds for every sort", async () => {
    for (const sort of ["board", "due", "touched", "newest"]) {
      resetHarness();
      auth = signIn(USER_A);
      fakeDb.seedBoard(USER_A, boardState(), bigBoardCards());
      const all = inPlay();
      const seen = await walk("focusboard_search", { sort, limit: 25 }, async (rows, pageNumber) => {
        if (pageNumber > 2) return;
        const archived = await tool("focusboard_archive_cards", { card_ids: [rows[0]!.id, rows.at(-1)!.id] });
        expect(archived.body.archived, sort).toBe(2);
      });
      expect(new Set(seen).size, sort).toBe(seen.length);
      expect(seen, sort).toHaveLength(all.length);
      expect(new Set(seen), sort).toEqual(new Set(all));
    }
  });
});

// ── A board with more rows than the database returns in one reply ──────────────

describe("a board with more card rows than one database reply holds", () => {
  it("reads every row, so cards in play are counted, found and can be moved", async () => {
    // The database API cuts a reply at its row limit and says nothing. Old
    // archived rows come first here, as they do on a board that has been used for years.
    fakeDb.maxRows = 100;
    const archived = Array.from({ length: 250 }, (_, i) =>
      makeCard(`old-${String(i).padStart(4, "0")}`, { archivedAt: new Date(Date.now() - 86_400_000).toISOString() })
    );
    const live = Array.from({ length: 30 }, (_, i) => makeCard(`live-${String(i).padStart(4, "0")}`, { order: i }));
    fakeDb.seedBoard(USER_A, boardState(), [...archived, ...live]);

    expect((await tool("focusboard_cards", { limit: 200 })).body.data.total).toBe(30);
    expect((await tool("focusboard_search", { status: "all", limit: 1 })).body.data.total).toBe(280);
    const one = await tool("focusboard_get_card", { card_id: "live-0029" });
    expect(one.isError).toBe(false);
    const moved = await tool("focusboard_move_card", { card_id: "live-0029", column: "doing" });
    expect(moved.isError).toBe(false);
    expect(stored("live-0029").card.column).toBe("doing");
  });

  it("asks once when the board fits in one reply", async () => {
    fakeDb.maxRows = 100;
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a"), makeCard("b")]);
    fakeDb.log = [];
    expect((await tool("focusboard_cards")).body.data.total).toBe(2);
    expect(fakeDb.log.filter((e) => e.table === "cards" && e.op === "select")).toHaveLength(1);
  });
});

// ── Two tags with one name ─────────────────────────────────────────────────────

describe("tags that share a name", () => {
  const TAGS = [
    { id: "high", name: "High", color: "#1", categoryId: "priority" },
    { id: "medium", name: "Medium", color: "#2", categoryId: "priority" },
    { id: "medium-effort", name: "Medium", color: "#3", categoryId: "effort" },
  ];
  const CATEGORIES = [
    { id: "priority", name: "Priority", order: 1 },
    { id: "effort", name: "Effort", order: 2 },
  ];
  /** Start the test's board again with these tags and one card. */
  const board = (tags: typeof TAGS, card: Record<string, unknown> = {}) => {
    fakeDb.tables.app_state = [];
    fakeDb.tables.cards = [];
    fakeDb.seedBoard(USER_A, boardState({ tags, tagCategories: CATEGORIES }), [makeCard("a", card)]);
  };
  beforeEach(() => board(TAGS));

  it("a name two tags share is refused, and the hint gives the id of each", async () => {
    const reply = await tool("focusboard_add_card", { title: "Pick a priority", tags: ["Medium"] });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("VALIDATION");
    expect(reply.body.error.hint).toContain("medium (Priority)");
    expect(reply.body.error.hint).toContain("medium-effort (Effort)");
    expect(fakeDb.cardsOf(USER_A)).toHaveLength(1);
  });

  it("a tag id picks exactly that tag", async () => {
    const priority = await tool("focusboard_add_card", { title: "Priority one", tags: ["id:medium"] });
    expect(priority.isError).toBe(false);
    expect(stored(priority.body.card.id).card.tags).toEqual(["medium"]);
    const effort = await tool("focusboard_update_card", { card_id: "a", tags: ["medium-effort", "High"] });
    expect(effort.isError).toBe(false);
    expect(stored("a").card.tags).toEqual(["medium-effort", "high"]);
  });

  it("the REST route refuses the shared name too, and takes an id", async () => {
    const post = (tags: string[]) =>
      app.request("/api/cards", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: auth },
        body: JSON.stringify({ title: "From the API", tags }),
      });
    const refused = await post(["Medium"]);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain("medium-effort");
    const taken = await post(["id:medium"]);
    expect(taken.status).toBeLessThan(300);
    expect(fakeDb.cardsOf(USER_A).find((c) => c.title === "From the API")!.tags).toEqual(["medium"]);
  });

  it.each(["medium", "Medium", "MEDIUM", " mEdIuM "])("letter case does not pick a tag: %j is refused", async (name) => {
    const calls = [
      await tool("focusboard_add_card", { title: "Pick one", tags: [name] }),
      await tool("focusboard_update_card", { card_id: "a", tags: [name] }),
      await tool("focusboard_update_card", { card_id: "a", add_tags: [name] }),
      await tool("focusboard_search", { tag: name }),
    ];
    for (const reply of calls) {
      expect(reply.isError).toBe(true);
      expect(reply.body.error.hint).toContain("id:medium (Priority), id:medium-effort (Effort)");
    }
    expect(fakeDb.cardsOf(USER_A)).toHaveLength(1);
    expect(stored("a").card.tags ?? []).toEqual([]);
  });

  it("the REST routes refuse the shared name in any letter case and name both options", async () => {
    const send = (path: string, method: string, body: unknown) =>
      app.request(path, {
        method,
        headers: { "content-type": "application/json", authorization: auth },
        body: JSON.stringify(body),
      });
    for (const name of ["medium", "Medium", "MEDIUM"]) {
      for (const res of [
        await send("/api/cards", "POST", { title: "From the API", tags: [name] }),
        await send("/api/cards/a", "PATCH", { version: 1, tags: [name] }),
      ]) {
        expect(res.status).toBe(400);
        expect(JSON.stringify(await res.json())).toContain("id:medium (Priority), id:medium-effort (Effort)");
      }
    }
    expect(fakeDb.cardsOf(USER_A)).toHaveLength(1);
  });

  it("each option in the hint works as written, for writes and for search", async () => {
    for (const id of ["medium", "medium-effort"]) {
      const added = await tool("focusboard_add_card", { title: `Tagged ${id}`, tags: [`id:${id}`] });
      expect(stored(added.body.card.id).card.tags).toEqual([id]);
      const found = await tool("focusboard_search", { tag: `id:${id}` });
      expect(found.body.data.items.map((row: { id: string }) => row.id)).toEqual([added.body.card.id]);
    }
  });

  it("an id that is another tag's name means the tag with that name, in any letter case", async () => {
    const tags = [
      { id: "low", name: "Someday", color: "#1", categoryId: "priority" },
      { id: "t-9", name: "Low", color: "#2", categoryId: "priority" },
    ];
    board(tags);
    for (const name of ["low", "Low"]) {
      const reply = await tool("focusboard_add_card", { title: `Tagged ${name}`, tags: [name] });
      expect(stored(reply.body.card.id).card.tags).toEqual(["t-9"]);
    }
  });

  describe("remove_tags with the shared name", () => {
    const remove = async (tags: string[], extra: Record<string, unknown> = {}) => {
      board(TAGS, { tags });
      return tool("focusboard_update_card", { card_id: "a", remove_tags: ["medium"], ...extra });
    };

    it.each(["medium", "medium-effort"])("removes the one the card holds (%s), and a repeat changes nothing", async (id) => {
      const reply = await remove([id, "high"]);
      expect(reply.isError).toBe(false);
      expect(stored("a").card.tags).toEqual(["high"]);
      const again = await tool("focusboard_update_card", { card_id: "a", remove_tags: ["Medium"] });
      expect(again.isError).toBe(false);
      expect(again.body.changed).toBe(false);
      expect(stored("a").card.tags).toEqual(["high"]);
    });

    it("is refused when the card holds both", async () => {
      const reply = await remove(["medium", "medium-effort"]);
      expect(reply.isError).toBe(true);
      expect(reply.body.error.hint).toContain("id:medium (Priority), id:medium-effort (Effort)");
      expect(stored("a").card.tags).toEqual(["medium", "medium-effort"]);
    });

    it("can swap one for the other in one call", async () => {
      const reply = await remove(["medium-effort"], { add_tags: ["id:medium"] });
      expect(reply.isError).toBe(false);
      expect(stored("a").card.tags).toEqual(["medium"]);
    });

    it.each([
      ["id:medium", "medium", "medium-effort"],
      ["id:medium-effort", "medium-effort", "medium"],
    ])("the same swap sent again (add %s) changes nothing", async (add, added, removed) => {
      const swap = { add_tags: [add], remove_tags: ["Medium"] };
      board(TAGS, { tags: ["high", removed] });
      const first = await tool("focusboard_update_card", { card_id: "a", ...swap });
      expect(first.body.changed).toBe(true);
      expect(stored("a").card.tags).toEqual(["high", added]);
      const version = stored("a").version;

      const again = await tool("focusboard_update_card", { card_id: "a", ...swap });
      expect(again.isError).toBe(false);
      expect(again.body).toMatchObject({ ok: true, changed: false });
      expect(stored("a").card.tags).toEqual(["high", added]);
      expect(stored("a").version).toBe(version);
      // Its token reverses the swap the first call made.
      await tool("focusboard_undo", { undo_token: again.body.undo_token });
      expect(stored("a").card.tags).toEqual(["high", removed]);
    });

    it("a card holding both keeps the one being added and loses the other", async () => {
      const reply = await remove(["medium", "medium-effort"], { add_tags: ["id:medium"] });
      expect(reply.isError).toBe(false);
      expect(stored("a").card.tags).toEqual(["medium"]);
    });

    it.each([
      [["id:medium"], ["id:medium"]],
      [["High"], ["high"]],
    ])("adding %j and removing %j, which is one tag, is still refused", async (add, removeNames) => {
      board(TAGS, { tags: ["medium", "high"] });
      const reply = await tool("focusboard_update_card", { card_id: "a", add_tags: add, remove_tags: removeNames });
      expect(reply.body.error.code).toBe("VALIDATION");
      expect(reply.body.error.message).toContain("same tag");
      expect(stored("a").card.tags).toEqual(["medium", "high"]);
    });
  });

  it("a tag saved with a space on the end of its name is still found by name", async () => {
    board([{ id: "t-1", name: "Ops ", color: "#1", categoryId: "priority" }]);
    for (const name of ["Ops", "Ops "]) {
      const added = await tool("focusboard_add_card", { title: `Tagged ${JSON.stringify(name)}`, tags: [name] });
      expect(added.isError).toBe(false);
      expect(stored(added.body.card.id).card.tags).toEqual(["t-1"]);
      const res = await app.request("/api/cards/a", {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: auth },
        body: JSON.stringify({ version: stored("a").version, blockedReason: name, tags: [name] }),
      });
      expect(res.status).toBe(200);
      expect(stored("a").card.tags).toEqual(["t-1"]);
    }
  });

  it("the REST routes trim a tag name, and an unknown one lists the ids of tags that share a name", async () => {
    const send = (path: string, method: string, tags: string[]) =>
      app.request(path, {
        method,
        headers: { "content-type": "application/json", authorization: auth },
        body: JSON.stringify({ title: "From the API", version: 1, tags }),
      });
    for (const [path, method] of [["/api/cards", "POST"], ["/api/cards/a", "PATCH"]] as const) {
      const unknown = await send(path, method, ["ghost"]);
      expect(unknown.status).toBe(400);
      expect(JSON.stringify(await unknown.json())).toContain("High, Medium (id:medium), Medium (id:medium-effort)");
      expect((await send(path, method, ["  high "])).status).toBeLessThan(300);
    }
    expect(stored("a").card.tags).toEqual(["high"]);
    expect(fakeDb.cardsOf(USER_A).map((c) => c.tags)).toEqual([["high"], ["high"]]);
  });
});

// ── Checklist reply sizes ──────────────────────────────────────────────────────

describe("focusboard_checklist on a very long checklist", () => {
  const LONG = Array.from({ length: 200 }, (_, i) => ({
    id: `item-${String(i).padStart(3, "0")}`,
    text: `${String(i).padStart(3, "0")} ${"long checklist text ".repeat(24)}`.slice(0, 500),
    done: i % 2 === 0,
  }));
  beforeEach(() => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a", { checklist: LONG })]);
  });

  it("a tick returns the item it changed and the totals, not all 200 items", async () => {
    const reply = await tool("focusboard_checklist", { card_id: "a", action: "tick", item_id: "item-001" });
    expect(reply.isError).toBe(false);
    expect(reply.bytes).toBeLessThan(10_000);
    expect(reply.body.checklist).toEqual([{ id: "item-001", text: LONG[1]!.text, done: true }]);
    expect(reply.body.checklistTotal).toBe(200);
    expect(reply.body.progress).toBe("101/200");
    expect(reply.body.more).toContain("focusboard_get_card");
    // The write itself is whole.
    expect((stored("a").card.checklist as unknown[]).length).toBe(200);
  });

  it("a remove reports how many items went, not that nothing changed", async () => {
    const reply = await tool("focusboard_checklist", { card_id: "a", action: "remove", item_ids: ["item-001", "item-002"] });
    expect(reply.body.changed).toBe(true);
    expect(reply.body.checklistRemoved).toBe(2);
    expect(reply.body.checklistTotal).toBe(198);
  });

  it("an unknown item id gets a short hint that points at focusboard_get_card", async () => {
    const reply = await tool("focusboard_checklist", { card_id: "a", action: "tick", item_id: "nope" });
    expect(reply.isError).toBe(true);
    expect(reply.bytes).toBeLessThan(3_000);
    expect(reply.body.error.hint).toContain("focusboard_get_card");
  });

  it("the stored undo record no longer carries a second copy of the checklist", async () => {
    await tool("focusboard_checklist", { card_id: "a", action: "untick", item_id: "item-000" });
    const record = fakeDb.table("mcp_confirmations")[0]!.args as { reply: Row; cards: unknown[] };
    expect(Buffer.byteLength(JSON.stringify(record.reply), "utf8")).toBeLessThan(10_000);
    expect(record.cards).toHaveLength(1);
  });

  it("a short checklist still comes back whole", async () => {
    fakeDb.reset();
    fakeDb.seedBoard(USER_A, boardState(), [
      makeCard("b", { checklist: [{ id: "i1", text: "One", done: false }, { id: "i2", text: "Two", done: false }] }),
    ]);
    const reply = await tool("focusboard_checklist", { card_id: "b", action: "tick", item_id: "i2" });
    expect(reply.body.checklist).toEqual([{ id: "i1", text: "One", done: false }, { id: "i2", text: "Two", done: true }]);
    expect(reply.body.checklistTotal).toBeUndefined();
  });
});

// ── Retried checklist remove ───────────────────────────────────────────────────

describe("focusboard_checklist remove sent twice", () => {
  it("the second call finds the item gone and reports success with nothing changed", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [
      makeCard("a", { checklist: [{ id: "i1", text: "One", done: false }, { id: "i2", text: "Two", done: false }] }),
    ]);
    const first = await tool("focusboard_checklist", { card_id: "a", action: "remove", item_id: "i1" });
    expect(first.body.changed).toBe(true);
    const version = stored("a").version;
    const retry = await tool("focusboard_checklist", { card_id: "a", action: "remove", item_id: "i1" });
    expect(retry.isError).toBe(false);
    expect(retry.body).toMatchObject({ ok: true, changed: false });
    expect(retry.body.summary).toMatch(/already/i);
    expect(stored("a").version).toBe(version);
    expect(stored("a").card.checklist).toEqual([{ id: "i2", text: "Two", done: false }]);
    // If the first reply was lost, this token is the way to get the item back.
    await tool("focusboard_undo", { undo_token: retry.body.undo_token });
    expect((stored("a").card.checklist as { id: string }[]).map((i) => i.id)).toEqual(["i1", "i2"]);
  });

  it("tick with an unknown id is still an error", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a", { checklist: [{ id: "i1", text: "One", done: false }] })]);
    const reply = await tool("focusboard_checklist", { card_id: "a", action: "tick", item_id: "gone" });
    expect(reply.body.error.code).toBe("VALIDATION");
  });
});

// ── The same card added very many times ────────────────────────────────────────

describe("focusboard_add_card with the same details over and over", () => {
  it("still adds a card after 1,000 earlier cards with those details", async () => {
    fakeDb.seedBoard(USER_A, boardState(), []);
    // Each add is long after the one before, so none is a retry of another.
    let clock = Date.now() - 1100 * (RETRY_WINDOW_MS + 1000);
    for (let i = 0; i < 1001; i += 1) {
      clock += RETRY_WINDOW_MS + 1000;
      const reply = await addCard(USER_A, { title: "Water the plants" }, new Date(clock));
      expect(reply.changed, `add ${i}`).toBe(true);
    }
    expect(fakeDb.cardsOf(USER_A)).toHaveLength(1001);
    expect(new Set(fakeDb.cardsOf(USER_A).map((c) => c.id)).size).toBe(1001);
  }, 60_000);
});

// ── Undo that was refused ──────────────────────────────────────────────────────

describe("focusboard_undo after a refusal", () => {
  it("says refused again, not already undone, because nothing was undone", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a")]);
    const moved = await tool("focusboard_move_card", { card_id: "a", column: "doing" });
    fakeDb.touchCard(USER_A, "a", { title: "Edited after the move" });

    const first = await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    expect(first.body).toMatchObject({ ok: false, status: "refused", restored: 0 });
    const second = await tool("focusboard_undo", { undo_token: moved.body.undo_token });
    expect(second.body).toMatchObject({ ok: false, status: "refused", restored: 0 });
    expect(second.body.error.code).toBe("STALE_STATE");
    expect(stored("a").card).toMatchObject({ column: "doing", title: "Edited after the move" });
  });
});

// ── Several writes to one card at once ─────────────────────────────────────────

describe("several different writes to one card sent at the same moment", () => {
  it("all apply", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a")]);
    const replies = await Promise.all([
      tool("focusboard_move_card", { card_id: "a", column: "doing" }),
      tool("focusboard_update_card", { card_id: "a", title: "Renamed" }),
      tool("focusboard_update_card", { card_id: "a", due_date: "2031-01-02" }),
      tool("focusboard_checklist", { card_id: "a", action: "add", text: "First step" }),
    ]);
    expect(replies.map((r) => r.body.error?.code ?? "ok")).toEqual(["ok", "ok", "ok", "ok"]);
    expect(stored("a").card).toMatchObject({ column: "doing", title: "Renamed", dueDate: "2031-01-02" });
    expect((stored("a").card.checklist as unknown[]).length).toBe(1);
  });
});

// ── The inbox ──────────────────────────────────────────────────────────────────

describe("focusboard_inbox with a capture longer than one reply", () => {
  const LONG_ID = "33333333-3333-4333-8333-333333333333";
  const text = Array.from({ length: 500 }, (_, i) => `Line ${String(i).padStart(3, "0")} of a long pasted note.`).join("\n");

  beforeEach(() => {
    fakeDb.seedBoard(USER_A, boardState(), []);
    fakeDb.seed("capture_queue", [{
      id: LONG_ID, user_id: USER_A, status: "pending", source: "email", raw_content: text.slice(0, 10_000),
      raw_metadata: {}, created_at: new Date().toISOString(), snoozed_until: null, confidence: null,
      parsed_cards: null, processed_at: null, idempotency_key: null,
    }]);
  });

  it("the rest of the text can be read with capture_id and text_offset", async () => {
    const whole = text.slice(0, 10_000);
    const first = await tool("focusboard_inbox", { detail: "full" });
    const item = first.body.data.items[0];
    expect(item.raw_truncated).toBe(true);
    expect(typeof item.raw_next_offset).toBe("number");

    let read = item.raw_content as string;
    let offset: number | undefined = item.raw_next_offset;
    for (let i = 0; offset !== undefined && i < 10; i += 1) {
      const more: ToolReply = await tool("focusboard_inbox", { capture_id: LONG_ID, text_offset: offset });
      expect(more.isError).toBe(false);
      expect(more.bytes).toBeLessThan(10_000);
      const next = more.body.data.items[0];
      expect(next.id).toBe(LONG_ID);
      read += next.raw_content as string;
      offset = next.raw_next_offset;
    }
    expect(read).toBe(whole);
  });

  it("capture_id for another account's capture, or one that is not an id, is NOT_FOUND", async () => {
    const other = "44444444-4444-4444-8444-444444444444";
    fakeDb.seed("capture_queue", [{ id: other, user_id: "someone-else", status: "pending", source: "email", raw_content: "private", created_at: new Date().toISOString() }]);
    expect((await tool("focusboard_inbox", { capture_id: other })).body.error.code).toBe("NOT_FOUND");
    expect((await tool("focusboard_inbox", { capture_id: "abc" })).body.error.code).toBe("NOT_FOUND");
  });
});

describe("focusboard_snooze_capture with something that is not a capture id", () => {
  it("is NOT_FOUND, not a server error", async () => {
    fakeDb.seedBoard(USER_A, boardState(), []);
    const reply = await tool("focusboard_snooze_capture", { capture_id: "abc" });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.code).toBe("NOT_FOUND");
    expect(reply.body.error.hint).toContain("focusboard_inbox");
  });
});

describe("focusboard_capture when the look-up for an earlier copy fails", () => {
  it("saves nothing and says to try again, so a retry cannot become a second capture", async () => {
    fakeDb.seedBoard(USER_A, boardState(), []);
    fakeDb.failNext.add("capture_queue:select");
    const reply = await tool("focusboard_capture", { content: "Ring the surgery" });
    expect(reply.isError).toBe(true);
    expect(reply.body.error.hint).toMatch(/Nothing was saved/);
    expect(fakeDb.table("capture_queue")).toHaveLength(0);
    // The retry goes through.
    const retry = await tool("focusboard_capture", { content: "Ring the surgery" });
    expect(retry.isError).toBe(false);
    expect(fakeDb.table("capture_queue")).toHaveLength(1);
  });
});

// ── Protocol edges ─────────────────────────────────────────────────────────────

describe("POST /api/mcp with a body that is not one request", () => {
  it("a batch array gets a JSON-RPC error that says so, not an empty 202", async () => {
    const res = await rpc(app, [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "ping" }], auth);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { id: null; error: { code: number; message: string } };
    expect(body.error.code).toBe(-32600);
    expect(body.error.message).toMatch(/one request/i);
  });

  it("a body that is not an object gets the same error and not a crash", async () => {
    for (const body of [null, 7, "ping"]) {
      const res = await rpc(app, body, auth);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32600);
    }
  });
});

// ── The undo record is saved before the card changes ───────────────────────────

describe("when the undo record cannot be saved", () => {
  const LIST = [{ id: "i1", text: "One", done: false }];
  const card = () => makeCard("a", { notes: "The only copy of these notes.", checklist: LIST });
  const old = () => makeCard("z", { archivedAt: new Date(Date.now() - 86_400_000).toISOString() });

  it.each([
    ["focusboard_update_card", { card_id: "a", notes: "Replaced." }],
    ["focusboard_checklist", { card_id: "a", action: "remove", item_id: "i1" }],
    ["focusboard_move_card", { card_id: "a", column: "doing" }],
    ["focusboard_move_cards", { moves: [{ card_id: "a", column: "doing" }] }],
    ["focusboard_archive_cards", { card_ids: ["a"] }],
    ["focusboard_restore_cards", { card_ids: ["z"] }],
  ])("%s changes nothing, says so, and works when sent again", async (name, args) => {
    fakeDb.seedBoard(USER_A, boardState(), [card(), old()]);
    const before = [stored("a"), stored("z")];
    fakeDb.failNext.add("mcp_confirmations:insert");
    const failed = await tool(name, args);
    expect(failed.isError).toBe(true);
    expect(failed.body.error.code).toBe("INTERNAL");
    expect(failed.body.error.hint).toContain("Nothing was changed");
    expect([stored("a"), stored("z")]).toEqual(before);

    const again = await tool(name, args);
    expect(again.body.changed).toBe(true);
    expect(again.body.undo_token).toBeTruthy();
  });

  it("the card as it was is stored before the write reaches the card", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [card()]);
    const saved: unknown[] = [];
    fakeDb.beforeRpc = () => {
      saved.push(...fakeDb.table("mcp_confirmations").map((r) => (r.args as { cards: { before: Row }[] }).cards[0]!.before.notes));
    };
    await tool("focusboard_update_card", { card_id: "a", notes: "Replaced." });
    expect(saved).toEqual(["The only copy of these notes."]);
  });

  it("a write whose record cannot be completed afterwards can still be undone", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [card()]);
    fakeDb.failNext.add("mcp_confirmations:update");
    const { body } = await tool("focusboard_update_card", { card_id: "a", notes: "Replaced." });
    expect(body.changed).toBe(true);
    const confirmed = await tool("focusboard_confirm", { confirm_token: body.confirm_token });
    expect(confirmed.body.data.status).toBe("already_applied");
    const undone = await tool("focusboard_undo", { undo_token: body.undo_token });
    expect(undone.body.status).toBe("undone");
    expect(stored("a").card.notes).toBe("The only copy of these notes.");
  });

  it("a bulk write with a stale card never hands out a token that would overwrite the other device's edit", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a"), makeCard("b")]);
    fakeDb.beforeRpc = (_name, params) => {
      if (params.p_card_id === "b") fakeDb.touchCard(USER_A, "b", { title: "Edited elsewhere" });
    };
    fakeDb.failNext.add("mcp_confirmations:update");
    const { body } = await tool("focusboard_archive_cards", { card_ids: ["a", "b"] });
    expect(body.archived).toBe(1);
    expect(body.undo_token).toBeNull();
    expect(body.undo_unavailable).toBeTruthy();
    expect(stored("b").card.title).toBe("Edited elsewhere");
  });
});

// ── A retry that arrives after another write ───────────────────────────────────

describe("an addition sent again after another write to the same card", () => {
  const append = (text: string, more: Row = {}) => tool("focusboard_update_card", { card_id: "a", append_notes: text, ...more });
  const add = (text: string, more: Row = {}) => tool("focusboard_checklist", { card_id: "a", action: "add", text, ...more });
  const texts = () => (stored("a").card.checklist as { text: string }[]).map((i) => i.text);

  beforeEach(() => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a", { notes: "Start." })]);
  });

  it("append A, append B, A again: A is not added a second time", async () => {
    await append("A");
    await append("B");
    const retry = await append("A");
    expect(retry.isError).toBe(false);
    expect(retry.body).toMatchObject({ changed: false, deduplicated: true });
    expect(stored("a").card.notes).toBe("Start.\n\nA\n\nB");
    // On purpose still works.
    expect((await append("A", { allow_repeat: true })).body.changed).toBe(true);
    expect(stored("a").card.notes).toBe("Start.\n\nA\n\nB\n\nA");
  });

  it("checklist add A, add B, A again: A is not added a second time", async () => {
    await add("A");
    await add("B");
    const retry = await add("A");
    expect(retry.body).toMatchObject({ changed: false, deduplicated: true });
    expect(texts()).toEqual(["A", "B"]);
    await add("A", { allow_repeat: true });
    expect(texts()).toEqual(["A", "B", "A"]);
  });

  it("text that was undone, or that was only there before, is added", async () => {
    const first = await append("A");
    await tool("focusboard_undo", { undo_token: first.body.undo_token });
    await append("B");
    expect((await append("A")).body.changed).toBe(true);
    expect(stored("a").card.notes).toBe("Start.\n\nB\n\nA");
    // "Start." is in the notes, but no recent call put it there.
    expect((await append("Start.")).body.changed).toBe(true);
  });

  it("text that was undone is added again, even when the same words were there all along", async () => {
    await tool("focusboard_update_card", { card_id: "a", notes: "A\n\nX" });
    const first = await append("A");
    await tool("focusboard_undo", { undo_token: first.body.undo_token });
    expect(stored("a").card.notes).toBe("A\n\nX");
    expect((await append("A")).body.changed).toBe(true);
    expect(stored("a").card.notes).toBe("A\n\nX\n\nA");
  });

  it("text that has since been taken out is added again", async () => {
    await append("A");
    await tool("focusboard_update_card", { card_id: "a", notes: "Fresh." });
    expect((await append("A")).body.changed).toBe(true);
    expect(stored("a").card.notes).toBe("Fresh.\n\nA");

    await add("A");
    const id = (stored("a").card.checklist as { id: string }[])[0].id;
    await tool("focusboard_checklist", { card_id: "a", action: "remove", item_id: id });
    await add("B");
    expect((await add("A")).body.changed).toBeTruthy();
    expect(texts()).toEqual(["B", "A"]);
  });

  it("when earlier writes cannot be looked up, the call fails and adds nothing", async () => {
    await append("A");
    await append("B");
    fakeDb.failNext.add("mcp_confirmations:select");
    expect((await append("A")).isError).toBe(true);
    expect(stored("a").card.notes).toBe("Start.\n\nA\n\nB");
  });

  it("after the retry window the same text is added again", async () => {
    await append("A");
    await append("B");
    const early = new Date(Date.now() - RETRY_WINDOW_MS - 1000).toISOString();
    for (const row of fakeDb.table("mcp_confirmations")) row.created_at = early;
    expect((await append("A")).body.changed).toBe(true);
  });

  it("a call that failed is not taken for a first attempt that worked", async () => {
    await append("A");
    await tool("focusboard_update_card", { card_id: "a", notes: "Start.\n\nX\n\nB" });
    fakeDb.failNext.add("rpc:fb_mutate_card");
    expect((await append("X")).isError).toBe(true);
    expect((await append("X")).body.changed).toBe(true);
    expect(stored("a").card.notes).toBe("Start.\n\nX\n\nB\n\nX");
  });
});

// ── An addition whose words are already there ─────────────────────────────────

describe("an addition that repeats words the card already ends with", () => {
  const append = (text: string) => tool("focusboard_update_card", { card_id: "a", append_notes: text });
  const add = (text: string) => tool("focusboard_checklist", { card_id: "a", action: "add", text });

  it("is made when only some other field was just edited", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [
      makeCard("a", { notes: "Chased by phone.", checklist: [{ id: "i1", text: "Call again", done: true }] }),
    ]);
    await tool("focusboard_update_card", { card_id: "a", title: "A new title" });
    expect((await append("Chased by phone.")).body.changed).toBe(true);
    expect(stored("a").card.notes).toBe("Chased by phone.\n\nChased by phone.");
    expect((await add("Call again")).body.changed).toBe(true);
    expect(stored("a").card.checklist).toHaveLength(2);
  });

  it.each([
    ["notes", append, () => stored("a").card.notes, "A\n\nB"],
    ["checklist", add, () => (stored("a").card.checklist as { text: string }[]).map((i) => i.text), ["A", "B"]],
  ] as const)("is a retry even when the first call never finished (%s)", async (_what, call, now, expected) => {
    fakeDb.seedBoard(USER_A, boardState(), [makeCard("a")]);
    // The change lands, but the step that completes its record does not.
    fakeDb.failNext.add("mcp_confirmations:update");
    expect((await call("A")).body.changed).toBe(true);
    await call("B");
    expect((await call("A")).body).toMatchObject({ changed: false, deduplicated: true });
    expect(now()).toEqual(expected);
  });
});

// ── A retry whose first reply was lost ─────────────────────────────────────────

describe("the same call sent again because its reply was lost", () => {
  const archivedAt = "2026-01-05T09:00:00.000Z";
  const board = () =>
    fakeDb.seedBoard(USER_A, boardState(), [
      makeCard("a", { notes: "Start.", checklist: [{ id: "i1", text: "One", done: false }] }),
      makeCard("b"),
      makeCard("z", { archivedAt }),
    ]);

  it.each([
    ["focusboard_move_card", { card_id: "a", column: "doing" }],
    ["focusboard_complete_card", { card_id: "a" }],
    ["focusboard_update_card", { card_id: "a", notes: "Replaced." }],
    ["focusboard_update_card", { card_id: "a", append_notes: "More.", title: "New title" }],
    ["focusboard_checklist", { card_id: "a", action: "tick", item_id: "i1" }],
    ["focusboard_checklist", { card_id: "a", action: "add", text: "Two" }],
    ["focusboard_move_cards", { moves: [{ card_id: "a", column: "doing" }, { card_id: "b", column: "doing" }] }],
    ["focusboard_archive_cards", { card_ids: ["a", "b"] }],
    ["focusboard_restore_cards", { card_ids: ["z"] }],
  ])("%s %j returns a token that undoes the first call", async (name, args) => {
    board();
    const before = ["a", "b", "z"].map((id) => stored(id).card);
    expect((await tool(name, args)).body.changed).toBe(true);
    const retry = await tool(name, args);
    expect(retry.body.changed).toBe(false);
    expect(retry.body.hint).toMatch(/already applied/i);
    const undone = await tool("focusboard_undo", { undo_token: retry.body.undo_token });
    expect(undone.body.status).toBe("undone");
    expect(["a", "b", "z"].map((id) => stored(id).card)).toEqual(before);
  });

  it("offers no token for a different call, after another write, or past the window", async () => {
    board();
    const move = { card_id: "a", column: "doing" };
    await tool("focusboard_update_card", { card_id: "a", title: "New", due_date: "2027-01-10" });
    // Not the call that set the title, so undoing it would take the title too.
    expect((await tool("focusboard_update_card", { card_id: "a", due_date: "2027-01-10" })).body.undo_token).toBeNull();

    await tool("focusboard_move_card", move);
    fakeDb.touchCard(USER_A, "a", { title: "Edited elsewhere" });
    expect((await tool("focusboard_move_card", move)).body.undo_token).toBeNull();

    await tool("focusboard_complete_card", { card_id: "b" });
    const early = new Date(Date.now() - RETRY_WINDOW_MS - 1000).toISOString();
    for (const row of fakeDb.table("mcp_confirmations")) row.created_at = early;
    expect((await tool("focusboard_complete_card", { card_id: "b" })).body.undo_token).toBeNull();
  });

  it("a write that failed gives a later identical call no token for another device's change", async () => {
    board();
    fakeDb.failNext.add("rpc:fb_mutate_card");
    expect((await tool("focusboard_archive_cards", { card_ids: ["a"] })).body.failed).toBe(1);
    fakeDb.failNext.add("rpc:fb_mutate_card");
    expect((await tool("focusboard_move_card", { card_id: "b", column: "doing" })).isError).toBe(true);
    fakeDb.touchCard(USER_A, "a", { archivedAt });
    fakeDb.touchCard(USER_A, "b", { column: "doing" });
    expect((await tool("focusboard_archive_cards", { card_ids: ["a"] })).body.undo_token).toBeNull();
    expect((await tool("focusboard_move_card", { card_id: "b", column: "doing" })).body.undo_token).toBeNull();
  });
});

// ── Restoring into a done column ───────────────────────────────────────────────

describe("focusboard_restore_cards into a done column", () => {
  const longAgo = "2026-01-05T09:00:00.000Z";
  it("a card that was not done is completed now, even if it carries an old completion date", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [
      makeCard("a", { column: "doing", archivedAt: longAgo }),
      makeCard("b", { column: "doing", archivedAt: longAgo, completedAt: longAgo }),
    ]);
    const start = Date.now();
    await tool("focusboard_restore_cards", { card_ids: ["a", "b"], column: "done" });
    for (const id of ["a", "b"]) expect(Date.parse(stored(id).card.completedAt as string)).toBeGreaterThanOrEqual(start);
    expect((await tool("focusboard_week")).body.data.completedCount).toBe(2);
  });

  it("a card that was already done keeps its date, and is given none if it had none", async () => {
    fakeDb.seedBoard(USER_A, boardState(), [
      makeCard("a", { column: "done", archivedAt: longAgo, completedAt: longAgo }),
      makeCard("b", { column: "done", archivedAt: longAgo }),
    ]);
    await tool("focusboard_restore_cards", { card_ids: ["a", "b"] });
    expect(stored("a").card.completedAt).toBe(longAgo);
    expect(stored("b").card.completedAt).toBeUndefined();
  });
});
