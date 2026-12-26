import React from "react";
import { Sparkles, Loader2, ArrowRight, AlertCircle, Undo2, X } from "lucide-react";
import type { Card, Column, Tag } from "../app/types";
import { useAI, type AgentCardChange, type AgentCommandResult, type AgentUndoResult } from "../app/useAI";
import { requestCloudCatchUp } from "../app/sync";

/**
 * Natural-language board command bar.
 *
 * Sends a free-text instruction to the server-side agent (POST /api/ai/agent),
 * which runs a Claude tool-use loop and changes the board straight away: there is
 * no confirmation step. Card changes flow back into the UI through the existing
 * Supabase realtime subscription, so there is no manual refresh here. This shows
 * what the agent said, links each card it changed, and offers one Undo for the run.
 *
 * Examples:
 *   "move my two high-priority design cards to To Do"
 *   "add a card to prep the Q3 deck, due Friday, tagged high"
 */

// ── The reply, as safe formatted text ─────────────────────────────────────────
//
// The model writes a little Markdown. This turns the common parts into React elements:
// paragraphs, bullet and numbered lists, **bold**, *italic* and `code`. Everything else
// stays as the characters it is. No HTML is ever parsed or injected, and a link is shown
// as its text only, so nothing the model (or text it read on a card) writes can become
// markup or a clickable address.

const INLINE = /\*\*([^*\n]+?)\*\*|`([^`\n]+?)`|\*([^*\s](?:[^*\n]*?[^*\s])?)\*|\[([^\]\n]+)\]\([^)\s]*\)/g;

function renderInline(text: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  let index = 0;
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0;
    if (start > last) out.push(text.slice(last, start));
    const key = `i${index++}`;
    if (match[1] !== undefined) out.push(<strong key={key} className="font-semibold">{match[1]}</strong>);
    else if (match[2] !== undefined) {
      out.push(<code key={key} className="rounded bg-gray-200/70 px-1 py-0.5 font-mono text-[0.85em] dark:bg-gray-700/70">{match[2]}</code>);
    } else if (match[3] !== undefined) out.push(<em key={key}>{match[3]}</em>);
    else out.push(match[4]);
    last = start + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

type TextBlock = { kind: "text"; heading: boolean; text: string };
type ListBlock = { kind: "list"; ordered: boolean; items: string[] };
type Block = TextBlock | ListBlock;

function toBlocks(source: string): Block[] {
  const blocks: Block[] = [];
  // The paragraph or list the next line may continue. A blank line or a heading ends it.
  let open: Block | null = null;
  for (const raw of source.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) {
      open = null;
      continue;
    }
    const bullet = /^[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\d{1,3}[.)]\s+(.*)$/.exec(line);
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    const item = bullet ?? numbered;
    if (item) {
      const ordered = !bullet;
      if (open?.kind === "list" && open.ordered === ordered) {
        open.items.push(item[1]);
      } else {
        open = { kind: "list", ordered, items: [item[1]] };
        blocks.push(open);
      }
    } else if (heading) {
      blocks.push({ kind: "text", heading: true, text: heading[1] });
      open = null;
    } else if (open?.kind === "text") {
      open.text += ` ${line}`;
    } else {
      open = { kind: "text", heading: false, text: line };
      blocks.push(open);
    }
  }
  return blocks;
}

function FormattedReply({ text }: { text: string }) {
  const blocks = React.useMemo(() => toBlocks(text), [text]);
  return (
    <div className="space-y-1.5 break-words text-gray-800 dark:text-gray-200" data-testid="command-reply">
      {blocks.map((block, i) => {
        if (block.kind === "list") {
          const List = block.ordered ? "ol" : "ul";
          return (
            <List key={i} className={`space-y-0.5 pl-5 ${block.ordered ? "list-decimal" : "list-disc"}`}>
              {block.items.map((item, j) => (
                <li key={j}>{renderInline(item)}</li>
              ))}
            </List>
          );
        }
        return (
          <p key={i} className={block.heading ? "font-semibold" : undefined}>
            {renderInline(block.text)}
          </p>
        );
      })}
    </div>
  );
}

// ── The cards that changed ────────────────────────────────────────────────────

type ChangedCard = { cardId: string; title: string; what: string[] };

/** One row per card, in the order the run first touched it, saying everything that happened to it. */
function groupChanges(changes: AgentCardChange[], columnTitle: (id: string) => string): ChangedCard[] {
  const rows = new Map<string, ChangedCard>();
  for (const change of changes) {
    const row = rows.get(change.cardId) ?? { cardId: change.cardId, title: change.title, what: [] };
    row.title = change.title;
    const to = change.to ? columnTitle(change.to) : "";
    const what =
      change.kind === "added" ? "Added"
      : change.kind === "completed" ? "Completed"
      : change.kind === "moved" ? (to ? `Moved to ${to}` : "Moved")
      : "Updated";
    if (!row.what.includes(what)) row.what.push(what);
    rows.set(change.cardId, row);
  }
  return [...rows.values()];
}

const SKIP_REASON: Record<string, string> = {
  changed: "changed since, so it was left alone",
  missing: "no longer on the board",
  failed: "could not be put back",
  unknown: "could not be checked",
};

export function CommandBar({
  columns,
  tagDefinitions = [],
  cards = [],
  onOpenCard,
}: {
  columns: Column[];
  tagDefinitions?: Tag[];
  /** The board's cards, used to turn a changed card into a link that opens it. */
  cards?: Card[];
  onOpenCard?: (card: Card) => void;
}) {
  const { runBoardCommand, undoBoardCommand, isLoading, error } = useAI({
    availableTags: tagDefinitions,
    availableColumns: columns,
  });
  const [instruction, setInstruction] = React.useState("");
  const [result, setResult] = React.useState<AgentCommandResult | null>(null);
  const [undone, setUndone] = React.useState<AgentUndoResult | null>(null);
  const [busy, setBusy] = React.useState<"run" | "undo" | null>(null);
  // True when a later command failed and the result on show belongs to an earlier one.
  const [earlier, setEarlier] = React.useState(false);

  const handleSubmit = React.useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!instruction.trim() || isLoading) return;
      setBusy("run");
      const res = await runBoardCommand(instruction);
      setBusy(null);
      // The run changed the board on the server: read it now, not when realtime gets round to it.
      requestCloudCatchUp();
      // The last result is only replaced by a new one. If this command failed or timed
      // out, the last run still happened, and its Undo has to stay within reach.
      if (res) {
        setResult(res);
        setUndone(null);
        setEarlier(false);
        setInstruction("");
      } else if (result) {
        setEarlier(true);
      }
    },
    [instruction, isLoading, runBoardCommand, result]
  );

  const handleUndo = React.useCallback(async () => {
    if (!result?.runId || isLoading) return;
    setBusy("undo");
    const res = await undoBoardCommand(result.runId);
    setBusy(null);
    requestCloudCatchUp(); // An Undo changes the board on the server too.
    if (res) setUndone(res);
  }, [result, isLoading, undoBoardCommand]);

  const dismiss = React.useCallback(() => {
    setResult(null);
    setUndone(null);
    setEarlier(false);
  }, []);

  const changed = React.useMemo(
    () => groupChanges(result?.changes ?? [], (id) => columns.find((column) => column.id === id)?.title ?? ""),
    [result, columns]
  );
  const cardsById = React.useMemo(() => new Map(cards.map((card) => [card.id, card])), [cards]);
  const failCount = result?.steps.filter((s) => !s.ok).length ?? 0;
  // Undo goes away once it has done all it can. It stays when a card could not be written
  // back, because the message then says to try again and that needs something to press.
  const canUndo = Boolean(result?.undoable && result.runId && (!undone || undone.retryable));

  return (
    <div className="mx-auto w-full max-w-3xl px-4">
      <form onSubmit={handleSubmit} className="flex items-center gap-2">
        <div className="relative flex-1">
          <Sparkles className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-violet-500" />
          <input
            type="text"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            disabled={isLoading}
            maxLength={1000}
            placeholder="Tell the board what to do, e.g. “move my high-priority design cards to To Do”"
            aria-label="Natural-language board command"
            className="w-full rounded-lg border border-gray-200 bg-white py-2 pl-9 pr-3 text-sm text-gray-900 placeholder:text-gray-400 focus:border-violet-400 focus:outline-none focus:ring-2 focus:ring-violet-200 disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100 dark:placeholder:text-gray-500 dark:focus:ring-violet-900/40"
          />
        </div>
        <button
          type="submit"
          disabled={isLoading || !instruction.trim()}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy === "run" ? <Loader2 className="h-4 w-4 animate-spin" /> : <ArrowRight className="h-4 w-4" />}
          {busy === "run" ? "Working…" : "Run"}
        </button>
      </form>

      {error && (
        <div role="alert" className="mt-2 flex items-start gap-2 rounded-md bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-900/20 dark:text-red-400">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {result && (
        <div
          role="status"
          aria-label="Command result"
          className="mt-2 rounded-lg border border-gray-100 bg-gray-50 px-3 py-2.5 text-sm dark:border-gray-800 dark:bg-gray-900/40"
        >
          {earlier && (
            // The error above is for a newer command. Without this the old result reads as its answer.
            <p className="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">From your earlier command</p>
          )}
          {result.replayed && (
            <p className="mb-1 text-xs font-medium text-gray-500 dark:text-gray-400">From your first attempt. Nothing was run again.</p>
          )}
          <div className="flex items-start gap-2">
            <div className={`max-h-48 min-w-0 flex-1 overflow-y-auto ${undone ? "opacity-60" : ""}`}>
              <FormattedReply text={result.summary} />
            </div>
            <button
              type="button"
              onClick={dismiss}
              aria-label="Dismiss result"
              className="shrink-0 rounded p-0.5 text-gray-400 hover:bg-gray-200 hover:text-gray-600 dark:hover:bg-gray-800 dark:hover:text-gray-300"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {changed.length > 0 && !undone && (
            <ul aria-label="Cards changed" className="mt-2 space-y-1 border-t border-gray-200 pt-2 dark:border-gray-800">
              {changed.map((row) => {
                // The card arrives over realtime, so it can be missing for a moment.
                const card = cardsById.get(row.cardId);
                const title = card?.title ?? row.title;
                return (
                  <li key={row.cardId} className="flex min-w-0 items-baseline gap-2">
                    <span className="shrink-0 text-xs text-gray-500 dark:text-gray-400">{row.what.join(", ")}</span>
                    {card && onOpenCard ? (
                      <button
                        type="button"
                        onClick={() => onOpenCard(card)}
                        title="Open this card"
                        className="min-w-0 truncate text-left font-medium text-violet-700 underline decoration-violet-300 underline-offset-2 hover:text-violet-900 dark:text-violet-300 dark:hover:text-violet-100"
                      >
                        {title}
                      </button>
                    ) : (
                      <span className="min-w-0 truncate font-medium text-gray-800 dark:text-gray-200">{title}</span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          {undone && (
            <div className="mt-2 border-t border-gray-200 pt-2 dark:border-gray-800">
              <p className="text-gray-800 dark:text-gray-200">{undone.summary}</p>
              {undone.skipped.length > 0 && (
                <ul aria-label="Cards not put back" className="mt-1 space-y-0.5 text-xs text-gray-600 dark:text-gray-400">
                  {undone.skipped.map((item, i) => (
                    <li key={`${item.cardId ?? "none"}-${i}`}>
                      <span className="font-medium">{item.title}</span>: {SKIP_REASON[item.reason] ?? SKIP_REASON.unknown}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {(canUndo || failCount > 0 || result.stoppedAtCap) && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
              {canUndo && (
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={isLoading}
                  // The toolbar has its own Undo, for edits made by hand. This one is for the run.
                  aria-label="Undo this command"
                  className="inline-flex items-center gap-1 rounded-md border border-gray-300 bg-white px-2 py-1 font-medium text-gray-700 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
                >
                  {busy === "undo" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Undo2 className="h-3 w-3" />}
                  {busy === "undo" ? "Undoing…" : "Undo"}
                </button>
              )}
              {failCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-red-700 dark:bg-red-900/30 dark:text-red-400">
                  <AlertCircle className="h-3 w-3" />
                  {failCount} failed
                </span>
              )}
              {result.stoppedAtCap && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400">
                  did not finish
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
