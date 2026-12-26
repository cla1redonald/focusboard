import { describe, it, expect, vi } from "vitest";
import { makeDb, makeCard, baseState, nonCardsOf, TEST_USER } from "./syncHarness";
import type { AppState, Card } from "./types";
import { mergeRemoteChange, stableJson } from "./merge";

// A randomized test of the save path. Each seed plays one session: this
// client (A) edits, adds, deletes and undoes; another writer (B) changes the
// same rows and the board directly on the server; realtime events are
// delivered late and in bursts, always in commit order; answers to writes are
// lost and reads fail at random. At the end every event is delivered and the
// client saves until nothing changes. The client and the server must then
// hold the same cards and the same board, and no write of the client's own
// may ever have been handed back to it as someone else's. The two writers
// change different board settings, so the board must also end with the last
// value each of them set: a board saved over the other writer's would end
// the same on both sides and still have lost a change.
//
// In the mode with gaps the connection also drops and returns at random.
// While it is down nothing of the client's gets through, the other writer's
// changes have no event, and events still on their way are lost. Both
// writers change the board during the gap. When the connection returns
// realtime reports that it has joined again, and the session goes on at
// once, so a save can come before the catch-up that the rejoin asked for.
//
// Two more modes lose realtime alone, while requests still get through: one
// where it drops and returns at random, and two where it joins for the first
// time only part way through the session.
//
// The seeds are fixed, so a failure is reproducible: the test prints the
// seed and the shortest failing session. All data is invented.

const bd = (state: unknown) => {
  const st = (state as { settings: { staleCardThreshold: number; staleBacklogThreshold: number } }).settings;
  return `{A:${st.staleCardThreshold},B:${st.staleBacklogThreshold}}`;
};

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Opts = { steps: number; pLose: number; pB: number; pDeliver: number; boards: boolean; pFail: number; undo: boolean; pGap: number;
  /** A gap takes realtime down only: requests still get through. */
  realtimeOnly?: boolean;
  /** Realtime joins for the first time at this step. Until then no event is sent. */
  joinAt?: number;
  /** With joinAt: when the other writer saves the board. */
  bBoardWhen?: "before" | "after";
};

async function runSeed(seed: number, o: Opts) {
  vi.resetModules();
  const rand = rng(seed);
  const chance = (p: number) => rand() < p;
  const pick = <T,>(arr: T[]): T | undefined => (arr.length ? arr[Math.floor(rand() * arr.length)] : undefined);
  const log: string[] = [];

  const initial = [makeCard("c1"), makeCard("c2"), makeCard("c3")];
  const db = makeDb({
    blob: nonCardsOf(baseState),
    rows: initial.map((c) => ({ id: c.id, card_json: c, version: 1, updated_at: "2020-01-01T00:00:00.000Z" })),
  });
  vi.doMock("./supabase", () => ({ supabase: db.supabase }));
  const sync = await import("./sync");

  // ── ordered realtime queues ──
  const cardQ: (() => void)[] = [];
  const boardQ: (() => void)[] = [];
  let counter = 0;
  const bWritten = new Set<string>();
  const aSent = new Set<string>();
  let chaosOn = false;
  const problems: string[] = [];
  // The connection. While it is down no event is sent.
  let connected = true;
  // Whether realtime is joined. Not joined, no event is sent either.
  let joined = o.joinAt === undefined;
  // The last value each writer gave its own board setting.
  // Held in an object: both are set from inside the step functions.
  const last: { boardB: number | null; toggleB: boolean | null; boardA: number | null } = { boardB: null, toggleB: null, boardA: null };

  const pushCardEvent = (kind: "INSERT" | "UPDATE" | "DELETE", id: string, who: string) => {
    if (!connected || !joined) return;
    if (kind === "DELETE") {
      cardQ.push(() => { log.push(`  ev DELETE ${id} (${who})`); db.fire("DELETE", "cards", { old: { id, user_id: TEST_USER } }); });
    } else {
      const row = db.rows.get(id)!;
      const payload = { new: { id, card_json: row.card_json, version: row.version, updated_at: row.updated_at, user_id: TEST_USER } };
      cardQ.push(() => { log.push(`  ev ${kind} ${id} v${payload.new.version} (${who})`); db.fire(kind, "cards", payload); });
    }
  };
  const pushBoardEvent = (state: unknown, updated_at: unknown, who: string) => {
    if (!connected || !joined) return;
    boardQ.push(() => { log.push(`  ev BOARD (${who}) ${bd(state)}`); db.fire("UPDATE", "app_state", { new: { state, updated_at } }); });
  };
  const deliverSome = (max: number) => {
    for (let i = 0; i < max; i++) {
      const q = cardQ.length && (!boardQ.length || chance(0.7)) ? cardQ : boardQ;
      const ev = q.shift();
      if (!ev) return;
      ev();
    }
  };
  const deliverAll = () => { while (cardQ.length || boardQ.length) deliverSome(5); };

  db.hooks.cardWrite = (kind, id) => {
    pushCardEvent(kind === "insert" ? "INSERT" : kind === "update" ? "UPDATE" : "DELETE", id, "A");
  };
  db.hooks.blobWrite = () => {
    const sent = db.calls.blobUpserts.at(-1)!;
    log.push(`  A board WRITE ${bd(sent.state)}`);
    pushBoardEvent(sent.state, sent.updated_at, "A");
  };
  db.hooks.loseResponse = (kind) => { const l = chaosOn && chance(o.pLose); if (l) log.push(`  LOST response ${kind}`); return l; };
  db.hooks.failCardFetch = () => { const f = chaosOn && chance(o.pFail); if (f) log.push("  FAIL conflict fetch"); return f; };
  db.hooks.failCardsCheck = () => { const f = chaosOn && chance(o.pFail); if (f) log.push("  FAIL check"); return f; };

  // ── writer B ──
  let bIds = 0;
  const bOp = () => {
    const ids = [...db.rows.keys()];
    const r = rand();
    const stamp = new Date(Date.UTC(2031, 0, 1) + ++counter * 1000).toISOString();
    if (r < 0.5 && ids.length) {
      const id = pick(ids)!;
      const row = db.rows.get(id)!;
      row.card_json = { ...row.card_json, notes: `B${counter}` } as Card;
      row.version += 1;
      row.updated_at = stamp;
      bWritten.add(stableJson(row.card_json));
      log.push(`  B update ${id} -> v${row.version}`);
      pushCardEvent("UPDATE", id, "B");
    } else if (r < 0.7 && ids.length) {
      const id = pick(ids)!;
      db.rows.delete(id);
      log.push(`  B delete ${id}`);
      pushCardEvent("DELETE", id, "B");
    } else if (r < 0.85) {
      const id = `b${++bIds}`;
      const card = makeCard(id, { notes: `B${counter}` } as Partial<Card>);
      db.rows.set(id, { id, card_json: card, version: 1, updated_at: stamp });
      bWritten.add(stableJson(card));
      log.push(`  B insert ${id}`);
      pushCardEvent("INSERT", id, "B");
    } else if (o.boards && o.pGap === 0 && (o.joinAt === undefined || (o.bBoardWhen === "after" && joined))) {
      bBoard(stamp);
    }
  };
  // B saves the board it reads at that moment, with one setting changed.
  const bBoard = (stamp = new Date(Date.UTC(2031, 0, 1) + ++counter * 1000).toISOString()) => {
    const cur = db.currentBlob() as Record<string, unknown> & { settings: Record<string, unknown> };
    // Besides a new value each time, one setting goes back and forth, so it
    // returns to values this client has seen, held and sent before.
    const celebrations = !cur.settings.celebrations;
    const next = { ...cur, settings: { ...cur.settings, staleBacklogThreshold: 100 + counter, celebrations } };
    db.setBlob(next, stamp);
    last.boardB = 100 + counter;
    last.toggleB = celebrations;
    log.push(`  B board staleBacklogThreshold=${100 + counter}`);
    pushBoardEvent(next, stamp, "B");
  };

  // ── app model (present state only) ──
  let app: AppState = { ...baseState, cards: initial };
  let appSeq = 0;
  let deletedPool: Card[] = [];
  let aIds = 0;

  const chaos = () => {
    if (!chaosOn) return;
    if (chance(o.pB)) bOp();
    if (chance(o.pDeliver)) deliverSome(1 + Math.floor(rand() * 3));
  };
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));

  // Wrap every request: things happen while it travels, and before its answer returns.
  const original = db.supabase.from.getMockImplementation()!;
  const around = <T,>(fn: () => Promise<T> | T): Promise<T> =>
    (async () => {
      if (chaosOn) { await tick(); chaos(); }
      const res = await fn();
      if (chaosOn) { chaos(); await tick(); }
      return res;
    })();
  db.supabase.from.mockImplementation((table: string) => {
    const b = original(table) as Record<string, (...a: unknown[]) => unknown>;
    if (table === "app_state") {
      const up = b.upsert!;
      return { ...b, upsert: (row: unknown) => around(() => up(row) as Promise<unknown>) };
    }
    let writing = false;
    const select = b.select!, upd = b.update!, del = b.delete!, ms = b.maybeSingle!, inn = b.in!, ups = b.upsert!;
    b.update = (...a) => { writing = true; upd(...a); return b; };
    b.delete = (...a) => { writing = true; del(...a); return b; };
    b.select = (...a) => (writing ? around(() => select(...a) as Promise<unknown>) : select(...a));
    b.maybeSingle = () => around(() => ms() as Promise<unknown>);
    b.in = (...a) => around(() => inn(...a) as Promise<unknown>);
    b.upsert = (arr: unknown) => {
      for (const r of arr as { card_json: Card }[]) aSent.add(stableJson(r.card_json));
      const inner = ups(arr) as { select: () => Promise<unknown> };
      return { select: () => around(() => inner.select()) };
    };
    return b;
  });

  const loaded = await sync.loadStateFromSupabase();
  app = loaded!;
  appSeq = sync.getSyncSeq();
  sync.subscribeToBoardChanges(TEST_USER, {
    onCards: ({ upserts, removes, bases, seq }) => {
      log.push(`  -> onCards up=[${upserts.map((c) => c.id).join(",")}] rm=[${removes.join(",")}] bases=[${Object.keys(bases ?? {}).join(",")}] seq=${seq}`);
      for (const u of upserts) {
        const j = stableJson(u);
        if (aSent.has(j) && !bWritten.has(j)) problems.push(`own write delivered as remote: ${u.id}`);
      }
      let cards = app.cards.filter((c) => !removes.includes(c.id));
      for (const u of upserts) {
        const i = cards.findIndex((c) => c.id === u.id);
        if (i >= 0) {
          const base = bases?.[u.id];
          cards = cards.map((c, k) => (k === i ? (base ? mergeRemoteChange(c, base, u) : u) : c));
        } else cards = [u, ...cards];
      }
      deletedPool = deletedPool.filter((c) => !removes.includes(c.id) && !upserts.some((u) => u.id === c.id));
      app = { ...app, cards };
      appSeq = Math.max(appSeq, seq ?? 0);
    },
    onBoard: (board, base, seq) => {
      log.push(`  -> onBoard seq=${seq} base=${base ? bd(base) : "n"} remote=${bd(board)}`);
      const local = nonCardsOf(app);
      const merged = base ? mergeRemoteChange(local, base as unknown as Record<string, unknown>, board as unknown as Record<string, unknown>) : board;
      app = { ...(merged as unknown as AppState), cards: app.cards };
      appSeq = Math.max(appSeq, seq);
    },
  });

  const localOp = () => {
    const r = rand();
    if (r < 0.45 && app.cards.length) {
      const c = pick(app.cards)!;
      const next = { ...c, title: `A${++counter}` };
      aSent.add(stableJson(next));
      app = { ...app, cards: app.cards.map((x) => (x.id === c.id ? next : x)) };
      log.push(`A edit ${c.id} title=${next.title}`);
    } else if (r < 0.6 && app.cards.length) {
      const c = pick(app.cards)!;
      app = { ...app, cards: app.cards.filter((x) => x.id !== c.id) };
      deletedPool.push(c);
      log.push(`A delete ${c.id}`);
    } else if (r < 0.72 && o.undo && deletedPool.length) {
      const c = deletedPool.pop()!;
      if (!app.cards.some((x) => x.id === c.id)) {
        app = { ...app, cards: [c, ...app.cards] };
        aSent.add(stableJson(c));
        log.push(`A undo delete ${c.id}`);
      }
    } else if (r < 0.85) {
      const c = makeCard(`a${++aIds}`, { title: `A${++counter}` });
      aSent.add(stableJson(c));
      app = { ...app, cards: [c, ...app.cards] };
      log.push(`A add ${c.id}`);
    } else if (o.boards) {
      aBoard();
    }
  };
  const aBoard = () => {
    app = { ...app, settings: { ...app.settings, staleCardThreshold: ++counter as AppState["settings"]["staleCardThreshold"] } };
    last.boardA = counter;
    log.push(`A board staleCardThreshold=${counter}`);
  };

  // ── the connection dropping and returning ──
  const reportToChannels = (status: string) => {
    for (const call of db.mockChannel.subscribe.mock.calls) ((call as unknown[])[0] as (status: string) => void)(status);
  };
  const disconnect = () => {
    connected = false;
    cardQ.length = 0;
    boardQ.length = 0;
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: null }, error: { name: "AuthRetryableFetchError" } } as never);
    reportToChannels("CHANNEL_ERROR");
    log.push("CONNECTION down");
  };
  const reconnect = () => {
    connected = true;
    db.supabase.auth.getUser.mockResolvedValue({ data: { user: { id: TEST_USER } } });
    reportToChannels("SUBSCRIBED");
    log.push("CONNECTION back");
  };

  const realtimeDown = () => {
    joined = false;
    cardQ.length = 0;
    boardQ.length = 0;
    reportToChannels("CHANNEL_ERROR");
    log.push("REALTIME down, requests still work");
  };
  const realtimeJoins = () => {
    joined = true;
    reportToChannels("SUBSCRIBED");
    log.push("REALTIME joined");
  };

  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  // Realtime joins when the board opens, as it does in the app.
  if (o.pGap > 0) reportToChannels("SUBSCRIBED");
  chaosOn = true;
  for (let step = 0; step < o.steps; step++) {
    // (No random number is drawn for this in the modes without gaps, so
    // their sessions are the same as before the mode was added.)
    if (o.pGap > 0) {
      if (chance(o.pGap)) {
        if (o.realtimeOnly) {
          if (joined) realtimeDown();
          else realtimeJoins();
        } else if (connected) disconnect();
        else reconnect();
      }
      const cutOff = !connected || !joined;
      // In this mode the other writer saves the board only while this
      // client is cut off, so the one way its change can go missing is a save
      // made after the gap without reading first. (While connected, a board
      // saved here before the other writer's event has arrived replaces
      // theirs on the server: the known limit of a board with no version,
      // which would hide what this mode is looking for.)
      if (cutOff && chance(0.5)) bBoard();
      if (cutOff && chance(0.5)) aBoard();
    }
    if (o.joinAt !== undefined) {
      if (step === o.joinAt) realtimeJoins();
      // Between saves only: a board that lands between a save's read and its
      // write is the window that a board with no version leaves open (see
      // "Known limits" in docs/SUPABASE.md).
      if (!joined && o.bBoardWhen === "before" && chance(0.3)) bBoard();
    }
    const r = rand();
    if (r < 0.4) localOp();
    else if (r < 0.7) {
      log.push(`SAVE seq=${appSeq}`);
      const ok = await sync.saveStateToSupabase(app, appSeq, TEST_USER).catch((e: unknown) => { problems.push(`save rejected: ${String(e)}`); return false; });
      log.push(`SAVE done ok=${ok}`);
    } else if (r < 0.85) bOp();
    else deliverSome(1 + Math.floor(rand() * 4));
  }
  chaosOn = false;
  if (!connected) reconnect();
  if (!joined) realtimeJoins();

  // Quiesce.
  let stable = false;
  for (let i = 0; i < 12 && !stable; i++) {
    deliverAll();
    // After a gap the catch-up the rejoin asked for has its turn. (In the
    // app a timer starts it; here it is started by hand so the test does not
    // have to wait.)
    if (o.pGap > 0 || o.joinAt !== undefined) await sync.catchUpWithCloud();
    const before = app;
    const seqBefore = appSeq;
    log.push(`FINAL SAVE seq=${appSeq}`);
    const ok = await sync.saveStateToSupabase(app, appSeq, TEST_USER);
    deliverAll();
    log.push(`FINAL SAVE done ok=${ok}`);
    stable = ok && app === before && appSeq === seqBefore;
  }
  spy.mockRestore();
  if (!stable) problems.push("did not settle");
  const server = new Map([...db.rows.values()].map((r) => [r.id, stableJson(r.card_json)]));
  const client = new Map(app.cards.map((c) => [c.id, stableJson(c)]));
  for (const [id, j] of server) {
    if (!client.has(id)) problems.push(`server has ${id}, client does not`);
    else if (client.get(id) !== j) problems.push(`card ${id} differs: server ${j} client ${client.get(id)}`);
  }
  for (const id of client.keys()) if (!server.has(id)) problems.push(`client has ${id}, server does not`);
  if (stableJson(db.currentBlob()) !== stableJson(nonCardsOf(app))) problems.push(`board differs: server ${bd(db.currentBlob())} client ${bd(app)}`);
  const finalBoard = (db.currentBlob() as { settings: { staleCardThreshold: number; staleBacklogThreshold: number; celebrations: boolean } }).settings;
  if (last.boardB !== null && finalBoard.staleBacklogThreshold !== last.boardB) {
    problems.push(`the other writer's board change was lost: it last set ${last.boardB}, the server holds ${finalBoard.staleBacklogThreshold}`);
  }
  if (last.toggleB !== null && finalBoard.celebrations !== last.toggleB) {
    problems.push(`the other writer's switched setting was lost: it last set ${last.toggleB}, the server holds ${finalBoard.celebrations}`);
  }
  if (last.boardA !== null && finalBoard.staleCardThreshold !== last.boardA) {
    problems.push(`this client's board change was lost: it last set ${last.boardA}, the server holds ${finalBoard.staleCardThreshold}`);
  }
  // Stops the timers this copy of sync.ts still has running.
  sync.endCloudSession();
  return { problems, log };
}

// Enough sessions to meet the common interleavings many times over, and few
// enough to run in a few seconds, plus the seeds that have found a defect
// before (2190 and 2291: an insert whose answer was lost, deleted by the other
// writer before the next save; 11133, 11729: board events older than a board
// already read; 13293: events of a deleted row after an undo; 12831, 12203,
// 11137: board saves while realtime was not joined; 52383, 70098: a board write
// without an answer taken for more, or less, than what it changed). FUZZ_N and FUZZ_START widen the search by
// hand: FUZZ_N=3000 npx vitest run src/app/sync-fuzz.test.ts
const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
const START = Number(env.FUZZ_START ?? 1);
const COUNT = Number(env.FUZZ_N ?? 100);
const FOUND_A_DEFECT_BEFORE = [2190, 2291, 11133, 11137, 11729, 12203, 12831, 13293, 52383, 70098];
const SEEDS = [...Array.from({ length: COUNT }, (_, i) => START + i), ...FOUND_A_DEFECT_BEFORE];

describe("the save path under random interleavings", () => {
  const modes: [string, Partial<Opts>][] = [
    ["lost answers, failed reads, board changes and undo together", {}],
    ["with no lost answers or failed reads", { pLose: 0, pFail: 0 }],
    ["with cards only", { boards: false }],
    ["with the connection dropping and returning, and board changes made elsewhere meanwhile", { pGap: 0.12, pLose: 0.05 }],
    ["with realtime alone dropping and returning", { pGap: 0.12, pLose: 0.05, realtimeOnly: true }],
    ["with realtime joining late, and boards saved elsewhere before that", { joinAt: 10, bBoardWhen: "before" }],
    ["with realtime joining late, and boards saved elsewhere after that", { joinAt: 10, bBoardWhen: "after" }],
  ];
  it.each(modes)("client and server end up the same: %s", async (_name, over) => {
    const opts: Opts = { steps: 30, pLose: 0.15, pB: 0.3, pDeliver: 0.5, boards: true, pFail: 0.05, undo: true, pGap: 0, ...over };
    const failures: { seed: number; problems: string[]; log: string[] }[] = [];
    for (const seed of SEEDS) {
      const { problems, log } = await runSeed(seed, opts);
      if (problems.length) failures.push({ seed, problems, log });
    }
    const shortest = [...failures].sort((a, b) => a.log.length - b.log.length)[0];
    const report = shortest
      ? `${failures.length} of ${SEEDS.length} seeds failed (${failures.map((f) => f.seed).slice(0, 20).join(", ")}).\nSeed ${shortest.seed}:\n${shortest.problems.join("\n")}\n---\n${shortest.log.join("\n")}`
      : "";
    expect(report).toBe("");
  }, Math.max(120_000, COUNT * 60));
});
