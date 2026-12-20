#!/usr/bin/env bash
# Docs-sync check (zero-cost, no LLM). Fails if code changed without docs.
#
# "Code" = common SOURCE dirs across both ShipIt's own layout (scripts/ agents/ commands/
#   hooks/ gates/) AND app repos (src/ app/ web/ api/ lib/ server/ packages/ components/
#   pages/). The original default only listed ShipIt's own dirs, so on an app repo with code
#   under src/ the gate matched nothing and silently PASSED every PR — a false-confidence
#   no-op (worse than no gate). Set SHIPIT_CODE_RE to tailor it to an unusual layout.
# "Docs" = README.md CLAUDE.md AGENTS.md HISTORY.md docs/
# Test files are not "code" here, even under src/: a change that only adds or edits tests
#   changes no behaviour anyone reads about, so it needs no doc update. Found on 2026-12-19,
#   when a factory spike PR that added one test under src/ failed this gate. A change that
#   touches tests AND code still needs docs, because the code file alone triggers the check.
# Override: put [no-docs] in any commit message in the range when a change genuinely
# needs no doc update (e.g. a bugfix). Then this passes.
#
# Usage:
#   gates/check-docs-sync.sh [base-ref]      # range mode (CI): <base>...HEAD   (default origin/main)
#   gates/check-docs-sync.sh --staged        # local mode: staged changes only
#
# Configurable via env vars:
#   SHIPIT_CODE_RE   — ERE pattern matching "code" files (default: see below)
#   SHIPIT_DOCS_RE   — ERE pattern matching "docs" files (default: see below)
#   SHIPIT_TEST_RE   — ERE pattern for test files, removed from "code" (default: see below;
#                      set it to an empty string to count test files as code again)

set -uo pipefail

CODE_RE="${SHIPIT_CODE_RE:-^(scripts/|agents/|commands/|hooks/|gates/|factory/|src/|app/|web/|api/|lib/|server/|packages/|components/|pages/)}"
DOCS_RE="${SHIPIT_DOCS_RE:-^(README\.md|CLAUDE\.md|AGENTS\.md|HISTORY\.md|docs/)}"
# Default: *.test.* / *.spec.* files, Go *_test.go, Python test_*.py and *_test.py, and
# anything inside __tests__/, __mocks__/ or __snapshots__/.
DEFAULT_TEST_RE='(\.(test|spec)\.[A-Za-z0-9]+$|_test\.(go|py)$|(^|/)test_[^/]*\.py$|(^|/)(__tests__|__mocks__|__snapshots__)/)'
TEST_RE="${SHIPIT_TEST_RE-$DEFAULT_TEST_RE}"

if [ "${1:-}" = "--staged" ]; then
  changed=$(git diff --cached --name-only)
  # Commit message not yet known in pre-commit; [no-docs] override only works in range mode.
  msg="${COMMIT_MSG:-}"
else
  base="${1:-origin/main}"
  changed=$(git diff --name-only "${base}...HEAD" 2>/dev/null)
  msg=$(git log --format='%B' "${base}..HEAD" 2>/dev/null)
fi

code=$(printf '%s\n' "$changed" | grep -E "$CODE_RE" || true)
if [ -n "$TEST_RE" ] && [ -n "$code" ]; then
  code=$(printf '%s\n' "$code" | grep -Ev "$TEST_RE" || true)
fi
docs=$(printf '%s\n' "$changed" | grep -E "$DOCS_RE" || true)
override=$(printf '%s\n' "$msg" | grep -ci '\[no-docs\]' || true)

# Escape hatches ([no-docs], [no-test], [no-smoke], ...) are refused on factory branches
# (factory design D12 / R2): an agent must not be able to switch off the gate that judges it.
# SHIPIT_FACTORY_BRANCH_RE is the pattern (an ERE, default ^factory/). SHIPIT_BRANCH names the
# branch or branches under test when git cannot tell (CI sets it); "(unknown)" counts as factory.
shipit_on_factory_branch() {
  local re="${SHIPIT_FACTORY_BRANCH_RE:-^factory/}" b list
  if [ -n "${SHIPIT_BRANCH:-}" ]; then list="$SHIPIT_BRANCH"
  elif [ -n "${GITHUB_HEAD_REF:-}" ]; then list="$GITHUB_HEAD_REF"
  elif [ -n "${GITHUB_ACTIONS:-}" ] && [ "${GITHUB_REF_TYPE:-}" = branch ]; then list="${GITHUB_REF_NAME:-}"
  else list="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  fi
  for b in $list; do
    [ "$b" = "(unknown)" ] && return 0
    printf '%s\n' "$b" | grep -qE -- "$re" && return 0
  done
  return 1
}
if [ "${override:-0}" -gt 0 ] && shipit_on_factory_branch; then
  echo "::warning::[no-docs] is refused on factory branches; checking docs anyway."
  override=0
fi

if [ -n "$code" ] && [ -z "$docs" ] && [ "${override:-0}" -eq 0 ]; then
  echo "::error::Code changed but no docs were updated."
  echo "Update README.md / CLAUDE.md / AGENTS.md / HISTORY.md / docs/ to match — or add [no-docs] to a commit message if this genuinely needs none."
  echo "Code files changed:"
  printf '%s\n' "$code" | sed 's/^/  - /'
  exit 1
fi

echo "docs-sync OK"
exit 0
