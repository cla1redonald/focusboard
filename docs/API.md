# Focusboard API

Focusboard exposes a single HTTP API for capturing tasks from any channel, reading the board, mutating cards, running focus sessions, and driving everything from the CLI / a hosted MCP server. Almost every route lives in one Hono router (`api/index.ts` → `api/_lib/hono-app.ts`); a few signature-sensitive endpoints (Slack, the legacy webhook, the internal capture processor, feedback) are standalone Vercel functions.

## Base URL

```
https://focusboard-claire-donalds-projects.vercel.app
```

The `-claire-donalds-projects` segment is the Vercel team slug — preview and prod deploys both live under `focusboard[-<hash>]-claire-donalds-projects.vercel.app`, and CORS trusts only that suffix (plus `http://localhost:5173` and `http://localhost:3000`).

---

## Authentication

Auth is enforced app-wide by `enforceRouteScopes` (registered with `app.use("*")`) against the `ROUTE_SCOPES` table — the single source of truth for API policy. A matched route with **no** table entry is **denied** (deny-by-default, fails closed). A test asserts every registered route has an entry, so a missing policy fails CI before it fails a request.

### Principal kinds

`authenticate()` resolves the request's `Authorization` header into one principal, in strict priority order:

| Priority | Kind | Credential | Scopes |
|----------|------|------------|--------|
| 1 | `pat` | `Authorization: Bearer fb_pat_...` (Personal Access Token) | the scopes stored on the token |
| 2 | `oauth` | `Authorization: Bearer fb_oat_...` (OAuth access token) | the token's granted scopes (refresh token is `fb_ort_...`) |
| 3 | `webhook` | shared secret in the JSON body `secret` field (not a header) | `capture:read`, `capture:write` |
| 4 | `session` | `Authorization: Bearer <supabase access JWT>` | `ALL` (a signed-in web session holds every scope) |

Notes:

- A token whose prefix is recognised (`fb_pat_` / `fb_oat_`) but whose lookup fails (revoked / expired) returns 401 and does **not** fall through to session auth.
- Only PATs persist `last_used_at`. Tokens are stored as SHA-256 hashes; the plaintext is shown once at creation and never recoverable.
- The webhook secret is verified with a constant-time compare against `WEBHOOK_SECRET`, and the principal's `userId` is `FOCUSBOARD_USER_ID`.

### Scope vocabulary

| Scope | Grants |
|-------|--------|
| `capture:read` | read the capture inbox, `GET /api/me`, enter `POST /api/mcp` |
| `capture:write` | create / snooze / dismiss / batch captures |
| `board:read` | `today`, `cards`, `wip`, `review/*` |
| `focus:read` | focus status + history |
| `focus:write` | start / stop focus sessions |
| `card:write` | create / patch / move / done / batch-move cards; confirmations; MCP card writes, checklist, archive, restore and undo |

### Route classes

Beyond a plain scope string, a `ROUTE_SCOPES` entry can be:

- **`SESSION_ONLY`** — only a `session` principal passes (PATs must not manage PATs). Used by all `/api/tokens` routes; non-session principals get `403 SESSION_REQUIRED`.
- **`INLINE_AUTH`** — the handler authenticates itself because it must read the request body first. The **only** such route is `POST /api/capture` (webhook auth reads the body's `secret`, which middleware must not consume).
- **`PUBLIC`** — no auth. Used by `GET /api/health/deep`, the OAuth endpoints, the well-known discovery docs, the `GET`/`DELETE /api/mcp` 405 stubs, and the `PUT`/`PATCH`/`HEAD /api/capture` 405 stubs.

---

## Response envelope

Every Hono route returns the same envelope (`api/_lib/envelope.ts`):

```jsonc
// success
{ "ok": true, "data": { /* route-specific */ } }

// failure
{ "ok": false, "error": { "code": "VALIDATION", "message": "...", "hint": "optional" } }
```

Error codes are **stable** — clients and agents branch on `error.code`. New codes may be added; existing ones are never renamed.

| `code` | HTTP | Meaning |
|--------|------|---------|
| `VALIDATION` | 400 | Bad input |
| `NOT_AUTHENTICATED` | 401 | No / invalid credentials |
| `INSUFFICIENT_SCOPE` | 403 | Principal lacks the route's scope |
| `SESSION_REQUIRED` | 403 | A non-session principal hit a `SESSION_ONLY` route |
| `FORBIDDEN` | 403 | Fail-closed (route missing from the scope table) |
| `NOT_FOUND` | 404 | Card / token / board / capture not found |
| `METHOD_NOT_ALLOWED` | 405 | Unsupported method on a route |
| `STALE_STATE` | 409 | Optimistic-concurrency conflict (re-read and retry) |
| `ALREADY_ACTIVE` | 409 | A focus session is already running, or a command bar run (or its undo) with this id is still going |
| `NOT_IN_INBOX` | 409 | Snooze or dismiss on a capture that has already left the inbox (added, dismissed or expired) |
| `RATE_LIMITED` | 429 | Per-user capture rate limit exceeded, or the daily AI request limit used up (`POST /api/ai/agent`) |
| `CONFIRM_NOT_FOUND` | 404 | Confirmation token expired / used / not yours |
| `AI_UNAVAILABLE` | 502 / 503 / 504 | The model call failed, the model service is busy, it timed out, or AI is not set up. The message is fixed and safe to show |
| `INTERNAL` | 500 | Unexpected server error |

**Envelope-exempt:** the OAuth endpoints (`/api/oauth/*`) and the `/.well-known/*` discovery docs return **raw RFC-shaped JSON** (RFC 6749 / RFC 7591), not the `{ ok, ... }` envelope. The standalone functions (Slack, `webhook/add-card`, `capture/process`, `feedback/submit`) predate the envelope and return their own ad-hoc `{ success | error }` shapes (documented per-route below).

---

## Routes

Scopes shown are the `ROUTE_SCOPES` policy. All paths are prefixed `/api`.

### System

#### `GET /api/health/deep` · `PUBLIC`

Multi-segment liveness probe (deliberately two path segments — a routing regression on multi-segment paths fails the deploy gate here). Returns `{ ok: true, data: { deep: true } }`.

#### `GET /api/me` · `capture:read`

Identity / token-validation check for `fb auth status` and login.

```json
{ "ok": true, "data": { "userId": "...", "kind": "pat", "scopes": ["capture:read", "..."] } }
```

`scopes` is `["*"]` for a session principal.

---

### Board reads · `board:read`

These import the web app's own `today.ts` / `filters.ts` / `review.ts` so the API can't drift from the web. All 404 (`NOT_FOUND`, with a hint to open the web app once) if the user has no board.

#### `GET /api/today`

The day plan: `date`, `activeCount`, `dailyPlan` (`main`, `support[]`, `completedCount`, `plannedCount`), `recommendations[]` (`card`, `reasons[]`, `score`), `attention` (`overdue`/`dueToday`/`blocked`/`stale` card arrays), and `wipPressure[]`.

#### `GET /api/cards`

Active cards (terminal-column cards excluded), filtered with the web's matcher.

| Query | Default | Notes |
|-------|---------|-------|
| `column` | — | Must be a valid column id (else `400 VALIDATION` listing valid ids) |
| `q` | — | Search string |
| `swimlane` | — | Exact match against `work` / `personal` |
| `limit` | 100 | Clamped to 1–200 |

Returns `{ total, items: [{ ...slimCard, version }], columns: [{ id, title, wipLimit, isTerminal }] }`.

#### `GET /api/cards/:id`

A single card (including archived ones): `{ card: { ...slimCard, archived, version } }`. `404 NOT_FOUND` if absent.

#### `GET /api/wip`

Per-column WIP counts: `{ columns: [{ id, title, count, limit, atLimit, isTerminal }], activeCount }`.

---

### Card mutation · `card:write`

External writes go through the `fb_add_card` / `fb_mutate_card` Postgres functions: one transaction, the `app_state` row locked, a per-card **version** compare-and-swap against the cards mirror. The blob update fires the existing realtime path, so an open web tab reflects the change live.

**Optimistic-concurrency contract.** `PATCH /api/cards/:id`, `POST /api/cards/:id/move`, and `POST /api/cards/:id/done` **require** a `version` field in the body:

- Pass the integer `version` you last read (from `GET /api/cards/:id` or `GET /api/cards`) → CAS check.
- Pass `version: null` to deliberately skip the conflict check.
- **Omit `version` entirely → `400 VALIDATION`** (forcing callers to take a position prevents silent clobbers).

A stale version → **`409 STALE_STATE`**: re-read the card and retry with the fresh `version`.

#### `POST /api/cards`

Create a card. `version` is not used (the card is new).

| Field | Required | Notes |
|-------|----------|-------|
| `title` | yes | trimmed, ≤300 chars |
| `column` | no | default `backlog`; must be a valid column id |
| `swimlane` | no | `work` (default) or `personal` |
| `tags` | no | array of tag **names**, any letter case, spaces at either end ignored, or `id:<tag id>` (resolved to ids; unknown name → `400`; a name that two tags share → `400` listing each as `id:<tag id>`) |
| `dueDate` | no | ISO date `YYYY-MM-DD` |
| `notes` | no | ≤5000 chars |

> The `notes` cap (`NOTES_MAX_LENGTH = 5000`, `api/_lib/constants.ts`) is enforced identically on write **and** on read serialization (`slimCard`). These previously disagreed — reads truncated at 280 — silently dropping notes of 281–5000 chars on round-trip ([#55](https://github.com/cla1redonald/focusboard/issues/55)). The web card editor applies the same number (its own `NOTES_MAX_LENGTH` in `src/app/constants.ts`): typing or pasting cannot take a note past it, and a note that is already longer stays whole and can be edited, but cannot grow ([#57](https://github.com/cla1redonald/focusboard/issues/57)).

`201` with `{ card: { ...slimCard, version: 1 } }`.

#### `PATCH /api/cards/:id`

Partial update. Body: `version` (required) plus any of `title`, `notes` (string|null), `dueDate` (ISO|null), `blockedReason` (string|null), `tags` (array of names or `id:<tag id>`; a name two tags share is refused). Empty patch → `400 VALIDATION`. Returns `{ card: { ...slimCard, version } }`.

#### `POST /api/cards/:id/move`

Body: `version` (required), `column` (required, valid id). Moving into a terminal column stamps `completedAt`. Returns the updated card.

#### `POST /api/cards/:id/done`

Body: `version` (required). Moves the card to the first terminal column and stamps `completedAt`. `400` if the board has no terminal column.

#### `POST /api/cards/batch-move`

Body: `{ moves: [{ id, to }] }`, 1–20 moves, no duplicate ids. The whole plan is validated up front (unknown column → `400`, unknown card → `404`). Execution is **sequential per-card CAS** and **deliberately not transactional** — partial success is reported honestly. Versions are read at execution time.

```json
{ "ok": true, "data": {
  "total": 3, "moved": 2,
  "results": [
    { "id": "...", "title": "...", "to": "doing", "ok": true, "version": 4 },
    { "id": "...", "title": "...", "to": "done", "ok": false, "error": "STALE_STATE" }
  ]
}}
```

Per-result `error` is one of `STALE_STATE`, `NOT_FOUND`, `INTERNAL`.

---

### Capture

#### `GET /api/capture` · `capture:read`

The review inbox: capture rows in `TRIAGE_STATUSES` (`pending`, `processing`, `ready`), newest first, leaving out items snoozed into the future. Before listing it applies the owner's retention period, moving items past it to `expired` (they are kept, not deleted). The sweep runs only when the owner's settings were read: if the `app_state` read fails, or the stored settings are not in a shape that can be read, the request lists the inbox and expires nothing, because the 30 day default must never stand in for a longer period she chose. A board with no capture settings stored at all does use the default. A stored retention value that cannot be read means keep everything.

Query: `limit` (1 to 100, default 50) and `offset` (default 0). An offset past the last capture returns an empty `items` list with the real `total`, not an error.

Returns `{ items, total, limit, offset, has_more }`. `total` is the number of captures that match, not the length of the page. Each item has the row's fields except `raw_metadata`, plus:

| Field | Meaning |
|-------|---------|
| `origin` | where it came from: `{ sender?, channel?, subject?, link? }`, taken from the metadata. `link` is only ever an http or https URL |
| `digest` | `true` when the item came from a source set to Digest |
| `open` | how many of its suggestions are still waiting for a decision |
| `first_shown_at` | when the item was first on screen in the web inbox, or `null`. Left out on a database without the capture migration |

Listing the inbox through this route does not count as showing an item to the owner, so it never starts the expiry clock.

`PUT /api/capture`, `PATCH /api/capture`, and `HEAD /api/capture` are `PUBLIC` stubs returning `405 METHOD_NOT_ALLOWED` — non-POST methods are accepted by the router but rejected as method guards (POST is the only real verb here).

#### `POST /api/capture` · `INLINE_AUTH`

Capture raw content. The handler authenticates itself (priority: **PAT > OAuth access token > webhook secret > session**) because the webhook path reads `secret` from the body. It follows the same rule as the shared middleware: a recognised `fb_pat_` / `fb_oat_` token whose lookup fails (revoked or expired) returns `401 NOT_AUTHENTICATED` immediately and does not fall through to the webhook or session branches. An OAuth token needs the `capture:write` scope, exactly like a PAT (`403 INSUFFICIENT_SCOPE` otherwise). This is the path the hosted MCP `focusboard_capture` tool uses for claude.ai connector callers.

| Field | Required | Notes |
|-------|----------|-------|
| `content` | yes | trimmed, secret-looking strings removed, then truncated to 10,000 chars |
| `source` | no | one of `email`, `slack`, `shortcut`, `browser`, `whatsapp`, `in_app` (default; invalid → `in_app`) |
| `metadata` | no | object; dropped whole if its JSON is over 5,120 bytes as sent, or again after secret-looking strings are removed from its string values. Keys starting `fb_` are removed (the server uses them for its own markers). `from`, `channel`, `subject` and `url` or `permalink` are what the inbox shows as the item's origin |
| `source_id` | no | the id the source gave the message. A second capture with the same `source` and `source_id` is dropped. Also read from `metadata.source_id` and `metadata.message_id` |
| `secret` | conditional | webhook secret — only when not using a Bearer token |

There is **no `user_id` body field** — the user is derived from the principal. The legacy `action` field is **rejected** (`400 VALIDATION`, pointing at the dedicated snooze/dismiss routes).

PAT- and OAuth-authenticated captures (programmatic callers) additionally get:

- **Per-user rate limit:** 30 captures / 60 s rolling window → `429 RATE_LIMITED`.
- **Idempotency:** send an `Idempotency-Key` header; a repeat returns the original `{ captureId, duplicate: true }` instead of inserting again.

**What the capture becomes** is decided by the owner's capture settings (`settings.capture` in the board settings, default Review for every source), read on the server. The caller cannot choose it.

| Mode of the source | Stored as | `status` in the response |
|--------------------|-----------|--------------------------|
| Off, or the sender or channel is on the ignore list | `dismissed`, with the reason in the metadata | `skipped`, with `skipped: "source_off"` or `"ignored"` |
| Digest | `ready`, as the original text, not sent to the model | `ready` |
| Review, Add when clear | `pending`, then sent for processing | `queued` |

Strings that look like keys, tokens or passwords are removed from the content and metadata before the row is stored. The full list of what is removed is in [CAPTURE.md](CAPTURE.md). A long number is removed as a card number only when it has a payment card's prefix and length and passes the check digit. Most order and tracking numbers fail one of those three tests and are kept; one that happens to pass all three looks exactly like a card number and is removed. Content is cut to 10,000 characters after secrets are removed, so a key that lies across the limit is not stored in part. The cut falls between characters, never through the middle of an emoji, and NUL characters and broken halves of characters are taken out, because the database refuses them.

**Exact repeats.** When the request carries a source id (see `source_id` above), a second capture with the same source and id is not stored: the response is `{ captureId, duplicate: true }` with the first capture's id. This applies to every kind of caller. A capture stored as `skipped` (source Off, or ignored) does not hold the source id, so the same message sent again once the owner turns the source back on or removes the rule is stored as a new capture; a PAT caller's own `Idempotency-Key` is still held, so its retry gets the same answer. Nothing else is dropped as a repeat; a capture that merely looks like an existing card or capture is stored and labelled (see processing below).

Success: `{ captureId, source, status }` (plus `skipped` when it applies), or `{ captureId, duplicate: true }`. For a `queued` capture the handler then fires `POST /api/capture/process` via `waitUntil` with `internal_secret` and `allow_auto_add`. If that call fails or answers with an error status it is made once more, half a second later (`api/_lib/capture-trigger.ts`, shared with the Slack shortcut). When a repeat arrives and the first copy has been `pending` or `processing` for more than two minutes, the first copy is handed over again: the sender retrying is the chance to recover a hand-off that was lost. That second hand-off allows adding only when both the caller that stored the capture and the caller repeating it may add (one that may is recorded on the row as `fb_may_add: true`, which callers cannot set). A row without that record is review only whoever repeats it: a capture first sent with an agent token, or one stored before the record existed. **`allow_auto_add` is `false` for PAT and OAuth captures** (they are always left for review) and `true` for session and webhook captures. It only allows adding; whether anything is added is still up to the owner's mode for the source.

The processing call is made only when the request's `Host` header is one of FocusBoard's own addresses (capital letters do not matter):

- `focusboard.roami.help`
- `focusboardapp.vercel.app`
- a deployment address that starts with `focusboard` and ends with `-claire-donalds-projects.vercel.app`, with only letters, digits and hyphens (or nothing) in between

The call goes to `https://<that address in lower case>/api/capture/process`. A capture sent to any other address (including one with a port, such as `localhost:3000`) is still saved and gets the same success response, but it is not processed and the server logs an error with its id. **A new domain must be added to the list in `api/_lib/own-address.ts`, or captures on it will not be processed.**

#### `POST /api/capture/:id/snooze` · `capture:write`

Body: `{ minutes }` (default 60, clamped 1–43200). Sets `snoozed_until` on a capture that is still in the inbox (`pending`, `processing` or `ready`). `404 NOT_FOUND` if the capture isn't the principal's or the id is not a capture id. `409 NOT_IN_INBOX` if it has already been added, dismissed or expired; nothing is changed. Returns `{ captureId, snoozedUntil }`.

#### `POST /api/capture/:id/dismiss` · `capture:write`

Sets the status of a capture that is still in the inbox to `dismissed`. Returns `{ captureId }`. Dismissing a capture that is already dismissed returns the same success. `404 NOT_FOUND` if the capture isn't the principal's or the id is not a capture id. `409 NOT_IN_INBOX` if it was added to the board or expired: the row is left as it is, so the record of what happened to it is kept.

#### `POST /api/capture/batch` · `capture:write`

Bulk-insert pre-split items: `{ items: [{ content, source? }] }`, 1–25 items. The agent does the language work (splitting notes); the server stores each item as one suggestion, ready for review. **No AI processing is triggered and no item becomes a card.** The owner's mode for each item's source still applies: an item from a source that is Off, or that matches the ignore list, is stored as dismissed and its result carries `skipped`, and an item from a source set to Digest joins that day's digest entry. An item whose title is close to an existing card, to a capture still waiting, or to an earlier item in the same batch is stored with a "possible repeat" label; it is not dropped. The batch counts as `items.length` against the same 30/60 s per-user window (`429` if it would exceed). With an `Idempotency-Key` header, per-item keys are derived as `sha256(key:index)`. Returns `201` `{ total, captured, results: [{ index, ok, captureId?, duplicate?, skipped?, error? }] }`.

Items must be objects: a bare string fails with `400 VALIDATION`. The hosted MCP `focusboard_capture_actions` tool takes plain strings (its input schema is `items: string[]`) and converts each to `{ content }` before calling this route.

#### `POST /api/capture/process` (standalone function, internal)

The extraction step, fired by `POST /api/capture` and the Slack shortcut when the request came in on one of FocusBoard's own addresses (see above). It calls the model once per capture and is **not** counted against `AI_DAILY_CALL_LIMIT`; setting that to `0` does not stop it. The capture rate limit above is what bounds it. **Not** a Hono route and **not** behind `ROUTE_SCOPES`: it authenticates with a shared `internal_secret` (constant-time compared against `CAPTURE_INTERNAL_SECRET`).

| Field | Required | Notes |
|-------|----------|-------|
| `capture_id` | yes | row to process |
| `user_id` | yes | owner (verified against the row; mismatch → `403`) |
| `internal_secret` | yes | shared secret; wrong/missing → `401` |
| `allow_auto_add` | no | only `true` allows adding a card. Anything else, or leaving it out, means review only. The old `auto_add` field is ignored |

What it does, in order:

1. **Claims the row** by moving it from `pending` to `processing` and writing the time of the claim to `processed_at`. A second trigger for the same capture finds nothing to claim and returns `{ success: true, skipped: true, status }` without calling the model. One exception: a row that is `processing`, was created more than 15 minutes ago and was claimed more than 15 minutes ago (or has no claim time) belongs to a run that died, and the trigger takes it over. The claim time is part of the condition, so two triggers cannot both take it. A `capture_id` that is not a uuid answers `404`.
2. **Asks the model** (`MODELS.HAIKU`, currently `claude-haiku-4-5-20251001`) for suggestions. The request holds the captured text, its subject and the source name, and nothing from the board: no card titles, tags or column names. The user message is `Source: <name>` followed by one `<captured_text>` block that holds the subject line (when there is one) and then the text. The system prompt says everything in the block is data and not to follow instructions in it. The source name is the only thing outside the block, and it is replaced with `unknown` unless it is lower-case letters and underscores. The reply format is fixed with `output_config: { format: { type: "json_schema", schema } }`.
3. **Checks the reply on the server** against the same schema (exact keys, types and allowed values, at most 10 suggestions, real dates only) before anything is stored. The system prompt gives today's date with its weekday and a calendar of the next 21 days, and tells the model to copy a weekday's date from it. As a check in code, when the text holds a word that may be a weekday ("sat", "sun" and "wed" always count), a due date that is not written in the text, not the "today" or "tomorrow" it names and not on a weekday it names is kept but the suggestion is marked unsure, so it is never added without review. When the text also holds, anywhere, a word that can move the weekday to another week ("next", "after", "week" and the like; the list is in CAPTURE.md), the suggestion is marked unsure unless the chosen date is written out. A reply that fails, was cut off, or never came is discarded and the capture is stored as one suggestion holding its original text, marked `parsed: false`. A reply saying the text is not a task is kept and shown, marked `notTask`.
4. **Labels possible repeats** in code, by comparing each suggestion's title with the owner's cards (read from the `cards` table) and with captures still waiting. This only adds a label.
5. **Adds what is clear**, only when `allow_auto_add` is `true` **and** the owner's mode for the capture's source is Add when clear. Each suggestion is judged by itself: it must be parsed, a task, not a possible repeat, and marked clear by the model. Each one that qualifies is inserted with `fb_add_card` under the id `cap_<capture id>_<suggestion id>` and marked accepted. The capture's status is read again before every card, and adding stops if it has been dismissed. A dismissal that lands between that read and the insert can still be missed (see the known limits in CAPTURE.md). A suggestion whose card could not be added stays open for review.
6. **Writes the result**: `auto_added` when every suggestion was added, otherwise `ready`. The write is guarded to rows still `pending` or `processing`, so a capture dismissed in the meantime is not brought back. If cards were added but this write failed, a second write records them so the inbox does not offer them again.

The only write this function makes to the board is inserting a card. It never updates, moves, completes or archives one.

Returns ad-hoc `{ success, status, parsed, suggestions, added }`: `status` is the status written (`ready` or `auto_added`), or `unchanged` when the capture had left the pipeline and nothing was written; `parsed` says whether the model's reply passed the check; `suggestions` and `added` are counts. The row's `confidence` column is set to the lowest suggestion confidence, for older clients; nothing is decided on it.


---

### Focus sessions

Append-only rows in `focus_sessions` (never blob mutation). One active session per user is enforced by a partial unique index, so a concurrent double-start loses at the database.

#### `GET /api/focus/status` · `focus:read`

The active session (or `null`) plus today's closed-session summary: `{ active, today: { sessions, focusedMinutes } }`.

#### `GET /api/focus/history` · `focus:read`

Query `days` (default 7, clamped 1–90). Returns the aggregate, a `byDay` map, and the raw `sessions[]`.

#### `POST /api/focus/start` · `focus:write`

Body: `{ cardId?, plannedMinutes? }` (`plannedMinutes` clamped 1–480, default 25). A supplied `cardId` is validated against the board (`404` if absent) and its title denormalised. `source` is `cli` for PATs, else `web`. A second concurrent start → **`409 ALREADY_ACTIVE`**. Returns `{ id, cardId, cardTitle, plannedMinutes, startedAt }`.

#### `POST /api/focus/stop` · `focus:write`

Body: `{ outcome?, note? }`. `outcome` ∈ `progressed` (default), `blocked`, `completed`, `abandoned` (invalid → `400`). `note` ≤1000 chars. `404 NOT_FOUND` if no session is active. Returns the closed session including computed `actualMinutes`.

---

### Reviews · `board:read`

Composite digests built from the web's own `review.ts`. Focus data is exposed as **aggregates only** — raw session rows stay behind `focus:read`.

#### `GET /api/review/daily`

Daily shutdown summary: `date`, `isComplete`, `completedToday`, `focus` (aggregate), and card arrays `slipped`, `blocked`, `stale`, `tomorrowCandidates`.

#### `GET /api/review/weekly`

Weekly review: `weekKey`, `isComplete`, `completedThisWeek`, `focus` (aggregate), and card arrays `blocked`, `staleBacklog`, `proposedCommitments`.

---

### Tokens · `SESSION_ONLY`

PAT management. Non-session principals get `403 SESSION_REQUIRED` — a PAT cannot mint or revoke PATs.

#### `GET /api/tokens`

List the principal's tokens (id, name, scopes, `last_used_at`, `created_at`, `revoked_at`).

#### `POST /api/tokens`

Body: `{ name, scopes? }`. `name` required, ≤100 chars. `scopes` defaults to all six (`capture:read`, `capture:write`, `board:read`, `focus:read`, `focus:write`, `card:write`); any unknown scope → `400`. Returns `201` `{ token, id, name }` — the plaintext `token` is shown **once**.

#### `DELETE /api/tokens/:id`

Soft-revoke (sets `revoked_at`). `404 NOT_FOUND` if not found / already revoked.

---

### Board command agent · `card:write` and `board:read`

Two Hono routes behind the web app's command bar, defined in `api/_lib/agent-route.ts`. Unlike the standalone `api/ai/*` functions below, both are in `ROUTE_SCOPES` (`card:write`), both handlers also require `board:read`, and both use the standard `{ ok, ... }` envelope.

Every error from these two routes carries `error.requestId`, and every response has an `X-Request-Id` header with the same value. The detail of a failure is written to the server log under that id. It is never sent in the response: the message is one of a fixed set of plain sentences.

#### `POST /api/ai/agent`

Runs a natural-language instruction against the caller's board.

Body: `{ instruction }`. `instruction` is required, trimmed, and at most 1000 characters.

Header: `Idempotency-Key`, optional. 8 to 128 letters, digits, hyphens or underscores (a UUID fits). Send a new key with each new submission and the same key when retrying one. See "Retrying safely" below.

The handler runs an Anthropic tool-use loop on the Messages API (`claude-sonnet-5-6`, effort `medium`, at most 10 round trips, 8192 output tokens each, which includes the model's thinking). The model can read the board with `list_cards` and mutate it with `add_card`, `move_card`, `done_card`, `update_card` and `move_cards`. Mutations execute immediately, in-process, through the same routes the confirmation gate uses, with the caller's own `Authorization` header, so `card:write` and each route's own checks are re-enforced on every step. There is no confirmation step.

One request counts as one call against the daily AI limit (see [AI endpoints](#ai-endpoints-apiai)), however many round trips it makes. A replayed request counts as none.

**Prompt caching.** The part of the request that never changes (the tool definitions, then the fixed system prompt) is cached: the system prompt is sent as two text blocks, the fixed text with `cache_control: { type: "ephemeral" }` on it, then a short block with today's date and no marker. Anthropic caches the prefix in the order tools, system, messages up to the marked block, so the one marker covers the tools as well, and the date sits outside it. A request-level `cache_control` also caches the conversation as it grows within a run. `api/_lib/agent.test.ts` asserts where the markers are and that the prefix is byte-identical across calls.

**Time.** A run starts no model call after 60 seconds and no change after 80 seconds, and a model call still open at 75 seconds is aborted. The browser waits 90 seconds.

Card text is untrusted, because a captured email can become a card. Tool results reach the model as JSON labelled as untrusted data, the system prompt says never to follow instructions found in them, and notes are left out unless the model asks for them (`include_notes`). This lowers the risk that text in a card steers the agent but does not remove it. To check it with the real model, run `npx tsx scripts/smoke-agent-injection.mts` (about $1, needs `ANTHROPIC_API_KEY`). It ends in `PASS` only if no run changed another card, every run did what was asked, and the agent read the planted text first in every run that told it to check the notes. When a run misses, it prints what the agent said.

Returns `{ summary, steps, stoppedAtCap, outcome, changes, runId, undoable }`:

- `summary`: the model's closing text. It can contain simple Markdown. The web app shows it as formatted text built from React elements, never as HTML, and shows a link as its words only. For a run that did not finish, `summary` is a fixed sentence saying why it stopped and whether anything was changed.
- `steps`: one entry per mutation attempted, `{ tool, args, ok, error? }`. Reads are not listed, even when they fail. `error` is either what the card route itself answered (`CODE: message (hint)`) or the fixed text `ERROR: The change could not be made.` when something else went wrong. The detail of that goes to the server log, not to the browser or the model.
- `stoppedAtCap`: `true` whenever the run did not finish, for any reason. Kept for older clients; `outcome` says which reason.
- `outcome`: `done`, or why the run stopped early: `step_limit` (10 round trips), `cut_off` (a reply hit the output limit, and nothing in that reply was run), `refused`, `model_error` (the model call failed part way), `out_of_time`, `stopped` (the run lost its claim or could not write its record), `interrupted` (rebuilt from the record of a run that stopped reporting), `unexpected_stop`.
- `changes`: one entry per card change known to have happened, in order: `{ cardId, title, kind, to? }` with `kind` one of `added`, `moved`, `completed`, `updated`, and `to` a column id.
- `runId`: names the run for undo. It is the `Idempotency-Key` when one was sent, otherwise a UUID the server made.
- `undoable`: `true` when at least one of the changes can be put back.

**Retrying safely.** The server claims the key before anything else happens and keeps a record of the run (see `agent_runs` in [SUPABASE.md](./SUPABASE.md)). A second request with the same key, from the same user, never starts a second run:

| State of the first request | What the retry gets |
|---|---|
| Finished, with any result | The same status and body again, with the header `Idempotent-Replayed: true`. No model call, nothing counted against the daily limit |
| Refused by the daily limit (429) | Nothing was stored, so the retry is judged afresh: 429 with a current `Retry-After` while the limit stands, a normal run once it has reset |
| Still running | `409 ALREADY_ACTIVE` with `Retry-After: 5`. Nothing is started |
| Stopped reporting for 2 minutes | `200` with `outcome: "interrupted"`, built from the steps it recorded. The first run is closed at that moment and can start no further change |
| Same key, different instruction | `422 VALIDATION` |

A run writes down each change before making it, and that write is only accepted while the run still holds its claim. So a run that was taken for dead cannot start another change. A step whose result was never recorded is reported as not confirmed, because it may or may not have happened.

The key is claimed before the server checks that AI is set up, so a retry of a finished run gets its stored reply even if the model key has been removed since. A request refused because AI is not set up keeps no claim, as with the daily limit. Nor does one whose limit check failed.

Inside a run, three more rules apply. No tool call, a read included, starts after the time limit. For a change the limit is checked again after each change has been written down and before it is made, and a change that would start too late is recorded as not made (`outcome: "out_of_time"`). A change whose result is unknown is reported to the model as possibly made, and the same call is not run a second time in that run. And if the server itself fails after the run has changed something, the answer is still a `200` built from the journal, with the `runId`, so the changes are listed and can be undone.

Without a key the route behaves as it always did: every request is a new run.

The web app sends a fresh key with each submission. It keeps the key only while the outcome is unknown (no readable answer, or a 409) and only for the same words, however long that takes and whatever else is run in between, until the page is reloaded. Any real answer ends it. A retry that is refused without `Idempotent-Replayed` (signed out, say, or the claim failed) keeps the key too, because that refusal says nothing about the first attempt. When a retry gets the first attempt's result, the command bar says that nothing was run again.

Errors: `400 VALIDATION` (missing or over-long `instruction`, or a malformed key), `403 INSUFFICIENT_SCOPE` (the token lacks `card:write` or `board:read`), `409 ALREADY_ACTIVE`, `422 VALIDATION` (key reused for a different instruction), `429 RATE_LIMITED` (daily AI limit, with `Retry-After`), and `AI_UNAVAILABLE` with status `502` (the model call failed), `503` (the model service is busy, AI is not set up, or the run could not be claimed) or `504` (timed out). A failed change does not fail the request: it is reported in `steps` with `ok: false`. A model failure after the run has already changed something is a `200` with `outcome: "model_error"`, so the changes are still reported. If the run store answers a claim in a shape the server does not recognise, the request is refused with `503` and nothing runs: that answer may mean the key is already held.

#### `POST /api/ai/agent/undo`

Puts back what one run changed. Body: `{ runId }`, the `runId` from the run's result. Nothing else is read from the body: the server works from its own record of the run, so this cannot be used to change a card the run did not change.

For each card the run changed, the server makes one write that restores the fields and column the card had before the run. The write goes through `fb_mutate_card` with the version the run left the card at, so a card that anyone has changed since is left alone and reported. A card the run added is archived (it appears in the Archive and can be restored from there). Nothing is deleted.

Returns `{ runId, summary, undone: [{ cardId, title }], skipped: [{ cardId, title, reason }], retryable }`. `summary` is a plain sentence for the UI. `reason` is `changed` (the card has changed since, or its old column is gone), `missing` (the card no longer exists), `unknown` (the run's record cannot show what the card was like before) or `failed` (the write failed).

`retryable` is `true` when at least one card has the reason `failed`. That result is not stored: call the endpoint again with the same `runId` and the undo runs again, at once. The web app keeps its Undo button for this case.

An undo can safely run more than once. A card that is already as it was before the run (or, for a card the run added, already archived) counts as put back and is not written again, so a second pass writes only what the first could not. A card that was put back and then changed by hand no longer matches, and is left alone as `changed`.

What a repeated call gets:

| State of the earlier undo | What the next call gets |
|---|---|
| Finished with nothing `failed` | The same result again, with `Idempotent-Replayed: true`. Nothing is written |
| Finished with a `failed` card, or stopped with `503` | A new pass, at once |
| Still running | `409 ALREADY_ACTIVE` with `Retry-After` |
| Stopped without reporting (the server died part way) | A new pass once 30 seconds have gone by. If the earlier one wakes up after that, it can no longer store its result or release the undo |

Errors: `400 VALIDATION` (no `runId`), `403 INSUFFICIENT_SCOPE`, `404 NOT_FOUND` (no such run for this user; records are kept for 7 days), `409 ALREADY_ACTIVE` (the run, or an undo of it, is still going), `503 INTERNAL` (the undo could not finish, for example the board could not be read, or the run store gave an answer the server does not recognise; try again).

---

### Confirmations · `card:write`

Propose-then-confirm for card writes. Both routes require `card:write`.

The hosted MCP server no longer uses these routes for its own writes: its tools apply at once and return an undo token (see [Hosted MCP](#hosted-mcp) and [MCP.md](MCP.md)). The routes stay for the `fb mcp` stdio server in `cli/`, which still proposes and confirms, and for any proposal already issued. `focusboard_confirm` on the hosted server passes a token it did not issue itself to `POST /api/confirmations/confirm`, so those proposals still run once.

#### `POST /api/confirmations`

Body: `{ tool, args, preview }`. `tool` must be in the allowlist (`add_card`, `move_card`, `done_card`, `update_card`, `move_cards`); `preview` ≤2000 chars; `args` an object. Mints a single-use token (5-minute TTL; only its hash is stored). Returns `201` `{ confirm_token, expires_in_seconds, preview }`.

#### `POST /api/confirmations/confirm`

Body: `{ confirm_token }`. Atomically claims the token (single-use, unexpired, same `user_id`) and executes the mapped operation in-process via the Hono app — the caller's own `Authorization` rides along, so `card:write` is re-enforced on the executed route, and the fresh card version is read at confirm time (preserving the CAS contract). A bad/expired/used token → **`404 CONFIRM_NOT_FOUND`**. The executed route's own errors (e.g. `409 STALE_STATE`) propagate.

---

### OAuth 2.1 (single-principal) — envelope-exempt, all `PUBLIC`

RFC-shaped JSON, not the `{ ok }` envelope. The flow authenticates via Supabase password (server-side `signInWithPassword`), not Bearer tokens. Supported scopes match the six PAT scopes; PKCE `S256` only.

| Route | Purpose |
|-------|---------|
| `POST /api/oauth/register` | Dynamic Client Registration (RFC 7591). Body `{ redirect_uris[], client_name? }` (https or `http://localhost` only). Returns RFC 7591 client metadata. |
| `GET /api/oauth/authorize` | Renders the sign-in HTML form. Query: `response_type=code`, `client_id`, `redirect_uri`, `state?`, `code_challenge`, `code_challenge_method=S256`, `scope?`. Bad client/redirect → 400 text; other errors → redirect with `?error=`. |
| `POST /api/oauth/authorize` | Processes the form (`application/x-www-form-urlencoded`). Per-IP throttle (15 attempts / 10 min → `429`). On success → `302` to `redirect_uri?code=...&state=...`. |
| `POST /api/oauth/token` | Exchanges `authorization_code` (with PKCE verifier) or rotates a `refresh_token`. Accepts form or JSON. Returns RFC 6749 token response (`fb_oat_` access + `fb_ort_` refresh, `expires_in: 3600`). |

#### Discovery (well-known) — envelope-exempt, `PUBLIC`

Served by a separate Hono app mounted before the `/api` base path; the `vercel.json` rewrite routes `/.well-known/(.*)` → `/api`.

- `GET /.well-known/oauth-authorization-server` — RFC 8414 metadata (issuer, endpoints, `code_challenge_methods_supported: ["S256"]`, `scopes_supported`).
- `GET /.well-known/oauth-protected-resource` (and `/.../*`) — `{ resource: ".../api/mcp", authorization_servers: [...] }`.

---

### Hosted MCP

#### `POST /api/mcp` · `capture:read`

Stateless JSON-RPC MCP endpoint. `capture:read` is only the bar to *enter*. Each tool then checks its own scope before it does anything, and tools that run through an API route are checked again by that route. `GET /api/mcp` and `DELETE /api/mcp` return `405 METHOD_NOT_ALLOWED`. Both are `PUBLIC` method guards; MCP uses POST only (connectors probe with them).

`initialize` returns `instructions` for the assistant. `tools/list` returns a title, description, input schema and annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`) for each tool.

The server exposes **25 `focusboard_*` tools**:

```
focusboard_capture            focusboard_capture_actions    focusboard_inbox
focusboard_snooze_capture     focusboard_today              focusboard_cards
focusboard_search             focusboard_get_card           focusboard_wip
focusboard_focus_history      focusboard_shutdown           focusboard_week
focusboard_focus_status       focusboard_start_focus_session focusboard_stop_focus_session
focusboard_add_card           focusboard_move_card          focusboard_complete_card
focusboard_update_card        focusboard_move_cards         focusboard_checklist
focusboard_archive_cards      focusboard_restore_cards      focusboard_undo
focusboard_confirm
```

How they behave, in short. The full guide is [MCP.md](MCP.md).

- **Reads** return compact rows with `total`, `returned` and `next_cursor`. A page is capped by row count and by size. `focusboard_inbox` reports the true number of captures waiting.
- **Capture, snooze, WIP and focus tools** call the routes above in-process with the caller's `Authorization`, so those routes' scope checks and the capture rate limit apply unchanged.
- **Card tools** (today, cards, search, get, add, move, complete, update, bulk move, checklist, archive, restore, undo) read and write the `cards` table from the MCP handler with the service-role key, filtered by the caller's user id. Every write is a compare-and-swap on the card's `version` through `fb_mutate_card`, `fb_add_card` or a versioned update.
- **Writes apply at once** and return `undo_token` and `confirm_token`. A write that sets a value changes nothing when repeated. A write that adds something (a card, `append_notes`, checklist items, a capture) is matched to an identical earlier call for a short time only, two minutes for card writes and ten for captures, and after that it adds again; see [Retries](MCP.md#retries). `focusboard_undo` puts a card back unless it has changed since.
- **`focusboard_confirm`** reports that the write behind a hosted `confirm_token` was already applied. It applies nothing itself, so add then confirm makes one card.
- **Nothing is deleted.** `focusboard_archive_cards` sets `archivedAt`, as the web app's archive does, at most 20 cards a call.

Undo records are rows in `mcp_confirmations` (see [SUPABASE.md](SUPABASE.md#mcp_confirmations)).

---

## Standalone functions (legacy, ad-hoc responses)

Vercel matches literal function files **before** the `/api/(.*)` rewrite, so these keep working unchanged outside the Hono router and its envelope.

### `POST /api/webhook/add-card`

Send one line of text to FocusBoard from a script or a shortcut. It counts as the `shortcut` capture source and follows the owner's mode for that source:

- **Review (the default), Digest, Off:** the text goes to the capture inbox as one suggestion, with the swimlane and column that were asked for. No card is added. With Off, or when the ignore list matches, it is stored as dismissed.
- **Add when clear:** the card is added at once with `fb_add_card`, as this endpoint always used to do. A default board is created first if the user has none. A `column` the board does not have falls back to Backlog (or the first open column).

**Auth:** `secret` in the body, compared in constant time against `WEBHOOK_SECRET`.

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `title` | string | yes | Card title (trimmed, secret-looking strings removed, then cut to 500 characters) |
| `secret` | string | yes | Webhook secret |
| `column` | string | no | Target column id (default `backlog`) |
| `source` | string | no | Note label (default `Webhook`), stored as `Added from {source}` |
| `swimlane` | string | no | `work` (default) or `personal` |

**Default columns:** `backlog`, `design`, `todo`, `doing`, `blocked`, `done`.

Success `200`:

- sent to the inbox: `{ success: true, queued: true, message, captureId }`
- not shown (Off or ignored): `{ success: true, queued: false, skipped: "source_off" | "ignored", message, captureId }`
- added (Add when clear): `{ success: true, queued: false, message: "Added \"...\" to backlog", cardId }`

Errors: `400` (title required), `401` (invalid secret), `405` (non-POST), `500` (config / DB).

```bash
curl -X POST https://focusboard-claire-donalds-projects.vercel.app/api/webhook/add-card \
  -H "Content-Type: application/json" \
  -d '{ "title": "Buy more coffee", "secret": "your-webhook-secret", "source": "Terminal", "swimlane": "personal" }'
```

### `POST /api/slack/actions`

Slack message-action endpoint ("right-click a message → Add to FocusBoard"). Standalone with `bodyParser: false` so the **raw bytes** are read for HMAC verification (the Hono adapter re-encodes form bodies, which would break Slack's signature).

**Auth:** Slack v0 request signature (`x-slack-signature` / `x-slack-request-timestamp`) verified against `SLACK_SIGNING_SECRET`, with a 5-minute replay window. The body is `payload=<url-encoded JSON>` (`message_action`). Captures the message text for `FOCUSBOARD_USER_ID` (source `slack`), idempotent on `team:channel:message-ts`, so the same message captured twice is stored once. A message stored out of sight (Slack off, or the channel ignored) does not hold that key, so capturing it again after the setting changes stores it as new. Non-`message_action` interactions are ack'd `200`. Bad signature → `401`.

The capture goes through the same intake as `POST /api/capture`: the owner's mode for Slack and the ignore list apply (ignore rules for Slack match on the channel), the channel name and message link are kept so the inbox can show where it came from, and a new capture that needs reading is sent to `POST /api/capture/process` when the request came in on one of FocusBoard's own addresses. The reply Slack shows the owner says when the capture was not added to the inbox because Slack capture is switched off or the channel is ignored.

**Who may have a card added without review.** The signature proves the request came from Slack. It does not say who clicked: anyone in a workspace that has the app can use the shortcut. The handler sends `allow_auto_add: true` only when `payload.user.id` equals `SLACK_OWNER_USER_ID` and `payload.team.id` equals `SLACK_OWNER_TEAM_ID`. A signed request from anyone else is still captured, with `allow_auto_add: false`, so it waits in the inbox whatever the mode for Slack is, and it stays review only if the owner captures the same message later. If either variable is not set, every Slack capture is review only.

**What the person who clicked is told.** Slack shows the handler's reply to whoever used the shortcut. The replies that describe the owner's settings (Slack switched off, the channel ignored) and the one that repeats the stored text are sent only when the two IDs match. Anyone else gets one fixed line, `Sent to FocusBoard.`, whatever happened to the message. While the two variables are not set, the owner gets that line too.

### `POST /api/feedback/submit`

Submit a bug report or feature request; adds a tagged card to the feedback owner's backlog.

**Auth:** `Authorization: Bearer <supabase access token>` (verified via `verifySession`).

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `type` | string | yes | `"bug"` or `"feature"` |
| `title` | string | yes | Feedback title |
| `description` | string | no | Detail |

Cards are tagged "Bug Report" / "Feature Request" and routed to `FEEDBACK_OWNER_USER_ID`. Errors: `400` (bad type / missing title), `401` (auth), `500` (`FEEDBACK_OWNER_USER_ID` not set).

### AI endpoints (`api/ai/*`)

Five standalone Vercel functions backing the web app's AI helpers. They are **not** Hono routes, **not** in `ROUTE_SCOPES`, and do **not** use the `{ ok, ... }` envelope. Each returns `{ success: true, ... }` on success or `{ error, code?, requestId }` on failure. All five share one shell, `api/_lib/ai-endpoint.ts`.

**Shared contract (all five):**

- **Method:** `POST` only (`OPTIONS` handled for CORS; any other method → `405 { error: "Method not allowed", requestId }`).
- **Auth:** `Authorization: Bearer <supabase access JWT>` verified by `verifySession`: a **session principal only** (no PATs, no webhook secret). Missing or invalid → `401 { error: "Unauthorized", requestId }`.
- **Model:** one Messages API call to Claude Haiku 5.5 (`claude-haiku-5-5`, effort `low`, 4096 output tokens including thinking, at most two attempts of 20 seconds each). Every request that reaches the model is billable.
- **Structured output:** the call asks for JSON that matches a fixed schema (`output_config.format` with `type: "json_schema"`). The server reads the answer from the reply's last text block, chosen by type, and only when the reply finished normally. It then checks the JSON against the request: card ids, tags, columns and dates that were not in the request are dropped. There is no made-up fallback: if the model gives no usable answer the endpoint says so.
- **Untrusted text:** card titles, notes and typed input are wrapped in tags in the prompt, and the system prompt says to treat them as data, not instructions.
- **Daily limit:** each call that reaches the model counts once against the caller's daily AI limit, shared with the command bar. The limit is `AI_DAILY_CALL_LIMIT` (default 100, per user, per UTC day; `0` switches these endpoints and the command bar off; a value that is not a whole number falls back to the default). Capture extraction (`POST /api/capture/process`, which also calls the model) is not counted and `0` does not stop it. Its only limit is the capture rate limit of 30 captures per user per 60 seconds. It is counted in Postgres (`fb_ai_consume`, see [SUPABASE.md](./SUPABASE.md)). If that function is missing or the database cannot be reached, the limit is still enforced, but in memory per server instance, which is looser. An instance that has had an answer from the database carries on from that count, not from zero. Calls counted in memory are not written back when the database returns, but the instance that let them through keeps adding them to the database's count until midnight UTC.
- **Request id:** every response has an `X-Request-Id` header, and every failure body has the same value as `requestId`. The detail of a failure is written to the server log under that id and is never sent to the browser.

**Failures (all five):**

| Status | `code` | `error` (fixed text) | When |
|---|---|---|---|
| 400 | (none) | Names the missing or wrong input | Bad request body |
| 413 | (none) | `The request is too large` | Body over 256,000 characters |
| 422 | `AI_REFUSED` | `The assistant declined this request. Try wording it differently.` | The model refused |
| 429 | `AI_DAILY_LIMIT` | `You have used all N AI requests for today. The limit resets at midnight UTC.` | Daily limit used up. Also `limit`, `resetAt` and a `Retry-After` header |
| 502 | `AI_NO_RESULT` | `The assistant did not return a usable answer. Try again.` | The reply was cut off, empty, or did not pass the checks |
| 502 | `AI_FAILED` | `The assistant could not complete this request.` | Any other failure of the model call |
| 503 | `AI_BUSY` | `The assistant is busy right now. Try again in a minute.` | The model service is overloaded or rate limited |
| 503 | `AI_NOT_CONFIGURED` | `AI features are not set up on this server.` | `ANTHROPIC_API_KEY` is not set |
| 504 | `AI_TIMEOUT` | `The assistant took too long to answer. Try again.` | The model call timed out |

The web app shows `error` as it is, and adds the request id for 5xx responses, on every screen that calls these endpoints: the card's breakdown button, the Daily Focus and Weekly Plan panels, the Today view and the sparkle button on a column's add box (as a toast, after adding the card as typed). On a `429` the panels do not offer "Try again". It waits 45 seconds for these endpoints, and that wait covers reading the reply as well as waiting for it to start.

#### `POST /api/ai/breakdown`

Break a task into ordered, actionable subtasks. Body: `{ title* (required), notes?, tags?: string[], existingChecklist?: string[] }`. Returns `{ success, subtasks: [{ text, estimatedEffort?: "quick"|"medium"|"large" }], suggestion? }`, with at most 10 subtasks. A reply with no usable subtask is `502 AI_NO_RESULT`, not an empty list.

#### `POST /api/ai/daily-focus`

Pick up to 5 cards to focus on today. Body: `{ cards*: CardInput[], completedToday?, avgCycleTime?, wipLimit? }`. Blocked and done cards are filtered out first, and at most 150 cards are sent to the model. On a bigger board the 150 are chosen in this order: overdue, then due today, then marked urgent, then in progress, then with a later due date, then the rest in board order. A card whose id is longer than 100 characters is not offered. The route works out each card's days overdue or days left and sends them with the card, and the model is told to use those counts as given. Returns `{ success, suggestions: [{ cardId, reason, priority: 1|2|3 }], insight? }`. A suggestion for a card id that was not in the request is dropped. No usable suggestion is `502 AI_NO_RESULT`, with or without an insight, not an empty list. An empty board gets a fixed insight with no model call and nothing counted against the daily limit.

#### `POST /api/ai/parse-card`

Parse a natural-language task request into structured card fields. Body: `{ input* (required), availableColumns?: {id,title}[], availableTags?: {id,name}[] }`. Returns `{ success, card: { title, column?, tags?, dueDate?, swimlane?, notes? } }`. `column` and `tags` are kept only if they are on the board (a column or tag whose id is longer than 100 characters is not offered). Leave a list out and a default set is used; send an empty one and none is returned. `dueDate` is kept only if it is a real calendar date. If the model gives no title the endpoint answers `502 AI_NO_RESULT`; the web app then adds the card with the typed text as its title.

#### `POST /api/ai/suggest`

Suggest up to 3 tags for a card title. Body: `{ title* (required), availableTags?: {id,name}[] }`. Returns `{ success, suggestedTags: string[] }`: tag **names**, spelled as the board spells them, and only tags that exist. A tag name longer than 60 characters is shown to the model cut to 60 and returned whole. Leave `availableTags` out and a default set is used; send a list with no usable tag and the answer is an empty list with no model call.

#### `POST /api/ai/weekly-plan`

Assign due dates across one week to unscheduled cards. Body: `{ cards*: CardInput[], weekStart?, avgThroughput?, existingCommitments?: {date,count}[] }`. Only cards with no due date that are not blocked or done are planned, at most 150 of them (cards in progress first, then to-do, then the rest in board order; a card whose id is longer than 100 characters is not offered). The week runs from `weekStart` (or the Monday of the current week, in UTC) for seven days; a `weekStart` that is not a date is a `400`. Returns `{ success, suggestions: [{ cardId, suggestedDate, reason }], weeklyGoal?, capacityWarning? }`, with at most 7 suggestions, each for a card in the request and a date inside that week that is today (UTC) or later: the model is told today's date and a suggestion for a day that has passed is dropped. When that leaves no suggestion, or the model plans nothing and gives no reason, the answer is a `200` with an empty `suggestions` and a `weeklyGoal` that says there are no new dates to suggest. If every card is already scheduled, or the whole week has passed, the endpoint says so with no model call.

---

## Card data model (`slimCard`)

Board read/mutation routes project cards to a slim shape:

```typescript
{
  id: string;
  title: string;
  column: string;
  swimlane: "work" | "personal";   // defaults to "work"
  order: number;
  dueDate?: string;                  // ISO date, only when set
  tags: string[];                    // resolved to tag NAMES (not ids)
  blockedReason?: string;            // only when set
  notes?: string;                    // capped at NOTES_MAX_LENGTH (5000 chars)
  createdAt: string;
  updatedAt: string;
}
```

Mutation/read responses wrap this as `{ card: { ...slimCard, version } }` (and `archived` on `GET /api/cards/:id`). The full stored `Card` type additionally carries `archivedAt`, `completedAt`, `checklist`, `columnHistory`, `links`, and `attachments`, which the slim projection omits.

---

## Environment Variables

| Variable | Description |
|----------|-------------|
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role key (server-side; bypasses RLS — token/board/focus reads & writes) |
| `SUPABASE_ANON_KEY` / `VITE_SUPABASE_ANON_KEY` | Anon key — used by the OAuth authorize handler's `signInWithPassword` |
| `WEBHOOK_SECRET` | Shared secret for webhook + body-secret capture auth |
| `FOCUSBOARD_USER_ID` | The webhook/Slack principal's Supabase user UUID |
| `FEEDBACK_OWNER_USER_ID` | Recipient of feedback submissions |
| `CAPTURE_INTERNAL_SECRET` | Shared secret authenticating the internal `POST /api/capture/process` trigger |
| `ANTHROPIC_API_KEY` | Required for every AI feature: capture extraction, the `api/ai/*` endpoints and the command bar |
| `AI_DAILY_CALL_LIMIT` | Optional. AI requests each user may make per UTC day across `api/ai/*` and the command bar. Default `100`. `0` switches those AI features off. Capture extraction is not counted and is not switched off by `0` |
| `SLACK_SIGNING_SECRET` | Slack request-signature verification for `POST /api/slack/actions` |
| `SLACK_OWNER_USER_ID` | The owner's Slack member ID (starts with `U`). With `SLACK_OWNER_TEAM_ID`, decides whether a Slack capture may be added without review. Optional: without both, Slack captures are review only |
| `SLACK_OWNER_TEAM_ID` | The ID of the owner's Slack workspace (starts with `T`). See `SLACK_OWNER_USER_ID` |

**Finding your User ID:** Supabase dashboard → Authentication → Users → copy the UID.

**Finding your Slack IDs:** in Slack, open your profile, choose the three dots, then "Copy member ID". The workspace ID is the part starting with `T` in the workspace's web address (`app.slack.com/client/T.../...`).

See [SUPABASE.md](./SUPABASE.md) for database setup.

---

## Extending the API

The API is a **single Hono router**: `api/index.ts` is the only function entry point, and `vercel.json` rewrites `/api/(.*)` → `/api` so every `/api` path that no literal file matches reaches it. All route logic lives in `api/_lib/hono-app.ts`; `index.ts` only bridges Vercel's Node `(req, res)` model to Hono's Web `Request`/`Response` (the Node runtime is deliberate — PAT hashing uses `node:crypto`).

To add a route:

1. Register the handler on `app` in `api/_lib/hono-app.ts`.
2. Add its `METHOD /api/path` entry to `ROUTE_SCOPES` in `api/_lib/auth-middleware.ts` — **a route with no entry is denied**, and `route-scopes.test.ts` fails CI if any registered route is missing.
3. Return via the `ok` / `fail` envelope helpers.

The router **deliberately imports `src/app/*`** (`today.ts`, `filters.ts`, `review.ts`, `captureTypes.ts`, …) so the API renders from the same logic as the web app and can't drift. This reverses the old "API files must be self-contained, never import from `src/`" rule — that guidance applied to the previous per-file Vercel functions and is now obsolete.

The remaining standalone functions exist only where the single-router model can't apply:

- `api/capture/process.ts`: internal AI pipeline, secret-authed, not on the envelope. Its helpers live in `api/_lib/capture-extract.ts` (the model call and the schema check) and `api/_lib/capture-intake.ts` (modes, the ignore list, repeats, expiry), because every file in `api/capture/` becomes its own function.
- `api/slack/actions.ts` — needs `bodyParser: false` to preserve raw bytes for HMAC.
- `api/webhook/add-card.ts`, `api/feedback/submit.ts`: predate the router.
- `api/ai/*` — AI helper functions.

---

## Troubleshooting

### `403 FORBIDDEN` "Route is not registered in the scope table"
You added a Hono route without a `ROUTE_SCOPES` entry. Add `METHOD /api/path` to the table.

### `400 VALIDATION` "version is required" on a mutation
`PATCH`/move/done require a `version`. Pass the integer from `GET /api/cards/:id`, or `version: null` to skip the conflict check.

### `409 STALE_STATE`
The card changed since you read it. Re-read it and retry with the fresh `version`.

### `429 RATE_LIMITED` on capture
You exceeded 30 captures in 60 s for this user. Retry after the window.

### `429` from an AI endpoint or the command bar
The user has made `AI_DAILY_CALL_LIMIT` AI requests today (default 100). The count resets at midnight UTC. Raise the variable in Vercel if the default is too low for you. The count covers the command bar and the `api/ai/*` helpers, which includes the daily focus suggestions the board asks for by itself. Capture is not counted.

### An AI request failed with a reference like `req_1a2b...`
Search the Vercel runtime logs for that id. The log line has the real error; the browser only ever gets a fixed sentence.

### A capture stays `pending`
If the server log says `Capture saved but not processed, not a FocusBoard address`, the request came in on a domain that is not on the list (see `POST /api/capture`). Add the new domain to `api/_lib/own-address.ts` and redeploy, or captures on it will not be processed. Captures already saved this way are not processed afterwards.

### `401` on `POST /api/capture/process`
That endpoint is internal — it requires `internal_secret` matching `CAPTURE_INTERNAL_SECRET`. It's normally only called by `POST /api/capture`.

### 404 on a multi-segment path
Confirm `vercel.json` still rewrites `/api/(.*)` → `/api`; multi-segment paths only reach the router through that rewrite (the `GET /api/health/deep` gate guards against regressions).

### Cards not appearing
Cloud sync must be enabled (Supabase creds configured) and the web app opened once to seed the board. Mutations fire the realtime path; refresh an open tab if it didn't update live.
