/**
 * Sample captures for demo mode, held in memory. Demo mode never touches the
 * cloud, so without these the capture inbox would always be empty there and
 * nobody could see how review works. Every name and message is invented.
 */
import { FakeDb, type Row } from "./memoryDb";
import type { CaptureClient } from "./useCaptureQueue";

export const DEMO_CAPTURE_USER = "demo-user";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function row(nowMs: number, id: string, ageMs: number, fields: Row): Row {
  const created = new Date(nowMs - ageMs).toISOString();
  return {
    id,
    user_id: DEMO_CAPTURE_USER,
    status: "ready",
    confidence: null,
    raw_metadata: {},
    parsed_cards: null,
    created_at: created,
    processed_at: created,
    snoozed_until: null,
    first_shown_at: null,
    expired_at: null,
    rev: 0,
    ...fields,
  };
}

export function demoCaptureRows(nowMs: number): Row[] {
  const inTenDays = new Date(nowMs + 10 * DAY).toISOString().slice(0, 10);
  return [
    row(nowMs, "demo-cap-1", 25 * MINUTE, {
      source: "email",
      raw_content:
        "Hi, two things from this morning: can you send the revised floor plan to the venue, and book the projector for the workshop?",
      raw_metadata: { from: "Dana Whitlock <dana@northfield.example>", subject: "Workshop follow-ups" },
      confidence: 0.5,
      parsed_cards: [
        { id: "s1", title: "Send the revised floor plan to the venue", confidence: 0.9, parsed: true, swimlane: "work" },
        { id: "s2", title: "Book the projector for the workshop", confidence: 0.5, parsed: true, swimlane: "work", dueDate: inTenDays },
      ],
    }),
    row(nowMs, "demo-cap-2", 2 * HOUR, {
      source: "slack",
      raw_content: "Can someone refactor the metrics dashboard chart before the review?",
      raw_metadata: { channel: "product", from: "you", permalink: "https://chat.example/archives/C01/p1700000000" },
      confidence: 0.9,
      parsed_cards: [
        {
          id: "s1",
          title: "Refactor metrics dashboard chart",
          confidence: 0.9,
          parsed: true,
          swimlane: "work",
          possibleRepeat: { kind: "card", id: "demo-c8" },
        },
      ],
    }),
    row(nowMs, "demo-cap-3", 5 * HOUR, {
      source: "email",
      raw_content: "Your invoice 2041 for £180.00 is due on the 28th. Pay by bank transfer using the details on the invoice.",
      raw_metadata: { from: "Accounts <billing@harbourprint.example>", subject: "Invoice 2041 is due" },
      confidence: 0.9,
      parsed_cards: [{ id: "s1", title: "Pay Harbour Print invoice 2041", confidence: 0.9, parsed: true, swimlane: "work" }],
    }),
    row(nowMs, "demo-cap-4", 7 * HOUR, {
      source: "shortcut",
      raw_content: "Renew the library books",
      raw_metadata: { via: "Shortcut" },
      parsed_cards: [{ id: "s1", title: "Renew the library books", confidence: 0, parsed: false, swimlane: "personal" }],
    }),
    row(nowMs, "demo-cap-5", 9 * HOUR, {
      source: "browser",
      raw_content: "Ten patterns for calmer release notes. A long read saved from the browser.",
      raw_metadata: { url: "https://reading.example/calmer-release-notes", title: "Ten patterns for calmer release notes" },
      confidence: 0.5,
      parsed_cards: [
        { id: "s1", title: "Ten patterns for calmer release notes", confidence: 0, parsed: false, notTask: true },
      ],
    }),
    row(nowMs, "demo-cap-6", 20 * MINUTE, {
      source: "whatsapp",
      raw_content: "Your parcel will arrive tomorrow between 9 and 11.",
      raw_metadata: { fb_mode: "digest", from: "Parcel updates" },
      parsed_cards: [{ id: "s1", title: "Your parcel will arrive tomorrow between 9 and 11.", confidence: 0, parsed: false }],
    }),
    row(nowMs, "demo-cap-7", 50 * MINUTE, {
      source: "whatsapp",
      raw_content: "Reminder: bin collection moves to Thursday this week.",
      raw_metadata: { fb_mode: "digest", from: "Street group" },
      parsed_cards: [{ id: "s1", title: "Reminder: bin collection moves to Thursday this week.", confidence: 0, parsed: false }],
    }),
    row(nowMs, "demo-cap-8", 90 * MINUTE, {
      source: "whatsapp",
      raw_content: "Your direct debit of £42.00 to the water company goes out on Friday.",
      raw_metadata: { fb_mode: "digest", from: "Bank alerts" },
      parsed_cards: [
        { id: "s1", title: "Your direct debit of £42.00 to the water company goes out on Friday.", confidence: 0, parsed: false },
      ],
    }),
    row(nowMs, "demo-cap-9", 3 * HOUR, {
      source: "in_app",
      status: "auto_added",
      raw_content: "Write release notes for v2.4",
      confidence: 0.9,
      parsed_cards: [
        {
          id: "s1",
          title: "Write release notes for v2.4",
          confidence: 0.9,
          parsed: true,
          decision: "accepted",
          decidedAt: new Date(nowMs - 3 * HOUR).toISOString(),
          cardId: "demo-c7",
          auto: true,
        },
      ],
    }),
    row(nowMs, "demo-cap-10", 40 * DAY, {
      source: "email",
      status: "expired",
      raw_content: "The spring newsletter is out. Read it online.",
      raw_metadata: { from: "Allotment Society <news@allotments.example>", subject: "Spring newsletter" },
      first_shown_at: new Date(nowMs - 35 * DAY).toISOString(),
      expired_at: new Date(nowMs - 5 * DAY).toISOString(),
      parsed_cards: [{ id: "s1", title: "Spring newsletter", confidence: 0, parsed: false, notTask: true }],
    }),
  ];
}

let demoClient: CaptureClient | null = null;

/** One in-memory inbox per page load: decisions last until the tab is reloaded. */
export function getDemoCaptureClient(): CaptureClient {
  if (!demoClient) {
    const db = new FakeDb();
    db.seed("capture_queue", demoCaptureRows(Date.now()));
    // What the capture migration's trigger does on the real table.
    db.beforeUpdate.capture_queue = (next, old) => {
      next.rev = (typeof old.rev === "number" ? old.rev : 0) + 1;
    };
    demoClient = db.client() as unknown as CaptureClient;
  }
  return demoClient;
}
