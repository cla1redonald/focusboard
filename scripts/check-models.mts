/**
 * Model liveness check: sends one tiny request to every model id the app uses and
 * fails if any is gone (Anthropic 404 not_found) or cannot be reached. Run this in
 * CI (nightly) or before a deploy so a retired model is caught here, not by users.
 *
 * It does not report deprecation. A model that is deprecated but still served passes,
 * so read Anthropic's deprecations page for dates.
 *
 * Usage:
 *   ANTHROPIC_API_KEY=sk-... npx tsx scripts/check-models.mts
 *   # or put ANTHROPIC_API_KEY in .env.local
 *
 * The ids are read from api/_lib/models.ts as text, never imported, so CI can check a
 * pull request's copy (MODELS_FILE) without running the pull request's code.
 *
 * Cost: at most 16 output tokens per model, which is a fraction of a cent in total.
 * Exit code: 0 = all live, 1 = one or more gone or not checked (CI-failing).
 */

import { readFileSync, existsSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { fileURLToPath } from "node:url";
import { parseModelIds } from "./model-ids.mjs";

if (!process.env.ANTHROPIC_API_KEY && existsSync(".env.local")) {
  for (const line of readFileSync(".env.local", "utf8").split("\n")) {
    const m = line.match(/^ANTHROPIC_API_KEY=(.*)$/);
    if (m) { process.env.ANTHROPIC_API_KEY = m[1].replace(/^["']|["']$/g, "").trim(); break; }
  }
}
if (!process.env.ANTHROPIC_API_KEY) {
  console.error("✗ ANTHROPIC_API_KEY not set.");
  process.exit(1);
}

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const modelsFile =
  process.env.MODELS_FILE || fileURLToPath(new URL("../api/_lib/models.ts", import.meta.url));
const ids = parseModelIds(readFileSync(modelsFile, "utf8"));

let gone = 0;
let unchecked = 0;
for (const model of ids) {
  try {
    // The smallest request every model in the list accepts: no sampling settings (the
    // current API version rejects them) and no thinking or effort settings (the older
    // ids reject those). The newer models think by default and thinking counts toward
    // max_tokens, so the reply is often cut off. That is fine: any 200 means the id is
    // served, whatever the stop reason.
    const res = await client.messages.create({
      model,
      max_tokens: 16,
      messages: [{ role: "user", content: "ping" }],
    });
    console.log(`✅ ${model}: live (resolved: ${res.model})`);
  } catch (err) {
    const e = err as { status?: number; error?: { error?: { type?: string; message?: string } } };
    const detail = `${e.status ?? "?"} ${e.error?.error?.message ?? (err as Error).message}`;
    // Only a 404 not_found says the id itself is gone. Anything else (overload, rate
    // limit, a bad key) means this run could not tell.
    if (e.status === 404 && e.error?.error?.type === "not_found_error") {
      gone++;
      console.error(`❌ ${model}: gone (${detail})`);
    } else {
      unchecked++;
      console.error(`⚠️ ${model}: could not be checked (${detail})`);
    }
  }
}

if (gone === 0 && unchecked === 0) {
  console.log(`\n✅ All ${ids.length} model id(s) live.`);
  process.exit(0);
}
if (gone > 0) console.error(`\n❌ ${gone} model id(s) are gone: update api/_lib/models.ts.`);
if (unchecked > 0) console.error(`\n⚠️ ${unchecked} model id(s) could not be checked: run this again.`);
process.exit(1);
