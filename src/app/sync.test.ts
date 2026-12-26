import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { AppState, Card, MetricsState } from "./types";

/**
 * Tests for the Phase 4b sync engine: cards live in the `cards` table (per-row
 * optimistic-lock versions), non-card state stays in the app_state blob with
 * the cards key STRIPPED. Saves are diffs against the last-seen server state;
 * CAS misses resolve accept-theirs. Echoes of this client's own writes are
 * dropped in sync.ts (in flight, confirmed, or late), every other change is
 * delivered with its base and its place in the sequence of server changes,
 * and a save leaves out anything newer than the state it was given.
 */

function makeCard(id: string, over: Partial<Card> = {}): Card {
  return {
    id,
    title: `Card ${id}`,
    column: "todo",
    order: 0,
    tags: [],
    createdAt: "2024-01-01T00:00:00Z",
    updatedAt: "2024-01-01T00:00:00Z",
    ...over,
  };
}

const baseState: AppState = {
  cards: [makeCard("card-1")],
  columns: [
    { id: "todo", title: "To Do", order: 0, icon: "inbox", color: "#10b981", wipLimit: null, isTerminal: false },
  ],
  templates: [],
  settings: {
    theme: "system",
    celebrations: true,
    reducedMotionOverride: false,
    backgroundImage: null,
    showAgingIndicators: false,
    staleCardThreshold: 7,
    autoPriorityFromDueDate: false,
    staleBacklogThreshold: 7,
    collapsedSwimlanes: [],
    autoArchive: true,
  },
  tagCategories: [],
  tags: [],
};

function nonCardsOf(state: AppState): Record<string, unknown> {
  const rest = { ...state } as Partial<AppState>;
  delete rest.cards;
  return rest as Record<string, unknown>;
}

const mockMetrics: MetricsState = {
  completedCards: [],
  dailySnapshots: [],
  wipViolations: 0,
  currentStreak: 0,
  longestStreak: 0,
};

type DbRow = { id: string; card_json: Card; version: number; updated_at?: string };

/**
 * A fake Supabase client with a tiny in-memory cards table so the diff/CAS
 * logic is exercised against real(ish) server behavior: updates and deletes
 * only land when the version filter matches, exactly like Postgres.
 */
function makeDb(opts: { blob?: Record<string, unknown> | null; rows?: DbRow[]; blobError?: boolean } = {}) {
  const rows = new Map<string, DbRow>((opts.rows ?? []).map((r) => [r.id, { ...r }]));
  let blob = opts.blob ?? null;
  // The time the board row was last written with, as the real row keeps it.
  let blobUpdatedAt: string | undefined;

  // Called inside a write, after the server has applied it and before the
  // write's own response resolves: where a realtime event can overtake it.
  const hooks: {
    cardWrite?: (kind: "insert" | "update" | "delete", id: string) => void;
    blobWrite?: () => void;
    /** Called during a read of all cards, after the rows are read and before the answer arrives. */
    cardsRead?: () => void;
    /** Return true to make the fetch of one card row fail. */
    failCardFetch?: () => boolean;
    /** Return true to apply the write on the server but answer with an error (a lost response). */
    loseResponse?: (kind: "insert" | "update" | "delete" | "board") => boolean;
    /** Return true to make the read of several card rows (the check of earlier writes) fail. */
    failCardsCheck?: () => boolean;
    /** Return true to apply an update on the server and then make the request throw. */
    throwUpdate?: (id: string) => boolean;
    /** Return true to apply a delete on the server and then make the request throw. */
    throwDelete?: (id: string) => boolean;
    /** Return true to apply a board save on the server and then make the request throw. */
    throwBoard?: () => boolean;
    /** Called when an update or delete reaches the server, before it is applied or refused. */
    cardWriteArrives?: (kind: "update" | "delete", id: string) => void;
    /** Called during the check of earlier writes, after the rows are read and before the answer arrives. May throw. */
    cardsCheck?: () => void;
    /** Called during the fetch of one row after a write missed, after the row is read and before the answer arrives. May throw. */
    conflictFetch?: () => void;
  } = {};
  const lost = { data: null, error: { code: "NETWORK", message: "response lost" } };

  const calls = {
    blobUpserts: [] as Record<string, unknown>[],
    cardReads: 0,
    cardInserts: [] as Record<string, unknown>[][],
    cardUpdates: [] as { payload: Record<string, unknown>; filters: Record<string, unknown> }[],
    cardDeletes: [] as { filters: Record<string, unknown> }[],
    cardChecks: [] as string[][],
  };

  function cardsBuilder() {
    const filters: Record<string, unknown> = {};
    let op: "select" | "update" | "delete" = "select";
    let updatePayload: Record<string, unknown> = {};
    let page: { after?: string; limit: number } | null = null;

    const allRows = () =>
      [...rows.values()].map((r) => ({ id: r.id, card_json: r.card_json, version: r.version }));

    const b: Record<string, unknown> = {
      select() {
        if (op === "update") {
          hooks.cardWriteArrives?.("update", filters.id as string);
          const row = rows.get(filters.id as string);
          calls.cardUpdates.push({ payload: updatePayload, filters: { ...filters } });
          if (row && row.version === filters.version) {
            row.card_json = updatePayload.card_json as Card;
            row.version = updatePayload.version as number;
            row.updated_at = updatePayload.updated_at as string;
            hooks.cardWrite?.("update", row.id);
            if (hooks.throwUpdate?.(row.id)) return Promise.reject(new Error("connection reset"));
            if (hooks.loseResponse?.("update")) return Promise.resolve(lost);
            return Promise.resolve({ data: [{ id: row.id }], error: null });
          }
          return Promise.resolve({ data: [], error: null });
        }
        if (op === "delete") {
          hooks.cardWriteArrives?.("delete", filters.id as string);
          const row = rows.get(filters.id as string);
          calls.cardDeletes.push({ filters: { ...filters } });
          if (row && row.version === filters.version) {
            rows.delete(row.id);
            hooks.cardWrite?.("delete", row.id);
            if (hooks.throwDelete?.(row.id)) return Promise.reject(new Error("connection reset"));
            if (hooks.loseResponse?.("delete")) return Promise.resolve(lost);
            return Promise.resolve({ data: [{ id: row.id }], error: null });
          }
          return Promise.resolve({ data: [], error: null });
        }
        return b;
      },
      eq(col: string, val: unknown) {
        filters[col] = val;
        return b;
      },
      // Reads made in pages, by id: what a load does past the server's row limit.
      gt(_col: string, val: string) {
        page = { limit: Infinity, after: val };
        return b;
      },
      order() {
        return b;
      },
      limit(count: number) {
        page = { ...page, limit: count };
        return b;
      },
      maybeSingle: async () => {
        if (hooks.failCardFetch?.()) return { data: null, error: { code: "NETWORK", message: "fetch failed" } };
        const row = rows.get(filters.id as string);
        hooks.conflictFetch?.();
        return {
          data: row ? { id: row.id, card_json: row.card_json, version: row.version } : null,
          error: null,
        };
      },
      // New-card writes use upsert with ignoreDuplicates (retry-idempotent
      // insert) — existing rows are left untouched, like ON CONFLICT DO NOTHING.
      // The answer lists only the rows this call inserted, as the server's does.
      upsert(arr: Record<string, unknown>[]) {
        return {
          select: async () => {
            calls.cardInserts.push(arr);
            const inserted: { id: string }[] = [];
            for (const r of arr) {
              if (rows.has(r.id as string)) continue;
              rows.set(r.id as string, {
                id: r.id as string,
                card_json: r.card_json as Card,
                version: 1,
                updated_at: r.updated_at as string,
              });
              inserted.push({ id: r.id as string });
              hooks.cardWrite?.("insert", r.id as string);
            }
            if (hooks.loseResponse?.("insert")) return lost;
            return { data: inserted, error: null };
          },
        };
      },
      // Several rows by id: the check of writes whose outcome was never learned.
      in: async (_col: string, ids: string[]) => {
        calls.cardChecks.push([...ids]);
        if (hooks.failCardsCheck?.()) return { data: null, error: { code: "NETWORK", message: "check failed" } };
        const data = ids
          .map((id) => rows.get(id))
          .filter((row): row is DbRow => row !== undefined)
          .map((row) => ({ id: row.id, card_json: row.card_json, version: row.version, updated_at: row.updated_at }));
        hooks.cardsCheck?.();
        return { data, error: null };
      },
      update(payload: Record<string, unknown>) {
        op = "update";
        updatePayload = payload;
        return b;
      },
      delete() {
        op = "delete";
        return b;
      },
      // Awaiting the bare select().eq() chain resolves every row (the load path).
      then(resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) {
        // The rows are read now; the hook runs before the answer is delivered.
        let data = allRows();
        if (page) {
          const { after, limit } = page;
          data = data
            .sort((x, y) => (x.id < y.id ? -1 : 1))
            .filter((r) => after === undefined || r.id > after)
            .slice(0, limit);
        }
        calls.cardReads++;
        hooks.cardsRead?.();
        return Promise.resolve({ data, error: null }).then(resolve, reject);
      },
    };
    return b;
  }

  const channelHandlers: Record<string, (payload: unknown) => void> = {};
  const mockChannel = {
    on: vi.fn((_type: string, cfg: { event: string; table: string }, handler: (p: unknown) => void) => {
      channelHandlers[`${cfg.event}:${cfg.table}`] = handler;
      return mockChannel;
    }),
    subscribe: vi.fn().mockReturnThis(),
  };

  const supabase = {
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-123" } } }),
    },
    from: vi.fn((table: string) => {
      if (table === "app_state") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () =>
                opts.blobError
                  ? { data: null, error: { code: "BOOM", message: "query failed" } }
                  : { data: blob ? { state: blob, updated_at: blobUpdatedAt } : null, error: null },
            }),
          }),
          upsert: async (row: Record<string, unknown>) => {
            calls.blobUpserts.push(row);
            blob = row.state as Record<string, unknown>;
            blobUpdatedAt = row.updated_at as string;
            hooks.blobWrite?.();
            if (hooks.throwBoard?.()) throw new Error("connection reset");
            if (hooks.loseResponse?.("board")) return { error: lost.error };
            return { error: null };
          },
        };
      }
      if (table === "cards") return cardsBuilder();
      throw new Error(`unexpected table ${table}`);
    }),
    channel: vi.fn(() => mockChannel),
    removeChannel: vi.fn(),
  };

  return {
    supabase,
    calls,
    rows,
    hooks,
    currentBlob: () => blob,
    setBlob: (next: Record<string, unknown>) => {
      blob = next;
      blobUpdatedAt = undefined;
    },
    mockChannel,
    fire: (event: string, table: string, payload: unknown) => channelHandlers[`${event}:${table}`]?.(payload),
  };
}

// Every save names the account its state belongs to. In this file that is
// always the account the fake signs in ("user-123"), so it is filled in here
// and the tests stay about what they were written for. The account checks
// have their own tests in sync-safety.test.ts.
async function importSyncWith(db: ReturnType<typeof makeDb>) {
  vi.doMock("./supabase", () => ({ supabase: db.supabase }));
  const sync = await import("./sync");
  return {
    ...sync,
    saveStateToSupabase: (state: AppState, stateSeq: number, ownerId = "user-123") =>
      sync.saveStateToSupabase(state, stateSeq, ownerId),
    debouncedSaveToSupabase: (state: AppState, stateSeq: number, ownerId = "user-123") =>
      sync.debouncedSaveToSupabase(state, stateSeq, ownerId),
  };
}

describe("sync.ts without Supabase", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.doMock("./supabase", () => ({ supabase: null }));
  });

  it("loadStateFromSupabase returns null", async () => {
    const { loadStateFromSupabase } = await import("./sync");
    expect(await loadStateFromSupabase()).toBeNull();
  });

  it("saveStateToSupabase returns false", async () => {
    const { saveStateToSupabase } = await import("./sync");
    expect(await saveStateToSupabase(baseState, Infinity, "user-123")).toBe(false);
  });

  it("loadMetricsFromSupabase returns null", async () => {
    const { loadMetricsFromSupabase } = await import("./sync");
    expect(await loadMetricsFromSupabase()).toBeNull();
  });

  it("saveMetricsToSupabase returns false", async () => {
    const { saveMetricsToSupabase } = await import("./sync");
    expect(await saveMetricsToSupabase(mockMetrics)).toBe(false);
  });

  it("subscribeToBoardChanges returns null", async () => {
    const { subscribeToBoardChanges } = await import("./sync");
    expect(subscribeToBoardChanges("user-123", { onCards: vi.fn(), onBoard: vi.fn() })).toBeNull();
  });
});

describe("loadStateFromSupabase", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("returns null when the user is not authenticated", async () => {
    const db = makeDb();
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: null } });
    const { loadStateFromSupabase } = await importSyncWith(db);
    expect(await loadStateFromSupabase()).toBeNull();
  });

  it("returns null for a new user (no blob row)", async () => {
    const db = makeDb({ blob: null });
    const { loadStateFromSupabase } = await importSyncWith(db);
    expect(await loadStateFromSupabase()).toBeNull();
  });

  it("merges non-card blob state with cards-table rows (rows beat legacy blob cards)", async () => {
    const rowCard = makeCard("row-1", { title: "From rows" });
    const db = makeDb({
      // Legacy blob still carrying a stale cards array — must be ignored.
      blob: { ...nonCardsOf(baseState), cards: [makeCard("stale-1")] },
      rows: [{ id: "row-1", card_json: rowCard, version: 4 }],
    });
    const { loadStateFromSupabase } = await importSyncWith(db);
    const state = await loadStateFromSupabase();
    expect(state?.cards).toEqual([rowCard]);
    expect(state?.columns).toEqual(baseState.columns);
    expect(state?.settings).toEqual(baseState.settings);
  });

  it("returns null and disables card writes when the load query fails", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = makeDb({ blobError: true, rows: [{ id: "r", card_json: makeCard("r"), version: 1 }] });
    const { loadStateFromSupabase, saveStateToSupabase } = await importSyncWith(db);

    expect(await loadStateFromSupabase()).toBeNull();
    expect(consoleSpy).toHaveBeenCalledWith("Failed to load state from Supabase:", expect.any(Object));

    // Without a snapshot, a save must never touch the cards table — we cannot
    // diff against a server state we do not know.
    const ok = await saveStateToSupabase(baseState, Infinity);
    expect(ok).toBe(false);
    expect(db.calls.cardInserts).toHaveLength(0);
    expect(db.calls.cardUpdates).toHaveLength(0);
    expect(db.calls.cardDeletes).toHaveLength(0);
    // Nor the blob: this browser's columns, tags and settings must not
    // replace the server's when we never saw the server's copy.
    expect(db.calls.blobUpserts).toHaveLength(0);

    consoleSpy.mockRestore();
  });
});

describe("a load whose request throws", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("reports the server as unavailable, and nothing is saved", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "card-1", card_json: makeCard("card-1"), version: 1 }] });
    const sync = await importSyncWith(db);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    db.supabase.auth.getUser.mockRejectedValueOnce(new Error("offline"));
    expect(await sync.loadCloudState()).toEqual({ kind: "unavailable" });
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(false);
    expect(db.rows.has("card-1")).toBe(true);

    // A later load works as usual.
    expect((await sync.loadCloudState()).kind).toBe("loaded");
    consoleSpy.mockRestore();
  });
});

describe("the snapshot belongs to one account", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("a failed load after an account switch writes nothing, even though an earlier load worked", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const opts: Parameters<typeof makeDb>[0] = {
      blob: nonCardsOf(baseState),
      rows: [{ id: "a-card", card_json: makeCard("a-card"), version: 1 }],
    };
    const db = makeDb(opts);
    const sync = await importSyncWith(db);

    // Account A loads fine.
    expect(await sync.loadStateFromSupabase()).not.toBeNull();

    // Account B signs in in the same tab and its load fails.
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: "user-b" } } });
    opts!.blobError = true;
    expect(await sync.loadStateFromSupabase()).toBeNull();

    const bState = { ...baseState, cards: [makeCard("b-card")] };
    expect(await sync.saveStateToSupabase(bState, Infinity)).toBe(false);
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(db.calls.cardInserts).toHaveLength(0);
    expect(db.calls.cardDeletes).toHaveLength(0);

    consoleSpy.mockRestore();
  });

  it("a load that lands while a save is in flight stops the save before any card write", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "a-card", card_json: makeCard("a-card"), version: 1 }] });
    const sync = await importSyncWith(db);
    const loaded = await sync.loadStateFromSupabase();

    // The blob write is the save's first await. Run a fresh load during it.
    const original = db.supabase.from.getMockImplementation()!;
    db.supabase.from.mockImplementation((table: string) => {
      const builder = original(table);
      if (table !== "app_state") return builder;
      const blobTable = builder as { upsert: (row: Record<string, unknown>) => Promise<unknown> };
      return {
        ...blobTable,
        upsert: async (row: Record<string, unknown>) => {
          await sync.loadStateFromSupabase();
          return blobTable.upsert(row);
        },
      };
    });

    // This state would delete a-card and changes a setting, so both steps have work.
    const edited = {
      ...loaded!,
      cards: [],
      settings: { ...loaded!.settings, celebrations: !loaded!.settings.celebrations },
    };
    expect(await sync.saveStateToSupabase(edited, Infinity)).toBe(false);
    expect(db.calls.blobUpserts).toHaveLength(1);
    expect(db.calls.cardDeletes).toHaveLength(0);
    expect(db.rows.has("a-card")).toBe(true);
  });

  it("a load asked for one account while another is signed in reads nothing and leaves writes off", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "b-card", card_json: makeCard("b-card"), version: 1 }] });
    const sync = await importSyncWith(db);
    // The board was mounted for account A; account B (user-123) is signed in now.
    expect(await sync.loadCloudState("account-a")).toEqual({ kind: "unavailable" });
    expect(db.calls.cardReads).toBe(0);

    const aState = { ...baseState, cards: [makeCard("typed-by-a")] };
    expect(await sync.saveStateToSupabase(aState, Infinity)).toBe(false);
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(db.calls.cardInserts).toHaveLength(0);
    expect(db.calls.cardDeletes).toHaveLength(0);

    // Asked for the account that is signed in, the load answers.
    expect((await sync.loadCloudState("user-123")).kind).toBe("loaded");
  });

  it("a load that finds no signed-in user clears the earlier snapshot", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "a-card", card_json: makeCard("a-card"), version: 1 }] });
    const sync = await importSyncWith(db);
    expect(await sync.loadStateFromSupabase()).not.toBeNull();

    // The session lapses for one load, then the same user is back.
    db.supabase.auth.getUser.mockResolvedValueOnce({ data: { user: null } });
    expect(await sync.loadStateFromSupabase()).toBeNull();

    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(false);
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(db.calls.cardDeletes).toHaveLength(0);
  });

  it("an older load that finishes last does not replace the newer load's snapshot", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "b-card", card_json: makeCard("b-card"), version: 1 }] });
    const sync = await importSyncWith(db);

    // Load for account A starts and waits on getUser.
    let releaseA: (v: unknown) => void = () => {};
    db.supabase.auth.getUser.mockReturnValueOnce(new Promise((res) => { releaseA = res; }));
    const loadA = sync.loadStateFromSupabase();

    // Account B signs in, and its load runs to the end first.
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: "user-b" } } });
    expect(await sync.loadStateFromSupabase()).not.toBeNull();

    releaseA({ data: { user: { id: "user-a" } } });
    expect(await loadA).toBeNull();

    // B can still save: the snapshot is still B's.
    const edited = { ...baseState, cards: [makeCard("b-card")], settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };
    expect(await sync.saveStateToSupabase(edited, Infinity, "user-b")).toBe(true);
    expect(db.calls.blobUpserts).toHaveLength(1);
    expect(db.calls.blobUpserts[0]).toMatchObject({ user_id: "user-b" });
  });

  it("a reset during a load (a sign-out, say) stops that load installing its snapshot", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "a-card", card_json: makeCard("a-card"), version: 1 }] });
    const sync = await importSyncWith(db);

    let release: (v: unknown) => void = () => {};
    db.supabase.auth.getUser.mockReturnValueOnce(new Promise((res) => { release = res; }));
    const load = sync.loadStateFromSupabase();
    sync.resetCloudSyncState();
    release({ data: { user: { id: "user-123" } } });

    expect(await load).toBeNull();
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(false);
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(db.calls.cardDeletes).toHaveLength(0);
  });

  it("a load that lands after the board write commits, but before its response, also stops the save", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "a-card", card_json: makeCard("a-card"), version: 1 }] });
    const sync = await importSyncWith(db);
    const loaded = await sync.loadStateFromSupabase();

    let reloaded: Promise<unknown> = Promise.resolve();
    db.hooks.blobWrite = () => { reloaded = sync.loadStateFromSupabase(); };

    const edited = {
      ...loaded!,
      cards: [],
      settings: { ...loaded!.settings, celebrations: !loaded!.settings.celebrations },
    };
    expect(await sync.saveStateToSupabase(edited, Infinity)).toBe(false);
    await reloaded;
    expect(db.calls.cardDeletes).toHaveLength(0);
    expect(db.rows.has("a-card")).toBe(true);
  });

  it("a save for another account is refused when no load ran for it", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "a-card", card_json: makeCard("a-card"), version: 1 }] });
    const sync = await importSyncWith(db);
    expect(await sync.loadStateFromSupabase()).not.toBeNull();

    db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: "user-b" } } });

    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(false);
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(db.calls.cardDeletes).toHaveLength(0);
  });
});

describe("a save never diffs a state against server changes it has not seen", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  async function loadedWith(rows: DbRow[]) {
    const db = makeDb({ blob: nonCardsOf(baseState), rows });
    const sync = await importSyncWith(db);
    const onCards = vi.fn();
    const onBoard = vi.fn();
    sync.subscribeToBoardChanges("user-123", { onCards, onBoard });
    const loaded = (await sync.loadStateFromSupabase())!;
    return { db, sync, onCards, onBoard, loaded, seq: sync.getSyncSeq() };
  }
  const noCardWrites = (db: ReturnType<typeof makeDb>) => {
    expect(db.calls.cardInserts).toHaveLength(0);
    expect(db.calls.cardUpdates).toHaveLength(0);
    expect(db.calls.cardDeletes).toHaveLength(0);
  };

  it("does not delete a card an agent added after the state was produced", async () => {
    const card = makeCard("card-1");
    const { db, sync, loaded, seq } = await loadedWith([{ id: "card-1", card_json: card, version: 1 }]);

    // The app queued this state, then the agent's card arrived.
    const agentCard = makeCard("agent-1", { title: "Added by an agent" });
    db.rows.set("agent-1", { id: "agent-1", card_json: agentCard, version: 1 });
    db.fire("INSERT", "cards", { new: { id: "agent-1", card_json: agentCard, version: 1 } });

    expect(await sync.saveStateToSupabase(loaded, seq)).toBe(true);
    noCardWrites(db);
    expect(db.rows.has("agent-1")).toBe(true);

    // The state that includes the agent's card then saves as usual.
    await sync.saveStateToSupabase({ ...loaded, cards: [agentCard, ...loaded.cards] }, sync.getSyncSeq());
    noCardWrites(db);
  });

  it("does not overwrite an agent's edit with the older content at the agent's new version", async () => {
    const card = makeCard("card-1");
    const { db, sync, loaded, seq } = await loadedWith([{ id: "card-1", card_json: card, version: 2 }]);
    const mine = { ...loaded, cards: [{ ...card, title: "Edited here" }] };

    const theirs = { ...card, notes: "Agent note" };
    db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 3 });
    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: theirs, version: 3 } });

    expect(await sync.saveStateToSupabase(mine, seq)).toBe(true);
    noCardWrites(db);
    expect(db.rows.get("card-1")).toMatchObject({ card_json: theirs, version: 3 });

    // Once the app has merged the agent's note with the local title, it saves both.
    const merged = { ...loaded, cards: [{ ...theirs, title: "Edited here" }] };
    await sync.saveStateToSupabase(merged, sync.getSyncSeq());
    expect(db.rows.get("card-1")).toMatchObject({ card_json: merged.cards[0], version: 4 });
  });

  it("does not put back a card that was deleted elsewhere after the state was produced", async () => {
    const card = makeCard("card-1");
    const { db, sync, loaded, seq } = await loadedWith([{ id: "card-1", card_json: card, version: 2 }]);

    db.rows.delete("card-1");
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });

    expect(await sync.saveStateToSupabase(loaded, seq)).toBe(true);
    noCardWrites(db);
    expect(db.rows.has("card-1")).toBe(false);

    // A later state that still has the card is the user's own choice (an
    // undo of their delete, say), and is saved.
    await sync.saveStateToSupabase(loaded, sync.getSyncSeq());
    expect(db.rows.has("card-1")).toBe(true);
  });

  it("does not save an older board over another device's board change", async () => {
    const { db, sync, loaded, seq } = await loadedWith([]);
    const mine = { ...loaded, settings: { ...loaded.settings, celebrations: !loaded.settings.celebrations } };

    const theirs = { ...nonCardsOf(baseState), settings: { ...baseState.settings, reducedMotionOverride: !baseState.settings.reducedMotionOverride } };
    db.setBlob(theirs);
    db.fire("UPDATE", "app_state", { new: { state: theirs } });

    expect(await sync.saveStateToSupabase(mine, seq)).toBe(true);
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(db.currentBlob()).toEqual(theirs);

    await sync.saveStateToSupabase({ ...mine, settings: { ...mine.settings, reducedMotionOverride: !baseState.settings.reducedMotionOverride } }, sync.getSyncSeq());
    expect(db.calls.blobUpserts).toHaveLength(1);
  });

  it("skips only the cards that changed elsewhere and saves the rest of the state", async () => {
    const a = makeCard("card-a");
    const b = makeCard("card-b");
    const { db, sync, loaded, seq } = await loadedWith([
      { id: "card-a", card_json: a, version: 1 },
      { id: "card-b", card_json: b, version: 1 },
    ]);
    const theirs = { ...a, notes: "Agent note" };
    db.rows.set("card-a", { id: "card-a", card_json: theirs, version: 2 });
    db.fire("UPDATE", "cards", { new: { id: "card-a", card_json: theirs, version: 2 } });

    const mine = { ...loaded, cards: [{ ...a, title: "Mine" }, { ...b, title: "Also mine" }] };
    await sync.saveStateToSupabase(mine, seq);

    expect(db.calls.cardUpdates.map((u) => u.filters.id)).toEqual(["card-b"]);
    expect(db.rows.get("card-a")!.card_json).toEqual(theirs);
  });

  it("a state from before the load writes nothing at all, not even a card the server lacks", async () => {
    const card = makeCard("card-1");
    const { db, sync } = await loadedWith([{ id: "card-1", card_json: card, version: 2 }]);
    const stale = {
      ...baseState,
      cards: [makeCard("local-only")],
      settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations },
    };

    expect(await sync.saveStateToSupabase(stale, 0)).toBe(false);

    noCardWrites(db);
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(db.rows.has("card-1")).toBe(true);
    expect(db.rows.has("local-only")).toBe(false);
  });

  it("a state from before the load of a new account writes nothing either", async () => {
    const db = makeDb({ blob: null, rows: [] });
    const sync = await importSyncWith(db);
    expect(await sync.loadStateFromSupabase()).toBeNull();

    expect(await sync.saveStateToSupabase({ ...baseState, cards: [makeCard("local-only")] }, 0)).toBe(false);
    noCardWrites(db);
    expect(db.calls.blobUpserts).toHaveLength(0);

    // The same state, once the app has marked it up to date with the load, saves.
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [makeCard("local-only")] }, sync.getSyncSeq())).toBe(true);
    expect(db.rows.has("local-only")).toBe(true);
    expect(db.calls.blobUpserts).toHaveLength(1);
  });

  it("accepts a card that was deleted and created again elsewhere, at a lower version than the one held here", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards, loaded } = await loadedWith([{ id: "card-1", card_json: card, version: 5 }]);

    // This tab missed the events: the server now has the card at version 1.
    const theirs = { ...card, notes: "Created again elsewhere" };
    db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 1 });

    const mine = { ...card, title: "Edited here" };
    await sync.saveStateToSupabase({ ...loaded, cards: [mine] }, sync.getSyncSeq());

    // The lost compare-and-swap is resolved to theirs, with the old version as base.
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards).toHaveBeenCalledWith({ upserts: [theirs], removes: [], bases: { "card-1": card }, seq: expect.any(Number) });

    // The merged card then saves against version 1. Had the lower version
    // been refused, every save from here on would miss and the edit be lost.
    const merged = { ...theirs, title: "Edited here" };
    expect(await sync.saveStateToSupabase({ ...loaded, cards: [merged] }, sync.getSyncSeq())).toBe(true);
    expect(db.rows.get("card-1")).toMatchObject({ card_json: merged, version: 2 });
  });

  it("a failed fetch after a lost compare-and-swap is not read as a deletion", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards, loaded } = await loadedWith([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const theirs = { ...card, notes: "Changed elsewhere" };
    db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 3 });
    const mine = { ...loaded, cards: [{ ...card, title: "Edited here" }] };

    db.hooks.failCardFetch = () => true;
    expect(await sync.saveStateToSupabase(mine, sync.getSyncSeq())).toBe(false);

    // The app is told nothing, and above all not that the card is gone.
    expect(onCards).not.toHaveBeenCalled();
    expect(db.rows.has("card-1")).toBe(true);

    // Once the fetch works, the retry resolves the conflict as usual.
    db.hooks.failCardFetch = undefined;
    await sync.saveStateToSupabase(mine, sync.getSyncSeq());
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [theirs], removes: [], bases: { "card-1": card } });
    consoleSpy.mockRestore();
  });

  it("a change that lands while the load is reading is in what the load returns", async () => {
    const card = makeCard("card-1");
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "card-1", card_json: card, version: 1 }] });
    const sync = await importSyncWith(db);
    const onCards = vi.fn();
    const onBoard = vi.fn();
    sync.subscribeToBoardChanges("user-123", { onCards, onBoard });

    // After the first read took its rows, an agent adds a card and another
    // device changes the board. Both events arrive before the read's answer.
    const agentCard = makeCard("agent-1");
    const theirBoard = { ...nonCardsOf(baseState), settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };
    db.hooks.cardsRead = () => {
      db.hooks.cardsRead = undefined;
      db.rows.set("agent-1", { id: "agent-1", card_json: agentCard, version: 1 });
      db.fire("INSERT", "cards", { new: { id: "agent-1", card_json: agentCard, version: 1 } });
      db.setBlob(theirBoard);
      db.fire("UPDATE", "app_state", { new: { state: theirBoard } });
    };
    const loaded = (await sync.loadStateFromSupabase())!;

    // Nothing reached the app ahead of the load, whose result has both.
    expect(onCards).not.toHaveBeenCalled();
    expect(onBoard).not.toHaveBeenCalled();
    expect(db.calls.cardReads).toBe(1);
    expect(loaded.cards.map((c) => c.id).sort()).toEqual(["agent-1", "card-1"]);
    expect(loaded.settings.celebrations).toBe(theirBoard.settings.celebrations);

    // Saving the loaded state changes nothing on the server.
    await sync.saveStateToSupabase(loaded, sync.getSyncSeq());
    noCardWrites(db);
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(db.rows.has("agent-1")).toBe(true);
  });

  it("events during a load are folded in by order and version, and never undo what the read already has", async () => {
    const kept = makeCard("kept");
    const gone = makeCard("gone");
    const newer = { ...makeCard("newer"), title: "Read at version 5" };
    const db = makeDb({
      blob: nonCardsOf(baseState),
      rows: [
        { id: "kept", card_json: kept, version: 3 },
        { id: "gone", card_json: gone, version: 2 },
        { id: "newer", card_json: newer, version: 5 },
      ],
    });
    const sync = await importSyncWith(db);
    sync.subscribeToBoardChanges("user-123", { onCards: vi.fn(), onBoard: vi.fn() });

    db.hooks.cardsRead = () => {
      db.hooks.cardsRead = undefined;
      // Already in the read (an older version's event): changes nothing.
      db.fire("UPDATE", "cards", { new: { id: "newer", card_json: { ...newer, title: "Version 4" }, version: 4 } });
      // Newer than the read.
      db.fire("UPDATE", "cards", { new: { id: "kept", card_json: { ...kept, title: "Version 4" }, version: 4 } });
      db.rows.set("kept", { id: "kept", card_json: { ...kept, title: "Version 4" }, version: 4 });
      // Deleted after the read.
      db.rows.delete("gone");
      db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "gone" } });
      // Another account's delete is not ours to apply.
      db.fire("DELETE", "cards", { old: { user_id: "someone-else", id: "kept" } });
    };
    const loaded = (await sync.loadStateFromSupabase())!;

    const byId = Object.fromEntries(loaded.cards.map((c) => [c.id, c.title]));
    expect(byId).toEqual({ kept: "Version 4", newer: "Read at version 5" });

    // The snapshot matches: saving the loaded state writes nothing, and the
    // next edit goes out against the version the event carried.
    await sync.saveStateToSupabase(loaded, sync.getSyncSeq());
    noCardWrites(db);
    const edited = loaded.cards.map((c) => (c.id === "kept" ? { ...c, notes: "Mine" } : c));
    await sync.saveStateToSupabase({ ...loaded, cards: edited }, sync.getSyncSeq());
    expect(db.calls.cardUpdates.at(-1)!.filters).toMatchObject({ id: "kept", version: 4 });
    expect(db.rows.get("kept")!.version).toBe(5);
  });

  it("a load or reset while a save's inserts are in flight stops the save's updates and deletes", async () => {
    const a = makeCard("card-a");
    const b = makeCard("card-b");
    const { db, sync, loaded } = await loadedWith([
      { id: "card-a", card_json: a, version: 1 },
      { id: "card-b", card_json: b, version: 1 },
    ]);
    // One insert, one update, one delete in the same save.
    const state = { ...loaded, cards: [makeCard("card-new"), { ...a, title: "Edited" }] };
    db.hooks.cardWrite = (kind) => {
      if (kind === "insert") sync.resetCloudSyncState();
    };

    expect(await sync.saveStateToSupabase(state, sync.getSyncSeq())).toBe(false);

    expect(db.calls.cardUpdates).toHaveLength(0);
    expect(db.calls.cardDeletes).toHaveLength(0);
    expect(db.rows.has("card-b")).toBe(true);
  });

  it("a load or reset while a save's updates are in flight stops the save's deletes", async () => {
    const a = makeCard("card-a");
    const b = makeCard("card-b");
    const { db, sync, loaded } = await loadedWith([
      { id: "card-a", card_json: a, version: 1 },
      { id: "card-b", card_json: b, version: 1 },
    ]);
    // One update and one delete in the same save. The reset lands while the
    // update is being written.
    const state = { ...loaded, cards: [{ ...a, title: "Edited" }] };
    db.hooks.cardWrite = (kind) => {
      if (kind === "update") sync.resetCloudSyncState();
    };

    expect(await sync.saveStateToSupabase(state, sync.getSyncSeq())).toBe(false);

    expect(db.calls.cardUpdates).toHaveLength(1);
    expect(db.calls.cardDeletes).toHaveLength(0);
    expect(db.rows.has("card-b")).toBe(true);
  });

  it("a reset cancels a save that is still queued", async () => {
    vi.useFakeTimers();
    try {
      const card = makeCard("card-1");
      const { db, sync, loaded } = await loadedWith([{ id: "card-1", card_json: card, version: 1 }]);

      // Queued for this account, then the sync state is reset and another
      // load (another account's, say) installs a new snapshot.
      sync.debouncedSaveToSupabase({ ...loaded, cards: [] }, Infinity);
      sync.resetCloudSyncState();
      await sync.loadStateFromSupabase();
      await vi.advanceTimersByTimeAsync(5000);

      noCardWrites(db);
      expect(db.rows.has("card-1")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a card deleted elsewhere is not put back by an older state, however many saves came between", async () => {
    const card = makeCard("card-1");
    const { db, sync, loaded, seq } = await loadedWith([{ id: "card-1", card_json: card, version: 2 }]);
    db.rows.delete("card-1");
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });

    // A save from a state that has seen the delete, then one from an older state.
    await sync.saveStateToSupabase({ ...loaded, cards: [] }, sync.getSyncSeq());
    await sync.saveStateToSupabase(loaded, seq);

    noCardWrites(db);
    expect(db.rows.has("card-1")).toBe(false);
  });

  it("says what a load found: a board, cards with no board, nothing, or no answer", async () => {
    const card = makeCard("card-1");
    const rows = [{ id: "card-1", card_json: card, version: 1 }];
    const load = async (opts: Parameters<typeof makeDb>[0]) => (await importSyncWith(makeDb(opts))).loadCloudState();

    expect(await load({ blob: nonCardsOf(baseState), rows })).toMatchObject({ kind: "loaded", state: { cards: [card] } });
    vi.resetModules();
    expect(await load({ blob: null, rows })).toEqual({ kind: "cards-only", cards: [card] });
    vi.resetModules();
    expect(await load({ blob: null, rows: [] })).toEqual({ kind: "empty" });
    vi.resetModules();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await load({ blob: null, rows, blobError: true })).toEqual({ kind: "unavailable" });
    consoleSpy.mockRestore();
  });

  it("cards on the server with no board row survive the first save", async () => {
    const card = makeCard("card-1");
    const db = makeDb({ blob: null, rows: [{ id: "card-1", card_json: card, version: 1 }] });
    const sync = await importSyncWith(db);
    const load = await sync.loadCloudState();
    if (load.kind !== "cards-only") throw new Error("expected cards-only");

    // What the app saves next: the server's cards with its own board settings.
    expect(await sync.saveStateToSupabase({ ...baseState, cards: load.cards }, sync.getSyncSeq())).toBe(true);

    noCardWrites(db);
    expect(db.rows.has("card-1")).toBe(true);
    expect(db.calls.blobUpserts).toHaveLength(1);
  });

  it("each lost compare-and-swap reaches the app as soon as it is resolved, in sequence order", async () => {
    const a = makeCard("card-a");
    const b = makeCard("card-b");
    const { db, sync, onCards, loaded } = await loadedWith([
      { id: "card-a", card_json: a, version: 1 },
      { id: "card-b", card_json: b, version: 1 },
    ]);
    db.rows.set("card-a", { id: "card-a", card_json: { ...a, notes: "theirs" }, version: 2 });
    db.rows.set("card-b", { id: "card-b", card_json: { ...b, notes: "theirs" }, version: 2 });

    await sync.saveStateToSupabase(
      { ...loaded, cards: [{ ...a, title: "Mine" }, { ...b, title: "Mine" }] },
      sync.getSyncSeq()
    );

    const seqs = onCards.mock.calls.map((c) => (c[0] as { seq: number }).seq);
    expect(seqs).toHaveLength(2);
    expect(seqs[1]).toBeGreaterThan(seqs[0]!);
    expect(sync.getSyncSeq()).toBe(seqs[1]);
  });

  it("the sequence number travels with a debounced save and with a flush", async () => {
    vi.useFakeTimers();
    try {
      const card = makeCard("card-1");
      const { db, sync, loaded, seq } = await loadedWith([{ id: "card-1", card_json: card, version: 1 }]);
      const agentCard = makeCard("agent-1");
      const edited = { ...card, title: "Edited here" };

      // Debounced: the save runs (the local edit lands) and leaves the
      // agent's card, which the state has not seen, alone.
      sync.debouncedSaveToSupabase({ ...loaded, cards: [edited] }, seq);
      db.rows.set("agent-1", { id: "agent-1", card_json: agentCard, version: 1 });
      db.fire("INSERT", "cards", { new: { id: "agent-1", card_json: agentCard, version: 1 } });
      await vi.advanceTimersByTimeAsync(1500);
      expect(db.rows.get("card-1")).toMatchObject({ card_json: edited, version: 2 });
      expect(db.calls.cardDeletes).toHaveLength(0);

      // Flushed: the same.
      const second = makeCard("agent-2");
      const editedAgain = { ...edited, title: "Edited again" };
      sync.debouncedSaveToSupabase({ ...loaded, cards: [agentCard, editedAgain] }, sync.getSyncSeq());
      db.rows.set("agent-2", { id: "agent-2", card_json: second, version: 1 });
      db.fire("INSERT", "cards", { new: { id: "agent-2", card_json: second, version: 1 } });
      sync.flushSaveToSupabase();
      await vi.advanceTimersByTimeAsync(10);
      expect(db.rows.get("card-1")).toMatchObject({ card_json: editedAgain, version: 3 });
      expect(db.calls.cardDeletes).toHaveLength(0);
      expect(db.rows.has("agent-2")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("saveStateToSupabase (diff + CAS)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("returns false when the user is not authenticated", async () => {
    const db = makeDb();
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: null } });
    const { saveStateToSupabase } = await importSyncWith(db);
    expect(await saveStateToSupabase(baseState, Infinity)).toBe(false);
  });

  it("no changes → no writes at all", async () => {
    const card = makeCard("card-1");
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "card-1", card_json: card, version: 2 }] });
    const sync = await importSyncWith(db);

    const loaded = await sync.loadStateFromSupabase();
    expect(await sync.saveStateToSupabase(loaded!, Infinity)).toBe(true);

    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(db.calls.cardInserts).toHaveLength(0);
    expect(db.calls.cardUpdates).toHaveLength(0);
    expect(db.calls.cardDeletes).toHaveLength(0);
  });

  it("a changed card updates behind a version CAS and bumps the version", async () => {
    const card = makeCard("card-1");
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "card-1", card_json: card, version: 2 }] });
    const sync = await importSyncWith(db);

    const loaded = await sync.loadStateFromSupabase();
    const edited = { ...loaded!, cards: [{ ...loaded!.cards[0]!, title: "Renamed" }] };
    expect(await sync.saveStateToSupabase(edited, Infinity)).toBe(true);

    expect(db.calls.cardUpdates).toHaveLength(1);
    const { payload, filters } = db.calls.cardUpdates[0]!;
    expect(filters.version).toBe(2);
    expect(payload.version).toBe(3);
    expect((payload.card_json as Card).title).toBe("Renamed");
    expect(db.rows.get("card-1")!.version).toBe(3);

    // The snapshot advanced — saving the same state again is a no-op.
    expect(await sync.saveStateToSupabase(edited, Infinity)).toBe(true);
    expect(db.calls.cardUpdates).toHaveLength(1);
  });

  it("a new card inserts; a removed card deletes behind the version guard", async () => {
    const card = makeCard("card-1");
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "card-1", card_json: card, version: 5 }] });
    const sync = await importSyncWith(db);

    const loaded = await sync.loadStateFromSupabase();
    const added = makeCard("card-2", { title: "Brand new" });
    expect(await sync.saveStateToSupabase({ ...loaded!, cards: [added] }, Infinity)).toBe(true);

    expect(db.calls.cardInserts).toHaveLength(1);
    expect(db.calls.cardInserts[0]![0]).toMatchObject({ user_id: "user-123", id: "card-2" });
    expect(db.calls.cardDeletes).toHaveLength(1);
    expect(db.calls.cardDeletes[0]!.filters).toMatchObject({ id: "card-1", version: 5 });
    expect(db.rows.has("card-1")).toBe(false);
    expect(db.rows.get("card-2")!.version).toBe(1);
  });

  it("saves non-card state to the blob WITHOUT a cards key, only when it changed", async () => {
    const card = makeCard("card-1");
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "card-1", card_json: card, version: 1 }] });
    const sync = await importSyncWith(db);

    const loaded = await sync.loadStateFromSupabase();
    const edited = { ...loaded!, settings: { ...loaded!.settings, celebrations: false } };
    expect(await sync.saveStateToSupabase(edited, Infinity)).toBe(true);

    expect(db.calls.blobUpserts).toHaveLength(1);
    const savedState = db.calls.blobUpserts[0]!.state as Record<string, unknown>;
    expect(savedState).not.toHaveProperty("cards");
    expect((savedState.settings as Record<string, unknown>).celebrations).toBe(false);
    expect(db.calls.cardUpdates).toHaveLength(0);

    // Unchanged on the second save → no second upsert.
    expect(await sync.saveStateToSupabase(edited, Infinity)).toBe(true);
    expect(db.calls.blobUpserts).toHaveLength(1);
  });

  it("CAS miss (external edit won) → accepts THEIRS and reports it via onCards", async () => {
    const card = makeCard("card-1");
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "card-1", card_json: card, version: 2 }] });
    const sync = await importSyncWith(db);

    const onCards = vi.fn();
    sync.subscribeToBoardChanges("user-123", { onCards, onBoard: vi.fn() });

    const loaded = await sync.loadStateFromSupabase();

    // External writer (CLI/MCP) lands first: version moves 2 → 3.
    const theirs = { ...card, title: "External edit" };
    db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 3 });

    const edited = { ...loaded!, cards: [{ ...loaded!.cards[0]!, title: "Local edit" }] };
    await sync.saveStateToSupabase(edited, Infinity);

    // Our CAS (expected 2) missed; theirs survives untouched on the server.
    expect(db.rows.get("card-1")!.card_json.title).toBe("External edit");
    expect(db.rows.get("card-1")!.version).toBe(3);
    expect(onCards).toHaveBeenCalledWith({ upserts: [theirs], removes: [], bases: { "card-1": card }, seq: expect.any(Number) });
  });

  it("CAS miss on a deleted card → reports the removal", async () => {
    const card = makeCard("card-1");
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "card-1", card_json: card, version: 2 }] });
    const sync = await importSyncWith(db);

    const onCards = vi.fn();
    sync.subscribeToBoardChanges("user-123", { onCards, onBoard: vi.fn() });

    const loaded = await sync.loadStateFromSupabase();
    db.rows.delete("card-1"); // externally deleted

    const edited = { ...loaded!, cards: [{ ...loaded!.cards[0]!, title: "Local edit" }] };
    await sync.saveStateToSupabase(edited, Infinity);

    expect(onCards).toHaveBeenCalledWith({ upserts: [], removes: ["card-1"], seq: expect.any(Number) });
  });

  it("realtime echo landing before the insert bookkeeping keeps the server-confirmed entry", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [] });
    const sync = await importSyncWith(db);
    const onCards = vi.fn();
    sync.subscribeToBoardChanges("user-123", { onCards, onBoard: vi.fn() });
    const loaded = await sync.loadStateFromSupabase();

    // The INSERT echo for our own new card arrives before our save runs
    // (e.g. the realtime socket beats the slow HTTP response).
    const fresh = makeCard("card-new");
    db.rows.set("card-new", { id: "card-new", card_json: fresh, version: 1 });
    db.fire("INSERT", "cards", { new: { id: "card-new", card_json: fresh, version: 1 } });

    await sync.saveStateToSupabase({
      ...baseState,
      ...(loaded ?? {}),
      cards: [fresh],
    }, Infinity);

    // The save sees the card already snapshotted at the server version — the
    // upsert no-ops on the duplicate and nothing is clobbered.
    expect(db.rows.get("card-new")!.version).toBe(1);
    expect(db.calls.cardUpdates).toHaveLength(0);

    // Saving again is a clean no-op.
    db.calls.cardInserts.length = 0;
    await sync.saveStateToSupabase({ ...baseState, ...(loaded ?? {}), cards: [fresh] }, Infinity);
    expect(db.calls.cardInserts).toHaveLength(0);
  });

  it("delete CAS miss (externally changed) → keeps theirs and resurrects the card", async () => {
    const card = makeCard("card-1");
    const db = makeDb({ blob: nonCardsOf(baseState), rows: [{ id: "card-1", card_json: card, version: 2 }] });
    const sync = await importSyncWith(db);

    const onCards = vi.fn();
    sync.subscribeToBoardChanges("user-123", { onCards, onBoard: vi.fn() });

    const loaded = await sync.loadStateFromSupabase();
    const theirs = { ...card, title: "Edited while we deleted" };
    db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 3 });

    await sync.saveStateToSupabase({ ...loaded!, cards: [] }, Infinity);

    // Version-guarded delete missed → the row survives and comes back to us.
    expect(db.rows.has("card-1")).toBe(true);
    expect(onCards).toHaveBeenCalledWith({ upserts: [theirs], removes: [], bases: { "card-1": card }, seq: expect.any(Number) });
  });
});

describe("subscribeToBoardChanges (realtime)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  async function subscribed(rows: DbRow[] = []) {
    const db = makeDb({ blob: nonCardsOf(baseState), rows });
    const sync = await importSyncWith(db);
    const onCards = vi.fn();
    const onBoard = vi.fn();
    const unsubscribe = sync.subscribeToBoardChanges("user-123", { onCards, onBoard });
    await sync.loadStateFromSupabase(); // initializes the snapshot
    return { db, sync, onCards, onBoard, unsubscribe };
  }

  it("subscribes cards and app_state on SEPARATE channels (one bad binding cannot silence the other)", async () => {
    const { db } = await subscribed();
    expect(db.supabase.channel).toHaveBeenCalledWith("cards_changes:user-123");
    expect(db.supabase.channel).toHaveBeenCalledWith("board_changes:user-123");
    const events = db.mockChannel.on.mock.calls.map((c) => `${(c[1] as { event: string }).event}:${(c[1] as { table: string }).table}`);
    expect(events).toEqual(
      expect.arrayContaining(["UPDATE:app_state", "INSERT:cards", "UPDATE:cards", "DELETE:cards"])
    );
    expect(db.mockChannel.subscribe).toHaveBeenCalled();
  });

  it("logs (never swallows) a failed subscription status", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = await subscribed();
    // Invoke the status callbacks the way supabase-js does on a rejected binding.
    for (const call of db.mockChannel.subscribe.mock.calls) {
      const cb = call[0] as ((status: string, err?: Error) => void) | undefined;
      cb?.("CHANNEL_ERROR", new Error("Unable to subscribe to changes"));
    }
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("subscription failed"),
      "CHANNEL_ERROR",
      expect.any(Error)
    );
    consoleSpy.mockRestore();
  });

  it("delivers external card upserts and advances the snapshot", async () => {
    const card = makeCard("card-1");
    const { onCards, fireCard } = await (async () => {
      const ctx = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
      return { ...ctx, fireCard: (row: DbRow) => ctx.db.fire("UPDATE", "cards", { new: row }) };
    })();

    const theirs = { ...card, title: "From the CLI" };
    fireCard({ id: "card-1", card_json: theirs, version: 3 });
    // With the version this client last saw, so the app can merge field by field.
    expect(onCards).toHaveBeenCalledWith({ upserts: [theirs], removes: [], bases: { "card-1": card }, seq: expect.any(Number) });
  });

  it("drops echoes of our own card writes (version not newer than snapshot)", async () => {
    const card = makeCard("card-1");
    const { db, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: card, version: 2 } });
    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: card, version: 1 } });
    expect(onCards).not.toHaveBeenCalled();
  });

  it("delivers external INSERTs of brand-new cards", async () => {
    const { db, onCards } = await subscribed([]);
    const fresh = makeCard("ext-1", { title: "Added by fb add" });
    db.fire("INSERT", "cards", { new: { id: "ext-1", card_json: fresh, version: 1 } });
    expect(onCards).toHaveBeenCalledWith({ upserts: [fresh], removes: [], seq: expect.any(Number) });
  });

  it("delivers external DELETEs for known cards, drops echoes of our own", async () => {
    const card = makeCard("card-1");
    const { db, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "ghost" } }); // ours already gone
    expect(onCards).not.toHaveBeenCalled();

    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    expect(onCards).toHaveBeenCalledWith({ upserts: [], removes: ["card-1"], seq: expect.any(Number) });
  });

  it("ignores DELETE events for other users", async () => {
    const card = makeCard("card-1");
    const { db, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    db.fire("DELETE", "cards", { old: { user_id: "someone-else", id: "card-1" } });
    expect(onCards).not.toHaveBeenCalled();
  });

  it("delivers external non-card state without cards, dropping echoes of our own blob save", async () => {
    const { db, onBoard } = await subscribed();

    // Echo: same non-card state we loaded.
    db.fire("UPDATE", "app_state", { new: { state: nonCardsOf(baseState) } });
    expect(onBoard).not.toHaveBeenCalled();

    // Genuine external change (settings differ), legacy cards array present.
    const external = {
      ...nonCardsOf(baseState),
      settings: { ...baseState.settings, celebrations: false },
      cards: [makeCard("stale")],
    };
    db.fire("UPDATE", "app_state", { new: { state: external } });
    expect(onBoard).toHaveBeenCalledTimes(1);
    const delivered = onBoard.mock.calls[0]![0] as Record<string, unknown>;
    expect(delivered).not.toHaveProperty("cards");
    expect((delivered.settings as Record<string, unknown>).celebrations).toBe(false);
  });

  // ── Own writes: an echo can overtake the write's own response ──────────────
  // jsonb returns keys in its own order, so the echoed row is never compared
  // by key order.
  const reordered = <T extends object>(value: T): T =>
    Object.fromEntries(Object.entries(value).reverse()) as T;

  it("drops the echo of our own card update when it arrives before the update's response", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const edited = { ...card, title: "Edited here" };

    db.hooks.cardWrite = (_kind, id) => {
      const row = db.rows.get(id)!;
      db.fire("UPDATE", "cards", { new: { id, card_json: reordered(row.card_json), version: row.version } });
    };
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, Infinity)).toBe(true);

    expect(db.calls.cardUpdates).toHaveLength(1);
    expect(onCards).not.toHaveBeenCalled();

    // The snapshot is at the echoed version: saving again writes nothing.
    db.hooks.cardWrite = undefined;
    await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, Infinity);
    expect(db.calls.cardUpdates).toHaveLength(1);
  });

  it("drops the echo of our own card insert when it arrives before the insert's response", async () => {
    const { db, sync, onCards } = await subscribed([]);
    const fresh = makeCard("card-new");

    db.hooks.cardWrite = (_kind, id) => {
      const row = db.rows.get(id)!;
      db.fire("INSERT", "cards", { new: { id, card_json: reordered(row.card_json), version: row.version } });
    };
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [fresh] }, Infinity)).toBe(true);

    expect(onCards).not.toHaveBeenCalled();
  });

  it("drops the echo of our own card delete when it arrives before the delete's response", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

    db.hooks.cardWrite = (_kind, id) => db.fire("DELETE", "cards", { old: { user_id: "user-123", id } });
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(true);

    expect(db.calls.cardDeletes).toHaveLength(1);
    // Had this been handed to the app, it would strip the card from the undo
    // history and the user could not undo their own delete.
    expect(onCards).not.toHaveBeenCalled();
  });

  it("another writer's change that beats our in-flight update is delivered once, with its base", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const theirs = { ...card, notes: "From the CLI" };

    // Their write wins the race: it is committed (version 3) after our save
    // has started and just before our compare-and-swap on version 2 reaches
    // the server.
    db.hooks.cardWriteArrives = () => {
      db.hooks.cardWriteArrives = undefined;
      db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 3 });
    };
    await sync.saveStateToSupabase({ ...baseState, cards: [{ ...card, title: "Edited here" }] }, Infinity);

    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards).toHaveBeenCalledWith({ upserts: [theirs], removes: [], bases: { "card-1": card }, seq: expect.any(Number) });
    // Nothing of ours overwrote theirs.
    expect(db.rows.get("card-1")!.card_json).toEqual(theirs);

    // Their realtime event arrives late: already known, not delivered again.
    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: reordered(theirs), version: 3 } });
    expect(onCards).toHaveBeenCalledTimes(1);
  });

  it("another writer's change with the same content as our in-flight update is theirs, not our write seen early", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const same = { ...card, title: "Same title on both devices" };

    // Another writer commits the very same content just before our update
    // reaches the server, and its event arrives while ours is in flight.
    db.hooks.cardWriteArrives = () => {
      db.hooks.cardWriteArrives = undefined;
      db.rows.set("card-1", { id: "card-1", card_json: same, version: 3, updated_at: "2030-01-01T00:00:00.000Z" });
      db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: same, version: 3, updated_at: "2030-01-01T00:00:00.000Z" } });
    };
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [same] }, Infinity)).toBe(true);

    // It carries their time, not ours: handed over as a server change.
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [same], bases: { "card-1": card } });
    expect(db.rows.get("card-1")).toMatchObject({ version: 3 });
  });

  it("a card another device changes is delivered even when its content equals what we hold but not what we sent", async () => {
    const card = makeCard("card-1");
    const { db, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

    // No write of ours is in flight, so a newer version is never an echo.
    const theirs = { ...card, title: "Changed elsewhere" };
    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: theirs, version: 3 } });
    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: card, version: 4 } }); // and changed back

    expect(onCards).toHaveBeenCalledTimes(2);
    expect(onCards.mock.calls[1]![0]).toEqual({ upserts: [card], removes: [], bases: { "card-1": theirs }, seq: expect.any(Number) });
  });

  it("drops the echo of our own board save, before or after its response, whatever the key order", async () => {
    const { db, sync, onBoard } = await subscribed();
    const changed = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };
    const echo = () =>
      db.fire("UPDATE", "app_state", {
        new: { state: reordered(db.currentBlob() as Record<string, unknown>), updated_at: db.calls.blobUpserts.at(-1)!.updated_at },
      });

    db.hooks.blobWrite = echo; // overtakes the response
    expect(await sync.saveStateToSupabase(changed, Infinity)).toBe(true);
    echo(); // and again once the save is confirmed

    expect(db.calls.blobUpserts).toHaveLength(1);
    expect(onBoard).not.toHaveBeenCalled();
  });

  it("delivers another device's board change with the version this client last saw", async () => {
    const { db, onBoard } = await subscribed();
    const external = { ...nonCardsOf(baseState), settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };

    db.fire("UPDATE", "app_state", { new: { state: external } });

    expect(onBoard).toHaveBeenCalledTimes(1);
    expect(onBoard.mock.calls[0]![0]).toEqual(external);
    expect(onBoard.mock.calls[0]![1]).toEqual(nonCardsOf(baseState));
  });

  // ── An echo that arrives long after its write was confirmed ───────────────

  it("drops the late echo of an older board save once a newer one is confirmed", async () => {
    const { db, sync, onBoard } = await subscribed();
    const first = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };
    const second = { ...first, settings: { ...first.settings, reducedMotionOverride: !first.settings.reducedMotionOverride } };

    await sync.saveStateToSupabase(first, Infinity);
    await sync.saveStateToSupabase(second, Infinity);
    const [firstWrite, secondWrite] = db.calls.blobUpserts;

    // The first save's event turns up only now, then the second's.
    db.fire("UPDATE", "app_state", { new: { state: reordered(firstWrite!.state as object), updated_at: firstWrite!.updated_at } });
    db.fire("UPDATE", "app_state", { new: { state: secondWrite!.state, updated_at: secondWrite!.updated_at } });

    // Had the first been delivered, the app would revert the second setting.
    expect(onBoard).not.toHaveBeenCalled();
  });

  it("still delivers another device's board change that carries the same values as an older save of ours", async () => {
    const { db, sync, onBoard } = await subscribed();
    const first = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };
    const second = { ...first, settings: { ...first.settings, reducedMotionOverride: !first.settings.reducedMotionOverride } };
    await sync.saveStateToSupabase(first, Infinity);
    await sync.saveStateToSupabase(second, Infinity);
    // Both of our own events have arrived.
    for (const write of db.calls.blobUpserts) {
      db.fire("UPDATE", "app_state", { new: { state: write.state, updated_at: write.updated_at } });
    }
    expect(onBoard).not.toHaveBeenCalled();

    // Another device puts the first values back, at its own time.
    db.fire("UPDATE", "app_state", { new: { state: nonCardsOf(first), updated_at: "2030-01-01T00:00:00.000Z" } });

    expect(onBoard).toHaveBeenCalledTimes(1);
    expect(onBoard.mock.calls[0]![0]).toEqual(nonCardsOf(first));
    expect(onBoard.mock.calls[0]![1]).toEqual(nonCardsOf(second));
  });

  it("drops the late echo of our own delete when the card has been created again since", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity); // delete, confirmed
    await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity); // undo: created again
    expect(db.rows.has("card-1")).toBe(true);

    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } }); // the delete's event, late
    expect(onCards).not.toHaveBeenCalled();

    // The snapshot still holds the new card: saving again inserts nothing.
    db.calls.cardInserts.length = 0;
    await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity);
    expect(db.calls.cardInserts).toHaveLength(0);

    // Only that one event is taken as ours. The next delete is someone else's.
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [], removes: ["card-1"] });
  });

  it("the event of our own delete is still known as ours when it arrives long after the card was created again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const card = makeCard("card-1");
      const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

      await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity); // delete, confirmed
      vi.setSystemTime(Date.now() + 5_000);
      await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity); // undo: created again
      // The delete's event is very late: well past the usual wait for it.
      vi.setSystemTime(Date.now() + 10 * 60_000);
      db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });

      // It does not remove the new card, here or in the snapshot.
      expect(onCards).not.toHaveBeenCalled();
      db.calls.cardInserts.length = 0;
      await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity);
      expect(db.calls.cardInserts).toHaveLength(0);

      // Only that one event is owed. The next delete is someone else's.
      db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
      expect(onCards).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("without the card being created again, the wait for our delete's event still runs out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const card = makeCard("card-1");
      const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
      await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity); // delete, confirmed; its event is lost
      vi.setSystemTime(Date.now() + 2 * 60_000);

      // Another device creates the card again and later deletes it. That
      // delete is not taken for our lost event.
      db.fire("INSERT", "cards", { new: { user_id: "user-123", id: "card-1", card_json: card, version: 1, updated_at: "2030-01-01T00:00:00.000Z" } });
      onCards.mockClear();
      db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
      expect(onCards).toHaveBeenCalledTimes(1);
      expect(onCards.mock.calls[0]![0]).toMatchObject({ removes: ["card-1"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the late echo of our own card update after the card was deleted and created again", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const edited = { ...card, title: "Edited here" };

    await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, Infinity); // version 3
    const sent = db.calls.cardUpdates[0]!.payload;
    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity); // deleted
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity); // created again, version 1

    // The update's event arrives last. Its version (3) is above the new row's.
    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: reordered(edited), version: 3, updated_at: sent.updated_at } });

    expect(onCards).not.toHaveBeenCalled();
  });

  it("knows its own update when the response was lost but the write landed", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const edited = { ...card, title: "Edited here" };
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    db.hooks.loseResponse = (kind) => kind === "update";
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, Infinity)).toBe(false);
    db.hooks.loseResponse = undefined;

    // The write is on the server, and its event arrives.
    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: reordered(edited), version: 3 } });
    expect(onCards).not.toHaveBeenCalled();

    // The snapshot took the event: the retry has nothing left to write.
    await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, Infinity);
    expect(db.calls.cardUpdates).toHaveLength(1);
    consoleSpy.mockRestore();
  });

  it("knows its own delete when the response was lost but the delete landed", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    db.hooks.loseResponse = (kind) => kind === "delete";
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(false);
    db.hooks.loseResponse = undefined;

    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    // Delivered, it would strip the card from the undo history.
    expect(onCards).not.toHaveBeenCalled();

    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity);
    expect(db.calls.cardDeletes).toHaveLength(1);
    consoleSpy.mockRestore();
  });

  it("a write that failed outright is found not to have landed when the next save starts", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // The delete fails outright: the card is still on the server.
    db.hooks.loseResponse = (kind) => kind === "delete";
    const realDelete = db.rows.get("card-1")!;
    db.hooks.cardWrite = () => { db.rows.set("card-1", realDelete); };
    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity);
    db.hooks.loseResponse = undefined;
    db.hooks.cardWrite = undefined;

    // The user undoes the delete, and that state saves (nothing to write).
    // The save first asks the server what became of the delete.
    await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity);
    expect(db.calls.cardChecks).toEqual([["card-1"]]);
    expect(db.calls.cardInserts).toHaveLength(0);

    // Another device now deletes the card. This one is not ours.
    db.rows.delete("card-1");
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ removes: ["card-1"] });
    consoleSpy.mockRestore();
  });

  it("drops the late echo of our own insert when the card has been deleted again since", async () => {
    const { db, sync, onCards } = await subscribed();
    const card = makeCard("card-new");

    await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity); // inserted
    const sent = db.calls.cardInserts[0]![0]!;
    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity); // deleted again

    // The insert's event arrives only now. Delivered, it would bring the card back.
    db.fire("INSERT", "cards", { new: { id: "card-new", card_json: reordered(card), version: 1, updated_at: sent.updated_at } });
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-new" } });
    expect(onCards).not.toHaveBeenCalled();

    // Another writer's insert of the same id, at its own time, is delivered.
    db.fire("INSERT", "cards", { new: { id: "card-new", card_json: card, version: 1, updated_at: "2030-01-01T00:00:00.000Z" } });
    expect(onCards).toHaveBeenCalledTimes(1);
  });

  it("stops waiting for a delete's event once the card is seen inserted again", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity); // our delete; its event is lost
    await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity); // created again
    const sent = db.calls.cardInserts[0]![0]!;
    db.fire("INSERT", "cards", { new: { id: "card-1", card_json: card, version: 1, updated_at: sent.updated_at } });
    expect(onCards).not.toHaveBeenCalled();

    // Another writer deletes the new card within the minute. Every earlier
    // delete's event would have arrived before that INSERT, so this is theirs.
    db.rows.delete("card-1");
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [], removes: ["card-1"] });
  });

  // ── A write whose outcome was never learned ────────────────────────────────

  it("recognises its own update that landed without a response or an event, and saves the newer edit over it", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    db.hooks.loseResponse = (kind) => kind === "update";
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [{ ...card, title: "First edit" }] }, Infinity)).toBe(false);
    db.hooks.loseResponse = undefined;

    // No event arrives either. The user keeps typing, and that state saves.
    const second = { ...card, title: "Second edit" };
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [second] }, Infinity)).toBe(true);

    // Taken for another writer's change, the first edit would have been
    // handed to the app and merged over the second.
    expect(onCards).not.toHaveBeenCalled();
    expect(db.calls.cardChecks).toEqual([["card-1"]]);
    expect(db.rows.get("card-1")).toMatchObject({ version: 4, card_json: second });
    consoleSpy.mockRestore();
  });

  it("hands over another writer's change that went on top of a write with no response", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    db.hooks.loseResponse = (kind) => kind === "update";
    await sync.saveStateToSupabase({ ...baseState, cards: [{ ...card, title: "First edit" }] }, Infinity);
    db.hooks.loseResponse = undefined;
    const theirs = { ...card, title: "First edit", notes: "From elsewhere" };
    db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 4, updated_at: "2030-01-01T00:00:00.000Z" });

    const seq = sync.getSyncSeq();
    await sync.saveStateToSupabase({ ...baseState, cards: [{ ...card, title: "Second edit" }] }, seq);

    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [theirs], removes: [], bases: { "card-1": card } });
    expect(onCards.mock.calls[0]![0].seq).toBeGreaterThan(seq);
    // This state has not seen their change, so the card is left for the next save.
    expect(db.calls.cardUpdates).toHaveLength(1);
    expect(db.rows.get("card-1")!.card_json).toEqual(theirs);
    consoleSpy.mockRestore();
  });

  it("writes nothing while it cannot learn what became of an earlier write", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    db.hooks.loseResponse = (kind) => kind === "update";
    await sync.saveStateToSupabase({ ...baseState, cards: [{ ...card, title: "First edit" }] }, Infinity);
    db.hooks.loseResponse = undefined;
    db.hooks.failCardsCheck = () => true;

    const next = {
      ...baseState,
      settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations },
      cards: [{ ...card, title: "Second edit" }],
    };
    expect(await sync.saveStateToSupabase(next, Infinity)).toBe(false);
    expect(db.calls.cardUpdates).toHaveLength(1);
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(onCards).not.toHaveBeenCalled();

    // Once the server can be asked, the save goes through.
    db.hooks.failCardsCheck = undefined;
    expect(await sync.saveStateToSupabase(next, Infinity)).toBe(true);
    expect(db.rows.get("card-1")).toMatchObject({ version: 4, card_json: next.cards[0] });
    consoleSpy.mockRestore();
  });

  it("a request that throws does not stop the other writes of the save, and is settled by the next", async () => {
    const a = makeCard("card-a");
    const b = makeCard("card-b");
    const { db, sync, onCards } = await subscribed([
      { id: "card-a", card_json: a, version: 1 },
      { id: "card-b", card_json: b, version: 1 },
    ]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const state = { ...baseState, cards: [{ ...a, title: "A edited" }, { ...b, title: "B edited" }] };

    db.hooks.throwUpdate = (id) => id === "card-a";
    expect(await sync.saveStateToSupabase(state, Infinity)).toBe(false);
    db.hooks.throwUpdate = undefined;
    expect(db.rows.get("card-b")).toMatchObject({ version: 2, card_json: state.cards[1] });

    // card-a's write did land. The next save learns that and has nothing to send.
    expect(await sync.saveStateToSupabase(state, Infinity)).toBe(true);
    expect(db.calls.cardUpdates).toHaveLength(2);
    expect(onCards).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it("does not record an insert that landed without its response with content the server never took", async () => {
    const { db, sync, onCards } = await subscribed();
    const card = makeCard("card-new");
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    db.hooks.loseResponse = (kind) => kind === "insert";
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity)).toBe(false);
    db.hooks.loseResponse = undefined;

    // The user edits the new card before the retry.
    const edited = { ...card, title: "Edited before the retry" };
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, Infinity)).toBe(true);

    // The retry must not no-op on the duplicate and call the edit saved.
    expect(db.rows.get("card-new")).toMatchObject({ version: 2, card_json: edited });
    expect(onCards).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it("an insert that finds the card already on the server takes the server's row, not its own content", async () => {
    const { db, sync, onCards } = await subscribed();
    const theirs = makeCard("card-x", { title: "Theirs" });
    db.rows.set("card-x", { id: "card-x", card_json: theirs, version: 3, updated_at: "2030-01-01T00:00:00.000Z" });
    const mine = makeCard("card-x", { title: "Mine" });

    // The insert is skipped as a duplicate. That is not a save.
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [mine] }, Infinity)).toBe(false);
    expect(db.rows.get("card-x")!.card_json).toEqual(theirs);
    expect(onCards).not.toHaveBeenCalled();

    // The next save asks what the row holds and hands it to the app.
    const seq = sync.getSyncSeq();
    await sync.saveStateToSupabase({ ...baseState, cards: [mine] }, seq);
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [theirs], removes: [] });
    expect(db.calls.cardUpdates).toHaveLength(0);
    expect(db.calls.cardInserts).toHaveLength(1);
  });

  it("an insert's response does not put back a card another writer deleted while it was in flight", async () => {
    const { db, sync, onCards } = await subscribed();
    const card = makeCard("card-new");

    // The insert commits, its event arrives, another writer deletes the card
    // and that event arrives too, all before the insert's response.
    db.hooks.cardWrite = (_kind, id) => {
      db.hooks.cardWrite = undefined;
      const row = db.rows.get(id)!;
      db.fire("INSERT", "cards", { new: { id, card_json: row.card_json, version: 1, updated_at: row.updated_at } });
      db.rows.delete(id);
      db.fire("DELETE", "cards", { old: { user_id: "user-123", id } });
    };
    await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity);
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [], removes: ["card-new"] });

    // No entry is left for a row the server does not have: a later state
    // without the card has nothing to delete.
    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity);
    expect(db.calls.cardDeletes).toHaveLength(0);
  });

  it("our own delete that finds the card already deleted elsewhere tells the app nothing", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

    // Another device deleted it. That event has not arrived.
    db.rows.delete("card-1");
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(true);
    // Told of a removal, the app would strip the card from the undo history.
    expect(onCards).not.toHaveBeenCalled();

    // Undo puts the card back, and the save creates it again.
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity)).toBe(true);
    expect(db.rows.get("card-1")).toMatchObject({ version: 1 });

    // The other device's delete event arrives late. It removed the old row,
    // not the one just created.
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    expect(onCards).not.toHaveBeenCalled();
    await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity);
    expect(db.calls.cardInserts).toHaveLength(1);
  });

  it("a delete that landed without its response or its event is not later read as another device's", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    db.hooks.loseResponse = (kind) => kind === "delete";
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(false);
    db.hooks.loseResponse = undefined;
    expect(db.rows.has("card-1")).toBe(false);

    // The next save learns the delete landed, and tells the app nothing.
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(true);
    expect(db.calls.cardDeletes).toHaveLength(1);
    // The user undoes the delete: the card is created again.
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity)).toBe(true);

    // The first delete's event arrives only now. It removed the old row.
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    expect(onCards).not.toHaveBeenCalled();
    expect(db.rows.has("card-1")).toBe(true);
    consoleSpy.mockRestore();
  });

  it("after a board save whose response was lost, putting the setting back is still written", async () => {
    const { db, sync } = await subscribed();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const toggled = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };

    db.hooks.loseResponse = (kind) => kind === "board";
    expect(await sync.saveStateToSupabase(toggled, Infinity)).toBe(false);
    db.hooks.loseResponse = undefined;
    expect(db.currentBlob()).toEqual(nonCardsOf(toggled)); // it landed

    // The user puts the setting back. That is the board the server last
    // confirmed, but the server may hold the other one, and does.
    expect(await sync.saveStateToSupabase(baseState, Infinity)).toBe(true);
    expect(db.currentBlob()).toEqual(nonCardsOf(baseState));

    // Settled: saving the same board again writes nothing.
    await sync.saveStateToSupabase(baseState, Infinity);
    expect(db.calls.blobUpserts).toHaveLength(2);
    consoleSpy.mockRestore();
  });

  it("a late event of our own board save, after a lost response, settles what the server holds", async () => {
    const { db, sync, onBoard } = await subscribed();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const toggled = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };

    db.hooks.loseResponse = (kind) => kind === "board";
    await sync.saveStateToSupabase(toggled, Infinity);
    db.hooks.loseResponse = undefined;
    const sent = db.calls.blobUpserts[0]!;
    db.fire("UPDATE", "app_state", { new: { state: reordered(sent.state as object), updated_at: sent.updated_at } });
    expect(onBoard).not.toHaveBeenCalled();

    // The server is known to hold the toggled board: saving it writes nothing.
    expect(await sync.saveStateToSupabase(toggled, Infinity)).toBe(true);
    expect(db.calls.blobUpserts).toHaveLength(1);
    consoleSpy.mockRestore();
  });

  it("a delete request that throws is settled by the next save too", async () => {
    const a = makeCard("card-a");
    const b = makeCard("card-b");
    const { db, sync, onCards } = await subscribed([
      { id: "card-a", card_json: a, version: 1 },
      { id: "card-b", card_json: b, version: 1 },
    ]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    db.hooks.throwDelete = (id) => id === "card-a";
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(false);
    db.hooks.throwDelete = undefined;
    expect(db.rows.size).toBe(0); // both deletes ran; card-a's landed without an answer

    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(true);
    expect(db.calls.cardDeletes).toHaveLength(2);
    expect(onCards).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  // The request threw after the server had applied the write. The next save
  // reads the board row before it writes (a save that failed may mean the
  // connection was down, so the server is read first), finds its own write
  // there and does not send it a second time. A write that did not land is
  // sent again: see sync-safety.test.ts, "a board write that got no answer".
  it("a board save whose request throws fails the save without throwing, and the next save finds that it landed", async () => {
    const { db, sync, onBoard } = await subscribed();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const card = makeCard("card-new");
    const toggled = {
      ...baseState,
      settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations },
      cards: [card],
    };

    db.hooks.throwBoard = () => true;
    expect(await sync.saveStateToSupabase(toggled, Infinity)).toBe(false);
    db.hooks.throwBoard = undefined;
    // The card writes of that save still ran.
    expect(db.rows.has("card-new")).toBe(true);

    expect(await sync.saveStateToSupabase(toggled, Infinity)).toBe(true);
    expect(db.calls.blobUpserts).toHaveLength(1);
    expect(db.currentBlob()).toMatchObject({ settings: { celebrations: toggled.settings.celebrations } });
    // Its own board is not handed back to the app as someone else's.
    expect(onBoard).not.toHaveBeenCalled();
    consoleSpy.mockRestore();
  });

  it("tells the app when a card it was updating, with no answer, has been deleted elsewhere", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const edited = { ...card, title: "Edited here" };

    db.hooks.loseResponse = (kind) => kind === "update";
    await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, Infinity);
    db.hooks.loseResponse = undefined;
    db.rows.delete("card-1"); // another device deletes it; no event arrives

    const seq = sync.getSyncSeq();
    await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, seq);
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [], removes: ["card-1"] });
    // This state, from before the removal, must not create the card again.
    expect(db.calls.cardInserts).toHaveLength(0);
    consoleSpy.mockRestore();
  });

  it("a card deleted and created again elsewhere, at the same version number, is not taken for our write not landing", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const edited = { ...card, title: "Edited here" };

    // Our update fails outright: the row stays at version 2.
    db.hooks.loseResponse = (kind) => kind === "update";
    const kept = db.rows.get("card-1")!;
    db.hooks.cardWrite = () => { db.rows.set("card-1", { ...kept }); };
    await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, Infinity);
    db.hooks.loseResponse = undefined;
    db.hooks.cardWrite = undefined;

    // Another writer deletes the card and creates it again. Its versions
    // start over and reach 2 with other content. No event arrives.
    const theirs = { ...card, title: "Created again elsewhere", notes: "Different card" };
    db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 2, updated_at: "2030-01-01T00:00:00.000Z" });

    // The next save asks about its earlier write. The version matches the
    // snapshot but the content does not: this is their card, and it is handed
    // to the app instead of being overwritten.
    await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, sync.getSyncSeq());
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [theirs], bases: { "card-1": card } });
    expect(db.rows.get("card-1")!.card_json).toEqual(theirs);
    consoleSpy.mockRestore();
  });

  it("a save of an older state does not create cards again, however many were deleted elsewhere since", async () => {
    const cards = Array.from({ length: 2100 }, (_, i) => makeCard(`card-${i}`));
    const { db, sync, onCards } = await subscribed(cards.map((c) => ({ id: c.id, card_json: c, version: 1 })));
    const before = sync.getSyncSeq();

    // Another device deletes every card.
    for (const c of cards) {
      db.rows.delete(c.id);
      db.fire("DELETE", "cards", { old: { user_id: "user-123", id: c.id } });
    }
    expect(onCards).toHaveBeenCalledTimes(2100);

    // Two saves that were queued with the state from before the deletes.
    await sync.saveStateToSupabase({ ...baseState, cards }, before);
    await sync.saveStateToSupabase({ ...baseState, cards }, before);
    expect(db.calls.cardInserts).toHaveLength(0);
    expect(db.rows.size).toBe(0);
  });

  it("keeps a change that arrives by realtime while it is asking about an earlier write", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const edited = { ...card, title: "Edited here" };

    db.hooks.loseResponse = (kind) => kind === "update";
    await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, Infinity); // landed at version 3
    db.hooks.loseResponse = undefined;

    // While the next save is asking what the row holds, another writer
    // changes it (version 4) and that event arrives before the answer, which
    // still shows version 3.
    const theirs = { ...edited, notes: "From elsewhere" };
    db.hooks.cardsCheck = () => {
      db.hooks.cardsCheck = undefined;
      db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 4, updated_at: "2030-01-01T00:00:00.000Z" });
      db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: theirs, version: 4, updated_at: "2030-01-01T00:00:00.000Z" } });
    };
    const seq = sync.getSyncSeq();
    await sync.saveStateToSupabase({ ...baseState, cards: [edited] }, seq);
    expect(onCards).toHaveBeenCalledTimes(1);

    // The snapshot kept version 4: the next edit goes in at the first attempt.
    const merged = { ...theirs, title: "Edited again" };
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [merged] }, Infinity)).toBe(true);
    expect(db.calls.cardUpdates.at(-1)!.filters.version).toBe(4);
    expect(db.rows.get("card-1")).toMatchObject({ version: 5, card_json: merged });
    consoleSpy.mockRestore();
  });

  it("a reset while it is asking about an earlier write stops the save before anything is written", async () => {
    const card = makeCard("card-1");
    const { db, sync } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    db.hooks.loseResponse = (kind) => kind === "update";
    await sync.saveStateToSupabase({ ...baseState, cards: [{ ...card, title: "Edited here" }] }, Infinity);
    db.hooks.loseResponse = undefined;

    db.hooks.cardsCheck = () => sync.resetCloudSyncState();
    const next = {
      ...baseState,
      settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations },
      cards: [{ ...card, title: "Edited again" }],
    };
    expect(await sync.saveStateToSupabase(next, Infinity)).toBe(false);
    expect(db.calls.blobUpserts).toHaveLength(0);
    expect(db.calls.cardUpdates).toHaveLength(1);
    consoleSpy.mockRestore();
  });

  it("a card another writer edited and then deleted, while our delete was on its way, ends up deleted here too", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const theirs = { ...card, notes: "From elsewhere" };

    // Their edit (version 3) and their delete are both committed before our
    // delete reaches the server, and both events arrive before our response.
    db.hooks.cardWriteArrives = () => {
      db.hooks.cardWriteArrives = undefined;
      db.rows.delete("card-1");
      db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: theirs, version: 3, updated_at: "2030-01-01T00:00:00.000Z" } });
      db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    };
    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity);

    // Their edit put the card back on screen (the server's change beats a
    // local delete), so their delete has to be passed on as well. Kept
    // quiet, the card would stay on screen and the next save would create it
    // again on the server.
    expect(onCards).toHaveBeenCalledTimes(2);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [theirs] });
    expect(onCards.mock.calls[1]![0]).toMatchObject({ upserts: [], removes: ["card-1"] });
  });

  it("the same when only their edit's event has arrived by the time our delete finds the card gone", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const theirs = { ...card, notes: "From elsewhere" };

    db.hooks.cardWriteArrives = () => {
      db.hooks.cardWriteArrives = undefined;
      db.rows.delete("card-1");
      db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: theirs, version: 3, updated_at: "2030-01-01T00:00:00.000Z" } });
    };
    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity);
    expect(onCards).toHaveBeenCalledTimes(2);
    expect(onCards.mock.calls[1]![0]).toMatchObject({ upserts: [], removes: ["card-1"] });

    // Their delete's event, arriving afterwards, has nothing left to do.
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    expect(onCards).toHaveBeenCalledTimes(2);
  });

  it("our delete finding the card gone stays silent when the other writer's delete event arrives while the row is being fetched", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

    // Another device has deleted the card; its event is still on its way.
    db.rows.delete("card-1");
    db.hooks.conflictFetch = () => {
      db.hooks.conflictFetch = undefined;
      db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    };
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(true);
    // Told nothing: the user deleted it too, and Undo must bring it back.
    expect(onCards).not.toHaveBeenCalled();

    // Undone: the card is created again, and the late event of the other
    // device's delete (already taken) does not remove it.
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [card] }, sync.getSyncSeq())).toBe(true);
    expect(db.rows.has("card-1")).toBe(true);
  });

  it("a conflict fetch that throws fails the save without rejecting it", async () => {
    const card = makeCard("card-1");
    const { db, sync } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    db.rows.set("card-1", { id: "card-1", card_json: { ...card, notes: "Theirs" }, version: 3 });
    db.hooks.conflictFetch = () => {
      throw new Error("connection reset");
    };
    await expect(sync.saveStateToSupabase({ ...baseState, cards: [{ ...card, title: "Mine" }] }, Infinity)).resolves.toBe(false);
    consoleSpy.mockRestore();
  });

  it("the check of earlier writes is asked in batches, fails the save if it throws, and knows its own writes however many there were", async () => {
    const { db, sync, onCards } = await subscribed();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cards = Array.from({ length: 250 }, (_, i) => makeCard(`new-${i}`));

    // One save creates 250 cards. They land; the answer is lost.
    db.hooks.loseResponse = (kind) => kind === "insert";
    await sync.saveStateToSupabase({ ...baseState, cards }, Infinity);
    db.hooks.loseResponse = undefined;
    expect(db.rows.size).toBe(250);

    // A check that throws: the save fails and writes nothing.
    db.hooks.cardsCheck = () => {
      db.hooks.cardsCheck = undefined;
      throw new Error("connection reset");
    };
    await expect(sync.saveStateToSupabase({ ...baseState, cards }, Infinity)).resolves.toBe(false);
    const checksAfterThrow = db.calls.cardChecks.length;

    // The next one asks in batches of 100 and finds all 250 to be its own.
    expect(await sync.saveStateToSupabase({ ...baseState, cards }, Infinity)).toBe(true);
    expect(db.calls.cardChecks.length - checksAfterThrow).toBe(3);
    expect(onCards).not.toHaveBeenCalled();
    expect(db.calls.cardInserts).toHaveLength(1);
    consoleSpy.mockRestore();
  });

  it("a delete with no answer does not hide another writer's later delete of a card that had come back", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // Our delete fails outright: the card is still on the server.
    db.hooks.loseResponse = (kind) => kind === "delete";
    const kept = db.rows.get("card-1")!;
    db.hooks.cardWrite = () => { db.rows.set("card-1", kept); };
    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity);
    db.hooks.loseResponse = undefined;
    db.hooks.cardWrite = undefined;

    // Another writer edits the card, which puts it back on screen here, and
    // then deletes it. That delete's event is lost.
    const theirs = { ...card, notes: "From elsewhere" };
    db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 3 });
    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: theirs, version: 3, updated_at: "2030-01-01T00:00:00.000Z" } });
    expect(onCards).toHaveBeenCalledTimes(1);
    db.rows.delete("card-1");

    // The next save asks about our delete, finds the row gone, and must not
    // take that for its own doing: the app is showing the card.
    await sync.saveStateToSupabase({ ...baseState, cards: [theirs] }, sync.getSyncSeq());
    expect(onCards).toHaveBeenCalledTimes(2);
    expect(onCards.mock.calls[1]![0]).toMatchObject({ upserts: [], removes: ["card-1"] });
    expect(db.calls.cardInserts).toHaveLength(0);
    consoleSpy.mockRestore();
  });

  it("a card created again elsewhere while our delete was being answered keeps its place in the snapshot, whatever its version", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 1 }]);
    const again = { ...card, title: "Created again elsewhere" };

    // Our delete lands. Before its response arrives, its own event and the
    // event of another writer creating the card again (version 1 again) do.
    db.hooks.cardWrite = () => {
      db.hooks.cardWrite = undefined;
      db.rows.set("card-1", { id: "card-1", card_json: again, version: 1, updated_at: "2030-01-01T00:00:00.000Z" });
      db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
      db.fire("INSERT", "cards", { new: { id: "card-1", card_json: again, version: 1, updated_at: "2030-01-01T00:00:00.000Z" } });
    };
    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity);
    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [again] });

    // The user deletes the new card too. With its snapshot entry lost to the
    // first delete's response, this save would send nothing and the card
    // would stay on the server.
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, sync.getSyncSeq())).toBe(true);
    expect(db.calls.cardDeletes).toHaveLength(2);
    expect(db.rows.has("card-1")).toBe(false);
  });

  it("another writer's insert ends the wait for our delete's event, so a later delete from elsewhere is passed on", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

    await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity); // our delete; its event is lost

    // Another writer creates the card again, then deletes it.
    const again = { ...card, title: "Created again elsewhere" };
    db.rows.set("card-1", { id: "card-1", card_json: again, version: 1, updated_at: "2030-01-01T00:00:00.000Z" });
    db.fire("INSERT", "cards", { new: { id: "card-1", card_json: again, version: 1, updated_at: "2030-01-01T00:00:00.000Z" } });
    expect(onCards).toHaveBeenCalledTimes(1);
    db.rows.delete("card-1");
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });

    // Taken for our own delete's late event, the card would stay here with
    // no row on the server.
    expect(onCards).toHaveBeenCalledTimes(2);
    expect(onCards.mock.calls[1]![0]).toMatchObject({ upserts: [], removes: ["card-1"] });
  });

  it("a board save whose event came first and whose answer was an error does not take another writer's same board for its own", async () => {
    const { db, sync, onBoard } = await subscribed();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ours = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };

    // Our write lands, its event arrives during the write, the answer is an error.
    db.hooks.loseResponse = (kind) => kind === "board";
    db.hooks.blobWrite = () => {
      db.hooks.blobWrite = undefined;
      db.fire("UPDATE", "app_state", { new: { state: db.currentBlob(), updated_at: db.calls.blobUpserts.at(-1)!.updated_at } });
    };
    await sync.saveStateToSupabase(ours, Infinity);
    db.hooks.loseResponse = undefined;
    expect(onBoard).not.toHaveBeenCalled();

    // Another device changes a setting and then sets the board back to the
    // same content as our save. Both are its changes.
    const other = { ...nonCardsOf(ours), settings: { ...ours.settings, reducedMotionOverride: !ours.settings.reducedMotionOverride } };
    db.fire("UPDATE", "app_state", { new: { state: other, updated_at: "2030-01-01T00:00:00.000Z" } });
    db.fire("UPDATE", "app_state", { new: { state: nonCardsOf(ours), updated_at: "2030-01-01T00:00:01.000Z" } });
    expect(onBoard).toHaveBeenCalledTimes(2);
    expect(onBoard.mock.calls[1]![0]).toEqual(nonCardsOf(ours));
    consoleSpy.mockRestore();
  });

  it("the late event of an earlier save is not taken for the event of a later save of the same board", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await lateEventOfAnEarlierSave();
    } finally {
      vi.useRealTimers();
    }
  });

  async function lateEventOfAnEarlierSave() {
    const { db, sync, onBoard } = await subscribed();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ours = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };

    // Save 1 lands with no answer; its event is slow.
    db.hooks.loseResponse = (kind) => kind === "board";
    await sync.saveStateToSupabase(ours, Infinity);
    db.hooks.loseResponse = undefined;
    const first = db.calls.blobUpserts[0]!;
    // Saves are at least a debounce apart, so each carries its own time.
    vi.advanceTimersByTime(1_000);

    // Another device writes its board on top.
    const theirs = { ...nonCardsOf(ours), settings: { ...ours.settings, reducedMotionOverride: !ours.settings.reducedMotionOverride } };
    db.setBlob(theirs);

    // Save 2 writes ours again (the first outcome is unknown). While it is in
    // flight, save 1's event arrives, then theirs.
    db.hooks.blobWrite = () => {
      db.hooks.blobWrite = undefined;
      db.fire("UPDATE", "app_state", { new: { state: first.state, updated_at: first.updated_at } });
      db.fire("UPDATE", "app_state", { new: { state: theirs, updated_at: "2030-01-01T00:00:00.000Z" } });
    };
    expect(await sync.saveStateToSupabase(ours, Infinity)).toBe(true);
    expect(db.calls.blobUpserts).toHaveLength(2);

    // Theirs was committed before save 2, which replaced it. It is handed
    // over as the older board, and this client does not end up believing the
    // server holds theirs: saving ours again writes nothing, saving the
    // merged board does.
    expect(onBoard).toHaveBeenCalledTimes(1);
    await sync.saveStateToSupabase(ours, sync.getSyncSeq());
    expect(db.calls.blobUpserts).toHaveLength(2);
    expect(db.currentBlob()).toEqual(nonCardsOf(ours));
    consoleSpy.mockRestore();
  }

  it("a board event that matches a save with no answer is taken as ours once, not every time that content comes back", async () => {
    const { db, sync, onBoard } = await subscribed();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const ours = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };

    db.hooks.loseResponse = (kind) => kind === "board";
    await sync.saveStateToSupabase(ours, Infinity);
    db.hooks.loseResponse = undefined;
    const sent = db.calls.blobUpserts[0]!;
    db.fire("UPDATE", "app_state", { new: { state: sent.state, updated_at: sent.updated_at } });
    expect(onBoard).not.toHaveBeenCalled();

    // Another device changes a setting, then puts it back: its second board
    // has the same content as our save. Both are its changes, not our echo.
    const other = { ...nonCardsOf(ours), settings: { ...ours.settings, reducedMotionOverride: !ours.settings.reducedMotionOverride } };
    db.fire("UPDATE", "app_state", { new: { state: other, updated_at: "2030-01-01T00:00:00.000Z" } });
    db.fire("UPDATE", "app_state", { new: { state: nonCardsOf(ours), updated_at: "2030-01-01T00:00:01.000Z" } });
    expect(onBoard).toHaveBeenCalledTimes(2);
    expect(onBoard.mock.calls[1]![0]).toEqual(nonCardsOf(ours));
    consoleSpy.mockRestore();
  });

  // ── Order of events around our own writes ──────────────────────────────────

  it("another writer's board committed just before ours, arriving after our response, is merged as the older one", async () => {
    const { db, sync, onBoard } = await subscribed();
    const ours = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };
    const theirs = { ...nonCardsOf(baseState), settings: { ...baseState.settings, reducedMotionOverride: !baseState.settings.reducedMotionOverride } };

    // Our save is confirmed. Its own event is still on its way.
    expect(await sync.saveStateToSupabase(ours, Infinity)).toBe(true);
    // Theirs was committed before ours (ours replaced it) and only now arrives.
    db.fire("UPDATE", "app_state", { new: { state: theirs, updated_at: "2030-01-01T00:00:00.000Z" } });
    expect(onBoard).toHaveBeenCalledTimes(1);
    expect(onBoard.mock.calls[0]![0]).toEqual(theirs);
    // Merged against the board before our save. Against ours, the merge would
    // read their event as putting our setting back and revert it on screen.
    expect(onBoard.mock.calls[0]![1]).toEqual(nonCardsOf(baseState));

    // A second board from elsewhere, also from before ours, is merged against
    // the first: that is the board it replaced.
    const theirsNext = { ...theirs, settings: { ...theirs.settings, staleCardThreshold: theirs.settings.staleCardThreshold + 7 } };
    expect(theirsNext).not.toEqual(theirs);
    db.fire("UPDATE", "app_state", { new: { state: theirsNext, updated_at: "2030-01-01T00:00:00.500Z" } });
    expect(onBoard).toHaveBeenCalledTimes(2);
    expect(onBoard.mock.calls[1]![1]).toEqual(theirs);

    // The server holds ours: saving it again writes nothing.
    await sync.saveStateToSupabase(ours, Infinity);
    expect(db.calls.blobUpserts).toHaveLength(1);
    // The merged board carries their change as well, and is written.
    const merged = { ...ours, settings: { ...ours.settings, reducedMotionOverride: theirs.settings.reducedMotionOverride } };
    await sync.saveStateToSupabase(merged, Infinity);
    expect(db.calls.blobUpserts).toHaveLength(2);

    // Once our own events have arrived, a board from elsewhere is the newer
    // one again, and is merged against ours.
    for (const write of db.calls.blobUpserts) {
      db.fire("UPDATE", "app_state", { new: { state: write.state, updated_at: write.updated_at } });
    }
    expect(onBoard).toHaveBeenCalledTimes(2);
    const next = { ...nonCardsOf(merged), settings: { ...merged.settings, celebrations: baseState.settings.celebrations } };
    db.fire("UPDATE", "app_state", { new: { state: next, updated_at: "2030-01-01T00:00:01.000Z" } });
    expect(onBoard.mock.calls[2]![1]).toEqual(nonCardsOf(merged));
  });

  it("stops treating other writers' boards as older once our save's event is overdue", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { db, sync, onBoard } = await subscribed();
      const ours = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };
      await sync.saveStateToSupabase(ours, Infinity);
      vi.setSystemTime(Date.now() + 20_000);

      const theirs = { ...nonCardsOf(ours), settings: { ...ours.settings, reducedMotionOverride: !ours.settings.reducedMotionOverride } };
      db.fire("UPDATE", "app_state", { new: { state: theirs, updated_at: "2030-01-01T00:00:00.000Z" } });
      expect(onBoard.mock.calls[0]![1]).toEqual(nonCardsOf(ours));
    } finally {
      vi.useRealTimers();
    }
  });

  it("the late event of our own insert does not end the wait for a delete we sent after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { db, sync, onCards } = await subscribed();
      const card = makeCard("card-new");

      await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity); // created
      const firstInsert = db.calls.cardInserts[0]![0]!;
      vi.setSystemTime(Date.now() + 1000);
      await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity); // deleted
      vi.setSystemTime(Date.now() + 1000);
      await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity); // the delete undone: created again

      // The first insert's event arrives only now, then the delete's.
      db.fire("INSERT", "cards", { new: { id: "card-new", card_json: card, version: 1, updated_at: firstInsert.updated_at } });
      db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-new" } });

      // Read as another device's delete, it would remove the card the user
      // has just brought back.
      expect(onCards).not.toHaveBeenCalled();
      await sync.saveStateToSupabase({ ...baseState, cards: [card] }, Infinity);
      expect(db.calls.cardInserts).toHaveLength(2);
      expect(db.rows.has("card-new")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a late update event for a card this client has since deleted does not bring it back", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);

    // Another writer's edit lands (version 3). Its event is slow.
    const theirs = { ...card, notes: "From elsewhere" };
    db.rows.set("card-1", { id: "card-1", card_json: theirs, version: 3 });
    // Our own edit misses, and the save takes theirs in.
    await sync.saveStateToSupabase({ ...baseState, cards: [{ ...card, title: "Mine" }] }, Infinity);
    expect(onCards).toHaveBeenCalledTimes(1);
    // The user then deletes the card.
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [] }, Infinity)).toBe(true);
    expect(db.rows.has("card-1")).toBe(false);

    // The slow event arrives, then our delete's own.
    db.fire("UPDATE", "cards", { new: { id: "card-1", card_json: theirs, version: 3, updated_at: "2030-01-01T00:00:00.000Z" } });
    db.fire("DELETE", "cards", { old: { user_id: "user-123", id: "card-1" } });
    // Delivered, the update would show a card the server no longer has.
    expect(onCards).toHaveBeenCalledTimes(1);
  });

  it("another writer's board that lands during our board save is not replaced by our save's response", async () => {
    const { db, sync, onBoard } = await subscribed();
    const ours = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };
    const theirs = { ...nonCardsOf(baseState), settings: { ...baseState.settings, reducedMotionOverride: !baseState.settings.reducedMotionOverride } };

    // Our write commits, then theirs. Our own event, then theirs, both arrive
    // before our response.
    db.hooks.blobWrite = () => {
      db.hooks.blobWrite = undefined;
      db.fire("UPDATE", "app_state", {
        new: { state: reordered(db.currentBlob() as Record<string, unknown>), updated_at: db.calls.blobUpserts.at(-1)!.updated_at },
      });
      db.setBlob(theirs);
      db.fire("UPDATE", "app_state", { new: { state: theirs } });
    };
    await sync.saveStateToSupabase(ours, Infinity);
    expect(onBoard).toHaveBeenCalledTimes(1);
    expect(onBoard.mock.calls[0]![0]).toEqual(theirs);
    expect(onBoard.mock.calls[0]![1]).toEqual(nonCardsOf(ours)); // merged against ours, the board before theirs

    // The next change from elsewhere is merged against theirs, the board the
    // server holds, not against ours.
    const next = { ...theirs, settings: { ...theirs.settings, celebrations: !baseState.settings.celebrations } };
    db.fire("UPDATE", "app_state", { new: { state: next } });
    expect(onBoard.mock.calls[1]![1]).toEqual(theirs);
  });

  it("when our board save's event arrives after another writer's, ours is the board the server holds", async () => {
    const { db, sync, onBoard } = await subscribed();
    const ours = { ...baseState, settings: { ...baseState.settings, celebrations: !baseState.settings.celebrations } };
    const theirs = { ...nonCardsOf(baseState), settings: { ...baseState.settings, reducedMotionOverride: !baseState.settings.reducedMotionOverride } };

    // Theirs committed first and its event overtakes our response.
    db.hooks.blobWrite = () => {
      db.hooks.blobWrite = undefined;
      db.fire("UPDATE", "app_state", { new: { state: theirs } });
    };
    await sync.saveStateToSupabase(ours, Infinity);
    const sent = db.calls.blobUpserts[0]!;
    // Our own event arrives after the response.
    db.fire("UPDATE", "app_state", { new: { state: reordered(sent.state as object), updated_at: sent.updated_at } });
    expect(onBoard).toHaveBeenCalledTimes(1);

    const next = { ...nonCardsOf(ours), settings: { ...ours.settings, reducedMotionOverride: !ours.settings.reducedMotionOverride } };
    db.fire("UPDATE", "app_state", { new: { state: next } });
    expect(onBoard.mock.calls[1]![1]).toEqual(nonCardsOf(ours));
  });

  it("the snapshot never moves backwards when our write's response arrives after a newer version", async () => {
    const card = makeCard("card-1");
    const { db, sync, onCards } = await subscribed([{ id: "card-1", card_json: card, version: 2 }]);
    const ours = { ...card, title: "Edited here" };
    const theirs = { ...ours, notes: "Agent note" };

    // Before our update's response: its own echo (version 3), then an agent's
    // edit on top of it (version 4).
    db.hooks.cardWrite = (_kind, id) => {
      db.hooks.cardWrite = undefined;
      db.fire("UPDATE", "cards", { new: { id, card_json: ours, version: 3 } });
      db.rows.set(id, { id, card_json: theirs, version: 4 });
      db.fire("UPDATE", "cards", { new: { id, card_json: theirs, version: 4 } });
    };
    await sync.saveStateToSupabase({ ...baseState, cards: [ours] }, Infinity);

    expect(onCards).toHaveBeenCalledTimes(1);
    expect(onCards.mock.calls[0]![0]).toMatchObject({ upserts: [theirs], bases: { "card-1": ours } });

    // The next edit goes out against version 4 and lands. Against a snapshot
    // dragged back to version 3 it would miss and the agent's note would be
    // merged from the wrong base.
    const next = { ...theirs, title: "Edited again" };
    expect(await sync.saveStateToSupabase({ ...baseState, cards: [next] }, Infinity)).toBe(true);
    expect(db.calls.cardUpdates.at(-1)!.filters.version).toBe(4);
    expect(db.rows.get("card-1")).toMatchObject({ card_json: next, version: 5 });
    expect(onCards).toHaveBeenCalledTimes(1);
  });

  it("removes the channel on unsubscribe", async () => {
    const { db, unsubscribe } = await subscribed();
    unsubscribe?.();
    expect(db.supabase.removeChannel).toHaveBeenCalledWith(db.mockChannel);
  });
});

// The real hook over the real sync module: what reaches the server when a
// load fails, the user keeps working, and a later attempt gets through.
describe("a failed load, work done meanwhile, and a retry that answers", () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  async function mountBoard() {
    const db = makeDb({
      blob: nonCardsOf(baseState),
      rows: [
        { id: "server-1", card_json: makeCard("server-1"), version: 3 },
        { id: "server-2", card_json: makeCard("server-2"), version: 5 },
      ],
    });
    // The first load cannot reach the server.
    db.supabase.auth.getUser.mockRejectedValueOnce(new Error("offline"));
    vi.doMock("./supabase", () => ({ supabase: db.supabase, isSupabaseConfigured: () => true }));
    const { useAppState } = await import("./state");
    const hook = renderHook(() => useAppState("user-123"));
    await tick(10);
    // Makes the next request that asks who is signed in wait until released.
    const holdNext = () => {
      let release: () => void = () => {};
      db.supabase.auth.getUser.mockReturnValueOnce(
        new Promise((resolve) => {
          release = () => resolve({ data: { user: { id: "user-123" } } });
        })
      );
      return () => act(async () => { release(); await vi.advanceTimersByTimeAsync(10); });
    };
    return { db, hook, holdNext };
  }

  it("nothing is written while the server state is unknown; then the user's cards are added and no server card is touched", async () => {
    const { db, hook, holdNext } = await mountBoard();
    expect(hook.result.current.state.cards).toHaveLength(0);

    act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Typed while offline" }));
    await tick(1_500);
    expect(db.calls.cardInserts).toHaveLength(0);
    expect(db.calls.blobUpserts).toHaveLength(0);

    // The retry starts and is still reading when the user adds another card.
    const release = holdNext();
    await tick(600);
    expect(hook.result.current.state.cards).toHaveLength(1);
    act(() => hook.result.current.dispatch({ type: "ADD_CARD", column: "todo", title: "Typed during the retry" }));
    await release();

    expect(hook.result.current.state.cards.map((c) => c.title).sort()).toEqual(
      ["Card server-1", "Card server-2", "Typed during the retry", "Typed while offline"]
    );
    await tick(5_000);
    expect(db.calls.cardInserts.flat().map((row) => (row.card_json as Card).title).sort()).toEqual(
      ["Typed during the retry", "Typed while offline"]
    );
    expect(db.calls.cardDeletes).toHaveLength(0);
    expect(db.calls.cardUpdates).toHaveLength(0);
    expect(db.rows.size).toBe(4);

    // A change from another device afterwards is merged in. It must not make
    // this state, in any form, be saved over the server's cards.
    const edited = makeCard("server-1", { title: "Edited elsewhere" });
    db.rows.set("server-1", { id: "server-1", card_json: edited, version: 4, updated_at: "2030-01-01T00:00:00.000Z" });
    act(() => {
      db.fire("UPDATE", "cards", { new: { id: "server-1", card_json: edited, version: 4, updated_at: "2030-01-01T00:00:00.000Z" } });
    });
    await tick(5_000);
    expect(db.calls.cardDeletes).toHaveLength(0);
    expect(db.rows.size).toBe(4);
    expect(db.rows.get("server-1")!.card_json).toEqual(edited);
    expect(hook.result.current.state.cards.find((c) => c.id === "server-1")!.title).toBe("Edited elsewhere");
  });
});

describe("metrics sync (unchanged blob)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("loadMetricsFromSupabase returns metrics when they exist", async () => {
    vi.doMock("./supabase", () => ({
      supabase: {
        auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-123" } } }) },
        from: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({ data: { metrics: mockMetrics }, error: null }),
            }),
          }),
        }),
      },
    }));
    const { loadMetricsFromSupabase } = await import("./sync");
    expect(await loadMetricsFromSupabase()).toEqual(mockMetrics);
  });

  it("saveMetricsToSupabase upserts the metrics row", async () => {
    // A save reads the server's metrics before it writes (so it can merge
    // and never replace them). Here there is no row yet.
    const mockFrom = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          single: vi.fn().mockResolvedValue({ data: null, error: { code: "PGRST116" } }),
        }),
      }),
      upsert: vi.fn().mockResolvedValue({ error: null }),
    });
    vi.doMock("./supabase", () => ({
      supabase: {
        auth: { getUser: vi.fn().mockResolvedValue({ data: { user: { id: "user-123" } } }) },
        from: mockFrom,
      },
    }));
    const { saveMetricsToSupabase } = await import("./sync");
    expect(await saveMetricsToSupabase(mockMetrics)).toBe(true);
    expect(mockFrom).toHaveBeenCalledWith("metrics");
  });
});

describe("debounced sync functions", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("cancelPendingSaveToSupabase drops a queued save without flushing", async () => {
    // Regression test for the cloud-wipe race: the empty default state
    // queued at mount must be discardable so it can't overwrite real
    // cloud data after IMPORT_STATE arrives.
    const db = makeDb({ blob: nonCardsOf(baseState) });
    const { debouncedSaveToSupabase, cancelPendingSaveToSupabase } = await importSyncWith(db);

    debouncedSaveToSupabase(baseState, Infinity);
    cancelPendingSaveToSupabase();

    await vi.advanceTimersByTimeAsync(2000);

    expect(db.supabase.from).not.toHaveBeenCalled();
  });

  it("debouncedSaveToSupabase debounces saves", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState) });
    const sync = await importSyncWith(db);
    await sync.loadStateFromSupabase();
    db.supabase.from.mockClear();

    const edited = { ...baseState, settings: { ...baseState.settings, celebrations: false } };
    sync.debouncedSaveToSupabase(edited, sync.getSyncSeq());
    sync.debouncedSaveToSupabase(edited, sync.getSyncSeq());
    sync.debouncedSaveToSupabase(edited, sync.getSyncSeq());

    expect(db.supabase.from).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1);

    expect(db.calls.blobUpserts).toHaveLength(1);
  });

  it("a flush between the debounce timer and the idle callback still saves", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState) });
    const sync = await importSyncWith(db);
    await sync.loadStateFromSupabase();

    const edited = { ...baseState, settings: { ...baseState.settings, celebrations: false } };
    sync.debouncedSaveToSupabase(edited, sync.getSyncSeq());
    // The debounce has fired; the save itself is waiting for an idle moment.
    vi.advanceTimersToNextTimer();
    expect(db.calls.blobUpserts).toHaveLength(0);

    // The tab is hidden now.
    sync.flushSaveToSupabase();
    await vi.advanceTimersByTimeAsync(1);
    expect(db.calls.blobUpserts).toHaveLength(1);

    // And it is saved once, not again when the idle moment would have come.
    await vi.advanceTimersByTimeAsync(1000);
    expect(db.calls.blobUpserts).toHaveLength(1);
  });

  it("debouncedSaveMetricsToSupabase debounces independently", async () => {
    const db = makeDb({ blob: nonCardsOf(baseState) });
    // Metrics writes go through from("metrics") — extend the fake.
    const metricsUpserts: unknown[] = [];
    const origFrom = db.supabase.from.getMockImplementation()!;
    db.supabase.from.mockImplementation((table: string) => {
      if (table === "metrics") {
        return {
          // The save reads the row first; there is none yet.
          select: () => ({ eq: () => ({ single: async () => ({ data: null, error: { code: "PGRST116" } }) }) }),
          upsert: async (row: unknown) => { metricsUpserts.push(row); return { error: null }; },
        };
      }
      return origFrom(table);
    });

    const sync = await importSyncWith(db);
    await sync.loadStateFromSupabase();

    const edited = { ...baseState, settings: { ...baseState.settings, celebrations: false } };
    sync.debouncedSaveToSupabase(edited, sync.getSyncSeq());
    sync.debouncedSaveMetricsToSupabase(mockMetrics);

    await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1);

    expect(db.calls.blobUpserts).toHaveLength(1);
    expect(metricsUpserts).toHaveLength(1);
  });
});
