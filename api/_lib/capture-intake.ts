/**
 * Capture intake: the one place that decides what happens to something
 * arriving from outside. POST /api/capture, the batch route, the Slack
 * shortcut and the add-card webhook all go through prepareCapture, so a
 * source's mode and the ignore list mean the same thing on every route.
 *
 * Lives in _lib because every file in api/capture/ becomes its own function.
 */
import { createHash } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
export { defaultColumnId } from "../../src/app/captureRules.js";
import {
  fallbackSuggestion,
  matchIgnore,
  modeFor,
  normalizeCaptureSettings,
  normalizeTitle,
  openSuggestions,
  provenanceOf,
  redactSecrets,
  shouldExpire,
  similarTitle,
  type CaptureMode,
  type CaptureSettings,
} from "../../src/app/captureRules.js";
import {
  CAPTURE_SOURCES,
  TRIAGE_STATUSES,
  type CaptureQueueItem,
  type CaptureSource,
  type CaptureStatus,
  type ParsedCaptureCard,
} from "../../src/app/captureTypes.js";

export const MAX_CONTENT = 10_000;
export const MAX_METADATA_BYTES = 5120;

export function safeSource(value: unknown): CaptureSource {
  return (CAPTURE_SOURCES as readonly string[]).includes(value as string) ? (value as CaptureSource) : "in_app";
}

// ── Settings ───────────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Her capture settings as stored in the board's settings blob, or null when
 * they could not be read: the query failed or threw, or what is stored is not
 * the shape it should be. Nothing stored (no board yet, or no capture settings
 * in it) is not a failure: the defaults are her settings then.
 *
 * Callers that would change her data on the strength of a setting (the expiry
 * sweep) must treat null as "do nothing", never as the defaults.
 */
export async function readCaptureSettings(supabase: SupabaseClient, userId: string): Promise<CaptureSettings | null> {
  try {
    const { data, error } = await supabase.from("app_state").select("state").eq("user_id", userId).maybeSingle();
    if (error) return null;
    const state = (data as { state?: unknown } | null)?.state;
    if (state === undefined || state === null) return normalizeCaptureSettings(undefined);
    if (!isPlainObject(state)) return null;
    const settings = state.settings;
    if (settings === undefined || settings === null) return normalizeCaptureSettings(undefined);
    if (!isPlainObject(settings)) return null;
    const capture = settings.capture;
    if (capture === undefined || capture === null) return normalizeCaptureSettings(undefined);
    if (!isPlainObject(capture)) return null;
    return normalizeCaptureSettings(capture);
  } catch {
    return null;
  }
}

/**
 * Her capture settings for deciding what a new capture becomes. If they cannot
 * be read the answer is the default (Review everywhere, nobody ignored), which
 * errs towards showing her the item: a failed read can never switch a source
 * to "add" or "off". Do not use this to decide expiry: see readCaptureSettings.
 */
export async function loadCaptureSettings(supabase: SupabaseClient, userId: string): Promise<CaptureSettings> {
  return (await readCaptureSettings(supabase, userId)) ?? normalizeCaptureSettings(undefined);
}

// ── Exact repeats ──────────────────────────────────────────────────────────────

/**
 * The id the source itself gave the message, when the caller sent one. Two
 * captures with the same id from the same source are the same message, and the
 * second is dropped at insert by the unique index on idempotency_key.
 */
export function sourceIdFrom(body: Record<string, unknown>, metadata: Record<string, unknown>): string | null {
  for (const candidate of [body.source_id, metadata.source_id, metadata.message_id]) {
    if (typeof candidate === "string" && candidate.trim() && candidate.length <= 500) return candidate.trim();
    if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate);
  }
  return null;
}

/** Prefixed so a source id can never collide with a key a client chose for its own retries. */
export function sourceKey(source: CaptureSource, sourceId: string): string {
  return `src:${createHash("sha256").update(`${source}:${sourceId}`).digest("hex")}`;
}

// ── Metadata ───────────────────────────────────────────────────────────────────

/** The size of a value as stored (UTF-8 bytes of its JSON), or Infinity when it cannot be written as JSON. */
function jsonBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : Buffer.byteLength(json, "utf8");
  } catch {
    return Infinity;
  }
}

/**
 * Caller metadata, cleaned: plain object only, no fb_ keys (those are the
 * server's own markers and must not be forgeable), secrets removed from string
 * values, and dropped whole when it is larger than the column should hold.
 *
 * The size limit comes first, on the value as the caller sent it, so the
 * patterns that look for secrets never run over text of unbounded length and
 * an oversized value cannot get through by shrinking when a secret is removed.
 * Each string is also cut to the limit before it is searched (a second guard:
 * the first check already implies it). The size is checked again at the end,
 * because the note left in place of a secret can be longer than the secret.
 */
export function cleanMetadata(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  if (jsonBytes(raw) > MAX_METADATA_BYTES) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.toLowerCase().startsWith("fb_")) continue;
    out[key] = typeof value === "string" ? redactSecrets(value.slice(0, MAX_METADATA_BYTES)).text : value;
  }
  if (jsonBytes(out) > MAX_METADATA_BYTES) return {};
  return out;
}

// ── The decision ───────────────────────────────────────────────────────────────

export type PreparedCapture = {
  mode: CaptureMode;
  /** "queued" waits for the model, "ready" is in the inbox now, "skipped" is stored out of sight. */
  outcome: "queued" | "ready" | "skipped";
  skipped?: "source_off" | "ignored";
  needsProcessing: boolean;
  row: {
    status: CaptureStatus;
    source: CaptureSource;
    raw_content: string;
    raw_metadata: Record<string, unknown>;
    parsed_cards?: ParsedCaptureCard[];
    processed_at?: string;
  };
};

/**
 * Decide what a new capture becomes. Nothing here creates a card.
 *
 *   off, or matched by the ignore list -> stored as dismissed with the reason,
 *       so a rule that turns out too broad has lost nothing
 *   digest -> in the inbox now as raw text, never sent to the model
 *   review, add -> queued for the model, unless the caller already split the
 *       text into items (preparsed), which go straight to the inbox as written
 */
export function prepareCapture(input: {
  settings: CaptureSettings;
  source: CaptureSource;
  content: string;
  metadata: unknown;
  preparsed?: ParsedCaptureCard;
  now: string;
}): PreparedCapture {
  const redacted = redactSecrets(input.content.trim().slice(0, MAX_CONTENT));
  const metadata = cleanMetadata(input.metadata);
  if (redacted.removed > 0) metadata.fb_redacted = redacted.removed;
  const mode = modeFor(input.settings, input.source);
  const base = { source: input.source, raw_content: redacted.text };

  if (mode === "off") {
    return {
      mode,
      outcome: "skipped",
      skipped: "source_off",
      needsProcessing: false,
      row: { ...base, status: "dismissed", raw_metadata: { ...metadata, fb_skip: "source_off" } },
    };
  }
  const rule = matchIgnore(input.settings, input.source, metadata);
  if (rule) {
    return {
      mode,
      outcome: "skipped",
      skipped: "ignored",
      needsProcessing: false,
      row: { ...base, status: "dismissed", raw_metadata: { ...metadata, fb_skip: "ignored", fb_rule: rule.id } },
    };
  }
  if (mode === "digest") {
    const suggestion = input.preparsed ?? fallbackSuggestion(redacted.text, provenanceOf(metadata).subject);
    return {
      mode,
      outcome: "ready",
      needsProcessing: false,
      row: {
        ...base,
        status: "ready",
        raw_metadata: { ...metadata, fb_mode: "digest" },
        parsed_cards: [{ ...suggestion, id: "s1" }],
        processed_at: input.now,
      },
    };
  }
  if (input.preparsed) {
    return {
      mode,
      outcome: "ready",
      needsProcessing: false,
      row: {
        ...base,
        status: "ready",
        raw_metadata: metadata,
        parsed_cards: [{ ...input.preparsed, id: "s1" }],
        processed_at: input.now,
      },
    };
  }
  return {
    mode,
    outcome: "queued",
    needsProcessing: true,
    row: { ...base, status: "pending", raw_metadata: metadata },
  };
}

// ── Possible repeats ───────────────────────────────────────────────────────────

export type RepeatContext = {
  cards: { id: string; title: string }[];
  captures: { id: string; text: string; titles: string[] }[];
};

/**
 * What a new suggestion is compared against: the titles of cards on the board
 * (from the cards table, which is where cards have lived since the blob's
 * array was retired) and the open suggestions of other captures still in the
 * inbox. Titles are compared in code and never leave the server.
 */
export async function loadRepeatContext(supabase: SupabaseClient, userId: string): Promise<RepeatContext> {
  const context: RepeatContext = { cards: [], captures: [] };
  try {
    const { data: cardRows, error: cardError } = await supabase
      .from("cards")
      .select("id, card_json")
      .eq("user_id", userId)
      .eq("archived", false)
      .limit(2000);
    if (cardError) console.error("Repeat check: cards read failed:", cardError.message);
    for (const row of (cardRows ?? []) as { id: string; card_json: { title?: unknown } | null }[]) {
      const title = row.card_json?.title;
      if (typeof title === "string" && title.trim()) context.cards.push({ id: row.id, title });
    }
    const { data: captureRows, error: captureError } = await supabase
      .from("capture_queue")
      .select("id, raw_content, raw_metadata, parsed_cards, status, created_at")
      .eq("user_id", userId)
      .in("status", [...TRIAGE_STATUSES])
      .order("created_at", { ascending: false })
      .limit(200);
    if (captureError) console.error("Repeat check: captures read failed:", captureError.message);
    const nowMs = Date.now();
    for (const row of (captureRows ?? []) as Pick<
      CaptureQueueItem,
      "id" | "raw_content" | "raw_metadata" | "parsed_cards" | "status" | "created_at"
    >[]) {
      context.captures.push({
        id: row.id,
        text: normalizeTitle(row.raw_content ?? ""),
        titles: Array.isArray(row.parsed_cards) ? openSuggestions(row, nowMs).map((s) => s.title) : [],
      });
    }
  } catch (err) {
    // A failed read only costs the "possible repeat" label; the capture still lands.
    console.error("Repeat check failed:", err);
  }
  return context;
}

/** Label suggestions that look like something already on the board or in the inbox. Labels only: nothing is dropped. */
export function markRepeats(
  context: RepeatContext,
  selfId: string | null,
  rawContent: string,
  suggestions: ParsedCaptureCard[]
): ParsedCaptureCard[] {
  const selfText = normalizeTitle(rawContent);
  const others = context.captures.filter((c) => c.id !== selfId);
  // A card this same capture already produced is not a repeat of it.
  const ownCards = selfId ? `cap_${selfId}_` : null;
  const cards = ownCards ? context.cards.filter((c) => !c.id.startsWith(ownCards)) : context.cards;
  const sameText = selfText.length >= 8 ? others.find((c) => c.text === selfText) : undefined;
  return suggestions.map((suggestion) => {
    if (suggestion.decision || suggestion.possibleRepeat) return suggestion;
    const card = cards.find((c) => similarTitle(c.title, suggestion.title));
    if (card) return { ...suggestion, possibleRepeat: { kind: "card" as const, id: card.id } };
    const capture = others.find((c) => c.titles.some((t) => similarTitle(t, suggestion.title))) ?? sameText;
    if (capture) return { ...suggestion, possibleRepeat: { kind: "capture" as const, id: capture.id } };
    return suggestion;
  });
}

// ── Expiry ─────────────────────────────────────────────────────────────────────

/** Postgres and PostgREST codes for "that column does not exist": the capture migration has not been applied. */
export function isMissingColumn(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === "42703" || error.code === "PGRST204";
}

/**
 * Move items past their retention period to "expired". They stay in the table
 * and can be restored. Returns the ids that expired. Does nothing, quietly, on
 * a database without the capture migration.
 */
export async function expireDue(
  supabase: SupabaseClient,
  userId: string,
  settings: CaptureSettings,
  nowMs: number
): Promise<string[]> {
  if (settings.retentionDays <= 0) return [];
  const { data, error } = await supabase
    .from("capture_queue")
    .select("id, status, raw_content, raw_metadata, parsed_cards, created_at, snoozed_until, first_shown_at")
    .eq("user_id", userId)
    .in("status", [...TRIAGE_STATUSES])
    .not("first_shown_at", "is", null)
    .limit(500);
  if (error) {
    if (!isMissingColumn(error)) console.error("Expiry sweep read failed:", error.message);
    return [];
  }
  const expired: string[] = [];
  const now = new Date(nowMs).toISOString();
  for (const row of (data ?? []) as CaptureQueueItem[]) {
    if (!shouldExpire(row, settings, nowMs)) continue;
    // Guarded on the values the decision was made from: if she triaged it or
    // snoozed it in the meantime, the update matches nothing.
    let update = supabase
      .from("capture_queue")
      .update({ status: "expired", expired_at: now })
      .eq("id", row.id)
      .eq("user_id", userId)
      .in("status", [...TRIAGE_STATUSES])
      .eq("first_shown_at", row.first_shown_at as string);
    update = row.snoozed_until ? update.eq("snoozed_until", row.snoozed_until) : update.is("snoozed_until", null);
    const { data: done, error: updateError } = await update.select("id");
    if (updateError) {
      // The status check rejects "expired" until the migration is applied.
      console.error("Expiry sweep write failed:", updateError.message);
      return expired;
    }
    if ((done ?? []).length > 0) expired.push(row.id);
  }
  return expired;
}

// ── "Add when clear" ───────────────────────────────────────────────────────────

const CLEAR_THRESHOLD = 0.8;

/**
 * Whether one suggestion may become a card without her, in a source set to
 * "Add when clear". Judged for that suggestion alone: the old gate averaged
 * the whole capture, so one sure item could carry an unsure one onto the board.
 */
export function isClear(suggestion: ParsedCaptureCard): boolean {
  return (
    suggestion.parsed === true &&
    suggestion.notTask !== true &&
    !suggestion.decision &&
    !suggestion.possibleRepeat &&
    typeof suggestion.confidence === "number" &&
    suggestion.confidence >= CLEAR_THRESHOLD
  );
}
