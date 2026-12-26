import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createClient } from "@supabase/supabase-js";
import { nanoid } from "nanoid";
import { timingSafeEqual } from "crypto";
import type { AppState, Card, ColumnId, SwimlaneId } from "../../src/app/types.js";
import {
  DEFAULT_COLUMNS,
  DEFAULT_SETTINGS,
  DEFAULT_TAG_CATEGORIES,
  DEFAULT_TAGS,
} from "../../src/app/defaults.js";
import { modeFor, redactAndCut, storableText } from "../../src/app/captureRules.js";
import { defaultColumnId, loadCaptureSettings, prepareCapture } from "../_lib/capture-intake.js";
import { setCorsHeaders, handlePreflight } from "../_lib/cors.js";

/**
 * POST /api/webhook/add-card: the older "add this title" webhook (Shortcuts,
 * scripts, Zapier).
 *
 * It used to put a card on the board with no review at all. It now follows the
 * same rule as every other inbound route, under the "Shortcut" source:
 *   - Review (the default) and Digest: the title goes to the capture inbox.
 *   - Off, or a match on the ignore list: stored out of sight, not shown.
 *   - Add when clear: the card is created at once, as before. The caller gave
 *     an explicit title, so there is nothing for a model to judge.
 * It can only ever create a card. It never changes an existing one.
 */

const MAX_TITLE = 500;

function createCard(title: string, column: ColumnId, source: string | undefined, swimlane: SwimlaneId): Card {
  const now = new Date().toISOString();
  return {
    id: nanoid(),
    column,
    title,
    order: 0,
    createdAt: now,
    updatedAt: now,
    tags: [],
    checklist: [],
    notes: source ? `Added from ${source}` : undefined,
    columnHistory: [{ from: null, to: column, at: now }],
    swimlane,
  };
}

function getDefaultState(): AppState {
  return {
    cards: [],
    columns: DEFAULT_COLUMNS.map((col) => ({ ...col })),
    templates: [],
    settings: { ...DEFAULT_SETTINGS },
    tagCategories: DEFAULT_TAG_CATEGORIES.map((category) => ({ ...category })),
    tags: DEFAULT_TAGS.map((tag) => ({ ...tag })),
  };
}

function secretMatches(given: unknown, expected: string): boolean {
  if (typeof given !== "string" || given.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
  } catch {
    return false;
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  // CORS headers - use shared helper instead of wildcard
  setCorsHeaders(req, res);
  if (handlePreflight(req, res)) return;

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const { title, secret, column, source = "Webhook", swimlane } = req.body || {};

    // Validate secret (compared in constant time)
    const expectedSecret = process.env.WEBHOOK_SECRET;
    if (!expectedSecret) {
      return res.status(500).json({ error: "WEBHOOK_SECRET not configured" });
    }
    if (!secretMatches(secret, expectedSecret)) {
      return res.status(401).json({ error: "Invalid secret" });
    }

    // Validate title
    if (typeof title !== "string" || !title.trim()) {
      return res.status(400).json({ error: "Title is required" });
    }
    // Without what the database refuses, and with secrets removed before the
    // cut: a key cut in half no longer looks like one.
    const clean = (value: string, max: number) =>
      redactAndCut(storableText(value).replace(/\s+/g, " ").trim(), max).text;
    const cleanTitle = clean(title, MAX_TITLE) || "Untitled";
    const lane: SwimlaneId = swimlane === "personal" ? "personal" : "work";
    // The label goes onto the card, so it gets the same treatment as the title.
    const via = typeof source === "string" && source.trim() ? clean(source, 80) : undefined;
    const wantedColumn = typeof column === "string" && column.trim() ? clean(column, 64) : undefined;

    // Get user ID
    const userId = process.env.FOCUSBOARD_USER_ID;
    if (!userId) {
      return res.status(500).json({ error: "FOCUSBOARD_USER_ID not configured" });
    }

    // Initialize Supabase
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!supabaseUrl || !supabaseKey) {
      return res.status(500).json({ error: "Supabase not configured" });
    }
    const supabase = createClient(supabaseUrl, supabaseKey);

    const settings = await loadCaptureSettings(supabase, userId);

    if (modeFor(settings, "shortcut") !== "add") {
      const prepared = prepareCapture({
        settings,
        source: "shortcut",
        content: cleanTitle,
        metadata: via ? { via } : {},
        preparsed: {
          title: cleanTitle,
          confidence: 0,
          parsed: false,
          swimlane: lane,
          ...(wantedColumn ? { suggestedColumn: wantedColumn } : {}),
        },
        now: new Date().toISOString(),
      });
      const { data: inserted, error: insertError } = await supabase
        .from("capture_queue")
        .insert({ user_id: userId, ...prepared.row })
        .select("id")
        .single();
      if (insertError) {
        console.error("Webhook capture insert error:", insertError.message);
        return res.status(500).json({ error: "Failed to save" });
      }
      return res.status(200).json({
        success: true,
        queued: prepared.outcome === "ready",
        ...(prepared.skipped ? { skipped: prepared.skipped } : {}),
        message: prepared.skipped
          ? `Not shown: ${prepared.skipped === "source_off" ? "Shortcut capture is switched off" : "matched the ignore list"}`
          : `Sent "${cleanTitle}" to the capture inbox for review`,
        captureId: (inserted as { id: string }).id,
      });
    }

    // "Add when clear": write through the atomic fb_add_card function. If the
    // user has no board row yet, seed it with the default state first.
    const { data, error: fetchError } = await supabase
      .from("app_state")
      .select("state")
      .eq("user_id", userId)
      .maybeSingle();

    if (fetchError) {
      console.error("Webhook fetch error:", fetchError.message);
      return res.status(500).json({ error: "Failed to fetch state" });
    }
    let columns: unknown = (data as { state?: { columns?: unknown } } | null)?.state?.columns;
    if (!data) {
      const seed = getDefaultState();
      columns = seed.columns;
      const { error: seedError } = await supabase.from("app_state").upsert(
        { user_id: userId, state: seed, updated_at: new Date().toISOString() },
        { onConflict: "user_id" }
      );
      if (seedError) {
        console.error("Webhook seed error:", seedError.message);
        return res.status(500).json({ error: "Failed to save card" });
      }
    }

    // A column the board does not have would make a card nobody can see.
    const known = Array.isArray(columns) ? columns.map((c) => (c as { id?: unknown })?.id) : [];
    const targetColumn = wantedColumn && known.includes(wantedColumn) ? wantedColumn : defaultColumnId(columns);

    const card = createCard(cleanTitle, targetColumn, via, lane);
    const { error: addError } = await supabase.rpc("fb_add_card", {
      p_user: userId,
      p_card: card,
    });

    if (addError) {
      console.error("Webhook add-card error:", addError.message);
      return res.status(500).json({ error: "Failed to save card" });
    }

    return res.status(200).json({
      success: true,
      queued: false,
      message: `Added "${cleanTitle}" to ${targetColumn}`,
      cardId: card.id
    });
  } catch (err) {
    console.error("Webhook unexpected error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}
