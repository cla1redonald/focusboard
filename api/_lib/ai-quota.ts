/**
 * Spend guard for the AI routes: a daily limit on AI requests per user.
 *
 * Every AI route calls consumeAiCall() before it calls a model. One request counts as
 * one call, whatever happens next: a request that then fails still counts, so a retry
 * storm cannot run up a bill.
 *
 * The count is kept in Postgres (table ai_usage, function fb_ai_consume, added by
 * supabase/migrations/20261225120000_ai_usage_and_agent_runs.sql). The function adds one
 * only while the count is under the limit, in a single statement, so two requests at
 * once cannot both take the last call.
 *
 * Until that migration is applied, or whenever the database call fails, the count falls
 * back to memory. That is weaker: each server instance counts by itself and forgets on a
 * restart, so the real ceiling is the limit times the number of instances. It still
 * stops a runaway loop on one instance, and it never lets the limit be skipped.
 *
 * Each instance also remembers the last count the database gave it for a user. If the
 * database then fails, the count in memory carries on from that number, so a user who
 * was already at the limit stays refused on that instance. Calls counted in memory are
 * not written back when the database recovers, but the instance that let them through
 * goes on adding them to the database's count until midnight UTC.
 */

import { createClient } from "@supabase/supabase-js";

export const DEFAULT_AI_DAILY_CALL_LIMIT = 100;

export type QuotaDecision = {
  allowed: boolean;
  limit: number;
  /** Calls counted today, including this one when it was allowed. */
  used: number;
  /** When the count resets: the next midnight UTC, as an ISO string. */
  resetAt: string;
  /** False when the count came from memory, not the database. */
  durable: boolean;
};

type ConsumeRow = { allowed?: unknown; used?: unknown };
type RpcResult = { data: unknown; error: { code?: string; message?: string } | null };

export type QuotaDeps = {
  /** Calls fb_ai_consume. Returns null when the database is not configured. */
  rpc?: (userId: string, limit: number) => Promise<RpcResult | null>;
  now?: () => Date;
  env?: Record<string, string | undefined>;
};

/**
 * The limit from AI_DAILY_CALL_LIMIT. Unset, blank or not a whole number of zero or more
 * gives the default, never "no limit". Zero switches the AI routes off.
 */
export function aiDailyLimit(env: Record<string, string | undefined> = process.env): number {
  const raw = env.AI_DAILY_CALL_LIMIT;
  if (raw === undefined || raw.trim() === "") return DEFAULT_AI_DAILY_CALL_LIMIT;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 0) {
    console.error(`[ai-quota] AI_DAILY_CALL_LIMIT is not a whole number of zero or more; using ${DEFAULT_AI_DAILY_CALL_LIMIT}.`);
    return DEFAULT_AI_DAILY_CALL_LIMIT;
  }
  return value;
}

// userId -> what this instance knows of today's count: the last number the database gave
// (`durable`) and the calls let through while it could not count (`extra`).
type DayCount = { day: string; durable: number; extra: number };
const memoryCounts = new Map<string, DayCount>();

/** For tests. */
export function resetAiQuotaMemory(): void {
  memoryCounts.clear();
}

/**
 * This user's entry for `day`. Entries from earlier days are dropped on the way. An answer
 * that set out before midnight can arrive after it, so an entry from a later day is never
 * dropped or replaced: such an answer gets a blank entry that is not kept.
 */
function countFor(userId: string, day: string): DayCount {
  for (const [key, entry] of memoryCounts) {
    if (entry.day < day) memoryCounts.delete(key);
  }
  const known = memoryCounts.get(userId);
  if (known?.day === day) return known;
  const fresh = { day, durable: 0, extra: 0 };
  if (!known) memoryCounts.set(userId, fresh);
  return fresh;
}

/**
 * Combine the database's answer with the calls it never saw. The number is also kept, so
 * that if the database stops answering later today the count carries on from there. Without
 * the first, an outage would hand out a second allowance; without the second, one failed
 * call would.
 */
function withUnseenCalls(userId: string, row: { allowed: boolean; used: number }, limit: number, day: string) {
  const count = countFor(userId, day);
  count.durable = Math.max(count.durable, row.used);
  const used = row.used + count.extra;
  return { allowed: row.allowed && used <= limit, used: count.extra > 0 ? Math.min(used, limit) : row.used };
}

function consumeInMemory(userId: string, limit: number, day: string): { allowed: boolean; used: number } {
  const count = countFor(userId, day);
  const used = count.durable + count.extra;
  if (used >= limit) return { allowed: false, used };
  count.extra += 1;
  return { allowed: true, used: used + 1 };
}

/** The UTC day a moment falls in, and when that day's count resets. */
function dayOf(now: Date): { day: string; resetAt: string } {
  return {
    day: now.toISOString().slice(0, 10),
    resetAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString(),
  };
}

async function defaultRpc(userId: string, limit: number): Promise<RpcResult | null> {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  const { data, error } = await createClient(url, key).rpc("fb_ai_consume", { p_user: userId, p_limit: limit });
  return { data, error };
}

/** Count one AI request for this user and say whether it may go ahead. */
export async function consumeAiCall(userId: string, deps: QuotaDeps = {}): Promise<QuotaDecision> {
  const now = deps.now ?? (() => new Date());
  const limit = aiDailyLimit(deps.env);
  const { day, resetAt } = dayOf(now());
  const base = { limit, resetAt };

  // Nothing to count: the routes are switched off.
  if (limit === 0) return { ...base, allowed: false, used: 0, durable: true };

  try {
    const result = await (deps.rpc ?? defaultRpc)(userId, limit);
    if (result && !result.error) {
      const row = (Array.isArray(result.data) ? result.data[0] : result.data) as ConsumeRow | null | undefined;
      if (row && typeof row.allowed === "boolean" && typeof row.used === "number") {
        const answer = { allowed: row.allowed, used: row.used };
        return { ...base, ...withUnseenCalls(userId, answer, limit, day), durable: true };
      }
      console.error("[ai-quota] fb_ai_consume returned an unexpected shape; counting in memory.");
    } else if (result?.error) {
      console.error(`[ai-quota] fb_ai_consume failed (${result.error.code ?? "?"}: ${result.error.message ?? ""}); counting in memory. Is the ai_usage migration applied?`);
    }
  } catch (err) {
    console.error("[ai-quota] fb_ai_consume threw; counting in memory.", err);
  }

  // The day is read again: the failed call may have crossed midnight.
  const today = dayOf(now());
  return { limit, resetAt: today.resetAt, ...consumeInMemory(userId, limit, today.day), durable: false };
}

/** What a refused caller is told. Plain, and shown as is by the UI. */
export function quotaMessage(decision: Pick<QuotaDecision, "limit">): string {
  if (decision.limit === 0) return "AI features are switched off on this server.";
  return `You have used all ${decision.limit} AI requests for today. The limit resets at midnight UTC.`;
}

/** Whole seconds until the count resets, for a Retry-After header. */
export function retryAfterSeconds(decision: Pick<QuotaDecision, "resetAt">, now: Date = new Date()): number {
  return Math.max(1, Math.ceil((Date.parse(decision.resetAt) - now.getTime()) / 1000));
}
