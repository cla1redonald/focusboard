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
 *     plain objects, as a whole for arrays and scalars;
 *   - a key the server removed is removed, and one it added is added.
 * Returns `local` itself when nothing applies, so callers can test identity.
 */
export function mergeRemoteChange<T>(local: T, base: T, remote: T): T {
  if (sameValue(base, remote)) return local;
  // Arrays and scalars are taken whole. If the local copy already holds the
  // server's value, it is returned itself, as for any change already held.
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
