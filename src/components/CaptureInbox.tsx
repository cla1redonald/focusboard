import React from "react";
import {
  X,
  Check,
  Clock3,
  Pencil,
  ChevronDown,
  ChevronRight,
  Inbox,
  Loader2,
  EyeOff,
  ExternalLink,
  RotateCcw,
  Layers,
} from "lucide-react";
import type { Column, Tag } from "../app/types";
import type { CaptureQueueItem, ParsedCaptureCard, PossibleRepeat } from "../app/captureTypes";
import { SOURCE_CONFIG } from "../app/captureTypes";
import {
  PROTECTED_LABELS,
  cutText,
  expiresAt,
  ignoreRuleFor,
  isStillParsing,
  openSuggestions,
  protectedReason,
  provenanceOf,
  suggestionsOf,
  type CaptureSettings,
  type InboxEntry,
} from "../app/captureRules";
import { shownCandidates, type AddedForYou, type DecideExtra } from "../app/useCaptureQueue";

type Edits = NonNullable<DecideExtra["edits"]>;

type Props = {
  open: boolean;
  entries: InboxEntry<CaptureQueueItem>[];
  addedForYou: AddedForYou[];
  expiredItems: CaptureQueueItem[];
  /** Open suggestions, plus one per digest and per capture still being read. */
  waitingCount: number;
  /** Open captures on the server that are not loaded yet. */
  notLoaded: number;
  /** Added-for-you and expired captures on the server that are not loaded yet. */
  olderNotLoaded: number;
  nowMs: number;
  loadError?: boolean;
  columns: Column[];
  tags: Tag[];
  settings: CaptureSettings;
  /** The title of the card or capture a possible repeat points at, when it is known here. */
  repeatTitle?: (repeat: PossibleRepeat) => string | undefined;
  onClose: () => void;
  onAccept: (item: CaptureQueueItem, suggestion: ParsedCaptureCard, edits?: Edits) => void;
  onDismissSuggestion: (item: CaptureQueueItem, suggestionId: string) => void;
  onDismissCapture: (item: CaptureQueueItem) => void;
  onSnooze: (captureId: string, minutes: number) => void;
  /** Called with captures that were on screen. This starts their retention clock. */
  onShown: (captureIds: string[]) => void;
  onRestore: (captureId: string) => void;
  /** "Ignore things like this": adds a rule for the item's sender or channel. */
  onIgnore: (item: CaptureQueueItem) => void;
  onLoadMore: () => void;
  onLoadOlder: () => void;
  onOpenCard?: (cardId: string) => void;
  onOpenSettings?: () => void;
};

const DAY_MS = 86_400_000;
const sectionLabel = "text-[10px] font-medium uppercase tracking-wide text-gray-400 dark:text-gray-500";
const iconButton =
  "rounded-lg p-1.5 text-gray-400 transition hover:bg-gray-100 hover:text-gray-600 dark:hover:bg-gray-700 dark:hover:text-gray-300";
const smallButton =
  "shrink-0 rounded-lg border border-gray-200 dark:border-gray-600 px-2.5 py-1 text-[10px] font-medium text-gray-600 dark:text-gray-300 transition hover:bg-white dark:hover:bg-gray-700";
const chip = "rounded-full px-2 py-0.5 text-[10px]";
const neutralChip = `${chip} bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-400`;
const warnChip = `${chip} bg-amber-50 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400`;
const field =
  "rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-2 py-1 text-xs text-gray-700 dark:text-gray-300 outline-none focus:border-emerald-500";
const textField =
  "w-full rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-2.5 py-1.5 text-sm text-gray-900 dark:text-white outline-none focus:border-emerald-500 focus:ring-2 focus:ring-emerald-500/20";

function relativeTime(iso: string, nowMs: number): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const diffMin = Math.floor((nowMs - then) / 60_000);
  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${Math.floor(diffHours / 24)}d ago`;
}

function fullTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString();
}

function dayLabel(day: string, nowMs: number): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const key = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  if (day === key(new Date(nowMs))) return "today";
  if (day === key(new Date(nowMs - DAY_MS))) return "yesterday";
  return day;
}

/** Who or where a capture came from, in a few words. */
function originText(item: CaptureQueueItem): string {
  const origin = provenanceOf(item.raw_metadata);
  if (item.source === "slack" && origin.channel) return `#${origin.channel.replace(/^#+/, "")}`;
  return origin.sender ?? origin.channel ?? "";
}

/**
 * Report captures as shown once their element is really on screen. Where the
 * browser cannot tell (no IntersectionObserver), being rendered counts.
 */
function useShown(ids: string[], onShown: (ids: string[]) => void) {
  const ref = React.useRef<HTMLDivElement | null>(null);
  const key = ids.join(",");
  const report = React.useRef(onShown);
  React.useEffect(() => {
    report.current = onShown;
  }, [onShown]);
  React.useEffect(() => {
    if (!key) return;
    const list = key.split(",");
    const node = ref.current;
    if (typeof IntersectionObserver === "undefined" || !node) {
      report.current(list);
      return;
    }
    const observer = new IntersectionObserver((seen) => {
      if (seen.some((entry) => entry.isIntersecting)) {
        report.current(list);
        observer.disconnect();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [key]);
  return ref;
}

type RowProps = Pick<
  Props,
  | "nowMs"
  | "columns"
  | "tags"
  | "settings"
  | "repeatTitle"
  | "onAccept"
  | "onDismissSuggestion"
  | "onDismissCapture"
  | "onSnooze"
  | "onShown"
  | "onIgnore"
>;

function SuggestionRow({
  item,
  suggestion,
  columns,
  tags,
  repeatTitle,
  onAccept,
  onDismissSuggestion,
}: { item: CaptureQueueItem; suggestion: ParsedCaptureCard } & Pick<
  RowProps,
  "columns" | "tags" | "repeatTitle" | "onAccept" | "onDismissSuggestion"
>) {
  const sortedColumns = React.useMemo(() => [...columns].sort((a, b) => a.order - b.order), [columns]);
  const fallbackColumn =
    sortedColumns.find((c) => c.id === "backlog")?.id ?? sortedColumns.find((c) => !c.isTerminal)?.id ?? "backlog";
  const knownColumn = (id: string | undefined) => (id && columns.some((c) => c.id === id) ? id : undefined);

  const [editing, setEditing] = React.useState(false);
  const [title, setTitle] = React.useState(suggestion.title);
  const [column, setColumn] = React.useState(knownColumn(suggestion.suggestedColumn) ?? fallbackColumn);
  const [swimlane, setSwimlane] = React.useState<"work" | "personal">(suggestion.swimlane ?? "work");
  const [dueDate, setDueDate] = React.useState(suggestion.dueDate ?? "");
  const [chosenTags, setChosenTags] = React.useState<string[]>(suggestion.tags ?? []);
  const [notes, setNotes] = React.useState(suggestion.notes ?? "");

  const id = suggestion.id ?? "s1";

  if (suggestion.decision) {
    return (
      <div className="flex items-center gap-2 text-xs text-gray-400 dark:text-gray-500">
        {suggestion.decision === "accepted" ? <Check size={12} className="text-emerald-500" /> : <X size={12} />}
        <span className="truncate">
          {suggestion.decision === "accepted" ? (suggestion.auto ? "Added for you: " : "Added: ") : "Dismissed: "}
          {suggestion.title}
        </span>
      </div>
    );
  }

  const startEditing = () => {
    setTitle(suggestion.title);
    setColumn(knownColumn(suggestion.suggestedColumn) ?? fallbackColumn);
    setSwimlane(suggestion.swimlane ?? "work");
    setDueDate(suggestion.dueDate ?? "");
    setChosenTags(suggestion.tags ?? []);
    setNotes(suggestion.notes ?? "");
    setEditing(true);
  };

  if (editing) {
    return (
      <div className="space-y-2 rounded-lg bg-gray-50 dark:bg-gray-700/40 p-2">
        <input type="text" value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Card title" className={textField} autoFocus />
        <div className="flex flex-wrap gap-2">
          <select value={column} onChange={(e) => setColumn(e.target.value)} aria-label="Column" className={field}>
            {sortedColumns.map((col) => (
              <option key={col.id} value={col.id}>
                {col.title}
              </option>
            ))}
          </select>
          <select
            value={swimlane}
            onChange={(e) => setSwimlane(e.target.value as "work" | "personal")}
            aria-label="Swimlane"
            className={field}
          >
            <option value="work">Work</option>
            <option value="personal">Personal</option>
          </select>
          <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} aria-label="Due date" className={field} />
        </div>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          rows={3}
          aria-label="Card notes"
          className={textField}
          placeholder="Notes"
        />
        {tags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {tags.map((tag) => {
              const selected = chosenTags.includes(tag.id);
              return (
                <button
                  key={tag.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setChosenTags((prev) => (selected ? prev.filter((t) => t !== tag.id) : [...prev, tag.id]))}
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium transition ${
                    selected ? "ring-2 ring-emerald-500/40" : "opacity-50 hover:opacity-80 dark:opacity-70 dark:hover:opacity-100"
                  }`}
                  style={{ backgroundColor: `${tag.color}20`, color: tag.color }}
                >
                  <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: tag.color }} />
                  {tag.name}
                </button>
              );
            })}
          </div>
        )}
        <div className="flex gap-2 pt-1">
          <button
            type="button"
            disabled={title.trim().length === 0}
            onClick={() => {
              onAccept(item, suggestion, {
                title: title.trim(),
                suggestedColumn: column,
                swimlane,
                dueDate: dueDate || undefined,
                tags: chosenTags,
                notes: notes.trim() || undefined,
              });
              setEditing(false);
            }}
            className="rounded-lg bg-emerald-500 px-3 py-1 text-xs font-medium text-white transition hover:bg-emerald-600 disabled:opacity-50"
          >
            Add card
          </button>
          <button
            type="button"
            onClick={() => setEditing(false)}
            className="rounded-lg border border-gray-200 dark:border-gray-600 px-3 py-1 text-xs text-gray-600 dark:text-gray-400 transition hover:bg-gray-50 dark:hover:bg-gray-700"
          >
            Cancel
          </button>
        </div>
      </div>
    );
  }

  const repeat = suggestion.possibleRepeat;
  // The old extractor stored the matching card's title itself.
  const repeatName = repeat ? repeatTitle?.(repeat) : suggestion.duplicateOf;
  const columnTitle = knownColumn(suggestion.suggestedColumn)
    ? columns.find((c) => c.id === suggestion.suggestedColumn)?.title
    : undefined;

  return (
    <div className="flex items-start gap-2" data-suggestion={`${item.id}:${id}`}>
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium text-gray-900 dark:text-white break-words">{suggestion.title}</div>
        {suggestion.notes && <div className="mt-0.5 text-xs text-gray-500 dark:text-gray-400 line-clamp-2">{suggestion.notes}</div>}
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          {suggestion.parsed === false ? (
            <span className={neutralChip} title="The model did not write this. It is the text as it arrived.">
              Original text
            </span>
          ) : (
            <span className={neutralChip}>{suggestion.confidence >= 0.8 ? "Clear" : "Unsure"}</span>
          )}
          {suggestion.notTask && <span className={warnChip}>May not be a task</span>}
          {(repeat ?? suggestion.duplicateOf) && (
            <span className={warnChip}>
              {repeat?.kind === "capture" ? "Possible repeat of another capture" : "Possible repeat of a card"}
              {repeatName ? `: ${repeatName}` : ""}
            </span>
          )}
          {suggestion.dueDate && <span className={neutralChip}>Due {suggestion.dueDate}</span>}
          {columnTitle && <span className={neutralChip}>{columnTitle}</span>}
          {suggestion.swimlane === "personal" && (
            <span className={`${chip} bg-purple-50 dark:bg-purple-900/30 text-purple-600 dark:text-purple-400`}>Personal</span>
          )}
          {suggestion.tags?.map((tagId) => {
            const tag = tags.find((t) => t.id === tagId);
            if (!tag) return null;
            return (
              <span key={tagId} className={`${chip} font-medium`} style={{ backgroundColor: `${tag.color}20`, color: tag.color }}>
                {tag.name}
              </span>
            );
          })}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => onAccept(item, suggestion)}
          className="rounded-lg bg-emerald-50 p-1.5 text-emerald-600 transition hover:bg-emerald-100 dark:bg-emerald-900/30 dark:text-emerald-400 dark:hover:bg-emerald-900/50"
          title="Add to the board"
          aria-label={`Add "${suggestion.title}" to the board`}
        >
          <Check size={14} />
        </button>
        <button type="button" onClick={startEditing} className={iconButton} title="Edit, then add" aria-label={`Edit "${suggestion.title}"`}>
          <Pencil size={14} />
        </button>
        <button
          type="button"
          onClick={() => onDismissSuggestion(item, id)}
          className={iconButton}
          title="Dismiss this suggestion"
          aria-label={`Dismiss "${suggestion.title}"`}
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}

function Provenance({ item, nowMs }: { item: CaptureQueueItem; nowMs: number }) {
  const source = SOURCE_CONFIG[item.source];
  const origin = provenanceOf(item.raw_metadata);
  const from = originText(item);
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
      <span className="text-sm" aria-hidden="true">
        {source.icon}
      </span>
      <span className="text-[10px] font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">{source.label}</span>
      {from && (
        <span className="max-w-[14rem] truncate text-[11px] text-gray-600 dark:text-gray-300" title={from}>
          {from}
        </span>
      )}
      <span className="text-[10px] text-gray-400 dark:text-gray-500" title={fullTime(item.created_at)}>
        {relativeTime(item.created_at, nowMs)}
      </span>
      {origin.link && (
        <a
          href={origin.link}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-0.5 text-[10px] text-emerald-600 hover:underline dark:text-emerald-400"
        >
          Open original <ExternalLink size={10} />
        </a>
      )}
    </div>
  );
}

function ExpiryNote({ item, settings, nowMs }: { item: CaptureQueueItem; settings: CaptureSettings; nowMs: number }) {
  const reason = protectedReason(item, nowMs);
  const at = expiresAt(item, settings);
  const daysLeft = at === null ? null : Math.max(0, Math.ceil((at - nowMs) / DAY_MS));
  if (!reason && (daysLeft === null || daysLeft > 7)) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {reason && (
        <span className={warnChip} title="Items like this never expire before you have seen them.">
          {PROTECTED_LABELS[reason]}
        </span>
      )}
      {daysLeft !== null && daysLeft <= 7 && (
        <span className={neutralChip}>{daysLeft <= 1 ? "Expires within a day" : `Expires in ${daysLeft} days`}</span>
      )}
    </div>
  );
}

function CaptureCard({ item, ...rest }: { item: CaptureQueueItem } & RowProps) {
  const { nowMs, settings, onDismissCapture, onSnooze, onIgnore, onShown } = rest;
  const [showOriginal, setShowOriginal] = React.useState(false);
  const source = SOURCE_CONFIG[item.source];
  const parsing = isStillParsing(item, nowMs);
  const suggestions = suggestionsOf(item, nowMs);
  const open = suggestions.filter((s) => !s.decision);
  const rule = ignoreRuleFor(item.source, item.raw_metadata);
  // The same inside an open digest: each item counts as shown when it is on
  // screen itself, not when the digest it sits in is.
  const ref = useShown(item.first_shown_at !== null ? [] : [item.id], onShown);
  const onlyRaw = suggestions.length === 1 && suggestions[0].parsed === false && !suggestions[0].notes;

  return (
    <div
      ref={ref}
      data-capture={item.id}
      className={`rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 border-l-4 ${source.borderColor} ${source.darkBorderColor} p-3`}
    >
      <div className="mb-2 flex items-start justify-between gap-2">
        <Provenance item={item} nowMs={nowMs} />
        <div className="flex shrink-0 items-center gap-0.5">
          <button
            type="button"
            onClick={() => onSnooze(item.id, 60)}
            className={iconButton}
            title="Snooze for 1 hour"
            aria-label="Snooze capture for 1 hour"
          >
            <Clock3 size={14} />
          </button>
          <button
            type="button"
            onClick={() => onDismissCapture(item)}
            className={iconButton}
            title={open.length > 1 ? `Dismiss all ${open.length} suggestions` : "Dismiss capture"}
            aria-label="Dismiss capture"
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {parsing ? (
        <div className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-400">
          <Loader2 size={14} className="shrink-0 animate-spin text-emerald-500" />
          <span className="truncate">{cutText(item.raw_content, 120)}</span>
        </div>
      ) : (
        <div className="space-y-2">
          {suggestions.map((suggestion) => (
            <SuggestionRow key={`${suggestion.id}:${suggestion.decision ?? "open"}`} item={item} suggestion={suggestion} {...rest} />
          ))}
        </div>
      )}

      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <ExpiryNote item={item} settings={settings} nowMs={nowMs} />
        <div className="ml-auto flex items-center gap-3">
          {!parsing && !onlyRaw && (
            <button
              type="button"
              onClick={() => setShowOriginal((prev) => !prev)}
              aria-expanded={showOriginal}
              className="text-[10px] text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
            >
              {showOriginal ? "Hide original" : "Show original"}
            </button>
          )}
          {rule && (
            <button
              type="button"
              onClick={() => onIgnore(item)}
              title={`Stop showing ${source.label} captures from ${rule.kind === "channel" ? "#" : ""}${rule.value}`}
              className="inline-flex items-center gap-1 text-[10px] text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
            >
              <EyeOff size={10} /> Ignore things like this
            </button>
          )}
        </div>
      </div>
      {showOriginal && (
        <div className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-gray-50 dark:bg-gray-700/40 p-2 text-xs text-gray-600 dark:text-gray-300">
          {item.raw_content}
        </div>
      )}
    </div>
  );
}

function DigestEntry({ entry, ...rest }: { entry: Extract<InboxEntry<CaptureQueueItem>, { kind: "digest" }> } & RowProps) {
  const { nowMs, onShown, onDismissCapture } = rest;
  const [expanded, setExpanded] = React.useState(false);
  const source = SOURCE_CONFIG[entry.source];
  const waiting = entry.items.filter((item) => openSuggestions(item, nowMs).length > 0);
  const held = waiting.filter((item) => protectedReason(item, nowMs) !== null).length;
  const unseen = shownCandidates(entry, expanded, nowMs).filter(
    (id) => entry.items.find((item) => item.id === id)?.first_shown_at === null
  );
  // Closed, the one line stands for its routine items. Open, each item reports
  // for itself (see CaptureCard), so a long digest does not start the expiry
  // clock on items she has not scrolled to.
  const ref = useShown(expanded ? [] : unseen, onShown);

  return (
    <div
      ref={ref}
      data-digest={entry.key}
      className={`rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/30 border-l-4 ${source.borderColor} ${source.darkBorderColor} p-3`}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {expanded ? <ChevronDown size={14} className="text-gray-400" /> : <ChevronRight size={14} className="text-gray-400" />}
          <Layers size={14} className="shrink-0 text-gray-400" />
          <span className="truncate text-sm font-medium text-gray-900 dark:text-white">
            {source.label} digest, {dayLabel(entry.day, nowMs)}
          </span>
          <span className={neutralChip}>
            {waiting.length} item{waiting.length === 1 ? "" : "s"}
          </span>
          {held > 0 && !expanded && (
            <span className={warnChip} title="Money, tax, legal, security or dated items. They do not expire until you open this.">
              {held} to check
            </span>
          )}
        </button>
        {expanded && waiting.length > 1 && (
          <button type="button" onClick={() => waiting.forEach((item) => onDismissCapture(item))} className={smallButton}>
            Dismiss all ({waiting.length})
          </button>
        )}
      </div>
      {!expanded && (
        <div className="mt-1 pl-9 text-[11px] text-gray-500 dark:text-gray-400">Nothing here becomes a card unless you add it.</div>
      )}
      {expanded && (
        <div className="mt-2 space-y-2">
          {waiting.map((item) => (
            <CaptureCard key={item.id} item={item} {...rest} />
          ))}
        </div>
      )}
    </div>
  );
}

export function CaptureInbox(props: Props) {
  const {
    open,
    entries,
    addedForYou,
    expiredItems,
    waitingCount,
    notLoaded,
    olderNotLoaded,
    nowMs,
    loadError,
    onClose,
    onRestore,
    onLoadMore,
    onLoadOlder,
    onOpenCard,
    onOpenSettings,
  } = props;
  const [addedExpanded, setAddedExpanded] = React.useState(false);
  const [expiredExpanded, setExpiredExpanded] = React.useState(false);

  // Close on Escape key, matching other panels
  React.useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const rowProps: RowProps = {
    nowMs,
    columns: props.columns,
    tags: props.tags,
    settings: props.settings,
    repeatTitle: props.repeatTitle,
    onAccept: props.onAccept,
    onDismissSuggestion: props.onDismissSuggestion,
    onDismissCapture: props.onDismissCapture,
    onSnooze: props.onSnooze,
    onShown: props.onShown,
    onIgnore: props.onIgnore,
  };
  const nothing = entries.length === 0 && addedForYou.length === 0 && expiredItems.length === 0 && notLoaded === 0;

  return (
    <div className="fixed inset-0 z-[1200] flex items-center justify-center">
      <div className="absolute inset-0 bg-gray-900/30 dark:bg-gray-900/50 backdrop-blur-sm" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Capture Inbox"
        className="relative flex max-h-[90vh] w-[600px] max-w-[92vw] flex-col rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-xl"
      >
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-gray-100 dark:border-gray-700 px-6 py-4">
          <div>
            <div className="text-xl font-semibold text-gray-900 dark:text-white">Capture Inbox</div>
            <div className="text-xs text-gray-500 dark:text-gray-400" data-testid="capture-total">
              {waitingCount === 0 ? "Nothing to review" : `${waitingCount} to review`}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 hover:text-gray-600 dark:hover:text-gray-300"
            aria-label="Close"
          >
            <X size={20} />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto px-6 py-3">
          {loadError && (
            <div className="mb-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">
              The inbox could not be loaded. What is shown may be out of date.
            </div>
          )}

          {nothing && (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <div className="mb-4 rounded-full bg-gray-100 dark:bg-gray-700 p-4">
                <Inbox size={32} className="text-gray-400 dark:text-gray-500" />
              </div>
              <div className="text-sm font-medium text-gray-600 dark:text-gray-400">Nothing to review</div>
              <div className="mt-1 max-w-xs text-xs text-gray-400 dark:text-gray-500">
                Things you send from Slack, email or the browser wait here until you add or dismiss them.
              </div>
            </div>
          )}

          {(entries.length > 0 || notLoaded > 0) && (
            <div className="mb-4">
              <div className={`mb-2 ${sectionLabel}`}>To review</div>
              <div className="space-y-2">
                {entries.map((entry) =>
                  entry.kind === "digest" ? (
                    <DigestEntry key={entry.key} entry={entry} {...rowProps} />
                  ) : (
                    <CaptureCard key={entry.key} item={entry.item} {...rowProps} />
                  )
                )}
              </div>
              {notLoaded > 0 && (
                <div className="mt-2 flex items-center justify-between rounded-xl border border-dashed border-gray-200 dark:border-gray-700 px-3 py-2">
                  <span className="text-xs text-gray-500 dark:text-gray-400">
                    {notLoaded} older capture{notLoaded === 1 ? "" : "s"} not loaded
                  </span>
                  <button type="button" onClick={onLoadMore} className={smallButton}>
                    Load more
                  </button>
                </div>
              )}
            </div>
          )}

          {addedForYou.length > 0 && (
            <div className="mb-4">
              <button
                type="button"
                onClick={() => setAddedExpanded((prev) => !prev)}
                aria-expanded={addedExpanded}
                className={`mb-2 flex w-full items-center gap-1.5 ${sectionLabel} transition hover:text-gray-600 dark:hover:text-gray-300`}
              >
                {addedExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                Added for you ({addedForYou.length})
              </button>
              {addedExpanded && (
                <div className="space-y-2">
                  {addedForYou.map(({ item, suggestion }) => (
                    <div
                      key={`${item.id}:${suggestion.id}`}
                      className="flex items-center justify-between gap-2 rounded-xl border border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/30 p-3"
                    >
                      <div className="min-w-0">
                        <div className="truncate text-sm text-gray-700 dark:text-gray-300">{suggestion.title}</div>
                        <Provenance item={item} nowMs={nowMs} />
                      </div>
                      {onOpenCard && suggestion.cardId && (
                        <button type="button" onClick={() => onOpenCard(suggestion.cardId!)} className={smallButton}>
                          Open card
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {expiredItems.length > 0 && (
            <div>
              <button
                type="button"
                onClick={() => setExpiredExpanded((prev) => !prev)}
                aria-expanded={expiredExpanded}
                className={`mb-2 flex w-full items-center gap-1.5 ${sectionLabel} transition hover:text-gray-600 dark:hover:text-gray-300`}
              >
                {expiredExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                Expired ({expiredItems.length})
              </button>
              {expiredExpanded && (
                <div className="space-y-2">
                  {expiredItems.map((item) => {
                    const all = suggestionsOf(item, nowMs);
                    const first = all.find((s) => !s.decision) ?? all[0];
                    const title = first?.title ?? cutText(item.raw_content, 120);
                    return (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/30 p-3"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-sm text-gray-700 dark:text-gray-300">{title}</div>
                          <Provenance item={item} nowMs={nowMs} />
                        </div>
                        <button
                          type="button"
                          onClick={() => onRestore(item.id)}
                          aria-label={`Restore "${title}"`}
                          className={`inline-flex items-center gap-1 ${smallButton}`}
                        >
                          <RotateCcw size={10} /> Restore
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {olderNotLoaded > 0 && (
            <div className="mt-2 flex items-center justify-between rounded-xl border border-dashed border-gray-200 dark:border-gray-700 px-3 py-2">
              <span className="text-xs text-gray-500 dark:text-gray-400">
                {olderNotLoaded} older added or expired capture{olderNotLoaded === 1 ? "" : "s"} not loaded
              </span>
              <button type="button" onClick={onLoadOlder} className={smallButton}>
                Load older
              </button>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-gray-100 dark:border-gray-700 px-6 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-4 py-2 text-sm text-gray-700 dark:text-gray-300 hover:border-gray-300 dark:hover:border-gray-500 hover:bg-gray-50 dark:hover:bg-gray-600"
          >
            Close
          </button>
          {onOpenSettings && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="text-xs text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
            >
              Capture settings
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
