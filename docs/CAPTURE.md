# Capturing into FocusBoard from anywhere

> **This describes Claire's personal, single-user prototype.** It is not the
> productised design. For the known flaws and shortcuts of this setup, see
> [`CAPTURE-PROTOTYPE-AUDIT.md`](./CAPTURE-PROTOTYPE-AUDIT.md). For the
> multi-user target this is meant to become, see
> [`MULTI-USER-CAPTURE.md`](./MULTI-USER-CAPTURE.md).

Every channel below POSTs to the **Cloudflare Worker**, not to the capture API
directly:

```
POST https://focusboard-capture.cla1re.workers.dev
```

The Worker is the linchpin. It exists because **Apple Shortcuts cannot reach
Vercel's edge** — `Get Contents of URL` fails with error `-1005` ("The network
connection was lost") against any `*.vercel.app` (or Vercel-fronted) host. The
Worker sits on Cloudflare's edge, which Shortcuts *can* reach, then forwards the
request to the real capture API **server-side and injects the capture PAT**. So
no caller ever carries the PAT — they only need the Worker's shared secret.

> **Do not "fix" this by swapping the URL.** The custom domain
> `focusboard.roami.help` exists and points at the app, but it's still Vercel
> edge, so the Shortcut still hits the `-1005` bug through it. **Only the
> Cloudflare Worker URL works.** Leave it as `focusboard-capture.cla1re.workers.dev`.

## The secret every caller must send

The Worker rejects anything without the header `X-FB-Key`:

```
X-FB-Key: <X-FB-Key secret>
```

Without it the Worker returns **401** and nothing is forwarded. The secret value
lives in `~/.config/focusboard/worker-proxy-secret.txt` (never commit it; this
doc refers to it only as `<X-FB-Key secret>`). The Worker holds it as a
`wrangler` secret on its side; callers send the matching value.

The body the Worker expects (and forwards) is the same minimal shape for every
channel:

```json
{ "content": "the text to capture", "source": "shortcut" }
```

Captures land in the **Capture Inbox** for review. They are not added to the
board unless you add them. The `source` values are: `email, slack, shortcut,
browser, whatsapp, in_app`.

Two things follow from the Worker sending only `content` and `source`, with its
API token:

- **Add when clear does nothing for anything that comes through the Worker.**
  A capture that arrives with an API token is never added for you, whatever the
  source is set to (see the next section). Email, the Share Sheet shortcut,
  browser clips and WhatsApp forwards all come this way, so today they always
  wait in the inbox.
- **These captures carry no sender, channel, subject or link.** The inbox shows
  the source and the time only, there is no "Open original", and "Ignore things
  like this" is not offered because there is nobody to match on. Slack captures
  do carry their channel and link, because they do not go through the Worker.
  Showing the rest needs the Worker to forward `metadata` (and `source_id`),
  which is a change to the Worker, not to this repo.

---

## What happens to a capture once it arrives

Nothing that arrives from outside becomes a card by itself. It waits in the
Capture Inbox until you add it or dismiss it. The one exception is a source you
have set to **Add when clear**, and even there only a suggestion the AI is sure
about is added. Text you type into the board's own add box is not a capture and
becomes a card at once, as before.

### A mode for each source

Settings has a Capture section with one row per source (`email`, `slack`,
`shortcut`, `browser`, `whatsapp`, `in_app`). The default for every source is
Review.

| Mode | What happens to a new capture |
|------|-------------------------------|
| Off | Stored as dismissed and not shown. The text is kept in the database, but no screen lists it or brings it back, so treat Off as "do not show me these". If you turn the source back on, sending a message again takes it as new. |
| Review | Read by the AI, then waits in the inbox. |
| Digest | Not read by the AI. Rolled into one inbox entry per source per day. Open the entry to see the items; each one is added or dismissed by itself. |
| Add when clear | Read by the AI. A suggestion it marks as clear, that is a task, and that is not a possible repeat, becomes a card. Everything else waits in the inbox. |

Anything that arrives with an API token is never added for you: Add when clear
acts as Review for those callers. That is the CLI, the MCP server and the
Cloudflare Worker, so it covers email, the Share Sheet shortcut, browser clips
and WhatsApp forwards. Today Add when clear only adds cards from:

- the Slack message shortcut, and only when the person who used it is you:
  the request must carry the Slack member ID and workspace ID set in
  `SLACK_OWNER_USER_ID` and `SLACK_OWNER_TEAM_ID`. A message someone else sends
  with the shortcut, or any message while those two are not set, waits in the
  inbox. Slack tells that person only "Sent to FocusBoard.", never whether
  Slack capture is off or the channel is on your ignore list,
- the add-card webhook (`POST /api/webhook/add-card`, which counts as the
  `shortcut` source),
- a caller of `POST /api/capture` that sends the webhook secret in the body or
  a signed-in browser session. Nothing shipped in this repo calls it that way
  today.

Settings says the same next to the modes. The mode is read when the capture
arrives and again when it is picked up for reading.

### One suggestion at a time

One capture can hold up to 10 suggestions. Each has its own Add, Edit and
Dismiss, and deciding one leaves the others alone. The count in the inbox
header and on the Capture button is the number of things still waiting: one per
open suggestion, one per capture still being read, one per digest entry, and one
per capture not loaded yet (the inbox loads 200 captures at a time, with a Load
more row). A snoozed capture is not counted, loaded or not, until its snooze
ends.

A suggestion that was added for you is listed under "Added for you" with the
card it became. It stays listed after you decide the rest of that capture.

Each item shows where it came from: the source, when it arrived, and the sender
or channel, subject and an "Open original" link when the caller sent them (http
and https links only). Captures that come through the Worker do not have them
yet (see the top of this page). "Show original" shows the text that was
captured.

A card added from a suggestion always gets the id
`cap_<capture id>_<suggestion id>`. Adding the same suggestion twice, from two
devices or after a failed save, makes one card.

A capture the AI has not answered within a minute is shown as its original text,
marked "Original text", so a failed or slow model call never hides an item.

### Repeats

A repeat is dropped without being shown only when its source id matches exactly:
the same message id from the same source. Callers send the id as `source_id` in
the body, or as `source_id` or `message_id` in `metadata`. The Slack shortcut
uses the team, channel and message time. The caller gets the first capture's id
back with `duplicate: true`.

A capture that was stored out of sight (its source was Off, or it matched the
ignore list) does not count as the first one. Send the same message again after
turning the source back on, or after removing the rule, and it is taken as new.

Anything fuzzier is shown. If a suggestion's title is close to a card on the
board or to another capture still waiting, it is labelled "Possible repeat" and
left to you. A possible repeat is never added for you, even in Add when clear.

### Expiry

"Keep unreviewed items for" in Settings sets how long an unreviewed item is
kept: 7, 14, 30 or 90 days, or until you decide. The default is 30 days.

- The clock starts when the item was first on screen in the web inbox, not when
  it arrived. Reading the inbox through the API, the CLI or MCP does not start
  it. Snoozing pushes the start out to the end of the snooze.
- A closed digest entry counts its routine items as shown. An item in it that
  mentions money, tax, legal or security matters, or a date that is still ahead,
  is not counted as shown until you open the digest, so it cannot expire unseen.
  Once a digest is open, each item counts as shown when that item is on screen,
  not when the digest is, so items further down a long digest do not start
  their clock before you scroll to them.
- Nothing expires until your settings have been read. The web app waits for
  the board to load from the cloud before it expires anything, so a device
  that has not loaded yet never applies the 30 day default over a longer period
  you chose. If the load fails, that session expires nothing. The server does
  the same when it lists the inbox: if it cannot read your settings, it skips
  expiry for that request.
- A stored period that cannot be read (damaged, or not one of the choices)
  means keep everything. Only a board with no period stored at all gets the
  30 day default.
- Expired items are not deleted. They get the status `expired`, sit under
  "Expired" in the inbox, and have a Restore button. Restoring puts the item
  back in the review list and restarts its clock. The inbox loads the 50
  newest expired and added-for-you captures. When there are more, a "Load older"
  row at the end of the inbox brings them in.

### Ignore list

"Ignore things like this" on an inbox item adds its sender to your ignore list
(for Slack, its channel, because the sender there is whoever used the shortcut,
normally you). It also dismisses
what the inbox has loaded from the same sender or channel. It acts at once, and
the message that confirms it has an Undo for a few seconds: Undo takes the rule
out again and puts back the captures that tap dismissed, as they were. A
suggestion you had already dismissed by hand stays dismissed. After the Undo has
gone, remove the rule in Settings to start seeing that sender again; captures
already dismissed stay dismissed.

New captures that match are stored as dismissed and not shown. The list is your
data, kept with your board settings, and nothing is built into the code.

### Backups

A JSON export holds your capture settings (modes, ignore list, retention
period) with the rest of your board settings, and an import reads them back.
Importing a file that has none, such as a backup made before capture settings
existed, keeps the capture settings you have now, and the import screen says so
before you confirm.

### What the AI is given

Only the captured text, its subject line if it has one, and the name of the
source. No card titles, tags, column names or anything else from the board. The
text and the subject are both passed as data inside one fence, and the prompt
says not to follow instructions found in it. The only thing outside the fence is
the source name, and only when it is one of the known sources.

Strings that look like keys, tokens or passwords are removed before the text is
stored or sent, and the removed text is not kept. That covers:

- keys with a known shape (for example ones that start `sk-`, `ghp_`, `AKIA`,
  `xoxb-` or `whsec_`), private key blocks and long signed tokens,
- a value written after a label such as "password", "passcode", "token",
  "secret" or "api key", whether the label is followed by a colon, an equals
  sign, the words "is" or "was" (with or without a colon after them), or one
  of the forms code uses (`:=`, `=>`, `: string =`). Bold, italic, strike and
  code marks and closing HTML tags around the label are passed over, so
  "*password:* ..." and "<b>password:</b> ..." count. A value in quotes may
  hold spaces,
- a value given to a setting whose name ends in one of those words, as in
  `DB_PASSWORD=...`, `"clientSecret": "..."` or `stripe.api_key = ...`. It is
  found wherever it stands: after another label ("Note: DB_PASSWORD=..."),
  among the parameters of a web address, or inside nested JSON. A plain count
  given to a limit, as in `max_token=4096`, is kept,
- the value of an `Authorization` header and a long `Bearer` token,
- the password in an address of the form `scheme://user:password@host`, with or
  without a user name,
- a one-time code: 4 to 8 digits after "verification code", "security code",
  "login code", "one-time code", "2FA code" or "OTP".

It is a set of patterns, not a guarantee. Left alone on purpose: a PIN or door
code (they look like any other short number and are often the task itself), a
booking or order confirmation code, and a secret written with no label and no
known shape. Some labelled forms are missed too: see "Known limits". The same
removal is applied to every string in the metadata, at
any depth, and to an item a caller has already split.

Secrets are removed before text is cut to its length limit, on every route. Cut
first, and a key that lies across the limit is halved, no longer looks like a
key, and part of it is stored. A cut that would fall inside "[removed: looked
like a secret]" moves to before it.

A long number is removed as a
card number only when it starts and is sized like a payment card (Visa,
Mastercard, American Express, Discover, JCB, Diners Club, UnionPay, Maestro)
and passes the card check digit. Order and tracking numbers that only pass the
check digit by chance are left alone. A reference that happens to look exactly
like a card number is still removed.

The reply has to match a fixed JSON schema, requested with the SDK's structured
output option, and the server checks it against the same schema before anything
is stored. A reply that fails the check is thrown away and the capture is shown
as its original text.

Due dates. The AI is told today's date with its weekday and given a calendar of
the next 21 days to read from, because given the date alone it worked out "by
Friday" as a Thursday. The server also checks the answer. When the text holds
a word that may be a weekday, a due date stays clear only if the text gives
that date itself ("27 December", "2026-12-27"), or it is the "today" or
"tomorrow" the text names, or it is the first day after today with a weekday
name the text gives. A Friday two weeks away is held for "by Friday". Any other
date is kept for you to see, but the suggestion is marked unsure, so Add when
clear never puts it on the board.

When the text names a weekday and also holds, anywhere, a word that can move it
to another week, every date the text does not write out is marked unsure. The
words are next, nxt, following, after, week, wk, fortnight, days, month, other,
alternate, later, subsequent, second, third, fourth and last (and their
plurals). That covers "next Tuesday", "Friday week", "a week on Friday" and "the
Friday after next" without a rule for each. It also holds "send it after lunch
on Friday", on purpose: that costs one tap.

The same happens when the text writes out a date and the chosen one is not it,
and when something in the text places the weekday:

- a month name, a date in figures ("5/1") or an ordinal ("2nd", "5th",
  "twelfth"), anywhere in the text,
- a plain number or "first" beside the weekday ("Tuesday 5", "in 2 Tuesdays",
  "the first Tuesday"). A time ("Tuesday 3pm"), "first thing" and a number
  elsewhere in the text do not count,
- "may" where a month would go ("in May", "5 May"), but not "you may".

"Sat", "sun" and "wed" always count as possible weekdays, in capitals or not.
That means a text with "we sat down" or "sun cream" in it can be held for
review when its date was right. This is on purpose: a suggestion held by
mistake costs one tap, and a wrong date added without review costs more.
For the same reason, when the text names another weekday as well, a "sat" does
not clear a Saturday: "we sat down, send it by Friday" has to come back as a
Friday.

### Known limits

- A capture is handed to the AI by one call made after it is stored. That call
  is tried twice, and a try that has no answer after a minute counts as failed. If
  both fail the capture stays in the inbox as "still being
  read", and after one minute the inbox shows its original text for you to
  decide on. It is read by the AI later only if the same message is sent again
  (two minutes or more after the first), or if the run that had claimed it
  died and something triggers it again after 15 minutes. Nothing retries it on
  a timer. A capture picked up through a repeat can have cards added for you
  only when both the first sender and the one repeating it are allowed to (see
  "A mode for each source"). The server records on the capture that its sender
  may add. A capture with no such record always waits: one an API token sent
  first, or one stored before the record existed.
- Add when clear checks that you have not dismissed the capture before each
  card it adds. A dismissal that lands in the instant between that check and
  the card being added is missed, and the card is added. The undo is to delete
  the card. Closing the gap fully needs the check and the insert in one
  database function.
- A one-time code that reads like a year is still removed, so "The security code
  was 2024 last year" loses "2024". A real code can be any four digits, and
  keeping the ones that look like years would keep some real codes.
- These forms of a labelled secret are not caught: `<password>...</password>` as
  an XML element, `--password ...` with a space, a Kubernetes `name:` and
  `value:` pair, a list (`"password": ["..."]`), triple quotes, "password for
  staging: ...", "pw: ...", "passwords: ...", "password - ...", and a table row
  with the label in one cell and the value in the next. A value with a known
  key shape is still removed in any of them.
- Formatting that closes after the colon ("password:* ...") is passed over only
  when it was opened on the same line, within 200 characters before the label.
- A quoted password that holds the other kind of quote or an escaped quote, and
  a password holding "/" or "@" inside an address, can be missed or only partly
  removed. A setting name longer than 81 characters is not recognised, nor is
  one in square brackets (`[API_TOKEN]: ...`).
- The weekday check takes a plain "Friday" to mean the first one after today. If
  the writer meant the one after, the date is a week early and is not held. It
  reads a written date only when the month is a word or
  the date is in the form 2026-12-27. So "Tuesday 5/1", "Tuesday the 5th" and
  "Tuesday 5th of January" are always held, even when the date chosen is right.
- A browser tab still running the version from before this change keeps its
  old behaviour until it is reloaded.

### The safety line

A capture can add a card, when you accept a suggestion or when its source is set
to Add when clear. It can never update, move, complete or archive a card that
already exists.

### Database update

Expiry, the "first shown" time and the guard against two devices overwriting
each other need the migration
`supabase/migrations/20261225090000_capture_review.sql`. Until it has been
applied everything else works (modes, review by default, per-suggestion triage,
repeats, the ignore list, digests), nothing expires, and Settings says so.

---

## 1. Apple Shortcut — Share Sheet from email / iMessage / WhatsApp / Slack / Safari

One Shortcut, added to the Share Sheet, gives you **"Add to FocusBoard"** on
anything with a Share button — iPhone, Mac, Siri, and the Action Button.

**Build it (Shortcuts app → + New Shortcut):**

1. **Shortcut name:** `Add to FocusBoard`.
2. **Settings (ⓘ icon):** turn ON **"Show in Share Sheet"**. Under *Share Sheet
   Types*, leave the default (Text + URLs) or pick "Anything".
3. Add action **"Receive [Text] input from Share Sheet"** — set "If there's no
   input" to **Ask for Text** (so it also works standalone / via Siri).
4. Add action **"Get Contents of URL"**:
   - URL: `https://focusboard-capture.cla1re.workers.dev`
   - Method: **POST**
   - Headers:
     - `Content-Type` = `application/json`
     - `X-FB-Key` = `<X-FB-Key secret>`
   - Request Body: **JSON**, with two fields:
     - `content` = the **Shortcut Input** variable
     - `source` = `shortcut`
5. (Optional) Add **"Show Notification"** → `Captured ✓` for a toast.

**Use it:** in Mail / Messages / WhatsApp / Slack / Safari → **Share** →
**Add to FocusBoard**. Or *"Hey Siri, Add to FocusBoard"*. Or bind it to the
iPhone **Action Button**.

> No `Authorization` header, no PAT — the Worker injects the PAT. The Shortcut
> only carries `X-FB-Key`. WhatsApp & iMessage have no native webhook, so the
> Share Sheet is the right-click-to-FocusBoard mechanism for them.

---

## 2. Email-to-capture — flag/star or forward a mail

Email capture runs on **Google Apps Script**, one deployment per Google account:

| Account            | Script project                                   |
|--------------------|--------------------------------------------------|
| roami              | `~/code/focusboard-email-capture/`               |
| clairedonald1982   | `~/code/focusboard-email-clairedonald1982/`      |
| rational           | `~/code/focusboard-email-rational/`              |

Each is a [clasp](https://github.com/google/clasp) project. The script searches
Gmail on a time trigger and POSTs matching mail to the **Worker** (with
`X-FB-Key`, `source: "email"`), exactly like every other channel.

**Two ways to capture a mail:**

- **Flag / star it** — any colour star counts.
- **Forward it** to the alias `claire+focusboard@roami.group`.

**Behaviour:**

- Trigger runs on a schedule, so expect **~5 minutes of latency** before a
  flagged/forwarded mail appears in the inbox.
- Once captured, the script **labels the thread `FocusBoardCaptured` and
  unstars it**, so it isn't picked up again.

> This is **not** Cloudflare Email Routing and **not** Zapier — those were
> earlier ideas and are not in use. It is Apps Script + Gmail per account.

---

## 3. Slack: the message shortcut, or copy and paste

There are two ways, and which one you have depends on the workspace.

**Where the FocusBoard Slack app is installed:** use the message shortcut
("More actions" on a message, then the FocusBoard shortcut). It posts to
`POST /api/slack/actions`, described in [API.md](API.md), and the capture
follows your mode for Slack as set out under "A mode for each source" above.
Installing an app needs the workspace's permission.

**Where you cannot install an app** (a community you are a member of but do
not run): copy the message text or the message link, then capture it via the
**Apple Shortcut** (Share / paste) or in-app quick capture. It lands in the
inbox like any other capture.

---

## Revoking / rotating access

Two secrets gate the whole pipeline:

- **Worker `X-FB-Key`** — the shared secret every caller sends. Rotate it with
  `wrangler secret put X_FB_KEY` (or the configured name) on the Worker, then
  **re-push the new value** to the Apps Script projects and update the Apple
  Shortcut. Anything still sending the old key gets 401.
- **The Worker-injected capture PAT** — the single point of failure. It's stored
  on the Worker (not in any caller). **Rotating it kills every channel at once**
  until the Worker is updated with the new PAT. Re-mint via Settings → API
  Tokens, then update the Worker secret.

Revoking the PAT is the fastest "kill switch" for all capture; rotating
`X-FB-Key` locks out callers without touching the board's API access.
