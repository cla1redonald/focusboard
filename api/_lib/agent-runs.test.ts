/**
 * Tests for the run records behind retry safety and undo (api/_lib/agent-runs.ts).
 * No database: the Postgres functions are stood in for by fakes.
 */

import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DurableRunStore,
  MEMORY_MAX_RUNS,
  MemoryRunStore,
  RUN_STALE_SECONDS,
  RunStoreError,
  UNDO_STALE_SECONDS,
  changesFrom,
  incompleteSummary,
  planUndo,
  resultFromJournal,
  sameJson,
  undoRun,
  type AgentRunStore,
  type CardBefore,
  type JournalEntry,
  type MutateOutcome,
  type RunRpc,
  type StepCard,
  type UndoDeps,
} from "./agent-runs.js";

const REPLY = { status: 200, body: { ok: true, data: { summary: "Added a card." } } };

// ── Journal builders ──────────────────────────────────────────────────────────

const before = (version: number, column: string, fields: CardBefore["fields"] = {}): CardBefore => ({ version, column, fields });
const intent = (seq: number, tool: string, targets: { cardId: string; before: CardBefore | null }[] = [], args: Record<string, unknown> = {}): JournalEntry =>
  ({ type: "intent", seq, tool, args, targets });
const outcome = (seq: number, cards: StepCard[], ok = true): JournalEntry => ({ type: "outcome", seq, ok, cards });
const card = (cardId: string, kind: StepCard["kind"], versionAfter: number | null, over: Partial<StepCard> = {}): StepCard =>
  ({ cardId, title: `Card ${cardId}`, kind, applied: "yes", versionAfter, ...over });

/** Start an undo that must be granted, and return the token that names this claim of it. */
async function claimUndo(store: AgentRunStore, runId = "run-00000001"): Promise<string> {
  const begin = await store.beginUndo("u1", runId);
  if (begin.outcome !== "claimed") throw new Error(`expected the undo to be granted, got ${begin.outcome}`);
  expect(begin.token).toMatch(/^.{8,}$/);
  return begin.token;
}

describe("MemoryRunStore", () => {
  let clock: number;
  let store: MemoryRunStore;
  beforeEach(() => {
    clock = 1_000_000;
    store = new MemoryRunStore(() => clock);
  });

  it("gives a new id to exactly one caller", async () => {
    const claims = await Promise.all(Array.from({ length: 5 }, () => store.claim("u1", "run-00000001", "h")));
    expect(claims.filter((c) => c.outcome === "claimed")).toHaveLength(1);
    expect(claims.filter((c) => c.outcome === "running")).toHaveLength(4);
  });

  it("replays the stored reply once the run has finished", async () => {
    await store.claim("u1", "run-00000001", "h");
    expect(await store.finish("u1", "run-00000001", REPLY)).toBe(true);
    expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "replay", reply: REPLY });
  });

  it("refuses an id reused for a different instruction", async () => {
    await store.claim("u1", "run-00000001", "h");
    expect(await store.claim("u1", "run-00000001", "other")).toEqual({ outcome: "mismatch" });
  });

  it("keeps each user's ids apart", async () => {
    await store.claim("u1", "run-00000001", "h");
    expect(await store.claim("u2", "run-00000001", "h")).toEqual({ outcome: "claimed" });
    expect(await store.beginUndo("u2", "run-00000002")).toEqual({ outcome: "not_found" });
  });

  it("closes a run that stopped reporting, and from then on accepts nothing from it", async () => {
    await store.claim("u1", "run-00000001", "h");
    const first = intent(1, "add_card", [], { title: "One" });
    expect(await store.append("u1", "run-00000001", first)).toBe(true);

    clock += (RUN_STALE_SECONDS - 1) * 1000;
    expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "running" });

    clock += 2000;
    expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "interrupted", journal: [first] });
    // The first run wakes up. Its writes are refused, so it must stop.
    expect(await store.append("u1", "run-00000001", outcome(1, []))).toBe(false);
    expect(await store.append("u1", "run-00000001", intent(2, "add_card"))).toBe(false);
    expect(await store.finish("u1", "run-00000001", REPLY)).toBe(false);
    // And every later retry sees the same thing.
    expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "interrupted", journal: [first] });
  });

  it("counts a run as alive for as long as it keeps writing", async () => {
    await store.claim("u1", "run-00000001", "h");
    for (let i = 1; i <= 5; i++) {
      clock += (RUN_STALE_SECONDS - 10) * 1000;
      expect(await store.append("u1", "run-00000001", intent(i, "add_card"))).toBe(true);
    }
    expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "running" });
  });

  it("accepts nothing for an id that was never claimed, or that already finished", async () => {
    expect(await store.append("u1", "run-00000009", intent(1, "add_card"))).toBe(false);
    expect(await store.finish("u1", "run-00000009", REPLY)).toBe(false);
    await store.claim("u1", "run-00000001", "h");
    await store.finish("u1", "run-00000001", REPLY);
    expect(await store.append("u1", "run-00000001", intent(1, "add_card"))).toBe(false);
    expect(await store.finish("u1", "run-00000001", { status: 500, body: {} })).toBe(false);
  });

  it("never drops a run or an undo that is still going to make room for a new one", async () => {
    // The oldest row is a run still at work. Fill the store to its limit behind it.
    await store.claim("u1", "run-active", "h");
    await store.claim("u1", "run-undoing", "h");
    await store.finish("u1", "run-undoing", REPLY);
    const undoing = await claimUndo(store, "run-undoing");
    await store.claim("u1", "run-finished", "h");
    await store.finish("u1", "run-finished", REPLY);
    for (let i = 0; i < MEMORY_MAX_RUNS; i++) {
      await store.claim("u2", `filler-${String(i).padStart(4, "0")}`, "h");
      await store.finish("u2", `filler-${String(i).padStart(4, "0")}`, REPLY);
    }
    // A retry of the active run is still told it is running, not handed a fresh claim.
    expect(await store.claim("u1", "run-active", "h")).toEqual({ outcome: "running" });
    expect(await store.append("u1", "run-active", intent(1, "add_card"))).toBe(true);
    expect(await store.finishUndo("u1", "run-undoing", undoing, { summary: "done" })).toBe(true);
    // The finished one was the oldest that could go, and it went.
    expect(store.has("u1", "run-finished")).toBe(false);
  });

  it("forgets runs after the retention period", async () => {
    await store.claim("u1", "run-00000001", "h");
    await store.finish("u1", "run-00000001", REPLY);
    clock += 8 * 86_400_000;
    await store.claim("u1", "run-00000002", "h");
    expect(store.has("u1", "run-00000001")).toBe(false);
  });

  it("keeps an old run while its undo is in progress, and forgets it once that undo has gone quiet", async () => {
    await store.claim("u1", "run-00000001", "h");
    await store.finish("u1", "run-00000001", REPLY);
    clock += 8 * 86_400_000;
    await store.beginUndo("u1", "run-00000001");
    await store.claim("u1", "run-00000002", "h");
    expect(store.has("u1", "run-00000001")).toBe(true);
    clock += RUN_STALE_SECONDS * 1000 + 1;
    await store.claim("u1", "run-00000003", "h");
    expect(store.has("u1", "run-00000001")).toBe(false);
  });

  it("has the same exception in the migration's clean-up", () => {
    // Reads the SQL as text: no test database runs it.
    const sql = readFileSync(new URL("../../supabase/migrations/20261225120000_ai_usage_and_agent_runs.sql", import.meta.url), "utf8");
    const claim = sql.slice(sql.indexOf("function public.fb_agent_run_claim("));
    const cleanUp = claim.slice(claim.indexOf("delete from public.agent_runs"), claim.indexOf("insert into")).replace(/\s+/g, " ");
    expect(cleanUp).toContain("created_at < now() - make_interval(days => p_retention_days)");
    // "is distinct from" and not "<>": undo_status is null on a run nobody has undone.
    expect(cleanUp).toContain("and (undo_status is distinct from 'running' or undo_started_at <= now() - make_interval(secs => p_stale_seconds))");
  });

  it("checks the undo's claim token in the migration, and replaces the versions that did not", () => {
    // Reads the SQL as text: no test database runs it.
    const sql = readFileSync(new URL("../../supabase/migrations/20261225120000_ai_usage_and_agent_runs.sql", import.meta.url), "utf8")
      .replace(/--.*$/gm, "").replace(/\s+/g, " ").toLowerCase();
    for (const name of ["finish_undo", "release_undo"]) {
      const start = sql.indexOf(`create or replace function public.fb_agent_run_${name}(`);
      expect(sql.slice(start, sql.indexOf("$$;", start))).toContain("and undo_status = 'running' and undo_token = p_token;");
    }
    expect(sql).toContain("drop function if exists public.fb_agent_run_finish_undo(uuid, text, jsonb);");
    expect(sql).toContain("drop function if exists public.fb_agent_run_release_undo(uuid, text);");
    expect(sql).toContain("add column if not exists undo_token uuid;");
  });

  it("leaves the migration's functions callable, and keeps callers out at the tables", () => {
    // On the hosted Postgres image a refused function call by anon or authenticated crashes the
    // database, so the tables must do the refusing. Text only: no test database runs the SQL.
    const sql = readFileSync(new URL("../../supabase/migrations/20261225120000_ai_usage_and_agent_runs.sql", import.meta.url), "utf8")
      .replace(/--.*$/gm, "").replace(/\s+/g, " ").toLowerCase();
    const functions = [...sql.matchAll(/create or replace function (public\.\w+)/g)].map((m) => m[1]);
    expect(functions).toHaveLength(8);
    expect(sql).not.toMatch(/revoke [^;]* on (all )?(function|routine)/);
    expect(sql).not.toContain("security definer");
    const restored = /grant execute on function ([^;]*) to public, anon, authenticated;/.exec(sql)?.[1] ?? "";
    for (const name of functions) {
      expect(restored).toContain(`${name}(`);
      expect(sql).toMatch(new RegExp(`grant execute on function ${name}\\([^)]*\\) to service_role;`));
    }
    for (const table of ["public.ai_usage", "public.agent_runs"]) {
      expect(sql).toContain(`alter table ${table} enable row level security;`);
      expect(sql).toContain(`revoke all on ${table} from anon, authenticated;`);
      // Supabase no longer grants new tables to service_role by itself.
      expect(sql).toContain(`grant select, insert, update, delete on ${table} to service_role;`);
    }
    expect(sql).not.toContain("create policy");
  });

  describe("undo", () => {
    const entries = [intent(1, "add_card"), outcome(1, [card("n1", "added", 1)])];
    beforeEach(async () => {
      await store.claim("u1", "run-00000001", "h");
      for (const entry of entries) await store.append("u1", "run-00000001", entry);
    });

    it("waits for a run that is still going", async () => {
      expect(await store.beginUndo("u1", "run-00000001")).toEqual({ outcome: "run_active" });
    });

    it("hands the journal to one undo at a time, then replays what that undo reported", async () => {
      await store.finish("u1", "run-00000001", REPLY);
      const begin = await store.beginUndo("u1", "run-00000001");
      expect(begin).toEqual({ outcome: "claimed", journal: entries, token: expect.any(String) });
      const token = (begin as { token: string }).token;
      expect(await store.beginUndo("u1", "run-00000001")).toEqual({ outcome: "undo_active" });
      expect(await store.finishUndo("u1", "run-00000001", token, { summary: "Undid 1." })).toBe(true);
      expect(await store.finishUndo("u1", "run-00000001", token, { summary: "again" })).toBe(false);
      expect(await store.beginUndo("u1", "run-00000001")).toEqual({ outcome: "replay", result: { summary: "Undid 1." } });
    });

    it("lets an undo that never finished be started again", async () => {
      await store.finish("u1", "run-00000001", REPLY);
      await store.beginUndo("u1", "run-00000001");
      clock += (UNDO_STALE_SECONDS + 1) * 1000;
      expect((await store.beginUndo("u1", "run-00000001")).outcome).toBe("claimed");
    });

    it("lets only the current claimant finish or release: an undo that was taken over changes nothing", async () => {
      await store.finish("u1", "run-00000001", REPLY);
      const first = await claimUndo(store);
      clock += (UNDO_STALE_SECONDS + 1) * 1000;
      const second = await claimUndo(store);
      expect(second).not.toBe(first);
      // The first undo wakes up. It must not close or free the second one's claim.
      expect(await store.finishUndo("u1", "run-00000001", first, { summary: "half done" })).toBe(false);
      expect(await store.releaseUndo("u1", "run-00000001", first)).toBe(false);
      expect(await store.beginUndo("u1", "run-00000001")).toEqual({ outcome: "undo_active" });
      expect(await store.finishUndo("u1", "run-00000001", second, { summary: "all back" })).toBe(true);
      expect(await store.beginUndo("u1", "run-00000001")).toEqual({ outcome: "replay", result: { summary: "all back" } });
    });

    it("closes a run that stopped reporting before undoing it, so the run cannot write during the undo", async () => {
      clock += (RUN_STALE_SECONDS + 1) * 1000;
      expect((await store.beginUndo("u1", "run-00000001")).outcome).toBe("claimed");
      expect(await store.append("u1", "run-00000001", intent(2, "add_card"))).toBe(false);
    });

    it("lets an undo that gave up its claim be started again at once, with nothing stored", async () => {
      await store.finish("u1", "run-00000001", REPLY);
      expect(await store.releaseUndo("u1", "run-00000001", await claimUndo(store))).toBe(true);
      // No waiting for the claim to go stale, and no stored result to replay.
      expect(await store.beginUndo("u1", "run-00000001")).toEqual({ outcome: "claimed", journal: entries, token: expect.any(String) });
    });

    it("does not reopen an undo that finished, or release one that was never started", async () => {
      await store.finish("u1", "run-00000001", REPLY);
      expect(await store.releaseUndo("u1", "run-00000001", "never-started")).toBe(false);
      const token = await claimUndo(store);
      expect(await store.releaseUndo("u2", "run-00000001", token)).toBe(false);
      await store.finishUndo("u1", "run-00000001", token, { summary: "Undid 1." });
      expect(await store.releaseUndo("u1", "run-00000001", token)).toBe(false);
      expect(await store.beginUndo("u1", "run-00000001")).toEqual({ outcome: "replay", result: { summary: "Undid 1." } });
    });
  });

  describe("giving an id back", () => {
    it("frees an id whose run did nothing, so the same id can run later", async () => {
      await store.claim("u1", "run-00000001", "h");
      expect(await store.abandon("u1", "run-00000001")).toBe(true);
      expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "claimed" });
    });

    it("keeps a run that wrote to its journal, or that finished, or that belongs to someone else", async () => {
      await store.claim("u1", "run-00000001", "h");
      await store.append("u1", "run-00000001", intent(1, "add_card"));
      expect(await store.abandon("u1", "run-00000001")).toBe(false);
      expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "running" });

      await store.claim("u1", "run-00000002", "h");
      await store.finish("u1", "run-00000002", REPLY);
      expect(await store.abandon("u1", "run-00000002")).toBe(false);
      expect(await store.claim("u1", "run-00000002", "h")).toEqual({ outcome: "replay", reply: REPLY });

      await store.claim("u1", "run-00000003", "h");
      expect(await store.abandon("u2", "run-00000003")).toBe(false);
      expect(await store.abandon("u1", "run-00000009")).toBe(false);
    });
  });
});

// ── The Postgres store and its fallback ───────────────────────────────────────

/** Fakes the fb_agent_run_* functions with a shared MemoryRunStore, in the JSON shapes the SQL returns. */
function fakeDatabase() {
  const shared = new MemoryRunStore();
  const calls: string[] = [];
  const rpc: RunRpc = async (fn, args) => {
    calls.push(fn);
    const user = args.p_user as string;
    const run = args.p_run as string;
    if (fn === "fb_agent_run_claim") {
      const claim = await shared.claim(user, run, args.p_instruction_hash as string);
      return { data: claim.outcome === "replay" ? { outcome: "replay", reply: claim.reply } : claim, error: null };
    }
    if (fn === "fb_agent_run_append") return { data: await shared.append(user, run, args.p_entry as JournalEntry), error: null };
    if (fn === "fb_agent_run_finish") return { data: await shared.finish(user, run, args.p_reply as never), error: null };
    if (fn === "fb_agent_run_begin_undo") return { data: await shared.beginUndo(user, run), error: null };
    if (fn === "fb_agent_run_finish_undo") return { data: await shared.finishUndo(user, run, args.p_token as string, args.p_result), error: null };
    if (fn === "fb_agent_run_release_undo") return { data: await shared.releaseUndo(user, run, args.p_token as string), error: null };
    if (fn === "fb_agent_run_abandon") return { data: await shared.abandon(user, run), error: null };
    return { data: null, error: { code: "PGRST202", message: "no such function" } };
  };
  return { rpc, calls };
}

describe("DurableRunStore", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("lets a second server instance see a run the first one made", async () => {
    const db = fakeDatabase();
    const instanceA = new DurableRunStore(db.rpc);
    const instanceB = new DurableRunStore(db.rpc);
    expect(await instanceA.claim("u1", "run-00000001", "h")).toEqual({ outcome: "claimed" });
    expect(await instanceB.claim("u1", "run-00000001", "h")).toEqual({ outcome: "running" });
    expect(await instanceA.append("u1", "run-00000001", intent(1, "add_card"))).toBe(true);
    expect(await instanceA.finish("u1", "run-00000001", REPLY)).toBe(true);
    expect(await instanceB.claim("u1", "run-00000001", "h")).toEqual({ outcome: "replay", reply: REPLY });
    expect((await instanceB.beginUndo("u1", "run-00000001")).outcome).toBe("claimed");
    expect(await instanceA.beginUndo("u1", "run-00000001")).toEqual({ outcome: "undo_active" });
  });

  it("releases an undo and gives an id back in the database, where every instance sees it", async () => {
    const db = fakeDatabase();
    const instanceA = new DurableRunStore(db.rpc);
    const instanceB = new DurableRunStore(db.rpc);
    await instanceA.claim("u1", "run-00000001", "h");
    await instanceA.finish("u1", "run-00000001", REPLY);
    expect(await instanceA.releaseUndo("u1", "run-00000001", await claimUndo(instanceA))).toBe(true);
    const result = { ok: true, restored: 1 };
    expect(await instanceB.finishUndo("u1", "run-00000001", await claimUndo(instanceB), result)).toBe(true);
    expect(await instanceA.beginUndo("u1", "run-00000001")).toMatchObject({ outcome: "replay", result });

    await instanceA.claim("u1", "run-00000002", "h");
    expect(await instanceA.abandon("u1", "run-00000002")).toBe(true);
    expect(await instanceB.claim("u1", "run-00000002", "h")).toEqual({ outcome: "claimed" });
    expect(db.calls).toContain("fb_agent_run_release_undo");
    expect(db.calls).toContain("fb_agent_run_abandon");
  });

  it("releases and gives back in memory for a run that started in memory", async () => {
    const store = new DurableRunStore(async () => null);
    await store.claim("u1", "run-00000001", "h");
    await store.finish("u1", "run-00000001", REPLY);
    expect(await store.releaseUndo("u1", "run-00000001", await claimUndo(store))).toBe(true);
    expect((await store.beginUndo("u1", "run-00000001")).outcome).toBe("claimed");
    await store.claim("u1", "run-00000002", "h");
    expect(await store.abandon("u1", "run-00000002")).toBe(true);
    expect(await store.claim("u1", "run-00000002", "h")).toEqual({ outcome: "claimed" });
  });

  it("refuses an undo answer it cannot read, instead of saying there is nothing to undo", async () => {
    for (const data of [{ outcome: "claimed", journal: [] }, { outcome: "new_word" }, null]) {
      const store = new DurableRunStore(async () => ({ data, error: null }));
      await expect(store.beginUndo("u1", "run-00000001")).rejects.toThrow(RunStoreError);
    }
  });

  it.each([
    ["the function does not exist", async () => ({ data: null, error: { code: "PGRST202", message: "missing" } })],
    ["the table does not exist", async () => ({ data: null, error: { code: "42P01", message: "missing" } })],
    ["the database is not configured", async () => null],
  ])("keeps runs in memory, and says so, when %s", async (_name, rpc) => {
    const store = new DurableRunStore(rpc as RunRpc);
    expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "claimed" });
    expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "running" });
    expect(await store.append("u1", "run-00000001", intent(1, "add_card"))).toBe(true);
    expect(await store.finish("u1", "run-00000001", REPLY)).toBe(true);
    expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "replay", reply: REPLY });
    expect((await store.beginUndo("u1", "run-00000001")).outcome).toBe("claimed");
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/keeping runs in memory/));
  });

  it.each([
    ["a database error", async () => ({ data: null, error: { code: "57014", message: "statement timeout" } })],
    ["a permission error", async () => ({ data: null, error: { code: "42501", message: "permission denied" } })],
    ["a thrown network error", async () => { throw new Error("fetch failed"); }],
  ])("refuses to claim on %s instead of quietly switching to memory", async (_name, rpc) => {
    const store = new DurableRunStore(rpc as RunRpc);
    await expect(store.claim("u1", "run-00000001", "h")).rejects.toBeInstanceOf(RunStoreError);
  });

  it("does not start a run when the claim gets an answer it cannot read, in memory or anywhere else", async () => {
    // The database function may have claimed the id. Claiming it again in memory would
    // let a second server instance, which gets the same odd answer, run it as well.
    const rpc = vi.fn(async () => ({ data: { outcome: "something newer" }, error: null }));
    const first = new DurableRunStore(rpc as RunRpc);
    const second = new DurableRunStore(rpc as RunRpc);
    await expect(first.claim("u1", "run-00000001", "h")).rejects.toBeInstanceOf(RunStoreError);
    await expect(second.claim("u1", "run-00000001", "h")).rejects.toBeInstanceOf(RunStoreError);
    await expect(first.claim("u1", "run-00000001", "h")).rejects.toBeInstanceOf(RunStoreError);
  });

  it("keeps a run that started in memory in memory, even after the database appears", async () => {
    const db = fakeDatabase();
    let migrated = false;
    const rpc: RunRpc = (fn, args) => (migrated ? db.rpc(fn, args) : Promise.resolve({ data: null, error: { code: "PGRST202" } }));
    const store = new DurableRunStore(rpc);
    await store.claim("u1", "run-00000001", "h");
    migrated = true;
    expect(await store.append("u1", "run-00000001", intent(1, "add_card"))).toBe(true);
    expect(await store.finish("u1", "run-00000001", REPLY)).toBe(true);
    expect(await store.claim("u1", "run-00000001", "h")).toEqual({ outcome: "replay", reply: REPLY });
    expect(db.calls).toEqual([]);
  });

  it("stops a database-backed run if a journal write gets an answer it cannot read", async () => {
    const db = fakeDatabase();
    let broken = false;
    const rpc: RunRpc = (fn, args) => (broken ? Promise.resolve({ data: null, error: { code: "PGRST202" } }) : db.rpc(fn, args));
    const store = new DurableRunStore(rpc);
    await store.claim("u1", "run-00000001", "h");
    broken = true;
    await expect(store.append("u1", "run-00000001", intent(1, "add_card"))).rejects.toBeInstanceOf(RunStoreError);
  });
});

// ── Reading a journal ─────────────────────────────────────────────────────────

describe("changesFrom and resultFromJournal", () => {
  const journal = [
    intent(1, "add_card", [], { title: "New" }),
    outcome(1, [card("n1", "added", 1, { title: "New" })]),
    intent(2, "move_cards", [{ cardId: "a", before: before(3, "todo") }, { cardId: "b", before: before(1, "todo") }]),
    outcome(2, [card("a", "moved", 4, { to: "doing" }), card("b", "moved", null, { applied: "no" })]),
    intent(3, "add_card", [], { title: "Half done" }),
  ];

  it("lists only the changes that are known to have happened", () => {
    expect(changesFrom(journal)).toEqual([
      { cardId: "n1", title: "New", kind: "added" },
      { cardId: "a", title: "Card a", kind: "moved", to: "doing" },
    ]);
  });

  it("rebuilds an interrupted run, and does not claim a step with no recorded outcome either way", () => {
    const result = resultFromJournal(journal);
    expect(result.outcome).toBe("interrupted");
    expect(result.stoppedAtCap).toBe(true);
    expect(result.steps.map((s) => [s.tool, s.ok])).toEqual([["add_card", true], ["move_cards", true], ["add_card", false]]);
    expect(result.steps[2].error).toMatch(/may or may not have been applied/);
    expect(result.summary).toMatch(/stopped before it finished/);
    expect(result.summary).toMatch(/Check the board before trying again/);
    expect(result.changes).toHaveLength(2);
  });

  it("says nothing was changed only when that is certain", () => {
    expect(incompleteSummary("model_error", 0, false)).toMatch(/Nothing was changed\. Try again\./);
    expect(incompleteSummary("interrupted", 0, true)).toMatch(/A change may have been made/);
    expect(resultFromJournal([intent(1, "add_card", [], { title: "Maybe" })]).summary).not.toMatch(/Nothing was changed/);
    expect(resultFromJournal([]).summary).toMatch(/Nothing was changed/);
  });
});

describe("planUndo", () => {
  it("archives a card the run added", () => {
    const plan = planUndo([intent(1, "add_card"), outcome(1, [card("n1", "added", 1)])]);
    expect(plan).toEqual({ cards: [{ cardId: "n1", title: "Card n1", added: true, column: null, fields: {}, expectedVersion: 1 }], blocked: [] });
  });

  it("restores the column and the completed date of a moved card", () => {
    const plan = planUndo([
      intent(1, "done_card", [{ cardId: "a", before: before(4, "todo", { completedAt: null }) }]),
      outcome(1, [card("a", "completed", 5, { to: "done" })]),
    ]);
    expect(plan.cards).toEqual([{ cardId: "a", title: "Card a", added: false, column: "todo", fields: { completedAt: null }, expectedVersion: 5 }]);
  });

  it("restores only the fields an update changed, and shows the title from before the run", () => {
    const plan = planUndo([
      intent(1, "update_card", [{ cardId: "a", before: before(2, "todo", { title: "Old title", notes: null }) }]),
      outcome(1, [card("a", "updated", 3, { title: "New title" })]),
    ]);
    expect(plan.cards).toEqual([{ cardId: "a", title: "Old title", added: false, column: null, fields: { title: "Old title", notes: null }, expectedVersion: 3 }]);
  });

  it("folds several changes to one card into one step back to how it was at the start", () => {
    const plan = planUndo([
      intent(1, "update_card", [{ cardId: "a", before: before(2, "todo", { title: "First" }) }]),
      outcome(1, [card("a", "updated", 3)]),
      intent(2, "move_card", [{ cardId: "a", before: before(3, "todo", { completedAt: null }) }]),
      outcome(2, [card("a", "moved", 4, { to: "doing" })]),
      intent(3, "update_card", [{ cardId: "a", before: before(4, "doing", { title: "Second", dueDate: "2026-01-01" }) }]),
      outcome(3, [card("a", "updated", 5)]),
      intent(4, "done_card", [{ cardId: "a", before: before(5, "doing", { completedAt: null }) }]),
      outcome(4, [card("a", "completed", 6, { to: "done" })]),
    ]);
    expect(plan.blocked).toEqual([]);
    expect(plan.cards).toEqual([{
      cardId: "a", title: "First", added: false, column: "todo",
      fields: { title: "First", completedAt: null, dueDate: "2026-01-01" }, expectedVersion: 6,
    }]);
  });

  it("only archives a card the run added and then went on to change", () => {
    const plan = planUndo([
      intent(1, "add_card"),
      outcome(1, [card("n1", "added", 1)]),
      intent(2, "move_card", [{ cardId: "n1", before: before(1, "backlog", { completedAt: null }) }]),
      outcome(2, [card("n1", "moved", 2, { to: "doing" })]),
    ]);
    expect(plan.cards).toEqual([{ cardId: "n1", title: "Card n1", added: true, column: null, fields: {}, expectedVersion: 2 }]);
  });

  it.each([
    ["the card could not be read before the step", [intent(1, "move_card", [{ cardId: "a", before: null }]), outcome(1, [card("a", "moved", 5)])], "unknown"],
    ["something else wrote between the copy and the step", [intent(1, "move_card", [{ cardId: "a", before: before(4, "todo") }]), outcome(1, [card("a", "moved", 6)])], "changed"],
    ["the API reported no version", [intent(1, "move_card", [{ cardId: "a", before: before(4, "todo") }]), outcome(1, [card("a", "moved", null)])], "unknown"],
    ["the step's result is unknown", [intent(1, "move_card", [{ cardId: "a", before: before(4, "todo") }]), outcome(1, [card("a", "moved", null, { applied: "unknown" })], false)], "unknown"],
    ["the run stopped during the step", [intent(1, "move_card", [{ cardId: "a", before: before(4, "todo") }])], "unknown"],
    ["someone edited the card between two of the run's steps", [
      intent(1, "move_card", [{ cardId: "a", before: before(4, "todo") }]), outcome(1, [card("a", "moved", 5)]),
      intent(2, "update_card", [{ cardId: "a", before: before(6, "doing", { title: "x" }) }]), outcome(2, [card("a", "updated", 7)]),
    ], "changed"],
    ["a later step on the card is unknown", [
      intent(1, "move_card", [{ cardId: "a", before: before(4, "todo") }]), outcome(1, [card("a", "moved", 5)]),
      intent(2, "update_card", [{ cardId: "a", before: before(5, "doing", { title: "x" }) }]),
    ], "unknown"],
  ])("leaves a card alone when %s", (_name, journal, reason) => {
    const plan = planUndo(journal as JournalEntry[]);
    expect(plan.cards).toEqual([]);
    expect(plan.blocked).toEqual([expect.objectContaining({ cardId: "a", reason })]);
  });

  it("ignores a step that changed nothing", () => {
    const plan = planUndo([
      intent(1, "move_card", [{ cardId: "a", before: before(4, "todo") }]),
      outcome(1, [card("a", "moved", null, { applied: "no" })], false),
      intent(2, "add_card"),
      outcome(2, [card("", "added", null, { applied: "no" })], false),
    ]);
    expect(plan).toEqual({ cards: [], blocked: [] });
  });

  it("reports an add whose result is unknown, since no card id exists to act on", () => {
    const plan = planUndo([intent(1, "add_card", [], { title: "Maybe added" })]);
    expect(plan).toEqual({ cards: [], blocked: [{ cardId: null, title: "Maybe added", reason: "unknown" }] });
  });

  it("does not let one broken card block the others", () => {
    const plan = planUndo([
      intent(1, "move_cards", [{ cardId: "a", before: before(1, "todo") }, { cardId: "b", before: null }]),
      outcome(1, [card("a", "moved", 2), card("b", "moved", 9)]),
    ]);
    expect(plan.cards.map((c) => c.cardId)).toEqual(["a"]);
    expect(plan.blocked.map((c) => c.cardId)).toEqual(["b"]);
  });
});

describe("sameJson", () => {
  it("ignores the order of object keys, which Postgres does not keep", () => {
    expect(sameJson({ a: 1, b: { c: [1, 2], d: null } }, { b: { d: null, c: [1, 2] }, a: 1 })).toBe(true);
  });
  it("keeps the order of arrays and tells apart different values", () => {
    expect(sameJson([1, 2], [2, 1])).toBe(false);
    expect(sameJson({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(sameJson(null, {})).toBe(false);
    expect(sameJson("1", 1)).toBe(false);
    expect(sameJson([], {})).toBe(false);
  });
});

// ── Undo ──────────────────────────────────────────────────────────────────────

describe("undoRun", () => {
  type Row = { card: Record<string, unknown>; version: number };
  function boardWith(rows: Row[], columns = ["todo", "doing", "done"]) {
    const loadBoardFn = vi.fn<UndoDeps["loadBoardFn"]>(async () => ({
      state: {},
      cards: rows.map((r) => r.card),
      columns: columns.map((id, order) => ({ id, title: id, order, isTerminal: id === "done" })),
      versions: new Map(rows.map((r) => [r.card.id as string, r.version])),
    }) as never);
    const mutate = vi.fn<UndoDeps["mutate"]>(async () => "ok" satisfies MutateOutcome);
    return { loadBoardFn, mutate, now: () => new Date("2026-03-10T12:00:00.000Z") };
  }

  it("archives an added card at the version the run left it, and never deletes it", async () => {
    const deps = boardWith([{ card: { id: "n1", title: "New", column: "backlog" }, version: 1 }]);
    const result = await undoRun(deps, "u1", [intent(1, "add_card"), outcome(1, [card("n1", "added", 1, { title: "New" })])]);
    expect(deps.mutate.mock.calls).toEqual([["u1", "n1", 1, { archivedAt: "2026-03-10T12:00:00.000Z" }, null]]);
    expect(result).toEqual({ summary: "Undid the changes to 1 card.", undone: [{ cardId: "n1", title: "New" }], skipped: [], retryable: false });
  });

  it("moves a completed card back and clears the completed date it did not have before", async () => {
    const deps = boardWith([{ card: { id: "a", title: "Report", column: "done", completedAt: "2026-03-10T11:00:00.000Z" }, version: 5 }]);
    await undoRun(deps, "u1", [
      intent(1, "done_card", [{ cardId: "a", before: before(4, "todo", { completedAt: null }) }]),
      outcome(1, [card("a", "completed", 5, { to: "done" })]),
    ]);
    expect(deps.mutate.mock.calls).toEqual([["u1", "a", 5, { completedAt: null }, "todo"]]);
  });

  it("puts back only the fields that differ now, comparing by value", async () => {
    const deps = boardWith([{
      card: { id: "a", title: "New title", column: "todo", notes: "kept", tags: ["t2", "t1"], blockedReason: null },
      version: 3,
    }]);
    await undoRun(deps, "u1", [
      intent(1, "update_card", [{ cardId: "a", before: before(2, "todo", { title: "Old title", notes: "kept", tags: ["t1"], blockedReason: null, dueDate: null }) }]),
      outcome(1, [card("a", "updated", 3)]),
    ]);
    // notes are unchanged, a missing due date equals null, and null equals null.
    expect(deps.mutate.mock.calls).toEqual([["u1", "a", 3, { title: "Old title", tags: ["t1"] }, null]]);
  });

  it("treats no tags and missing tags as the same, and restores removed tags as an empty list", async () => {
    const untouched = boardWith([{ card: { id: "a", title: "T", column: "todo", tags: [] }, version: 3 }]);
    const journal = [
      intent(1, "update_card", [{ cardId: "a", before: before(2, "todo", { tags: null }) }]),
      outcome(1, [card("a", "updated", 3)]),
    ];
    const same = await undoRun(untouched, "u1", journal);
    expect(untouched.mutate).not.toHaveBeenCalled();
    expect(same.undone).toHaveLength(1);

    const tagged = boardWith([{ card: { id: "a", title: "T", column: "todo", tags: ["t9"] }, version: 3 }]);
    await undoRun(tagged, "u1", journal);
    expect(tagged.mutate.mock.calls[0][3]).toEqual({ tags: [] });
  });

  it("leaves alone a card that changed after the run, without writing to it", async () => {
    const deps = boardWith([{ card: { id: "a", title: "Edited by hand", column: "doing" }, version: 6 }]);
    const result = await undoRun(deps, "u1", [
      intent(1, "move_card", [{ cardId: "a", before: before(4, "todo", { completedAt: null }) }]),
      outcome(1, [card("a", "moved", 5, { to: "doing" })]),
    ]);
    expect(deps.mutate).not.toHaveBeenCalled();
    expect(result.undone).toEqual([]);
    expect(result.skipped).toEqual([{ cardId: "a", title: "Card a", reason: "changed" }]);
    expect(result.summary).toBe("Nothing was undone. 1 card was left alone because it has changed since.");
  });

  it("reports a card that changed between the check and the write: the database has the last word", async () => {
    const deps = boardWith([{ card: { id: "a", title: "T", column: "doing" }, version: 5 }]);
    deps.mutate.mockResolvedValueOnce("stale");
    const result = await undoRun(deps, "u1", [
      intent(1, "move_card", [{ cardId: "a", before: before(4, "todo", { completedAt: null }) }]),
      outcome(1, [card("a", "moved", 5, { to: "doing" })]),
    ]);
    expect(result.skipped).toEqual([{ cardId: "a", title: "Card a", reason: "changed" }]);
  });

  it("skips a card that no longer exists, or whose old column is gone", async () => {
    const deps = boardWith([{ card: { id: "b", title: "T", column: "doing" }, version: 2 }], ["doing", "done"]);
    const result = await undoRun(deps, "u1", [
      intent(1, "move_cards", [{ cardId: "a", before: before(1, "todo", { completedAt: null }) }, { cardId: "b", before: before(1, "todo", { completedAt: null }) }]),
      outcome(1, [card("a", "moved", 2, { to: "doing" }), card("b", "moved", 2, { to: "doing" })]),
    ]);
    expect(deps.mutate).not.toHaveBeenCalled();
    expect(result.skipped).toEqual([
      { cardId: "a", title: "Card a", reason: "missing" },
      { cardId: "b", title: "Card b", reason: "changed" },
    ]);
  });

  it("carries on with the other cards when one write fails, and says which could not be put back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const deps = boardWith([
      { card: { id: "a", title: "A", column: "doing" }, version: 2 },
      { card: { id: "b", title: "B", column: "doing" }, version: 2 },
      { card: { id: "c", title: "C", column: "doing" }, version: 2 },
    ]);
    deps.mutate.mockResolvedValueOnce("error").mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce("ok");
    const moved = (id: string) => ({ cardId: id, before: before(1, "todo", { completedAt: null }) });
    const result = await undoRun(deps, "u1", [
      intent(1, "move_cards", [moved("a"), moved("b"), moved("c")]),
      outcome(1, [card("a", "moved", 2), card("b", "moved", 2), card("c", "moved", 2)]),
    ]);
    expect(result.undone.map((c) => c.cardId)).toEqual(["c"]);
    expect(result.skipped.map((c) => [c.cardId, c.reason])).toEqual([["a", "failed"], ["b", "failed"]]);
    expect(result.summary).toBe("Undid the changes to 1 card. 2 cards could not be put back. Try again.");
    // "Try again" has to be true: the caller is told this undo can be run again.
    expect(result.retryable).toBe(true);
    vi.restoreAllMocks();
  });

  it("is not worth running again when every card was put back or left alone for good", async () => {
    const deps = boardWith([{ card: { id: "a", title: "Edited by hand", column: "doing" }, version: 6 }]);
    const result = await undoRun(deps, "u1", [
      intent(1, "move_card", [{ cardId: "a", before: before(4, "todo", { completedAt: null }) }]),
      outcome(1, [card("a", "moved", 5, { to: "doing" })]),
    ]);
    expect(result.retryable).toBe(false);
  });

  describe("a second pass, after an undo that failed part way or never finished", () => {
    const moved = (id: string) => ({ cardId: id, before: before(1, "todo", { completedAt: null }) });
    const journal = [
      intent(1, "move_cards", [moved("a"), moved("b")]),
      outcome(1, [card("a", "moved", 2, { to: "doing" }), card("b", "moved", 2, { to: "doing" })]),
    ];

    it("counts a card the first pass put back as undone, though its version has moved on, and writes only the rest", async () => {
      // The first pass put "a" back (version 2 to 3) and failed on "b".
      const deps = boardWith([
        { card: { id: "a", title: "A", column: "todo", completedAt: null }, version: 3 },
        { card: { id: "b", title: "B", column: "doing" }, version: 2 },
      ]);
      const result = await undoRun(deps, "u1", journal);
      expect(deps.mutate.mock.calls).toEqual([["u1", "b", 2, {}, "todo"]]);
      expect(result).toEqual({
        summary: "Undid the changes to 2 cards.",
        undone: [{ cardId: "a", title: "Card a" }, { cardId: "b", title: "Card b" }],
        skipped: [],
        retryable: false,
      });
    });

    it("counts an added card that is already archived as undone, without archiving it again", async () => {
      const deps = boardWith([{ card: { id: "n1", title: "New", column: "backlog", archivedAt: "2026-03-10T11:59:00.000Z" }, version: 2 }]);
      const result = await undoRun(deps, "u1", [intent(1, "add_card"), outcome(1, [card("n1", "added", 1, { title: "New" })])]);
      expect(deps.mutate).not.toHaveBeenCalled();
      expect(result.undone).toEqual([{ cardId: "n1", title: "New" }]);
      expect(result.skipped).toEqual([]);
    });

    it("still leaves alone a card that was put back and then changed again by hand", async () => {
      const deps = boardWith([
        { card: { id: "a", title: "A", column: "done", completedAt: "2026-03-10T11:30:00.000Z" }, version: 4 },
        { card: { id: "b", title: "B", column: "todo" }, version: 3 },
      ]);
      const result = await undoRun(deps, "u1", journal);
      expect(deps.mutate).not.toHaveBeenCalled();
      expect(result.undone).toEqual([{ cardId: "b", title: "Card b" }]);
      expect(result.skipped).toEqual([{ cardId: "a", title: "Card a", reason: "changed" }]);
    });

    it("looks again when a write loses a race: a card another undo of the same run just put back counts as undone", async () => {
      const deps = boardWith([{ card: { id: "a", title: "A", column: "doing" }, version: 2 }]);
      deps.mutate.mockResolvedValueOnce("stale");
      // By the second read, the other undo has put the card back.
      deps.loadBoardFn.mockResolvedValueOnce(await deps.loadBoardFn("u1")).mockResolvedValueOnce({
        state: {},
        cards: [{ id: "a", title: "A", column: "todo", completedAt: null }],
        columns: [{ id: "todo", title: "todo", order: 0, isTerminal: false }, { id: "doing", title: "doing", order: 1, isTerminal: false }],
        versions: new Map([["a", 3]]),
      } as never);
      const result = await undoRun(deps, "u1", journal.slice(0, 1).concat([outcome(1, [card("a", "moved", 2, { to: "doing" })])]));
      expect(deps.mutate).toHaveBeenCalledTimes(1);
      expect(result.undone).toEqual([{ cardId: "a", title: "Card a" }]);
      expect(result.skipped).toEqual([]);
    });

    it("reports a card as changed, not failed, when the second look cannot be made", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const deps = boardWith([{ card: { id: "a", title: "A", column: "doing" }, version: 2 }]);
      deps.mutate.mockResolvedValueOnce("stale");
      deps.loadBoardFn.mockResolvedValueOnce(await deps.loadBoardFn("u1")).mockRejectedValueOnce(new Error("Failed to load board"));
      const result = await undoRun(deps, "u1", [
        intent(1, "move_cards", [moved("a")]),
        outcome(1, [card("a", "moved", 2, { to: "doing" })]),
      ]);
      expect(result.skipped).toEqual([{ cardId: "a", title: "Card a", reason: "changed" }]);
      vi.restoreAllMocks();
    });
  });

  it("does not read the board when there is nothing it can put back", async () => {
    const deps = boardWith([]);
    const result = await undoRun(deps, "u1", [intent(1, "add_card", [], { title: "Maybe" })]);
    expect(deps.loadBoardFn).not.toHaveBeenCalled();
    expect(result.summary).toBe("Nothing was undone. 1 change could not be checked, so it was left alone.");
  });

  it("writes each card once however many times the run changed it", async () => {
    const deps = boardWith([{ card: { id: "a", title: "Second", column: "done", completedAt: "2026-03-10T11:00:00.000Z" }, version: 4 }]);
    await undoRun(deps, "u1", [
      intent(1, "update_card", [{ cardId: "a", before: before(1, "todo", { title: "First" }) }]),
      outcome(1, [card("a", "updated", 2)]),
      intent(2, "move_card", [{ cardId: "a", before: before(2, "todo", { completedAt: null }) }]),
      outcome(2, [card("a", "moved", 3, { to: "doing" })]),
      intent(3, "done_card", [{ cardId: "a", before: before(3, "doing", { completedAt: null }) }]),
      outcome(3, [card("a", "completed", 4, { to: "done" })]),
    ]);
    expect(deps.mutate.mock.calls).toEqual([["u1", "a", 4, { title: "First", completedAt: null }, "todo"]]);
  });
});
