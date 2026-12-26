/**
 * The command bar's two routes.
 *
 *   POST /api/ai/agent        run an instruction against the board
 *   POST /api/ai/agent/undo   put back what one run changed
 *
 * A run is safe to retry. The browser sends an Idempotency-Key with each submission and
 * this route claims that id before anything else happens (see agent-runs.ts), so a retry
 * of the same submission can never start a second run. What a retry gets back:
 *
 *   - the first run finished: the same reply again, marked Idempotent-Replayed, with no
 *     model call and nothing counted against the daily limit
 *   - the first run is still going: 409 ALREADY_ACTIVE, try again shortly
 *   - the first run stopped reporting: the steps it recorded, as an incomplete result
 *   - the id was used for a different instruction: 422
 *
 * Errors never carry the underlying error text. The browser gets a fixed message and a
 * request id; the detail is in the server log under the same id.
 */

import { createHash, randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { runBoardAgent } from "./agent.js";
import {
  DurableRunStore,
  mutateCardDirect,
  planUndo,
  resultFromJournal,
  undoRun,
  type AgentRunStore,
  type JournalEntry,
  type StoredReply,
  type UndoDeps,
} from "./agent-runs.js";
import { AI_ERROR_CODES, AI_FAILURES, logAiError, newRequestId, type AiErrorCode } from "./ai-errors.js";
import { consumeAiCall, quotaMessage, retryAfterSeconds } from "./ai-quota.js";
import { principalHasScope, type AuthEnv } from "./auth-middleware.js";
import { loadBoard } from "./board.js";
import type { ErrorCode } from "./envelope.js";
import { SCOPES } from "./token.js";

export const INSTRUCTION_MAX_CHARS = 1000;
/** What an Idempotency-Key or run id may look like. A UUID fits. */
const RUN_ID = /^[A-Za-z0-9_-]{8,128}$/;

/** Swapped out by tests. Nothing else should write to it. */
export const agentRouteDeps: {
  store: AgentRunStore;
  consumeAiCall: typeof consumeAiCall;
  loadBoardFn: UndoDeps["loadBoardFn"];
  mutate: UndoDeps["mutate"];
} = {
  store: new DurableRunStore(),
  consumeAiCall,
  loadBoardFn: loadBoard,
  mutate: mutateCardDirect,
};

type Reply = { status: ContentfulStatusCode; body: Record<string, unknown> };

const failure = (status: ContentfulStatusCode, code: ErrorCode, message: string, requestId: string, hint?: string): Reply => ({
  status,
  body: { ok: false, error: { code, message, ...(hint ? { hint } : {}), requestId } },
});

/** The fixed reply for a failed model call. `code` picks the wording; nothing comes from the error itself. */
function aiFailure(code: AiErrorCode | undefined, requestId: string): Reply {
  const known = Object.values(AI_FAILURES).find((entry) => entry.code === code) ?? AI_FAILURES.failed;
  return failure(known.status, "AI_UNAVAILABLE", known.message, requestId);
}

const send = (c: Context<AuthEnv>, reply: Reply) => c.json(reply.body, reply.status);

async function readBody(c: Context<AuthEnv>): Promise<Record<string, unknown>> {
  try {
    const body: unknown = await c.req.json();
    return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function registerAgentRoutes(app: Hono<AuthEnv>): void {
  // A hand-rolled Anthropic tool-use loop: Claude calls board tools, we execute
  // them immediately in-process, feed results back, and loop until it's done.
  app.post("/ai/agent", async (c: Context<AuthEnv>) => {
    const requestId = newRequestId();
    c.header("X-Request-Id", requestId);
    const principal = c.get("principal");
    const userId = principal.userId;
    const authHeader = c.req.header("authorization") ?? "";

    // ROUTE_SCOPES requires card:write. The agent also reads the whole board, straight
    // from the database, so it needs the scope GET /api/cards asks for too.
    if (!principalHasScope(principal, SCOPES.BOARD_READ)) {
      return send(c, failure(403, "INSUFFICIENT_SCOPE", `Requires scope ${SCOPES.BOARD_READ}`, requestId));
    }

    const body = await readBody(c);
    const instruction = typeof body.instruction === "string" ? body.instruction.trim() : "";
    if (!instruction) return send(c, failure(400, "VALIDATION", "instruction is required", requestId));
    if (instruction.length > INSTRUCTION_MAX_CHARS) {
      return send(c, failure(400, "VALIDATION", `instruction too long (max ${INSTRUCTION_MAX_CHARS} characters)`, requestId));
    }

    const key = c.req.header("idempotency-key");
    if (key !== undefined && !RUN_ID.test(key)) {
      return send(c, failure(400, "VALIDATION", "Idempotency-Key must be 8 to 128 letters, digits, hyphens or underscores", requestId, "A UUID works"));
    }

    // A caller that sends no key still gets a run id, so its run can be undone.
    const runId = key ?? randomUUID();
    const instructionHash = createHash("sha256").update(instruction).digest("hex");
    const { store } = agentRouteDeps;

    let claim;
    try {
      claim = await store.claim(userId, runId, instructionHash);
    } catch (err) {
      // Nothing has run. Without a claim there is no safe way to run, so stop here.
      logAiError("ai/agent claim", requestId, err);
      return send(c, failure(503, "AI_UNAVAILABLE", "The assistant could not start. Try again in a minute.", requestId));
    }

    if (claim.outcome === "replay") {
      c.header("Idempotent-Replayed", "true");
      return c.json(claim.reply.body as Record<string, unknown>, claim.reply.status as ContentfulStatusCode);
    }
    if (claim.outcome === "running") {
      c.header("Retry-After", "5");
      return send(c, failure(409, "ALREADY_ACTIVE", "This command is still running. Try again in a moment.", requestId));
    }
    if (claim.outcome === "mismatch") {
      return send(c, failure(422, "VALIDATION", "This Idempotency-Key was already used for a different instruction", requestId, "Send a new key with each new submission"));
    }
    if (claim.outcome === "interrupted") {
      c.header("Idempotent-Replayed", "true");
      const undoable = planUndo(claim.journal).cards.length > 0;
      return c.json({ ok: true, data: { ...resultFromJournal(claim.journal), runId, undoable } }, 200);
    }

    /** Store the reply, then send it. A retry of this id gets the same one. */
    const finish = async (reply: Reply) => {
      try {
        const stored: StoredReply = { status: reply.status, body: reply.body };
        if (!(await store.finish(userId, runId, stored))) {
          console.error(`[ai] ai/agent: run ${runId} was closed before it could store its reply (${requestId})`);
        }
      } catch (err) {
        logAiError("ai/agent finish", requestId, err);
      }
      return send(c, reply);
    };

    /** Give the id back when nothing ran and nothing will, so a repeat is judged afresh. */
    const giveBack = async (why: string) => {
      try {
        if (!(await store.abandon(userId, runId))) {
          console.error(`[ai] ai/agent: run ${runId} could not be given back after ${why} (${requestId})`);
        }
      } catch (err) {
        logAiError("ai/agent abandon", requestId, err);
      }
    };

    // Checked after the claim, so a repeat of a run that already finished still gets its
    // stored reply (above) when the key has gone missing since.
    if (!process.env.ANTHROPIC_API_KEY) {
      console.error(`[ai] ai/agent: ANTHROPIC_API_KEY is not set (${requestId})`);
      await giveBack("the model key was found missing");
      return send(c, aiFailure(AI_ERROR_CODES.NOT_CONFIGURED, requestId));
    }

    const recorded: JournalEntry[] = [];
    let started = false;
    try {
      // Counted once per run, after the claim: a replay above costs nothing.
      const quota = await agentRouteDeps.consumeAiCall(userId);
      if (!quota.allowed) {
        // Nothing ran and nothing will, so the id is given back instead of having this
        // refusal stored against it. A repeat of the same submission is then judged
        // afresh: 429 with a current Retry-After while the limit stands, a run once it
        // has reset.
        await giveBack("the daily limit refused it");
        c.header("Retry-After", String(retryAfterSeconds(quota)));
        return send(c, failure(429, "RATE_LIMITED", quotaMessage(quota), requestId));
      }

      started = true;
      const result = await runBoardAgent({
        app,
        authHeader,
        userId,
        instruction,
        requestId,
        loadBoardFn: agentRouteDeps.loadBoardFn,
        journal: async (entry) => {
          const held = await store.append(userId, runId, entry);
          if (held) recorded.push(entry);
          return held;
        },
      });
      // The model call failed before anything changed: that is an error, not a result.
      if (result.outcome === "model_error" && result.steps.length === 0) {
        return await finish(aiFailure(result.errorCode, requestId));
      }
      const { summary, steps, stoppedAtCap } = result;
      return await finish({
        status: 200,
        body: {
          ok: true,
          data: {
            summary,
            steps,
            stoppedAtCap,
            outcome: result.outcome ?? (stoppedAtCap ? "step_limit" : "done"),
            changes: result.changes ?? [],
            runId,
            undoable: planUndo(recorded).cards.length > 0,
          },
        },
      });
    } catch (err) {
      logAiError("ai/agent", requestId, err);
      if (!started) {
        // The limit check itself failed. A stored failure would answer every repeat of the id.
        await giveBack("the daily limit could not be checked");
        return send(c, aiFailure(undefined, requestId));
      }
      // The run failed inside this server after it had started on the board. The reply
      // must still name the run and what it recorded, or those changes could not be undone.
      if (recorded.length > 0) {
        const undoable = planUndo(recorded).cards.length > 0;
        return finish({ status: 200, body: { ok: true, data: { ...resultFromJournal(recorded), runId, undoable } } });
      }
      return finish(aiFailure(undefined, requestId));
    }
  });

  // Undo is driven by the run's own journal. The browser names the run and nothing
  // else, so this cannot be used to change a card the run did not change.
  app.post("/ai/agent/undo", async (c: Context<AuthEnv>) => {
    const requestId = newRequestId();
    c.header("X-Request-Id", requestId);
    const principal = c.get("principal");
    const userId = principal.userId;

    // The reply names cards, so this needs what reading the board needs.
    if (!principalHasScope(principal, SCOPES.BOARD_READ)) {
      return send(c, failure(403, "INSUFFICIENT_SCOPE", `Requires scope ${SCOPES.BOARD_READ}`, requestId));
    }

    const body = await readBody(c);
    const runId = typeof body.runId === "string" ? body.runId : "";
    if (!RUN_ID.test(runId)) return send(c, failure(400, "VALIDATION", "runId is required", requestId, "Use the runId from the command's result"));

    const { store } = agentRouteDeps;
    // Set while this request holds the undo and has neither stored a result nor let go.
    let holding: string | null = null;
    /** Let go of the undo with nothing stored, so the next press starts it again at once. */
    const release = async (token: string) => {
      holding = null;
      try {
        await store.releaseUndo(userId, runId, token);
      } catch (err) {
        // Still held in the store. It frees itself after UNDO_STALE_SECONDS.
        logAiError("ai/agent/undo release", requestId, err);
      }
    };
    try {
      const begin = await store.beginUndo(userId, runId);
      if (begin.outcome === "not_found") {
        return send(c, failure(404, "NOT_FOUND", "There is nothing to undo for that command.", requestId));
      }
      if (begin.outcome === "run_active") {
        c.header("Retry-After", "5");
        return send(c, failure(409, "ALREADY_ACTIVE", "That command is still running. Try again in a moment.", requestId));
      }
      if (begin.outcome === "undo_active") {
        c.header("Retry-After", "5");
        return send(c, failure(409, "ALREADY_ACTIVE", "Undo is already in progress.", requestId));
      }
      if (begin.outcome === "replay") {
        c.header("Idempotent-Replayed", "true");
        return c.json({ ok: true, data: begin.result }, 200);
      }

      const { token } = begin;
      holding = token;
      const result = { runId, ...(await undoRun({ loadBoardFn: agentRouteDeps.loadBoardFn, mutate: agentRouteDeps.mutate }, userId, begin.journal)) };
      if (result.retryable) {
        // A write failed, and the reply says to try again. Storing this result would make
        // every later press replay it and write nothing, so it is not stored. The next
        // press runs the undo again: cards already back are left as they are (undoRun).
        await release(token);
        return c.json({ ok: true, data: result }, 200);
      }
      holding = null;
      try {
        // False when this undo took so long that another one took over. That one stores its
        // own result, and this reply still says what this one did.
        await store.finishUndo(userId, runId, token, result);
      } catch (err) {
        // The cards are back. Only the record of it is missing, and a second undo is
        // harmless: every write checks the card's version first.
        logAiError("ai/agent/undo finish", requestId, err);
      }
      return c.json({ ok: true, data: result }, 200);
    } catch (err) {
      logAiError("ai/agent/undo", requestId, err);
      // The undo stopped part way (the board could not be read, say). Let go of it so
      // "try again" does not have to wait for the claim to go stale.
      if (holding !== null) await release(holding);
      return send(c, failure(503, "INTERNAL", "Undo could not finish. Try again in a minute.", requestId));
    }
  });
}
