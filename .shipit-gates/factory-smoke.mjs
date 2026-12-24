#!/usr/bin/env node
// Page check for a factory run's deploys (no LLM, no secrets). For every criterion tagged smoke:/route it opens
// the route on the deployed URL in a real browser.
//
// Usage: factory-smoke.mjs plan     which run is this deploy, and which routes? Writes routes= to $GITHUB_OUTPUT
//        factory-smoke.mjs check    open them (needs playwright)
// Env:   GITHUB_REPOSITORY, GH_TOKEN, DEPLOY_SHA, DEPLOY_URL, ROUTES (check only, from plan)
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const gh = (path, { raw = false } = {}) => {
  const r = spawnSync('gh', ['api', ...(raw ? ['-H', 'Accept: application/vnd.github.raw+json'] : []), path], { maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`GitHub ${path.split('?')[0]}: ${(r.error?.message ?? r.stderr.toString()).trim().slice(0, 200)}`);
  return raw ? r.stdout.toString() : JSON.parse(r.stdout.toString());
};

// The factory run a deployed commit belongs to, or null. GitHub keeps the link from a commit to its pull request
// through a squash or a rebase, which the branch and its commit ids do not survive.
export function findRun(repo, sha, get = gh) {
  if (!/^[0-9a-f]{40}$/.test(sha ?? '')) throw new Error('No usable commit for this deploy.');
  const pr = get(`repos/${repo}/commits/${sha}/pulls`).find((p) => /^factory\/[a-z0-9][a-z0-9-]{3,70}$/.test(p.head?.ref ?? '') && p.head.repo?.full_name === repo && (p.merged_at ? p.merge_commit_sha === sha : p.head.sha === sha));
  if (!pr) return null;
  const id = pr.head.ref.slice('factory/'.length), run = JSON.parse(get(`repos/${repo}/contents/.factory/${id}/run.json?ref=${sha}`, { raw: true }));
  if (run.run !== id) throw new Error('run.json is for another run.');
  return { id, pr: pr.number, merged: !!pr.merged_at, head: pr.head.sha, criteria: Array.isArray(run.criteria) ? run.criteria : [] };
}
export const smokeRoutes = (run) => run.criteria.filter((c) => c?.verifier === 'smoke' && /^AC\d+$/.test(c.id)).map((c) => ({ id: c.id, route: String(c.route) }));
// The route on this deploy, or null when it would leave the site.
export function routeUrl(route, base) {
  try { const u = new URL(route, base); return /^\/[^\s\\]*$/.test(route) && u.origin === new URL(base).origin ? u.href : null; } catch { return null; }
}

// One page load, judged against what a page that does not exist looks like here. On a single-page app every
// address answers 200 with the same page, so a load alone proves nothing.
const same = (t) => t.replace(/\d+/g, '0').replace(/\s+/g, ' ').trim();
export function judge(page, missing, base) {
  if (page.error) return ['fail', page.error];
  if ([401, 403].includes(page.status)) return ['not verified', `it asks for a sign-in (HTTP ${page.status})`];
  if (new URL(page.url).origin !== new URL(base).origin) return ['not verified', 'it sends the visitor to another site'];
  if (page.status >= 400) return ['fail', `HTTP ${page.status}`];
  if (page.errors.length) return ['fail', `a script error on the page: ${page.errors[0]}`];
  if (page.password) return ['not verified', 'it shows a sign-in form'];
  if (!page.text.trim()) return ['fail', 'the page is blank'];
  if (missing.status < 400 && !missing.error && same(page.text) === same(missing.text)) return ['not verified', 'it looks the same as a page that does not exist'];
  return ['pass', `HTTP ${page.status}, with its own content`];
}

async function look(browser, url) {
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message).slice(0, 200)));
  try {
    const r = await page.goto(url, { waitUntil: 'load', timeout: 30_000 });
    // Give a client-side app time to draw. A page that never goes quiet is still judged on what it shows.
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    return { status: r?.status() ?? 0, url: page.url(), errors, text: await page.locator('body').innerText({ timeout: 5000 }), password: await page.locator('input[type=password]:visible').count() > 0 };
  } catch (e) { return { error: `it did not load (${String(e.message).split('\n')[0].slice(0, 200)})`, errors, text: '' }; } finally { await page.close(); }
}
export async function checkRoutes(browser, base, routes) {
  const missing = await look(browser, new URL(`/factory-no-such-page-${randomBytes(6).toString('hex')}`, base).href), out = [];
  for (const { id, route } of routes) {
    const url = routeUrl(route, base);
    const [result, why] = url ? judge(await look(browser, url), missing, base) : ['fail', 'the route is not a path on this site'];
    out.push({ id, route, result, why });
  }
  return out;
}

// What the job really proved, in one notice that the watch and `factory.mjs check` read back. A green job alone does
// not say that any page was opened, and a red one does not say that a page was at fault.
export const CHECKED = 'Factory page check';
export const verdictLine = (rows) => rows.map((r) => `${r.id}=${r.result.replace(' ', '-')}`).join(' ');
export const readVerdicts = (annotations) => Object.fromEntries([...(annotations.find((a) => a.title === CHECKED)?.message ?? '').matchAll(/\b(AC\d+)=(pass|fail|not-verified)(?=\s|$)/g)].map((m) => [m[1], m[2].replace('-', ' ')]));

export const tidy = (s) => String(s).replace(/[\u0000-\u001f|`<>@%]+/g, ' ').replace(/:\/\//g, ': //').trim().slice(0, 240);
export const summary = (text) => { console.log(text); if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`); };
const output = (k, v) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${k}=${v}\n`); };

async function main([cmd]) {
  const { GITHUB_REPOSITORY: repo, DEPLOY_SHA: sha, DEPLOY_URL: base } = process.env;
  if (cmd === 'plan') {
    const run = findRun(repo, sha), routes = run ? smokeRoutes(run) : [];
    if (!run) summary('## Factory page check\n\nNot a factory deploy: nothing to check. This is not a pass.');
    else if (!routes.length) summary(`## Factory page check\n\nRun ${run.id} has no smoke criteria: nothing to check. This is not a pass.`);
    output('run', run?.id ?? ''); output('routes', JSON.stringify(routes));
  } else if (cmd === 'check') {
    const { chromium } = await import('playwright'), browser = await chromium.launch();
    let rows; try { rows = await checkRoutes(browser, base, JSON.parse(process.env.ROUTES)); } finally { await browser.close(); }
    summary(['## Factory page check', '', '| Criterion | Route | Result | Why |', '|---|---|---|---|', ...rows.map((r) => `| ${r.id} | ${tidy(r.route)} | ${r.result} | ${tidy(r.why)} |`)].join('\n'));
    console.log(`::notice title=${CHECKED}::${verdictLine(rows)}`);
    for (const r of rows.filter((x) => x.result !== 'pass')) { console.log(`::error title=${r.id} ${r.result}::${tidy(r.route)}: ${tidy(r.why)}`); process.exitCode = 1; }
  } else { console.error('usage: factory-smoke.mjs plan|check'); process.exitCode = 2; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch((e) => { console.log(`::error title=Page check broke::${tidy(e.message)}`); process.exitCode = 1; });
