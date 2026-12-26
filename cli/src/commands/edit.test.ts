import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { saveAliases } from "../aliases.js";

/**
 * fb edit, run as a user types it: process.argv → cli/src/index.ts, with fetch
 * replaced and a temporary config folder. No network, no real ~/.config.
 */

const BASE = "https://fb.test";
const ID = "8a2e6c1d-1111-2222-3333-444455556666";
const CARD_URL = `${BASE}/api/cards/${ID}`;

const CARD = {
  id: ID,
  title: "Draft the proposal",
  column: "doing",
  swimlane: "work",
  order: 0,
  tags: ["roami"],
  createdAt: "2026-01-01T09:00:00.000Z",
  updatedAt: "2026-01-02T09:00:00.000Z",
  version: 7,
};

type Sent = { method: string; url: string; body?: unknown };
type Reply = { status: number; body: unknown };

let dir: string;
let sent: Sent[];
let patchReply: Reply;
const savedArgv = process.argv;

const ok = (card: object): Reply => ({ status: 200, body: { ok: true, data: { card } } });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fb-edit-test-"));
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  vi.stubEnv("FOCUSBOARD_TOKEN", "fb_pat_test");
  vi.stubEnv("FOCUSBOARD_API_URL", BASE);
  saveAliases(["other-1", "other-2", ID], "c");

  sent = [];
  patchReply = ok({ ...CARD, version: 8 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      sent.push({ method, url, ...(init.body ? { body: JSON.parse(init.body as string) } : {}) });
      const reply = method === "PATCH" ? patchReply : ok(CARD);
      return { ok: reply.status < 300, status: reply.status, json: async () => reply.body };
    })
  );
});

afterEach(() => {
  process.argv = savedArgv;
  process.exitCode = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

/** Run `fb <args>` once and collect what the user would see. */
async function fb(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  let exited: number | undefined;
  const spies = [
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ") + "\n")),
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ") + "\n")),
    vi.spyOn(process.stdout, "write").mockImplementation((chunk) => (out.push(String(chunk)), true)),
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => (err.push(String(chunk)), true)),
    vi.spyOn(process, "exit").mockImplementation((code) => {
      exited ??= Number(code ?? 0);
      throw new Error("exit");
    }),
  ];
  process.exitCode = undefined;
  process.argv = ["node", "fb", ...args];
  // index.ts parses argv when loaded, and output.ts keeps --json: load both afresh.
  vi.resetModules();
  await import("../index.js");
  // Everything the command awaits is already resolved; let it run to the end.
  await new Promise((resolve) => setTimeout(resolve, 50));

  const code = exited ?? Number(process.exitCode ?? 0);
  process.exitCode = undefined;
  spies.forEach((s) => s.mockRestore());
  const plain = (lines: string[]) => stripVTControlCharacters(lines.join(""));
  return { code, stdout: plain(out), stderr: plain(err) };
}

const edits = () => sent.filter((r) => r.method === "PATCH");

/** The command read the card, then sent exactly one edit holding exactly `fields`. */
function expectOneEdit(fields: object) {
  expect(sent).toEqual([
    { method: "GET", url: CARD_URL },
    { method: "PATCH", url: CARD_URL, body: { version: 7, ...fields } },
  ]);
}

describe("fb edit", () => {
  it.each([
    ["--title", ["--title", "Send the proposal"], { title: "Send the proposal" }],
    ["--notes", ["--notes", "Ask Sam first"], { notes: "Ask Sam first" }],
    ["--due", ["--due", "2026-03-09"], { dueDate: "2026-03-09" }],
    ["--tag", ["--tag", "urgent"], { tags: ["urgent"] }],
    ["--clear-tags", ["--clear-tags"], { tags: [] }],
    ["--block-reason", ["--block-reason", "waiting on devops"], { blockedReason: "waiting on devops" }],
  ])("AC1: %s alone reads the card, then sends one edit with only that field", async (_name, args, fields) => {
    const run = await fb("edit", ID, ...args);
    expectOneEdit(fields);
    expect(run.code).toBe(0);
  });

  it("AC1: several options go in one edit request with the version just read", async () => {
    const run = await fb(
      "edit", ID,
      "--title", "Send the proposal",
      "--notes", "none",
      "--due", "2026-03-09",
      "--tag", "urgent",
      "--block-reason", "waiting on Sam"
    );
    expectOneEdit({
      title: "Send the proposal",
      notes: "none",
      dueDate: "2026-03-09",
      tags: ["urgent"],
      blockedReason: "waiting on Sam",
    });
    expect(run.code).toBe(0);
  });

  it("AC1: an empty --notes given with --title is still sent", async () => {
    const run = await fb("edit", "c-3", "--title", "X", "--notes", "");
    expectOneEdit({ title: "X", notes: "" });
    expect(run.code).toBe(0);
  });

  it("AC1: an empty --notes on its own sends an edit that empties the notes", async () => {
    const run = await fb("edit", "c-3", "--notes", "");
    expectOneEdit({ notes: "" });
    expect(run.code).toBe(0);
  });

  it("AC2: a c-N alias from the last fb list is sent as the full id", async () => {
    const run = await fb("edit", "c-3", "--title", "Send the proposal");
    expectOneEdit({ title: "Send the proposal" });
    expect(run.code).toBe(0);
  });

  it("AC2: a full card id is used as it is", async () => {
    const run = await fb("edit", ID, "--title", "Send the proposal");
    expectOneEdit({ title: "Send the proposal" });
    expect(run.code).toBe(0);
  });

  it.each([
    ["today", "2026-01-31"],
    ["tomorrow", "2026-02-01"],
    ["Tomorrow", "2026-02-01"],
    ["2026-03-09", "2026-03-09"],
  ])("AC3: --due %s sends the date fb add would send", async (when, date) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 0, 31, 23, 30));
    const run = await fb("edit", "c-3", "--due", when);
    expectOneEdit({ dueDate: date });
    expect(run.code).toBe(0);
  });

  it("AC3: --due none removes the due date", async () => {
    const run = await fb("edit", "c-3", "--due", "none");
    expectOneEdit({ dueDate: null });
    expect(run.code).toBe(0);
  });

  it("AC4: repeated --tag sends all the tags given as the card's tags", async () => {
    const run = await fb("edit", "c-3", "--tag", "urgent", "--tag", "admin");
    expectOneEdit({ tags: ["urgent", "admin"] });
    expect(run.code).toBe(0);
  });

  it("AC4: --clear-tags sends an empty tag list", async () => {
    const run = await fb("edit", "c-3", "--due", "none", "--clear-tags");
    expectOneEdit({ dueDate: null, tags: [] });
    expect(run.code).toBe(0);
  });

  it("AC4: the word none is an ordinary tag name", async () => {
    const run = await fb("edit", "c-3", "--tag", "none");
    expectOneEdit({ tags: ["none"] });
    expect(run.code).toBe(0);
  });

  it("AC5: --block-reason sets the reason and does not move the card", async () => {
    const run = await fb("edit", "c-3", "--block-reason", "waiting on devops");
    expectOneEdit({ blockedReason: "waiting on devops" });
    expect(run.code).toBe(0);
  });

  it("AC5: --block-reason none removes the reason and does not move the card", async () => {
    const run = await fb("edit", "c-3", "--block-reason", "none");
    expectOneEdit({ blockedReason: null });
    expect(run.code).toBe(0);
  });

  it.each([
    ["no options", []],
    ["only --json", ["--json"]],
    ["only --quiet", ["--quiet"]],
  ])("AC6: with %s, prints an error naming the options, exits 1 and sends no edit", async (_name, args) => {
    const run = await fb("edit", "c-3", ...args);
    for (const option of ["--title", "--notes", "--due", "--tag", "--clear-tags", "--block-reason"]) {
      expect(run.stderr).toContain(option);
    }
    expect(run.code).toBe(1);
    expect(edits()).toEqual([]);
  });

  it.each(["friday", "02/10/2026"])(
    "AC7: --due %s prints an error, exits 1 and sends no edit despite other valid options",
    async (when) => {
      const run = await fb("edit", "c-3", "--title", "X", "--tag", "urgent", "--due", when);
      expect(run.stderr).toMatch(/due/i);
      expect(run.code).toBe(1);
      expect(edits()).toEqual([]);
    }
  );

  it("AC7: an empty --due prints the due date error, exits 1 and sends no edit despite other valid options", async () => {
    const run = await fb("edit", "c-3", "--title", "X", "--due", "");
    expect(run.stderr).toMatch(/due/i);
    expect(run.code).toBe(1);
    expect(edits()).toEqual([]);
  });

  it("AC8: a stale card prints the API's message and hint, exits 1 and is not sent again", async () => {
    patchReply = {
      status: 409,
      body: {
        ok: false,
        error: { code: "STALE_STATE", message: "Card changed since you read it", hint: "Re-run the command" },
      },
    };
    const run = await fb("edit", "c-3", "--title", "Send the proposal");
    expect(run.stderr).toContain("Card changed since you read it");
    expect(run.stderr).toContain("Re-run the command");
    expect(run.code).toBe(1);
    expect(edits()).toHaveLength(1);
  });

  it("AC8: an unknown tag prints the API's message, exits 1 and is not sent again", async () => {
    patchReply = {
      status: 400,
      body: { ok: false, error: { code: "VALIDATION", message: "Unknown tag: nope" } },
    };
    const run = await fb("edit", "c-3", "--tag", "nope");
    expect(run.stderr).toContain("Unknown tag: nope");
    expect(run.code).toBe(1);
    expect(edits()).toHaveLength(1);
  });

  it.each([
    ["--title", ["--title", "send it"]],
    ["--notes", ["--notes", "Ask Sam first"]],
  ])("AC9: after %s, prints a line with the card's title as it now is", async (_name, args) => {
    patchReply = ok({ ...CARD, title: "Send it (as saved)", version: 8 });
    const run = await fb("edit", "c-3", ...args);
    expect(run.stdout).toContain("Send it (as saved)");
    expect(run.code).toBe(0);
  });

  it.each([
    ["after the command", ["edit", "c-3", "--title", "Send it", "--json"]],
    ["before the command", ["--json", "edit", "c-3", "--title", "Send it"]],
  ])("AC9: --json %s prints only the updated card in the fb add wrapper", async (_name, args) => {
    const updated = { ...CARD, title: "Send it", version: 8 };
    patchReply = ok(updated);
    const run = await fb(...args);
    // JSON.parse of the whole of stdout fails if anything else was printed.
    expect(run.stdout).not.toBe("");
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, data: { card: updated } });
    expect(run.stderr).toBe("");
    expect(run.code).toBe(0);
  });
});

describe("other card commands", () => {
  it("pin: fb add sends the fields given and wraps the card for --json", async () => {
    const run = await fb(
      "add", "Draft", "the", "proposal",
      "--due", "2026-03-09", "--tag", "a", "--tag", "b", "--notes", "none", "--json"
    );
    expect(sent).toEqual([
      {
        method: "POST",
        url: `${BASE}/api/cards`,
        body: { title: "Draft the proposal", dueDate: "2026-03-09", tags: ["a", "b"], notes: "none" },
      },
    ]);
    expect(JSON.parse(run.stdout)).toEqual({ ok: true, data: { card: CARD } });
    expect(run.code).toBe(0);
  });

  it("pin: fb add leaves out an empty --due and an empty --notes", async () => {
    const run = await fb("add", "X", "--due", "", "--notes", "");
    expect(sent).toEqual([{ method: "POST", url: `${BASE}/api/cards`, body: { title: "X" } }]);
    expect(run.code).toBe(0);
  });

  it("pin: fb add rejects --due none", async () => {
    const run = await fb("add", "X", "--due", "none");
    expect(run.stderr).toContain("due date");
    expect(run.code).toBe(1);
    expect(sent).toEqual([]);
  });

  it("pin: fb move reads the card, then moves it with that version", async () => {
    const run = await fb("move", "c-3", "backlog");
    expect(sent).toEqual([
      { method: "GET", url: CARD_URL },
      { method: "POST", url: `${CARD_URL}/move`, body: { version: 7, column: "backlog" } },
    ]);
    expect(run.code).toBe(0);
  });

  it("pin: fb done reads the card, then completes it with that version", async () => {
    const run = await fb("done", "c-3");
    expect(sent).toEqual([
      { method: "GET", url: CARD_URL },
      { method: "POST", url: `${CARD_URL}/done`, body: { version: 7 } },
    ]);
    expect(run.code).toBe(0);
  });

  it("pin: fb block sets the reason, even the word none, then moves the card to blocked", async () => {
    patchReply = ok({ ...CARD, version: 8 });
    const run = await fb("block", "c-3", "--reason", "none");
    expect(sent).toEqual([
      { method: "GET", url: CARD_URL },
      { method: "PATCH", url: CARD_URL, body: { version: 7, blockedReason: "none" } },
      { method: "POST", url: `${CARD_URL}/move`, body: { version: 8, column: "blocked" } },
    ]);
    expect(run.code).toBe(0);
  });
});
