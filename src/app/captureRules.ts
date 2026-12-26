/**
 * Capture rules shared by the web app and the API.
 *
 * Everything here is a pure function of its arguments, so the inbox in the
 * browser and the routes on the server cannot disagree about what a setting
 * means, what counts as a repeat, or when an item may expire.
 */
import type {
  CaptureQueueItem,
  CaptureSource,
  ParsedCaptureCard,
  SuggestionDecision,
} from "./captureTypes.js";

const SOURCES: readonly CaptureSource[] = ["email", "slack", "shortcut", "browser", "whatsapp", "in_app"];
const TRIAGE: readonly string[] = ["pending", "processing", "ready"];

// ── Settings ───────────────────────────────────────────────────────────────────

/**
 * What happens to a capture from one source.
 *   off     kept out of the inbox (stored as dismissed, so nothing is lost)
 *   review  parsed, then waits for her (the default)
 *   digest  not parsed; rolled into one inbox entry per day
 *   add     parsed; a suggestion the extractor is sure about becomes a card
 */
export type CaptureMode = "off" | "review" | "digest" | "add";
export const CAPTURE_MODES: readonly CaptureMode[] = ["off", "review", "digest", "add"];
export const MODE_LABELS: Record<CaptureMode, string> = {
  off: "Off",
  review: "Review",
  digest: "Digest",
  add: "Add when clear",
};

export type IgnoreKind = "sender" | "channel";
export type IgnoreRule = {
  id: string;
  source: CaptureSource;
  kind: IgnoreKind;
  value: string;
  createdAt: string;
};

export type CaptureSettings = {
  modes: Partial<Record<CaptureSource, CaptureMode>>;
  ignore: IgnoreRule[];
  /** Days an unreviewed item is kept after it was first shown. 0 keeps it until she decides. */
  retentionDays: number;
};

export const DEFAULT_RETENTION_DAYS = 30;
export const RETENTION_CHOICES: readonly number[] = [7, 14, 30, 90, 0];
export const MAX_IGNORE_RULES = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return cutText(value.replace(/\s+/g, " ").trim(), max);
}

/**
 * Cut text to a length without leaving half of a character behind. Emoji and
 * some other characters are stored as two units; a cut between them leaves a
 * unit that the database refuses, and the whole write fails. The note left in
 * place of a secret is not cut through either: the cut moves to before it.
 */
export function cutText(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = Math.max(0, max);
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  for (const note of NOTES) {
    // Only a note that starts before the cut and ends after it fits in this stretch.
    const from = Math.max(0, end - note.length + 1);
    const at = value.slice(from, end + note.length - 1).indexOf(note);
    if (at >= 0) end = from + at;
  }
  return value.slice(0, end);
}

/**
 * Text the database can store. Postgres refuses a NUL character and half of a
 * two-unit character, in a text column and in JSON alike, and refuses the
 * whole row with it. Both are taken out, so the rest of the capture is kept.
 */
export function storableText(value: string): string {
  let clean = true;
  for (let i = 0; i < value.length && clean; i++) {
    const code = value.charCodeAt(i);
    if (code === 0 || (code >= 0xd800 && code <= 0xdfff)) clean = false;
  }
  if (clean) return value;
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value[i] + value[i + 1];
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    out += value[i];
  }
  return out;
}

/**
 * Settings live in the board's settings blob, which the browser writes. Read
 * them as untrusted: anything missing or malformed falls back to the safe
 * default (Review, no rules, 30 days). The one exception is a retention period
 * that is there but cannot be read: that means keep, because expiring on a
 * default would override a choice she made.
 */
export function normalizeCaptureSettings(raw: unknown): CaptureSettings {
  const input = isRecord(raw) ? raw : {};
  const modes: Partial<Record<CaptureSource, CaptureMode>> = {};
  if (isRecord(input.modes)) {
    for (const source of SOURCES) {
      const mode = input.modes[source];
      if (typeof mode === "string" && (CAPTURE_MODES as readonly string[]).includes(mode)) {
        modes[source] = mode as CaptureMode;
      }
    }
  }
  const ignore: IgnoreRule[] = [];
  if (Array.isArray(input.ignore)) {
    for (const entry of input.ignore) {
      if (!isRecord(entry)) continue;
      const source = entry.source;
      const kind = entry.kind;
      const value = normalizeMatchValue(kind === "channel" ? "channel" : "sender", entry.value);
      if (typeof source !== "string" || !(SOURCES as readonly string[]).includes(source)) continue;
      if (kind !== "sender" && kind !== "channel") continue;
      if (!value) continue;
      if (ignore.some((r) => r.source === source && r.kind === kind && r.value === value)) continue;
      ignore.push({
        id: cleanString(entry.id, 64) || `${source}:${kind}:${value}`,
        source: source as CaptureSource,
        kind,
        value,
        createdAt: cleanString(entry.createdAt, 40),
      });
      if (ignore.length >= MAX_IGNORE_RULES) break;
    }
  }
  const days = input.retentionDays;
  const retentionDays =
    days === undefined || days === null
      ? DEFAULT_RETENTION_DAYS
      : typeof days === "number" && Number.isFinite(days) && days >= 0 && days <= 3650
        ? Math.floor(days)
        : 0;
  return { modes, ignore, retentionDays };
}

export function modeFor(settings: CaptureSettings, source: CaptureSource): CaptureMode {
  return settings.modes[source] ?? "review";
}

// ── Where a capture came from ──────────────────────────────────────────────────

export type Provenance = { sender?: string; channel?: string; subject?: string; link?: string };

function firstString(meta: Record<string, unknown>, keys: string[], max: number): string | undefined {
  for (const key of keys) {
    const value = cleanString(meta[key], max);
    if (value) return value;
  }
  return undefined;
}

/** Only http and https links are ever rendered: metadata comes from outside. */
export function safeHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2000) return undefined;
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function provenanceOf(meta: unknown): Provenance {
  if (!isRecord(meta)) return {};
  const out: Provenance = {};
  const sender = firstString(meta, ["from", "sender", "author", "from_email"], 200);
  const channel = firstString(meta, ["channel", "chat", "group"], 200);
  const subject = firstString(meta, ["subject", "title"], 200);
  if (sender) out.sender = sender;
  if (channel) out.channel = channel;
  if (subject) out.subject = subject;
  for (const key of ["permalink", "url", "link", "source_url"]) {
    const link = safeHttpUrl(meta[key]);
    if (link) {
      out.link = link;
      break;
    }
  }
  return out;
}

// ── Ignore list ────────────────────────────────────────────────────────────────

/**
 * The form a sender or channel is compared in. A sender written as
 * "Name <a@b.example>" matches on the address alone, so a display name that
 * changes does not get past the rule.
 */
export function normalizeMatchValue(kind: IgnoreKind, value: unknown): string {
  const text = cleanString(value, 200).toLowerCase();
  if (!text) return "";
  if (kind === "channel") return text.replace(/^#+/, "");
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(text);
  if (angle) return angle[1];
  const bare = /[^\s<>()"',;]+@[^\s<>()"',;]+/.exec(text);
  return bare ? bare[0] : text;
}

/** The rule "ignore things like this" would add for an item, or null when there is nothing to match on. */
export function ignoreRuleFor(
  source: CaptureSource,
  meta: unknown
): { source: CaptureSource; kind: IgnoreKind; value: string } | null {
  const origin = provenanceOf(meta);
  const channel = normalizeMatchValue("channel", origin.channel);
  // On Slack "from" is whoever pressed the shortcut, which is her. A sender
  // rule there would ignore everything she captures, so only a channel counts.
  if (source === "slack") return channel ? { source, kind: "channel", value: channel } : null;
  const sender = normalizeMatchValue("sender", origin.sender);
  if (sender) return { source, kind: "sender", value: sender };
  if (channel) return { source, kind: "channel", value: channel };
  return null;
}

export function matchIgnore(settings: CaptureSettings, source: CaptureSource, meta: unknown): IgnoreRule | null {
  if (settings.ignore.length === 0) return null;
  const origin = provenanceOf(meta);
  const sender = normalizeMatchValue("sender", origin.sender);
  const channel = normalizeMatchValue("channel", origin.channel);
  for (const rule of settings.ignore) {
    if (rule.source !== source) continue;
    if (rule.kind === "sender" && sender && rule.value === sender) return rule;
    if (rule.kind === "channel" && channel && rule.value === channel) return rule;
  }
  return null;
}

// ── Secrets ────────────────────────────────────────────────────────────────────

const SECRET_NOTE = "[removed: looked like a secret]";
const CARD_NOTE = "[removed: looked like a card number]";
const NOTES = [SECRET_NOTE, CARD_NOTE];

// Every repeat below has an upper bound, so the time taken grows in step with
// the length of the text however it is written. Without one, text made to look
// like the start of a token over and over ("-eyJ-eyJ-eyJ...") is read again
// from each start to the end, which takes minutes for a megabyte.
//
// The bounds must not leave part of a secret behind either. At most
// 20,400 characters of a capture are searched (see redactAndCut), so a pattern
// that cannot fail once it has started reads up to 32,768: whatever is searched
// goes whole. Only the first part of a token has a lower bound (2,048), because
// raising it would bring the slow case back. A token with a longer first part
// is caught by the pattern after it.
const SECRET_PATTERNS: RegExp[] = [
  // A key block to its end marker, or to the end of the text when it has none.
  // Past the bound with neither in reach, the bounded stretch is still removed.
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:[\s\S]{0,32768}?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)|[\s\S]{0,32768})/g,
  /\beyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,32768}\.[A-Za-z0-9_-]{6,32768}/g,
  // What the pattern above cannot read: a token whose first part is longer
  // than its bound. Any unbroken run this long that starts like a token goes.
  /\beyJ[A-Za-z0-9_.-]{2048,32768}/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,32768}/g,
  /\b[srp]k_(?:live|test)_[A-Za-z0-9]{16,32768}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,32768}/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,32768}/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,32768}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,32768}/g,
  /\bfb_(?:pat|oat|ort)_[A-Za-z0-9_-]{16,32768}/g,
  /\bwhsec_[A-Za-z0-9+/=_-]{16,32768}/g,
];

// A value after a label: in quotes (which may then hold spaces, on one line),
// or an unbroken run. A quote may be escaped, as in JSON held in a JSON string.
// A quoted value the text ends inside counts too: its closing quote was cut
// off. Every repeat is bounded, as above. Read from one fixed position only.
const VALUE =
  /(?:(?<q>\\{0,4}["'])(?<quoted>[^\s"']{1,32768}|[^"'\n]{1,200})(?:\k<q>|$)|(?<bare>[^\s"']{1,32768}))/y;

// The two patterns below match a label and its separator, never the value. The
// search goes on right after the separator unless the value is removed, so a
// harmless label cannot hide a secret named inside its own value, as in
// "Note: DB_PASSWORD=..." or a web address with several parameters.

// Formatting that may end between a label and its separator: "*password*:",
// "**password**:", "`password`:", "<b>password</b>:".
const CLOSE_TAG = String.raw`<\/[A-Za-z][A-Za-z0-9]{0,9}>`;
const LABEL_END = String.raw`[*_~\x60]{0,6}(?:${CLOSE_TAG}){0,3}`;
// ":" and "=", and the forms code uses: ":=", "=>" and ": string =".
const OPERATOR = String.raw`(?::\s{0,5}(?:string|String|str)\s{0,5}=|:=|=>|[:=])`;

// "password: hunter2" and "the password is hunter2" keep the label and lose the
// value. The value must look like a credential (a digit, or long) so "token:
// please resend" and "the password is changing" are left alone.
const LABEL = new RegExp(
  String.raw`\b(?<name>pass(?:word|wd|code|phrase)?|pwd|secret|api[ _-]?key|(?:access|auth|bearer|refresh)[ _-]?token|token)\b${LABEL_END}` +
    String.raw`(?:\s{0,40}${OPERATOR}\s{0,40}|\s{1,5}(?:is|was)(?:\s{0,5}[:=]\s{0,40}|\s{1,5}|(?=[*~\x60]|<\/)))`,
  "gi"
);

// The same for a label written as a name in a config file, an environment
// variable or JSON: DB_PASSWORD=..., client_secret: ..., "apiKey": "...".
// A word edge is no use here, because an underscore is not one.
const CONFIG_NAME = new RegExp(
  String.raw`(?<kq>\\{0,4}["'])?(?<![A-Za-z0-9_.-])(?<name>[A-Za-z0-9_.-]{2,81})\k<kq>${LABEL_END}` +
    String.raw`(?<sep>(?:\s{1,5}(?:is|was))?\s{0,40}${OPERATOR}\s{0,40})`,
  "g"
);

// The same formatting when it ends after the separator: "*password:* ...",
// "<b>password:</b> ...". Read from one fixed position only.
const MARKS = /[*_~`]{1,6}/y;
const CLOSE_TAGS = new RegExp(`(?:${CLOSE_TAG}){1,3}`, "y");
const GAP = /\s{0,40}/y;

/**
 * Where the value starts, once formatting that closes after the separator is
 * passed over. Marks count only when the same marks were opened earlier on the
 * line. Without that, the *** a build log prints for a hidden value would be
 * skipped, and the name on the next line taken for the value.
 */
function skipClosing(text: string, nameAt: number, name: string, at: number): number {
  const read = (pattern: RegExp, from: number): string => {
    pattern.lastIndex = from;
    return pattern.exec(text)?.[0] ?? "";
  };
  let end = at;
  const marks = read(MARKS, at);
  if (marks) {
    // A name may itself start with the mark, as in "_password:_".
    const before = text.slice(Math.max(0, nameAt - 200), nameAt) + (/^_{0,6}/.exec(name)?.[0] ?? "");
    const line = before.slice(before.lastIndexOf("\n") + 1);
    const opening = [...marks].reverse().join("");
    for (let i = line.indexOf(opening); i >= 0; i = line.indexOf(opening, i + 1)) {
      if (i > 0 && /[A-Za-z0-9]/.test(line[i - 1])) continue; // inside a word, as in DB_PASSWORD
      end += marks.length;
      break;
    }
  }
  end += read(CLOSE_TAGS, end).length;
  return end === at ? at : end + read(GAP, end).length;
}

// A setting's name where a value was expected, plain, quoted or formatted, as
// in "Password:" above a line "OAUTH2_TOKEN = ...". Read from one fixed position.
const SETTING = new RegExp(
  String.raw`(?:<[A-Za-z][A-Za-z0-9]{0,9}>){0,3}[*_~\x60]{0,6}(?<label>${CONFIG_NAME.source})`,
  "y"
);

/** The value of the secret setting named at this position, if there is one. */
function settingValue(text: string, nameAt: number): { at: number; end: number } | null {
  SETTING.lastIndex = nameAt;
  const found = SETTING.exec(text);
  if (!found) return null;
  const names = found.groups as LabelGroups & { label: string };
  if (!namesSecret(names.name)) return null;
  const labelAt = found.index + found[0].length - names.label.length;
  const at = skipClosing(text, labelAt + (names.kq ?? "").length, names.name, SETTING.lastIndex);
  VALUE.lastIndex = at;
  const value = VALUE.exec(text)?.groups;
  if (!value || NOTES.some((note) => text.startsWith(note, at + (value.q ?? "").length))) return null;
  return isSettingSecret(names, value.quoted ?? value.bare) ? { at, end: VALUE.lastIndex } : null;
}

type LabelGroups = { name: string; kq?: string; sep?: string };

/**
 * Replace the values that follow a label, where isSecret says the value is one.
 * A label that names no secret is passed over before its value is read: reading
 * on from every "a:" in "a:a:a:..." would be slow.
 */
function removeLabelled(
  text: string,
  label: RegExp,
  mayHold: (name: string) => boolean,
  isSecret: (label: LabelGroups, value: string) => boolean
): { text: string; removed: number } {
  let removed = 0;
  let out = "";
  let copied = 0;
  label.lastIndex = 0;
  for (let found = label.exec(text); found; found = label.exec(text)) {
    const names = found.groups as LabelGroups;
    if (!mayHold(names.name)) continue;
    const at = skipClosing(text, found.index + (names.kq ?? "").length, names.name, label.lastIndex);
    VALUE.lastIndex = at;
    const value = VALUE.exec(text)?.groups;
    if (!value) continue;
    const start = at + (value.q ?? "").length;
    if (NOTES.some((note) => text.startsWith(note, start))) continue;
    if (!isSecret(names, value.quoted ?? value.bare)) continue;
    out += text.slice(copied, at) + SECRET_NOTE;
    copied = VALUE.lastIndex;
    removed++;
    // What was removed may have been the name of a setting, whose own value
    // comes next. A password can look like such a name, so both go.
    for (let next = settingValue(text, at); next && next.at >= copied; next = settingValue(text, next.at)) {
      out += text.slice(copied, next.at) + SECRET_NOTE;
      copied = next.end;
      removed++;
    }
    label.lastIndex = copied;
  }
  return { text: out + text.slice(copied), removed };
}

const SECRET_WORDS = new Set([
  "password",
  "passwd",
  "passcode",
  "passphrase",
  "pwd",
  "secret",
  "token",
  "apikey",
  "credential",
  "credentials",
]);
const KEY_KINDS = new Set(["api", "access", "secret", "private", "signing", "auth", "encryption", "master", "service", "account"]);

/** Whether a config-style name says its value is a credential. The last word decides. */
function namesSecret(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[_.-]+/)
    .filter(Boolean);
  const last = words[words.length - 1];
  if (!last) return false;
  if (SECRET_WORDS.has(last)) return true;
  if (words.length < 2) return false;
  if (last === "pass") return true;
  return last === "key" && KEY_KINDS.has(words[words.length - 2]);
}

/**
 * max_token=4096 is a limit, not a token: the name says so and the value is a
 * short plain count. Any other value under such a name is still removed.
 */
function isTokenLimit(name: string, value: string): boolean {
  return /(?:^|[_.-])(?:max|min)[_-]?token$/i.test(name) && /^\d{1,7}[,;.)}\]]{0,5}$/.test(value);
}

/** In ordinary writing the value has to look like a credential. */
const looksSecret = (value: string) => value.length >= 6 && (/\d/.test(value) || value.length >= 16);

/** Whether the value of a setting whose name says "secret" is one. */
function isSettingSecret({ name, kq, sep }: LabelGroups, value: string): boolean {
  if (isTokenLimit(name, value)) return false;
  // Only the start of a nested object or list: what is inside has its own names.
  if (/^[{[(]{1,20}$/.test(value)) return false;
  // Written the way a machine reads it (NAME=value, an all-capitals name, or
  // a quoted key), the value is a credential whatever it looks like.
  const machine = Boolean(kq) || /^(?::=|=>?)$/.test(sep ?? "") || (/^[A-Z0-9_]+$/.test(name) && name.includes("_"));
  return machine || looksSecret(value);
}

// "Authorization: Bearer ..." and a bare "Bearer ..." followed by a long token.
const AUTH_HEADER = /\b(authorization\s{0,5}[:=]\s{0,5}["']?(?:bearer|basic|token)\s{1,5})([^\s"',;]{6,10000})/gi;
const BEARER = /\b(Bearer\s{1,5})([A-Za-z0-9._~+/=-]{20,10000})/g;
// The password in scheme://user:password@host.
// The user name may be empty, as in redis://:password@host.
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]{0,200}:)([^\s@/]{1,1000})@/gi;
// A one-time code after the words that name it. These stop working in minutes
// and are of no use in a task. A PIN or a door code is not touched: that is
// something she may have meant to keep.
const ONE_TIME_CODE =
  /\b((?:(?:verification|security|log[ -]?in|sign[ -]?in|one[ -]time|authentication|2fa|two[ -]factor)\s{1,3}(?:code|passcode|password|pin)|otp)(?:\s{1,3}(?:is|was))?\s{0,3}[:=]?\s{0,3})(\d{4,8})\b/gi;

/**
 * Whether a run of digits starts and is sized like a payment card. The check
 * digit alone is not enough: about one long number in ten passes it by chance,
 * and the text taken out is not kept, so an order or tracking number removed
 * by mistake is gone. Prefixes and lengths are the card networks' own.
 */
function cardShaped(digits: string): boolean {
  const length = digits.length;
  if (length < 13 || length > 19) return false;
  const two = Number(digits.slice(0, 2));
  const four = Number(digits.slice(0, 4));
  if (digits.startsWith("4")) return length === 13 || length === 16 || length === 19; // Visa
  if (digits.startsWith("5") || digits.startsWith("6")) return true; // Mastercard, Maestro, Discover, UnionPay
  if (two === 34 || two === 37) return length === 15; // American Express
  if (two === 35) return length >= 16; // JCB
  if (two === 30 || two === 36 || two === 38 || two === 39) return length >= 14; // Diners Club
  if (four >= 2221 && four <= 2720) return length === 16; // Mastercard 2-series
  return false;
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (double) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    double = !double;
  }
  return sum % 10 === 0;
}

/**
 * Take secret-looking strings out of captured text before it is stored or sent
 * to the model. A capture is a note about work to do; a key or password pasted
 * along with it has no business in the inbox table or in a prompt.
 */
export function redactSecrets(input: string): { text: string; removed: number } {
  let removed = 0;
  let text = input;
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, () => {
      removed++;
      return SECRET_NOTE;
    });
  }
  const note = (kept: string) => {
    removed++;
    return `${kept}${SECRET_NOTE}`;
  };
  text = text.replace(AUTH_HEADER, (_whole, label: string) => note(label));
  text = text.replace(BEARER, (_whole, label: string) => note(label));
  text = text.replace(URL_PASSWORD, (_whole, start: string) => `${note(start)}@`);
  const labelled = removeLabelled(text, LABEL, () => true, (_label, value) => looksSecret(value));
  const named = removeLabelled(labelled.text, CONFIG_NAME, namesSecret, isSettingSecret);
  removed += labelled.removed + named.removed;
  text = named.text;
  text = text.replace(ONE_TIME_CODE, (_whole, label: string) => note(label));
  text = text.replace(/\b\d(?:[ -]?\d){12,18}\b/g, (candidate) => {
    const digits = candidate.replace(/[ -]/g, "");
    if (!cardShaped(digits) || !luhnValid(digits)) return candidate;
    removed++;
    return CARD_NOTE;
  });
  return { text, removed };
}

/** The longest unbroken run followed past the limit, so a secret is seen whole. */
const MAX_RUN = 10_000;
/** Longer than a secret with spaces in it can be: a quoted phrase with its label, or a card number in groups. */
const SPACED = 400;

/**
 * Remove secrets, then cut to a length: the only safe order. Cut first, and a
 * key that lies across the limit is halved, no longer looks like one, and its
 * first half is stored.
 *
 * Text from outside can be megabytes long, so only the part that can matter is
 * searched: the limit, SPACED more characters, and on to the end of the word
 * there (up to MAX_RUN). What is searched is at most max + 10,400 characters,
 * inside the reach of every pattern above for the limits in use (10,000 at most).
 */
export function redactAndCut(input: string, max: number): { text: string; removed: number } {
  let end = Math.min(input.length, max + SPACED);
  const stop = Math.min(input.length, end + MAX_RUN);
  while (end < stop && input.charCodeAt(end) > 32) end++;
  const redacted = redactSecrets(input.slice(0, end));
  let text = redacted.text;
  if (end < input.length) {
    // Something with spaces in it may be halved at the end of what was
    // searched, and removals before it can bring it inside the limit. So the
    // last stretch is dropped, back to the last note if there is one in it.
    const tail = Math.max(0, text.length - SPACED);
    text = text.slice(0, Math.max(tail, ...NOTES.map((note) => {
      const at = text.lastIndexOf(note);
      return at < 0 ? 0 : at + note.length;
    })));
  }
  text = cutText(text, max);
  // What was found past the limit was cut off, not replaced: it is not counted.
  const kept = NOTES.reduce((sum, note) => sum + text.split(note).length - 1, 0);
  return { text, removed: Math.min(redacted.removed, kept) };
}

// ── Suggestions ────────────────────────────────────────────────────────────────

/** How long a capture may sit unparsed before the inbox offers its raw text instead. */
export const UNPARSED_AFTER_MS = 60_000;
export const MAX_SUGGESTIONS = 10;

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.replace(/\s+/g, " ").trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/**
 * A suggestion made from the raw text, for captures the model did not parse
 * (digest items, batches an agent already split, a failed or late parse).
 * It is marked parsed: false so the inbox never passes it off as an AI result.
 */
export function fallbackSuggestion(rawContent: string, subject?: string): ParsedCaptureCard {
  const raw = typeof rawContent === "string" ? rawContent.trim() : "";
  const head = cleanString(subject, 200) || firstLine(raw) || "Captured item";
  const title = head.length > 120 ? `${cutText(head, 119)}\u2026` : head;
  const suggestion: ParsedCaptureCard = { id: "s1", title, confidence: 0, parsed: false };
  if (raw && raw !== title) suggestion.notes = cutText(raw, 2000);
  return suggestion;
}

/** Give every suggestion an id. Rows written before ids existed get one by position, which is stable because jsonb keeps array order. */
export function withIds(cards: readonly ParsedCaptureCard[]): ParsedCaptureCard[] {
  const used = new Set<string>();
  for (const card of cards) {
    if (typeof card.id === "string" && card.id && !used.has(card.id)) used.add(card.id);
  }
  const seen = new Set<string>();
  return cards.map((card, index) => {
    if (typeof card.id === "string" && card.id && !seen.has(card.id)) {
      seen.add(card.id);
      return card;
    }
    let n = index + 1;
    let id = `s${n}`;
    while (used.has(id) || seen.has(id)) id = `s${++n}`;
    seen.add(id);
    used.add(id);
    return { ...card, id };
  });
}

function validSuggestions(value: unknown): ParsedCaptureCard[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is ParsedCaptureCard => isRecord(entry) && typeof entry.title === "string" && entry.title.trim() !== ""
  );
}

type SuggestionSource = Pick<CaptureQueueItem, "parsed_cards" | "status" | "raw_content" | "raw_metadata" | "created_at">;

/**
 * The suggestions to show for a capture. A parsed capture shows what was
 * stored. A capture with nothing stored (the model found no task, or it was
 * never parsed) shows one suggestion built from its raw text, so every row in
 * the inbox can be accepted or dismissed.
 */
export function suggestionsOf(item: SuggestionSource, nowMs: number): ParsedCaptureCard[] {
  const stored = validSuggestions(item.parsed_cards);
  if (stored.length > 0) return withIds(stored);
  const waiting = item.status === "pending" || item.status === "processing";
  if (waiting) {
    const created = Date.parse(item.created_at);
    if (!Number.isNaN(created) && nowMs - created < UNPARSED_AFTER_MS) return [];
  }
  return [fallbackSuggestion(item.raw_content, provenanceOf(item.raw_metadata).subject)];
}

export function openSuggestions(item: SuggestionSource, nowMs: number): ParsedCaptureCard[] {
  return suggestionsOf(item, nowMs).filter((s) => !s.decision);
}

/** True while the capture is still waiting for the model and is not yet late. */
export function isStillParsing(item: SuggestionSource, nowMs: number): boolean {
  return (item.status === "pending" || item.status === "processing") && suggestionsOf(item, nowMs).length === 0;
}

export type DecisionResult = {
  suggestions: ParsedCaptureCard[];
  /** False when the suggestion was already decided or does not exist: nothing to write. */
  changed: boolean;
  previous?: SuggestionDecision;
  allDecided: boolean;
};

export function applyDecision(
  suggestions: readonly ParsedCaptureCard[],
  suggestionId: string,
  decision: SuggestionDecision,
  at: string,
  extra: { cardId?: string; auto?: boolean; edits?: Partial<Pick<ParsedCaptureCard, "title" | "notes" | "dueDate" | "swimlane" | "suggestedColumn" | "tags">> } = {}
): DecisionResult {
  const list = withIds(suggestions);
  const target = list.find((s) => s.id === suggestionId);
  if (!target || target.decision) {
    return { suggestions: list, changed: false, previous: target?.decision, allDecided: list.every((s) => s.decision) };
  }
  const next = list.map((s) => {
    if (s.id !== suggestionId) return s;
    const updated: ParsedCaptureCard = { ...s, ...(extra.edits ?? {}), decision, decidedAt: at };
    if (extra.cardId) updated.cardId = extra.cardId;
    if (extra.auto) updated.auto = true;
    return updated;
  });
  return { suggestions: next, changed: true, allDecided: next.every((s) => s.decision) };
}

/** The card an accepted suggestion becomes always has this id, so accepting twice cannot make two cards. */
export function captureCardId(captureId: string, suggestionId: string): string {
  return `cap_${captureId}_${suggestionId}`;
}

// ── Accepting ───────────────────────────────────────────────────────────────────

type BoardColumn = { id?: unknown; order?: unknown; isTerminal?: unknown };

/** Backlog when the board has one, else its first column that is not a "done" column. */
export function defaultColumnId(columns: unknown): string {
  const list = (Array.isArray(columns) ? columns : []).filter(
    (c): c is BoardColumn => typeof c === "object" && c !== null && typeof (c as BoardColumn).id === "string"
  );
  if (list.length === 0 || list.some((c) => c.id === "backlog")) return "backlog";
  const open = list.filter((c) => c.isTerminal !== true);
  const pool = open.length > 0 ? open : list;
  const first = [...pool].sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0))[0];
  return first.id as string;
}

export type CardFromSuggestion = {
  id: string;
  column: string;
  title: string;
  swimlane: "work" | "personal";
  tags?: string[];
  dueDate?: string;
  notes?: string;
};

/**
 * The new card an accepted suggestion becomes, or null when there is no title
 * to give it. This is the only thing a capture can do to the board: the result
 * describes a card to add, under an id of its own, and nothing else.
 */
export function cardFromSuggestion(
  captureId: string,
  suggestion: ParsedCaptureCard,
  edits: Partial<Pick<ParsedCaptureCard, "title" | "notes" | "dueDate" | "swimlane" | "suggestedColumn" | "tags">> | undefined,
  columns: unknown
): CardFromSuggestion | null {
  const merged = { ...suggestion, ...(edits ?? {}) };
  const title = typeof merged.title === "string" ? merged.title.trim() : "";
  if (!title) return null;
  const known = Array.isArray(columns) ? columns.map((c) => (isRecord(c) ? c.id : undefined)) : [];
  const column =
    typeof merged.suggestedColumn === "string" && known.includes(merged.suggestedColumn)
      ? merged.suggestedColumn
      : defaultColumnId(columns);
  return {
    id: captureCardId(captureId, suggestion.id ?? "s1"),
    column,
    title,
    swimlane: merged.swimlane === "personal" ? "personal" : "work",
    tags: merged.tags,
    dueDate: merged.dueDate,
    notes: merged.notes,
  };
}

/**
 * Her settings with one more ignore rule, or null when the rule is already
 * there or the list is full. Rules are her data: nothing is ever hard-coded.
 */
export function addIgnoreRule(
  settings: CaptureSettings,
  rule: { source: CaptureSource; kind: IgnoreKind; value: string },
  at: string
): CaptureSettings | null {
  const value = normalizeMatchValue(rule.kind, rule.value);
  if (!value) return null;
  if (settings.ignore.some((r) => r.source === rule.source && r.kind === rule.kind && r.value === value)) return null;
  if (settings.ignore.length >= MAX_IGNORE_RULES) return null;
  const added: IgnoreRule = { id: `${rule.source}:${rule.kind}:${value}`, source: rule.source, kind: rule.kind, value, createdAt: at };
  return { ...settings, ignore: [...settings.ignore, added] };
}

/** Her settings without the rule for this sender or channel. Used to undo "ignore things like this". */
export function removeIgnoreRule(
  settings: CaptureSettings,
  rule: { source: CaptureSource; kind: IgnoreKind; value: string }
): CaptureSettings {
  const value = normalizeMatchValue(rule.kind, rule.value);
  const ignore = settings.ignore.filter((r) => !(r.source === rule.source && r.kind === rule.kind && r.value === value));
  return ignore.length === settings.ignore.length ? settings : { ...settings, ignore };
}

// ── Repeats ────────────────────────────────────────────────────────────────────

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * A loose match used only to label a suggestion "possible repeat". It never
 * drops anything: the only silent drop is an exact source id, at intake.
 */
export function similarTitle(a: string, b: string): boolean {
  const left = normalizeTitle(a);
  const right = normalizeTitle(b);
  if (left.length < 4 || right.length < 4) return false;
  if (left === right) return true;
  const leftTokens = new Set(left.split(" "));
  const rightTokens = new Set(right.split(" "));
  if (leftTokens.size < 3 || rightTokens.size < 3) return false;
  let shared = 0;
  for (const token of leftTokens) if (rightTokens.has(token)) shared++;
  return shared / (leftTokens.size + rightTokens.size - shared) >= 0.8;
}

// ── Expiry ─────────────────────────────────────────────────────────────────────

export type ProtectedReason = "money" | "tax" | "legal" | "security" | "date";
export const PROTECTED_LABELS: Record<ProtectedReason, string> = {
  money: "Mentions money",
  tax: "Mentions tax",
  legal: "Looks legal",
  security: "Mentions security",
  date: "Has a date ahead",
};

const PROTECTED_WORDS: [ProtectedReason, RegExp][] = [
  ["tax", /\b(?:tax(?:es)?|hmrc|vat|self[ -]assessment|p60|p45|ir35|paye|irs)\b/i],
  ["legal", /\b(?:contract|legal|solicitor|lawyer|court|nda|lawsuit|tribunal|liability|gdpr|subpoena|terms and conditions)\b/i],
  ["security", /\b(?:password|security|breach|fraud|phishing|2fa|two[ -]factor|verification code|suspicious|unauthori[sz]ed|hacked|login attempt)\b/i],
  ["money", /(?:[£$€]\s?\d|\b\d+(?:\.\d\d)?\s?(?:gbp|usd|eur)\b|\b(?:invoice|payment|refund|bank|salary|payroll|overdue|direct debit|mortgage|rent|loan|pension|paid|pay)\b)/i],
];

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const MONTH_PATTERN = "(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?";

function utcDay(year: number, monthIndex: number, day: number): number | null {
  const ms = Date.UTC(year, monthIndex, day);
  const date = new Date(ms);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== monthIndex || date.getUTCDate() !== day) return null;
  return ms;
}

/** The dates a piece of text states, as UTC midnights. A date with no year is read as its next occurrence after the capture arrived. */
export function statedDates(text: string, capturedAtMs: number): number[] {
  const found: number[] = [];
  const push = (ms: number | null) => {
    if (ms !== null) found.push(ms);
  };
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    push(utcDay(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  }
  const captured = new Date(capturedAtMs);
  const capturedDay = Date.UTC(captured.getUTCFullYear(), captured.getUTCMonth(), captured.getUTCDate());
  const resolve = (day: number, monthName: string, year: string | undefined) => {
    const monthIndex = MONTHS.indexOf(monthName.toLowerCase().slice(0, 3));
    if (monthIndex < 0) return;
    if (year) {
      push(utcDay(Number(year), monthIndex, day));
      return;
    }
    const sameYear = utcDay(captured.getUTCFullYear(), monthIndex, day);
    if (sameYear !== null && sameYear >= capturedDay) push(sameYear);
    else push(utcDay(captured.getUTCFullYear() + 1, monthIndex, day));
  };
  const dayFirst = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${MONTH_PATTERN}(?:,?\\s+(\\d{4}))?`, "gi");
  for (const m of text.matchAll(dayFirst)) resolve(Number(m[1]), m[2], m[3]);
  const monthFirst = new RegExp(`\\b${MONTH_PATTERN}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4}))?`, "gi");
  for (const m of text.matchAll(monthFirst)) resolve(Number(m[2]), m[1], m[3]);
  return found;
}

type ExpirySource = Pick<
  CaptureQueueItem,
  "status" | "raw_content" | "raw_metadata" | "parsed_cards" | "created_at" | "snoozed_until" | "first_shown_at"
>;

/**
 * Why an item must not expire before she has seen it herself: it reads like
 * money, tax, legal or security, or it names a date that is still ahead.
 */
export function protectedReason(item: ExpirySource, nowMs: number): ProtectedReason | null {
  const suggestions = validSuggestions(item.parsed_cards);
  const text = [
    item.raw_content,
    provenanceOf(item.raw_metadata).subject ?? "",
    ...suggestions.map((s) => `${s.title} ${s.notes ?? ""}`),
  ].join("\n");
  for (const [reason, pattern] of PROTECTED_WORDS) {
    if (pattern.test(text)) return reason;
  }
  const today = new Date(nowMs);
  const todayUtc = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const capturedAt = Date.parse(item.created_at);
  const dates = statedDates(text, Number.isNaN(capturedAt) ? nowMs : capturedAt);
  for (const s of suggestions) {
    if (typeof s.dueDate === "string") {
      const due = Date.parse(s.dueDate.slice(0, 10));
      if (!Number.isNaN(due)) dates.push(due);
    }
  }
  return dates.some((d) => d > todayUtc) ? "date" : null;
}

const DAY_MS = 86_400_000;

/**
 * When an unreviewed item expires, or null when it does not. The clock starts
 * when the item was first shown to her (first_shown_at), never when it arrived,
 * so nothing can expire unseen. A snooze she set pushes the clock back.
 */
export function expiresAt(item: ExpirySource, settings: CaptureSettings): number | null {
  if (settings.retentionDays <= 0) return null;
  if (!TRIAGE.includes(item.status)) return null;
  if (!item.first_shown_at) return null;
  const shown = Date.parse(item.first_shown_at);
  if (Number.isNaN(shown)) return null;
  const snoozed = item.snoozed_until ? Date.parse(item.snoozed_until) : NaN;
  const start = Number.isNaN(snoozed) ? shown : Math.max(shown, snoozed);
  return start + settings.retentionDays * DAY_MS;
}

export function shouldExpire(item: ExpirySource, settings: CaptureSettings, nowMs: number): boolean {
  const at = expiresAt(item, settings);
  return at !== null && nowMs >= at;
}

// ── Digest and inbox entries ───────────────────────────────────────────────────

/** Set on the row by the server at intake. Callers cannot set it: intake strips fb_ keys from their metadata. */
export function isDigestItem(item: Pick<CaptureQueueItem, "raw_metadata">): boolean {
  return isRecord(item.raw_metadata) && item.raw_metadata.fb_mode === "digest";
}

export function localDayKey(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "unknown";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function utcDayKey(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString().slice(0, 10);
}

export type InboxEntry<T extends Pick<CaptureQueueItem, "id" | "source" | "raw_metadata" | "created_at">> =
  | { kind: "capture"; key: string; item: T }
  | { kind: "digest"; key: string; source: CaptureSource; day: string; items: T[] };

/**
 * Turn captures into inbox entries, newest first. Captures from a Digest source
 * collapse into one entry per source per day; everything else is its own entry.
 */
export function buildEntries<T extends Pick<CaptureQueueItem, "id" | "source" | "raw_metadata" | "created_at">>(
  items: readonly T[],
  dayOf: (iso: string) => string = localDayKey
): InboxEntry<T>[] {
  const entries: InboxEntry<T>[] = [];
  const groups = new Map<string, { kind: "digest"; key: string; source: CaptureSource; day: string; items: T[] }>();
  for (const item of items) {
    if (!isDigestItem(item)) {
      entries.push({ kind: "capture", key: item.id, item });
      continue;
    }
    const day = dayOf(item.created_at);
    const key = `digest:${item.source}:${day}`;
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      const group = { kind: "digest" as const, key, source: item.source, day, items: [item] };
      groups.set(key, group);
      entries.push(group);
    }
  }
  return entries;
}

/**
 * What the inbox badge counts: one per open suggestion, one per capture still
 * being parsed, and one per digest entry however many items it holds.
 */
export function countWaiting(
  items: readonly Pick<
    CaptureQueueItem,
    "id" | "source" | "raw_metadata" | "created_at" | "parsed_cards" | "status" | "raw_content"
  >[],
  nowMs: number,
  dayOf: (iso: string) => string = localDayKey
): number {
  let total = 0;
  for (const entry of buildEntries(items, dayOf)) {
    if (entry.kind === "digest") {
      if (entry.items.some((item) => openSuggestions(item, nowMs).length > 0)) total += 1;
    } else {
      total += isStillParsing(entry.item, nowMs) ? 1 : openSuggestions(entry.item, nowMs).length;
    }
  }
  return total;
}
