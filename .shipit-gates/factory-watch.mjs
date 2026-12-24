#!/usr/bin/env node
// Watches production after a factory run is deployed (no LLM). Always the default branch's copy, never the PR's.
//
// Usage: factory-watch.mjs watch       poll, read the smoke results, open an incident issue. Holds no secret.
//        factory-watch.mjs rollback    put the previous deployment back. Off unless Claire switched it on.
// Env:   GITHUB_REPOSITORY, GH_TOKEN, DEPLOY_SHA; from smoke.conf SHIPIT_SMOKE_PATHS, SHIPIT_SMOKE_AUTH_ORIGIN and
//        SHIPIT_SMOKE_AUTH_PATHS / _CMD (only to know whether a signed-in check should have run);
//        rollback also needs VERCEL_TOKEN, ISSUE, BAD_URL, GOOD_URL
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { findRun, gh, readVerdicts, summary, tidy } from './factory-smoke.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PART = 'did nothing, or only part', PAGES = 'factory-smoke', SIGNED_IN = 'signed-in smoke';
const LIMIT = { forMs: 5 * 60_000, everyMs: 15_000, waitMs: 12 * 60_000, stepMs: 20_000 };
export const paths = (conf) => (conf || '/').split(',').map((p) => p.trim().replace(/=\d+$/, '')).filter((p) => /^\/[^\s\\]*$/.test(p));
export const originOf = (s) => (/^https:\/\/[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:\d{1,5})?\/?$/.test(s ?? '') ? s.replace(/\/$/, '') : null);

async function hit(url, fetchImpl) {
  try { const r = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(15_000), headers: { 'user-agent': 'factory-watch', 'cache-control': 'no-cache' } }); return { status: r.status, text: await r.text() }; } catch (e) { return { status: 0, text: '', error: e.name === 'TimeoutError' ? 'timeout' : 'no answer' }; }
}
// Server errors and timeouts only. Whether a route gives the right answer is the smoke tests' job.
export async function poll(origin, list, { fetchImpl = fetch, forMs, everyMs }) {
  const bad = {}, end = Date.now() + forMs; let asked = 0, failed = 0;
  do {
    for (const p of list) { const r = await hit(origin + p, fetchImpl); asked++; if (r.status === 0 || r.status >= 500) { failed++; const k = `${p} ${r.status ? `HTTP ${r.status}` : r.error}`; bad[k] = (bad[k] ?? 0) + 1; } }
    if (Date.now() + everyMs >= end) break; await sleep(everyMs);
  } while (true);
  return { asked, failed, bad, ok: failed < 2 };
}
// After a rollback Vercel stops moving production to new deploys, so a merge can look live when it is not.
// The front page names its built files by hash, so two deployments of different code give different pages.
export async function live(origin, deployUrl, { fetchImpl = fetch, waitMs, stepMs }) {
  const end = Date.now() + waitMs;
  for (;;) {
    const [a, b] = await Promise.all([hit(`${origin}/`, fetchImpl), hit(`${deployUrl}/`, fetchImpl)]);
    if (b.status !== 200) return 'unknown';
    if (a.text === b.text) return 'yes';
    if (Date.now() + stepMs > end) return a.status === 200 ? 'no' : 'unknown';
    await sleep(stepMs);
  }
}

// One result per smoke test for this deploy. `failure` means a check ran against production and went red. A check that
// broke, was cancelled, or did nothing is named as such: neither a pass nor a fault in production.
const lastCheck = (repo, sha, name, get) => get(`repos/${repo}/commits/${sha}/check-runs?check_name=${name}&per_page=100`).check_runs.filter((c) => c.name === name && c.conclusion !== 'skipped').sort((a, b) => String(a.started_at).localeCompare(String(b.started_at))).at(-1);
const pageVerdicts = (repo, c, get) => (c ? readVerdicts(get(`repos/${repo}/check-runs/${c.id}/annotations`)) : {});
const WORSE = 'worked on the preview, not on production';

export async function smokes(repo, sha, since, wantAuthed, { get = gh, waitMs, stepMs }) {
  const end = Date.now() + waitMs, OPEN = ['running', 'not run'];
  const state = (c) => (c === 'success' || c === 'failure' ? c : c ? `did not finish (${c})` : 'running');
  const last = (name) => lastCheck(repo, sha, name, get);
  const pages = (c) => {
    if (!c) return 'not run'; if (!c.conclusion) return 'running';
    const v = Object.values(pageVerdicts(repo, c, get));
    if (!v.length) return c.conclusion === 'success' ? 'no routes to check' : 'the check itself broke';
    return v.includes('fail') ? 'failure' : v.includes('not verified') ? 'not verified' : c.conclusion === 'success' ? 'success' : 'the check itself broke';
  };
  const open = (c) => {
    // This job is green when it checked nothing, or only part, and a named step says so. A check run's id is its job's id.
    if (c?.conclusion !== 'success') return c ? state(c.conclusion) : 'not run';
    return (get(`repos/${repo}/actions/jobs/${c.id}`).steps ?? []).some((x) => /^Result: (NOT RUN|PASS \(partial\))/.test(x.name) && x.conclusion !== 'skipped') ? PART : 'success';
  };
  const signedIn = () => {
    // Recorded against the tip of the default branch, not this commit, so it is found by time and by whether its
    // smoke step really ran. Preview deploys start this workflow too, and those runs stop before that step.
    let seen = 'not run';
    for (const r of get(`repos/${repo}/actions/workflows/runtime-smoke-authed.yml/runs?created=%3E%3D${since}&per_page=30`).workflow_runs.sort((a, b) => a.created_at.localeCompare(b.created_at))) {
      if (r.status !== 'completed') { seen = 'running'; continue; }
      const steps = get(`repos/${repo}/actions/runs/${r.id}/jobs`).jobs.flatMap((x) => x.steps ?? []), ran = (re) => steps.find((x) => re.test(x.name) && x.conclusion !== 'skipped');
      const step = ran(/^Authed smoke against/);
      // With no token the step exits 0 having done nothing, and a later step says so.
      if (step) return step.conclusion === 'success' && ran(/^Result: NOT RUN or PARTIAL/) ? PART : state(step.conclusion);
    }
    return seen;
  };
  for (;;) {
    const r = { [PAGES]: pages(last('factory-smoke')), 'runtime-smoke': open(last('runtime-smoke')), ...(wantAuthed ? { [SIGNED_IN]: signedIn() } : {}) };
    if (!Object.values(r).some((v) => OPEN.includes(v)) || Date.now() + stepMs > end) return r;
    await sleep(stepMs);
  }
}

export function incident({ run, sha, polled, results, origin }) {
  const bad = Object.entries(results).filter(([, v]) => v === 'failure' || v === WORSE).map(([k, v]) => `${k} ${v === WORSE ? WORSE : 'failed'}`);
  const what = [...Object.entries(polled.bad).map(([k, n]) => `${tidy(k)}, ${n} times`), ...bad];
  return { title: `[factory incident] ${run.id} ${sha.slice(0, 7)}`, body: [
    `Production had a problem after factory run \`${run.id}\` (pull request ${run.pr}) was deployed at ${sha.slice(0, 7)}.`, '', '**What failed**', '', ...what.map((x) => `- ${x}`), '',
    `${polled.asked} requests over the watch, ${polled.failed} server errors or timeouts. Response bodies are left out on purpose.`, '',
    '**To go back by hand**', '', 'Run `vercel rollback` with the previous production deployment. After any rollback, new merges do not go live until someone runs `vercel promote` on the fixed deployment.', '',
    '**Starting point for the fix**', '', '```markdown', `# Spec: Fix production after ${run.id}`, '', '## Success Criteria', ...(what.length ? what : ['the failing route']).map((x, i) => `- [ ] AC${i + 1}: ${x.replace(/, \d+ times$/, '')} no longer happens, shown by a test that fails on ${sha.slice(0, 7)} [e2e]`), '```', '', `Checked at ${origin}.`].join('\n') };
}

const post = (path, body, method = 'POST') => { const r = spawnSync('gh', ['api', '--method', method, path, '--input', '-'], { input: JSON.stringify(body) }); if (r.status !== 0) throw new Error(`GitHub ${path}: ${r.stderr.toString().trim().slice(0, 200)}`); return JSON.parse(r.stdout.toString()); };
const vercelDeploys = (repo, get, q) => get(`repos/${repo}/deployments?environment=Production&per_page=20${q}`).filter((d) => d.creator?.login === 'vercel[bot]');
const urlOf = (repo, get, d) => { const s = get(`repos/${repo}/deployments/${d.id}/statuses`).find((x) => x.state === 'success' && x.environment_url); return s ? { url: originOf(s.environment_url), at: s.created_at } : null; };

export async function watch(env, { get = gh, send = post, fetchImpl = fetch, limit = LIMIT, say = summary } = {}) {
  const repo = env.GITHUB_REPOSITORY, sha = env.DEPLOY_SHA, none = (why) => { say(`## Factory watch\n\nNOT RUN (this is not a pass): ${why}`); return { ran: false, outcome: 'not run', note: why }; };
  const run = findRun(repo, sha, get);
  if (!run) return none('not a factory deploy.');
  const mine = run.merged ? vercelDeploys(repo, get, `&sha=${sha}`)[0] : null, dep = mine && urlOf(repo, get, mine);
  if (!dep?.url) return none('this commit has no finished production deploy.');
  const origin = originOf(env.SHIPIT_SMOKE_AUTH_ORIGIN);
  if (!origin) return none('set SHIPIT_SMOKE_AUTH_ORIGIN in smoke.conf to the production address.');
  const isLive = await live(origin, dep.url, { fetchImpl, waitMs: limit.waitMs / 4, stepMs: limit.stepMs });
  if (isLive === 'no') {
    // Someone may simply have merged again. Then production is newer than this deploy, which is no fault.
    for (const d of vercelDeploys(repo, get, '').filter((x) => Date.parse(x.created_at) > Date.parse(mine.created_at))) {
      const u = urlOf(repo, get, d)?.url;
      if (u && await live(origin, u, { fetchImpl, waitMs: 0, stepMs: 1 }) === 'yes') return none(`a newer deploy, ${String(d.sha).slice(0, 7)}, has already replaced this one.`);
    }
    say(`## Factory watch\n\n**NOT LIVE.** ${origin} is serving another deployment, so nothing here was checked. If production was rolled back, run \`vercel promote ${dep.url}\` to make this one live.`);
    return { ran: true, live: isLive, failed: true, outcome: 'failed', note: 'production is serving another deployment.' };
  }
  const list = paths(env.SHIPIT_SMOKE_PATHS), polled = await poll(origin, list, { fetchImpl, ...limit });
  const results = await smokes(repo, sha, dep.at, !!(env.SHIPIT_SMOKE_AUTH_PATHS || env.SHIPIT_SMOKE_AUTH_CMD), { get, ...limit });
  // An app that shows its error screen at every address gives pages nobody can tell apart. If the same page could be
  // told apart on the preview, that is a fault on production, though not one sure enough to go back for.
  if (results[PAGES] === 'not verified') {
    const now = pageVerdicts(repo, lastCheck(repo, sha, PAGES, get), get), then = pageVerdicts(repo, lastCheck(repo, run.head, PAGES, get), get);
    if (Object.keys(now).some((id) => now[id] === 'not verified' && then[id] === 'pass')) results[PAGES] = WORSE;
  }
  const failed = !polled.ok || Object.values(results).some((v) => v === 'failure' || v === WORSE);
  const complete = isLive === 'yes' && Object.values(results).every((v) => ['success', 'no routes to check'].includes(v));
  const outcome = failed ? 'failed' : complete ? 'passed' : 'incomplete', note = `${polled.failed} of ${polled.asked} requests failed. ${isLive === 'yes' ? '' : 'Could not tell which deployment is live. '}${Object.entries(results).map(([k, v]) => `${k}: ${v === 'success' ? 'passed' : v}`).join(', ')}.`;
  say([`## Factory watch: ${outcome}${outcome === 'incomplete' ? ' (this is not a pass)' : ''}`, '', `Run ${run.id}, ${sha.slice(0, 7)}, at ${origin}`, '', `- Serving this deployment: ${isLive === 'yes' ? 'yes' : 'could not tell, because the deployment address needs a sign-in'}`, `- ${polled.asked} requests, ${polled.failed} server errors or timeouts`, ...Object.entries(results).map(([k, v]) => `- ${k}: ${v === 'success' ? 'passed' : v}`)].join('\n'));
  if (!failed) return { ran: true, live: isLive, failed, results, polled, outcome, note };
  const { title, body } = incident({ run, sha, polled, results, origin });
  const issue = get(`repos/${repo}/issues?state=all&creator=${encodeURIComponent('github-actions[bot]')}&per_page=100`).find((i) => i.title === title) ?? send(`repos/${repo}/issues`, { title, body });
  say(`\nIncident: ${issue.html_url}`);
  // Going back only helps if the previous deployment is healthy now. If it fails the same polls, the cause is elsewhere.
  // The other smoke tests can go red with production healthy: a CI fault, an expired token, a missing secret. They
  // open an issue but are not grounds for going back.
  const sure = !polled.ok || results[PAGES] === 'failure';
  let good = '';
  const prev = vercelDeploys(repo, get, '').filter((d) => d.id !== mine.id && Date.parse(d.created_at) < Date.parse(mine.created_at)).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0], old = prev && prev.sha !== sha && urlOf(repo, get, prev);
  if (sure && old?.url && isLive === 'yes') {
    const front = await hit(`${old.url}/`, fetchImpl), p = await poll(old.url, list, { fetchImpl, forMs: 0, everyMs: 1 });
    if (front.status === 200 && p.failed === 0) good = old.url; else say('\nThe previous deployment fails the same checks or cannot be read, so going back is not offered.');
  }
  return { ran: true, live: isLive, failed, results, polled, outcome, note, issue: issue.number, bad: dep.url, good };
}

export async function rollback(env, { get = gh, send = post, fetchImpl = fetch, run = (a) => spawnSync('npx', a, { stdio: ['ignore', 'inherit', 'inherit'], timeout: 6 * 60_000 }).status, limit = LIMIT, say = summary } = {}) {
  const repo = env.GITHUB_REPOSITORY, stop = (m) => { throw new Error(m); };
  // Checked before anything else: an environment open to every branch would hand the token to any pull request.
  const main = get(`repos/${repo}`).default_branch, only = get(`repos/${repo}/environments/factory-watch`).deployment_branch_policy?.custom_branch_policies === true ? get(`repos/${repo}/environments/factory-watch/deployment-branch-policies`).branch_policies : [];
  if (!main || only.length !== 1 || only[0].name !== main || (only[0].type ?? 'branch') !== 'branch') stop(`The factory-watch environment must allow exactly one branch, ${main}. Anything wider would hand its token to other branches.`);
  const origin = originOf(env.SHIPIT_SMOKE_AUTH_ORIGIN), bad = originOf(env.BAD_URL), good = originOf(env.GOOD_URL), issue = Number(env.ISSUE);
  if (!origin || !bad || !good || !Number.isInteger(issue)) stop('Something the rollback needs is missing.');
  if (!env.VERCEL_TOKEN) stop('There is no VERCEL_TOKEN in the factory-watch environment.');
  if (await live(origin, bad, { fetchImpl, waitMs: 0, stepMs: 1 }) !== 'yes') { say('Production has moved on since the failure, so nothing was rolled back.'); return 'moved on'; }
  // The CLI reads VERCEL_TOKEN from the environment, so it never appears in a command line.
  if (run(['--yes', 'vercel@65.12.1', 'rollback', good, '--yes', '--timeout', '3m']) !== 0) stop('vercel rollback failed. Production is unchanged or unknown: look now.');
  const now = await live(origin, good, { fetchImpl, waitMs: limit.waitMs / 4, stepMs: limit.stepMs });
  const text = `${now === 'yes' ? `Rolled back. Production is serving ${good} again.` : `Asked Vercel to roll back to ${good}, but production does not show it yet. Look now.`}\n\n**New merges will not go live** until someone runs \`vercel promote\` on the fixed deployment.`;
  send(`repos/${repo}/issues/${issue}/comments`, { body: text }); say(text);
  if (now !== 'yes') stop('The rollback is not confirmed.');
  return 'rolled back';
}

async function main([cmd]) {
  if (cmd === 'rollback') return void await rollback(process.env);
  if (cmd !== 'watch') { console.error('usage: factory-watch.mjs watch|rollback'); process.exitCode = 2; return; }
  const r = await watch(process.env);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `issue=${r.issue ?? ''}\nbad=${r.bad ?? ''}\ngood=${r.good ?? ''}\n`);
  // Read back by `factory.mjs check`. A green job does not say the watch did anything.
  console.log(`::notice title=Factory watch::${r.outcome}: ${tidy(r.note)}`);
  if (r.failed) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2)).catch((e) => { console.log(`::error title=Watch broke::${tidy(e.message)}`); process.exitCode = 1; });
