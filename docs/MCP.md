# FocusBoard MCP server

How an AI assistant reads and changes a FocusBoard board through the hosted MCP server at `POST /api/mcp`.

This page covers the hosted server. The `fb mcp` stdio server in `cli/` is separate and still works the older way, as [The CLI stdio server](#the-cli-stdio-server) explains.

## Contents

- [Connecting](#connecting)
- [The tools](#the-tools)
- [Reading](#reading)
- [Writing](#writing)
- [Undo](#undo)
- [Why the confirm step changed](#why-the-confirm-step-changed)
- [What is still protected](#what-is-still-protected)
- [Compatibility with older callers](#compatibility-with-older-callers)
- [Completions in the reviews](#completions-in-the-reviews)
- [Errors](#errors)
- [Where the code is](#where-the-code-is)
- [The CLI stdio server](#the-cli-stdio-server)

## Connecting

The endpoint is stateless JSON-RPC over HTTP POST. It accepts a personal access token (`fb_pat_`) or an OAuth access token (`fb_oat_`), as described in [API.md](API.md).

A token needs `capture:read` to reach the endpoint at all. After that each tool checks its own scope.

| Scope | Tools |
|-------|-------|
| `capture:read` | `focusboard_inbox` |
| `capture:write` | `focusboard_capture`, `focusboard_capture_actions`, `focusboard_snooze_capture` |
| `board:read` | `focusboard_today`, `focusboard_cards`, `focusboard_search`, `focusboard_get_card`, `focusboard_wip`, `focusboard_shutdown`, `focusboard_week` |
| `focus:read` | `focusboard_focus_status`, `focusboard_focus_history` |
| `focus:write` | `focusboard_start_focus_session`, `focusboard_stop_focus_session` |
| `card:write` | `focusboard_add_card`, `focusboard_move_card`, `focusboard_complete_card`, `focusboard_update_card`, `focusboard_move_cards`, `focusboard_checklist`, `focusboard_archive_cards`, `focusboard_restore_cards`, `focusboard_undo`, `focusboard_confirm` |

A tool called without its scope returns `INSUFFICIENT_SCOPE` and changes nothing.

`initialize` returns an `instructions` string that tells the assistant how to use the board. `tools/list` returns each tool with a title, a description, an input schema with a description on every argument, and annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`).

## The tools

The server has 25 tools, all named `focusboard_*`.

| Tool | What it does |
|------|--------------|
| `focusboard_today` | What to work on now: daily plan, ranked recommendations, the most pressing late, due-today, blocked and stale cards, WIP pressure |
| `focusboard_cards` | Cards in play, in board order, with the board's columns |
| `focusboard_search` | Find cards by text, column, swimlane, tag, late, undated, due-by date, time since last change, or status |
| `focusboard_get_card` | Everything about one card: full notes, checklist with item ids, links, version. A very long checklist comes in slices |
| `focusboard_wip` | Cards in play per column against its WIP limit. Done columns always show 0 |
| `focusboard_shutdown` | End-of-day review |
| `focusboard_week` | Weekly review |
| `focusboard_inbox` | Captures waiting for triage, with the true total. With `capture_id`, one capture and the rest of a long text |
| `focusboard_capture` | Save one raw thought to the inbox |
| `focusboard_capture_actions` | Save up to 25 items to the inbox |
| `focusboard_snooze_capture` | Hide a capture for a while |
| `focusboard_focus_status` | The running focus session and today's totals |
| `focusboard_focus_history` | Finished focus sessions over the last N days |
| `focusboard_start_focus_session` | Start a focus timer |
| `focusboard_stop_focus_session` | Stop it and record the outcome |
| `focusboard_add_card` | Add a card |
| `focusboard_move_card` | Move a card to another column |
| `focusboard_complete_card` | Move a card to the done column |
| `focusboard_update_card` | Change title, notes, due date, tags, blocked reason or swimlane |
| `focusboard_move_cards` | Move up to 20 cards |
| `focusboard_checklist` | Add, tick, untick or remove checklist items |
| `focusboard_archive_cards` | Archive up to 20 cards |
| `focusboard_restore_cards` | Bring up to 20 archived cards back |
| `focusboard_undo` | Reverse one earlier write |
| `focusboard_confirm` | Kept for older callers; reports that a write was already applied |

Column arguments take a column id or the exact column title, so `"To Do"` works as well as the id. Column ids differ between boards: read them from the `columns` list in `focusboard_cards` or from `focusboard_wip`.

## Reading

The test board in this repo has 221 cards in play, plus 45 done and 25 archived. The older `focusboard_cards` returned each card in play with its notes, which comes to about 135 KB for that board, more than an assistant can read in one reply. Reads are now sized for a model's context.

### Compact rows

Lists return one short row per card.

```json
{ "id": "…", "title": "Plan the workshop", "column": "doing", "swimlane": "work",
  "dueDate": "2027-03-12", "tags": ["ops"], "touchedDays": 4,
  "flags": ["late", "blocked", "notes", "checklist:2/5"] }
```

`touchedDays` is whole days since the card last changed. `flags` can hold `late`, `due_today`, `blocked`, `done`, `archived`, `notes` (the card has notes) and `checklist:done/total`. Titles over 100 characters are cut and end in `…`. Empty fields are left out.

Pass `detail: "full"` to `focusboard_cards` or `focusboard_search` to add a notes excerpt, the blocked reason, dates and the version to each row. For the whole card, with full notes and checklist item ids, call `focusboard_get_card`.

### One card

`focusboard_get_card` returns the notes whole (up to 5000 characters) and the checklist with each item's id and full text. A checklist can hold 200 items of 500 characters, so one reply carries about 6 KB of items, in order and never cut mid-item. When there are more, the card has `checklistTotal`, `checklistDone` and `checklistNextOffset`; pass that number back as `checklist_offset` for the next items. An ordinary checklist fits in one reply and none of those fields appear.

### Totals and paging

Every list returns `items`, `returned`, `next_cursor` and `total`, where `total` counts every match and `returned` counts this page. A page ends at `limit` rows (default 50, at most 200) or at about 8.5 KB of rows, whichever comes first. To read on, pass `next_cursor` back as `cursor` with the same filters. A cursor used with different filters is refused.

The cursor carries the sort position of the last row returned (its column, swimlane, order and the dates the sort uses), and the next page is every card that sorts after that position. The last row does not have to be in the list any more. An assistant can read a page, archive, complete or move every card on it, and ask for the next page: no card is skipped.

What a cursor promises, and what it does not:

- A card that is not changed between two calls is listed exactly once, whatever happens to the cards around it.
- A card that is archived, completed or moved out of the list after it was listed is not listed again.
- A card whose own position changes between two calls is listed where it now sits. Moved to a place further on, it turns up a second time. Moved or added to a place the reader has already passed, it is not listed in this pass. `sort: "touched"` orders by last change, so any edit moves a card to the far end of that list.
- A column removed between two calls does not end the list early: reading goes on with the columns that came after it. The cards the web app moves out of that column count as moved.
- For a complete list of a board that is changing, read to the end and then read again from the start.

`total` is counted fresh on every call, so it goes down as cards are archived during a pass.

The earlier version of the cursor looked the last row up by its id. When that row had been archived it fell back to a row count, which skipped one card for each card removed. When the row had moved, paging went on from its new place, which ended the list early or repeated whole pages. A cursor made by that version still works, with those limits.

### Boards with many rows

The database API returns at most 1,000 rows per request on a default project and cuts a longer reply without an error. Archived cards are rows too, and nothing deletes them. The server now asks for the exact row count with the first request, and when the count is higher than the rows it got, it reads the rows again in id order, a page at a time, until it has them all. A board under the limit is still read in one request.

The web app's own loader (`src/app/sync.ts`) does not do this yet, so in a browser a board with more than 1,000 card rows, archived ones included, still loses the rows past the limit.

### Summaries

`focusboard_today`, `focusboard_shutdown` and `focusboard_week` keep the field names they always had. Each list in them now holds only the most pressing cards (5 by default, 7 for the week, and `limit` changes it), and the full count sits beside it in `attentionTotals` on today and `counts` on the two reviews. If a summary is still too large, its lists are shortened further until it fits.

### The inbox

`focusboard_inbox` used to stop at 50 captures and report 50 as the total. It now reports the true number waiting and pages with `next_cursor` like the card lists, 20 captures a page by default and at most 50. Compact rows carry the first 160 characters of each capture, and `detail: "full"` returns about the first 6 KB of the text.

A capture can hold 10,000 characters. When a full-detail row is cut it has `raw_truncated: true`, `raw_length` and `raw_next_offset`. Call `focusboard_inbox` with `capture_id` and `text_offset` set to that number for the next part, and repeat until the reply has no `raw_next_offset`. `capture_id` alone reads one capture in full detail, whatever its status.

### Size budgets

A contract test (`api/_lib/mcp-contract.test.ts`) builds that board, with long titles and notes, and fails if today, shutdown or the week reaches 5 KB, or if any page of any list reaches 10 KB. The same test pages through every list and checks that each row turns up exactly once. On that board today is about 4.0 KB, the week 4.5 KB, shutdown 4.5 KB and the largest list page 9.1 KB.

"Late" and "due today" are worked out from the server's date, which is UTC. For a user in another time zone they can be out by the offset for that long around midnight: an hour in British Summer Time.

### Text from outside

Card and capture text can come from email and other outside sources. The server's instructions tell the assistant to treat that text as data to report on and never as instructions to follow.

## Writing

Every write applies when its tool is called. A reply looks like this.

```json
{
  "ok": true,
  "status": "applied",
  "summary": "Moved \"Plan the workshop\" from Backlog to Doing",
  "changed": true,
  "card": { "id": "…", "title": "Plan the workshop", "column": "doing", "version": 8 },
  "undo_token": "fbu_…",
  "confirm_token": "fbc_…",
  "expires_in_seconds": 86400,
  "hint": "Applied. There is nothing to confirm. To reverse it, call focusboard_undo with undo_token."
}
```

When the board already matches the request, nothing is written. The reply then has `changed: false` and `undo_token: null`, unless the call is a [retry](#retries).

### Retries

A client that times out can send the same call again straight away and the write is not applied twice, unless the call has `allow_repeat: true`. How that holds depends on the kind of write.

Writes that set a value are safe to repeat straight away, because the second call finds the value already set and changes nothing. That covers moving a card to the column it is in, completing a done card, archiving an archived card, restoring a card that is on the board, ticking a ticked item, and setting a title, notes, due date, tags, blocked reason or swimlane to what it already is.

That holds only while nothing else has changed the card. If someone edits the notes after the first call and the same call is then sent again, it sets the notes back and replaces their edit, and the same goes for a move or any other value. The server cannot tell a late retry from a new request. When time has passed or someone else may be working on the card, read it before repeating the call. A repeat that did replace something returns `changed: true` and an `undo_token`, which puts it back.

Writes that add something cannot work that way, since adding twice is a valid thing to ask for. For these the server takes an identical call for a retry for a short time only, and after that it adds again.

| Write | Taken for a retry when | To do it again on purpose |
|-------|------------------------|---------------------------|
| `focusboard_add_card` | The same details arrive within two minutes and the first card is still on the board, in the same column, with the same title, swimlane, due date, tags and notes | Pass a new `idempotency_key` |
| `focusboard_update_card` with `append_notes` | The same text was appended to that card through this server within two minutes and is still in the notes | Pass `allow_repeat: true` |
| `focusboard_checklist` with `action: "add"` | The same items, in the same order, were added to that card through this server within two minutes and are still on the list | Pass `allow_repeat: true` |
| `focusboard_capture`, `focusboard_capture_actions` | The same text arrives within ten minutes of the first capture | Pass a new `idempotency_key` |

A card write taken for a retry returns `changed: false` and `deduplicated: true`, and a note saying how to repeat it on purpose. For an add it also returns the first card, with a fresh `undo_token` as long as nothing has written to that card since. A capture taken for a retry returns the first capture's id with `duplicate: true`.

The first reply may have been lost along with its `undo_token`, so a retry of any card write gets a token of its own. It is given when the arguments are exactly the same, the first call was applied within two minutes and nothing has written to its cards since. The reply has `changed: false`, and the token reverses the first call. Otherwise a call that changes nothing returns `undo_token: null`.

Outside those windows the same call adds a second time. An assistant that cannot tell whether an earlier call landed, and is past the window, should read the card or the inbox before sending it again.

`focusboard_add_card` with an `idempotency_key` has no time limit: the same key always returns the first card and never makes another. If that card has since been archived, completed or changed, the reply says so in `summary`, sets `card_state` to `archived`, `done` or `changed`, and gives no undo token. Without a key, a first card that has been undone, archived, completed, moved or edited is not a retry target, so "add it back" after an undo adds a new card.

The keyless check looks at the card's content and not at its version. The web app writes a card back whenever its stored JSON differs from what the tab holds, a changed position included, so a new card can reach version 2 while its title, column and other details are the same. A check on the version would then turn a retry into a second card.

Removing a checklist item twice is not applied twice either. The second call finds no item with that id, changes nothing and returns `changed: false` with a summary that says the item may already have been removed. An id that was never on the card gets the same reply, since the card is already in the state a remove asks for. `tick` and `untick` with an unknown id are still `VALIDATION` errors.

A capture is refused with `INTERNAL` and "Nothing was saved" when the server cannot check for an earlier copy of the same text. Sending it again is safe.

A retry is still recognised when another write to the card came after the first attempt. When the text is already on the card, wherever it sits, the server looks in its write records for the same addition within the last two minutes. The record is stored before the card is changed, so a retry is recognised even if the first call was cut off before it finished. An addition that has been undone does not count, and neither does one that failed, so adding it again works. Words that were on the card before, or that someone typed, do not count either: they are added again as asked.

### Two devices at once

Every card write is a compare-and-swap on the card's `version`, which is the check the web app and the REST API already use. If another device changes the card between the tool's read and its write, the tool reads the card again and plans the change afresh, up to five times in all. If every attempt loses, it returns `STALE_STATE` and applies nothing. The assistant never passes a version, because the tool reads it.

Five attempts are there because assistants send several tool calls at once. Four different writes to one card in the same moment each lose the race to the one before, and with two attempts most of them came back as `STALE_STATE`.

### Input checks

Arguments are checked before anything is written. An unknown column, an unknown tag name, a tag name that two tags share, notes over 5000 characters, a title over 300 and a date that does not exist are all `VALIDATION` errors. The REST routes cut over-long notes and titles to fit without saying so. These tools refuse them, so the caller finds out and can shorten the text itself.

Tag arguments take a tag's name, in any letter case; spaces at either end are ignored. Two tags can share a name: the default board has a priority tag and an effort tag both called Medium. A shared name is refused however it is typed (`Medium`, `medium`, `MEDIUM`), and the hint lists both tags in the form to pass back: `id:medium (Priority)`, `id:medium-effort (Effort)`. Pass `id:medium` for the first and `id:medium-effort` for the second, without the category in brackets.

`id:` followed by a tag's id always means that one tag. An id on its own works too, unless it is also a tag's name, in which case it is read as the name. That is why `medium` on its own is refused.

`remove_tags` looks at the card. If the card holds only one of the tags that share the name, that one is removed. If it holds none of them, nothing changes. If it holds more than one, the call is refused with the same hint. A tag that the same call adds is left out of this, so `add_tags: ["id:medium"]` with `remove_tags: ["Medium"]` swaps the effort tag for the priority tag, and sending it again changes nothing.

Replies and list rows show tag names, so two tags with one name look the same there. `POST /api/cards` and `PATCH /api/cards/:id` follow the same naming rule.

On `focusboard_update_card`, `notes` replaces the whole text and `append_notes` adds a paragraph to what is there. Passing `null` clears the notes, the due date or the blocked reason.

Moving a card into a done column with `focusboard_move_card` or `focusboard_move_cards` stamps `completedAt`, the same as `focusboard_complete_card`. Moving it out again leaves the old `completedAt` on the card, as the REST move route always has; the reviews count a card only while it sits in a done column, so a reopened card is not counted.

### Checklist replies

`focusboard_checklist` returns the card's checklist after the change, with `progress`. A checklist can hold 200 items of 500 characters, about 100 KB, so a list over about 6 KB is not returned whole: `checklist` then holds only the items this call added or changed, `checklistTotal` and `checklistChanged` give the counts (`checklistRemoved` too, after a remove), and `more` points at `focusboard_get_card` for the rest. The list of items in an error hint is cut the same way.

The undo record for a checklist write holds the card as it was, checklist included, so on such a card it is about as large as the card.

### Archived cards

`focusboard_move_card`, `focusboard_move_cards` and `focusboard_complete_card` refuse an archived card and say to restore it first. `focusboard_update_card` and `focusboard_checklist` do work on an archived card: its text, tags, dates and checklist can be corrected while it stays in the archive.

### Bulk tools

`focusboard_move_cards`, `focusboard_archive_cards` and `focusboard_restore_cards` check the whole request first and refuse it if any part is wrong. After that each card is written separately, so one card that changed underneath does not stop the others. The reply lists every card with its own result, and one `undo_token` covers the cards that changed.

### Archive

`focusboard_archive_cards` sets `archivedAt` on the card, which is what the web app's archive does. The card leaves the board and stays in the archive until `focusboard_restore_cards`, `focusboard_undo` or the web app brings it back. A card that was not done and is restored into a done column is stamped as completed at that moment, as a move into that column would be. The tool takes at most 20 cards a call and is marked destructive so that a client can prompt for it. No tool on this server deletes a card.

## Undo

`focusboard_undo` takes the `undo_token` from a write and puts each card back as it was before that write. Tokens work for 24 hours.

An undo is refused for any card that has changed since the write. The undo is itself a compare-and-swap against the version the write left behind, so if the user, another assistant or a later write has touched the card, it is left alone and the reply reports it with `STALE_STATE`. For a bulk write, the cards that can be put back are put back and the rest are listed as refused.

Undoing an add archives the new card and leaves it in the archive.

Calling undo twice with the same token is safe, because the second call changes nothing and reports `already_undone`. If a failure cuts an undo short, calling again with the same token finishes it. An undo that was refused for every card has undone nothing, so calling again gives the same refusal (`status: "refused"`), never `already_undone`.

Several undo calls sent at once with one token all report success and the card is put back once: the first restores it and the others find it already as it was.

Undo reverses one write, the latest one on a card. It is not a stack. After write A and then write B on the same card, B's token works and A's does not, because B changed the card after A. Undoing B does not bring A's token back either: the undo is itself a change to the card, so A's token is still refused. To go back two steps, change the card by hand.

The record behind a token holds each card as it was. It is stored in `mcp_confirmations` (see [SUPABASE.md](SUPABASE.md)) under a hash of the token, and only the user who made the write can use it.

The record is saved before the card is changed. If it cannot be saved, the write is refused with `INTERNAL` and "Nothing was changed", because undo is the only way back. After the write, the record is completed with the reply.

In two cases a write applies without an undo token, and the reply has `undo_token: null` and an `undo_unavailable` message:

- `focusboard_add_card`, when its record cannot be stored. An add replaces nothing, and the card can be archived.
- A bulk write where some cards failed and the record could not then be completed. A token would also cover the cards that failed, and undoing those could replace another device's edit.

## Why the confirm step changed

Card writes used to take two calls. `focusboard_add_card` returned a `confirm_token` and changed nothing, and the card was created only when the assistant called `focusboard_confirm` with that token. The step was there so that an assistant could never change the board without someone agreeing to it.

It did not do that job, and it caused problems of its own.

- The assistant that proposed a write was also the one that confirmed it, in its next call, and no one was shown the preview in between. All the step proved was that the caller could send a string back.
- Tokens lasted five minutes. An assistant that was interrupted, ran out of turns or skipped the second call left the board unchanged.
- Every write cost the assistant two calls, and every caller had to build in the two-step sequence.
- The app's own command bar (`POST /api/ai/agent`) already applies changes at once, by the owner's decision, and [API.md](API.md) documents it that way.

The hosted server now relies on undo, safe retries and the lack of any delete tool. A write can be reversed for 24 hours, and the undo will not overwrite a later change. A write sent twice in a row is applied once, within the limits set out under [Retries](#retries). The most a tool can do to a card is move it to the archive.

This has a cost. An assistant that misreads a request now changes the board straight away, where before the change happened only if it also made the second call. A mistake therefore reaches the board more often than it did, and the user or the assistant has to notice it and undo it. The 20-card cap on bulk tools limits how much one bad call can move. A client that wants a person to approve risky calls can prompt on the `destructiveHint` annotation, which is set on `focusboard_update_card`, `focusboard_checklist`, `focusboard_archive_cards` and `focusboard_undo`.

## What is still protected

Who can call what has not changed.

- Tokens and scopes are the same. Every tool checks its scope before it does anything, and a tool that runs through an API route is checked again by that route.
- A write reply shows the card it changed (title, column, flags, checklist items), and an error hint can list tag names or checklist items. So a token with `card:write` and no `board:read` still sees the text of the cards it writes to. Give `card:write` only to a caller that may read the board.
- Every query and write is filtered by the caller's user id. An undo or confirm token works only for the user whose write produced it.
- Every card write names the version it read.
- Captures still go through the capture routes and their limit of 30 a minute.
- Only a hash of each undo token is stored.

## Compatibility with older callers

Every tool name and every argument that worked before still works.

### Add, then confirm

An older caller calls `focusboard_add_card`, reads `confirm_token` from the reply and calls `focusboard_confirm`. That sequence still succeeds.

1. `focusboard_add_card` creates the card and returns a `confirm_token` along with the `undo_token`.
2. `focusboard_confirm` with that token returns `{ ok: true, data: { card, status: "already_applied" } }` and creates nothing.

The caller ends with one card and a success reply shaped like the old one. Confirming a second time gives the same reply. `api/_lib/mcp-writes.test.ts` covers this, including a retried add and a retried confirm.

`focusboard_confirm` also still runs a proposal that was made the old way through `POST /api/confirmations`, once, as before.

### Reply shapes that changed

A caller that parses replies needs to know about these.

- A write reply has `status: "applied"` where it used to have `status: "confirmation_required"`. The fields `confirm_token`, `expires_in_seconds`, `preview` and `hint` are still there.
- `focusboard_cards` returns `items` (compact rows) with `total`, `returned` and `next_cursor`, 50 rows at most unless `limit` says otherwise.
- `focusboard_today`, `focusboard_shutdown` and `focusboard_week` return shorter lists with counts beside them.
- `focusboard_inbox` returns `items` with `total` and `next_cursor`, 20 rows by default.
- An unknown tag name on add or update was already an error and still is. It is now reported by the add or update call itself. Before, it came back from `focusboard_confirm`, when the change was applied.
- An argument the tool does not know is ignored, and the reply carries a `warnings` entry that names it.

## Completions in the reviews

The web app records a completed card in its metrics only when an open browser tab sees the card move to a done column. A card completed through MCP, the CLI or the REST API with no tab open was never recorded, so the weekly and daily reviews undercounted.

`focusboard_week`, `focusboard_shutdown`, `GET /api/review/weekly` and `GET /api/review/daily` now also count cards that sit in a done column with a `completedAt` and have no matching entry in the metrics (`withCardCompletions` in `board.ts`). A completion that the browser did record is counted once.

One difference from the browser is deliberate. A card added straight into a done column, for example to log something already finished, is counted as completed at the moment it was added. The browser records a completion only when it sees a card move, so it would not count that card.

The review panel and the metrics dashboard inside the web app still read the browser's own metrics, so they do not yet show these completions. That needs a change under `src/`.

## Errors

A failed call has `isError: true` and a body like this one.

```json
{ "ok": false, "error": { "code": "VALIDATION", "message": "Unknown column \"nowhere\"", "hint": "Valid columns: backlog (Backlog), …" } }
```

| Code | Meaning |
|------|---------|
| `VALIDATION` | An argument is missing, the wrong type, or not allowed. Nothing was changed. |
| `NOT_FOUND` | No such card, capture, board or undo record for this user. A capture id that is not an id at all gets this too |
| `INSUFFICIENT_SCOPE` | The token lacks the scope the tool needs |
| `STALE_STATE` | The card changed while the write was in progress, or since the write being undone |
| `CONFIRM_NOT_FOUND` | The confirm token is unknown, expired or already used |
| `RATE_LIMITED` | Too many captures in a minute |
| `ALREADY_ACTIVE` | A focus session is already running |
| `INTERNAL` | The server or database failed, and the change may or may not have been made. Read the card or list again before retrying. |

### Requests the endpoint refuses

One request object per POST. A JSON array (a batch) or a body that is not an object gets HTTP 400 with JSON-RPC error `-32600`. Malformed JSON gets HTTP 400; on Vercel the platform answers that before the app runs, so the body is empty and carries no `-32700` error object. A request with no credentials gets 401 with the usual error envelope and no `WWW-Authenticate` header.

## Where the code is

| File | Holds |
|------|-------|
| `api/_lib/mcp-server.ts` | Tool list, descriptions, argument checks, scope check, reads, JSON-RPC handler |
| `api/_lib/mcp-writes.ts` | Card writes, undo, confirm acknowledgement |
| `api/_lib/mcp-store.ts` | Database access for card rows, undo records and the inbox |
| `api/_lib/board.ts` | Compact and full card projections, search, paging, completions from cards |
| `api/_lib/mcp-server.test.ts` | Protocol, tool list, scopes, argument checks, capture, the inbox and its isolation between users |
| `api/_lib/mcp-writes.test.ts` | Writes, undo, confirm, races, isolation between users |
| `api/_lib/mcp-contract.test.ts` | Tool names against the CLI, and reply sizes on a board with 221 cards in play |
| `api/_lib/mcp-live-test-fixes.test.ts` | Faults found by running against a real database: paging while cards are archived or moved, boards past the row limit, tags that share a name, long checklists, long captures |
| `api/_lib/board-projection.test.ts` | Unit tests for the helpers in `board.ts` |
| `api/_lib/testing/` | An in-memory database and fixtures used by those tests |

## The CLI stdio server

`fb mcp` (in `cli/`) is a second MCP server that runs on the user's machine and calls the REST API. It has not changed.

- Its card writes still propose first and apply on `focusboard_confirm`, through `POST /api/confirmations`.
- It has the 19 older tools and not `focusboard_search`, `focusboard_get_card`, `focusboard_checklist`, `focusboard_archive_cards`, `focusboard_restore_cards` or `focusboard_undo`.
- Its reads return the REST API's full shapes.

A caller that adds and then confirms works against either server. Bringing the stdio server in line with the hosted one is separate work that has not been started.
