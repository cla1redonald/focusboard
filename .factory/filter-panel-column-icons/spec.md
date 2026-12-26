# Spec: Show column icons as pictures in the filter panel

## What
In the filter panel, each button under "Columns" shows the column's icon as a picture beside its title, as the column headers on the board do. The Won't Do column gets its picture everywhere its icon is drawn.

## Why
A column's icon is stored as a name, such as "archive" or "zap". The board turns that name into a picture. The filter panel prints the name itself, so its buttons read "archive Backlog", "zap Doing" and "x-circle Won't Do". A screen reader reads those words out too. "x-circle", the icon of the Won't Do column, is missing from the app's list of icons, so the board's own column header prints that word as well. Seen in the running app on 26 December 2026.

## Success Criteria
- [ ] AC1: In the filter panel, the button of a column whose icon is a known icon name shows that icon as a picture, and its text and its accessible name are the column's title alone [unit]
- [ ] AC2: The icon name "x-circle" is a known icon name: a column with that icon shows a picture, and not the word, in its header on the board and on its button in the filter panel [unit]
- [ ] AC3: On the demo board, opening the filter panel shows a picture and the title on every button under "Columns", and none of the words archive, palette, list-todo, zap, ban, check-circle or x-circle appears in the panel. The header of the Won't Do column on the board shows a picture and not the word "x-circle" [runtime]

## Constraints
- A known icon name is one in the app's list of icons, which the column headers on the board draw from. The same name gives the same picture in both places.
- This is true today and stays true: an icon that is not a known name, such as an emoji an older board still has, is shown as it is, beside the title.
- This is true today and stays true: pressing a column's button turns that column's filter on or off, and the button's colours show which it is.
- The picture is readable on the button in both states, in light and dark mode, and does not make the button taller.
- No new dependency.
- The line on the filter bar in README.md says the Filters button "counts the filters in use". It counts the kinds of filter in use, so that two tags count once. The line is corrected to say so.

## Out of Scope
- The command palette and the list of columns in Settings when a column is deleted. Both print icon names too.
- Which icons a user can pick for a column in Settings, and how icons are stored.
- The tags, due dates and blockers in the filter panel.
