/**
 * Database access for the hosted MCP server's own operations.
 *
 * Most MCP tools used to call an API route in-process. The operations here have
 * no route (archive, restore, checklists, undo, compact reads), so they talk to
 * Supabase with the service-role key. The caller in mcp-server.ts checks the
 * tool's scope against the signed-in principal before any function here runs,
 * and every query is filtered by that principal's user id.
 *
 * Card writes keep the per-card version check. fb_mutate_card and fb_add_card
 * are the same database functions the API routes use. replaceCardRow is the
 * same single compare-and-swap UPDATE the web app uses (src/app/sync.ts); it is
 * needed where a key has to be removed from a card, which the merge in
 * fb_mutate_card cannot do.
 */

import { createClient } from "@supabase/supabase-js";
import { createHash, randomBytes, randomUUID } from "crypto";
import type { Card } from "../../src/app/types.js";
import { TRIAGE_STATUSES } from "../../src/app/captureTypes.js";

function client() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase credentials not configured");
  return createClient(url, key);
}

// ── Card rows ──────────────────────────────────────────────────────────────────

export type CardRow = { card: Card; version: number };

export async function readCardRow(userId: string, cardId: string): Promise<CardRow | null> {
  const { data, error } = await client()
    .from("cards")
    .select("id, card_json, version")
    .eq("user_id", userId)
    .eq("id", cardId)
    .maybeSingle();
  if (error) {
    console.error("Card row read error:", error.message);
    throw new Error("Failed to read card");
  }
  if (!data) return null;
  const row = data as { card_json: Card; version: number | string };
  return { card: row.card_json, version: Number(row.version) };
}

export type MutateResult =
  | { ok: true; card: Card }
  | { ok: false; code: "NOT_FOUND" | "STALE_STATE" | "INTERNAL" };

/**
 * Merge a patch into a card behind the version check. On success the card's
 * version is exactly expectedVersion + 1: the function adds one to the version
 * it compared.
 */
export async function mutateCardRow(
  userId: string,
  cardId: string,
  expectedVersion: number,
  patch: Record<string, unknown>,
  moveTo: string | null = null
): Promise<MutateResult> {
  const { data, error } = await client().rpc("fb_mutate_card", {
    p_user: userId,
    p_card_id: cardId,
    p_expected_version: expectedVersion,
    p_patch: patch,
    p_move_to: moveTo,
  });
  if (error) {
    const message = error.message ?? "";
    if (message.includes("STALE_STATE")) return { ok: false, code: "STALE_STATE" };
    if (message.includes("CARD_NOT_FOUND")) return { ok: false, code: "NOT_FOUND" };
    console.error("Card mutate rpc error:", message);
    return { ok: false, code: "INTERNAL" };
  }
  return { ok: true, card: data as Card };
}

/**
 * Replace a card's JSON whole, only if its version is still expectedVersion.
 * One UPDATE statement, so the check and the write cannot be split.
 */
export async function replaceCardRow(
  userId: string,
  cardId: string,
  expectedVersion: number,
  card: Card
): Promise<"ok" | "stale" | "error"> {
  const { data, error } = await client()
    .from("cards")
    .update({ card_json: card, version: expectedVersion + 1, updated_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("id", cardId)
    .eq("version", expectedVersion)
    .select("id");
  if (error) {
    console.error("Card replace error:", error.message);
    return "error";
  }
  return ((data as unknown[] | null) ?? []).length > 0 ? "ok" : "stale";
}

/** Insert a new card. "duplicate" means a card with this id already exists. */
export async function addCardRow(
  userId: string,
  card: Record<string, unknown>
): Promise<"ok" | "duplicate" | "no_board" | "error"> {
  const { error } = await client().rpc("fb_add_card", { p_user: userId, p_card: card });
  if (!error) return "ok";
  const message = error.message ?? "";
  const code = (error as { code?: string }).code ?? "";
  if (code === "23505" || message.includes("duplicate key")) return "duplicate";
  if (message.includes("BOARD_NOT_FOUND")) return "no_board";
  console.error("Card add rpc error:", message);
  return "error";
}

// ── Write records (undo, and the acknowledgement for focusboard_confirm) ───────
//
// Stored in mcp_confirmations, the table the old propose-then-confirm flow
// already uses. A write record is told apart from an old pending proposal by
// its tool name ("applied:...") and by its token_hash, which carries a prefix a
// sha256 hex digest can never have. So the REST route that claims old proposals
// (POST /api/confirmations/confirm) can never match, claim or execute one.

export const UNDO_TTL_SECONDS = 24 * 60 * 60;
/** Expired rows are kept this long before a later write removes them. */
const PRUNE_AFTER_MS = 24 * 60 * 60 * 1000;

export const UNDO_TOKEN_PREFIX = "fbu_";
export const CONFIRM_TOKEN_PREFIX = "fbc_";
/**
 * Returned as confirm_token when no record could be stored or nothing changed.
 * focusboard_confirm acknowledges it without a lookup. It grants nothing.
 */
export const STATELESS_CONFIRM_TOKEN = "fbc_applied";

export type RecordedCard = {
  id: string;
  /** The card before the write. null means the write created it. */
  before: Card | null;
  /** The card's version straight after the write. Undo refuses any other version. */
  afterVersion: number;
};

export type WriteRecord = {
  v: 1;
  op: string;
  /** Names the exact call, arguments included, so a retry of it can be recognised. */
  call?: string;
  cards: RecordedCard[];
  /** What the write returned, replayed to a caller that still calls focusboard_confirm. */
  reply: Record<string, unknown>;
  /** Set once the write has been undone. */
  undone?: Record<string, unknown>;
};

function recordTool(op: string, retryKey?: string): string {
  return `applied:${op}${retryKey ? `:${retryKey}` : ""}`;
}

function recordHash(secret: string): string {
  return "w:" + createHash("sha256").update(secret).digest("hex");
}

/** The secret inside an undo or confirm token, or null if it is neither. */
export function recordSecret(token: string): string | null {
  for (const prefix of [UNDO_TOKEN_PREFIX, CONFIRM_TOKEN_PREFIX]) {
    if (token.startsWith(prefix) && token.length > prefix.length) return token.slice(prefix.length);
  }
  return null;
}

export type SavedRecord = { rowId: string; undoToken: string; confirmToken: string };

/**
 * Store a write record. Returns its id and tokens, or null if it could not be
 * stored. A write that changes an existing card saves its record first, so the
 * card as it was is safe before anything replaces it. `retryKey` goes on the
 * end of the tool name, where recentWrites looks for it.
 */
export async function saveWriteRecord(
  userId: string,
  record: WriteRecord,
  summary: string,
  retryKey?: string
): Promise<SavedRecord | null> {
  const secret = randomBytes(32).toString("base64url");
  const rowId = randomUUID();
  const now = Date.now();
  try {
    const supabase = client();
    const [inserted] = await Promise.all([
      supabase.from("mcp_confirmations").insert({
        id: rowId,
        user_id: userId,
        token_hash: recordHash(secret),
        tool: recordTool(record.op, retryKey),
        args: record,
        preview: summary.slice(0, 2000) || record.op,
        expires_at: new Date(now + UNDO_TTL_SECONDS * 1000).toISOString(),
      }),
      // Housekeeping: this user's long-expired rows. Failure here is harmless.
      Promise.resolve(
        supabase
          .from("mcp_confirmations")
          .delete()
          .eq("user_id", userId)
          .lt("expires_at", new Date(now - PRUNE_AFTER_MS).toISOString())
      ).then(
        () => null,
        () => null
      ),
    ]);
    if (inserted.error) {
      console.error("Write record insert error:", inserted.error.message);
      return null;
    }
    return { rowId, undoToken: UNDO_TOKEN_PREFIX + secret, confirmToken: CONFIRM_TOKEN_PREFIX + secret };
  } catch (err) {
    console.error("Write record unexpected error:", err);
    return null;
  }
}

/**
 * Rewrite a record saved before its write: with the card as it now stands when
 * the write has to be planned again, and with the reply once it has landed.
 */
export async function updateWriteRecord(
  userId: string,
  rowId: string,
  record: WriteRecord,
  summary: string,
  retryKey?: string
): Promise<boolean> {
  const { error } = await client()
    .from("mcp_confirmations")
    .update({
      tool: recordTool(record.op, retryKey),
      args: record,
      preview: summary.slice(0, 2000) || record.op,
    })
    .eq("id", rowId)
    .eq("user_id", userId);
  if (error) console.error("Write record rewrite error:", error.message);
  return !error;
}

/** Remove the record of a write that changed nothing. Failure is harmless: no one holds its token, and it expires. */
export async function dropWriteRecord(userId: string, rowId: string): Promise<void> {
  const { error } = await client().from("mcp_confirmations").delete().eq("id", rowId).eq("user_id", userId);
  if (error) console.error("Write record delete error:", error.message);
}

/**
 * This user's records with this key, made at or after `sinceIso` and not
 * undone, newest first. A record is saved before its write, so one being here
 * does not prove that the write landed. The caller has to check that.
 */
export async function recentWrites(
  userId: string,
  op: string,
  retryKey: string,
  sinceIso: string
): Promise<WriteRecord[]> {
  const { data, error } = await client()
    .from("mcp_confirmations")
    .select("args")
    .eq("user_id", userId)
    .eq("tool", recordTool(op, retryKey))
    .is("used_at", null)
    .gte("created_at", sinceIso)
    .order("created_at", { ascending: false })
    .limit(5);
  if (error) {
    console.error("Write record look-up error:", error.message);
    throw new Error("Failed to look up earlier writes");
  }
  return ((data as { args: WriteRecord }[] | null) ?? []).map((r) => r.args);
}

export type StoredRecord = {
  rowId: string;
  record: WriteRecord;
  expired: boolean;
  usedAt: string | null;
};

/** Look up a write record by the secret in its token. Only the owner's rows match. */
export async function findWriteRecord(userId: string, secret: string): Promise<StoredRecord | null> {
  const { data, error } = await client()
    .from("mcp_confirmations")
    .select("id, tool, args, expires_at, used_at")
    .eq("token_hash", recordHash(secret))
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    console.error("Write record read error:", error.message);
    throw new Error("Failed to read the undo record");
  }
  if (!data) return null;
  const row = data as { id: string; tool: string; args: WriteRecord; expires_at: string; used_at: string | null };
  if (typeof row.tool !== "string" || !row.tool.startsWith("applied:")) return null;
  if (!row.args || !Array.isArray(row.args.cards)) return null;
  return {
    rowId: row.id,
    record: row.args,
    expired: new Date(row.expires_at).getTime() <= Date.now(),
    usedAt: row.used_at,
  };
}

/**
 * Mark a record as undone and keep what the undo did, for a repeated call.
 * Only an open record is written, so when two undos of one token finish
 * together the first outcome stays and the second does not replace it. Returns
 * true only when this call is the one that marked it.
 */
export async function markRecordUndone(
  userId: string,
  rowId: string,
  record: WriteRecord,
  undone: Record<string, unknown>
): Promise<boolean> {
  const { data, error } = await client()
    .from("mcp_confirmations")
    .update({ used_at: new Date().toISOString(), args: { ...record, undone } })
    .eq("id", rowId)
    .eq("user_id", userId)
    .is("used_at", null)
    .select("id");
  if (error) {
    console.error("Write record update error:", error.message);
    return false;
  }
  return ((data as unknown[] | null) ?? []).length > 0;
}

// ── Capture inbox ──────────────────────────────────────────────────────────────

/**
 * True when this user saved a capture under any of these idempotency keys at or
 * after `sinceIso`. Used to match a retried capture to its first attempt.
 */
export async function captureSavedSince(userId: string, idempotencyKeys: string[], sinceIso: string): Promise<boolean> {
  if (idempotencyKeys.length === 0) return false;
  const { data, error } = await client()
    .from("capture_queue")
    .select("id")
    .eq("user_id", userId)
    .in("idempotency_key", idempotencyKeys)
    .gte("created_at", sinceIso)
    .limit(1);
  if (error) {
    console.error("Capture look-up error:", error.message);
    throw new Error("Failed to look up the capture");
  }
  return ((data as unknown[] | null) ?? []).length > 0;
}

export type InboxRow = {
  id: string;
  raw_content: string;
  source: string;
  status: string;
  created_at: string;
  snoozed_until: string | null;
  confidence: number | null;
  parsed_cards: { title?: string }[] | null;
  processed_at: string | null;
};

/** One capture by id, whatever its status. Only the owner's row matches. */
export async function loadCapture(userId: string, captureId: string): Promise<InboxRow | null> {
  const { data, error } = await client()
    .from("capture_queue")
    .select("id, raw_content, source, status, created_at, snoozed_until, confidence, parsed_cards, processed_at")
    .eq("user_id", userId)
    .eq("id", captureId)
    .maybeSingle();
  if (error) {
    console.error("Capture read error:", error.message);
    throw new Error("Failed to read the capture");
  }
  return (data as InboxRow | null) ?? null;
}

export type InboxCursor = { createdAt: string; id: string };

/** Ids scanned per call when finding a page. An inbox is far smaller than this. */
const INBOX_SCAN = 1000;

/**
 * One page of the capture inbox, newest first, with the true number waiting.
 *
 * Same filter as GET /api/capture: the triage statuses, snoozed items hidden
 * until due. Pages are found by position after the cursor row (created_at, then
 * id), not by offset, so a capture that arrives between two calls cannot shift
 * a row onto the next page twice. Rows from one batch share a created_at, which
 * is why the id is part of the cursor.
 */
export async function loadInboxPage(
  userId: string,
  opts: { limit: number; cursor?: InboxCursor }
): Promise<{ rows: InboxRow[]; total: number; more: boolean }> {
  const supabase = client();
  const now = new Date().toISOString();

  const waiting = () =>
    supabase
      .from("capture_queue")
      .select("id, created_at", { count: "exact" })
      .eq("user_id", userId)
      .in("status", [...TRIAGE_STATUSES])
      .or(`snoozed_until.is.null,snoozed_until.lte.${now}`);

  let scan = waiting();
  if (opts.cursor) scan = scan.lte("created_at", opts.cursor.createdAt);
  const scanRes = await scan
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(0, INBOX_SCAN - 1);
  if (scanRes.error) {
    console.error("Inbox scan error:", scanRes.error.message);
    throw new Error("Failed to fetch inbox");
  }

  let total = scanRes.count ?? (scanRes.data ?? []).length;
  if (opts.cursor) {
    // The scan above is cut off at the cursor, so count the whole inbox apart.
    const countRes = await waiting().range(0, 0);
    if (countRes.error) {
      console.error("Inbox count error:", countRes.error.message);
      throw new Error("Failed to fetch inbox");
    }
    total = countRes.count ?? total;
  }

  let ordered = (scanRes.data ?? []) as { id: string; created_at: string }[];
  if (opts.cursor) {
    const { createdAt, id } = opts.cursor;
    ordered = ordered.filter((row) => row.created_at !== createdAt || row.id < id);
  }
  const pageIds = ordered.slice(0, opts.limit).map((row) => row.id);
  const more = ordered.length > pageIds.length;
  if (pageIds.length === 0) return { rows: [], total, more: false };

  const { data, error } = await supabase
    .from("capture_queue")
    .select("id, raw_content, source, status, created_at, snoozed_until, confidence, parsed_cards, processed_at")
    .eq("user_id", userId)
    .in("id", pageIds);
  if (error) {
    console.error("Inbox fetch error:", error.message);
    throw new Error("Failed to fetch inbox");
  }
  const byId = new Map(((data ?? []) as InboxRow[]).map((row) => [row.id, row]));
  const rows = pageIds.map((id) => byId.get(id)).filter((row): row is InboxRow => Boolean(row));
  return { rows, total, more };
}
