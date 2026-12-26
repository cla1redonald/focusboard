import { afterEach, describe, expect, it, vi } from "vitest";
import { triggerProcessing } from "./capture-trigger";

const body = { capture_id: "cap-1", user_id: "user-1", internal_secret: "x", allow_auto_add: false };

describe("handing a capture to processing", () => {
  afterEach(() => vi.restoreAllMocks());

  it("gives up on a call that never answers, and makes it once more", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    // Stands in for the clock: every time limit asked for runs out at once.
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort(new Error("timed out")));
    let calls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      calls++;
      if (calls > 1) return Promise.resolve(new Response("{}", { status: 200 }));
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason));
      });
    });
    expect(await triggerProcessing("https://focusboard.example/api/capture/process", body)).toBe(true);
    expect(calls).toBe(2);
  }, 3000);
});
