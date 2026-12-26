// Capture Hub types — shared between client and referenced by API endpoints

export type CaptureSource = 'email' | 'slack' | 'shortcut' | 'browser' | 'whatsapp' | 'in_app';

export const CAPTURE_SOURCES = ['email', 'slack', 'shortcut', 'browser', 'whatsapp', 'in_app'] as const satisfies readonly CaptureSource[];

// 'expired' needs the 20261225 capture migration: before it is applied the status
// check rejects the value, and nothing sets it because expiry also needs the
// first_shown_at column from the same migration.
export type CaptureStatus = 'pending' | 'processing' | 'ready' | 'auto_added' | 'dismissed' | 'expired';

// The triage set — statuses that mean "awaiting triage" on EVERY inbox surface
// (web Capture Inbox and the API/CLI inbox). One definition so the surfaces cannot
// drift: the API filtering on 'pending' alone while the pipeline promoted captures
// to 'ready' is exactly the bug this prevents. 'auto_added' is deliberately not
// here — those are already on the board.
export const TRIAGE_STATUSES = ['pending', 'processing', 'ready'] as const satisfies readonly CaptureStatus[];

export type SuggestionDecision = 'accepted' | 'dismissed';

// A fuzzy match found by code (never by the model). It is only ever shown: a
// suggestion marked this way is never dropped or added without her.
export type PossibleRepeat = { kind: 'card' | 'capture'; id: string };

// One suggestion inside capture_queue.parsed_cards. One capture can hold several,
// and each is accepted or dismissed by itself.
export type ParsedCaptureCard = {
  id?: string;             // Stable within the capture ("s1", "s2"). Rows written before ids existed get one by position.
  title: string;
  notes?: string;
  tags?: string[];        // Tag IDs from existing board tags
  swimlane?: 'work' | 'personal';
  suggestedColumn?: string; // Column ID
  dueDate?: string;        // ISO date
  confidence: number;      // 0.0 - 1.0
  duplicateOf?: string;    // Legacy: written by the old extractor, no longer set
  relatedTo?: string[];    // Legacy: written by the old extractor, no longer set
  parsed?: boolean;        // false = built from the raw text, the model did not write it
  notTask?: boolean;       // The model judged the text is not a task. Shown, never dropped.
  possibleRepeat?: PossibleRepeat;
  decision?: SuggestionDecision;
  decidedAt?: string;
  cardId?: string;         // The card an accepted suggestion became
  auto?: boolean;          // Accepted by the source's "Add when clear" mode, not by hand
};

export type CaptureQueueItem = {
  id: string;
  user_id: string;
  status: CaptureStatus;
  confidence: number | null;
  source: CaptureSource;
  raw_content: string;
  raw_metadata: Record<string, unknown>;
  parsed_cards: ParsedCaptureCard[] | null;
  created_at: string;
  processed_at: string | null;
  snoozed_until: string | null;
  // The three below come from the 20261225 capture migration. They are undefined
  // on a database that has not had it applied, and the code checks for that.
  first_shown_at?: string | null;
  expired_at?: string | null;
  rev?: number | null;
};

// Source display config for the UI
export const SOURCE_CONFIG: Record<CaptureSource, { label: string; borderColor: string; darkBorderColor: string; icon: string }> = {
  slack:    { label: 'Slack',    borderColor: 'border-l-emerald-500', darkBorderColor: 'dark:border-l-emerald-400', icon: '💬' },
  email:    { label: 'Email',    borderColor: 'border-l-blue-500',    darkBorderColor: 'dark:border-l-blue-400',    icon: '📧' },
  browser:  { label: 'Browser',  borderColor: 'border-l-sky-500',     darkBorderColor: 'dark:border-l-sky-400',     icon: '🌐' },
  shortcut: { label: 'Shortcut', borderColor: 'border-l-amber-500',   darkBorderColor: 'dark:border-l-amber-400',   icon: '⚡' },
  whatsapp: { label: 'WhatsApp', borderColor: 'border-l-emerald-300', darkBorderColor: 'dark:border-l-emerald-300', icon: '📱' },
  in_app:   { label: 'In-App',   borderColor: 'border-l-gray-400',    darkBorderColor: 'dark:border-l-gray-500',    icon: '📋' },
};
