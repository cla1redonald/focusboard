# Focusboard Architecture

## Overview

Focusboard is a React-based Kanban board application built with TypeScript, Vite, and Tailwind CSS. It uses a client-side architecture with optional cloud sync via Supabase.

## Directory Structure

```
src/
├── app/                    # Core application logic
│   ├── App.tsx            # Root component, authentication, state orchestration
│   ├── types.ts           # TypeScript type definitions
│   ├── constants.ts       # Default values, color palettes, icons
│   ├── state.ts           # Reducer and state management hook
│   ├── storage.ts         # localStorage persistence and migrations
│   ├── sync.ts            # Cloud sync with Supabase
│   ├── filters.ts         # Card filtering logic
│   ├── metrics.ts         # Analytics and metrics calculations
│   ├── urgency.ts         # Due date urgency calculations
│   ├── theme.ts           # Dark mode hook and theme application
│   ├── utils.ts           # Helper functions (URL validation, date utils, grouping)
│   ├── exportImport.ts    # JSON/CSV export and import
│   ├── supabase.ts        # Supabase client initialization
│   ├── useKeyboardNav.ts  # Keyboard navigation hook
│   └── useAI.ts           # AI feature API calls, command bar submit, retry key and undo
├── components/            # React components
│   ├── Board.tsx          # Main board with swimlanes and drag-drop
│   ├── Swimlane.tsx       # Work/Personal swimlane row
│   ├── Column.tsx         # Single column with cards
│   ├── CardItem.tsx       # Card display in column
│   ├── CardModal.tsx      # Card edit modal
│   ├── TopStrip.tsx       # Header with current task and stats
│   ├── FilterBar.tsx      # Search and filter controls
│   ├── SettingsPanel.tsx  # Settings modal
│   ├── MetricsDashboard.tsx # Analytics dashboard
│   ├── TimelinePanel.tsx  # Gantt-style timeline view
│   ├── FocusSuggestionPanel.tsx # AI daily focus suggestions
│   ├── WeeklyPlanPanel.tsx # Weekly planning with AI suggestions
│   ├── PomodoroTimer.tsx  # Focus timer with breaks
│   ├── WipModal.tsx       # WIP limit override dialog
│   ├── ConfettiBurst.tsx  # Celebration animation
│   ├── ErrorBoundary.tsx  # Error boundary for graceful error handling
│   ├── LoginPage.tsx      # Authentication UI
│   └── ...
├── test/                  # Test utilities and security tests
└── main.tsx              # Application entry point

api/                        # Vercel serverless functions
├── webhook/
│   └── add-card.ts        # POST /api/webhook/add-card
├── ai/                     # AI-powered features (requires ANTHROPIC_API_KEY)
│   ├── parse-card.ts      # Natural language card parsing
│   ├── suggest.ts         # Tag suggestions
│   ├── breakdown.ts       # Task breakdown into subtasks
│   ├── daily-focus.ts     # AI daily focus recommendations
│   └── weekly-plan.ts     # AI weekly scheduling suggestions
├── _lib/                   # Shared server code (not functions). The AI parts:
│   ├── models.ts          # Model ids, per-model fallback, reading the answer block
│   ├── ai-endpoint.ts     # Shell shared by the five api/ai functions
│   ├── ai-structured.ts   # One structured-output call, checked
│   ├── ai-quota.ts        # Daily AI request limit per user
│   ├── ai-errors.ts       # Fixed error messages and request ids
│   ├── agent.ts           # Command bar tool-use loop
│   ├── agent-route.ts     # POST /api/ai/agent and /api/ai/agent/undo
│   └── agent-runs.ts      # Run records: claim, journal, replay, undo

docs/                       # Documentation
├── API.md                 # Webhook API reference
└── SUPABASE.md           # Database schema and setup
```

## Data Model

### Core Types

```typescript
// Swimlane - Work vs Personal separation
type SwimlaneId = "work" | "personal";

// Card - The primary data unit
type Card = {
  id: string;
  column: ColumnId;
  swimlane: SwimlaneId;       // Work or Personal
  title: string;
  order: number;              // Position within column/swimlane
  icon?: string;
  notes?: string;
  link?: string;
  dueDate?: string;
  tags?: string[];            // Array of Tag IDs
  checklist?: ChecklistItem[];
  relations?: CardRelation[];
  blockedReason?: string;
  createdAt: string;
  updatedAt: string;
};

// Column - Kanban column definition
type Column = {
  id: string;
  title: string;
  icon: string;
  color: string;
  wipLimit: number | null;
  isTerminal: boolean;
  order: number;
};

// Tag - Colored label
type Tag = {
  id: string;
  name: string;
  color: string;
  categoryId: string;
};

// TagCategory - Tag grouping
type TagCategory = {
  id: string;
  name: string;
  order: number;
};

// ThemeMode - Light/dark preference
type ThemeMode = "light" | "dark" | "system";

// Settings - User preferences
type Settings = {
  celebrations: boolean;
  reducedMotionOverride: boolean;
  backgroundImage: string | null;
  showAgingIndicators: boolean;
  staleCardThreshold: 3 | 7 | 14;
  autoPriorityFromDueDate: boolean;
  staleBacklogThreshold: 3 | 7 | 14;
  collapsedSwimlanes: SwimlaneId[];  // Track collapsed swimlanes
  theme: ThemeMode;                   // Color theme preference
};

// UrgencyLevel - Due date proximity
type UrgencyLevel = "none" | "low" | "medium" | "high" | "critical";

// AppState - Complete application state
type AppState = {
  cards: Card[];
  columns: Column[];
  templates: CardTemplate[];
  settings: Settings;
  tagCategories: TagCategory[];
  tags: Tag[];
};
```

## State Management

### Reducer Pattern

The app uses React's `useReducer` with a custom wrapper for undo/redo support:

```
┌─────────────────────────────────────────────────────┐
│                   HistoryState                       │
├─────────────────────────────────────────────────────┤
│  past: AppState[]     (max 50 states)               │
│  present: AppState    (current state)               │
│  future: AppState[]   (redo stack)                  │
└─────────────────────────────────────────────────────┘
```

Two more fields describe this session's view of the server and are never stored: `syncSeq` (the last server change the states include) and `beforeLoad` (until a cloud load has been taken, the stored state without the user's work this session, so the load can carry that work across). See "Undo and server state" in `docs/SUPABASE.md`.

### Action Types

| Category | Actions |
|----------|---------|
| Cards | `ADD_CARD`, `ADD_CARD_WITH_DATA`, `ADD_CARD_FROM_TEMPLATE`, `UPDATE_CARD`, `DELETE_CARD`, `MOVE_CARD`, `REORDER_CARDS` |
| Archive | `ARCHIVE_CARD`, `UNARCHIVE_CARD`, `AUTO_ARCHIVE_CARDS` |
| Columns | `ADD_COLUMN`, `UPDATE_COLUMN`, `DELETE_COLUMN`, `REORDER_COLUMNS` |
| Templates | `ADD_TEMPLATE`, `UPDATE_TEMPLATE`, `DELETE_TEMPLATE` |
| Tags | `ADD_TAG`, `UPDATE_TAG`, `DELETE_TAG` |
| Tag Categories | `ADD_TAG_CATEGORY`, `UPDATE_TAG_CATEGORY`, `DELETE_TAG_CATEGORY`, `REORDER_TAG_CATEGORIES` |
| Relations | `ADD_RELATION`, `REMOVE_RELATION` |
| Swimlanes | `TOGGLE_SWIMLANE_COLLAPSE` |
| Settings | `SET_SETTINGS` |
| History | `UNDO`, `REDO` |
| Bulk | `IMPORT_STATE`, `APPLY_AUTO_PRIORITIES` |
| From the server | `LOAD_CLOUD_STATE`, `LOAD_CLOUD_CARDS`, `CLOUD_LOAD_DONE`, `APPLY_REMOTE_CARDS`, `APPLY_REMOTE_BOARD` |

### State Flow

```
User Action
    │
    ▼
dispatch({ type, payload })
    │
    ▼
┌─────────────────┐
│    Reducer      │ ─────► New AppState
└─────────────────┘
    │
    ▼
┌─────────────────┐
│  useEffect      │ ─────► localStorage.setItem()
└─────────────────┘        (and Supabase sync if enabled)
```

## Storage & Persistence

### Local Storage

Data is persisted to localStorage with versioned, user-scoped keys:

| Version | Key Pattern | Description |
|---------|-------------|-------------|
| v1 | `focusboard:v1` | Original format (legacy) |
| v2 | `focusboard:v2` | Added dynamic columns |
| v3 | `focusboard:v3` | Added tag categories and tags |
| v4 | `focusboard:v4:{userId}` | Added swimlanes, user-scoped keys |

When a user is logged in, storage keys include their user ID to ensure data isolation.
Local-only mode (no auth) uses global keys without userId suffix.

The debounced write remembers the account that queued it and writes under that
account's key, so a change of account in the same tab cannot put one board
under another's key. Metrics are stored under one unscoped key; `storage.ts`
records whose they are and swaps them when a different account signs in. See
"Local storage writes" and "Metrics" in `docs/SUPABASE.md`.

### Migration System

```typescript
loadState() {
  // Try v4 first (current)
  // Fall back to v3, migrate to v4
  // Fall back to v2, migrate through v3 to v4
  // Fall back to v1, migrate through v2, v3 to v4
  // Return default state if nothing found
}
```

### Cloud Sync (Supabase)

When Supabase is configured:

1. **Authentication** - Email/password or magic link via Supabase Auth
2. **Storage** - Cards live in the `cards` table (one row per card with an
   optimistic-lock `version`, shared with the CLI/MCP/API writers); non-card
   board state (columns, settings, tags, templates, daily plan) lives in the
   `app_state` blob (saved without a cards key); metrics in `metrics`;
   focus history in `focus_sessions`
3. **Data Isolation** - Row Level Security (RLS) ensures users only access their own data
4. **Sync Strategy** (Phase 4b) - Saves are debounced, serialized, per-card
   DIFFS against the last-seen server state: new cards insert
   (retry-idempotent upsert), changed cards update behind a per-card version
   compare-and-swap, removed cards delete behind the same guard. A CAS miss
   means an external writer (CLI/MCP/another tab) got there first — the app
   accepts THEIRS (re-fetch, reconcile) instead of clobbering. Realtime is
   split the same way: per-card INSERT/UPDATE/DELETE events from `cards`
   and `app_state` UPDATE events for non-card state. Echoes of this client's
   own writes are dropped in `sync.ts`; real external changes arrive with the
   last version this client knew the server to hold and are merged field by field (see "Undo and
   server state" in `docs/SUPABASE.md`)

```
┌──────────┐     ┌──────────┐     ┌──────────┐
│  Local   │ ◄─► │  React   │ ◄─► │ Supabase │
│ Storage  │     │  State   │     │    DB    │
│ (scoped) │     │          │     │  (RLS)   │
└──────────┘     └──────────┘     └──────────┘
```

5. **Not losing work** - A save names the account its state belongs to and is
   refused for any other. A save that fails is sent again by itself with a
   growing wait, and at once when the browser is back online. One small status
   (`SyncStatus.tsx`, bottom left) says saved, saving, offline, or could not
   save with a Retry button, and shows a standing notice while no load has
   answered. The browser asks before a tab with unsaved changes closes, and
   signing out sends what is waiting first (board and metrics) and asks if it
   could not be sent.
   When realtime reconnects, the tab comes back after a while, or the command
   bar finishes a run, the client reads the server again and merges what it
   missed (`catchUpWithCloud`). A save that follows a failed save or a dropped
   channel makes that read before it writes, so it does not write over a
   board saved on another device in the meantime. Metrics are merged with the server's copy and
   never written over it. The board is keyed by user id, so another account
   signing in gets a board of its own. Details and known limits: "Undo and
   server state" in `docs/SUPABASE.md`.

**Multi-User Architecture:**
- Each user has isolated localStorage (`focusboard:v4:{userId}`)
- Supabase RLS policies enforce `user_id = auth.uid()` on all queries
- New users start with empty state (no data leakage between users)
- Real-time subscriptions sync changes across devices

## Component Architecture

### Component Hierarchy

```
App
├── ErrorBoundary (catches React errors gracefully)
│   ├── LoginPage (if not authenticated)
│   └── (authenticated)
│       ├── Board
│       │   ├── TopStrip
│       │   │   └── PomodoroTimer
│       │   ├── FilterBar
│       │   ├── Swimlane (Work, Personal)
│       │   │   └── Column (×n)
│       │   │       └── CardItem (×n)
│       │   ├── WipModal
│       │   └── ConfettiBurst
│       ├── CardModal
│       ├── SettingsPanel
│       │   └── ExportImportPanel
│       ├── MetricsDashboard (lazy-loaded)
│       ├── TimelinePanel (lazy-loaded)
│       ├── FocusSuggestionPanel (lazy-loaded)
│       └── WeeklyPlanPanel (lazy-loaded)
```

### Props Flow

Props flow down from App, which holds:
- `state` (AppState)
- `dispatch` (reducer dispatch function)
- `metrics` (computed from state)

### Drag and Drop

Uses `@dnd-kit` library:

```
DndContext (Board.tsx)
├── useDroppable (Column.tsx) - Drop targets
└── useDraggable (CardItem.tsx) - Draggable cards
```

**Performance:** Drag-and-drop is the most render-intensive path in the application. Moving a card triggers a state update that flows through the entire component tree: `App -> Board -> Swimlane -> Column -> CardItem`. The optimizations described in the [Performance](#performance) section below were specifically designed to minimize re-renders along this path. Key points:

- `CardItem` and `Column` are wrapped in `React.memo` so only cards/columns whose props actually changed re-render
- The `MOVE_CARD` reducer preserves object references for unchanged cards, enabling `React.memo` to bail out
- Callback references passed from `Swimlane` to `Column` are stabilized with `useCallback`/`useMemo`
- Framer Motion's `layout` prop is intentionally omitted from `CardItem` to avoid GPU layout recalculation on every sibling

## Key Features Implementation

### Filtering

```typescript
filterCards(cards, filter) {
  return cards.filter(card =>
    matchesSearch(card, filter.search) &&
    matchesColumns(card, filter.columns) &&
    matchesTags(card, filter.tags) &&
    matchesDueDate(card, filter.dueDate) &&
    matchesBlocker(card, filter.hasBlocker)
  );
}
```

### WIP Limits

- Checked on card move (`MOVE_CARD` action)
- If limit exceeded, `WipModal` prompts for override reason
- Override reason stored on card

### Celebrations

- Triggered when card moves to terminal column
- Uses `ConfettiBurst` component with canvas animation
- Respects `prefers-reduced-motion` and settings

### Keyboard Navigation

- Implemented in `useKeyboardNav` hook
- Tracks focused column and card index
- Arrow keys navigate, Enter opens, Delete removes
- The keys act only on the card that is highlighted. The highlight is drawn
  in the Work lane, so the hook walks that lane's cards only (`highlightedSwimlane`);
  it used to walk Work then Personal and could delete a Personal card with
  nothing highlighted.
- While a dialog or a full-screen panel is open (`role="dialog"`,
  `aria-modal`, or a `fixed inset-0` layer that takes clicks) the keys do
  nothing: the highlighted card is underneath and out of sight.
- Known limit: the hook cannot see that the Work lane is collapsed. That is
  the Board's knowledge and is left for the redesign.

### Card editor

- `CardModal` keeps a draft of the card. If the card changes underneath it
  (a save elsewhere, an agent's edit), the draft is merged with the change
  the way the reducer merges (`mergeRemoteChange`): what was typed here wins,
  every other field takes the new value, and a notice names the fields where
  saving will replace the other change.
- Clicking the backdrop or the X, or pressing Escape, with unsaved changes does
  not close the editor: a notice asks to save, or to discard with its own
  button (Cancel in the footer discards too). Archive and Complete do the same
  check. Escape is left to whatever is inside or on top first (a drag, the
  command palette).
- The dialog takes the focus when it opens and gives it back when it closes.
- If the card is deleted or archived elsewhere while it is open, the editor
  says so and keeps the draft.
- Attachments are added with a functional update, so two files uploaded at
  once are both kept, and typing during an upload is kept too. Removing an
  attachment deletes the stored file only when the card is saved; Cancel
  leaves it in place.

### Toast undo

- Every action dispatched through `useAppState` gets a number
  (`src/app/undoStep.ts`). A toast remembers the number of the step it was
  shown for, and its Undo button is there only while that step is the one a
  press of undo would take back. After any other step (or an undo or redo)
  the button goes, and a stale reference to its action does nothing. Remote
  changes are not steps and do not take the button away.

### Backup and restore

- A JSON export restores exactly what was exported: every card field
  (swimlane, links, attachments, background image, checklist, relations and
  the rest) and every board field (the daily plan included).
  `exportImport.test.ts` holds one fixture with every field set, typed so
  that adding a field to `Card` or `AppState` fails the build until the
  round trip covers it.

### Timeline View

- Gantt-style SVG chart in `TimelinePanel.tsx`
- Groups cards by Column, Urgency, or Flat view
- Date range options: Week, Month, Quarter
- Shows creation date to due date as horizontal bars
- Color-coded by urgency level

### Smart Urgency

- Calculated in `urgency.ts` based on due date proximity
- A completed card is never late. A card that was completed and then moved
  back out is treated as open again: moving it clears `completedAt`, and for
  cards moved by an older build or through the API, `wasReopened` reads the
  column history (any move recorded after the one that completed the card)
- Levels: `critical` (overdue), `high` (≤3 days), `medium` (≤7 days), `low` (≤14 days)
- Visual indicators shown on cards via `CardItem.tsx`
- Optional auto-priority: automatically tags cards based on urgency

### Stale Backlog Detection

- Cards in backlog without due dates tracked for staleness
- Configurable threshold (3, 7, or 14 days since last update)
- Warning indicator shown on stale cards

### Smart Card Creation

- `suggestEmojiForTitle()` in `utils.ts` maps keywords to emojis
- `suggestTagsForTitle()` auto-assigns tags based on title keywords
- Applied automatically in `ADD_CARD` reducer action
- Examples: "Fix bug" → 🐛 + bug tag, "Meeting" → 📞, "Deploy" → 🚀

### Swimlanes

- Two fixed swimlanes: Work (💼) and Personal (🏠)
- Cards grouped by swimlane, then by column
- Each swimlane is independently collapsible
- Drag-and-drop between swimlanes supported

### Styles

- Tailwind v4, set up in `src/index.css`
- It reads class names only from the app's own `.ts` and `.tsx` files in `src`. Tests, docs and the rest of the repo are left out, so text in them never becomes live CSS
- A class used anywhere else, such as `index.html`, needs its own `@source` line there

### Dark Mode

- Three theme modes: Light, Dark, System (follows OS preference)
- Implemented via Tailwind's `darkMode: "class"` strategy
- Theme applied via `useTheme` hook in `theme.ts`
- CSS variables in `index.css` define dark color palette
- FOUC prevention: inline script in `index.html` applies theme before render
- Respects `prefers-reduced-motion` for color transitions
- Persisted in Settings and synced with Supabase

### AI Features

Requires `ANTHROPIC_API_KEY`. Everything goes through the Anthropic Messages API with `@anthropic-ai/sdk` 1.x. Model ids live in one place, `api/_lib/models.ts`.

| Feature | API Route | Model | Description |
|---------|-----------|-------|-------------|
| Natural Language Cards | `/api/ai/parse-card` | Haiku 5.5 | Parses "urgent bug fix by friday" into title, tags, due date |
| Tag Suggestions | `/api/ai/suggest` | Haiku 5.5 | Suggests up to 3 existing tags for a title |
| Daily Focus | `/api/ai/daily-focus` | Haiku 5.5 | Recommends up to 5 tasks based on due dates and priorities |
| Weekly Planning | `/api/ai/weekly-plan` | Haiku 5.5 | Suggests due dates across 7 days |
| Task Breakdown | `/api/ai/breakdown` | Haiku 5.5 | Generates subtasks for complex cards |
| Command bar | `/api/ai/agent`, `/api/ai/agent/undo` | Sonnet 5.6 | Carries out a typed instruction on the board, with one Undo |
| Capture extraction | `/api/capture/process` | Haiku 4.5 | Turns captured text into card drafts |

```
┌─────────────┐     ┌──────────────────────┐     ┌──────────────┐
│  Frontend   │────▶│  Vercel API          │────▶│  Claude      │
│  useAI.ts   │     │  /api/ai/*           │     │  Messages API│
└─────────────┘     │  daily limit, checks │     └──────────────┘
                    └──────────────────────┘
```

**Single-shot endpoints.** The five `api/ai/*` functions share one shell (`api/_lib/ai-endpoint.ts`): session check, body size limit, daily limit, one model call, fixed error messages. The call asks for structured output against a JSON schema (`output_config.format`), reads the answer from the last text block of a reply that finished normally, and then checks it against the request, so an id, tag, column or date the request did not contain is dropped. A refusal, a cut-off reply or an empty one becomes a clear error (422 or 502), never a 500 and never a made-up answer. Each screen that calls one of them shows the server's sentence when it fails (`useAI` returns `error`, `errorStatus` and `lastError()`), and the two panels send one request at a time.

**Command bar.** `api/_lib/agent.ts` runs a tool-use loop on Sonnet 5.6. Its changes go through the same card routes as every other writer, with the caller's own credentials, and happen at once: there is no confirmation step. Three things make that safe to leave on:

- *Retries.* The browser sends an `Idempotency-Key` with each submission and reuses it only when it never got an answer. The server claims the key before doing anything, so a second request with the same key gets the first run's stored reply, or a 409 while it is still running. It never starts a second run.
- *Write-ahead journal.* The run records each change, with the fields it is about to replace, before making it. The record is only accepted while the run still holds its claim, so a run that was taken for dead cannot start another change. A change it had already started could still land; it is recorded as not confirmed, and Undo reports it instead of claiming to have put it back. If the server fails part way, the reply is built from this journal, so changes already made are still listed with the run id. A claim the run store answers in a shape the server does not recognise is refused, not run from memory.
- *Undo.* `POST /api/ai/agent/undo` takes only the run id and works from the journal. Each card is written back at the version the run left, so a card changed since is skipped and reported. Added cards are archived, not deleted. If a write fails, the result says so (`retryable`), nothing is stored as final, and Undo can be pressed again: a card that is already as it was before the run counts as put back, so only the rest is written. Each undo holds a token for its claim, and only the holder can store the result or let go. An undo that went quiet and was taken over cannot close the one that replaced it.

The fixed part of the agent's request (tool definitions and system prompt) is marked for prompt caching. The date is in a second, unmarked system block so it does not break the cache.

**Daily limit.** Each request to the five `api/ai/*` endpoints and each command bar run counts once against `AI_DAILY_CALL_LIMIT` (default 100 per user per UTC day; `0` switches those features off). Over the limit, those routes answer 429 with a plain sentence the UI shows. A command bar submission that was refused is not stored against its `Idempotency-Key`, so the same submission runs once the limit allows. The count is kept in Postgres (`fb_ai_consume`), and in memory per instance if that function is not there or the database cannot be reached. An instance that has heard from the database carries on from its last count, and once the database answers again it goes on counting the calls it let through in between.

**Not covered by the daily limit.** Capture extraction (`POST /api/capture/process`, which also calls the model) is not counted and `0` does not stop it. Its only limit is the capture rate limit of 30 captures per user per 60 seconds. The daily limit is therefore a guard on interactive use, not a cap on total model spend. Counting capture belongs in `api/_lib/capture-extract.ts` and is listed as a follow-up.

**Errors.** A failed AI call returns a fixed sentence and a request id. The real error goes to the server log under that id.

**Model resilience.** If Anthropic answers 404 `not_found_error` for a model id, `createMessageHealing` retries the call once on that model's fallback (`MODEL_FALLBACK` in `models.ts`) and logs `[model-heal]`. `scripts/check-models.mts` pings every id in `MODELS` and fails when one has been retired; `.github/workflows/model-liveness.yml` runs it on a schedule.

**Untrusted text.** Card text can come from a captured email. The agent labels tool results as untrusted data and withholds notes unless asked for them; the single-shot prompts wrap user text in tags and tell the model to treat it as data. See `docs/API.md` for the detail and its limits.

### Pomodoro Timer

- 25-minute focus sessions with 5/15 minute breaks
- Visual progress ring with countdown display
- Tracks completed pomodoros and total focus time
- Sound notification when timer completes
- Compact view in TopStrip, expands on click
- Stats persisted to localStorage

### Capture

Text arriving from outside the app (email, the Slack shortcut, Shortcuts, the
browser, WhatsApp, the CLI and MCP) goes into the `capture_queue` table and is
reviewed in the Capture Inbox. Nothing becomes a card unless she adds it, or
she has set that source to Add when clear.

```
 POST /api/capture ─┐
 Slack shortcut ────┼─▶ intake ──▶ capture_queue ──▶ process ──▶ Capture Inbox ──▶ card
 add-card webhook ──┘   (mode,       (one row per     (model,      (one decision     (only when
 batch (CLI / MCP)       ignore       capture)         schema       per suggestion)    accepted)
                         list,                         check,
                         exact                         repeat
                         repeat)                       labels)
```

| File | Role |
|------|------|
| `src/app/captureRules.ts` | Pure rules shared by the API and the web app: modes, the ignore list, suggestion ids and decisions, possible repeats, what is protected, expiry, digest grouping, the inbox count |
| `src/app/captureTypes.ts` | Types and the list of sources and statuses |
| `api/_lib/capture-intake.ts` | The one place that decides what a new capture becomes (`prepareCapture`), plus settings load, exact-repeat keys, the metadata size limit (checked on what was sent, before secrets are removed, and again after), repeat labels and the expiry sweep |
| `api/_lib/capture-extract.ts` | The model request (no board content, captured text and subject fenced as data, structured output), the calendar of dated weekdays in the prompt, the server-side schema check and the weekday check on due dates |
| `api/_lib/capture-trigger.ts` | The hand-off of a stored capture to `api/capture/process`: one retry when the call fails or answers with an error, and the test for a capture left unread long enough that a repeat should hand it over again |
| `api/capture/process.ts` | Claims a capture, asks the model, labels repeats, and adds clear suggestions when both the caller and her setting allow it |
| `src/app/useCaptureQueue.ts` | Loads the inbox, keeps the true count, writes each decision with a revision guard, marks items shown, expires and restores |
| `src/components/CaptureInbox.tsx` | The inbox: per-suggestion Add, Edit and Dismiss, origin, possible-repeat labels, digest entries, Added for you, Expired |
| `src/components/CaptureSettingsSection.tsx` | Settings: mode per source, the ignore list, the retention period |
| `src/app/captureIgnore.ts` | "Ignore things like this": adds the rule, dismisses what is waiting from that sender or channel, and offers an Undo that reverses both |
| `src/app/memoryDb.ts`, `src/app/demoCaptures.ts` | An in-memory stand-in for the database, used by the tests and by demo mode, and the sample captures demo mode shows. Tests can hold or interleave one operation (`hold`, `beforeNext`) to reproduce races |

**Design points:**

1. **Review by default.** Her settings (`settings.capture` in the board settings) hold a mode per source: Off, Review, Digest or Add when clear. A missing or unreadable setting means Review. The server reads the setting itself; a caller cannot ask for a mode.
2. **Two keys for adding.** A card is added without her only when her mode for the source is Add when clear and the caller is allowed to (`allow_auto_add`, never true for PAT or OAuth callers, and true for the Slack shortcut only when the request carries the owner's Slack member and workspace IDs). Each suggestion is judged by itself.
3. **One decision per suggestion.** `parsed_cards` holds the suggestions; each gets a `decision` when she accepts or dismisses it. The capture closes when all are decided.
4. **Accepting cannot double-add.** The card id is `cap_<capture id>_<suggestion id>`, in the processor and in the web app, and the reducer ignores an `ADD_CARD_WITH_DATA` whose id already exists.
5. **Two devices.** Every inbox write carries the row's `rev`; a write against a stale `rev` matches nothing, and the hook re-reads and tries again. An accept wins over a dismiss made at the same time on another device, because the card already exists.
6. **Expiry is recoverable and starts when she saw it.** `first_shown_at` is set by the web inbox when an item is on screen. Expired rows stay in the table with the status `expired`.
7. **Nothing expires on a guess.** The web app expires nothing until a cloud load has been taken (`cloudLoaded` from `useAppState`, passed to `useCaptureQueue` as `settingsReady`). That is a full board, cards with no board row, or an empty account: in the last two the server holds no settings, so this device's are the ones that get saved. A load that fails does not count, and the flag stays false until a retry is answered. The server sweep is skipped when her settings could not be read (`readCaptureSettings` returns `null`). A stored retention value that cannot be read means keep. Intake still falls back to Review when settings cannot be read, which is the safe side there.
8. **Skipped captures do not block a re-send.** A capture stored out of sight (source Off, or ignored) does not hold the source's message id, so the same message sent after the setting changes is taken.
9. **Capture only ever adds.** No capture path updates, moves, completes or archives an existing card.
10. **Works before its migration.** Missing `first_shown_at`, `expired_at` or `rev` columns switch off expiry and the revision guard and nothing else.

See [docs/CAPTURE.md](docs/CAPTURE.md) for how it behaves and [docs/API.md](docs/API.md) for the routes.

## Performance

### General Strategies

1. **Code Splitting** - Heavy panels (Metrics, Timeline, Focus, Weekly, Archive) are lazy-loaded with `React.lazy()` and `Suspense` to reduce initial bundle size
2. **Memoization** - Key components use `React.memo`; expensive derivations use `useMemo`
3. **Virtualization** - Not currently implemented (suitable for <1000 cards)
4. **State Updates** - Immutable updates via spread operators; unchanged objects returned by reference
5. **Storage Writes** - Debounced/throttled via useEffect dependencies

### Drag-and-Drop Render Optimizations

Drag-and-drop is the most render-sensitive code path. Moving a card dispatches `MOVE_CARD`, which updates state and re-renders the board. Without care, every card on the board re-renders even if only one card moved. The following optimizations minimize this:

#### 1. Component Memoization (`CardItem.tsx`, `Column.tsx`)

Both `CardItem` and `Column` are wrapped in `React.memo`:

```typescript
// CardItem.tsx
export const CardItem = React.memo(function CardItem({ card, ... }) { ... });

// Column.tsx
export const Column = React.memo(function Column({ id, cards, ... }) { ... });
```

`React.memo` performs a shallow comparison of props. If a card's object reference has not changed, the component skips re-rendering entirely. This is why reference stability in the reducer matters (see below).

#### 2. Reference-Preserving Reducer (`state.ts` -- `MOVE_CARD`)

The `MOVE_CARD` reducer uses a single-pass `.map()` that returns unchanged card objects by reference:

```typescript
case "MOVE_CARD": {
  const newCards = state.cards.map((c) => {
    if (c.id === action.id) {
      return { ...c, column: action.to, order: 0, ... }; // New object for moved card
    }
    if (c.column === action.to && ...) {
      return { ...c, order: (c.order ?? 0) + 1 };        // New object for shifted siblings
    }
    return c; // Same reference -- React.memo skips re-render
  });
  return { ...state, cards: newCards };
}
```

Cards in unaffected columns are returned as the same object reference (`return c`). When `React.memo` compares `prevProps.card === nextProps.card`, the check succeeds and the component bails out. This means moving a card between two columns only re-renders cards in those two columns, not the entire board.

**Previous implementation** used a two-pass approach (remove from source, insert at destination) that created new object references for every card in both columns. The single-pass approach reduces unnecessary allocations and enables downstream memo bailouts.

#### 3. Stable Callback References (`Swimlane.tsx`)

`Swimlane` creates wrapper callbacks for `onAdd` and `onAIAdd` that bind the swimlane ID. Without memoization, these would be new function references on every render, defeating `Column`'s `React.memo`:

```typescript
// Swimlane.tsx
const handleAdd = React.useCallback(
  (colId: ColumnId, cardTitle: string) => onAdd(colId, cardTitle, swimlaneId),
  [onAdd, swimlaneId]
);
const handleAIAdd = React.useMemo(
  () => onAIAdd ? (colId: ColumnId, input: string) => onAIAdd(colId, input, swimlaneId) : undefined,
  [onAIAdd, swimlaneId]
);
```

`handleAdd` uses `useCallback` for a stable reference. `handleAIAdd` uses `useMemo` because it may be `undefined` (AI features are optional), and `useCallback` cannot return `undefined`.

#### 4. Framer Motion Layout Prop Removed (`CardItem.tsx`)

Framer Motion's `layout` prop triggers GPU layout recalculation on every sibling card whenever any card in the same `AnimatePresence` group changes position. During drag-and-drop, this caused visible jank as every card in the column re-measured its layout. The `layout` prop was removed from `CardItem`'s `<motion.div>`, and `AnimatePresence` in `Column.tsx` was changed from `mode="popLayout"` to the default mode. Cards still animate on enter/exit via `initial`/`animate`/`exit` props, but sibling cards no longer trigger expensive layout recalculations.

#### 5. Metrics Completion Tracking (`App.tsx`)

The `useEffect` that detects newly completed cards (moved to a terminal column) previously used an O(n^2) pattern:

```typescript
// Before: O(n^2) -- prevCards.find() inside a loop over state.cards
for (const card of state.cards) {
  const prevCard = prevCards.find((c) => c.id === card.id);
  ...
}
```

This was replaced with an O(n) Map-based lookup:

```typescript
// After: O(n) -- build Map once, look up by ID
const prevCardMap = new Map(prevCards.map((c) => [c.id, c]));
for (const card of state.cards) {
  const prevCard = prevCardMap.get(card.id);
  ...
}
```

For boards with hundreds of cards, this eliminates a meaningful amount of per-render work.

### Optimization Summary

| File | Optimization | Effect |
|------|-------------|--------|
| `CardItem.tsx` | `React.memo` wrapper; removed Framer Motion `layout` prop | Cards skip re-render when their props are unchanged; no GPU layout recalc on siblings |
| `Column.tsx` | `React.memo` wrapper; `AnimatePresence` default mode | Columns skip re-render when their cards array reference is stable |
| `Swimlane.tsx` | `useCallback` for `handleAdd`; `useMemo` for `handleAIAdd` | Stable callback references prevent `Column` memo invalidation |
| `state.ts` | Single-pass `MOVE_CARD` preserving object references | Unchanged cards keep the same identity, enabling memo bailouts |
| `App.tsx` | Map-based lookup for completion tracking | O(n) instead of O(n^2) per state change |

## Security

- No sensitive data stored (except optional Supabase credentials in env)
- XSS protection via React's default escaping
- **URL sanitization** - Card links are validated with `isSafeUrl()` to block `javascript:`, `data:`, and other dangerous protocols
- localStorage data is user-scoped when authenticated
- Supabase RLS policies enforce complete user data isolation
- User ID set synchronously before state initialization (prevents race conditions)

## Error Handling

- **ErrorBoundary** component wraps the entire app and individual lazy-loaded panels
- Catches React rendering errors gracefully instead of crashing the entire app
- Displays user-friendly error message with "Try Again" recovery option
- Errors are logged to console for debugging (could be extended to error tracking services)

## Webhook API

The `/api/webhook/add-card` endpoint lets external tools send a line of text to FocusBoard. It follows her capture mode for the Shortcut source: by default the text goes to the Capture Inbox for review, and it is added to the board directly only when that source is set to Add when clear (the flow drawn below).

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│  External Tool  │────▶│  Vercel API     │────▶│    Supabase     │
│  (Shortcuts,    │     │  /api/webhook/  │     │   app_state     │
│   Zapier, etc)  │     │  add-card       │     │                 │
└─────────────────┘     └─────────────────┘     └─────────────────┘
                                                        │
                                                        ▼ (real-time)
                                                ┌─────────────────┐
                                                │   Focusboard    │
                                                │   (auto-sync)   │
                                                └─────────────────┘
```

**Key Design Decisions:**

1. **Self-contained functions** - API routes inline all types to avoid bundling issues with Vercel
2. **Service role key** - Webhook uses service role to bypass RLS for server-side writes
3. **Shared secret auth** - Simple authentication suitable for personal use
4. **Real-time sync** - Cards added via webhook appear in app via Supabase subscriptions

See [docs/API.md](docs/API.md) for full API documentation.

## Strengths

| Strength | Why It Matters |
|----------|----------------|
| **Offline-first** | Works without internet. localStorage is instant, Supabase syncs in background. |
| **Simple state management** | Single `useReducer` with undo/redo. Easy to understand, debug, and extend. |
| **Type safety** | Full TypeScript coverage catches bugs at compile time, not runtime. |
| **Zero backend code** | Supabase handles auth, DB, and real-time. Vercel hosts static files. No servers to maintain. |
| **Migration system** | Storage versions (v1→v4) let you evolve the data model without breaking existing users. |
| **User isolation** | RLS + scoped localStorage = bulletproof multi-user separation. |
| **Fast builds** | Vite is 10-100x faster than Webpack. Sub-second hot reload. |
| **Portable data** | JSON/CSV export means users own their data. No lock-in. |
| **High test coverage** | 357 tests = confidence to refactor and add features. |
| **Low cost** | Supabase free tier + Vercel free tier = $0/month for small scale. |

## Limitations

| Limitation | Impact | Potential Fix |
|------------|--------|---------------|
| **Same-field conflicts** | Two writers changing the same field of a card: the server's value wins. Different fields are merged | Implement CRDT or operational transforms |
| **Board settings saved as one blob** | Cards save one row at a time, but columns, settings and tags save together, so two devices changing them at once can overwrite each other until the next save merges them | Split the blob into rows |
| **No virtualization** | 1000+ cards will slow down rendering | Add `react-window` or `@tanstack/virtual` |
| **Fixed swimlanes** | Only Work/Personal, can't add custom | Make swimlanes dynamic like columns |
| **No real-time collaboration** | Can't see other users editing live | Add Supabase Realtime presence |
| **localStorage limits** | ~5MB per origin | Compress state or move more to Supabase |
| **Single-tenant webhook** | Webhook adds cards for one hardcoded user | Add user identification to webhook |
| **Undo history in memory** | Refresh = lose undo stack | Persist history to localStorage |

## Scale Limits

```
Current architecture works well for:
├── Users: 1-100 (Supabase free tier)
├── Cards per user: <1,000 (no virtualization)
├── State size: <5MB (localStorage limit)
└── Concurrent editors: 1 per board (no collaboration)

Would need changes for:
├── Users: 1,000+ → Supabase paid tier
├── Cards: 10,000+ → Virtualization + pagination
├── Real-time collab → Presence + conflict resolution
└── Mobile → Native app or better PWA
```

## Architecture Trade-offs

| Choice | Alternative | Trade-off |
|--------|-------------|-----------|
| Client-side state | Server-side | Faster UX, but sync complexity |
| One blob for board settings | A row per setting | Simpler code, but whole-blob overwrites (cards are already saved per row) |
| localStorage first | Cloud first | Works offline, but potential conflicts |
| useReducer | Redux/Zustand | Less boilerplate, but no middleware |
| Tailwind | CSS Modules | Faster styling, but larger HTML |
| Supabase | Firebase/AWS | Better DX + SQL, but smaller ecosystem |
