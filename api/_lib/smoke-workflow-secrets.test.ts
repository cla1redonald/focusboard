/**
 * Guards for the trust boundary of the post-deploy smoke workflows.
 *
 * `runtime-smoke.yml` fires on `deployment_status`. For that event GitHub runs the
 * workflow file from the DEPLOYED commit, so a pull request can rewrite the file and read
 * any secret it names. The rule is therefore: that file names no secret at all, and every
 * credential lives in `runtime-smoke-authed.yml`, in the one job bound to the GitHub
 * Environment `smoke-authed` (which only accepts runs from main).
 *
 * These tests read the workflow files as text. They pin the shape of the files; they do
 * not prove the GitHub-side settings (the environment's branch restriction, where the
 * secrets are stored). `.shipit-gates/smoke-authed-target.sh` checks the restriction at
 * run time.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");
const AUTHED_ENV = "smoke-authed";

const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), "utf8");

/** Drop YAML comments (whole-line and trailing), so prose about secrets does not count. */
function stripComments(yaml: string): string {
  return yaml
    .split("\n")
    .map((line) => (/^\s*#/.test(line) ? "" : line.replace(/\s+#.*$/, "")))
    .join("\n");
}

/** The `on:` block as text (a one-line `on: x` or the indented block under `on:`). */
function triggerBlock(yaml: string): string {
  const lines = stripComments(yaml).split("\n");
  const start = lines.findIndex((l) => /^on:/.test(l));
  if (start === -1) return "";
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\S/.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join("\n");
}

/** Split the `jobs:` block into { jobId: text }. Job ids are the two-space-indented keys. */
function jobs(yaml: string): Record<string, string> {
  const lines = stripComments(yaml).split("\n");
  const start = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  const out: Record<string, string> = {};
  let current = "";
  for (let i = start + 1; start !== -1 && i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) break;
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      current = m[1];
      out[current] = "";
    } else if (current) {
      out[current] += line + "\n";
    }
  }
  return out;
}

const namesSecret = (text: string) => /\bsecrets\b/.test(text);
const boundToAuthedEnv = (job: string) =>
  new RegExp(`^ {4}environment:\\s*["']?${AUTHED_ENV}["']?\\s*$`, "m").test(job) ||
  new RegExp(`^ {4}environment:\\s*\\n {6}name:\\s*["']?${AUTHED_ENV}["']?\\s*$`, "m").test(job);

describe("smoke workflows: no secret outside the environment-bound job", () => {
  const unauthed = read(".github", "workflows", "runtime-smoke.yml");
  const authed = read(".github", "workflows", "runtime-smoke-authed.yml");

  it("runtime-smoke.yml runs on deployment_status and names no secret", () => {
    expect(triggerBlock(unauthed)).toMatch(/deployment_status/);
    expect(namesSecret(stripComments(unauthed))).toBe(false);
  });

  it("runtime-smoke.yml is not bound to any environment", () => {
    expect(stripComments(unauthed)).not.toMatch(/^\s+environment:/m);
  });

  it("no workflow that a deployed commit or a pull request controls names a smoke secret", () => {
    const smokeSecret = /secrets\.(SHIPIT_SMOKE|FOCUSBOARD_SMOKE|SUPABASE)/;
    for (const file of readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))) {
      const text = stripComments(readFileSync(join(WORKFLOWS, file), "utf8"));
      if (file === "runtime-smoke-authed.yml") continue;
      expect(smokeSecret.test(text), `${file} names a smoke secret`).toBe(false);
      if (/deployment_status/.test(triggerBlock(text))) {
        expect(namesSecret(text), `${file} runs on deployment_status and names a secret`).toBe(false);
      }
    }
  });

  it("runtime-smoke-authed.yml is triggered only by workflow_run", () => {
    const on = triggerBlock(authed);
    expect(on).toMatch(/workflow_run/);
    expect(on).toMatch(/Runtime smoke-test/);
    // Events whose workflow file or checkout a pull request can influence.
    expect(on).not.toMatch(/deployment_status|pull_request|workflow_dispatch|push/);
  });

  it("in runtime-smoke-authed.yml every job that names a secret is bound to smoke-authed", () => {
    const all = jobs(authed);
    const withSecrets = Object.entries(all).filter(([, text]) => namesSecret(text));
    expect(withSecrets.length).toBeGreaterThan(0);
    for (const [id, text] of withSecrets) {
      expect(boundToAuthedEnv(text), `job ${id} names a secret but is not bound to ${AUTHED_ENV}`).toBe(true);
    }
    // And nothing outside the jobs block (workflow-level env, for example) names one.
    const outsideJobs = stripComments(authed).split(/^jobs:\s*$/m)[0];
    expect(namesSecret(outsideJobs)).toBe(false);
  });

  it("the secret-holding job runs default-branch code: no checkout ref, no deploy sha checkout", () => {
    const withSecrets = Object.values(jobs(authed)).filter(namesSecret);
    for (const text of withSecrets) {
      expect(text).not.toMatch(/^\s+ref:/m);
      expect(text).not.toMatch(/git (checkout|switch|fetch)\b/);
    }
  });

  it("names exactly the five documented environment secrets", () => {
    const named = [...stripComments(authed).matchAll(/secrets\.([A-Z0-9_]+)/g)].map((m) => m[1]).sort();
    expect(named).toEqual([
      "FOCUSBOARD_SMOKE_EMAIL",
      "FOCUSBOARD_SMOKE_PASSWORD",
      "SHIPIT_SMOKE_AUTH_TOKEN",
      "SUPABASE_ANON_KEY",
      "SUPABASE_URL",
    ]);
  });
});

describe("smoke.conf: credentialed checks stay in the authed tier", () => {
  const conf = read(".shipit-gates", "smoke.conf");
  const value = (name: string) => {
    const m = new RegExp(`^${name}=(.*)$`, "m").exec(conf);
    return m ? m[1].replace(/\s+#.*$/, "").replace(/^["']|["']$/g, "").trim() : undefined;
  };

  it("the E2E command (run in the job that holds no secret) does not run the login scripts", () => {
    const e2e = value("SHIPIT_SMOKE_E2E_CMD") ?? "";
    expect(e2e).not.toMatch(/oauth-smoke|ai-smoke|smoke-authed/);
  });

  it("the login scripts run from the authed command", () => {
    expect(value("SHIPIT_SMOKE_AUTH_CMD")).toMatch(/scripts\/smoke-authed\.sh/);
    const wrapper = read("scripts", "smoke-authed.sh");
    expect(wrapper).toMatch(/oauth-smoke\.mjs/);
    expect(wrapper).toMatch(/ai-smoke\.mjs/);
  });

  it("SHIPIT_SMOKE_AUTH_ORIGIN is a bare https origin", () => {
    // Same shape .shipit-gates/smoke-authed-target.sh accepts: no path, userinfo or query.
    expect(value("SHIPIT_SMOKE_AUTH_ORIGIN")).toMatch(
      /^https:\/\/[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$/,
    );
  });
});
