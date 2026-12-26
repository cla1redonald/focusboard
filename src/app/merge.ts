/**
 * Value comparison and three-way merge for state that syncs with the server.
 *
 * The server stores cards and the board as jsonb, which returns object keys in
 * its own order. Anything that compares "what we sent" with "what came back"
 * must therefore compare values, never key order.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** JSON with object keys sorted at every level. Equal values give equal strings. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    isPlainObject(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v
  );
}

export function sameValue(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

/**
 * Three-way merge. `base` is the last version this client knew the server to
 * hold, `remote` the server's new one, and `local` a copy that may hold
 * changes of its own. Returns `local`
 * with only what the server actually changed (base to remote) applied:
 *   - a field the server did not change keeps its local value;
 *   - a field the server changed takes the server's value, key by key for
 *     plain objects, item by item for lists whose items can be told apart
 *     (see mergeLists), as a whole for every other array and for scalars;
 *   - a key the server removed is removed, and one it added is added.
 * Returns `local` itself when nothing applies, so callers can test identity.
 */
export function mergeRemoteChange<T>(local: T, base: T, remote: T): T {
  if (sameValue(base, remote)) return local;
  if (Array.isArray(local) && Array.isArray(base) && Array.isArray(remote)) {
    const merged = mergeLists(local, base, remote);
    if (merged) return merged as T;
  }
  // Other arrays, and scalars, are taken whole. If the local copy already
  // holds the server's value, it is returned itself, as for any change
  // already held.
  if (!isPlainObject(local) || !isPlainObject(base) || !isPlainObject(remote)) {
    return sameValue(local, remote) ? local : remote;
  }

  let out: Record<string, unknown> | null = null;
  for (const key of new Set([...Object.keys(base), ...Object.keys(remote)])) {
    if (sameValue(own(base, key), own(remote, key))) continue;
    if (hasOwn(remote, key)) {
      const value =
        hasOwn(local, key) && hasOwn(base, key) ? mergeRemoteChange(local[key], base[key], remote[key]) : remote[key];
      // Already what the local copy holds: nothing to apply.
      if (hasOwn(local, key) && (value === local[key] || sameValue(value, local[key]))) continue;
      setOwn(out ?? (out = { ...local }), key, value);
    } else if (hasOwn(local, key)) {
      delete (out ?? (out = { ...local }))[key];
    }
  }
  return (out ?? local) as T;
}

// ── Lists ─────────────────────────────────────────────────────────────────────
// A checklist, a card's links and attachments, the board's columns and tags
// are lists of objects that each carry an `id`. An item can be told apart from
// its neighbours, so two writers who each change a different item (a tick
// here, a new item elsewhere) can both be kept.
//
// A list is merged item by item only when, in all three copies, every item is
// an object with a string `id` and no id appears twice. Anything else has
// nothing to match items by, or means nothing beyond its order (a list of card
// ids, a card's tag ids, a card's column history), and is replaced whole as
// before.

type Keyed = { key: string; value: unknown };

function keyedItems(list: unknown[]): Keyed[] | null {
  const out: Keyed[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!isPlainObject(item) || typeof item.id !== "string") return null;
    if (seen.has(item.id)) return null;
    seen.add(item.id);
    out.push({ key: item.id, value: item });
  }
  return out;
}

/**
 * The item-by-item merge of three lists, or null when they cannot be matched
 * item by item (the caller then takes the server's list whole).
 *
 * For each item the same rules apply as for a field:
 *   - the server changed it: its change is applied to the local copy of the
 *     item (field by field for an object);
 *   - the server removed it: it is removed, even if the local copy changed it;
 *   - the server added it: it is added, next to the item it follows on the
 *     server;
 *   - the local copy added it: it stays;
 *   - the local copy removed it: it stays removed unless the server changed
 *     it, in which case the server's change wins and it comes back.
 * Order: if the server moved the items both copies already had, its order is
 * taken (a reorder is a change like any other, and the server's wins).
 * Otherwise the local order stands.
 */
function mergeLists(local: unknown[], base: unknown[], remote: unknown[]): unknown[] | null {
  const l = keyedItems(local);
  const b = keyedItems(base);
  const r = keyedItems(remote);
  if (!l || !b || !r) return null;
  // Three empty lists, or lists that are all empty but one, still merge: an
  // empty list has no items to disagree about. But with nothing keyed on any
  // side there is nothing to merge either.
  if (l.length + b.length + r.length === 0) return null;

  const localBy = new Map(l.map((item) => [item.key, item.value]));
  const baseBy = new Map(b.map((item) => [item.key, item.value]));
  const remoteBy = new Map(r.map((item) => [item.key, item.value]));

  // What the merged list holds for one key, or nothing.
  const NONE = Symbol("none");
  const resolve = (key: string): unknown => {
    const inLocal = localBy.has(key);
    const inBase = baseBy.has(key);
    const inRemote = remoteBy.has(key);
    if (inRemote && inLocal) {
      return inBase ? mergeRemoteChange(localBy.get(key), baseBy.get(key), remoteBy.get(key)) : remoteBy.get(key);
    }
    if (inRemote) {
      // Not held locally: new on the server, or removed here. A local removal
      // stands only if the server left the item as it was.
      if (!inBase) return remoteBy.get(key);
      return sameValue(baseBy.get(key), remoteBy.get(key)) ? NONE : remoteBy.get(key);
    }
    // Not on the server: removed there, or added here.
    return inLocal && !inBase ? localBy.get(key) : NONE;
  };

  // Did the server reorder the items it kept?
  const keptOnServer = b.filter((item) => remoteBy.has(item.key)).map((item) => item.key);
  const serverOrder = r.filter((item) => baseBy.has(item.key)).map((item) => item.key);
  const reordered = keptOnServer.some((key, i) => key !== serverOrder[i]);

  const [lead, follow] = reordered ? [r, l] : [l, r];
  const out: Keyed[] = [];
  const placed = new Set<string>();
  for (const { key } of lead) {
    const value = resolve(key);
    if (value === NONE) continue;
    out.push({ key, value });
    placed.add(key);
  }
  // Items only the other list holds go in after the item they follow there.
  let previous: string | null = null;
  for (const { key } of follow) {
    if (placed.has(key)) {
      previous = key;
      continue;
    }
    const value = resolve(key);
    if (value === NONE) continue;
    const at = previous === null ? 0 : out.findIndex((item) => item.key === previous) + 1;
    out.splice(at, 0, { key, value });
    placed.add(key);
    previous = key;
  }

  const same = out.length === local.length && out.every((item, i) => item.value === local[i]);
  if (same) return local;
  const merged = out.map((item) => item.value);
  return sameValue(merged, local) ? local : merged;
}

// Keys come from stored JSON, so any string can be one, including names that
// every object inherits ("toString") and "__proto__". Only an object's own
// keys count, and a value is always stored as an own data property: plain
// assignment to "__proto__" would change the prototype and lose the field.
function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function own(obj: Record<string, unknown>, key: string): unknown {
  return hasOwn(obj, key) ? obj[key] : undefined;
}

function setOwn(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}
