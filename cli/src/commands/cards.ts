import { FocusboardClient, type SlimCard } from "../client.js";
import { resolveId } from "../aliases.js";
import { info, isJson, isQuiet, printJson, paint } from "../output.js";

/**
 * Phase 4a — card mutation: fb add | move | done | block | edit | archive.
 *
 * Mutations follow the read-then-CAS discipline: fetch the card fresh, send its
 * version with the mutation. If something else changed the card in between, the
 * API answers 409 STALE_STATE and the error hint says to re-run — no silent
 * clobbers, ever.
 */

function parseDue(raw?: string): string | undefined {
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  const day = (offset: number) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  };
  if (lower === "today") return day(0);
  if (lower === "tomorrow") return day(1);
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  throw new Error(`Can't parse due date "${raw}" — use today, tomorrow, or YYYY-MM-DD`);
}

export async function addCommand(
  text: string[],
  opts: { column?: string; swimlane?: string; due?: string; tag?: string[]; notes?: string }
) {
  const title = text.join(" ").trim();
  if (!title) throw new Error('Nothing to add — usage: fb add "Draft the proposal" [--column doing]');

  const client = new FocusboardClient();
  const { card } = await client.cardAdd({
    title,
    ...(opts.column ? { column: opts.column } : {}),
    ...(opts.swimlane ? { swimlane: opts.swimlane } : {}),
    ...(parseDue(opts.due) ? { dueDate: parseDue(opts.due) } : {}),
    ...(opts.tag?.length ? { tags: opts.tag } : {}),
    ...(opts.notes ? { notes: opts.notes } : {}),
  });

  if (isJson()) {
    printJson({ card });
    return;
  }
  if (isQuiet()) {
    console.log(card.id);
    return;
  }
  info(`${paint("✓", "green")} Added "${card.title}" to ${card.column} (${card.swimlane})`);
}

async function freshVersion(
  client: FocusboardClient,
  idOrAlias: string
): Promise<{ id: string; version: number | null; title: string; card: SlimCard & { archived?: boolean } }> {
  const id = resolveId(idOrAlias);
  const { card } = await client.cardGet(id);
  return { id, version: card.version, title: card.title, card };
}

export async function moveCommand(
  idOrAlias: string | undefined,
  column: string | undefined,
  opts: { batch?: boolean } = {}
) {
  if (opts.batch) return moveBatchFromStdin();
  if (!idOrAlias || !column) {
    throw new Error('Usage: fb move <id> <column> — or pipe "id column" lines into fb move --batch');
  }
  const client = new FocusboardClient();
  const { id, version, title } = await freshVersion(client, idOrAlias);
  const { card } = await client.cardMove(id, version, column);

  if (isJson()) {
    printJson({ card });
    return;
  }
  info(`${paint("✓", "green")} Moved "${title}" → ${card.column}`);
}

/**
 * Phase 5b — fb move --batch: "id column" (or "id:column") pairs, one per
 * stdin line. Validated together server-side, executed per-card CAS, partial
 * success reported honestly.
 */
async function moveBatchFromStdin() {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const lines = Buffer.concat(chunks).toString("utf8").split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    throw new Error('Nothing on stdin — pipe "id column" lines into fb move --batch');
  }
  if (lines.length > 20) {
    throw new Error(`Too many moves (${lines.length}) — max 20 per batch`);
  }

  const moves = lines.map((line, i) => {
    const parts = line.includes(":") ? line.split(":") : line.split(/\s+/);
    const [rawId, to] = [parts[0]?.trim(), parts.slice(1).join(" ").trim()];
    if (!rawId || !to) throw new Error(`Line ${i + 1} is not "id column": ${line}`);
    return { id: resolveId(rawId), to };
  });

  const client = new FocusboardClient();
  const result = await client.cardBatchMove(moves);

  if (isJson()) {
    printJson(result);
    return;
  }
  if (isQuiet()) {
    for (const r of result.results) if (r.ok) console.log(r.id);
    return;
  }
  info(`${paint("✓", "green")} Moved ${result.moved}/${result.total}`);
  for (const r of result.results) {
    if (r.ok) info(`  ${paint("✓", "green")} "${r.title}" → ${r.to}`);
    else info(`  ${paint("✗", "red")} "${r.title}" → ${r.to} (${r.error}${r.error === "STALE_STATE" ? " — re-run fb list and retry" : ""})`);
  }
}

export async function doneCommand(idOrAlias: string) {
  const client = new FocusboardClient();
  const { id, version, title } = await freshVersion(client, idOrAlias);
  const { card } = await client.cardDone(id, version);

  if (isJson()) {
    printJson({ card });
    return;
  }
  info(`${paint("✓", "green")} Done — "${title}" → ${card.column}`);
}

export async function blockCommand(idOrAlias: string, opts: { reason?: string }) {
  const reason = opts.reason?.trim();
  if (!reason) throw new Error('A reason is required — fb block c-2 --reason "waiting on devops"');

  const client = new FocusboardClient();
  const { id, version, title } = await freshVersion(client, idOrAlias);
  // Two steps, CAS carried through: set the reason, then move to blocked with
  // the version the patch returned.
  const { card: patched } = await client.cardPatch(id, version, { blockedReason: reason });
  const { card } = await client.cardMove(id, patched.version, "blocked");

  if (isJson()) {
    printJson({ card });
    return;
  }
  info(`${paint("■", "red")} Blocked "${title}" — ${reason}`);
}

/** For fb edit: "none" or a blank value clears the field (null). */
function textOrClear(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  return value === "" || value === "none" ? null : raw;
}

/** For fb edit: parseDue, plus "none" to clear and a refusal of empty or impossible dates. */
function dueOrClear(raw: string): string | null {
  if (raw.toLowerCase() === "none") return null;
  const date = parseDue(raw);
  // Date rolls 2026-02-30 over into March, so a real date is one that survives the round trip.
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!date || Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(date)) {
    throw new Error(`Bad due date "${raw}" — use today, tomorrow, YYYY-MM-DD, or none`);
  }
  return date;
}

/** The card's tags plus `add`, minus `remove`, each name once whatever its capitals. */
function editTags(current: string[], add: string[], remove: string[]): string[] {
  const missing = remove.find((name) => !current.some((t) => t.toLowerCase() === name.toLowerCase()));
  if (missing !== undefined) {
    throw new Error(`The card has no tag "${missing}" — its tags: ${current.join(", ") || "(none)"}`);
  }
  const skip = new Set(remove.map((name) => name.toLowerCase()));
  return [...current, ...add].filter((name) => {
    const key = name.toLowerCase();
    if (skip.has(key)) return false;
    skip.add(key);
    return true;
  });
}

export async function editCommand(
  idOrAlias: string,
  opts: { title?: string; notes?: string; due?: string; tag?: string[]; untag?: string[]; blockReason?: string }
) {
  const { title, notes, due, tag = [], untag = [], blockReason } = opts;
  const retag = tag.length > 0 || untag.length > 0;
  if (!retag && [title, notes, due, blockReason].every((v) => v === undefined)) {
    throw new Error('Nothing to change — usage: fb edit c-3 --title "New title" (see fb edit --help)');
  }
  if (title !== undefined && !title.trim()) throw new Error("The title can't be blank");
  const both = tag.find((name) => untag.some((u) => u.toLowerCase() === name.toLowerCase()));
  if (both !== undefined) throw new Error(`Tag "${both}" is in both --tag and --untag — use one`);

  const fields: Parameters<FocusboardClient["cardPatch"]>[2] = {
    ...(title !== undefined ? { title } : {}),
    ...(notes !== undefined ? { notes: textOrClear(notes) } : {}),
    ...(due !== undefined ? { dueDate: dueOrClear(due) } : {}),
    ...(blockReason !== undefined ? { blockedReason: textOrClear(blockReason) } : {}),
  };

  const client = new FocusboardClient();
  const { id, version, title: oldTitle, card: current } = await freshVersion(client, idOrAlias);
  if (retag) fields.tags = editTags(current.tags, tag, untag);
  const { card } = await client.cardPatch(id, version, fields);

  if (isJson()) {
    printJson({ card });
    return;
  }
  const names = { title: "title", notes: "notes", dueDate: "due date", tags: "tags", blockedReason: "block reason" };
  const changed = Object.keys(fields).map((key) => names[key as keyof typeof names]);
  const renamed = card.title !== oldTitle ? ` → "${card.title}"` : "";
  info(`${paint("✓", "green")} Edited "${oldTitle}"${renamed} — changed ${changed.join(", ")}`);
}

export async function archiveCommand(idOrAlias: string) {
  const client = new FocusboardClient();
  const { id, version, title, card: current } = await freshVersion(client, idOrAlias);
  // An archived card needs no request: report it as it was read.
  const { card } = current.archived ? { card: current } : await client.cardArchive(id, version);

  if (isJson()) {
    printJson({ card });
    return;
  }
  const done = current.archived ? `"${title}" is already archived` : `${paint("✓", "green")} Archived "${title}"`;
  info(`${done} — you can restore it from the archive in the web app`);
}
