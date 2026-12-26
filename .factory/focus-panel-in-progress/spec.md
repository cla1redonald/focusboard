# Spec: Stop the Focus panel offering to start a card that is already in Doing

## What
In the Today's Focus panel, a suggested card that is already in the Doing column shows the words "In progress" where its Start Task button would be. Suggestions for cards in any other column are unchanged.

## Why
The panel puts a Start Task button on every suggestion. On a card that is already in Doing, pressing it moves the card to the column it is in, shows a "Started" message and hides the suggestion. The button does nothing useful and the message is untrue. A check of the live AI features found this on 26 December 2026.

## Success Criteria
- [ ] AC1: A suggestion whose card is in the column with the id "doing" has no "Start Task" button, and shows the text "In progress" in its place [unit]
- [ ] AC2: A suggestion whose card is in any other column still has a "Start Task" button; pressing it calls onStartTask once with that card's id and removes the suggestion from the panel [unit]
- [ ] AC3: Every suggestion has a "Not now" button, whether its card is in Doing or not; pressing it removes that suggestion from the panel and does not call onStartTask [unit]
- [ ] AC4: When the panel lists a card in Doing and a card that is not in Doing, exactly one "Start Task" button is shown, and it belongs to the card that is not in Doing [unit]

## Constraints
- Doing means the column whose id is "doing". The panel and src/app/App.tsx already find the column by that id. Do not go by the column's title, which the user can change.
- "In progress" is plain text, not a button or a link. It uses the panel's existing colours and is readable in dark mode.
- The number, title, urgency badge and reason of each suggestion stay as they are.
- No change to src/app/App.tsx, to what is sent to /api/ai/daily-focus, or to how cards move.

## Out of Scope
- Which cards the AI suggests, including whether it should suggest a card that is already in Doing.
- Starting a focus session from this panel.
- The Today view.
- The wrong number of days in some suggestion reasons.
