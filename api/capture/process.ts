import type { VercelRequest, VercelResponse } from "@vercel/node";
import Anthropic from "@anthropic-ai/sdk";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { timingSafeEqual } from "crypto";
import { setCorsHeaders, handlePreflight } from "../_lib/cors.js";
import { extractSuggestions } from "../_lib/capture-extract.js";
import {
  defaultColumnId,
  isClear,
  loadCaptureSettings,
  loadRepeatContext,
  markRepeats,
} from "../_lib/capture-intake.js";
import {
  applyDecision,
  captureCardId,
  fallbackSuggestion,
  modeFor,
  provenanceOf,
} from "../../src/app/captureRules.js";
import type { CaptureQueueItem, ParsedCaptureCard } from "../../src/app/captureTypes.js";

/**
 * Parse one capture into suggestions.
 *
 * What this function may do to the board: create a card, and only when the
 * source is set to "Add when clear", the caller allows it, and the single
 * suggestion in question is clear by itself. It never updates, moves,
 * completes or archives an existing card: the only board write here is
 * fb_add_card, which inserts.
 */

const IN_PIPELINE = ["pending", "processing"];

/**
 * How long a claim is honoured. A worker that is killed after claiming a
 * capture (a timeout, a crash) leaves it in "processing" with nobody working
 * on it. After this long another trigger may take it over. Longer than any
 * run of this function can last.
 */
const STALE_CLAIM_MS = 15 * 60_000;

/** Compared as bytes, in constant time. Two strings of the same length can differ in byte length. */
function sameBytes(given: unknown, expected: string | undefined): boolean {
  if (!expected || typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function writeFallback(
  supabase: SupabaseClient,
  capture: Pick<CaptureQueueItem, "id" | "user_id" | "raw_content" | "raw_metadata">
) {
  await supabase
    .from("capture_queue")
    .update({
      status: "ready",
      confidence: null,
      parsed_cards: [fallbackSuggestion(capture.raw_content, provenanceOf(capture.raw_metadata).subject)],
      processed_at: new Date().toISOString(),
    })
    .eq("id", capture.id)
    .eq("user_id", capture.user_id)
    // Never bring back a capture she already dealt with.
    .in("status", IN_PIPELINE);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setCorsHeaders(req, res);
  if (handlePreflight(req, res)) return;

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { capture_id, user_id, internal_secret, allow_auto_add } = req.body || {};

  // Authenticate: only callable by the internal trigger with the shared secret.
  if (!sameBytes(internal_secret, process.env.CAPTURE_INTERNAL_SECRET)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (typeof capture_id !== "string" || typeof user_id !== "string" || !capture_id || !user_id) {
    return res.status(400).json({ error: "capture_id and user_id required" });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: "ANTHROPIC_API_KEY not configured" });
  }

  const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  let claimed: CaptureQueueItem | null = null;
  // What has been worked out so far, kept where the error path can reach it.
  let progress: ParsedCaptureCard[] | null = null;

  try {
    // Claim the capture. Scoped to the user and to "pending", so a second
    // trigger for the same capture does nothing (no second model call, no
    // second set of cards) and a capture she already dismissed stays dismissed.
    // While a capture is being read, processed_at holds the time it was
    // claimed. The final write replaces it with the time it finished.
    const claimedAt = new Date().toISOString();
    let { data: claim, error: claimError } = await supabase
      .from("capture_queue")
      .update({ status: "processing", processed_at: claimedAt })
      .eq("id", capture_id)
      .eq("user_id", user_id)
      .eq("status", "pending")
      .select("*")
      .maybeSingle();

    if (!claimError && !claim) {
      // Not pending. If it is in "processing" and was claimed long enough ago
      // that its worker cannot still be running, take it over. The claim time
      // is part of the condition, so two triggers cannot both take it.
      const stale = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
      ({ data: claim, error: claimError } = await supabase
        .from("capture_queue")
        .update({ processed_at: claimedAt })
        .eq("id", capture_id)
        .eq("user_id", user_id)
        .eq("status", "processing")
        .lt("created_at", stale)
        .or(`processed_at.is.null,processed_at.lt.${stale}`)
        .select("*")
        .maybeSingle());
    }

    if (claimError) {
      // 22P02: the id is not a uuid, so no capture has it.
      if (claimError.code === "22P02") return res.status(404).json({ error: "Capture item not found" });
      console.error("Capture claim error:", claimError.message);
      return res.status(500).json({ error: "Processing failed" });
    }

    if (!claim) {
      const { data: existing } = await supabase
        .from("capture_queue")
        .select("user_id, status")
        .eq("id", capture_id)
        .maybeSingle();
      if (!existing) return res.status(404).json({ error: "Capture item not found" });
      if ((existing as { user_id: string }).user_id !== user_id) return res.status(403).json({ error: "Forbidden" });
      return res.status(200).json({ success: true, skipped: true, status: (existing as { status: string }).status });
    }

    claimed = claim as CaptureQueueItem;
    const capture = claimed;
    const settings = await loadCaptureSettings(supabase, user_id);
    // Both must agree: her setting for this source, and the caller (agent
    // tokens never allow it, whatever the setting says).
    const mayAdd = allow_auto_add === true && modeFor(settings, capture.source) === "add";

    // ── Ask the model ────────────────────────────────────────────────────────
    const subject = provenanceOf(capture.raw_metadata).subject;
    const fallback = fallbackSuggestion(capture.raw_content, subject);
    let suggestions: ParsedCaptureCard[];
    let parsed = false;
    try {
      const client = new Anthropic({ apiKey });
      const result = await extractSuggestions(client, {
        source: capture.source,
        subject,
        text: capture.raw_content,
        today: new Date().toISOString().split("T")[0],
      });
      if (!result.ok) {
        console.error("Capture extraction rejected:", result.reason);
        suggestions = [fallback];
      } else if (!result.isTask) {
        // The model saw nothing to do. That is its opinion, not a decision:
        // the item is shown, labelled, and she clears it.
        suggestions = [{ ...fallback, notTask: true }];
        parsed = true;
      } else {
        suggestions = result.suggestions;
        parsed = true;
      }
    } catch (err) {
      console.error("Capture extraction failed:", err);
      suggestions = [fallback];
    }

    // ── Label possible repeats (code, not the model) ─────────────────────────
    const context = await loadRepeatContext(supabase, user_id);
    suggestions = markRepeats(context, capture.id, capture.raw_content, suggestions);

    // ── Add what is clear, one suggestion at a time ──────────────────────────
    let added = 0;
    if (mayAdd && suggestions.some(isClear)) {
      // She may dismiss it while the model is working, or between two cards.
      // Asked again before every card, so the gap in which a dismissal can be
      // missed is one database call, not the whole run. It is not closed
      // completely: that needs the check and the insert in one transaction.
      const stillOurs = async () => {
        const { data: current } = await supabase
          .from("capture_queue")
          .select("status")
          .eq("id", capture.id)
          .maybeSingle();
        return IN_PIPELINE.includes((current as { status?: string } | null)?.status ?? "");
      };

      if (await stillOurs()) {
        const { data: boardRow } = await supabase
          .from("app_state")
          .select("state")
          .eq("user_id", user_id)
          .maybeSingle();
        const column = defaultColumnId((boardRow as { state?: { columns?: unknown } } | null)?.state?.columns);

        // Cards live in the cards table. The blob's cards array was retired in
        // June, and reading it here is what used to throw after the capture
        // had already been marked as added.
        const { data: cardRows, error: cardsError } = await supabase
          .from("cards")
          .select("card_json")
          .eq("user_id", user_id)
          .eq("column_id", column)
          .eq("archived", false);
        if (cardsError) console.error("Auto-add: cards read failed:", cardsError.message);
        const orderBySwimlane = new Map<string, number>();
        for (const row of (cardRows ?? []) as { card_json: { swimlane?: string; order?: number } | null }[]) {
          const lane = row.card_json?.swimlane ?? "work";
          const order = typeof row.card_json?.order === "number" ? row.card_json.order : 0;
          orderBySwimlane.set(lane, Math.max(orderBySwimlane.get(lane) ?? 0, order));
        }

        for (const suggestion of suggestions) {
          if (!isClear(suggestion) || !suggestion.id) continue;
          if (added > 0 && !(await stillOurs())) break;
          const now = new Date().toISOString();
          const swimlane = suggestion.swimlane ?? "work";
          const order = (orderBySwimlane.get(swimlane) ?? 0) + 1;
          // The id is fixed by the capture and suggestion, so a retry, or her
          // accepting the same suggestion in the app, cannot make a second card.
          const cardId = captureCardId(capture.id, suggestion.id);
          const card = {
            id: cardId,
            column,
            swimlane,
            title: suggestion.title,
            order,
            notes: suggestion.notes || `Captured from ${capture.source}`,
            tags: [],
            dueDate: suggestion.dueDate || undefined,
            checklist: [],
            createdAt: now,
            updatedAt: now,
            columnHistory: [{ from: null, to: column, at: now }],
          };
          const { error: addError } = await supabase.rpc("fb_add_card", { p_user: user_id, p_card: card });
          // 23505: this exact card already exists, which is the outcome we wanted.
          if (addError && addError.code !== "23505") {
            console.error("Auto-add card error:", addError.message);
            continue; // The suggestion stays open for her.
          }
          orderBySwimlane.set(swimlane, order);
          suggestions = applyDecision(suggestions, suggestion.id, "accepted", now, { cardId, auto: true }).suggestions;
          progress = suggestions;
          added++;
        }
      }
    }

    // ── Store the result ─────────────────────────────────────────────────────
    const allAdded = suggestions.length > 0 && suggestions.every((s) => s.decision === "accepted" && s.auto);
    const status = allAdded ? "auto_added" : "ready";
    const confidence = parsed ? Math.min(...suggestions.map((s) => s.confidence)) : null;

    // Guarded to rows still in the pipeline. If she dismissed the capture
    // while it was being parsed the write matches nothing, and nothing is
    // written at all: an unguarded write here would overwrite her decision.
    const { data: stored, error: storeError } = await supabase
      .from("capture_queue")
      .update({
        status,
        confidence,
        parsed_cards: suggestions,
        processed_at: new Date().toISOString(),
      })
      .eq("id", capture.id)
      .eq("user_id", user_id)
      .in("status", IN_PIPELINE)
      .select("id")
      .maybeSingle();

    if (storeError) throw new Error(`store failed: ${storeError.message}`);

    return res.status(200).json({
      success: true,
      status: stored ? status : "unchanged",
      parsed,
      suggestions: suggestions.length,
      added,
    });
  } catch (err) {
    console.error("Capture process error:", err);
    // Leave something she can act on instead of a row that spins forever.
    if (claimed) {
      try {
        if (progress) {
          // Cards were already added: record them, so the same suggestions are
          // not offered to her again as if nothing had happened.
          await supabase
            .from("capture_queue")
            .update({ status: "ready", parsed_cards: progress, processed_at: new Date().toISOString() })
            .eq("id", claimed.id)
            .eq("user_id", claimed.user_id)
            .in("status", IN_PIPELINE);
        } else {
          await writeFallback(supabase, claimed);
        }
      } catch (recoveryErr) {
        console.error("Capture recovery also failed:", recoveryErr);
      }
    }
    return res.status(500).json({ error: "Processing failed" });
  }
}
