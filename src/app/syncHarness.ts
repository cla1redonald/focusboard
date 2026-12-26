/* eslint-disable @typescript-eslint/require-await -- the fake mirrors the Supabase client, whose methods all return promises */
import { vi } from "vitest";
import type { AppState, Card } from "./types";

// A stand-in for Supabase used by the sync tests that need more than
// sync.test.ts's own fake: lost answers, failed reads, and events fired by
// hand. Everything in it is invented data. Test files only: nothing in the
// app imports this.
export function makeCard(id: string, over: Partial<Card> = {}): Card {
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

export type DbRow = { id: string; card_json: Card; version: number; updated_at?: string };

export const baseState: AppState = {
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

export function nonCardsOf(state: AppState): Record<string, unknown> {
  const rest = { ...state } as Partial<AppState>;
  delete rest.cards;
  return rest as Record<string, unknown>;
}


/**
 * A fake Supabase client with a tiny in-memory cards table so the diff/CAS
 * logic is exercised against real(ish) server behavior: updates and deletes
 * only land when the version filter matches, exactly like Postgres.
 */
export function makeDb(
  opts: {
    blob?: Record<string, unknown> | null;
    rows?: DbRow[];
    blobError?: boolean;
    /**
     * Cut every read of the cards at this many rows, as the server does, and
     * answer reads made in pages. Without it no read is cut, and a read made
     * in pages fails.
     */
    rowCap?: number;
  } = {}
) {
  const rows = new Map<string, DbRow>((opts.rows ?? []).map((r) => [r.id, { ...r }]));
  let blob = opts.blob ?? null;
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
    /** Return true to make a read of all cards fail. */
    failCardsRead?: () => boolean;
    /** Return true to make one page of a read made in pages fail. `after`: the id the page starts after. */
    failCardsPage?: (after: string | undefined) => boolean;
    /** Return true to refuse a write outright: nothing is applied and the answer is an error. */
    refuseWrite?: (kind: "insert" | "update" | "delete" | "board") => boolean;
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
    let paged = false;
    let after: string | undefined;

    const allRows = () =>
      [...rows.values()].map((r) => ({ id: r.id, card_json: r.card_json, version: r.version, updated_at: r.updated_at }));

    const b: Record<string, unknown> = {
      select() {
        if (op === "update") {
          const row = rows.get(filters.id as string);
          calls.cardUpdates.push({ payload: updatePayload, filters: { ...filters } });
          if (hooks.refuseWrite?.("update")) return Promise.resolve(lost);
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
          const row = rows.get(filters.id as string);
          calls.cardDeletes.push({ filters: { ...filters } });
          if (row && row.version === filters.version) {
            rows.delete(row.id);
            hooks.cardWrite?.("delete", row.id);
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
      gt(_col: string, val: string) {
        after = val;
        return b;
      },
      order() {
        paged = true;
        return b;
      },
      limit() {
        return b;
      },
      maybeSingle: async () => {
        if (hooks.failCardFetch?.()) return { data: null, error: { code: "NETWORK", message: "fetch failed" } };
        const row = rows.get(filters.id as string);
        return {
          data: row ? { id: row.id, card_json: row.card_json, version: row.version } : null,
          error: null,
        };
      },
      // New-card writes use upsert with ignoreDuplicates (retry-idempotent
      // insert): existing rows are left untouched, like ON CONFLICT DO NOTHING.
      // The answer lists only the rows this call inserted, as the server's does.
      upsert(arr: Record<string, unknown>[]) {
        return {
          select: async () => {
            calls.cardInserts.push(arr);
            if (hooks.refuseWrite?.("insert")) return lost;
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
        return {
          data: ids
            .map((id) => rows.get(id))
            .filter((row): row is DbRow => row !== undefined)
            .map((row) => ({ id: row.id, card_json: row.card_json, version: row.version, updated_at: row.updated_at })),
          error: null,
        };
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
        if (paged) {
          data = data.sort((x, y) => (x.id < y.id ? -1 : 1)).filter((r) => after === undefined || r.id > after);
          if (opts.rowCap === undefined || hooks.failCardsPage?.(after)) {
            return Promise.resolve({ data: null, error: { code: "NETWORK", message: "page failed" } }).then(resolve, reject);
          }
        }
        if (opts.rowCap !== undefined) data = data.slice(0, opts.rowCap);
        calls.cardReads++;
        hooks.cardsRead?.();
        if (hooks.failCardsRead?.()) {
          return Promise.resolve({ data: null, error: { code: "NETWORK", message: "read failed" } }).then(resolve, reject);
        }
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
            if (hooks.refuseWrite?.("board")) return { error: lost.error };
            blob = row.state as Record<string, unknown>;
            blobUpdatedAt = row.updated_at as string;
            hooks.blobWrite?.();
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
    setBlob: (next: Record<string, unknown>, updatedAt?: string) => {
      blob = next;
      blobUpdatedAt = updatedAt;
    },
    mockChannel,
    fire: (event: string, table: string, payload: unknown) => channelHandlers[`${event}:${table}`]?.(payload),
  };
}

export const TEST_USER = "user-123";

/** A fresh copy of sync.ts wired to the fake. */
export async function importSyncWith(db: ReturnType<typeof makeDb>) {
  vi.doMock("./supabase", () => ({ supabase: db.supabase }));
  return await import("./sync");
}
