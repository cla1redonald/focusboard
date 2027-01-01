# Focusboard

[![Vercel](https://img.shields.io/badge/deployed%20on-Vercel-black)](https://focusboard-git-main-claire-donalds-projects.vercel.app/)
[![React](https://img.shields.io/badge/React-19-61dafb)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178c6)](https://www.typescriptlang.org/)
[![Tests](https://img.shields.io/badge/tests-585%20passing-brightgreen)](#testing)

A kanban board built for actually getting things done — not just tracking them. WIP limits enforce focus, swimlanes separate work from life, and an AI capture layer turns scattered inputs from Slack, email, and shortcuts into structured cards.

![Focusboard kanban board with work and personal swimlanes](public/screenshot-board.png)

**[Try the live demo →](https://focusboard-git-main-claire-donalds-projects.vercel.app/)**

## Why this exists

Most kanban tools assume you have a team and a backlog. Focusboard assumes you have a working memory limit and twenty browser tabs of things you meant to do. It's built around three ideas:

1. **WIP limits aren't optional.** Each column caps active work — when you exceed it, the board warns you.
2. **Capture beats organisation.** Send tasks in from anywhere; let an LLM parse them; review them in the inbox before they reach the board.
3. **The work itself is the source of truth.** Cycle time, lead time, and stale-backlog warnings come from card movement, not self-reported status.

## Highlights

### Focus mechanics
- WIP limits per column with visual warnings
- Smart urgency colouring (overdue → red, due soon → orange, this week → yellow)
- Stale backlog warnings for cards sitting without due dates
- Auto-priority that maps due-date proximity to priority tags
- Pomodoro timer with streak tracking
- Card archive + "Won't Do" terminal column for declined work

### Capture & AI
- **Capture Hub**: Slack, forwarded emails, browser extension, iOS/Mac Shortcuts, or in-app `Cmd+Shift+C`. Everything waits in the Capture Inbox for review: each suggestion is added or dismissed by itself and shows where it came from. Per source you choose Off, Review, Digest or Add when clear. See [docs/CAPTURE.md](docs/CAPTURE.md).
- **Natural-language cards** — type "urgent bug fix login page by friday" and the card is created with structure.
- **Daily Focus** — AI surfaces your top 3-5 tasks for the day. A suggested card that is already in Doing is shown as in progress.
- **Weekly Plan** — 7-day calendar view with AI scheduling suggestions.
- **Task breakdown** — AI generates subtasks for complex cards.
- **Command bar**: type what you want done ("move my design cards to To Do") and it happens at once. The result lists each card that changed (press one to open it), with one Undo for the whole run.

### Views
- Work/Personal swimlanes (collapsible, separately filtered)
- Timeline (Gantt-style) by column, urgency, or flat. When there is nothing to draw by column or by urgency, the panel reads "No cards to show"
- Metrics dashboard — completed cards, cycle time, WIP violations
- Filter bar — search, column, tag, due date, blocker status. The Filters button counts the kinds of filter in use, so that two tags count once

![Timeline view showing cards as a Gantt chart](public/screenshot-timeline.png)

### Quality of life
- Full undo/redo with keyboard shortcuts
- Sync status in the corner: saved, saving, offline, or could not save (with a retry). Failed saves are retried by themselves, and the browser asks before closing a tab with unsaved changes
- Drag-and-drop between columns and swimlanes
- Card relationships ("blocks", "blocked by", "related to")
- Light/dark/system theme
- Custom backgrounds (Unsplash picker or your own upload)
- Confetti on completion (optional)
- Keyboard-first navigation
- Webhook API for Apple Shortcuts, Zapier, etc.

![Focusboard in dark mode](public/screenshot-dark.png)

## Tech stack

- **Frontend**: React 19, TypeScript, Vite, Tailwind CSS, [@dnd-kit](https://dndkit.com/)
- **Backend**: Vercel serverless functions, Supabase (Postgres + Auth + Storage)
- **AI**: Anthropic Claude on the Messages API (Haiku 5.5 for parsing and planning helpers, Sonnet 5.6 for the command bar, Haiku 4.5 for capture)
- **Testing**: Vitest + React Testing Library (585 tests, 100% of touched modules)
- **Hosting**: Vercel

## Quick start

```bash
git clone https://github.com/cla1redonald/focusboard.git
cd focusboard
npm install
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). Without Supabase env vars set, the board runs locally with `localStorage` persistence — no signup required.

### Optional: cloud sync + multi-user

1. Create a Supabase project at [supabase.com](https://supabase.com).
2. Copy `.env.example` to `.env.local` and fill in your `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`.
3. Run the SQL setup from [docs/SUPABASE.md](docs/SUPABASE.md).
4. Enable Email auth in your Supabase project.

Each user gets their own private board with isolated data and RLS.

### Optional: AI features

Set `ANTHROPIC_API_KEY` in Vercel environment variables. Without it the AI features answer with a clear "not set up" message and the rest of the board works as normal.

Each user can make 100 AI requests a day by default, counted across the command bar and the five `api/ai/*` helpers (card parsing, tag suggestions, daily focus, weekly plan, task breakdown). Change that with `AI_DAILY_CALL_LIMIT`; `0` switches those features off. The limit does not cover capture: turning captured text into card drafts also calls the model, is not counted, and is not stopped by `0`. Capture has its own limit of 30 captures per user per minute. To cap total spend, set a spend limit on the Anthropic workspace as well.

For the daily limit to hold across server instances, and for command bar retries and Undo to be durable, apply `supabase/migrations/20261225120000_ai_usage_and_agent_runs.sql` before or with the deploy. See [docs/API.md](docs/API.md) and [docs/SUPABASE.md](docs/SUPABASE.md).

## Webhook API

```bash
curl -X POST https://your-app.vercel.app/api/webhook/add-card \
  -H "Content-Type: application/json" \
  -d '{"title": "Buy coffee", "secret": "your-secret"}'
```

Full reference: [docs/API.md](docs/API.md).

## CLI + MCP (`fb`)

Focusboard is operable from the terminal and from AI agents. The `cli/` package
ships both: the `fb` CLI and a stdio MCP server, sharing one API client — everything
goes through the Focusboard API, never straight to the database.

```bash
cd cli && npm ci && npm run build && npm link   # installs `fb`

fb auth login            # paste a token from Settings → API Tokens (stored 0600, ~/.config/focusboard)
fb capture "Follow up with ENSEK about next steps"
fb inbox                 # pending captures with cap-N aliases + AI-parsed titles
fb snooze cap-2 --for 2h
fb inbox dismiss cap-3

fb today                 # daily plan, rule-ranked focus recommendations, attention, WIP pressure
fb list --status doing   # active cards with c-N aliases
fb search "invoice"      # matches title, notes, tags, checklist text
fb wip                   # per-column WIP vs limits

fb focus start c-2 --for 50m   # one active session, persisted server-side
fb focus status                # elapsed vs planned + today's totals
fb focus stop -o completed --note "shipped it"

fb add "Draft proposal" --column doing --due tomorrow --tag roami
fb move c-3 doing              # read-then-CAS: 409 if the card changed under you
fb done c-3
fb block c-4 --reason "waiting on devops"
fb edit c-3 --title "Send the proposal" --due tomorrow   # also --notes, --block-reason
fb edit c-3 --tag roami --tag urgent                     # replaces all the card's tags
fb edit c-3 --due none --clear-tags                      # remove the due date and every tag
```

Flags: `--json` (full IDs, machine-readable), `--quiet`, `--no-color` (NO_COLOR respected).

**MCP for agents.** There are two MCP servers with the same `focusboard_*` tool names.

The hosted server at `POST /api/mcp` is the one a claude.ai connector or any remote
client uses. It has 25 tools: reads that return compact rows with totals and paging
(`focusboard_today`, `focusboard_cards`, `focusboard_search`, `focusboard_get_card`,
`focusboard_inbox` and the reviews), capture, focus sessions, and card writes (add,
move, complete, update, bulk move, checklist, archive, restore). Card writes apply
when the tool is called and return an `undo_token`; `focusboard_undo` puts the card
back unless something else has changed it since. No tool deletes a card, and the most
one can do is archive it. `focusboard_confirm` is kept so older callers that add and
then confirm still end with one card. Full guide, including why the confirm step
changed: [docs/MCP.md](docs/MCP.md).

The stdio server in `cli/` runs on your machine and calls the API. It has the 19
older tools, and its card writes (`focusboard_add_card`, `focusboard_move_card`,
`focusboard_complete_card`, `focusboard_update_card`) still return a `confirm_token`
that must be passed to `focusboard_confirm` before anything changes:

```bash
claude mcp add focusboard -- fb mcp   # or any MCP client; auth via `fb auth login` or FOCUSBOARD_TOKEN
```

## Keyboard shortcuts

| Shortcut | Action |
|----------|--------|
| `Cmd/Ctrl + K` | Open command palette |
| `Cmd/Ctrl + Z` / `Cmd/Ctrl + Shift + Z` (or `Ctrl + Y`) | Undo / Redo |
| `Cmd/Ctrl + Shift + C` | Quick capture |
| `Arrow keys` | Navigate between cards |
| `Enter` | Open selected card |
| `N` | Add new card to focused column |
| `D` | Mark focused card as Done |
| `?` | Show all shortcuts |

## Scripts

| Command | Description |
|---------|-------------|
| `npm run dev` | Start the Vite dev server |
| `npm run build` | Typecheck and build for production |
| `npm run typecheck` | TypeScript check across the project |
| `npm run lint` | ESLint |
| `npm run test:run` | Run the full test suite |
| `npm run test:coverage` | Run tests with coverage report |
| `npm run preview` | Preview the production build |
| `npm run smoke:setup` | Ensure the dedicated smoke-test account + all-scopes token (see [TESTING.md](TESTING.md)) |

## Documentation

| Document | What it covers |
|----------|----------------|
| [ARCHITECTURE.md](ARCHITECTURE.md) | Data model, state machine, and architectural decisions |
| [TESTING.md](TESTING.md) | Testing strategy and patterns, the smoke-test account, and the [post-deploy smoke gate's secrets](TESTING.md#ci-smoke-secrets-the-smoke-authed-environment) (kept in the `smoke-authed` GitHub Environment, never as repository secrets) |
| [docs/API.md](docs/API.md) | Webhook, Capture Hub, and Feedback API reference |
| [docs/SUPABASE.md](docs/SUPABASE.md) | Database schema and RLS setup |

## License

MIT
