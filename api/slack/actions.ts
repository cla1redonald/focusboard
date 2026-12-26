import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createClient } from "@supabase/supabase-js";
import { createHmac, timingSafeEqual, createHash } from "crypto";
import { waitUntil } from "@vercel/functions";
import { loadCaptureSettings, prepareCapture } from "../_lib/capture-intake.js";
import { cutText, storableText } from "../../src/app/captureRules.js";
import { captureProcessUrl } from "../_lib/own-address.js";
import { stuckCapture, triggerProcessing } from "../_lib/capture-trigger.js";

/**
 * Slack message-action endpoint — "right-click a message → Add to FocusBoard".
 *
 * A STANDALONE Vercel function (not a Hono route) ON PURPOSE: Slack signs the
 * EXACT raw request bytes for HMAC verification, and the Hono adapter
 * re-encodes form bodies (it must, to fix a separate bug), which would change
 * the bytes and break the signature. With `bodyParser: false` we read the raw
 * stream and verify against Slack's signature exactly.
 *
 * Flow: Slack POSTs an `application/x-www-form-urlencoded` body with a single
 * `payload` field (URL-encoded JSON, type `message_action`). We verify the
 * Slack signature + timestamp freshness, extract the message text, and insert
 * a capture for FOCUSBOARD_USER_ID (source: slack), idempotent on the message.
 * What the capture becomes follows her setting for Slack, through the same
 * intake rules as every other route. This function never creates a card.
 *
 * The signature proves the request came from Slack. It does not say who
 * clicked: anyone in a workspace that has the app can use the shortcut. So a
 * card may be added without review only when the request names the owner's
 * own Slack user and workspace (SLACK_OWNER_USER_ID, SLACK_OWNER_TEAM_ID).
 * A message from anyone else is still captured, for review only, and the
 * reply Slack shows them says nothing about her settings. With either
 * variable unset, every message is treated that way.
 *
 * Setup: create a Slack app with a Message Shortcut whose Request URL is this
 * endpoint; put its Signing Secret in SLACK_SIGNING_SECRET (Vercel env).
 */

export const config = { api: { bodyParser: false } };

function readRawBody(req: VercelRequest): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** Verify Slack's v0 request signature over the raw body. Exported for tests. */
export function verifySlack(rawBody: string, signature: string | undefined, timestamp: string | undefined, secret: string): boolean {
  if (!signature || !timestamp) return false;
  // Reject stale requests (replay protection) — 5-minute window.
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) return false;
  const base = `v0:${timestamp}:${rawBody}`;
  const expected = `v0=${createHmac("sha256", secret).update(base).digest("hex")}`;
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * Whether a signed message action was clicked by the owner, in her workspace.
 * Both ids must be configured and both must match exactly. Exported for tests.
 */
export function isSlackOwner(
  payload: { user?: { id?: unknown }; team?: { id?: unknown } },
  ownerUserId: string | undefined,
  ownerTeamId: string | undefined
): boolean {
  const owner = ownerUserId?.trim();
  const team = ownerTeamId?.trim();
  if (!owner || !team) return false;
  const userId = payload.user?.id;
  const teamId = payload.team?.id;
  if (typeof userId !== "string" || typeof teamId !== "string") return false;
  return userId === owner && teamId === team;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const signingSecret = process.env.SLACK_SIGNING_SECRET;
  const userId = process.env.FOCUSBOARD_USER_ID;
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!signingSecret || !userId || !supabaseUrl || !serviceKey) {
    res.status(500).json({ error: "Slack capture not configured" });
    return;
  }

  const rawBody = await readRawBody(req);
  const ok = verifySlack(
    rawBody,
    req.headers["x-slack-signature"] as string | undefined,
    req.headers["x-slack-request-timestamp"] as string | undefined,
    signingSecret
  );
  if (!ok) {
    res.status(401).json({ error: "Invalid Slack signature" });
    return;
  }

  // Body is `payload=<url-encoded JSON>`.
  const params = new URLSearchParams(rawBody);
  const payloadRaw = params.get("payload");
  if (!payloadRaw) {
    res.status(400).json({ error: "Missing payload" });
    return;
  }
  let payload: {
    type?: string;
    message?: { text?: string; ts?: string; permalink?: string };
    channel?: { id?: string; name?: string };
    user?: { id?: unknown; username?: string };
    team?: { id?: unknown; domain?: string };
  };
  try {
    payload = JSON.parse(payloadRaw);
  } catch {
    res.status(400).json({ error: "Bad payload JSON" });
    return;
  }

  if (payload.type !== "message_action") {
    // Slack also probes with other interaction types — ack them so the app stays healthy.
    res.status(200).json({});
    return;
  }

  // Decided from the signed payload and the server's own configuration only.
  const fromOwner = isSlackOwner(payload, process.env.SLACK_OWNER_USER_ID, process.env.SLACK_OWNER_TEAM_ID);

  const text = storableText(payload.message?.text ?? "").trim();
  if (!text) {
    res.status(200).json({ response_type: "ephemeral", text: "Nothing to capture: the message had no text." });
    return;
  }

  // Idempotency: the same message captured twice (double-click) inserts once.
  // Keyed on team+channel+message-ts, which is stable for a given Slack message.
  const idemSource = `slack:${payload.team?.domain ?? ""}:${payload.channel?.id ?? ""}:${payload.message?.ts ?? ""}`;
  const idempotencyKey = createHash("sha256").update(idemSource).digest("hex");

  const supabase = createClient(supabaseUrl, serviceKey);
  const metadata: Record<string, unknown> = {};
  if (payload.channel?.name) metadata.channel = payload.channel.name;
  if (payload.user?.username) metadata.from = payload.user.username;
  if (payload.message?.permalink) metadata.permalink = payload.message.permalink;

  const settings = await loadCaptureSettings(supabase, userId);
  const prepared = prepareCapture({
    settings,
    source: "slack",
    content: text,
    metadata,
    mayAdd: fromOwner,
    now: new Date().toISOString(),
  });
  const content = prepared.row.raw_content;

  try {
    const { data, error } = await supabase
      .from("capture_queue")
      // A message stored out of sight (Slack off, or the channel ignored) does
      // not hold the key: sent again after she changes the setting, it has to
      // be taken, not dropped as a repeat of something she never saw.
      .insert({ user_id: userId, ...prepared.row, ...(prepared.skipped ? {} : { idempotency_key: idempotencyKey }) })
      .select("id")
      .single();
    if (error && error.code !== "23505") {
      // 23505 = the idempotency unique index: already captured. Treat as success.
      console.error("Slack capture insert error:", error.message);
      res.status(500).json({ error: "Failed to capture" });
      return;
    }

    // Slack captures used to sit unparsed until a browser tab rewrote them.
    // Hand a new one to the same processing function every other route uses.
    let captureId = (data as { id: string } | null)?.id;
    // Her own Slack user in her own workspace: the source's mode decides.
    // Anyone else: review only, whatever the mode.
    let mayAdd = fromOwner;
    let handOver = !error && Boolean(captureId) && prepared.needsProcessing;
    if (error) {
      // A repeat. If the first copy is still unread long after it was stored,
      // its hand-off was lost, and her sending it again is the time to retry.
      const { data: first } = await supabase
        .from("capture_queue")
        .select("id")
        .eq("user_id", userId)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();
      captureId = (first as { id: string } | null)?.id;
      // Whoever sent it first must have been allowed to add as well.
      const stuck = captureId ? await stuckCapture(supabase, userId, captureId) : null;
      handOver = stuck !== null;
      mayAdd = fromOwner && stuck?.mayAdd === true;
    }
    if (handOver && captureId) {
      const host = req.headers.host;
      const processUrl = captureProcessUrl(Array.isArray(host) ? host[0] : host);
      if (processUrl) {
        waitUntil(
          triggerProcessing(processUrl, {
            capture_id: captureId,
            user_id: userId,
            internal_secret: process.env.CAPTURE_INTERNAL_SECRET,
            allow_auto_add: mayAdd,
          })
        );
      } else {
        console.error("Slack capture saved but not processed, not a FocusBoard address:", captureId);
      }
    }
  } catch (err) {
    console.error("Slack capture unexpected error:", err);
    res.status(500).json({ error: "Internal error" });
    return;
  }

  // Slack shows the reply to whoever used the shortcut. The replies below say
  // what her settings are (Slack off, a channel ignored) and repeat the text
  // as stored, so they are for her only. Anyone else gets one fixed line,
  // the same whatever happened to the message.
  if (!fromOwner) {
    res.status(200).json({ response_type: "ephemeral", text: "Sent to FocusBoard." });
    return;
  }

  if (prepared.skipped) {
    res.status(200).json({
      response_type: "ephemeral",
      text:
        prepared.skipped === "source_off"
          ? "Not added to the inbox: Slack capture is switched off in FocusBoard settings."
          : "Not added to the inbox: this channel is on your FocusBoard ignore list.",
    });
    return;
  }

  // Slack shows this confirmation to the user who triggered the action.
  const preview = content.length > 80 ? cutText(content, 77) + "…" : content;
  res.status(200).json({
    response_type: "ephemeral",
    text: `✓ Captured to FocusBoard: "${preview}"`,
  });
}
