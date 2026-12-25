# Spec: Edit and archive cards from the command line

## What
Two new `fb` commands. `fb edit` changes the title, notes, due date, tags or block reason of a card. `fb archive` takes a card off the board. A new API route, `POST /api/cards/:id/archive`, does the archiving.

## Why
A card added from the terminal cannot be corrected or removed there. Fixing a tag means calling the API by hand (issue #59).

The issue asks whether removing a card should delete it or archive it. This archives it. The web app already has an archive that cards can be restored from, so a mistake can be undone. A permanent delete would need a change to the database.

## Success Criteria
- [ ] AC1: `fb edit c-3 --title "New title" --notes "New notes" --block-reason "Waiting"` reads the card, then sends one change holding those three values and the version it just read, and nothing about the fields that were not named [unit]
- [ ] AC2: `--due` on `fb edit` takes `today`, `tomorrow` or `YYYY-MM-DD`, and sends the date as `YYYY-MM-DD` [unit]
- [ ] AC3: `--due none`, `--notes none` and `--block-reason none` each clear that field on the card [unit]
- [ ] AC4: `--tag` on `fb edit` adds a tag and keeps the tags the card already has; it can be used more than once, and a tag the card already has, or one named twice in the command, in capital or small letters, ends up on the card once [unit]
- [ ] AC5: `--untag` on `fb edit` removes a tag, in capital or small letters, and keeps the others; it can be used more than once and together with `--tag`, and removing the last tag leaves the card with none [unit]
- [ ] AC6: `fb edit` prints an error, exits with code 1 and sends no change when no option is given, the title is blank, the due date is empty, cannot be read or does not exist (such as 2026-02-30), the same tag is given to `--tag` and `--untag` in capital or small letters, or `--untag` names a tag the card does not have [unit]
- [ ] AC7: When the API answers that the card changed in the meantime, `fb edit` and `fb archive` each print that error with its hint, exit with code 1 and do not try again [unit]
- [ ] AC8: `POST /api/cards/:id/archive` with the card's current version stamps the card with the time it was archived, leaves its column and other fields alone apart from the last-updated time, and returns the card with `archived: true` and its new version [unit]
- [ ] AC9: `POST /api/cards/:id/archive` on a card that is already archived changes nothing and answers 200 with the card, `archived: true` and its version, whatever whole number or `null` is sent as the version, even an old one [unit]
- [ ] AC10: `POST /api/cards/:id/archive` answers 400 with no version, 409 `STALE_STATE` with an old version of a card that is not archived, 404 for a card that does not exist, and 403 for a token without `card:write`, and archives nothing in any of these cases [unit]
- [ ] AC11: `fb archive c-3` reads the card, archives it with the version it just read, and prints the card's title and that it can be restored from the archive in the web app [unit]
- [ ] AC12: `fb archive` on a card that is already archived says so, exits with code 0 and sends no archive request [unit]
- [ ] AC13: With `--json`, `fb edit` and `fb archive` print only `{ "ok": true, "data": { "card": ... } }`, with the card's full id [unit]
- [ ] AC14: On the live site, a test card made with `fb add` can be edited in every field, archived, seen in the web app's archive and restored from there [manual]

## Constraints
- Both commands take a full card id or a `c-N` alias, like `fb move`.
- `none` clears a field in capital or small letters. An empty or blank `--notes` or `--block-reason` also clears that field.
- A tag that does not exist on the board is refused by the API, as it is today. The command prints that error and nothing changes.
- Tags the card already has are sent back as they were read, never dropped silently. `--tag` with a tag already on the card counts as an edit and succeeds.
- Without `--json`, `fb edit` prints the title the card had when it was read, the new title if that changed, and the fields it changed, named as `title`, `notes`, `due date`, `tags` and `block reason`. With `--quiet`, neither command prints anything on success, like `fb move`.
- Clearing or changing the block reason does not move the card to another column.
- The archive route follows the same version rule as `/move` and `/done`: a whole number is checked, `null` skips the check, and leaving it out is an error. A missing or malformed version is an error on an archived card too.
- `fb edit` on an archived card edits it and leaves it archived.
- Archiving goes through the existing `fb_mutate_card` database function. No migration.
- `PATCH /api/cards/:id` and the other card routes do not change. `PATCH` still does not accept an archive field.
- `fb add`, `fb move`, `fb done` and `fb block` do not change.
- No new dependency.
- The docs cover both commands, the new route, and that `--tag` adds to a card's tags while `tags` in the API replaces them.

## Out of Scope
- Deleting a card permanently.
- Restoring a card from the command line. The web app does it.
- Creating a new tag (issue #58).
- Editing the column, swimlane or checklist. `fb move` changes the column.
- Archiving through the MCP tools, so an AI agent cannot do it.
- Two tags on the board whose names differ only in capitals. The API already cannot tell them apart.
- What `fb move`, `fb done` and `fb block` do with an archived card.
- The API's existing limits on length: a longer title or note is cut, as it is today.
