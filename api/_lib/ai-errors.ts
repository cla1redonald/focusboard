/**
 * What the AI routes tell the browser when something goes wrong.
 *
 * The browser gets a fixed, generic message, a stable code and a request id. The real
 * error (which can hold prompt text, card text or account details) only goes to the
 * server log, next to the same request id, so a report from a user can be matched to it.
 */

import { randomUUID } from "node:crypto";

export const AI_ERROR_CODES = {
  /** The daily limit on AI requests is used up (429). */
  DAILY_LIMIT: "AI_DAILY_LIMIT",
  /** The server has no model key (503). */
  NOT_CONFIGURED: "AI_NOT_CONFIGURED",
  /** The model declined the request (422). */
  REFUSED: "AI_REFUSED",
  /** The model answered, but with nothing usable: cut off, empty or the wrong shape (502). */
  NO_RESULT: "AI_NO_RESULT",
  /** The model service is overloaded or rate limiting us (503). */
  BUSY: "AI_BUSY",
  /** The model call ran out of time (504). */
  TIMEOUT: "AI_TIMEOUT",
  /** Any other failure of the model call (502). */
  FAILED: "AI_FAILED",
} as const;

export type AiErrorCode = (typeof AI_ERROR_CODES)[keyof typeof AI_ERROR_CODES];

export type AiFailure = { status: 422 | 429 | 502 | 503 | 504; code: AiErrorCode; message: string };

export const AI_FAILURES = {
  notConfigured: { status: 503, code: AI_ERROR_CODES.NOT_CONFIGURED, message: "AI features are not set up on this server." },
  refused: { status: 422, code: AI_ERROR_CODES.REFUSED, message: "The assistant declined this request. Try wording it differently." },
  noResult: { status: 502, code: AI_ERROR_CODES.NO_RESULT, message: "The assistant did not return a usable answer. Try again." },
  busy: { status: 503, code: AI_ERROR_CODES.BUSY, message: "The assistant is busy right now. Try again in a minute." },
  timeout: { status: 504, code: AI_ERROR_CODES.TIMEOUT, message: "The assistant took too long to answer. Try again." },
  failed: { status: 502, code: AI_ERROR_CODES.FAILED, message: "The assistant could not complete this request." },
} as const satisfies Record<string, AiFailure>;

/** A short id to quote in a bug report and search for in the server log. */
export function newRequestId(): string {
  return `req_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

/**
 * Turn a thrown model-call error into the fixed failure the browser may see. Works on
 * the shape of the error (status, name), so it does not depend on which copy of the SDK
 * threw it. Nothing from the error itself is passed on.
 */
export function describeAiError(err: unknown): AiFailure {
  const e = (err ?? {}) as { status?: unknown; name?: unknown };
  const name = typeof e.name === "string" ? e.name : "";
  if (name === "APIConnectionTimeoutError" || name === "APIUserAbortError" || name === "AbortError" || name === "TimeoutError") {
    return AI_FAILURES.timeout;
  }
  if (e.status === 429 || e.status === 529 || e.status === 503) return AI_FAILURES.busy;
  return AI_FAILURES.failed;
}

/** Log the real error on the server, tagged with the request id the browser was given. */
export function logAiError(route: string, requestId: string, err: unknown): void {
  console.error(`[ai] ${route} failed (${requestId})`, err);
}
