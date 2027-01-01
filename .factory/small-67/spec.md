# Spec: Timeline panel says "No cards to show" when it is empty

## What
When the Timeline panel has no cards to draw, the message in the middle reads "No cards to show". Only those words change. The calendar picture above the message, its size, colour and position, when it appears, and the rest of the panel stay as they are.

## Why
Today the message reads "No cards to display". The owner wants the wording "No cards to show". The old wording is written in one place in the app, `src/components/TimelinePanel.tsx`, and no existing test checks it.

## Success Criteria
- [ ] AC1: With the Timeline panel open and an empty list of cards, the panel shows the exact text "No cards to show" once and does not contain "No cards to display", both under "By Column" (the grouping it opens with) and after pressing "By Urgency" [unit]
- [ ] AC2: With the Timeline panel open under "By Column", "Show completed" unticked, and a single card that sits in a finished column (one with `isTerminal: true`), the panel shows the exact text "No cards to show" and does not contain "No cards to display" [unit]

## Constraints
- The message has no full stop and keeps its capital "N": `No cards to show`.
- This is true today and stays true: under "Flat" with no cards, the panel shows the chart with the heading "All Cards (0)" and no message.
- This is true today and stays true: when at least one card is drawn, the message is absent. In the AC2 case, ticking "Show completed" draws the card and the message goes away.
- This is true today and stays true: the calendar picture is shown above the message, and the message keeps its present styling.
- The grouping buttons, the date range buttons, the "Show completed" box, the legend and the close button do not change.
- No new dependency, and no existing test is edited.

## Out of Scope
- Showing the message under "Flat", or changing the "All Cards (0)" heading.
- Empty messages elsewhere, such as "No cards yet" in an empty column, "No cards match your search" in the archive, and the command line tool's "No cards.".
- Moving the message into a shared component or a list of constants.
- Restyling the message or adding a button or hint beside it.
