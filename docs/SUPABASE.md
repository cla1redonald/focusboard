# Supabase Setup

This document covers the Supabase configuration for Focusboard, including database schema, RLS policies, and environment setup.

## Overview

Supabase provides:
- **Authentication** - Email/password and magic link login
- **Database** - PostgreSQL for storing user state, cards, captures, focus sessions, tokens, and OAuth state
- **Real-time** - Live sync between devices (publication includes `app_state`, `cards`, and `capture_queue`)

### Schema at a glance

| Table | Purpose | Source |
|-------|---------|--------|
| `app_state` | Per-user board blob: columns, settings, tags, daily plan (cards array **removed**) | Pre-migrations (see Complete SQL Setup) |
| `metrics` | Per-user analytics blob (focus history **extracted** to `focus_sessions`) | Pre-migrations (see Complete SQL Setup) |
| `cards` | Per-card rows — **sole source of truth for cards** | `20260609230000_cards_mirror.sql`, `20260610100000_web_row_writes.sql`, `20260610130000_retire_blob_cards.sql` |
| `capture_queue` | Universal task ingestion queue for the Capture Hub | `20260207170000_capture_queue.sql` (+ later) |
| `focus_sessions` | Append-only focus session events; one active per user | `20260609220000_focus_sessions.sql` |
| `api_tokens` | Hashed personal access tokens for CLI/MCP (service-role RLS) | `20260609090000_api_tokens.sql`, `20260926120000_api_tokens_service_role_only.sql` |
| `mcp_confirmations` | Pending MCP write proposals, and undo records for applied MCP writes | `20260612090000_mcp_confirmations.sql` |
| `oauth_clients` / `oauth_codes` / `oauth_tokens` / `oauth_login_attempts` | OAuth 2.1 (DCR + PKCE) stub for single-principal MCP auth | `20260612120000_oauth_stub.sql` |
| `ai_usage` | AI requests made per user per UTC day, for the daily limit (service-role only) | `20261225120000_ai_usage_and_agent_runs.sql` |
| `agent_runs` | One row per command bar submission: its journal and the reply sent, for safe retries and Undo (service-role only) | `20261225120000_ai_usage_and_agent_runs.sql` |

**RPC functions:** `fb_add_card`, `fb_mutate_card` (atomic card writes, see [Card Mutation Functions](#card-mutation-functions)); `fb_ai_consume` and the seven `fb_agent_run_*` functions (see [`ai_usage` and `agent_runs`](#ai_usage-and-agent_runs)).

> **Migration note:** `app_state` and `metrics` predate the `supabase/migrations/` directory and have no migration file: they are defined in [Complete SQL Setup](#complete-sql-setup). Every other table is defined by a migration; the SQL below is verified against those files. Some migrations (`mcp_confirmations`, `oauth_stub`, `ai_usage_and_agent_runs`) are **not applied by CI** and are applied manually per the migration policy in HANDOFF.md.

## Database Schema

### Tables

#### `app_state`

Stores per-user board state: columns, settings, tags, templates, and the daily plan.

> **Cards no longer live here.** The blob's `cards` array was projected to the `cards` table (Phase 4a) and then **stripped entirely** by `20260610130000_retire_blob_cards.sql`. The `cards` table is now the sole source of truth for cards. Readers (web + API) take cards from rows; `app_state` carries only non-card board state.

```sql
CREATE TABLE app_state (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  state JSONB NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
```

| Column | Type | Description |
|--------|------|-------------|
| `user_id` | UUID | Primary key, references auth.users |
| `state` | JSONB | Board state (columns, settings, tags, templates, daily plan) — **no `cards` array** |
| `updated_at` | TIMESTAMPTZ | Last modification timestamp |

#### `metrics`

Stores analytics data for each user.

> **Focus history no longer lives here.** Focus sessions were extracted out of `metrics.focusSessions` into the `focus_sessions` table (Phase 3, `20260609220000_focus_sessions.sql`), which backfilled completed sessions from this blob. New session writes go to `focus_sessions`, not the blob.

```sql
CREATE TABLE metrics (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  metrics JSONB NOT NULL DEFAULT '{}',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
```

| Column | Type | Description |
|--------|------|-------------|
| `user_id` | UUID | Primary key, references auth.users |
| `metrics` | JSONB | MetricsState object (focus history extracted to `focus_sessions`) |
| `updated_at` | TIMESTAMPTZ | Last modification timestamp |

#### `cards`

Per-card rows. **The sole source of truth for cards.** The web client and the API/CLI/MCP both write here directly. Generated columns surface common query keys (`column_id`, `archived`) without re-parsing `card_json`, and `version` powers per-card optimistic locking.

```sql
CREATE TABLE cards (
  user_id    UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  id         TEXT NOT NULL,
  card_json  JSONB NOT NULL,
  column_id  TEXT GENERATED ALWAYS AS (card_json->>'column') STORED,
  archived   BOOLEAN GENERATED ALWAYS AS ((card_json ? 'archivedAt')) STORED,
  version    BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX cards_user_column_idx ON cards (user_id, column_id);
```

| Column | Type | Description |
|--------|------|-------------|
| `user_id` | UUID | References auth.users; part of composite PK |
| `id` | TEXT | Card id (matches the `id` inside `card_json`); part of composite PK |
| `card_json` | JSONB | The full card object (see [Card Structure](#card-structure)) |
| `column_id` | TEXT | **Generated/stored** from `card_json->>'column'` |
| `archived` | BOOLEAN | **Generated/stored** — true when `card_json` has an `archivedAt` key |
| `version` | BIGINT | Per-card optimistic-lock counter, starts at 1, bumped on every write |
| `updated_at` | TIMESTAMPTZ | Last write timestamp |

Composite primary key is `(user_id, id)`. Replica identity stays at the default (the primary key), so realtime DELETE events carry `(user_id, id)` in their old record — exactly what the web's delete handler needs.

**History:** introduced in `20260609230000_cards_mirror.sql` as a trigger-maintained mirror of the blob's cards. `20260610100000_web_row_writes.sql` made the mutation functions write rows directly and made the trigger conditional. `20260610130000_retire_blob_cards.sql` **dropped the trigger and the `sync_cards_from_app_state` function**, and stripped the cards array from `app_state` — so card rows are now authoritative, not trigger-synced.

#### `capture_queue`

Queue for the Capture Hub feature. Incoming tasks from external channels land here for AI processing before being added to the board.

```sql
CREATE TABLE capture_queue (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'processing', 'ready', 'auto_added', 'dismissed', 'expired')),
  confidence      FLOAT,
  source          TEXT NOT NULL
                  CHECK (source IN ('email', 'slack', 'shortcut', 'browser', 'whatsapp', 'in_app')),
  raw_content     TEXT NOT NULL,
  raw_metadata    JSONB DEFAULT '{}',
  parsed_cards    JSONB,
  snoozed_until   TIMESTAMPTZ,
  idempotency_key TEXT,
  created_at      TIMESTAMPTZ DEFAULT now(),
  processed_at    TIMESTAMPTZ,
  first_shown_at  TIMESTAMPTZ,
  expired_at      TIMESTAMPTZ,
  rev             INTEGER NOT NULL DEFAULT 0
);
```

| Column | Type | Description |
|--------|------|-------------|
| `id` | UUID | Primary key, auto-generated |
| `user_id` | UUID | References auth.users |
| `status` | TEXT | Lifecycle state: `pending` > `processing` > `ready`, then `auto_added`, `dismissed` or `expired` |
| `confidence` | FLOAT | Lowest suggestion confidence (0.0--1.0), set after processing. Kept for older clients; nothing is decided on it |
| `source` | TEXT | Intake channel identifier |
| `raw_content` | TEXT | Original captured text (max 10,000 chars) |
| `raw_metadata` | JSONB | Source-specific context (channel name, URL, sender, etc.) |
| `raw_metadata` (server keys) | JSONB | Keys starting `fb_` are set by the server only and stripped from caller metadata: `fb_mode: "digest"`, `fb_skip: "source_off" \| "ignored"`, `fb_rule` (the ignore rule that matched), `fb_redacted` (how many secret-looking strings were removed), `fb_may_add: true` (queued by a caller that may have a card added without review: a signed-in session, the webhook secret, or the owner using the Slack shortcut. A queued row without it is review only) |
| `parsed_cards` | JSONB | Array of suggestions. Each has an `id` (`s1`, `s2`, ...), a `title`, and optionally `notes`, `dueDate`, `swimlane`, `parsed`, `notTask`, `possibleRepeat`, and once decided `decision` (`accepted` or `dismissed`), `decidedAt`, `cardId`, `auto` |
| `snoozed_until` | TIMESTAMPTZ | Optional user snooze expiry; hidden from Capture Inbox until this time |
| `idempotency_key` | TEXT | Optional dedup key; a CLI/MCP retry with the same key must not double-insert |
| `created_at` | TIMESTAMPTZ | Row creation timestamp |
| `processed_at` | TIMESTAMPTZ | When AI processing completed. While a row is `processing` it holds the time the row was claimed, which is how a claim left behind by a run that died is recognised (taken over after 15 minutes) |
| `first_shown_at` | TIMESTAMPTZ | When the item was first on screen in the web inbox. The expiry clock starts here. `NULL` means not shown yet |
| `expired_at` | TIMESTAMPTZ | When the item was moved to `expired`. Cleared when it is restored |
| `rev` | INTEGER | Goes up by one on every update (trigger `capture_queue_bump_rev`). The web inbox writes with `rev = <the value it read>` so two devices cannot overwrite each other's decisions |

**Status lifecycle:**

| Status | Meaning |
|--------|---------|
| `pending` | Just captured, waiting for AI processing |
| `processing` | AI pipeline is currently running |
| `ready` | In the Capture Inbox, waiting for a decision on each suggestion |
| `auto_added` | Closed, with at least one suggestion added for the owner (the source is set to Add when clear and that suggestion was clear). Either every suggestion was added, or she decided the rest herself. The web inbox lists these under "Added for you" |
| `dismissed` | Closed: every suggestion has been accepted or dismissed, or the capture was dismissed whole, or it arrived from a source that is Off or on the ignore list (`raw_metadata.fb_skip` says which) |
| `expired` | Shown to the owner and left unreviewed past the retention period. Kept, and can be restored to `ready` from the inbox |

Snoozing keeps the item in its current lifecycle state and sets `snoozed_until`; the client hides the item until the timestamp has passed.

**Indexes:**

```sql
-- Primary query path
CREATE INDEX idx_capture_queue_user_status
  ON capture_queue(user_id, status, created_at DESC);

-- Snooze lookups
CREATE INDEX idx_capture_queue_user_snoozed_until
  ON capture_queue(user_id, snoozed_until);

-- Idempotency: a retry with the same key must not double-insert (partial unique)
CREATE UNIQUE INDEX capture_queue_idem_idx
  ON capture_queue(user_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- Expiry sweep: only rows that have been shown can expire
CREATE INDEX idx_capture_queue_user_first_shown
  ON capture_queue(user_id, first_shown_at)
  WHERE first_shown_at IS NOT NULL;
```

**Trigger:** `capture_queue_bump_rev` (`BEFORE UPDATE`, function `public.capture_queue_bump_rev()`) sets `rev` to the old value plus one on every update, whoever makes it. A client cannot set `rev` itself.

**Exact repeats** use the existing `capture_queue_idem_idx`: a capture that carries a source id is stored with `idempotency_key = 'src:' || sha256(source || ':' || source id)`, so a second insert of the same message fails on the unique index and is reported back as a duplicate.

**Migration files:** `20260207170000_capture_queue.sql`, `20260207180000_drop_service_role_policy.sql`, `20260608121500_capture_queue_snoozed_until.sql`, `20260609090000_api_tokens.sql` (which adds the `idempotency_key` column + `capture_queue_idem_idx`), and `20261225090000_capture_review.sql` (which adds `first_shown_at`, `expired_at`, `rev`, the `expired` status, the `capture_queue_bump_rev` trigger and `idx_capture_queue_user_first_shown`).

**Before `20261225090000_capture_review.sql` is applied** the server and the web app still work: they notice the missing columns and skip expiry, the first-shown time and the `rev` guard. Nothing expires until it is applied.

#### `focus_sessions`

Append-only, event-shaped focus session log. Replaced the focus history that used to live in the `metrics.focusSessions` blob — inserts are append-only, stop is a single-row update, and an active session is simply a row with `ended_at IS NULL`. This gives the CLI/MCP a **persisted in-progress session**, which the web blob never had.

```sql
CREATE TABLE focus_sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  card_id         TEXT,
  card_title      TEXT,
  planned_minutes INT NOT NULL DEFAULT 25 CHECK (planned_minutes BETWEEN 1 AND 480),
  started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at        TIMESTAMPTZ,
  outcome         TEXT CHECK (outcome IN ('progressed', 'blocked', 'completed', 'abandoned')),
  note            TEXT,
  source          TEXT NOT NULL DEFAULT 'web',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT focus_sessions_closed_shape CHECK (
    (ended_at IS NULL AND outcome IS NULL) OR (ended_at IS NOT NULL AND outcome IS NOT NULL)
  )
);
```

| Column | Type | Description |
|--------|------|-------------|
| `id` | UUID | Primary key, auto-generated |
| `user_id` | UUID | References auth.users |
| `card_id` | TEXT | Optional card the session was focused on |
| `card_title` | TEXT | Card title snapshot at session start |
| `planned_minutes` | INT | Planned duration, default 25, `CHECK BETWEEN 1 AND 480` |
| `started_at` | TIMESTAMPTZ | Session start |
| `ended_at` | TIMESTAMPTZ | Session end; `NULL` while active |
| `outcome` | TEXT | `CHECK IN ('progressed','blocked','completed','abandoned')`; `NULL` while active |
| `note` | TEXT | Optional reflection note |
| `source` | TEXT | Origin (`'web'`, CLI, etc.), default `'web'` |
| `created_at` | TIMESTAMPTZ | Row creation timestamp |

**Constraints & indexes:**

```sql
-- A closed session has an outcome; an open one has neither end nor outcome.
CONSTRAINT focus_sessions_closed_shape CHECK (
  (ended_at IS NULL AND outcome IS NULL) OR (ended_at IS NOT NULL AND outcome IS NOT NULL)
)

-- ONE active session per user — enforced by the database, not app code.
CREATE UNIQUE INDEX focus_sessions_one_active_idx
  ON focus_sessions (user_id)
  WHERE ended_at IS NULL;

CREATE INDEX focus_sessions_user_started_idx
  ON focus_sessions (user_id, started_at DESC);
```

The migration also backfilled completed sessions from `metrics.focusSessions` (legacy non-UUID ids get fresh ids; idempotent via `ON CONFLICT (id) DO NOTHING`).

#### `api_tokens`

Personal access tokens (PAT) for the CLI + MCP operating layer. The CLI/MCP authenticate with `Authorization: Bearer fb_pat_...`. **Only the SHA-256 hash of the token is stored** — the plaintext is shown once at creation and never again. Per-token scopes gate what a token may do.

```sql
CREATE TABLE api_tokens (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  token_hash   TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL,
  scopes       TEXT[] NOT NULL DEFAULT ARRAY['capture:read', 'capture:write'],
  last_used_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at   TIMESTAMPTZ
);

CREATE INDEX api_tokens_token_hash_idx ON api_tokens (token_hash);
CREATE INDEX api_tokens_user_id_idx ON api_tokens (user_id);
```

| Column | Type | Description |
|--------|------|-------------|
| `id` | UUID | Primary key |
| `user_id` | UUID | References auth.users |
| `token_hash` | TEXT | **SHA-256 hash only**, `UNIQUE` — plaintext never stored |
| `name` | TEXT | Human label for the token |
| `scopes` | TEXT[] | Granted scopes, default `['capture:read','capture:write']` |
| `last_used_at` | TIMESTAMPTZ | Last time the token authenticated |
| `created_at` | TIMESTAMPTZ | Creation timestamp |
| `revoked_at` | TIMESTAMPTZ | Set when revoked; `NULL` = active |

Token mint/list/revoke go through the Hono API (`SESSION_ONLY` routes) with the **service-role key**. RLS is enabled with **no user policies** (`20260926120000_api_tokens_service_role_only.sql`) so the browser anon key cannot INSERT/UPDATE/SELECT token rows directly (which would bypass soft-revoke and scope checks). The API resolver looks tokens up by hash with the service-role key.

#### `mcp_confirmations`

Holds two kinds of row, told apart by `token_hash` and `tool`:

1. **Pending proposals** from `POST /api/confirmations` (used by the `fb mcp` stdio server). `token_hash` is the SHA-256 hex of the token, `tool` is the operation to run, `args` its arguments. Five-minute expiry, claimed once by `POST /api/confirmations/confirm`.
2. **Applied-write records** from the hosted MCP server, one per card write, saved before an existing card is changed (after the insert, for a new card) and kept so the write can be undone. `token_hash` is `w:` followed by the SHA-256 hex of the token's secret, `tool` is `applied:<operation>` (with a short key on the end, made from the call's arguments or the text it adds, which is how a retry is recognised; records for a new card have none), and `args` holds each changed card as it was before the write, the version the write left, and the reply that was sent. 24-hour expiry. `used_at` is set when the write is undone.

No SHA-256 hex string starts with `w:`, so the confirm route can never claim an applied-write record and run it as a proposal.

No new table or migration was needed for undo. Each hosted write also deletes that user's rows that expired more than 24 hours ago, so the undo records of a user who keeps writing do not pile up. Rows of a user who makes no more hosted writes stay until the account is deleted.

```sql
CREATE TABLE mcp_confirmations (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  token_hash  TEXT        NOT NULL UNIQUE,
  tool        TEXT        NOT NULL,
  args        JSONB       NOT NULL,
  preview     TEXT        NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);
```

| Column | Type | Description |
|--------|------|-------------|
| `id` | UUID | Primary key |
| `user_id` | UUID | Confirming principal; references auth.users |
| `token_hash` | TEXT | Hash of the token (never plaintext), `UNIQUE`. Prefixed `w:` on applied-write records |
| `tool` | TEXT | Operation to run on confirm, or `applied:<operation>`, sometimes with `:<key>` after it, on an applied-write record |
| `args` | JSONB | Proposal arguments, or the undo record (cards as they were before the write) |
| `preview` | TEXT | One-line description of the change |
| `created_at` | TIMESTAMPTZ | Creation timestamp |
| `expires_at` | TIMESTAMPTZ | Expiry — claim only valid before this |
| `used_at` | TIMESTAMPTZ | Set when a proposal is claimed or an applied write is undone; `NULL` = neither |

The atomic claim — `UPDATE … WHERE used_at IS NULL AND expires_at > now() AND user_id = <principal>` — is the single-use + cross-principal guard. **RLS is enabled with NO user policies (service-role only)** — see [Service-Role-Only RLS Pattern](#service-role-only-rls-pattern). Expired rows can be pruned on a schedule; `ON DELETE CASCADE` cleans up on user deletion.

#### `ai_usage` and `agent_runs`

Both come from `20261225120000_ai_usage_and_agent_runs.sql`. Both have **RLS enabled with no policies** and all rights revoked from `anon` and `authenticated`. The API writes them through the functions below with the service-role key. The browser never touches them.

**The tables are the protection, not the functions.** The functions are `SECURITY INVOKER`, so they run with the caller's own rights. `anon` and `authenticated` may call them, but the first table a function touches answers `permission denied`, so nothing is read or written. The one answer that touches no table is `fb_ai_consume` with a limit of null, 0 or less, which is always `(false, 0)`. Do not make any of them `SECURITY DEFINER`.

**Do not revoke `EXECUTE` on them.** Where `supautils.hint_roles` is set (seen on the Supabase image `postgres:17.6.1.106`), a call by one of the listed roles to a function it may not execute crashes the database backend, and Postgres then drops every connection and restarts. An earlier version of the migration did revoke it. The current file grants it back, so running it again repairs a database that has the earlier version.

**The API works without this migration.** If the functions are missing it counts AI requests and records command bar runs in memory, per server instance, and logs that it is doing so. That is weaker in two ways: the daily limit is per instance, not per user across instances, and a retry or an Undo that lands on a different instance does not find the run. Apply the migration to make both durable.

```sql
CREATE TABLE ai_usage (
  user_id    UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  day        DATE        NOT NULL,               -- UTC day
  calls      INTEGER     NOT NULL DEFAULT 0 CHECK (calls >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, day)
);

CREATE TABLE agent_runs (
  user_id          UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  run_id           TEXT        NOT NULL CHECK (char_length(run_id) BETWEEN 8 AND 128),
  instruction_hash TEXT        NOT NULL,          -- SHA-256 of the instruction
  status           TEXT        NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'interrupted')),
  journal          JSONB       NOT NULL DEFAULT '[]',
  reply            JSONB,                         -- { status, body } as sent to the browser
  undo_status      TEXT        CHECK (undo_status IN ('running', 'done')),
  undo_result      JSONB,
  undo_started_at  TIMESTAMPTZ,
  undo_token       UUID,                          -- names the current claim of the undo
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  heartbeat_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, run_id)
);
```

`run_id` is the `Idempotency-Key` the browser sent with `POST /api/ai/agent` (or a UUID the server made when none was sent). The key is per user: two users may use the same id without seeing each other's run.

`journal` is an array of entries. Before each change the run appends an intent entry holding the tool, its arguments, and for each card the fields about to be replaced. After the change it appends an outcome entry with the card's new version. **The journal can therefore hold card text**, including notes a change replaced. Rows are removed when their user is deleted, and a user's rows older than 7 days are removed the next time that user starts a run, except a row whose undo is in progress. `ai_usage` rows hold only a count; a user's rows older than 30 days are removed when they next make an AI request.

| Function | What it does |
|---|---|
| `fb_ai_consume(p_user, p_limit)` | Adds one to today's count if it is under `p_limit`, in a single statement, and returns one row `(allowed, used)`. Two requests at once cannot both take the last one |
| `fb_agent_run_claim(p_user, p_run, p_instruction_hash, p_stale_seconds, p_retention_days)` | Claims a run id, or reports what already happened to it: `claimed`, `replay` (with the stored reply), `running`, `mismatch` (same id, different instruction) or `interrupted` (the earlier run stopped reporting for `p_stale_seconds`; it is closed here and its journal returned) |
| `fb_agent_run_append(p_user, p_run, p_entry)` | Appends a journal entry and refreshes the heartbeat, only while the run is still `running`. Returns `false` otherwise, and the API then does not make the change |
| `fb_agent_run_finish(p_user, p_run, p_reply)` | Stores the reply and marks the run `done`, only while it is still `running` |
| `fb_agent_run_begin_undo(p_user, p_run, p_stale_seconds, p_undo_stale_seconds)` | Claims the undo of a run: `claimed` (with the journal and a `token` for this claim), `replay` (with the stored undo result), `undo_active`, `run_active` or `not_found`. A run that stopped reporting is closed first |
| `fb_agent_run_finish_undo(p_user, p_run, p_token, p_result)` | Stores the undo result and marks the undo `done`, only while `p_token` holds the undo. Returns `false` otherwise. Only called when no write failed |
| `fb_agent_run_release_undo(p_user, p_run, p_token)` | Gives up an undo in progress and stores nothing, so the next undo of the run starts at once. Called when a card could not be written back or the undo stopped with an error. Returns `false` if `p_token` does not hold the undo |
| `fb_agent_run_abandon(p_user, p_run)` | Removes a run that was claimed and then did nothing, so its id can be claimed again. Called when the daily limit refuses a run. Only a `running` row with an empty journal is removed; returns `false` otherwise |

Every write to a run is conditional on its status, in one statement or under a row lock, so two server instances cannot both own a run, a run that was taken for dead cannot add to its journal again, and an undo that was taken over cannot close the one that replaced it.

#### `oauth_clients` / `oauth_codes` / `oauth_tokens` / `oauth_login_attempts`

OAuth 2.1 stub (Phase 6.2) for single-principal MCP auth — a minimal Authorization Server (Dynamic Client Registration + PKCE) that issues short-lived access tokens scoped to a Supabase user principal. **All four tables use service-role-only RLS** (no user policies); the Hono API is the sole writer.

```sql
-- DCR registrations (e.g. claude.ai connector)
CREATE TABLE oauth_clients (
  client_id     UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  client_name   TEXT,
  redirect_uris JSONB       NOT NULL,
  created_at    TIMESTAMPTZ DEFAULT now()
);

-- Short-lived PKCE authorization codes (single-use via used_at)
CREATE TABLE oauth_codes (
  code_hash      TEXT        PRIMARY KEY,
  client_id      UUID        NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  user_id        UUID        NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  redirect_uri   TEXT        NOT NULL,
  code_challenge TEXT        NOT NULL,
  scope          TEXT        NOT NULL,
  created_at     TIMESTAMPTZ DEFAULT now(),
  expires_at     TIMESTAMPTZ NOT NULL,
  used_at        TIMESTAMPTZ
);

-- Access + refresh token pairs (hashes only)
CREATE TABLE oauth_tokens (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id          UUID        NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  user_id            UUID        NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  access_token_hash  TEXT        NOT NULL UNIQUE,
  refresh_token_hash TEXT        NOT NULL UNIQUE,
  scope              TEXT        NOT NULL,
  access_expires_at  TIMESTAMPTZ NOT NULL,
  refresh_expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + INTERVAL '30 days',
  created_at         TIMESTAMPTZ DEFAULT now(),
  revoked_at         TIMESTAMPTZ
);

-- Per-IP throttle for the credential form (POST /api/oauth/authorize)
CREATE TABLE oauth_login_attempts (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  ip           TEXT        NOT NULL,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX oauth_login_attempts_ip_time_idx
  ON oauth_login_attempts (ip, attempted_at);
```

Notes:
- `oauth_codes` are single-use (claimed via `used_at`) with a short expiry window.
- `oauth_tokens` rotation: revoke the old row (`revoked_at`), insert a new pair; access expires via `access_expires_at`, refresh defaults to a 30-day window.
- `oauth_login_attempts` is defense in depth over Supabase Auth's own sign-in rate limit (OWASP A04/A07): one row per POST, counted per-IP in a short window. Prune old rows on a schedule.

---

## Card Structure

Each `cards.card_json` holds the full card object:

```typescript
type Card = {
  id: string;
  column: string;
  swimlane?: "work" | "personal"; // Defaults to "work"
  title: string;
  order: number;
  createdAt: string;
  updatedAt: string;
  icon?: string;
  notes?: string;
  link?: string;          // @deprecated - use links array instead
  links?: Array<{ id: string; url: string; label?: string }>;
  dueDate?: string;
  tags?: string[];
  checklist?: Array<{ id: string; text: string; done: boolean }>;
  columnHistory?: Array<{ from: string | null; to: string; at: string }>;
  relations?: Array<{ id: string; type: string; targetCardId: string }>;
  blockedReason?: string;
  lastOverrideReason?: string;
  lastOverrideAt?: string;
  completedAt?: string;   // ISO date when moved to terminal column
  archivedAt?: string;    // ISO date when card was archived (undefined = not archived)
  backgroundImage?: string;
  attachments?: Array<{ id: string; name: string; size: number; type: string; storagePath: string; createdAt: string }>;
};
```

## State Structure

The `app_state.state` column holds non-card board state (the `cards` array was removed):

```typescript
type AppState = {
  columns: Column[];
  templates: CardTemplate[];
  settings: Settings;
  tagCategories: TagCategory[];
  tags: Tag[];
  // cards are NOT here — they live in the `cards` table
};

type Column = {
  id: string;
  title: string;
  icon: string;
  color: string;
  wipLimit: number | null;
  isTerminal: boolean;
  order: number;
};

type Settings = {
  celebrations: boolean;
  reducedMotionOverride: boolean;
  backgroundImage: string | null;
  showAgingIndicators: boolean;
  staleCardThreshold: 3 | 7 | 14;
  autoPriorityFromDueDate: boolean;   // Auto-assign priority tags based on due dates
  staleBacklogThreshold: 3 | 7 | 14;  // Days before backlog cards show warning
  collapsedSwimlanes: string[];        // Which swimlanes are collapsed
  theme: "light" | "dark" | "system";  // Dark/light/system theme preference
  autoArchive: boolean;                // Whether auto-archive runs on month boundary
};
```

---

## Card Mutation Functions

External writes (CLI / MCP / API) go through two RPC functions, called with the **service-role key** (the API layer owns auth + validation). After Phase 4b they operate on the `cards` table directly.

Both functions are `SECURITY INVOKER`. The API calls them with the service role, which **bypasses** row level security, so for API calls the only check on `p_user` is the API's own: it must pass the id of the authenticated caller. For a direct call with the anon key or a user session, the owner policies on `app_state` and `cards` apply, so a `p_user` that is not the caller's own finds no board or card. (Migration `20261226143032_card_functions_security_invoker.sql`.)

### `fb_add_card(p_user uuid, p_card jsonb) → jsonb`

Inserts a new card row. Requires the user to have an `app_state` row (a board); a board = an app_state row (columns/settings live there), and card rows without a board would be invisible to every consumer. Raises `BOARD_NOT_FOUND` if no board exists. Returns the inserted card.

### `fb_mutate_card(p_user uuid, p_card_id text, p_expected_version bigint, p_patch jsonb, p_move_to text DEFAULT NULL) → jsonb`

Per-row, per-card compare-and-swap:

1. `SELECT … FOR UPDATE` the card row (serializes concurrent mutations). Raises `CARD_NOT_FOUND` if absent.
2. **Optimistic lock:** if `p_expected_version` is non-null and differs from the row's `version`, raises **`STALE_STATE`** → the API maps this to HTTP **409**.
3. If `p_move_to` differs from the current column, sets the new column and appends a `columnHistory` entry.
4. Applies `p_patch`, stamps `updatedAt`.
5. Writes `card_json`, bumps `version` by 1, updates `updated_at`. Returns the new card.

> **Sync model:** cards use **per-row, per-card `version` optimistic locking** (STALE_STATE → 409), **not** full-blob last-write-wins. The `sync_cards_from_app_state` trigger that once projected the blob → rows (Phase 4a) was **retired** by `20260610130000_retire_blob_cards.sql`; card rows are authoritative and are not trigger-synced.

---

## Row Level Security (RLS)

RLS is enabled on every table. Two patterns are used:

1. **Own-row RLS** (`auth.uid() = user_id`) — `app_state`, `metrics`, `cards`, `capture_queue`, `focus_sessions`. Clients reach these through the anon/authenticated key scoped to their own rows.
2. **Service-role-only RLS** — `api_tokens`, `mcp_confirmations`, `oauth_clients`, `oauth_codes`, `oauth_tokens`, `oauth_login_attempts`. See below.

> **Service role bypasses RLS inherently.** The Vercel serverless functions use the service-role key, which is not subject to RLS at all. There is **no** permissive "Service role full access" policy — adding `USING(true)` would nullify per-user isolation for the anon/authenticated roles. (An early `USING(true)` policy on `capture_queue` was removed by `20260207180000_drop_service_role_policy.sql`.)

### Service-Role-Only RLS Pattern

`api_tokens`, `mcp_confirmations`, `ai_usage`, `agent_runs`, and the four `oauth_*` tables enable RLS **with zero user policies**. With RLS on and no policy granting access, the anon and authenticated roles can read/write **nothing**. Only the service-role key, which bypasses RLS, can touch these tables. Agents never hit Supabase directly; they go through the API layer (Hono), which uses the service-role key exclusively. This is the intended contract for a future hosted-MCP endpoint.

```sql
ALTER TABLE mcp_confirmations ENABLE ROW LEVEL SECURITY;
-- No CREATE POLICY statements — service-role only.
```

### Own-row policies

Each own-row table follows the same shape (SELECT/INSERT/UPDATE, plus DELETE where applicable). Example for `app_state`:

```sql
CREATE POLICY "Users can read own state"   ON app_state FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can insert own state" ON app_state FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users can update own state" ON app_state FOR UPDATE USING (auth.uid() = user_id);
CREATE POLICY "Users can delete own state" ON app_state FOR DELETE USING (auth.uid() = user_id);
```

`metrics` has SELECT/INSERT/UPDATE (no DELETE). `cards`, `capture_queue`, and `focus_sessions` each have all four (SELECT/INSERT/UPDATE/DELETE), all gated on `auth.uid() = user_id`. `api_tokens` is service-role-only (no user policies).

---

## Service Role Access

The webhook/API layer uses the **service-role key** to bypass RLS and write data on behalf of users. This is necessary because webhook and CLI/MCP requests are not authenticated via a Supabase Auth session.

**Security:** The service-role key must only be used server-side (Vercel functions) and never exposed to the client. The card mutation RPCs (`fb_add_card`, `fb_mutate_card`) and the service-role-only tables all rely on this.

---

## Real-time Subscriptions

The `supabase_realtime` publication includes **`app_state`, `cards`, and `capture_queue`**.

> **History / gotcha:** `app_state` was **never** in the publication until `20260610120000_app_state_realtime_publication.sql`. Before that fix, every `postgres_changes` subscription on `app_state` was **silently rejected** by the realtime server ("Unable to subscribe to changes with given parameters"). Consequences: the pre-4b board realtime sync **never actually worked in prod** (only `capture_queue` realtime did), so the Phase 4a "residual race bounded by realtime convergence" assumption was false in practice. The fix also hardened the web client to subscribe to `cards` and `app_state` on **separate channels** (a single failing binding can no longer take down card sync) and to log subscription-status errors instead of swallowing them.

What each table delivers:
- **`cards`** — per-card INSERT/UPDATE/DELETE events. DELETE events carry `(user_id, id)` via the default replica identity (the PK).
- **`app_state`** — non-card board state (settings, columns, tags, daily plan).
- **`capture_queue`** — new/updated captures push to the Capture Inbox.

```typescript
// Cards and app_state on SEPARATE channels (one failing binding must not kill the other)
supabase
  .channel("cards_changes")
  .on("postgres_changes",
    { event: "*", schema: "public", table: "cards", filter: `user_id=eq.${userId}` },
    (payload) => { /* apply per-card change */ })
  .subscribe();

supabase
  .channel("app_state_changes")
  .on("postgres_changes",
    { event: "*", schema: "public", table: "app_state", filter: `user_id=eq.${userId}` },
    (payload) => { /* apply non-card board state */ })
  .subscribe();

supabase
  .channel("capture_queue_changes")
  .on("postgres_changes",
    { event: "*", schema: "public", table: "capture_queue", filter: `user_id=eq.${userId}` },
    (payload) => { /* handle new/updated capture item */ })
  .subscribe();
```

### Enabling Real-time (SQL)

```sql
ALTER PUBLICATION supabase_realtime ADD TABLE capture_queue; -- 20260207170000
ALTER PUBLICATION supabase_realtime ADD TABLE cards;         -- 20260610100000
ALTER PUBLICATION supabase_realtime ADD TABLE app_state;     -- 20260610120000
```

---

## Environment Variables

### Client-side (Vite)

Set in `.env.local` for local development:

```bash
VITE_SUPABASE_URL=https://your-project.supabase.co
VITE_SUPABASE_ANON_KEY=eyJ...
```

The anon key is safe for client-side use with RLS enabled.

### Server-side (Vercel)

Set in Vercel environment variables:

```bash
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJ...
FOCUSBOARD_USER_ID=your-user-uuid
AI_DAILY_CALL_LIMIT=100   # optional: AI requests per user per UTC day (default 100)
```

The service-role key bypasses RLS - keep it secret.

---

## Finding Your User ID

To find your Supabase user UUID:

### Option 1: Supabase Dashboard
1. Go to **Authentication > Users**
2. Find your email
3. Copy the UUID

### Option 2: Browser Console
```javascript
const { data } = await supabase.auth.getUser();
console.log(data.user.id);
```

### Option 3: Local Storage
1. Open DevTools > Application > Local Storage
2. Look for `sb-*-auth-token`
3. Parse the JSON and find `user.id`

---

## Complete SQL Setup

`app_state` and `metrics` predate the migrations directory; the rest is created by the migrations in `supabase/migrations/`. Run the migrations to provision everything; the SQL below shows the pre-migration tables plus a consolidated reference. **Do not** add a `USING(true)` "service role full access" policy to any table — the service role bypasses RLS already.

```sql
-- ── Pre-migration tables (no migration file) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS app_state (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  state JSONB NOT NULL DEFAULT '{}',   -- non-card board state; no `cards` array
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS metrics (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  metrics JSONB NOT NULL DEFAULT '{}', -- focus history extracted to focus_sessions
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE app_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE metrics   ENABLE ROW LEVEL SECURITY;

-- app_state policies (own-row)
CREATE POLICY "Users can read own state"   ON app_state FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can insert own state" ON app_state FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users can update own state" ON app_state FOR UPDATE USING (auth.uid() = user_id);
CREATE POLICY "Users can delete own state" ON app_state FOR DELETE USING (auth.uid() = user_id);

-- metrics policies (own-row, no DELETE)
CREATE POLICY "Users can read own metrics"   ON metrics FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can insert own metrics" ON metrics FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users can update own metrics" ON metrics FOR UPDATE USING (auth.uid() = user_id);

-- Realtime for app_state (added by 20260610120000 — previously missing!)
ALTER PUBLICATION supabase_realtime ADD TABLE app_state;

-- ── Everything else: apply the migrations in supabase/migrations/ ──────────────
--   cards, capture_queue, focus_sessions, api_tokens, mcp_confirmations,
--   oauth_clients/oauth_codes/oauth_tokens/oauth_login_attempts,
--   ai_usage, agent_runs, fb_ai_consume, fb_agent_run_*,
--   fb_add_card / fb_mutate_card, and the realtime additions for
--   capture_queue + cards are all defined there.
```

---

## Sync Behavior

### Cards (per-row, optimistic-locked)
- The web client and the API/CLI/MCP write **card rows** directly.
- External mutations go through `fb_mutate_card` with a `p_expected_version`; a version mismatch raises `STALE_STATE` → **HTTP 409** (no silent last-write-wins).
- Realtime on `cards` delivers per-card INSERT/UPDATE/DELETE to open tabs.

### Non-card board state (app_state blob)
- Columns, settings, tags, and the daily plan are saved as a blob, debounced (~1 second).
- Realtime on `app_state` propagates these changes to other devices (functional only since `20260610120000`).

### Undo and server state
The web client saves a diff against what the server last sent, so restoring an old local state deletes whatever that state lacks. Undo must therefore never reach behind server data:
- The startup cloud load (`LOAD_CLOUD_STATE`) clears the undo history. It is not an undo step.
- Realtime changes (`APPLY_REMOTE_CARDS`, `APPLY_REMOTE_BOARD`) are never undo steps. They are folded into every state in the undo history as well as the current one, so undoing a later local step keeps them.
- Each change arrives with its base, the last version of the card or board this client knew the server to hold, and is applied as a three-way merge (`mergeRemoteChange` in `src/app/merge.ts`): only what the server changed is copied in. A local edit to another field survives in the current state and in every undo state, so it can still be saved and still be undone. Where both sides changed the same field, the server's value wins. Plain objects merge key by key; arrays and scalars are replaced whole.
- A card that no state has held is added to all of them. Which undo states take a card that only some of them lack is set out further down.
- Echoes of this client's own writes never reach the reducer. `sync.ts` recognises them at three points:
  - In flight: every write is recorded until the server answers for it (the content and `updated_at` sent for each card, the ids being deleted with the version they delete, the board blob with its `updated_at`), and an event that matches is dropped. Content alone does not identify a write: the same content can be sent twice or come from another writer, so the time sent is compared as well. If the answer is an error or never arrives (a request that throws counts the same), the write may still have landed, so its record stays. The next save then asks the server what those rows hold before it diffs anything (`settleUnknownWrites`): a row that is this client's own write (same `updated_at` and content) is recorded and the app is told nothing; a row with the snapshot's version and content means the write did not land; anything else is handed to the app as another writer's change. The rows are asked for in batches of 100. If the server cannot be asked, that save writes nothing. A board save with no answer makes the next save write the board even when it looks unchanged, because the server may hold either board. Values are compared with sorted keys, because jsonb returns keys in its own order.
  - Confirmed: a card event whose version is not above the snapshot's is dropped, and a board event equal to the board last recorded as the server's is dropped.
  - Late (after a newer write of ours was confirmed): every board save, card insert and card update carries an `updated_at` this client chose, and an event with the same `updated_at` and content is ours. A confirmed delete whose event has not arrived is remembered for a minute, and the next DELETE event for that id is taken to be it. If this client creates the card again while that event is still owed (an undo), the wait no longer runs out: taking the owed event for another writer's delete would remove the new card. Events arrive in commit order, so an INSERT event ends the wait for every delete committed before that insert. For this client's own inserts the order is known (it numbers its writes), and a delete it sent after the insert stays awaited. Another writer's INSERT ends every wait for the id. An UPDATE event for a card this client has deleted, while that delete's event is still awaited, was committed before the delete and is dropped.
- A delete has no content to compare. If another device deletes the same card around the time this client does (its event arrives while ours is outstanding, or our delete finds the row already gone), the delete counts as this client's own: the app is told nothing, and undoing the local delete creates the card again. The other device's delete event is then awaited like one of our own (and taken as such if it arrives while the row is being fetched), so it does not remove the card that was created again. This holds only while the snapshot still has the version this client deleted. If another writer's newer version was handed to the app in the meantime (which puts the card back on screen), the removal is theirs and the app is told, so the card does not stay on screen and get created again by the next save.
- A new card is written with an upsert that skips a row the server already has, and the answer lists the rows it inserted. A row it skipped is not recorded as saved, because the server holds something other than what was sent: the save reports failure and the next save asks the server what the row holds.
- A save never diffs a state against server changes the state has not seen. Each change to the snapshot that is not this client's own write (a load, a realtime change, a row fetched after a lost compare-and-swap) takes the next number in a sequence. The reducer keeps the number of the last change it applied (`syncSeq`, held beside the undo history, never stored) and passes it with every save. A card or board with a higher number is left out of that save. Without this, a state queued before an agent added a card would delete that card, and one queued before an agent's edit would overwrite it. A state from before the cloud load is refused outright: nothing of it is written, including cards the server does not have.
- Changes found through a lost compare-and-swap reach the app one at a time, as each row is fetched, so they arrive in the order of their numbers. The fetched row is accepted whatever its version: a card deleted and created again on another device comes back at a lower version than the one held here.
- A snapshot entry only moves forward: a write's own response never replaces a newer version that arrived by realtime while the write was in flight.
- A load says what it found (`loadCloudState`): a board with its cards, cards with no board row, nothing (a new account), or no answer. Cards with no board row (the board row was removed, or this client's first save wrote its cards and its board write failed) are shown with the local board settings, which are then saved as the first board. The API cannot produce that state: `fb_add_card` refuses to add a card without a board row, and the webhook seeds a default board first. Only a confirmed empty account marks the local state as up to date. After a load with no answer nothing is written. A request that throws is a load with no answer.
- A realtime event that arrives while a load is reading cannot be applied (there is no snapshot yet) and may announce a change the read missed. Nothing is delivered to the app. The load keeps these events and folds them into its result in the order they came: a card event applies only at a higher version than the row read, a delete removes the row, a board event replaces the board. The snapshot is installed in the same synchronous step, so no event falls between the read and the snapshot.
- A server change to a card that some undo states lack. States from before the card was created here are left without it, so undoing the creation still removes it. States that lack it after one that holds it lack it because of a local delete, which the server's change overrides, so they take the card, the current state included. If only redo states hold it (the user created it and undid that, and the server has changed it since), the server's change wins over that undo and every state takes it. Without these rules, undoing an unrelated step would land on a state without the card and the next save would delete it.
- A reset of the sync state (every load starts with one) cancels any save still queued, and a save in progress stops before its updates and again before its deletes if the snapshot it was diffed against is gone.
- A board save replaces the whole blob, so the order of two writers' saves matters. Events arrive in commit order: another writer's board that arrives before the event of this client's own confirmed save was committed before that save, and the server holds ours. Their change still reaches the app, merged against the board the server held before our save, and the merged board is written by the next save, so their change is not lost to our overwrite. Once our own event has arrived, or 15 seconds have passed without it, a board from elsewhere is the newer one again.
- A row that cannot be fetched after a lost compare-and-swap is not treated as deleted. The snapshot and the app stay as they are and the save reports failure. Nothing retries a failed save by itself: the next change to the state saves again and meets the same row.
- A board imported by hand in Settings (`IMPORT_STATE`) is still an undo step.
- If a load fails (including finding no signed-in user, or finding a different account signed in from the one the board was mounted for), the client writes nothing to the server: no card rows and no `app_state` blob. A state held for one account is never carried into, or saved to, another's board. For a signed-in user the load is tried again after 2, 5, 15 and 30 seconds and then once a minute for as long as the board is open. Every answer a load gives is taken by the reducer. (An answer must never be dropped: `sync.ts` already holds its snapshot, and a state that had not taken it would be saved as a diff against cards it has never seen.)
- A load carries across what the user did before it answered, whether in the moment the first load was reading or in the minutes after a failed one (`carryLocalEdits` in `state.ts`). The reducer keeps a comparison copy (`beforeLoad`): the stored state plus the app's own housekeeping (`AUTO_ARCHIVE_CARDS`, `APPLY_AUTO_PRIORITIES`), which is not the user's work and is not carried. What differs between that copy and the present state is the user's: a card they added is kept and the next save creates it; a card they changed keeps those changes field by field on top of the server's copy (where both changed a field, the server's value wins); a card they removed stays removed if the server's copy is the one they removed, and stays if the server's differs; a board setting they changed is kept next to what the server changed. A stored card the server does not have, and that was not added in this session, is dropped as before. The load itself is not an undo step, and it clears the undo history. What was carried across becomes one step: undoing it goes back to the board exactly as the server sent it, never to anything older, and with nothing carried there is no step.
- Known limits. The `app_state` blob has no version column, so a board save is guarded only by the events this client has seen: a board saved on another device whose event was missed is overwritten by the next board save here, and that includes the repeat of a save whose answer was lost. Closing it needs a compare-and-swap on `app_state`, which is a schema change. There is no on-screen notice while the server cannot be reached. A card created in a session whose loads never got an answer stays in this browser only, and the next successful load in a later session drops it (it cannot be told from a card deleted elsewhere). Changes missed while the realtime connection is down are not fetched when it comes back; the next load picks them up. If a write of this client's own landed without an answer and another writer changed the same card before the next save, the base of the merge is the version from before our write, so our own change counts as the server's and can no longer be undone. If a new card's insert landed without an answer and another device deleted that card before the next save, the next save finds no row, takes the insert as not landed and creates the card again; when the events then arrive in order this client removes it locally, and the two agree again only at the next load.
- The diff snapshot belongs to the account it was loaded for. Each load clears it first, a save for any other account is refused, a save stops before any card write if a load replaced the snapshot while it ran (and again after its inserts and before its deletes), and a load installs its result only if no newer load or reset (`resetCloudSyncState`) happened while it waited.

### Command bar runs and their Undo
The command bar's changes are made on the server through `fb_add_card` and `fb_mutate_card`, and reach open tabs by realtime like any other remote change. Its Undo is separate from the board's local undo history: it is a server call (`POST /api/ai/agent/undo`) that writes each card back with the version the run left, so a card someone has changed since is skipped and reported. A card the run added is archived, not deleted. An undo that could not write a card is not stored and can be run again; a card that is already back as it was is not written twice.

### Captures & focus sessions
- `capture_queue` changes push to the Capture Inbox via realtime.
- `focus_sessions` is append-only: insert on start, single-row update on stop; `focus_sessions_one_active_idx` enforces one active session per user at the database level.

### Conflict resolution
- **Cards:** per-card optimistic lock (`version` compare-and-swap → 409 on stale).
- **app_state blob:** last-write-wins for the non-card fields it still carries.
- Service-role writes (webhook/CLI/MCP) bypass RLS; user-scoped writes are gated by own-row policies.
