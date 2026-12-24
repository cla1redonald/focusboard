#!/usr/bin/env bash
# smoke-authed.sh: the login-based post-deploy checks, run as SHIPIT_SMOKE_AUTH_CMD.
#
# Called by .shipit-gates/runtime-smoke-test.sh in the authed tier, which in CI only runs
# inside runtime-smoke-authed.yml: the job bound to the `smoke-authed` GitHub Environment,
# on default-branch code, against the production origin (SHIPIT_SMOKE_AUTH_ORIGIN).
# Both scripts send the smoke account's password to the deploy, so they must never run
# against a preview deploy or from a job a pull request can edit.
#
#   oauth-smoke.mjs  real-browser OAuth login, redirect, token exchange, hosted MCP call
#   ai-smoke.mjs     real Supabase session token, authed /api/ai/parse-card must return 200
#
# ai-smoke.mjs exits 0 ("SKIP") when its config is missing. In CI that would read as a
# pass, so this wrapper fails first and names what is missing. Names only, never values.
#
# Local runs: use `npm run smoke:oauth` / `npm run smoke:ai` instead. They fall back to
# ~/.config/focusboard/smoke-credentials.json and .env.local.
set -uo pipefail

missing=""
for v in SHIPIT_DEPLOY_URL FOCUSBOARD_SMOKE_EMAIL FOCUSBOARD_SMOKE_PASSWORD SUPABASE_URL SUPABASE_ANON_KEY; do
  [ -n "${!v:-}" ] || missing="${missing}${missing:+, }$v"
done
if [ -n "$missing" ]; then
  echo "::error::smoke-authed: not set: $missing. Add them as secrets of the smoke-authed environment (not repository secrets)."
  exit 1
fi

cd "$(dirname "$0")/.." || exit 1

# Run BOTH, always. An oauth-smoke failure must not hide the AI rung, and the other way round.
node scripts/oauth-smoke.mjs; r1=$?
node scripts/ai-smoke.mjs; r2=$?
exit $(( r1 || r2 ))
