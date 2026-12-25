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
 * Three-way merge. `base` is the server's previous version, `remote` its new
 * one, and `local` a copy that may hold changes of its own. Returns `local`
 * with only what the server actually changed (base to remote) applied:
 *   - a field the server did not change keeps its local value;
 *   - a field the server changed takes the server's value, key by key for
 *     plain objects, as a whole for arrays and scalars;
 *   - a key the server removed is removed, and one it added is added.
 * Returns `local` itself when nothing applies, so callers can test identity.
 */
export function mergeRemoteChange<T>(local: T, base: T, remote: T): T {
  if (sameValue(base, remote)) return local;
  if (!isPlainObject(local) || !isPlainObject(base) || !isPlainObject(remote)) return remote;

  let out: Record<string, unknown> | null = null;
  for (const key of new Set([...Object.keys(base), ...Object.keys(remote)])) {
    if (sameValue(base[key], remote[key])) continue;
    const copy: Record<string, unknown> = out ?? (out = { ...local });
    if (key in remote) {
      copy[key] = key in local && key in base ? mergeRemoteChange(local[key], base[key], remote[key]) : remote[key];
    } else {
      delete copy[key];
    }
  }
  return (out ?? local) as T;
}
