/**
 * Tests for the daily AI limit (api/_lib/ai-quota.ts). No database: the RPC is a fake.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_AI_DAILY_CALL_LIMIT,
  aiDailyLimit,
  consumeAiCall,
  quotaMessage,
  resetAiQuotaMemory,
  retryAfterSeconds,
} from "./ai-quota.js";

const NOON = () => new Date("2026-03-10T12:00:00.000Z");
const missingFunction = { data: null, error: { code: "PGRST202", message: "function not found" } };

beforeEach(() => {
  resetAiQuotaMemory();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("aiDailyLimit", () => {
  it("uses the default when the variable is unset or blank", () => {
    expect(aiDailyLimit({})).toBe(DEFAULT_AI_DAILY_CALL_LIMIT);
    expect(aiDailyLimit({ AI_DAILY_CALL_LIMIT: "  " })).toBe(DEFAULT_AI_DAILY_CALL_LIMIT);
  });

  it("reads a whole number, including zero", () => {
    expect(aiDailyLimit({ AI_DAILY_CALL_LIMIT: "25" })).toBe(25);
    expect(aiDailyLimit({ AI_DAILY_CALL_LIMIT: " 0 " })).toBe(0);
  });

  it.each(["-1", "ten", "1.5", "Infinity", "NaN"])("falls back to the default, never to no limit, for %s", (raw) => {
    expect(aiDailyLimit({ AI_DAILY_CALL_LIMIT: raw })).toBe(DEFAULT_AI_DAILY_CALL_LIMIT);
  });
});

describe("consumeAiCall with the database counting", () => {
  it("passes the user and the limit to the database and reports its answer", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ allowed: true, used: 3 }], error: null });
    const decision = await consumeAiCall("user-1", { rpc, now: NOON, env: { AI_DAILY_CALL_LIMIT: "5" } });
    expect(rpc).toHaveBeenCalledWith("user-1", 5);
    expect(decision).toEqual({ allowed: true, used: 3, limit: 5, durable: true, resetAt: "2026-03-11T00:00:00.000Z" });
  });

  it("refuses when the database says the limit is reached", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { allowed: false, used: 5 }, error: null });
    const decision = await consumeAiCall("user-1", { rpc, now: NOON, env: { AI_DAILY_CALL_LIMIT: "5" } });
    expect(decision.allowed).toBe(false);
    expect(decision.durable).toBe(true);
  });

  it("refuses everything at a limit of zero without asking the database", async () => {
    const rpc = vi.fn();
    const decision = await consumeAiCall("user-1", { rpc, now: NOON, env: { AI_DAILY_CALL_LIMIT: "0" } });
    expect(decision.allowed).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
    expect(quotaMessage(decision)).toMatch(/switched off/);
  });
});

describe("consumeAiCall when the database cannot count", () => {
  const env = { AI_DAILY_CALL_LIMIT: "2" };

  it.each([
    ["the function is missing", () => Promise.resolve(missingFunction)],
    ["the database is not configured", () => Promise.resolve(null)],
    ["the call throws", () => Promise.reject(new Error("network down"))],
    ["the answer has the wrong shape", () => Promise.resolve({ data: [{ calls: 1 }], error: null })],
  ])("still enforces the limit in memory when %s", async (_name, rpc) => {
    const first = await consumeAiCall("user-1", { rpc, now: NOON, env });
    const second = await consumeAiCall("user-1", { rpc, now: NOON, env });
    const third = await consumeAiCall("user-1", { rpc, now: NOON, env });
    expect([first.allowed, second.allowed, third.allowed]).toEqual([true, true, false]);
    expect([first.used, second.used, third.used]).toEqual([1, 2, 2]);
    expect(third.durable).toBe(false);
  });

  it("carries on from the database's last count when the database then fails, not from zero", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The database says this user has used both of today's requests.
    const full = () => Promise.resolve({ data: [{ allowed: false, used: 2 }], error: null });
    expect((await consumeAiCall("user-1", { rpc: full, now: NOON, env })).allowed).toBe(false);
    // Then it stops answering. The user must not get a fresh allowance in memory.
    const down = () => Promise.reject(new Error("network down"));
    const after = await consumeAiCall("user-1", { rpc: down, now: NOON, env });
    expect(after).toMatchObject({ allowed: false, used: 2, durable: false });
    // Someone with one request left gets exactly one more.
    const one = () => Promise.resolve({ data: [{ allowed: true, used: 1 }], error: null });
    await consumeAiCall("user-2", { rpc: one, now: NOON, env });
    expect((await consumeAiCall("user-2", { rpc: down, now: NOON, env })).allowed).toBe(true);
    expect((await consumeAiCall("user-2", { rpc: down, now: NOON, env })).allowed).toBe(false);
    // And the remembered count does not outlive the day.
    const nextDay = await consumeAiCall("user-1", { rpc: down, now: () => new Date("2026-03-11T00:00:01.000Z"), env });
    expect(nextDay).toMatchObject({ allowed: true, used: 1 });
  });

  it("still counts the calls let through during an outage once the database answers again", async () => {
    const down = () => Promise.reject(new Error("network down"));
    // Both of today's requests are let through in memory. The database knows of neither.
    expect((await consumeAiCall("user-1", { rpc: down, now: NOON, env })).allowed).toBe(true);
    expect((await consumeAiCall("user-1", { rpc: down, now: NOON, env })).allowed).toBe(true);
    const back = () => Promise.resolve({ data: [{ allowed: true, used: 1 }], error: null });
    expect(await consumeAiCall("user-1", { rpc: back, now: NOON, env })).toMatchObject({ allowed: false, used: 2, durable: true });
    // Nobody else is affected, and the next day starts clean.
    expect((await consumeAiCall("user-2", { rpc: back, now: NOON, env })).allowed).toBe(true);
    const nextDay = () => new Date("2026-03-11T00:00:01.000Z");
    expect(await consumeAiCall("user-1", { rpc: back, now: nextDay, env })).toMatchObject({ allowed: true, used: 1 });
  });

  it("does not lose the new day's count when an answer from before midnight arrives late", async () => {
    const down = () => Promise.reject(new Error("network down"));
    let clock = new Date("2026-03-10T23:59:59.000Z");
    const now = () => clock;
    let answer: (value: { data: unknown; error: null }) => void = () => {};
    const slow = consumeAiCall("user-1", { rpc: () => new Promise((resolve) => { answer = resolve; }), now, env });
    clock = new Date("2026-03-11T00:00:01.000Z");
    expect((await consumeAiCall("user-1", { rpc: down, now, env })).allowed).toBe(true);
    expect((await consumeAiCall("user-1", { rpc: down, now, env })).allowed).toBe(true);
    answer({ data: [{ allowed: true, used: 1 }], error: null });
    await slow;
    expect((await consumeAiCall("user-1", { rpc: down, now, env })).allowed).toBe(false);
  });

  it("counts a call whose database request fails after midnight against the new day", async () => {
    let clock = new Date("2026-03-10T23:59:59.000Z");
    const now = () => clock;
    const failsLate = async () => { clock = new Date("2026-03-11T00:00:01.000Z"); throw new Error("timeout"); };
    const decision = await consumeAiCall("user-1", { rpc: failsLate, now, env });
    expect(decision).toMatchObject({ allowed: true, used: 1, resetAt: "2026-03-12T00:00:00.000Z" });
    const down = () => Promise.reject(new Error("network down"));
    expect((await consumeAiCall("user-1", { rpc: down, now, env })).used).toBe(2);
  });

  it("counts each user separately", async () => {
    const rpc = () => Promise.resolve(missingFunction);
    await consumeAiCall("user-1", { rpc, now: NOON, env });
    await consumeAiCall("user-1", { rpc, now: NOON, env });
    expect((await consumeAiCall("user-1", { rpc, now: NOON, env })).allowed).toBe(false);
    expect((await consumeAiCall("user-2", { rpc, now: NOON, env })).allowed).toBe(true);
  });

  it("starts again on the next UTC day", async () => {
    const rpc = () => Promise.resolve(missingFunction);
    await consumeAiCall("user-1", { rpc, now: NOON, env });
    await consumeAiCall("user-1", { rpc, now: NOON, env });
    const lateSameDay = await consumeAiCall("user-1", { rpc, now: () => new Date("2026-03-10T23:59:59.000Z"), env });
    const nextDay = await consumeAiCall("user-1", { rpc, now: () => new Date("2026-03-11T00:00:01.000Z"), env });
    expect(lateSameDay.allowed).toBe(false);
    expect(nextDay).toMatchObject({ allowed: true, used: 1, resetAt: "2026-03-12T00:00:00.000Z" });
  });
});

describe("what the caller is told", () => {
  it("names the limit and when it resets", () => {
    expect(quotaMessage({ limit: 100 })).toBe("You have used all 100 AI requests for today. The limit resets at midnight UTC.");
  });

  it("gives whole seconds until the reset, at least one", () => {
    expect(retryAfterSeconds({ resetAt: "2026-03-11T00:00:00.000Z" }, NOON())).toBe(12 * 3600);
    expect(retryAfterSeconds({ resetAt: "2026-03-10T00:00:00.000Z" }, NOON())).toBe(1);
  });
});
