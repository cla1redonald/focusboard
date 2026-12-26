import React from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { supabase } from "./supabase";
import {
  TRIAGE_STATUSES,
  type CaptureQueueItem,
  type CaptureSource,
  type CaptureStatus,
  type ParsedCaptureCard,
  type SuggestionDecision,
} from "./captureTypes";
import {
  applyDecision,
  buildEntries,
  countWaiting,
  isDigestItem,
  matchIgnore,
  normalizeCaptureSettings,
  openSuggestions,
  protectedReason,
  shouldExpire,
  suggestionsOf,
  withIds,
  type CaptureSettings,
  type DecisionResult,
  type IgnoreKind,
  type InboxEntry,
} from "./captureRules";

/**
 * The part of the Supabase client the inbox uses. Demo mode and the tests pass
 * an in-memory client that has no realtime channel, so that part is optional.
 */
export type CaptureClient = Pick<SupabaseClient, "from"> & Partial<Pick<SupabaseClient, "channel" | "removeChannel">>;

export const CAPTURE_PAGE_SIZE = 200;
const RECENT_LIMIT = 50;
const TICK_MS = 30_000;
const MAX_ATTEMPTS = 3;
const TRIAGE: readonly string[] = TRIAGE_STATUSES;

export type DecideExtra = {
  cardId?: string;
  edits?: Partial<Pick<ParsedCaptureCard, "title" | "notes" | "dueDate" | "swimlane" | "suggestedColumn" | "tags">>;
};

export type WriteResult = { ok: true } | { ok: false; reason: "gone" | "already" | "error" | "offline" };

/**
 * What it takes to put back a capture that was dismissed whole: the stamp the
 * dismissal put on the suggestions it closed, and what the row said before.
 */
export type DismissUndo = {
  captureId: string;
  at: string;
  status: CaptureStatus;
  processedAt: string | null;
  hadSuggestions: boolean;
};

export type DismissResult = WriteResult & { undo?: DismissUndo };

/** A suggestion a source set to "Add when clear" turned into a card. */
export type AddedForYou = { item: CaptureQueueItem; suggestion: ParsedCaptureCard };

export function isCaptureVisible(item: Pick<CaptureQueueItem, "snoozed_until">, nowMs: number): boolean {
  if (!item.snoozed_until) return true;
  const snoozedUntilMs = new Date(item.snoozed_until).getTime();
  if (Number.isNaN(snoozedUntilMs)) return true;
  return snoozedUntilMs <= nowMs;
}

/**
 * Record a decision on one suggestion. "Accepted" wins over an earlier
 * "dismissed": by the time this runs her card already exists, so the record
 * has to say so. Every other repeat is left as it was.
 */
function decideOn(
  list: readonly ParsedCaptureCard[],
  suggestionId: string,
  decision: SuggestionDecision,
  at: string,
  extra: DecideExtra
): DecisionResult {
  const first = applyDecision(list, suggestionId, decision, at, extra);
  if (first.changed || decision !== "accepted" || first.previous !== "dismissed") return first;
  const reopened = withIds(list).map((s) => {
    if (s.id !== suggestionId) return s;
    const rest = { ...s };
    delete rest.decision;
    delete rest.decidedAt;
    return rest;
  });
  return applyDecision(reopened, suggestionId, decision, at, extra);
}

/**
 * The status of a capture with nothing left to decide. One that had a
 * suggestion added for her keeps "auto_added", so that entry stays listed
 * under "Added for you" after she has dealt with the rest.
 */
function closedStatus(suggestions: readonly ParsedCaptureCard[]): "auto_added" | "dismissed" {
  return suggestions.some((s) => s.auto && s.decision === "accepted") ? "auto_added" : "dismissed";
}

type Patch = Partial<
  Pick<CaptureQueueItem, "parsed_cards" | "status" | "processed_at" | "snoozed_until" | "first_shown_at" | "expired_at">
>;

type Options = {
  /** Defaults to the app's Supabase client. Pass null for "no cloud". */
  client?: CaptureClient | null;
  /** Her capture settings (retention drives expiry). Read as untrusted. */
  settings?: unknown;
  /**
   * Whether `settings` is what she has stored, and not the defaults the app
   * starts from while her board is still loading. Nothing expires until this
   * is true: expiring on a default would override a period she chose.
   */
  settingsReady?: boolean;
  now?: () => number;
};

export function useCaptureQueue(userId: string | null, options: Options = {}) {
  const client: CaptureClient | null = options.client === undefined ? supabase : options.client;
  const now = options.now ?? Date.now;
  const nowRef = React.useRef(now);
  React.useEffect(() => {
    nowRef.current = now;
  }, [now]);
  const settings: CaptureSettings = React.useMemo(() => normalizeCaptureSettings(options.settings), [options.settings]);
  const settingsReady = options.settingsReady === true;
  // The period expiry may use right now, or null when it must not run. Kept in
  // a ref as well so a queued expiry write sees a change made after it was queued.
  const retention = settingsReady && settings.retentionDays > 0 ? settings : null;
  const retentionRef = React.useRef(retention);
  React.useEffect(() => {
    retentionRef.current = retention;
  }, [retention]);

  const [items, setItems] = React.useState<CaptureQueueItem[]>([]);
  // Open captures the server has beyond the page that is loaded. Worked out at
  // fetch time, so deciding or dismissing a loaded capture cannot inflate it.
  const [notLoaded, setNotLoaded] = React.useState(0);
  // The same for the added-for-you and expired captures beyond the newest ones.
  const [olderNotLoaded, setOlderNotLoaded] = React.useState(0);
  const [loading, setLoading] = React.useState(false);
  const [loadError, setLoadError] = React.useState(false);
  const [limit, setLimit] = React.useState(CAPTURE_PAGE_SIZE);
  const [recentLimit, setRecentLimit] = React.useState(RECENT_LIMIT);
  const [nowMs, setNowMs] = React.useState(() => now());

  // The latest rows, readable from callbacks without re-creating them.
  const itemsRef = React.useRef<CaptureQueueItem[]>([]);
  const setRows = React.useCallback((update: (prev: CaptureQueueItem[]) => CaptureQueueItem[]) => {
    itemsRef.current = update(itemsRef.current);
    setItems(itemsRef.current);
  }, []);

  // Bumped when the account or client changes. An answer that comes back for
  // an earlier account is dropped instead of being shown to the next one.
  const session = React.useRef(0);
  // Writes to one capture run one after another. A capture with a write in
  // flight keeps its local version when a refetch lands in the middle.
  const chains = React.useRef(new Map<string, Promise<unknown>>());
  const inFlight = React.useRef(new Map<string, number>());
  const shownAsked = React.useRef(new Set<string>());
  const expiryAsked = React.useRef(new Set<string>());
  // Counts fetches. Two can be in the air at once (a change from the server
  // while a fetch is running), and the answer to the older one must not
  // replace the answer to the newer one.
  const fetchSeq = React.useRef(0);
  // The number of the last fetch started before a write to a capture landed.
  // That fetch, and any before it, may have read the row as it was.
  const landed = React.useRef(new Map<string, number>());
  const beyondPage = React.useRef(false);

  React.useEffect(() => {
    session.current += 1;
    chains.current = new Map();
    inFlight.current = new Map();
    shownAsked.current = new Set();
    expiryAsked.current = new Set();
    itemsRef.current = [];
    setItems([]);
    setNotLoaded(0);
    beyondPage.current = false;
    setOlderNotLoaded(0);
    landed.current = new Map();
    // A fetch for the earlier account will never report back.
    setLoading(false);
    setLoadError(false);
    setLimit(CAPTURE_PAGE_SIZE);
    setRecentLimit(RECENT_LIMIT);
    setNowMs(nowRef.current());
  }, [userId, client]);

  React.useEffect(() => {
    const interval = window.setInterval(() => setNowMs(nowRef.current()), TICK_MS);
    return () => window.clearInterval(interval);
  }, []);

  const fetchItems = React.useCallback(async () => {
    if (!client || !userId) return;
    const mine = session.current;
    const seq = ++fetchSeq.current;
    const stale = () => mine !== session.current || seq !== fetchSeq.current;
    setLoading(true);
    try {
      const [open, other] = await Promise.all([
        client
          .from("capture_queue")
          .select("*", { count: "exact" })
          .eq("user_id", userId)
          // The triage set is shared with the API inbox (captureTypes.ts).
          .in("status", [...TRIAGE_STATUSES])
          .order("created_at", { ascending: false })
          .range(0, limit - 1),
        client
          .from("capture_queue")
          .select("*", { count: "exact" })
          .eq("user_id", userId)
          .in("status", ["auto_added", "expired"])
          .order("created_at", { ascending: false })
          .limit(recentLimit),
      ]);
      if (stale()) return;
      if (open.error) {
        setLoadError(true);
        return;
      }
      // If only the second read failed, the open captures are still shown, and
      // what was already listed as added or expired stays instead of vanishing.
      setLoadError(Boolean(other.error));
      const otherRows = other.error
        ? itemsRef.current.filter((item) => item.status === "auto_added" || item.status === "expired")
        : ((other.data ?? []) as CaptureQueueItem[]);
      const openRows = (open.data ?? []) as CaptureQueueItem[];
      // Open captures beyond the loaded page. Some may be snoozed, and a
      // snoozed capture is not waiting, so ask how many are not. If that
      // count fails the badge reads a little high, which is the safe side.
      let beyond = typeof open.count === "number" ? Math.max(0, open.count - openRows.length) : 0;
      const anyBeyond = beyond > 0;
      if (anyBeyond) {
        const at = nowRef.current();
        const visible = await client
          .from("capture_queue")
          .select("id", { count: "exact", head: true })
          .eq("user_id", userId)
          .in("status", [...TRIAGE_STATUSES])
          .or(`snoozed_until.is.null,snoozed_until.lte.${new Date(at).toISOString()}`);
        if (stale()) return;
        if (!visible.error && typeof visible.count === "number") {
          const loadedVisible = openRows.filter((row) => isCaptureVisible(row, at)).length;
          beyond = Math.min(beyond, Math.max(0, visible.count - loadedVisible));
        }
      }
      const openIds = new Set(openRows.map((row) => row.id));
      const fresh = [...openRows, ...otherRows.filter((row) => !openIds.has(row.id))];
      const local = new Map(itemsRef.current.map((item) => [item.id, item]));
      const merged: CaptureQueueItem[] = [];
      for (const row of fresh) {
        if (!inFlight.current.has(row.id) && (landed.current.get(row.id) ?? 0) < seq) {
          merged.push(row);
          continue;
        }
        const kept = local.get(row.id);
        if (kept) merged.push(kept);
      }
      setRows(() => merged);
      setNotLoaded(beyond);
      beyondPage.current = anyBeyond;
      if (!other.error) {
        setOlderNotLoaded(typeof other.count === "number" ? Math.max(0, other.count - otherRows.length) : 0);
      }
      setNowMs(nowRef.current());
    } catch {
      if (!stale()) setLoadError(true);
    } finally {
      // A newer fetch for the same account clears the flag when it answers.
      if (!stale()) setLoading(false);
    }
  }, [client, userId, limit, recentLimit, setRows]);

  // The count of captures beyond the loaded page is worked out when the list is
  // fetched, and time changes it: a snooze on one of them ends. While there are
  // any, snoozed or not, each tick fetches again. Read through refs so the tick
  // does not restart every time the list changes.
  const fetchRef = React.useRef(fetchItems);
  React.useEffect(() => {
    fetchRef.current = fetchItems;
  }, [fetchItems]);
  React.useEffect(() => {
    if (!client || !userId) return;
    const interval = window.setInterval(() => {
      if (beyondPage.current) void fetchRef.current();
    }, TICK_MS);
    return () => window.clearInterval(interval);
  }, [client, userId]);

  React.useEffect(() => {
    if (!client || !userId) return;
    void fetchItems();
    if (typeof client.channel !== "function") return;
    const channel = client
      .channel(`capture_queue:${userId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "capture_queue", filter: `user_id=eq.${userId}` },
        () => {
          void fetchItems();
        }
      )
      .subscribe();
    return () => {
      if (typeof client.removeChannel === "function") void client.removeChannel(channel);
    };
  }, [client, userId, fetchItems]);

  /** Run a write after any earlier write to the same capture has finished. */
  const enqueue = React.useCallback(<T,>(captureId: string, task: () => Promise<T>): Promise<T> => {
    const flights = inFlight.current;
    const queue = chains.current;
    flights.set(captureId, (flights.get(captureId) ?? 0) + 1);
    const previous = queue.get(captureId) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(task)
      .finally(() => {
        const left = (flights.get(captureId) ?? 1) - 1;
        if (left <= 0) flights.delete(captureId);
        else flights.set(captureId, left);
        if (queue.get(captureId) === next) queue.delete(captureId);
      });
    queue.set(captureId, next);
    return next;
  }, []);

  const putLocal = React.useCallback(
    (row: CaptureQueueItem) => {
      const keep = TRIAGE.includes(row.status) || row.status === "auto_added" || row.status === "expired";
      setRows((prev) => {
        const without = prev.filter((item) => item.id !== row.id);
        if (!keep) return without;
        const index = prev.findIndex((item) => item.id === row.id);
        if (index < 0) return [row, ...without];
        const next = [...prev];
        next[index] = row;
        return next;
      });
    },
    [setRows]
  );

  /**
   * Change one capture. `build` is given the latest row and returns the fields
   * to write, or null when there is nothing to do. When the database has the
   * rev column the write only lands if nobody else changed the row since it
   * was read; if somebody did, the row is read again and `build` runs on that.
   */
  const mutate = React.useCallback(
    (
      captureId: string,
      build: (current: CaptureQueueItem, at: string) => Patch | null,
      // A closed capture is not in the list. Undoing a dismissal has to read it first.
      readIfNotLoaded = false
    ): Promise<WriteResult> => {
      if (!client || !userId) return Promise.resolve({ ok: false, reason: "offline" });
      const mine = session.current;
      return enqueue(captureId, async (): Promise<WriteResult> => {
        let current = itemsRef.current.find((item) => item.id === captureId);
        if (!current && readIfNotLoaded) {
          const found = await client
            .from("capture_queue")
            .select("*")
            .eq("id", captureId)
            .eq("user_id", userId)
            .maybeSingle();
          if (mine !== session.current) return { ok: false, reason: "gone" };
          if (found.error) return { ok: false, reason: "error" };
          current = (found.data as CaptureQueueItem | null) ?? undefined;
        }
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
          if (mine !== session.current) return { ok: false, reason: "gone" };
          if (!current) return { ok: false, reason: "gone" };
          const before = current;
          const at = new Date(nowRef.current()).toISOString();
          const patch = build(before, at);
          if (!patch) return { ok: false, reason: "already" };
          putLocal({ ...before, ...patch });

          let query = client.from("capture_queue").update(patch).eq("id", captureId).eq("user_id", userId);
          if (typeof before.rev === "number") query = query.eq("rev", before.rev);
          const written = await query.select("*").maybeSingle();
          const data = written.data as CaptureQueueItem | null;
          const error = written.error;
          if (mine !== session.current) return { ok: false, reason: "gone" };
          if (error) {
            putLocal(before);
            void fetchItems();
            return { ok: false, reason: "error" };
          }
          if (data) {
            landed.current.set(captureId, fetchSeq.current);
            putLocal(data);
            return { ok: true };
          }
          // Nothing matched: the row changed under us, or it is gone.
          const latest = await client
            .from("capture_queue")
            .select("*")
            .eq("id", captureId)
            .eq("user_id", userId)
            .maybeSingle();
          if (mine !== session.current) return { ok: false, reason: "gone" };
          if (latest.error) {
            putLocal(before);
            return { ok: false, reason: "error" };
          }
          if (!latest.data) {
            setRows((prev) => prev.filter((item) => item.id !== captureId));
            return { ok: false, reason: "gone" };
          }
          current = latest.data as CaptureQueueItem;
          putLocal(current);
        }
        void fetchItems();
        return { ok: false, reason: "error" };
      });
    },
    [client, userId, enqueue, putLocal, setRows, fetchItems]
  );

  /** Accept or dismiss one suggestion. The capture closes when its last open suggestion is decided. */
  const decide = React.useCallback(
    (captureId: string, suggestionId: string, decision: SuggestionDecision, extra: DecideExtra = {}): Promise<WriteResult> => {
      let alreadySame = false;
      return mutate(captureId, (current, at) => {
        const result = decideOn(suggestionsOf(current, Number.MAX_SAFE_INTEGER), suggestionId, decision, at, extra);
        if (!result.changed) {
          alreadySame = result.previous === decision;
          return null;
        }
        const patch: Patch = {
          parsed_cards: result.suggestions,
          status: result.allDecided
            ? closedStatus(result.suggestions)
            : current.status === "expired"
              ? "ready"
              : current.status,
        };
        if (!current.processed_at) patch.processed_at = at;
        return patch;
      }).then((result) => (!result.ok && result.reason === "already" && alreadySame ? { ok: true } : result));
    },
    [mutate]
  );

  /** Dismiss every suggestion still open on a capture, and close it. Nothing is deleted. */
  const dismissCapture = React.useCallback(
    (captureId: string): Promise<DismissResult> => {
      let undo: DismissUndo | undefined;
      return mutate(captureId, (current, at) => {
        if (!TRIAGE.includes(current.status)) return null;
        const suggestions = suggestionsOf(current, Number.MAX_SAFE_INTEGER).map((s) =>
          s.decision ? s : { ...s, decision: "dismissed" as const, decidedAt: at }
        );
        const patch: Patch = { parsed_cards: suggestions, status: closedStatus(suggestions) };
        if (!current.processed_at) patch.processed_at = at;
        undo = {
          captureId,
          at,
          status: current.status,
          processedAt: current.processed_at ?? null,
          hadSuggestions: Array.isArray(current.parsed_cards),
        };
        return patch;
      }).then((result): DismissResult => (result.ok && undo ? { ...result, undo } : result));
    },
    [mutate]
  );

  /**
   * Put back a capture that dismissCapture closed. Only the suggestions that
   * dismissal closed are reopened (they carry its timestamp). If the capture
   * has been reopened or changed since, there is nothing of that dismissal
   * left to undo and it is left alone.
   */
  const undoDismiss = React.useCallback(
    (undo: DismissUndo): Promise<WriteResult> =>
      mutate(
        undo.captureId,
        (current) => {
          if (current.status !== "dismissed" && current.status !== "auto_added") return null;
          const list = Array.isArray(current.parsed_cards) ? withIds(current.parsed_cards) : [];
          let reopenedAny = false;
          const reopened = list.map((s) => {
            if (s.decision !== "dismissed" || s.decidedAt !== undo.at) return s;
            reopenedAny = true;
            const rest = { ...s };
            delete rest.decision;
            delete rest.decidedAt;
            return rest;
          });
          if (!reopenedAny) return null;
          return {
            parsed_cards: undo.hadSuggestions ? reopened : null,
            status: undo.status,
            processed_at: undo.processedAt,
          };
        },
        true
      ).then((result) => {
        // The row goes back in at the top of the list. Fetch to restore the order.
        if (result.ok) void fetchItems();
        return result;
      }),
    [mutate, fetchItems]
  );

  /**
   * "Ignore things like this": dismiss every loaded open capture from one
   * sender or channel. Resolves with what undoDismiss needs to put each one
   * back, and how many could not be saved.
   */
  const dismissMatching = React.useCallback(
    async (rule: { source: CaptureSource; kind: IgnoreKind; value: string }): Promise<{ undo: DismissUndo[]; failed: number }> => {
      const only: CaptureSettings = { modes: {}, ignore: [{ ...rule, id: "pending", createdAt: "" }], retentionDays: 0 };
      // dismissCapture leaves anything already closed or expired alone.
      const targets = itemsRef.current.filter((item) => matchIgnore(only, item.source, item.raw_metadata));
      const results = await Promise.all(targets.map((item) => dismissCapture(item.id)));
      return {
        undo: results.flatMap((r) => (r.ok && r.undo ? [r.undo] : [])),
        failed: results.filter((r) => !r.ok && r.reason === "error").length,
      };
    },
    [dismissCapture]
  );

  const snoozeItem = React.useCallback(
    (captureId: string, minutes: number): Promise<WriteResult> =>
      mutate(captureId, (current) => {
        if (!TRIAGE.includes(current.status)) return null;
        return { snoozed_until: new Date(nowRef.current() + minutes * 60_000).toISOString() };
      }),
    [mutate]
  );

  /** Bring an expired capture back. Its retention clock starts again from now. */
  const restoreItem = React.useCallback(
    (captureId: string): Promise<WriteResult> =>
      mutate(captureId, (current, at) => {
        if (current.status !== "expired") return null;
        return { status: "ready", expired_at: null, first_shown_at: at, snoozed_until: null };
      }),
    [mutate]
  );

  /**
   * Record that captures were on screen. This is what starts the retention
   * clock, so it is only ever called by the inbox for rows it really showed.
   * It does nothing on a database without the first_shown_at column.
   */
  const markShown = React.useCallback(
    async (captureIds: readonly string[]) => {
      if (!client || !userId) return;
      const mine = session.current;
      const ids = captureIds.filter((id) => {
        if (shownAsked.current.has(id)) return false;
        const item = itemsRef.current.find((row) => row.id === id);
        return !!item && item.first_shown_at === null && TRIAGE.includes(item.status);
      });
      if (ids.length === 0) return;
      for (const id of ids) shownAsked.current.add(id);
      const at = new Date(nowRef.current()).toISOString();
      const { data, error } = await client
        .from("capture_queue")
        .update({ first_shown_at: at })
        .in("id", ids)
        .eq("user_id", userId)
        .is("first_shown_at", null)
        .select("id, first_shown_at, rev");
      if (mine !== session.current) return;
      if (error) {
        for (const id of ids) shownAsked.current.delete(id);
        return;
      }
      const written = new Map(
        ((data ?? []) as Pick<CaptureQueueItem, "id" | "first_shown_at" | "rev">[]).map((row) => [row.id, row])
      );
      setRows((prev) =>
        prev.map((item) => {
          const row = written.get(item.id);
          return row ? { ...item, first_shown_at: row.first_shown_at, rev: row.rev } : item;
        })
      );
    },
    [client, userId, setRows]
  );

  const visibleOpen = React.useMemo(
    () => items.filter((item) => TRIAGE.includes(item.status) && isCaptureVisible(item, nowMs)),
    [items, nowMs]
  );

  // Expire what is past her retention period. The same rule runs on the server
  // when the API lists the inbox; both are guarded so only one of them lands.
  // It waits for her stored settings: see settingsReady.
  React.useEffect(() => {
    if (!client || !userId || !retention) return;
    const mine = session.current;
    for (const item of itemsRef.current) {
      if (!shouldExpire(item, retention, nowMs) || expiryAsked.current.has(item.id)) continue;
      expiryAsked.current.add(item.id);
      void enqueue(item.id, async () => {
        const current = itemsRef.current.find((row) => row.id === item.id);
        const period = retentionRef.current;
        // Looked up again because this may have waited behind another write:
        // by now she may have changed the period, or the row.
        if (!period || !current?.first_shown_at || !shouldExpire(current, period, nowRef.current())) {
          expiryAsked.current.delete(item.id);
          return;
        }
        const at = new Date(nowRef.current()).toISOString();
        // Guarded on the values the decision was made from. If she decided,
        // restored or snoozed it somewhere else in the meantime, nothing matches.
        let query = client
          .from("capture_queue")
          .update({ status: "expired", expired_at: at })
          .eq("id", current.id)
          .eq("user_id", userId)
          .in("status", [...TRIAGE_STATUSES])
          .eq("first_shown_at", current.first_shown_at);
        query = current.snoozed_until ? query.eq("snoozed_until", current.snoozed_until) : query.is("snoozed_until", null);
        const written = await query.select("*").maybeSingle();
        const data = written.data as CaptureQueueItem | null;
        const error = written.error;
        if (mine !== session.current) return;
        // Whatever the answer, the next look at the list may ask again. Left
        // in the set after an error, the item could never expire in this tab.
        expiryAsked.current.delete(item.id);
        if (error) return;
        if (data) {
          landed.current.set(item.id, fetchSeq.current);
          putLocal(data);
        } else void fetchItems();
      });
    }
  }, [client, userId, retention, nowMs, items, enqueue, putLocal, fetchItems]);

  const entries: InboxEntry<CaptureQueueItem>[] = React.useMemo(() => buildEntries(visibleOpen), [visibleOpen]);

  // Each capture that is not loaded yet counts as one in the badge.
  const waitingCount = React.useMemo(() => countWaiting(visibleOpen, nowMs) + notLoaded, [visibleOpen, nowMs, notLoaded]);

  const addedForYou: AddedForYou[] = React.useMemo(() => {
    const out: AddedForYou[] = [];
    for (const item of items) {
      if (item.status === "expired") continue;
      for (const suggestion of suggestionsOf(item, nowMs)) {
        if (suggestion.auto && suggestion.decision === "accepted") out.push({ item, suggestion });
      }
    }
    return out;
  }, [items, nowMs]);

  const expiredItems = React.useMemo(() => items.filter((item) => item.status === "expired"), [items]);

  /**
   * Whether the database has the capture migration (without first_shown_at
   * nothing can expire). Null when no row has been loaded to tell from.
   */
  const expiryAvailable: boolean | null = React.useMemo(
    () => (items.length === 0 ? null : items.some((item) => item.first_shown_at !== undefined)),
    [items]
  );

  const loadMore = React.useCallback(() => setLimit((prev) => prev + CAPTURE_PAGE_SIZE), []);
  const loadOlder = React.useCallback(() => setRecentLimit((prev) => prev + CAPTURE_PAGE_SIZE), []);

  return {
    items,
    entries,
    addedForYou,
    expiredItems,
    waitingCount,
    notLoaded,
    olderNotLoaded,
    nowMs,
    loading,
    loadError,
    expiryAvailable,
    settings,
    fetchItems,
    loadMore,
    loadOlder,
    decide,
    dismissCapture,
    dismissMatching,
    undoDismiss,
    snoozeItem,
    restoreItem,
    markShown,
  };
}

/** The ids the inbox may mark as shown for one entry: see CaptureInbox. */
export function shownCandidates(
  entry: InboxEntry<CaptureQueueItem>,
  digestOpen: boolean,
  nowMs: number
): string[] {
  if (entry.kind === "capture") return [entry.item.id];
  // A collapsed digest shows a count, not the items. That is enough to start
  // the clock for routine notices, but not for one that looks like money, tax,
  // legal, security or a date ahead: those wait until she opens the digest.
  return entry.items
    .filter((item) => digestOpen || protectedReason(item, nowMs) === null)
    .map((item) => item.id);
}

export { isDigestItem, openSuggestions };
