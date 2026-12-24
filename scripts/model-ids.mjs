/**
 * Reads the model ids out of api/_lib/models.ts as text, without running the file.
 * Throws when the MODELS block is missing or holds anything other than plain quoted ids,
 * so a change of format fails the check instead of quietly checking nothing.
 *
 * @param {string} source
 * @returns {string[]}
 */
export function parseModelIds(source) {
  if (source.split("export const MODELS").length > 2) {
    throw new Error("More than one `export const MODELS` found (an old copy in a comment?).");
  }
  const block = source.match(/export const MODELS = \{([\s\S]*?)\} as const;/)?.[1];
  if (block === undefined) throw new Error("No `export const MODELS = { … } as const;` block found.");
  const entries = block
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  const ids = entries.map((entry) => {
    const id = entry.match(/^[A-Za-z_]\w*\s*:\s*(["'])(claude-[a-z0-9.-]{1,80})\1$/)?.[2];
    if (!id) throw new Error("MODELS must hold only `NAME: \"claude-…\"` entries.");
    return id;
  });
  if (ids.length === 0) throw new Error("MODELS holds no model ids.");
  return [...new Set(ids)];
}
