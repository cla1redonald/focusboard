import React from "react";
import type { Tag, Column } from "./types";
import { supabase } from "./supabase";
import { logger } from "./logger";

// How long the browser waits for a single-shot AI endpoint. The server gives the model two
// attempts of 20 seconds each, so 45 seconds lets it finish and answer.
const DEFAULT_TIMEOUT_MS = 45000;
// The command bar's agent makes several model calls. The server stops itself well before this.
const AGENT_TIMEOUT_MS = 90000;
const UNDO_TIMEOUT_MS = 30000;

/**
 * An AI request that failed. `message` is written for the person using the app.
 * `noAnswer` is true when the server sent nothing we could read (a timeout, a dropped
 * connection, an error page from the hosting layer), so the request may still be running.
 */
export class AiRequestError extends Error {
  readonly noAnswer: boolean;
  /** The HTTP status of the server's answer, when there was one. */
  readonly status: number | null;
  constructor(message: string, noAnswer = false, cause?: unknown, status: number | null = null) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "AiRequestError";
    this.noAnswer = noAnswer;
    this.status = status;
  }
}

/** The daily limit: asking again cannot work until the limit resets. */
export const AI_LIMIT_STATUS = 429;

/**
 * Get the current session access token for API authentication
 */
async function getAuthToken(): Promise<string | null> {
  if (!supabase) return null;
  const { data: { session } } = await supabase.auth.getSession();
  return session?.access_token ?? null;
}

/**
 * Create headers with auth token
 */
async function getAuthHeaders(): Promise<Record<string, string>> {
  const token = await getAuthToken();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Fetch a JSON answer, with one timeout over the whole exchange: the wait for the
 * response and the reading of its body. `data` is null when the body is not JSON.
 *
 * The body is read here, inside the timeout, on purpose. Headers can arrive and the
 * body then stall, and a read with no timeout would leave the caller loading for ever.
 */
async function fetchJson(
  url: string,
  options: RequestInit,
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<{ response: Response; data: unknown }> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    // Raced against the abort, so the timeout holds even where aborting does not
    // interrupt a body read that has already started.
    const timedOut = new Promise<never>((_resolve, reject) => {
      const stop = () => reject(new DOMException("The request timed out.", "AbortError"));
      if (controller.signal.aborted) stop();
      else controller.signal.addEventListener("abort", stop, { once: true });
    });
    const data = await Promise.race([readJson(response), timedOut]);
    return { response, data };
  } catch (error) {
    // The abort is ours: the timer above is the only thing that aborts this request.
    // (The name is checked as well because a DOMException is not an Error everywhere.)
    if (controller.signal.aborted || (isRecord(error) && error.name === "AbortError")) {
      throw new AiRequestError("That took too long. Try again.", true, error);
    }
    throw new AiRequestError("Could not reach the server. Check your connection and try again.", true, error);
  } finally {
    clearTimeout(timeoutId);
  }
}

/** The response body as JSON, or null when it is not JSON (an error page, an empty body). */
async function readJson(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return null;
  }
}

type ParsedCard = {
  title: string;
  column?: string;
  tags?: string[];
  dueDate?: string;
  swimlane?: "work" | "personal";
  notes?: string;
};

type Subtask = {
  text: string;
  estimatedEffort?: "quick" | "medium" | "large";
};

type BreakdownResult = {
  subtasks: Subtask[];
  suggestion?: string;
};

type FocusSuggestion = {
  cardId: string;
  reason: string;
  priority: 1 | 2 | 3;
};

type DailyFocusResult = {
  suggestions: FocusSuggestion[];
  insight?: string;
};

type CardForFocus = {
  id: string;
  title: string;
  column: string;
  dueDate?: string;
  tags: string[];
  urgencyLevel: string;
  createdAt: string;
  blockedReason?: string;
};

type PlanSuggestion = {
  cardId: string;
  suggestedDate: string;
  reason: string;
};

type WeeklyPlanResult = {
  suggestions: PlanSuggestion[];
  weeklyGoal?: string;
  capacityWarning?: string;
};

type CardForPlan = {
  id: string;
  title: string;
  column: string;
  dueDate?: string;
  tags: string[];
  swimlane: string;
};

export type AgentCommandStep = {
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  error?: string;
};

/** One change the agent made to one card. `to` is a column id. */
export type AgentCardChange = {
  cardId: string;
  title: string;
  kind: "added" | "moved" | "completed" | "updated";
  to?: string;
};

export type AgentCommandResult = {
  summary: string;
  steps: AgentCommandStep[];
  stoppedAtCap: boolean;
  /** How the run ended. "done" is the only value that means it finished. */
  outcome: string;
  /** Every card change the run is known to have made, in order. */
  changes: AgentCardChange[];
  /** Names the run for undo. Missing only from a server older than this client. */
  runId?: string;
  /** True when at least one of the changes can be put back. */
  undoable: boolean;
  /** True when this is what an earlier attempt did, and nothing ran this time. */
  replayed?: true;
};

export type AgentUndoResult = {
  summary: string;
  undone: { cardId: string; title: string }[];
  skipped: { cardId: string | null; title: string; reason: string }[];
  /** True when a write failed and pressing Undo again may finish the job. */
  retryable: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * The message to show for a failed AI request. The server only ever sends fixed, plain
 * messages. A reference is added for server faults so it can be matched to the server log.
 */
function failureMessage(response: Response, data: unknown, fallback: string): string {
  let message = fallback;
  let reference: string | null = response.headers.get("X-Request-Id");
  if (isRecord(data)) {
    if (typeof data.error === "string" && data.error) {
      // The single-shot endpoints: { error, code, requestId }.
      message = data.error;
      if (typeof data.requestId === "string") reference = data.requestId;
    } else if (isRecord(data.error) && typeof data.error.message === "string" && data.error.message) {
      // The Hono routes: { ok: false, error: { code, message, requestId } }.
      message = data.error.message;
      if (typeof data.error.requestId === "string") reference = data.error.requestId;
    }
  }
  return response.status >= 500 && reference ? `${message} (ref ${reference})` : message;
}

/** The JSON body of a single-shot AI endpoint, or an AiRequestError saying what went wrong. */
function readAnswer(response: Response, data: unknown, fallback: string): unknown {
  if (!response.ok) throw new AiRequestError(failureMessage(response, data, fallback), false, undefined, response.status);
  // A 200 that is not JSON is not an answer from the API (a cached page, a proxy).
  if (data === null) throw new AiRequestError(fallback);
  return data;
}

/** A fresh key for one command bar submission: a UUID where the browser can make one. */
function newSubmissionKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function isParsedCard(value: unknown): value is ParsedCard {
  if (!isRecord(value) || typeof value.title !== "string") return false;
  return (
    (value.column === undefined || typeof value.column === "string") &&
    (value.tags === undefined || Array.isArray(value.tags)) &&
    (value.dueDate === undefined || typeof value.dueDate === "string") &&
    (value.swimlane === undefined || value.swimlane === "work" || value.swimlane === "personal") &&
    (value.notes === undefined || typeof value.notes === "string")
  );
}

function isSubtask(value: unknown): value is Subtask {
  if (!isRecord(value) || typeof value.text !== "string") return false;
  return (
    value.estimatedEffort === undefined ||
    value.estimatedEffort === "quick" ||
    value.estimatedEffort === "medium" ||
    value.estimatedEffort === "large"
  );
}

function isFocusSuggestion(value: unknown): value is FocusSuggestion {
  return (
    isRecord(value) &&
    typeof value.cardId === "string" &&
    typeof value.reason === "string" &&
    (value.priority === 1 || value.priority === 2 || value.priority === 3)
  );
}

function isPlanSuggestion(value: unknown): value is PlanSuggestion {
  return (
    isRecord(value) &&
    typeof value.cardId === "string" &&
    typeof value.suggestedDate === "string" &&
    typeof value.reason === "string"
  );
}

const CHANGE_KINDS = ["added", "moved", "completed", "updated"];

function isAgentCardChange(value: unknown): value is AgentCardChange {
  return (
    isRecord(value) &&
    typeof value.cardId === "string" &&
    typeof value.title === "string" &&
    typeof value.kind === "string" &&
    CHANGE_KINDS.includes(value.kind) &&
    (value.to === undefined || typeof value.to === "string")
  );
}

/** The agent's result, with the newer fields filled in when an older server leaves them out. */
function toAgentCommandResult(value: unknown): AgentCommandResult | null {
  if (!isRecord(value)) return null;
  if (typeof value.summary !== "string" || !Array.isArray(value.steps) || typeof value.stoppedAtCap !== "boolean") {
    return null;
  }
  return {
    summary: value.summary,
    steps: value.steps as AgentCommandStep[],
    stoppedAtCap: value.stoppedAtCap,
    outcome: typeof value.outcome === "string" ? value.outcome : value.stoppedAtCap ? "step_limit" : "done",
    changes: Array.isArray(value.changes) ? value.changes.filter(isAgentCardChange) : [],
    ...(typeof value.runId === "string" ? { runId: value.runId } : {}),
    undoable: value.undoable === true && typeof value.runId === "string",
  };
}

function toAgentUndoResult(value: unknown): AgentUndoResult | null {
  if (!isRecord(value) || typeof value.summary !== "string") return null;
  const named = (item: unknown): item is { cardId: string | null; title: string } =>
    isRecord(item) && typeof item.title === "string" && (typeof item.cardId === "string" || item.cardId === null);
  return {
    summary: value.summary,
    undone: Array.isArray(value.undone)
      ? value.undone.filter(named).flatMap((item) => (item.cardId === null ? [] : [{ cardId: item.cardId, title: item.title }]))
      : [],
    skipped: Array.isArray(value.skipped)
      ? value.skipped.filter(named).map((item) => {
          const reason = (item as { reason?: unknown }).reason;
          return { cardId: item.cardId, title: item.title, reason: typeof reason === "string" ? reason : "unknown" };
        })
      : [],
    retryable: value.retryable === true,
  };
}

type UseAIOptions = {
  availableTags?: Tag[];
  availableColumns?: Column[];
};

export function useAI({ availableTags = [], availableColumns = [] }: UseAIOptions = {}) {
  const [isLoading, setIsLoading] = React.useState(false);
  const [failure, setFailure] = React.useState<{ message: string; status: number | null } | null>(null);
  // The same value, readable straight after a call returns null, before the next render.
  const lastFailure = React.useRef<string | null>(null);
  const setError = React.useCallback((message: string | null, cause?: unknown) => {
    lastFailure.current = message;
    setFailure(message === null ? null : { message, status: cause instanceof AiRequestError ? cause.status : null });
  }, []);
  const error = failure?.message ?? null;
  /** The HTTP status behind `error`, or null. AI_LIMIT_STATUS means the daily limit. */
  const errorStatus = failure?.status ?? null;
  /** The message of the last failed call, or null. For use right after a call returns null. */
  const lastError = React.useCallback(() => lastFailure.current, []);

  const suggestTags = React.useCallback(
    async (title: string): Promise<string[]> => {
      if (!title.trim()) return [];

      setIsLoading(true);
      setError(null);

      try {
        const { response, data } = await fetchJson("/api/ai/suggest", {
          method: "POST",
          headers: await getAuthHeaders(),
          body: JSON.stringify({
            title,
            availableTags: availableTags.map((t) => ({ id: t.id, name: t.name })),
          }),
        });

        const answer = readAnswer(response, data, "Failed to get suggestions");
        const suggestedTags = isRecord(answer) ? stringArray(answer.suggestedTags) : [];

        // Map suggested tag names to IDs
        const suggestedIds: string[] = [];
        for (const tagName of suggestedTags) {
          const tag = availableTags.find(
            (t) => t.name.toLowerCase() === tagName.toLowerCase() || t.id === tagName
          );
          if (tag) {
            suggestedIds.push(tag.id);
          }
        }

        return suggestedIds;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        logger.error("Failed to get tag suggestions", { action: "suggestTags" }, err);
        setError(message, err);
        return [];
      } finally {
        setIsLoading(false);
      }
    },
    [availableTags, setError]
  );

  const parseCard = React.useCallback(
    async (input: string): Promise<ParsedCard | null> => {
      if (!input.trim()) return null;

      setIsLoading(true);
      setError(null);

      try {
        const { response, data } = await fetchJson("/api/ai/parse-card", {
          method: "POST",
          headers: await getAuthHeaders(),
          body: JSON.stringify({
            input,
            availableColumns: availableColumns.map((c) => ({ id: c.id, title: c.title })),
            availableTags: availableTags.map((t) => ({ id: t.id, name: t.name })),
          }),
        });

        const answer = readAnswer(response, data, "Failed to parse card");
        const card = isRecord(answer) ? answer.card : null;
        return isParsedCard(card) ? card : null;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        logger.error("Failed to parse card with AI", { action: "parseCard" }, err);
        setError(message, err);
        return null;
      } finally {
        setIsLoading(false);
      }
    },
    [availableColumns, availableTags, setError]
  );

  const breakdownTask = React.useCallback(
    async (
      title: string,
      options?: { notes?: string; tags?: string[]; existingChecklist?: string[] }
    ): Promise<BreakdownResult | null> => {
      if (!title.trim()) return null;

      setIsLoading(true);
      setError(null);

      try {
        const { response, data } = await fetchJson("/api/ai/breakdown", {
          method: "POST",
          headers: await getAuthHeaders(),
          body: JSON.stringify({
            title,
            notes: options?.notes,
            tags: options?.tags,
            existingChecklist: options?.existingChecklist,
          }),
        });

        const answer = readAnswer(response, data, "Failed to break down task");
        const subtasks = isRecord(answer) && Array.isArray(answer.subtasks)
          ? answer.subtasks.filter(isSubtask)
          : [];
        if (subtasks.length === 0) throw new AiRequestError("The assistant did not return a usable answer. Try again.");
        const suggestion = isRecord(answer) && typeof answer.suggestion === "string"
          ? answer.suggestion
          : undefined;
        return {
          subtasks,
          suggestion,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        logger.error("Failed to break down task", { action: "breakdownTask" }, err);
        setError(message, err);
        return null;
      } finally {
        setIsLoading(false);
      }
    },
    [setError]
  );

  const getDailyFocus = React.useCallback(
    async (
      cards: CardForFocus[],
      options?: { completedToday?: number; avgCycleTime?: number; wipLimit?: number }
    ): Promise<DailyFocusResult | null> => {
      if (!cards.length) return { suggestions: [], insight: "No tasks available" };

      setIsLoading(true);
      setError(null);

      try {
        const { response, data } = await fetchJson("/api/ai/daily-focus", {
          method: "POST",
          headers: await getAuthHeaders(),
          body: JSON.stringify({
            cards,
            completedToday: options?.completedToday ?? 0,
            avgCycleTime: options?.avgCycleTime,
            wipLimit: options?.wipLimit ?? 3,
          }),
        });

        const answer = readAnswer(response, data, "Failed to get daily focus");
        const suggestions = isRecord(answer) && Array.isArray(answer.suggestions)
          ? answer.suggestions.filter(isFocusSuggestion)
          : [];
        const insight = isRecord(answer) && typeof answer.insight === "string" ? answer.insight : undefined;
        return {
          suggestions,
          insight,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        logger.error("Failed to get daily focus suggestions", { action: "getDailyFocus" }, err);
        setError(message, err);
        return null;
      } finally {
        setIsLoading(false);
      }
    },
    [setError]
  );

  const getWeeklyPlan = React.useCallback(
    async (
      cards: CardForPlan[],
      options?: {
        weekStart?: string;
        avgThroughput?: number;
        existingCommitments?: { date: string; count: number }[];
      }
    ): Promise<WeeklyPlanResult | null> => {
      if (!cards.length) return { suggestions: [], weeklyGoal: "No tasks to plan" };

      setIsLoading(true);
      setError(null);

      try {
        const { response, data } = await fetchJson("/api/ai/weekly-plan", {
          method: "POST",
          headers: await getAuthHeaders(),
          body: JSON.stringify({
            cards,
            weekStart: options?.weekStart,
            avgThroughput: options?.avgThroughput,
            existingCommitments: options?.existingCommitments,
          }),
        });

        const answer = readAnswer(response, data, "Failed to get weekly plan");
        const suggestions = isRecord(answer) && Array.isArray(answer.suggestions)
          ? answer.suggestions.filter(isPlanSuggestion)
          : [];
        const weeklyGoal = isRecord(answer) && typeof answer.weeklyGoal === "string" ? answer.weeklyGoal : undefined;
        const capacityWarning = isRecord(answer) && typeof answer.capacityWarning === "string" ? answer.capacityWarning : undefined;
        return {
          suggestions,
          weeklyGoal,
          capacityWarning,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        logger.error("Failed to get weekly plan", { action: "getWeeklyPlan" }, err);
        setError(message, err);
        return null;
      } finally {
        setIsLoading(false);
      }
    },
    [setError]
  );

  // The submissions that have not had an answer yet: the words, and the key they were sent under.
  const unanswered = React.useRef(new Map<string, string>());

  // Natural-language board command: runs the server-side agent tool loop.
  // Board changes arrive via Supabase realtime, so callers don't refresh after this resolves.
  //
  // Each submission carries an Idempotency-Key. The server runs a key once and answers a
  // repeat with the first run's result, so pressing Run again after a timeout cannot add
  // the same card twice. The key is kept only while the outcome is unknown (no readable
  // answer, or "still running") and only for the same words; any real answer ends it. It is
  // kept however long that takes and whatever else is run in between, because the message
  // on screen promises that nothing already done will be repeated.
  const runBoardCommand = React.useCallback(
    async (instruction: string): Promise<AgentCommandResult | null> => {
      const text = instruction.trim();
      if (!text) return null;

      setIsLoading(true);
      setError(null);

      const held = unanswered.current.get(text);
      const submission = held ?? newSubmissionKey();
      unanswered.current.set(text, submission);
      const settle = () => {
        unanswered.current.delete(text);
      };

      try {
        const { response, data } = await fetchJson(
          "/api/ai/agent",
          {
            method: "POST",
            headers: { ...(await getAuthHeaders()), "Idempotency-Key": submission },
            body: JSON.stringify({ instruction: text }),
          },
          AGENT_TIMEOUT_MS
        );

        // The Hono app answers { ok: true, data } or { ok: false, error: { message } }.
        if (!isRecord(data) || typeof data.ok !== "boolean") {
          // Not from the API: an error page from the hosting layer. The run may be going.
          throw new AiRequestError("The server did not answer.", true);
        }
        const replayed = response.headers.get("Idempotent-Replayed") === "true";
        if (!response.ok || data.ok !== true) {
          // "Still running" keeps the key, so the next press asks about the same run. So does
          // a retry turned away for a reason of its own (signed out, the database not
          // answering): that says nothing about what the first attempt did.
          if (response.status !== 409 && (held === undefined || replayed)) settle();
          throw new AiRequestError(failureMessage(response, data, "Command failed"), false, undefined, response.status);
        }
        const result = toAgentCommandResult(data.data);
        // The run happened but its result cannot be read. The key is kept: pressing Run
        // again must ask about that run, not start a second one.
        if (!result) throw new AiRequestError("Command failed");
        settle();
        return replayed ? { ...result, replayed } : result;
      } catch (err) {
        const noAnswer = err instanceof AiRequestError && err.noAnswer;
        // "Nothing will be repeated" holds because the retry reuses the Idempotency-Key.
        // Across server instances that depends on the agent_runs migration being applied:
        // without it a run is only remembered by the instance that ran it.
        const message = noAnswer
          ? "No answer yet, so this may still be running. Press Run again to check: nothing already done will be repeated."
          : err instanceof Error
            ? err.message
            : "Unknown error";
        // A failure before anything was sent (reading the session) leaves nothing to retry,
        // unless an earlier attempt was sent.
        if (!(err instanceof AiRequestError) && held === undefined) settle();
        logger.error("Board command failed", { action: "runBoardCommand" }, err);
        setError(message, err);
        return null;
      } finally {
        setIsLoading(false);
      }
    },
    [setError]
  );

  // Puts back what one run changed. The server works from its own record of the run and
  // checks each card has not changed since, so this is safe to press twice. A result
  // marked `retryable` means a write failed: pressing again runs the undo again and
  // leaves alone the cards that are already back.
  const undoBoardCommand = React.useCallback(
    async (runId: string): Promise<AgentUndoResult | null> => {
      setIsLoading(true);
      setError(null);

      try {
        const { response, data } = await fetchJson(
          "/api/ai/agent/undo",
          {
            method: "POST",
            headers: await getAuthHeaders(),
            body: JSON.stringify({ runId }),
          },
          UNDO_TIMEOUT_MS
        );
        if (!response.ok || !isRecord(data) || data.ok !== true) {
          throw new AiRequestError(failureMessage(response, data, "Undo failed. Try again."), false, undefined, response.status);
        }
        const result = toAgentUndoResult(data.data);
        if (!result) throw new AiRequestError("Undo failed. Try again.");
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Unknown error";
        logger.error("Undo of board command failed", { action: "undoBoardCommand" }, err);
        setError(message, err);
        return null;
      } finally {
        setIsLoading(false);
      }
    },
    [setError]
  );

  return {
    suggestTags,
    parseCard,
    breakdownTask,
    getDailyFocus,
    getWeeklyPlan,
    runBoardCommand,
    undoBoardCommand,
    isLoading,
    error,
    errorStatus,
    lastError,
  };
}
