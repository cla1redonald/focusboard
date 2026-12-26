/**
 * Tests for the browser side of the AI features (src/app/useAI.ts): how failures are
 * read, and how a command bar submission is made safe to retry. No network: fetch is a stub.
 */

import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AI_LIMIT_STATUS, useAI } from "./useAI";

vi.mock("./supabase", () => ({ supabase: null }));
vi.mock("./logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

type FetchCall = { url: string; headers: Record<string, string>; body: Record<string, unknown> };
let calls: FetchCall[];
let answers: (() => Promise<Response>)[];

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => () =>
  Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } }));
const page = (status: number, html: string) => () =>
  Promise.resolve(new Response(html, { status, headers: { "content-type": "text/html" } }));
const timedOut = () => () => Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
const offline = () => () => Promise.reject(new TypeError("Failed to fetch"));

const RESULT = {
  summary: "Added it.",
  steps: [{ tool: "add_card", args: { title: "Book the venue" }, ok: true }],
  stoppedAtCap: false,
  outcome: "done",
  changes: [{ cardId: "c1", title: "Book the venue", kind: "added" }],
  runId: "run-from-server",
  undoable: true,
};
const done = () => json(200, { ok: true, data: RESULT });
const sentKey = (index: number) => calls[index].headers["Idempotency-Key"];

beforeEach(() => {
  calls = [];
  answers = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) as Record<string, unknown> });
      const next = answers.shift();
      if (!next) throw new Error(`unexpected request to ${url}`);
      return next();
    })
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function run(hook: { current: ReturnType<typeof useAI> }, instruction: string) {
  let result: Awaited<ReturnType<ReturnType<typeof useAI>["runBoardCommand"]>> = null;
  await act(async () => {
    result = await hook.current.runBoardCommand(instruction);
  });
  return result as Awaited<ReturnType<ReturnType<typeof useAI>["runBoardCommand"]>>;
}

describe("runBoardCommand: the key that makes a retry safe", () => {
  it("sends a fresh key with each submission that got an answer", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(done(), done());
    await run(result, "add a card to book the venue");
    await run(result, "add a card to book the venue");
    expect(calls).toHaveLength(2);
    expect(sentKey(0)).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(sentKey(1)).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    // The first one was answered, so asking again is a new request, not a retry.
    expect(sentKey(1)).not.toBe(sentKey(0));
  });

  it("sends the same key again when the first attempt timed out", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(timedOut(), done());
    expect(await run(result, "add a card to book the venue")).toBeNull();
    expect(result.current.error).toMatch(/may still be running/);
    expect(result.current.error).toMatch(/nothing already done will be repeated/);

    const second = await run(result, "  add a card to book the venue ");
    expect(sentKey(1)).toBe(sentKey(0));
    expect(calls[1].body).toEqual({ instruction: "add a card to book the venue" });
    expect(second?.changes).toHaveLength(1);

    // That retry was answered, so the key is finished with.
    answers.push(done());
    await run(result, "add a card to book the venue");
    expect(sentKey(2)).not.toBe(sentKey(0));
  });

  it("keeps the key when the connection drops or the host sends an error page", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(offline(), page(504, "<html><body>FUNCTION_INVOCATION_TIMEOUT</body></html>"), done());
    await run(result, "tidy the board");
    await run(result, "tidy the board");
    expect(result.current.error).toMatch(/may still be running/);
    // The page's own text is never shown.
    expect(result.current.error).not.toMatch(/FUNCTION_INVOCATION_TIMEOUT|html/);
    await run(result, "tidy the board");
    expect(new Set([sentKey(0), sentKey(1), sentKey(2)]).size).toBe(1);
  });

  it("keeps the key while the server says the first run is still going", async () => {
    const { result } = renderHook(() => useAI());
    const stillRunning = json(409, { ok: false, error: { code: "ALREADY_ACTIVE", message: "This command is still running. Try again in a moment." } });
    answers.push(timedOut(), stillRunning, done());
    await run(result, "tidy the board");
    await run(result, "tidy the board");
    expect(result.current.error).toBe("This command is still running. Try again in a moment.");
    await run(result, "tidy the board");
    expect(new Set([sentKey(0), sentKey(1), sentKey(2)]).size).toBe(1);
  });

  it("uses a new key when the words change, even after a timeout", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(timedOut(), done());
    await run(result, "add a card to book the venue");
    await run(result, "add a card to book the caterer");
    expect(sentKey(1)).not.toBe(sentKey(0));
  });

  it("drops the key once the server has answered with an error", async () => {
    const { result } = renderHook(() => useAI());
    const failed = json(502, { ok: false, error: { code: "AI_UNAVAILABLE", message: "The assistant could not complete this request.", requestId: "req_0123456789abcdef" } });
    answers.push(failed, done());
    await run(result, "tidy the board");
    expect(result.current.error).toBe("The assistant could not complete this request. (ref req_0123456789abcdef)");
    await run(result, "tidy the board");
    expect(sentKey(1)).not.toBe(sentKey(0));
  });

  it("keeps the key when the run finished but its result cannot be read, so Run again does not start a second run", async () => {
    const { result } = renderHook(() => useAI());
    // A 200 from the API whose data is not a result this client understands.
    answers.push(json(200, { ok: true, data: { steps: "?" } }), done());
    expect(await run(result, "add a card to book the venue")).toBeNull();
    expect(result.current.error).toBe("Command failed");
    await run(result, "add a card to book the venue");
    expect(sentKey(1)).toBe(sentKey(0));
  });

  it("keeps the key however long the wait, because the screen still says nothing will be repeated", async () => {
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(1_000_000);
    const { result } = renderHook(() => useAI());
    answers.push(timedOut(), done());
    await run(result, "add a card to book the venue");
    now.mockReturnValue(1_000_000 + 60 * 60_000);
    expect(result.current.error).toMatch(/nothing already done will be repeated/);
    await run(result, "add a card to book the venue");
    expect(sentKey(1)).toBe(sentKey(0));
    now.mockRestore();
  });

  it("still knows an unanswered command after another one has run in between", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(timedOut(), done(), done());
    await run(result, "add a card to book the venue");
    await run(result, "archive the old cards");
    await run(result, "add a card to book the venue");
    expect(sentKey(1)).not.toBe(sentKey(0));
    expect(sentKey(2)).toBe(sentKey(0));
  });

  it("keeps the key when a retry is turned away before the server looked the first attempt up", async () => {
    const { result } = renderHook(() => useAI());
    const couldNotStart = json(503, { ok: false, error: { code: "AI_UNAVAILABLE", message: "The assistant could not start. Try again in a minute." } });
    const signedOut = json(401, { ok: false, error: { code: "NOT_AUTHENTICATED", message: "Sign in again." } });
    answers.push(timedOut(), couldNotStart, signedOut, done());
    for (let i = 0; i < 4; i++) await run(result, "add a card to book the venue");
    expect(new Set([0, 1, 2, 3].map(sentKey)).size).toBe(1);
  });

  it("drops the key when a retry gets the first attempt's stored failure", async () => {
    const { result } = renderHook(() => useAI());
    const stored = json(502, { ok: false, error: { code: "AI_UNAVAILABLE", message: "The assistant could not complete this request." } }, { "Idempotent-Replayed": "true" });
    answers.push(timedOut(), stored, done());
    for (let i = 0; i < 3; i++) await run(result, "tidy the board");
    expect(sentKey(1)).toBe(sentKey(0));
    expect(sentKey(2)).not.toBe(sentKey(0));
  });

  it("says when a result is the earlier attempt's, and only then", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(timedOut(), json(200, { ok: true, data: RESULT }, { "Idempotent-Replayed": "true" }), done());
    await run(result, "add a card to book the venue");
    expect((await run(result, "add a card to book the venue"))?.replayed).toBe(true);
    expect(await run(result, "add a card to book the venue")).not.toHaveProperty("replayed");
  });

  it("shows the daily limit message as the server wrote it, with no reference", async () => {
    const { result } = renderHook(() => useAI());
    const message = "You have used all 100 AI requests for today. The limit resets at midnight UTC.";
    answers.push(json(429, { ok: false, error: { code: "RATE_LIMITED", message, requestId: "req_0123456789abcdef" } }));
    expect(await run(result, "tidy the board")).toBeNull();
    expect(result.current.error).toBe(message);
  });

  it("reads a result from a server that does not send the newer fields", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(json(200, { ok: true, data: { summary: "ok", steps: [], stoppedAtCap: true } }));
    expect(await run(result, "tidy the board")).toEqual({ summary: "ok", steps: [], stoppedAtCap: true, outcome: "step_limit", changes: [], undoable: false });
  });

  it("drops malformed changes instead of failing, and offers no undo without a run id", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(json(200, { ok: true, data: { ...RESULT, runId: undefined, changes: [RESULT.changes[0], { cardId: 7 }, "x", { cardId: "c2", title: "T", kind: "deleted" }] } }));
    const parsed = await run(result, "tidy the board");
    expect(parsed?.changes).toEqual([RESULT.changes[0]]);
    expect(parsed?.undoable).toBe(false);
  });
});

describe("undoBoardCommand", () => {
  it("names the run and nothing else, and returns what was put back", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(json(200, { ok: true, data: {
      runId: "run-1", summary: "Undid the changes to 1 card. 1 card was left alone because it has changed since.",
      undone: [{ cardId: "c1", title: "Book the venue" }],
      skipped: [{ cardId: "c2", title: "Write report", reason: "changed" }, { cardId: null, title: "Maybe added", reason: "unknown" }],
    } }));
    let undone: Awaited<ReturnType<ReturnType<typeof useAI>["undoBoardCommand"]>> = null;
    await act(async () => {
      undone = await result.current.undoBoardCommand("run-1");
    });
    expect(calls[0].url).toBe("/api/ai/agent/undo");
    expect(calls[0].body).toEqual({ runId: "run-1" });
    expect(undone).toEqual({
      summary: "Undid the changes to 1 card. 1 card was left alone because it has changed since.",
      undone: [{ cardId: "c1", title: "Book the venue" }],
      skipped: [{ cardId: "c2", title: "Write report", reason: "changed" }, { cardId: null, title: "Maybe added", reason: "unknown" }],
      retryable: false,
    });
  });

  it("passes on that an undo is worth pressing again, only when the server says exactly that", async () => {
    const { result } = renderHook(() => useAI());
    const reply = (retryable: unknown) => json(200, { ok: true, data: {
      runId: "run-1", summary: "Nothing was undone. 1 card could not be put back. Try again.",
      undone: [], skipped: [{ cardId: "c2", title: "Write report", reason: "failed" }], retryable,
    } });
    answers.push(reply(true), reply("yes"));
    const seen: (boolean | undefined)[] = [];
    await act(async () => {
      seen.push((await result.current.undoBoardCommand("run-1"))?.retryable);
      seen.push((await result.current.undoBoardCommand("run-1"))?.retryable);
    });
    expect(seen).toEqual([true, false]);
  });

  it("gives up after 30 seconds when the answer starts and then stalls, instead of loading for ever", async () => {
    vi.useFakeTimers();
    // Headers arrive at once. The body never does.
    const stalled = () => Promise.resolve(new Response(new ReadableStream({ start() {} }), { status: 200, headers: { "content-type": "application/json" } }));
    answers.push(stalled);
    const { result } = renderHook(() => useAI());
    let undone: unknown = "unset";
    // Never awaited: if the hook did hang, awaiting it inside act would time out and break
    // every test after this one.
    act(() => {
      void result.current.undoBoardCommand("run-1").then((value) => { undone = value; });
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(29_000);
    });
    expect(undone).toBe("unset");
    expect(result.current.isLoading).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(undone).toBeNull();
    expect(result.current.isLoading).toBe(false);
    expect(result.current.error).toBe("That took too long. Try again.");
  });

  it("reports a failure and returns null", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(json(404, { ok: false, error: { code: "NOT_FOUND", message: "There is nothing to undo for that command." } }));
    let undone: unknown = "unset";
    await act(async () => {
      undone = await result.current.undoBoardCommand("run-1");
    });
    expect(undone).toBeNull();
    expect(result.current.error).toBe("There is nothing to undo for that command.");
  });
});

describe("the single-shot endpoints: reading a failure", () => {
  it("shows the server's plain message and its reference for a server fault", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(json(502, { error: "The assistant could not complete this request.", code: "AI_FAILED", requestId: "req_aaaaaaaaaaaaaaaa" }));
    let out: unknown;
    await act(async () => {
      out = await result.current.breakdownTask("Plan the launch");
    });
    expect(out).toBeNull();
    expect(result.current.error).toBe("The assistant could not complete this request. (ref req_aaaaaaaaaaaaaaaa)");
  });

  it("treats a breakdown with no usable subtask as a failure, not as an empty success", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(json(200, { success: true, subtasks: [{ text: 7 }] }));
    let out: unknown;
    await act(async () => {
      out = await result.current.breakdownTask("Plan the launch");
    });
    expect(out).toBeNull();
    expect(result.current.error).toBe("The assistant did not return a usable answer. Try again.");
  });

  it("shows the daily limit message without a reference", async () => {
    const { result } = renderHook(() => useAI());
    const error = "You have used all 100 AI requests for today. The limit resets at midnight UTC.";
    answers.push(json(429, { error, code: "AI_DAILY_LIMIT", requestId: "req_aaaaaaaaaaaaaaaa", limit: 100 }));
    await act(async () => {
      await result.current.getDailyFocus([{ id: "c1", title: "T", column: "todo", tags: [], urgencyLevel: "none", createdAt: "2026-01-01" }]);
    });
    expect(result.current.error).toBe(error);
  });

  it("says which failure is the daily limit, and gives the message at once to the code that made the call", async () => {
    const { result } = renderHook(() => useAI());
    const error = "You have used all 3 AI requests for today. The limit resets at midnight UTC.";
    answers.push(json(429, { error, code: "AI_DAILY_LIMIT", requestId: "req_aaaaaaaaaaaaaaaa", limit: 3 }));
    let seenRightAfter: string | null = "unset";
    await act(async () => {
      const parsed = await result.current.parseCard("call the venue on Friday");
      // Read before React has rendered again: this is what a caller's own code sees.
      if (parsed === null) seenRightAfter = result.current.lastError();
    });
    expect(seenRightAfter).toBe(error);
    expect(result.current.errorStatus).toBe(AI_LIMIT_STATUS);

    // Any other failure is not the limit, and a success clears both.
    answers.push(json(502, { error: "The assistant could not complete this request.", code: "AI_FAILED", requestId: "req_aaaaaaaaaaaaaaaa" }));
    await act(async () => {
      await result.current.parseCard("call the venue on Friday");
    });
    expect(result.current.errorStatus).toBe(502);
    answers.push(json(200, { success: true, card: { title: "Call the venue" } }));
    await act(async () => {
      await result.current.parseCard("call the venue on Friday");
    });
    expect(result.current.error).toBeNull();
    expect(result.current.errorStatus).toBeNull();
    expect(result.current.lastError()).toBeNull();
  });

  it("copes with an error page that is not JSON", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(page(504, "<html>An error occurred with your deployment</html>"));
    let out: unknown = "unset";
    await act(async () => {
      out = await result.current.parseCard("call the venue on Friday");
    });
    expect(out).toBeNull();
    // Before this change the JSON parse error itself ("Unexpected token '<'...") was shown.
    expect(result.current.error).toBe("Failed to parse card");
  });

  it("uses the request id header when the body has none", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(() => Promise.resolve(new Response("upstream gone", { status: 503, headers: { "X-Request-Id": "req_bbbbbbbbbbbbbbbb" } })));
    await act(async () => {
      await result.current.suggestTags("Plan the launch");
    });
    expect(result.current.error).toBe("Failed to get suggestions (ref req_bbbbbbbbbbbbbbbb)");
  });

  it("says so in plain words when the request times out or the network is down", async () => {
    const { result } = renderHook(() => useAI());
    answers.push(timedOut(), offline());
    await act(async () => {
      await result.current.breakdownTask("Plan the launch");
    });
    expect(result.current.error).toBe("That took too long. Try again.");
    await act(async () => {
      await result.current.breakdownTask("Plan the launch");
    });
    expect(result.current.error).toBe("Could not reach the server. Check your connection and try again.");
  });

  it("waits 45 seconds, long enough for the server's two attempts, before giving up", async () => {
    vi.useFakeTimers();
    let aborted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        })
      )
    );
    const { result } = renderHook(() => useAI());
    let pending!: Promise<unknown>;
    act(() => {
      pending = result.current.breakdownTask("Plan the launch");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(44_000);
    });
    expect(aborted).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      await pending;
    });
    expect(aborted).toBe(true);
  });
});
