# Spec: Stop the note editor accepting notes the API cuts short

## What
The card editor stops a note growing past 5,000 characters and says so. Notes that are already longer stay whole.

## Why
The API, the CLI and the MCP server return only the first 5,000 characters of a note. The web editor has no limit, so anything typed past that point is saved but missing everywhere else, with no warning (issue #57).

## Success Criteria
- [ ] AC1: Typing or pasting into the Notes box of the card editor never makes a note longer than 5,000 characters; when a paste would go over, the end of the pasted text is dropped and the text already in the note, before and after the cursor, stays [unit]
- [ ] AC2: When a note is 5,000 characters or longer, the editor shows the text "Notes are limited to 5,000 characters" under the Notes box, and does not show it for a shorter note [unit]
- [ ] AC3: A card whose note is already longer than 5,000 characters opens with the whole note, and saving a change to its title keeps the whole note [unit]
- [ ] AC4: A note that is already longer than 5,000 characters can be edited down, and any edit that leaves it shorter than it was is kept exactly as made, even if the result is still over 5,000 [unit]
- [ ] AC5: The web limit is the same number as NOTES_MAX_LENGTH in api/_lib/constants.ts, and a test fails if the two differ [unit]

## Constraints
- Length is counted as the API counts it: JavaScript string length, so an emoji can count as two.
- For a note already over the limit, the most an edit can leave is the length it had before. As much of the new text is kept as fits.
- Text is never cut through the middle of an emoji: one that does not fit is dropped whole, since half of one is invalid text that the database can refuse.
- The web app keeps its own constant in src/app/constants.ts. It must not import from api/ in shipped code (a test may).
- No change to how cards are saved or synced.
- The message is announced to screen readers when it appears.

## Out of Scope
- Notes that arrive from import, templates or AI capture.
- Changing the API limit, or how the API shortens a long note.
- Shortening notes already stored.
