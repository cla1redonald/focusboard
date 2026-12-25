#!/usr/bin/env node
import { Command } from "commander";
import { configureOutput, printError } from "./output.js";
import { captureCommand } from "./commands/capture.js";
import { inboxCommand, dismissCommand } from "./commands/inbox.js";
import { snoozeCommand } from "./commands/snooze.js";
import { loginCommand, statusCommand, logoutCommand } from "./commands/auth.js";
import { todayCommand, listCommand, searchCommand, wipCommand } from "./commands/board.js";
import { focusStartCommand, focusStopCommand, focusStatusCommand, focusHistoryCommand } from "./commands/focus.js";
import { addCommand, moveCommand, doneCommand, blockCommand, editCommand, archiveCommand } from "./commands/cards.js";
import { shutdownCommand, weekCommand } from "./commands/review.js";
import { mcpCommand } from "./commands/mcp.js";

/**
 * fb — the Focusboard CLI.
 *
 * Phase 1 (capture-first): capture / inbox / snooze / auth, plus `fb mcp` which
 * serves the same operations to AI agents over stdio. Everything calls the
 * Focusboard API through the shared client — never Supabase directly.
 */

const program = new Command();

program
  .name("fb")
  .description("Focusboard from the command line — capture fast, triage later")
  .version("0.1.0")
  .option("--json", "machine-readable output (full IDs, no truncation)")
  .option("-q, --quiet", "minimal output (IDs only)")
  .option("--no-color", "disable colour (also respects NO_COLOR and non-TTY)")
  .hook("preAction", (cmd) => {
    const opts = cmd.opts<{ json?: boolean; quiet?: boolean; color?: boolean }>();
    configureOutput({ json: opts.json, quiet: opts.quiet, noColor: opts.color === false });
  });

function run(action: (...args: never[]) => Promise<void> | void) {
  return async (...args: unknown[]) => {
    try {
      await action(...(args as never[]));
    } catch (err) {
      process.exitCode = printError(err);
    }
  };
}

/** Collects a repeatable option into a list. */
const collect = (v: string, prev: string[]) => [...prev, v];

program
  .command("capture")
  .description("capture a raw thought into the Focusboard inbox")
  .argument("<text...>", "the thing to capture (quotes optional)")
  .option("--source <source>", "capture source", "in_app")
  .action(run(captureCommand));

const inbox = program
  .command("inbox")
  .description("list pending captures (snoozed items hidden until due)")
  .action(run(inboxCommand));

inbox
  .command("dismiss")
  .description("dismiss a capture (it will not become a card)")
  .argument("<id>", "capture id or cap-N alias from fb inbox")
  .action(run(dismissCommand));

program
  .command("snooze")
  .description("snooze a capture — it returns to the inbox when due")
  .argument("<id>", "capture id or cap-N alias from fb inbox")
  .option("--for <duration>", "how long: 90, 90m, 2h, 3d (default 60m)")
  .option("--minutes <minutes>", "alias for --for, in minutes")
  .action(run(snoozeCommand));

program
  .command("today")
  .description("today's plan: daily plan, recommended focus, attention, WIP pressure")
  .action(run(todayCommand));

program
  .command("list")
  .description("list active cards (c-N aliases for later commands)")
  .option("--status <column>", "filter by column id (e.g. doing, backlog, blocked)")
  .option("--swimlane <lane>", "filter by swimlane (work | personal)")
  .option("-q, --q <query>", "search within the listing")
  .option("--limit <n>", "max cards to show")
  .action(run(listCommand));

program
  .command("search")
  .description("search cards by title, notes, tags, or checklist text")
  .argument("<query...>", "what to look for")
  .option("--status <column>", "filter by column id")
  .option("--swimlane <lane>", "filter by swimlane (work | personal)")
  .action(run(searchCommand));

program
  .command("wip")
  .description("work-in-progress per column vs limits")
  .action(run(wipCommand));

program
  .command("add")
  .description("add a card directly to the board (use fb capture for raw thoughts)")
  .argument("<title...>", "the card title")
  .option("--column <column>", "column id (default backlog)")
  .option("--swimlane <lane>", "work | personal (default work)")
  .option("--due <when>", "today | tomorrow | YYYY-MM-DD")
  .option("--tag <tag>", "tag name (repeatable)", collect, [] as string[])
  .option("--notes <notes>", "card notes")
  .action(run(addCommand));

program
  .command("move")
  .description("move a card to a column (read-then-CAS; 409 if it changed)")
  .argument("[id]", "card id or c-N alias from fb list")
  .argument("[column]", "target column id")
  .option("--batch", 'read "id column" pairs from stdin (one per line, max 20) and move them all')
  .action(run(moveCommand));

program
  .command("done")
  .description("complete a card (moves it to the done column)")
  .argument("<id>", "card id or c-N alias from fb list")
  .action(run(doneCommand));

program
  .command("block")
  .description("mark a card blocked with a reason")
  .argument("<id>", "card id or c-N alias from fb list")
  .option("--reason <reason>", "why it's blocked (required)")
  .action(run(blockCommand));

program
  .command("edit")
  .description("change a card's title, notes, due date, tags or block reason (read-then-CAS; 409 if it changed)")
  .argument("<id>", "card id or c-N alias from fb list")
  .option("--title <title>", "new title")
  .option("--notes <notes>", "new notes (none clears)")
  .option("--due <when>", "today | tomorrow | YYYY-MM-DD | none (clears)")
  .option("--tag <tag>", "add a tag (repeatable)", collect, [] as string[])
  .option("--untag <tag>", "remove a tag (repeatable)", collect, [] as string[])
  .option("--block-reason <reason>", "why it's blocked (none clears; the card stays in its column)")
  .action(run(editCommand));

program
  .command("archive")
  .description("take a card off the board (restore it from the web app's archive)")
  .argument("<id>", "card id or c-N alias from fb list")
  .action(run(archiveCommand));

const focus = program.command("focus").description("focus sessions — protect attention, log outcomes");

focus
  .command("start")
  .description("start a focus session (one active at a time, persisted)")
  .argument("[card]", "card id or c-N alias from fb list (optional)")
  .option("--for <duration>", "planned length: 25, 50m, 1h (default 25m)")
  .action(run(focusStartCommand));

focus
  .command("stop")
  .description("stop the active session and log the outcome")
  .option("-o, --outcome <outcome>", "progressed | blocked | completed | abandoned", "progressed")
  .option("--note <note>", "what happened")
  .action(run(focusStopCommand));

focus
  .command("status")
  .description("the active session + today's focus totals")
  .action(run(focusStatusCommand));

focus
  .command("history")
  .description("closed sessions + aggregates over a window (default 7 days)")
  .option("--days <n>", "window in days (1-90)", "7")
  .action(run(focusHistoryCommand));

program
  .command("shutdown")
  .description("daily shutdown digest — completions, focus, slipped/blocked/stale, tomorrow")
  .action(run(shutdownCommand));

program
  .command("week")
  .description("weekly review digest — the week's completions, focus, stale backlog, commitments")
  .action(run(weekCommand));

const auth = program.command("auth").description("manage CLI authentication");

auth
  .command("login")
  .description("store an API token (create one in Settings → API Tokens)")
  .option("--token <token>", "the fb_pat_… token (omit to paste interactively, hidden)")
  .option("--api-url <url>", "override the Focusboard API base URL")
  .action(run(loginCommand));

auth
  .command("status")
  .description("show whether the stored token works (never prints the token)")
  .action(run(statusCommand));

auth
  .command("logout")
  .description("remove the stored credentials")
  .action(run(logoutCommand));

program
  .command("mcp")
  .description("serve Focusboard tools to AI agents over stdio (MCP)")
  .action(run(mcpCommand));

program.parseAsync().catch((err) => {
  process.exitCode = printError(err);
});
