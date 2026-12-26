# Spec: Keep the filter count on the Filters button while searching

## What
The Filters button above the board shows how many kinds of filter are on. That number stays on the button when there is also text in the search box.

## Why
With one filter on, the button reads "Filters 1". As soon as the user types in the search box the number disappears, although the filter is still on and still hiding cards. With the filter panel closed, nothing then says why a card the user searched for is missing. Seen in the running app on 26 December 2026.

## Success Criteria
- [ ] AC1: With text in the search box and at least one filter on, the Filters button shows the count of filter kinds in use (columns, tags, due date, blockers), from 1 to 4. It is the same number as with an empty search box [unit]
- [ ] AC2: On the demo board, choosing "Blocked" in the filter panel and then typing "CI" in the search box leaves the number 1 on the Filters button, and "Clear all" then removes the number and empties the search box [runtime]

## Constraints
- These are true today and stay true: with an empty search box the button shows the count of filter kinds in use, and with no filter on it shows no number, whether or not there is search text.
- Search text is not a filter kind and never adds to the number.
- Two choices of the same kind, such as two tags, still count once.
- Which cards the search and the filters show does not change, and nor does the "Showing X of Y cards" line.
- The button's colours and the number's look stay as they are.

## Out of Scope
- The Escape and Cmd+K shortcuts of the search box.
- The filter panel's contents.
- Showing the names of the filters that are on.
