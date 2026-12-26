/**
 * Records of command bar runs: what makes a retry safe and an undo possible.
 *
 * The browser gives up on a command after 90 seconds, but the server may still be working,
 * so "try again" used to be able to add the same card twice. Each submission now carries
 * an id (the Idempotency-Key header) and the server keeps one row per id:
 *
 *   - The row is claimed before anything runs. A second request with the same id never
 *     starts a second run: it gets the stored reply, or "still running", or, if the first
 *     run has stopped reporting, the steps that run recorded.
 *   - Before each change the run writes what it is about to do (a write-ahead journal),
 *     with a copy of the fields it will change. That write only succeeds while the run
 *     still holds its claim, so a run that was taken for dead cannot start another change.
 *   - Undo reads the journal. The browser sends only the run id, so it cannot ask for
 *     anything the run did not do.
 *
 * Rows live in Postgres (table agent_runs and the fb_agent_run_* functions, added by
 * supabase/migrations/20261225120000_ai_usage_and_agent_runs.sql). Until that migration is
 * applied, rows are kept in memory. That is weaker: a retry or an undo that lands on
 * another server instance, or arrives after a restart, does not find the run.
 */

import { randomUUID } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import type { BoardData } from "./board.js";

// ── What a run records ────────────────────────────────────────────────────────

export type ChangeKind = "added" | "moved" | "completed" | "updated";

/** The fields a card can have restored. `column` and the version are kept beside them. */
export const RESTORABLE_FIELDS = ["title", "notes", "dueDate", "tags", "blockedReason", "completedAt"] as const;
export type RestorableField = (typeof RESTORABLE_FIELDS)[number];

/** A card as it was just before a step, limited to what that step can change. */
export type CardBefore = {
  version: number;
  column: string;
  /** The value of each field the step may change. Null means the card did not have it. */
  fields: Partial<Record<RestorableField, unknown>>;
};

/** One card a step touched, and whether the change is known to have happened. */
export type StepCard = {
  cardId: string;
  title: string;
  kind: ChangeKind;
  /** The column a move went to. */
  to?: string;
  /** "unknown" when the server failed after the write may already have happened. */
  applied: "yes" | "no" | "unknown";
  /** The card's version straight after the step, when the API reported one. */
  versionAfter: number | null;
};

/** Written before a step runs. */
export type JournalIntent = {
  type: "intent";
  seq: number;
  tool: string;
  args: Record<string, unknown>;
  /** One entry per existing card the step will touch. `before` is null if it could not be read. */
  targets: { cardId: string; before: CardBefore | null }[];
};

/** Written after a step has run. */
export type JournalOutcome = {
  type: "outcome";
  seq: number;
  ok: boolean;
  error?: string;
  cards: StepCard[];
};

export type JournalEntry = JournalIntent | JournalOutcome;

/** The reply a finished run sent, kept so a retry gets the same one. */
export type StoredReply = { status: number; body: unknown };

export type ClaimResult =
  | { outcome: "claimed" }
  /** The same id finished earlier: send its reply again. */
  | { outcome: "replay"; reply: StoredReply }
  /** The same id is still being worked on. */
  | { outcome: "running" }
  /** The same id was used for a different instruction. */
  | { outcome: "mismatch" }
  /** The earlier run stopped reporting. It can start no new change; this is what it recorded. */
  | { outcome: "interrupted"; journal: JournalEntry[] };

export type BeginUndoResult =
  /** `token` names this claim. Only its holder can finish or release the undo. */
  | { outcome: "claimed"; journal: JournalEntry[]; token: string }
  | { outcome: "replay"; result: unknown }
  | { outcome: "not_found" }
  | { outcome: "run_active" }
  | { outcome: "undo_active" };

export interface AgentRunStore {
  claim(userId: string, runId: string, instructionHash: string): Promise<ClaimResult>;
  /** Add a journal entry. False means the run no longer holds its claim and must stop. */
  append(userId: string, runId: string, entry: JournalEntry): Promise<boolean>;
  /** Store the reply and close the run. False means the claim was already lost. */
  finish(userId: string, runId: string, reply: StoredReply): Promise<boolean>;
  /**
   * Give back a claim that did nothing, so the same id can be claimed again later. Only a
   * running run with an empty journal can be given back. False means it was kept.
   */
  abandon(userId: string, runId: string): Promise<boolean>;
  beginUndo(userId: string, runId: string): Promise<BeginUndoResult>;
  /**
   * Store what the undo did. After this, another undo of the run gets that result again.
   * False means `token` no longer holds the undo: it went stale and another one took over.
   */
  finishUndo(userId: string, runId: string, token: string, result: unknown): Promise<boolean>;
  /**
   * Give up an undo that did not finish the job, storing nothing, so it can be started
   * again at once. False means `token` does not hold the undo.
   */
  releaseUndo(userId: string, runId: string, token: string): Promise<boolean>;
}

/** A run with no journal entry for this long is taken to be over. A live run writes far more often. */
export const RUN_STALE_SECONDS = 120;
/** An undo that neither finished nor gave up its claim after this long may be started again. */
export const UNDO_STALE_SECONDS = 30;
/** Rows older than this are deleted the next time their owner starts a run. */
export const RUN_RETENTION_DAYS = 7;
export const MEMORY_MAX_RUNS = 500;

// ── In-memory store ───────────────────────────────────────────────────────────

type MemoryRun = {
  instructionHash: string;
  status: "running" | "done" | "interrupted";
  journal: JournalEntry[];
  reply: StoredReply | null;
  undoStatus: "running" | "done" | null;
  undoResult: unknown;
  undoStartedAt: number;
  undoToken: string | null;
  createdAt: number;
  heartbeatAt: number;
};

/**
 * The same rules as the Postgres functions, for one server instance. Each method does all
 * its reads and writes without awaiting in between, so two requests cannot interleave.
 */
export class MemoryRunStore implements AgentRunStore {
  private runs = new Map<string, MemoryRun>();
  constructor(private now: () => number = Date.now) {}

  private key(userId: string, runId: string): string {
    return `${userId}\n${runId}`;
  }

  has(userId: string, runId: string): boolean {
    return this.runs.has(this.key(userId, runId));
  }

  async claim(userId: string, runId: string, instructionHash: string): Promise<ClaimResult> {
    const now = this.now();
    for (const [key, run] of this.runs) {
      // Not while its undo is in progress: the undo could not store what it did.
      const undoing = run.undoStatus === "running" && now - run.undoStartedAt < RUN_STALE_SECONDS * 1000;
      if (now - run.createdAt > RUN_RETENTION_DAYS * 86_400_000 && !undoing) this.runs.delete(key);
    }
    const key = this.key(userId, runId);
    const run = this.runs.get(key);
    if (!run) {
      // Oldest out first, so memory stays bounded. Map keeps insertion order. A run or
      // an undo that is still going is never dropped: its id could then be claimed and
      // run a second time. If every row is live, the map grows past the limit for a while.
      if (this.runs.size >= MEMORY_MAX_RUNS) {
        for (const [oldKey, old] of this.runs) {
          if (this.runs.size < MEMORY_MAX_RUNS) break;
          const running = old.status === "running" && now - old.heartbeatAt < RUN_STALE_SECONDS * 1000;
          const undoing = old.undoStatus === "running" && now - old.undoStartedAt < UNDO_STALE_SECONDS * 1000;
          if (!running && !undoing) this.runs.delete(oldKey);
        }
      }
      this.runs.set(key, {
        instructionHash, status: "running", journal: [], reply: null,
        undoStatus: null, undoResult: null, undoStartedAt: 0, undoToken: null, createdAt: now, heartbeatAt: now,
      });
      return { outcome: "claimed" };
    }
    if (run.instructionHash !== instructionHash) return { outcome: "mismatch" };
    if (run.status === "running") {
      if (now - run.heartbeatAt < RUN_STALE_SECONDS * 1000) return { outcome: "running" };
      run.status = "interrupted";
    }
    if (run.status === "done" && run.reply) return { outcome: "replay", reply: run.reply };
    return { outcome: "interrupted", journal: [...run.journal] };
  }

  async append(userId: string, runId: string, entry: JournalEntry): Promise<boolean> {
    const run = this.runs.get(this.key(userId, runId));
    if (!run || run.status !== "running") return false;
    run.journal.push(entry);
    run.heartbeatAt = this.now();
    return true;
  }

  async finish(userId: string, runId: string, reply: StoredReply): Promise<boolean> {
    const run = this.runs.get(this.key(userId, runId));
    if (!run || run.status !== "running") return false;
    run.status = "done";
    run.reply = reply;
    run.heartbeatAt = this.now();
    return true;
  }

  async abandon(userId: string, runId: string): Promise<boolean> {
    const key = this.key(userId, runId);
    const run = this.runs.get(key);
    if (!run || run.status !== "running" || run.journal.length > 0) return false;
    this.runs.delete(key);
    return true;
  }

  async beginUndo(userId: string, runId: string): Promise<BeginUndoResult> {
    const now = this.now();
    const run = this.runs.get(this.key(userId, runId));
    if (!run) return { outcome: "not_found" };
    if (run.status === "running") {
      if (now - run.heartbeatAt < RUN_STALE_SECONDS * 1000) return { outcome: "run_active" };
      run.status = "interrupted";
    }
    if (run.undoStatus === "done") return { outcome: "replay", result: run.undoResult };
    if (run.undoStatus === "running" && now - run.undoStartedAt < UNDO_STALE_SECONDS * 1000) return { outcome: "undo_active" };
    run.undoStatus = "running";
    run.undoStartedAt = now;
    run.undoToken = randomUUID();
    return { outcome: "claimed", journal: [...run.journal], token: run.undoToken };
  }

  async finishUndo(userId: string, runId: string, token: string, result: unknown): Promise<boolean> {
    const run = this.runs.get(this.key(userId, runId));
    if (!run || run.undoStatus !== "running" || run.undoToken !== token) return false;
    run.undoStatus = "done";
    run.undoResult = result;
    return true;
  }

  async releaseUndo(userId: string, runId: string, token: string): Promise<boolean> {
    const run = this.runs.get(this.key(userId, runId));
    if (!run || run.undoStatus !== "running" || run.undoToken !== token) return false;
    run.undoStatus = null;
    run.undoStartedAt = 0;
    return true;
  }
}

// ── Postgres store, with the fallback ─────────────────────────────────────────

type RpcReply = { data: unknown; error: { code?: string; message?: string } | null };
/** Calls one fb_agent_run_* function. Returns null when the database is not configured. */
export type RunRpc = (fn: string, args: Record<string, unknown>) => Promise<RpcReply | null>;

const defaultRpc: RunRpc = async (fn, args) => {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  const { data, error } = await createClient(url, key).rpc(fn, args);
  return { data, error };
};

// Postgres and PostgREST codes for "that function or table does not exist".
const MISSING_CODES = new Set(["PGRST202", "PGRST205", "42883", "42P01"]);

/** Thrown when the database is there but the call failed. The caller must not carry on as if it worked. */
export class RunStoreError extends Error {}

const MISSING = Symbol("the agent_runs migration is not applied");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Postgres first. A run falls back to memory only when the database says the functions
 * do not exist (the migration has not been applied, or an older version of it has), or is
 * not configured at all. Any other failure, an answer this code cannot read included, is
 * thrown, never papered over: quietly
 * switching store in the middle of an outage is how a retry would run twice.
 */
export class DurableRunStore implements AgentRunStore {
  private warned = false;
  constructor(private rpc: RunRpc = defaultRpc, private memory: MemoryRunStore = new MemoryRunStore()) {}

  private async call(fn: string, args: Record<string, unknown>): Promise<unknown> {
    let reply: RpcReply | null;
    try {
      reply = await this.rpc(fn, args);
    } catch (err) {
      throw new RunStoreError(`${fn} threw: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (reply === null) return MISSING;
    if (reply.error) {
      if (reply.error.code && MISSING_CODES.has(reply.error.code)) return MISSING;
      throw new RunStoreError(`${fn} failed (${reply.error.code ?? "?"}): ${reply.error.message ?? ""}`);
    }
    return reply.data;
  }

  private useMemory(reason: string): MemoryRunStore {
    if (!this.warned) {
      this.warned = true;
      console.error(`[agent-runs] ${reason}; keeping runs in memory. Retry safety and undo only hold on this server instance. Is the agent_runs migration applied?`);
    }
    return this.memory;
  }

  async claim(userId: string, runId: string, instructionHash: string): Promise<ClaimResult> {
    // A run that started in memory stays there, whatever the database says later.
    if (this.memory.has(userId, runId)) return this.memory.claim(userId, runId, instructionHash);
    const data = await this.call("fb_agent_run_claim", {
      p_user: userId, p_run: runId, p_instruction_hash: instructionHash,
      p_stale_seconds: RUN_STALE_SECONDS, p_retention_days: RUN_RETENTION_DAYS,
    });
    if (data === MISSING) return this.useMemory("fb_agent_run_claim is missing").claim(userId, runId, instructionHash);
    if (isRecord(data)) {
      if (data.outcome === "claimed" || data.outcome === "running" || data.outcome === "mismatch") return { outcome: data.outcome };
      if (data.outcome === "replay" && isRecord(data.reply) && typeof data.reply.status === "number") {
        return { outcome: "replay", reply: { status: data.reply.status, body: data.reply.body } };
      }
      if (data.outcome === "interrupted" && Array.isArray(data.journal)) {
        return { outcome: "interrupted", journal: data.journal as JournalEntry[] };
      }
    }
    // Not an answer this code knows: the function in the database is a different version.
    // It may have claimed the id all the same, so claiming it again in memory could let
    // two server instances run the same submission. Nothing has run yet: stop here.
    throw new RunStoreError("fb_agent_run_claim returned an unexpected answer");
  }

  private async flag(fn: string, userId: string, runId: string, extra: Record<string, unknown>): Promise<boolean> {
    const data = await this.call(fn, { p_user: userId, p_run: runId, ...extra });
    if (typeof data === "boolean") return data;
    // The claim for this run was made in the database, so anything else here means the
    // run can no longer be tracked. Stop it.
    throw new RunStoreError(`${fn} returned an unexpected answer`);
  }

  async append(userId: string, runId: string, entry: JournalEntry): Promise<boolean> {
    if (this.memory.has(userId, runId)) return this.memory.append(userId, runId, entry);
    return this.flag("fb_agent_run_append", userId, runId, { p_entry: entry });
  }

  async finish(userId: string, runId: string, reply: StoredReply): Promise<boolean> {
    if (this.memory.has(userId, runId)) return this.memory.finish(userId, runId, reply);
    return this.flag("fb_agent_run_finish", userId, runId, { p_reply: reply });
  }

  async abandon(userId: string, runId: string): Promise<boolean> {
    if (this.memory.has(userId, runId)) return this.memory.abandon(userId, runId);
    return this.flag("fb_agent_run_abandon", userId, runId, {});
  }

  async beginUndo(userId: string, runId: string): Promise<BeginUndoResult> {
    if (this.memory.has(userId, runId)) return this.memory.beginUndo(userId, runId);
    const data = await this.call("fb_agent_run_begin_undo", {
      p_user: userId, p_run: runId, p_stale_seconds: RUN_STALE_SECONDS, p_undo_stale_seconds: UNDO_STALE_SECONDS,
    });
    if (data === MISSING) return { outcome: "not_found" };
    if (isRecord(data)) {
      if (data.outcome === "claimed" && Array.isArray(data.journal) && typeof data.token === "string") {
        return { outcome: "claimed", journal: data.journal as JournalEntry[], token: data.token };
      }
      if (data.outcome === "replay") return { outcome: "replay", result: data.result };
      if (data.outcome === "run_active" || data.outcome === "undo_active" || data.outcome === "not_found") return { outcome: data.outcome };
    }
    // As in claim: a different version of the function. Saying "nothing to undo" would be a guess.
    throw new RunStoreError("fb_agent_run_begin_undo returned an unexpected answer");
  }

  async finishUndo(userId: string, runId: string, token: string, result: unknown): Promise<boolean> {
    if (this.memory.has(userId, runId)) return this.memory.finishUndo(userId, runId, token, result);
    return this.flag("fb_agent_run_finish_undo", userId, runId, { p_token: token, p_result: result });
  }

  async releaseUndo(userId: string, runId: string, token: string): Promise<boolean> {
    if (this.memory.has(userId, runId)) return this.memory.releaseUndo(userId, runId, token);
    return this.flag("fb_agent_run_release_undo", userId, runId, { p_token: token });
  }
}

// ── Reading a journal ─────────────────────────────────────────────────────────

/** Each step's intent with its outcome, in order. The outcome is missing if the run stopped mid-step. */
export function pairSteps(journal: JournalEntry[]): { intent: JournalIntent; outcome: JournalOutcome | null }[] {
  const outcomes = new Map<number, JournalOutcome>();
  for (const entry of journal) if (entry.type === "outcome") outcomes.set(entry.seq, entry);
  return journal
    .filter((entry): entry is JournalIntent => entry.type === "intent")
    .sort((a, b) => a.seq - b.seq)
    .map((intent) => ({ intent, outcome: outcomes.get(intent.seq) ?? null }));
}

export type CardChange = { cardId: string; title: string; kind: ChangeKind; to?: string };

/** The cards a run is known to have changed, one row per change, in order. */
export function changesFrom(journal: JournalEntry[]): CardChange[] {
  const changes: CardChange[] = [];
  for (const { outcome } of pairSteps(journal)) {
    for (const card of outcome?.cards ?? []) {
      if (card.applied !== "yes" || !card.cardId) continue;
      changes.push({ cardId: card.cardId, title: card.title, kind: card.kind, ...(card.to ? { to: card.to } : {}) });
    }
  }
  return changes;
}

/** Why a card cannot be put back. */
export type SkipReason = "changed" | "missing" | "unknown" | "failed";

/** What undo will do for one card: all of the run's changes to it, taken together. */
export type CardUndo = {
  cardId: string;
  title: string;
  /** The run created this card: undo archives it. */
  added: boolean;
  /** The column to move it back to, when the run moved it. */
  column: string | null;
  /** Field values to restore, as they were before the run's first change to the card. */
  fields: Partial<Record<RestorableField, unknown>>;
  /** The version the card must still have. Anything else means it changed after the run. */
  expectedVersion: number;
};

export type UndoPlan = {
  cards: CardUndo[];
  /** Cards the run touched that cannot be put back safely, and steps whose result is unknown. */
  blocked: { cardId: string | null; title: string; reason: SkipReason }[];
};

/**
 * Work out, from the journal alone, what can be put back.
 *
 * A card qualifies only when every change the run made to it is accounted for: each step
 * recorded the card just before it ran, the version afterwards is exactly one more (so
 * nothing else wrote in between), and each later step starts from the version the one
 * before it left. If any link is missing, the card is left alone. Putting back a card
 * from a copy that may be stale would silently overwrite someone's edit.
 */
export function planUndo(journal: JournalEntry[]): UndoPlan {
  type Chain = CardUndo & { broken: SkipReason | null };
  const chains = new Map<string, Chain>();
  const blocked: UndoPlan["blocked"] = [];

  const breakChain = (cardId: string, title: string, reason: SkipReason) => {
    const chain = chains.get(cardId);
    if (chain) chain.broken = chain.broken ?? reason;
    else chains.set(cardId, { cardId, title, added: false, column: null, fields: {}, expectedVersion: -1, broken: reason });
  };

  for (const { intent, outcome } of pairSteps(journal)) {
    if (!outcome) {
      // The run stopped during this step: it may or may not have happened.
      if (intent.targets.length === 0) blocked.push({ cardId: null, title: stepLabel(intent), reason: "unknown" });
      for (const target of intent.targets) breakChain(target.cardId, target.cardId, "unknown");
      continue;
    }
    for (const card of outcome.cards) {
      if (card.applied === "no") continue;
      if (!card.cardId) {
        blocked.push({ cardId: null, title: card.title, reason: "unknown" });
        continue;
      }
      if (card.applied === "unknown" || card.versionAfter === null) {
        breakChain(card.cardId, card.title, "unknown");
        continue;
      }
      const existing = chains.get(card.cardId);
      if (existing?.broken) continue;

      if (card.kind === "added") {
        // A new card starts at version 1. Putting it back means archiving it.
        if (existing || card.versionAfter !== 1) breakChain(card.cardId, card.title, "unknown");
        else chains.set(card.cardId, { cardId: card.cardId, title: card.title, added: true, column: null, fields: {}, expectedVersion: 1, broken: null });
        continue;
      }

      const before = intent.targets.find((target) => target.cardId === card.cardId)?.before ?? null;
      if (!before) {
        // The card could not be read before the step, so there is nothing to put back. No one else need have touched it.
        breakChain(card.cardId, card.title, "unknown");
        continue;
      }
      if (card.versionAfter !== before.version + 1 || (existing && existing.expectedVersion !== before.version)) {
        breakChain(card.cardId, card.title, "changed");
        continue;
      }
      if (existing) {
        // A second change to the same card. A card the run added only needs archiving;
        // otherwise keep the values from before the first change.
        existing.expectedVersion = card.versionAfter;
        existing.title = existing.added ? card.title : existing.title;
        if (!existing.added) {
          if (existing.column === null && (card.kind === "moved" || card.kind === "completed")) existing.column = before.column;
          for (const field of RESTORABLE_FIELDS) {
            if (field in before.fields && !(field in existing.fields)) existing.fields[field] = before.fields[field];
          }
        }
        continue;
      }
      chains.set(card.cardId, {
        cardId: card.cardId,
        // The title to show is the one from before the run, when the run changed it.
        title: typeof before.fields.title === "string" ? before.fields.title : card.title,
        added: false,
        column: card.kind === "moved" || card.kind === "completed" ? before.column : null,
        fields: { ...before.fields },
        expectedVersion: card.versionAfter,
        broken: null,
      });
    }
  }

  const cards: CardUndo[] = [];
  for (const { broken, ...chain } of chains.values()) {
    if (broken) blocked.push({ cardId: chain.cardId, title: chain.title, reason: broken });
    else cards.push(chain);
  }
  return { cards, blocked };
}

function stepLabel(intent: JournalIntent): string {
  const title = intent.args.title;
  return typeof title === "string" && title.trim() ? title.trim().slice(0, 300) : intent.tool;
}

// ── Results ───────────────────────────────────────────────────────────────────

/** How a run ended. Only "done" means the model finished what it set out to do. */
export type AgentOutcome =
  | "done"
  | "step_limit" // the round-trip limit was reached without finishing
  | "cut_off" // the reply hit the token limit; nothing from it was run
  | "refused" // the model declined
  | "model_error" // the model call failed
  | "out_of_time" // the time budget ran out
  | "stopped" // the run lost its claim, or could not write its journal
  | "interrupted" // rebuilt from the journal of a run that stopped reporting
  | "unexpected_stop"; // a stop reason this code does not know

const WHY_INCOMPLETE: Record<Exclude<AgentOutcome, "done">, string> = {
  step_limit: "Reached the action limit before finishing.",
  cut_off: "The assistant's reply was cut off before finishing, so nothing from that reply was applied.",
  refused: "The assistant declined this request.",
  model_error: "The assistant stopped because of an error.",
  out_of_time: "Ran out of time before finishing.",
  stopped: "Stopped before finishing.",
  interrupted: "This run stopped before it finished.",
  unexpected_stop: "The assistant stopped unexpectedly.",
};

/** The summary for a run that did not finish: why it stopped, then what that means for the board. */
export function incompleteSummary(outcome: Exclude<AgentOutcome, "done">, changed: number, unsure: boolean): string {
  const what = changed > 0
    ? "The changes listed below were made."
    : unsure
      ? "A change may have been made."
      : "Nothing was changed.";
  const next = changed > 0 || unsure
    ? "Check the board before trying again."
    : outcome === "refused"
      ? "Try wording it differently."
      : outcome === "step_limit" || outcome === "out_of_time"
        ? "Try again with a smaller request."
        : "Try again.";
  return `${WHY_INCOMPLETE[outcome]} ${what} ${next}`;
}

export type JournalStep = { tool: string; args: Record<string, unknown>; ok: boolean; error?: string };

/**
 * The reply for a run that stopped reporting, rebuilt from what it wrote down. A step
 * with no recorded outcome is shown as not confirmed, because it may have happened.
 */
export function resultFromJournal(journal: JournalEntry[]): {
  summary: string; steps: JournalStep[]; stoppedAtCap: true; outcome: "interrupted"; changes: CardChange[];
} {
  const pairs = pairSteps(journal);
  const steps = pairs.map(({ intent, outcome }): JournalStep => ({
    tool: intent.tool,
    args: intent.args,
    ok: outcome?.ok ?? false,
    ...(outcome
      ? outcome.error ? { error: outcome.error } : {}
      : { error: "The run stopped during this step, so it may or may not have been applied." }),
  }));
  const unsure = pairs.some(({ outcome }) => !outcome || outcome.cards.some((card) => card.applied === "unknown"));
  const changes = changesFrom(journal);
  return { summary: incompleteSummary("interrupted", changes.length, unsure), steps, stoppedAtCap: true, outcome: "interrupted", changes };
}

// ── Undo ──────────────────────────────────────────────────────────────────────

export type UndoResult = {
  /** A plain sentence for the UI. */
  summary: string;
  undone: { cardId: string; title: string }[];
  skipped: { cardId: string | null; title: string; reason: SkipReason }[];
  /**
   * True when a card could not be put back because a write failed. Running the same undo
   * again may finish the job, so the caller must not treat this result as final.
   */
  retryable: boolean;
};

export type MutateOutcome = "ok" | "stale" | "not_found" | "error";

export type UndoDeps = {
  loadBoardFn: (userId: string) => Promise<BoardData | null>;
  /** One compare-and-swap write to one card (the fb_mutate_card function). */
  mutate: (userId: string, cardId: string, expectedVersion: number, patch: Record<string, unknown>, moveTo: string | null) => Promise<MutateOutcome>;
  now?: () => Date;
};

/** Equal as JSON, whatever order the object keys come back in. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameJson(item, b[i]));
  }
  if (!isRecord(a) || !isRecord(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => key in b && sameJson(a[key], b[key]));
}

/** A missing field and a null one are the same thing; so are missing tags and no tags. */
function normal(field: RestorableField, value: unknown): unknown {
  if (field === "tags") return Array.isArray(value) ? value : [];
  return value === undefined ? null : value;
}

/** What it takes to put one card back, given how the card is now. */
type Restore =
  | { kind: "nothing" } // already as it was before the run
  | { kind: "blocked" } // the column it came from no longer exists
  | { kind: "write"; patch: Record<string, unknown>; moveTo: string | null };

function restoreFor(card: CardUndo, now: Record<string, unknown>, columns: Set<string>, archivedAt: string): Restore {
  if (card.added) {
    // Putting back a card the run added means archiving it. Already archived is done.
    return typeof now.archivedAt === "string" && now.archivedAt ? { kind: "nothing" } : { kind: "write", patch: { archivedAt }, moveTo: null };
  }
  const patch: Record<string, unknown> = {};
  let moveTo: string | null = null;
  if (card.column !== null && card.column !== now.column) {
    if (!columns.has(card.column)) return { kind: "blocked" };
    moveTo = card.column;
  }
  for (const field of RESTORABLE_FIELDS) {
    if (!(field in card.fields)) continue;
    const was = normal(field, card.fields[field]);
    if (!sameJson(normal(field, now[field]), was)) patch[field] = was;
  }
  return moveTo === null && Object.keys(patch).length === 0 ? { kind: "nothing" } : { kind: "write", patch, moveTo };
}

/**
 * Put back what a run changed. Each card is written once, and only if it still has the
 * version the run left it with: a card someone has touched since is skipped and listed.
 * Cards the run added are archived, never deleted.
 *
 * This is safe to run more than once for the same run, which happens when a write failed
 * and the user presses Undo again, or when an earlier undo never finished. A card that is
 * already as it was before the run counts as put back, whatever its version is now: the
 * earlier pass raised the version when it wrote, and no write is needed to say so. A card
 * that still differs is only written at the version the run left, as on the first pass.
 */
export async function undoRun(deps: UndoDeps, userId: string, journal: JournalEntry[]): Promise<UndoResult> {
  const plan = planUndo(journal);
  const undone: UndoResult["undone"] = [];
  const skipped: UndoResult["skipped"] = [...plan.blocked];

  if (plan.cards.length > 0) {
    const read = async () => {
      const board = await deps.loadBoardFn(userId);
      return {
        versions: board?.versions ?? new Map<string, number>(),
        columns: new Set((board?.columns ?? []).map((column) => column.id)),
        cards: new Map((board?.cards ?? []).map((card) => [card.id, card as unknown as Record<string, unknown>])),
      };
    };
    const board = await read();
    const archivedAt = (deps.now ?? (() => new Date()))().toISOString();

    for (const card of plan.cards) {
      const label = { cardId: card.cardId, title: card.title };
      const now = board.cards.get(card.cardId);
      if (!now) { skipped.push({ ...label, reason: "missing" }); continue; }

      const restore = restoreFor(card, now, board.columns, archivedAt);
      if (restore.kind === "nothing") { undone.push(label); continue; }
      if (board.versions.get(card.cardId) !== card.expectedVersion) { skipped.push({ ...label, reason: "changed" }); continue; }
      // The column it came from has been deleted since: there is nowhere to put it back.
      if (restore.kind === "blocked") { skipped.push({ ...label, reason: "changed" }); continue; }

      let outcome: MutateOutcome;
      try {
        outcome = await deps.mutate(userId, card.cardId, card.expectedVersion, restore.patch, restore.moveTo);
      } catch (err) {
        console.error(`[agent-runs] undo of card ${card.cardId} threw`, err);
        outcome = "error";
      }
      if (outcome === "stale") {
        // Something wrote to the card between the read and this write. If that was another
        // undo of the same run, the card is back and should be reported as back. Look again.
        try {
          const fresh = await read();
          const again = fresh.cards.get(card.cardId);
          if (again && restoreFor(card, again, fresh.columns, archivedAt).kind === "nothing") outcome = "ok";
        } catch (err) {
          console.error(`[agent-runs] could not reread card ${card.cardId} after a stale undo write`, err);
        }
      }
      if (outcome === "ok") undone.push(label);
      else skipped.push({ ...label, reason: outcome === "stale" ? "changed" : outcome === "not_found" ? "missing" : "failed" });
    }
  }
  return {
    summary: undoSummary(undone.length, skipped),
    undone,
    skipped,
    retryable: skipped.some((item) => item.reason === "failed"),
  };
}

function undoSummary(undone: number, skipped: UndoResult["skipped"]): string {
  const parts: string[] = [];
  const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  parts.push(undone === 0 ? "Nothing was undone." : `Undid the changes to ${count(undone, "card", "cards")}.`);
  const changed = skipped.filter((s) => s.reason === "changed" || s.reason === "missing").length;
  const unknown = skipped.filter((s) => s.reason === "unknown").length;
  const failed = skipped.filter((s) => s.reason === "failed").length;
  if (changed) parts.push(`${count(changed, "card was", "cards were")} left alone because ${changed === 1 ? "it has" : "they have"} changed since.`);
  if (unknown) parts.push(`${count(unknown, "change", "changes")} could not be checked, so ${unknown === 1 ? "it was" : "they were"} left alone.`);
  if (failed) parts.push(`${count(failed, "card", "cards")} could not be put back. Try again.`);
  return parts.join(" ");
}

/** The default single-card write for undo: fb_mutate_card with the service role, for this user only. */
export const mutateCardDirect: UndoDeps["mutate"] = async (userId, cardId, expectedVersion, patch, moveTo) => {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return "error";
  const { error } = await createClient(url, key).rpc("fb_mutate_card", {
    p_user: userId, p_card_id: cardId, p_expected_version: expectedVersion, p_patch: patch, p_move_to: moveTo,
  });
  if (!error) return "ok";
  const message = error.message ?? "";
  if (message.includes("STALE_STATE")) return "stale";
  if (message.includes("CARD_NOT_FOUND")) return "not_found";
  console.error(`[agent-runs] fb_mutate_card failed during undo: ${message}`);
  return "error";
};
