import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Handing a stored capture to the processing function (api/capture/process).
 *
 * The hand-off is one HTTP call made after the response has gone. If it is
 * lost, the capture sits in the inbox unread, so:
 *   - an error answer, or none within SEND_TIMEOUT_MS, counts as a failure, not
 *     only a thrown error, and the call is made once more;
 *   - a repeat of a message whose first copy is still waiting after
 *     STUCK_AFTER_MS hands that copy over again (see stuckCapture).
 * Processing claims a capture before it reads it, so a second hand-off for
 * the same capture never runs the model twice.
 */

/** A capture still unread after this long was not picked up by its first hand-off. */
export const STUCK_AFTER_MS = 2 * 60_000;
const RETRY_AFTER_MS = 500;
/** Far longer than reading a capture takes (seconds), so only a call that has stalled is given up on. */
const SEND_TIMEOUT_MS = 60_000;

export interface ProcessRequest {
  capture_id: string;
  user_id: string;
  internal_secret: string | undefined;
  allow_auto_add: boolean;
}

async function send(url: string, body: ProcessRequest): Promise<string | null> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    return res && res.ok === false ? `status ${res.status}` : null;
  } catch (err) {
    return err instanceof Error ? err.message : "request failed";
  }
}

/** Never rejects. Answers whether the processing function took the capture. */
export async function triggerProcessing(url: string, body: ProcessRequest): Promise<boolean> {
  const first = await send(url, body);
  if (first === null) return true;
  console.error(`Process trigger failed (${first}), trying once more:`, body.capture_id);
  await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
  const second = await send(url, body);
  if (second === null) return true;
  console.error(`Process trigger failed again (${second}), capture left unread:`, body.capture_id);
  return false;
}

/**
 * Is this capture still waiting for the model long after it was stored?
 * Asked when the same message arrives again: the sender is retrying, which is
 * the moment to pick up a hand-off that was lost.
 *
 * Answers null when it is not, else whether whoever first sent it was allowed
 * to have a card added without review. A repeat must pass on no more than that.
 */
export async function stuckCapture(
  supabase: SupabaseClient,
  userId: string,
  captureId: string,
  nowMs: number = Date.now()
): Promise<{ mayAdd: boolean } | null> {
  try {
    const { data } = await supabase
      .from("capture_queue")
      .select("status, created_at, raw_metadata")
      .eq("id", captureId)
      .eq("user_id", userId)
      .maybeSingle();
    const row = data as {
      status?: string;
      created_at?: string;
      raw_metadata?: Record<string, unknown> | null;
    } | null;
    if (!row || (row.status !== "pending" && row.status !== "processing")) return null;
    const created = Date.parse(row.created_at ?? "");
    if (!Number.isFinite(created) || nowMs - created <= STUCK_AFTER_MS) return null;
    // Only the server's own record counts. A row without one (stored before the
    // record existed, or by a route that does not set it) is review only.
    return { mayAdd: row.raw_metadata?.fb_may_add === true };
  } catch {
    return null;
  }
}
