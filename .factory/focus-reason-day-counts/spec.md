# Spec: Give the Daily Focus model the day counts, so its reasons stop getting them wrong

## What
The request that `/api/ai/daily-focus` sends to the model says, for every card with a due date, how many days overdue it is, that it is due today, or how many days it has left. The model is told to use those words and not to work out day counts itself.

## Why
Some suggestion reasons in the Today's Focus panel give the wrong number of days, for example "Overdue by 2 days" on a card that is 5 days overdue. The route sends the model today's date and each card's due date and leaves it to do the subtraction, and a small model gets date arithmetic wrong. A check of the live AI features found this on 26 December 2026. The script can do the subtraction exactly. What the model then writes cannot be proven by a unit test, so the criteria below are about the request the model is sent.

## Success Criteria
- [ ] AC1: In the request sent to the model, the line of a card whose due date is before today contains "Overdue by N days", where N is the number of calendar days from the due date to today. When N is 1 it reads "Overdue by 1 day" [unit]
- [ ] AC2: The line of a card whose due date is today contains "Due today", and does not contain "Overdue by" or "Due in" [unit]
- [ ] AC3: The line of a card whose due date is after today contains "Due in N days", where N is the number of calendar days from today to the due date. When N is 1 it reads "Due in 1 day" [unit]
- [ ] AC4: The line of a card with no due date contains none of "Overdue by", "Due today" and "Due in" [unit]
- [ ] AC5: A card whose due date cannot be read as a date still has its line in the request, with none of "Overdue by", "Due today" and "Due in", and the route still answers 200 [unit]
- [ ] AC6: The request tells the model to use the day counts given on each card's line and not to work them out from the dates [unit]

## Constraints
- Today is the date the route already uses: the current date in UTC, as YYYY-MM-DD. The request body does not change, so the panel sends nothing new.
- Days are whole calendar days between two dates, not 24-hour periods. A due date is compared by its date part only, whether it arrives as "2026-12-20" or with a time after it.
- Each card's line keeps what it has now, in the same order: ID, Title, Column, the "Due: " date, Urgency and Tags. The day count is added to the line, it does not replace the due date.
- Which cards are left out (blocked, done), the model, max_tokens, the shape of the answer, the fallback when the answer cannot be parsed, and the check that suggestions point at real cards all stay as they are.
- No new dependency. No date library.
- The tests make no network call and need no API key.

## Out of Scope
- Using the user's own time zone for "today". That needs the panel to send it.
- Which cards the model suggests, and how it words a reason beyond the day count.
- The weekly plan route and the other AI routes.
- The Today's Focus panel itself. Nothing in `src/` changes.
