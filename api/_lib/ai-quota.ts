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
 * not written back when the database recovers.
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

// userId -> today's count on this instance. Only used when the database cannot count.
const memoryCounts = new Map<string, { day: string; calls: number }>();

/** For tests. */
export function resetAiQuotaMemory(): void {
  memoryCounts.clear();
}

/** Yesterday's entries are dead weight: drop them when the day turns. */
function dropOldDays(day: string): void {
  for (const [key, entry] of memoryCounts) {
    if (entry.day !== day) memoryCounts.delete(key);
  }
}

/**
 * Keep the database's latest count for this user, so that if the database stops
 * answering later today the count in memory carries on from there, not from zero.
 * Without this, a user at the limit would get a whole new allowance from one failed call.
 */
function rememberDurableCount(userId: string, used: number, day: string): void {
  dropOldDays(day);
  const known = memoryCounts.get(userId)?.calls ?? 0;
  memoryCounts.set(userId, { day, calls: Math.max(known, used) });
}

function consumeInMemory(userId: string, limit: number, day: string): { allowed: boolean; used: number } {
  dropOldDays(day);
  const used = memoryCounts.get(userId)?.calls ?? 0;
  if (used >= limit) return { allowed: false, used };
  memoryCounts.set(userId, { day, calls: used + 1 });
  return { allowed: true, used: used + 1 };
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
  const now = (deps.now ?? (() => new Date()))();
  const limit = aiDailyLimit(deps.env);
  const day = now.toISOString().slice(0, 10);
  const resetAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
  const base = { limit, resetAt };

  // Nothing to count: the routes are switched off.
  if (limit === 0) return { ...base, allowed: false, used: 0, durable: true };

  try {
    const result = await (deps.rpc ?? defaultRpc)(userId, limit);
    if (result && !result.error) {
      const row = (Array.isArray(result.data) ? result.data[0] : result.data) as ConsumeRow | null | undefined;
      if (row && typeof row.allowed === "boolean" && typeof row.used === "number") {
        rememberDurableCount(userId, row.used, day);
        return { ...base, allowed: row.allowed, used: row.used, durable: true };
      }
      console.error("[ai-quota] fb_ai_consume returned an unexpected shape; counting in memory.");
    } else if (result?.error) {
      console.error(`[ai-quota] fb_ai_consume failed (${result.error.code ?? "?"}: ${result.error.message ?? ""}); counting in memory. Is the ai_usage migration applied?`);
    }
  } catch (err) {
    console.error("[ai-quota] fb_ai_consume threw; counting in memory.", err);
  }

  return { ...base, ...consumeInMemory(userId, limit, day), durable: false };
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
