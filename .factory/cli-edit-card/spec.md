# Spec: Edit a card from the command line with `fb edit`

## What
A new command, `fb edit <id>`, changes the title, notes, due date, tags or blocked reason of a card that already exists. One run of the command can change several of them.

```
fb edit c-3 --title "Send the proposal" --due tomorrow
fb edit c-3 --tag roami --tag urgent
fb edit c-3 --due none --clear-tags
```

## Why
The `fb` command can add, move, complete and block a card, but not correct one. To retag a card captured from the terminal, the user had to call the API by hand with `curl`. The API already accepts all of these edits at `PATCH /api/cards/:id`, so only the command is missing. This is the first half of FocusBoard issue 59.

## Success Criteria
- [ ] AC1: `fb edit <id>` with any of `--title`, `--notes`, `--due`, `--tag`, `--clear-tags` and `--block-reason` reads the card, then sends one edit request for it. The request holds the version just read and only the fields the user gave [unit]
- [ ] AC2: `<id>` can be a full card id or a c-N alias from the last `fb list`. The requests use the full id [unit]
- [ ] AC3: `--due` takes today, tomorrow or YYYY-MM-DD, with the same meaning as in `fb add`. `--due none` removes the due date [unit]
- [ ] AC4: `--tag` can be repeated, and the tags given replace all the tags the card had. `--clear-tags` removes every tag [unit]
- [ ] AC5: `--block-reason <text>` sets the card's blocked reason and `--block-reason none` removes it. Neither one moves the card to another column [unit]
- [ ] AC6: With no option that changes something, the command prints an error that names the options, exits with code 1 and sends no edit request [unit]
- [ ] AC7: With a due date it cannot read, the command prints an error, exits with code 1 and sends no edit request, even when other options are valid [unit]
- [ ] AC8: When the API refuses the edit, for example because the card changed since it was read or a tag does not exist, the command prints the API's message, and its hint if there is one, and exits with code 1. It does not send the edit again [unit]
- [ ] AC9: After an edit, the command prints a line that includes the card's title as it now is. With `--json` it prints the updated card in the same JSON wrapper as `fb add --json`, and nothing else [unit]

## Constraints
- The word "none" has a special meaning for `--due` and `--block-reason` only.
- Edits go through the API client the other commands use. No new route and no change to the API.
- `fb add`, `fb move`, `fb done` and `fb block` behave as they do now.
- No new dependency.
- The command's default address is the live FocusBoard. The tests make no network call, and do not read or write the real `~/.config/focusboard` folder.

## Out of Scope
- Deleting or archiving a card, which is the other half of issue 59.
- Creating a tag that does not exist yet (issue 58).
- Adding or removing one tag while keeping the rest.
- Changing a card's column or swimlane.
- The `fb mcp` tools.
