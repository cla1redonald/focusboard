import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";

const BASE = "https://fb.test";
const ID = "8a2e6c1d-1111-2222-3333-444455556666";
const STALE = {
  code: "STALE_STATE",
  message: "The card changed since you read it",
  hint: "Re-read it (GET /api/cards/:id or fb list) and retry with the fresh version",
};

type Sent = { method: string; path: string; body?: Record<string, unknown> };
type Card = Record<string, unknown>;

let dir: string;
let card: Card;
let sent: Sent[];
let stale: boolean;
let out: string;
let err: string;
let argv: string[];

function baseCard(): Card {
  return {
    id: ID,
    title: "Paint the fence",
    column: "doing",
    swimlane: "work",
    order: 1,
    dueDate: "2026-05-01",
    tags: ["Home", "urgent"],
    blockedReason: "no paint",
    notes: "two coats",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    version: 7,
    archived: false,
  };
}

function reply(status: number, body: unknown) {
  return { ok: status < 300, status, json: async () => body };
}

async function fakeFetch(url: string, init: { method: string; body?: string }) {
  if (!url.startsWith(`${BASE}/`)) throw new Error(`unexpected URL ${url}`);
  const path = url.slice(BASE.length);
  const body = init.body ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
  sent.push({ method: init.method, path, ...(body ? { body } : {}) });

  if (init.method === "POST" && path === "/api/cards") {
    return reply(200, { ok: true, data: { card: { ...card, ...body, column: "backlog", version: 1 } } });
  }
  const one = `/api/cards/${ID}`;
  if (init.method === "GET" && path === one) return reply(200, { ok: true, data: { card } });

  const isChange =
    (init.method === "PATCH" && path === one) ||
    (init.method === "POST" && [`${one}/archive`, `${one}/move`, `${one}/done`].includes(path));
  if (!isChange) {
    return reply(404, { ok: false, error: { code: "NOT_FOUND", message: "No such route" } });
  }
  if (stale) return reply(409, { ok: false, error: STALE });

  const next: Card = { ...card, version: (card.version as number) + 1 };
  if (path.endsWith("/archive")) next.archived = true;
  else if (path.endsWith("/done")) next.column = "done";
  else if (path.endsWith("/move")) next.column = body?.column;
  else {
    for (const [key, value] of Object.entries(body ?? {})) {
      if (key === "version") continue;
      if (value === null) delete next[key];
      else next[key] = value;
    }
  }
  card = next;
  return reply(200, { ok: true, data: { card } });
}

/** Run the real command line and report its exit code (undefined = success). */
async function fb(...args: string[]) {
  process.argv = ["node", "fb", ...args];
  process.exitCode = undefined;
  vi.resetModules();
  const parse = vi.spyOn(Command.prototype, "parseAsync");
  await import("./index.js");
  await (parse.mock.results[0]!.value as Promise<unknown>).catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  const code = process.exitCode;
  process.exitCode = undefined;
  parse.mockRestore();
  return code;
}

const read: Sent = { method: "GET", path: `/api/cards/${ID}` };
const changes = () => sent.filter((r) => r.method !== "GET");

/** The one change `fb edit` sent, after checking it read the card first. */
function patch(): Record<string, unknown> {
  expect(sent.map((r) => `${r.method} ${r.path}`)).toEqual([
    `GET /api/cards/${ID}`,
    `PATCH /api/cards/${ID}`,
  ]);
  return sent[1]!.body!;
}

const sortedTags = () => [...(patch().tags as string[])].sort();

beforeEach(() => {
  argv = process.argv;
  dir = mkdtempSync(join(tmpdir(), "fb-edit-"));
  mkdirSync(join(dir, "focusboard"));
  writeFileSync(join(dir, "focusboard", "aliases.json"), JSON.stringify({ "c-3": ID }));
  vi.stubEnv("XDG_CONFIG_HOME", dir);
  vi.stubEnv("FOCUSBOARD_TOKEN", "fb_pat_test");
  vi.stubEnv("FOCUSBOARD_API_URL", BASE);
  vi.stubEnv("NO_COLOR", "1");
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  card = baseCard();
  sent = [];
  stale = false;
  out = "";
  err = "";
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    out += `${args.join(" ")}\n`;
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    err += `${args.join(" ")}\n`;
  });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err += String(chunk);
    return true;
  });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`process.exit(${String(code)})`);
  });
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("fb edit: fields", () => {
  it("AC1: reads the card, then sends one change with only the named values and the version read", async () => {
    const code = await fb("edit", "c-3", "--title", "New title", "--notes", "New notes", "--block-reason", "Waiting");

    expect(err).toBe("");
    expect(code).toBeUndefined();
    expect(patch()).toEqual({ version: 7, title: "New title", notes: "New notes", blockedReason: "Waiting" });
  });

  it("AC1: takes a full card id as well as an alias", async () => {
    expect(await fb("edit", ID, "--title", "New title")).toBeUndefined();
    expect(patch()).toEqual({ version: 7, title: "New title" });
  });

  it("AC1: edits an archived card without sending anything about the archive", async () => {
    card.archived = true;

    expect(await fb("edit", "c-3", "--notes", "New notes")).toBeUndefined();
    expect(patch()).toEqual({ version: 7, notes: "New notes" });
  });

  it("AC1: prints the old title, the new title and the names of the changed fields", async () => {
    const code = await fb("edit", "c-3", "--title", "Stain the deck", "--notes", "x", "--block-reason", "y");

    expect(code).toBeUndefined();
    expect(out).toContain("Paint the fence");
    expect(out).toContain("Stain the deck");
    expect(out).toContain("title");
    expect(out).toContain("notes");
    expect(out).toContain("block reason");
    expect(out).not.toContain("due date");
    expect(out).not.toContain("tags");
  });

  it("AC1: names the due date and tags when those are what changed", async () => {
    const code = await fb("edit", "c-3", "--due", "2026-09-30", "--tag", "deep");

    expect(code).toBeUndefined();
    expect(out).toContain("Paint the fence");
    expect(out).toContain("due date");
    expect(out).toContain("tags");
    expect(out).not.toContain("notes");
    expect(out).not.toContain("block reason");
  });

  it("AC1: prints nothing with --quiet", async () => {
    expect(await fb("--quiet", "edit", "c-3", "--title", "New title")).toBeUndefined();
    expect(patch()).toEqual({ version: 7, title: "New title" });
    expect(out).toBe("");
    expect(err).toBe("");
  });

  it.each([
    ["today", "2026-12-31"],
    ["tomorrow", "2027-01-01"],
    ["2028-02-29", "2028-02-29"],
  ])("AC2: --due %s sends %s", async (when, date) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 31, 12, 0, 0));

    expect(await fb("edit", "c-3", "--due", when)).toBeUndefined();
    expect(patch()).toEqual({ version: 7, dueDate: date });
  });

  it.each([
    ["--due", "none", "dueDate"],
    ["--due", "NONE", "dueDate"],
    ["--notes", "none", "notes"],
    ["--notes", "None", "notes"],
    ["--notes", "", "notes"],
    ["--notes", "   ", "notes"],
    ["--block-reason", "none", "blockedReason"],
    ["--block-reason", "NONE", "blockedReason"],
    ["--block-reason", "", "blockedReason"],
    ["--block-reason", "   ", "blockedReason"],
  ])("AC3: %s '%s' clears the field", async (option, value, field) => {
    expect(await fb("edit", "c-3", option, value)).toBeUndefined();
    expect(patch()).toEqual({ version: 7, [field]: null });
  });
});

describe("fb edit: tags", () => {
  it("AC4: --tag adds a tag and keeps the ones the card has", async () => {
    expect(await fb("edit", "c-3", "--tag", "deep")).toBeUndefined();
    expect(sortedTags()).toEqual(["Home", "deep", "urgent"]);
    expect(Object.keys(patch()).sort()).toEqual(["tags", "version"]);
    expect(patch().version).toBe(7);
  });

  it("AC4: --tag can be used more than once", async () => {
    expect(await fb("edit", "c-3", "--tag", "deep", "--tag", "errand")).toBeUndefined();
    expect(sortedTags()).toEqual(["Home", "deep", "errand", "urgent"]);
  });

  it("AC4: a tag the card already has, in other capitals, stays once and as it was", async () => {
    expect(await fb("edit", "c-3", "--tag", "HOME", "--tag", "Urgent")).toBeUndefined();
    expect(sortedTags()).toEqual(["Home", "urgent"]);
  });

  it("AC4: a tag named twice in the command ends up on the card once", async () => {
    expect(await fb("edit", "c-3", "--tag", "deep", "--tag", "DEEP")).toBeUndefined();
    expect(sortedTags().map((t) => t.toLowerCase()).sort()).toEqual(["deep", "home", "urgent"]);
  });

  it("AC5: --untag removes a tag in any capitals and keeps the others", async () => {
    expect(await fb("edit", "c-3", "--untag", "HOME")).toBeUndefined();
    expect(patch()).toEqual({ version: 7, tags: ["urgent"] });
  });

  it("AC5: --untag can be used together with --tag", async () => {
    expect(await fb("edit", "c-3", "--untag", "home", "--tag", "deep")).toBeUndefined();
    expect(sortedTags()).toEqual(["deep", "urgent"]);
  });

  it("AC5: removing every tag leaves the card with none", async () => {
    expect(await fb("edit", "c-3", "--untag", "home", "--untag", "URGENT")).toBeUndefined();
    expect(patch()).toEqual({ version: 7, tags: [] });
  });
});

describe("fb edit: refusals", () => {
  async function refused(args: string[]) {
    const code = await fb("edit", "c-3", ...args);
    expect(err).not.toContain("unknown command");
    expect(err).not.toContain("unknown option");
    expect(code).toBe(1);
    expect(changes()).toEqual([]);
  }

  it("AC6: no option is an error and sends no change", async () => {
    await refused([]);
    expect(err.trim()).not.toBe("");
  });

  it.each([[""], ["   "]])("AC6: the blank title '%s' is an error and sends no change", async (title) => {
    await refused(["--title", title, "--notes", "New notes"]);
    expect(err).toMatch(/title/i);
  });

  it.each([[""], ["soon"], ["30/09/2026"], ["2026-02-30"], ["2026-02-29"], ["2026-04-31"], ["2026-13-01"]])(
    "AC6: the due date '%s' is an error and sends no change",
    async (due) => {
      await refused(["--due", due, "--notes", "New notes"]);
      expect(err).toMatch(/due/i);
    }
  );

  it.each([
    ["Home", "HOME"],
    ["deep", "Deep"],
  ])("AC6: --tag %s with --untag %s is an error and sends no change", async (tag, untag) => {
    await refused(["--tag", tag, "--untag", untag]);
    expect(err.toLowerCase()).toContain(tag.toLowerCase());
  });

  it("AC6: --untag of a tag the card does not have is an error and sends no change", async () => {
    await refused(["--untag", "home", "--untag", "garden", "--title", "New title"]);
    expect(err).toContain("garden");
  });
});

describe("a card that changed in the meantime", () => {
  it.each([
    ["edit", ["edit", "c-3", "--title", "New title"]],
    ["edit with --tag", ["edit", "c-3", "--tag", "deep"]],
    ["archive", ["archive", "c-3"]],
  ])("AC7: fb %s prints the error and hint, exits 1 and does not retry", async (_name, args) => {
    stale = true;

    const code = await fb(...args);

    expect(err).toContain(STALE.message);
    expect(err).toContain(STALE.hint);
    expect(code).toBe(1);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toEqual(read);
    expect(changes()).toHaveLength(1);
  });
});

describe("fb archive", () => {
  it("AC11: reads the card, archives it with that version and says how to restore it", async () => {
    const code = await fb("archive", "c-3");

    expect(err).toBe("");
    expect(code).toBeUndefined();
    expect(sent).toEqual([read, { method: "POST", path: `/api/cards/${ID}/archive`, body: { version: 7 } }]);
    expect(out).toContain("Paint the fence");
    expect(out).toMatch(/restor/i);
    expect(out).toMatch(/archive/i);
    expect(out).toMatch(/web app/i);
  });

  it("AC11: takes a full card id and prints nothing with --quiet", async () => {
    expect(await fb("--quiet", "archive", ID)).toBeUndefined();
    expect(changes()).toEqual([{ method: "POST", path: `/api/cards/${ID}/archive`, body: { version: 7 } }]);
    expect(out).toBe("");
    expect(err).toBe("");
  });

  it("AC12: an already archived card is reported, with success and no archive request", async () => {
    card.archived = true;

    const code = await fb("archive", "c-3");

    expect(code).toBeUndefined();
    expect(sent).toEqual([read]);
    expect(out + err).toMatch(/already/i);
    expect(out + err).toMatch(/archived/i);
  });

  it("AC12: prints nothing with --quiet for an already archived card", async () => {
    card.archived = true;

    expect(await fb("--quiet", "archive", "c-3")).toBeUndefined();
    expect(sent).toEqual([read]);
    expect(out).toBe("");
    expect(err).toBe("");
  });
});

describe("--json", () => {
  it("AC13: fb edit prints only the envelope with the changed card", async () => {
    expect(await fb("--json", "edit", "c-3", "--title", "New title")).toBeUndefined();
    expect(JSON.parse(out)).toEqual({ ok: true, data: { card: { ...baseCard(), title: "New title", version: 8 } } });
    expect(err).toBe("");
  });

  it("AC13: fb archive prints only the envelope with the archived card", async () => {
    expect(await fb("--json", "archive", "c-3")).toBeUndefined();
    expect(JSON.parse(out)).toEqual({ ok: true, data: { card: { ...baseCard(), archived: true, version: 8 } } });
    expect(err).toBe("");
  });

  it("AC13: fb archive on an already archived card prints only the envelope", async () => {
    card.archived = true;

    expect(await fb("--json", "archive", "c-3")).toBeUndefined();
    expect(JSON.parse(out)).toEqual({ ok: true, data: { card: { ...baseCard(), archived: true } } });
    expect(sent).toEqual([read]);
  });
});

describe("existing card commands", () => {
  it("pin: fb add sends the tags as typed and the due date", async () => {
    const code = await fb("add", "Buy", "paint", "--tag", "a", "--tag", "A", "--due", "2026-02-30", "--notes", "none");

    expect(code).toBeUndefined();
    expect(sent).toEqual([
      {
        method: "POST",
        path: "/api/cards",
        body: { title: "Buy paint", tags: ["a", "A"], dueDate: "2026-02-30", notes: "none" },
      },
    ]);
  });

  it("pin: fb add leaves out an empty due date", async () => {
    expect(await fb("add", "Buy paint", "--due", "")).toBeUndefined();
    expect(sent).toEqual([{ method: "POST", path: "/api/cards", body: { title: "Buy paint" } }]);
  });

  it("pin: fb move reads the card and moves it with that version", async () => {
    expect(await fb("move", "c-3", "backlog")).toBeUndefined();
    expect(sent).toEqual([
      read,
      { method: "POST", path: `/api/cards/${ID}/move`, body: { version: 7, column: "backlog" } },
    ]);
    expect(out).toContain('Moved "Paint the fence" → backlog');
  });

  it("pin: fb done reads the card and completes it with that version", async () => {
    expect(await fb("done", "c-3")).toBeUndefined();
    expect(sent).toEqual([read, { method: "POST", path: `/api/cards/${ID}/done`, body: { version: 7 } }]);
  });

  it("pin: fb block sets the reason, then moves with the new version", async () => {
    expect(await fb("block", "c-3", "--reason", "waiting")).toBeUndefined();
    expect(sent).toEqual([
      read,
      { method: "PATCH", path: `/api/cards/${ID}`, body: { version: 7, blockedReason: "waiting" } },
      { method: "POST", path: `/api/cards/${ID}/move`, body: { version: 8, column: "blocked" } },
    ]);
  });

  it("pin: a stale fb move prints the error and hint and exits 1", async () => {
    stale = true;

    expect(await fb("move", "c-3", "backlog")).toBe(1);
    expect(err).toContain(STALE.message);
    expect(err).toContain(STALE.hint);
    expect(changes()).toHaveLength(1);
  });
});
