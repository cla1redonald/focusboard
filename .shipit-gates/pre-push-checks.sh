#!/usr/bin/env bash
# pre-push-checks.sh — ShipIt V4 Gate S4: test / typecheck / build
#
# Dual-mode: PreToolUse(Bash) hook OR standalone git pre-push hook.
#
# As a PreToolUse hook:
#   stdin carries a JSON object; we read .tool_input.command and only act
#   when it is a `git push`. Any other command exits 0 immediately.
#
# As a standalone git pre-push hook:
#   invoked with git's "<local ref> <local sha> <remote ref> <remote sha>" lines on
#   stdin (or with no stdin at all); runs the checks. The ref lines say which
#   branches the push touches, which decides whether the override is allowed.
#
# Checks (in order):
#   1. Conflict markers — grep tracked source files for <<<<<<<, =======, >>>>>>>
#   2. Tests          — npm test --run  (CI-safe; vitest-friendly)
#   3. Typecheck      — npm run typecheck
#   4. Build          — npm run build
#
# Each of checks 2-4 is skipped when the corresponding script is absent from
# package.json. If package.json itself is missing the whole test/build section
# is skipped with a warning (never punish a repo with no package.json).
#
# Override:
#   [no-test] in the latest commit message, OR SHIPIT_NO_TEST=1 in the
#   environment, skips checks 2-4.  Conflict-marker check always runs.
#
# Exit codes:  0 = allow / pass,  2 = block with message.

set -uo pipefail

# ---------------------------------------------------------------------------
# 1. Dual-mode dispatch: hook or standalone?
# ---------------------------------------------------------------------------

IS_HOOK=0
COMMAND=""

# Detect PreToolUse mode: stdin available and starts with '{' (JSON)
if [ -t 0 ]; then
  # stdin is a terminal — standalone pre-push invocation
  IS_HOOK=0
else
  # Try to read stdin. A short timeout so a dead pipe doesn't hang forever.
  raw_stdin=""
  if read -r -t 2 first_line 2>/dev/null; then
    raw_stdin="$first_line"
    # Drain any remaining lines (up to a reasonable cap)
    while IFS= read -r -t 1 more_line 2>/dev/null; do
      raw_stdin="${raw_stdin}
${more_line}"
    done
  fi

  # Is this JSON? (starts with '{')
  first_char="${raw_stdin:0:1}"
  if [ "$first_char" = "{" ]; then
    IS_HOOK=1
    # Extract .tool_input.command with jq if available, else grep fallback
    # (no jq is NOT a bypass here: the grep fallback still detects the push, and the
    #  real enforcement path is the git pre-push hook, which needs no JSON at all)
    if command -v jq >/dev/null 2>&1; then
      COMMAND="$(printf '%s' "$raw_stdin" | jq -r '.tool_input.command // empty' 2>/dev/null || true)"
    else
      # Best-effort grep extraction — good enough for push detection
      COMMAND="$(printf '%s' "$raw_stdin" | grep -o '"command"[[:space:]]*:[[:space:]]*"[^"]*"' | head -1 | sed 's/.*: *"//' | sed 's/"//' || true)"
    fi
  fi
  # If stdin was not JSON (empty, git push refs, etc.) treat as standalone
  if [ "$IS_HOOK" = "0" ]; then
    PREPUSH_STDIN="$raw_stdin"
  fi
fi
PREPUSH_STDIN="${PREPUSH_STDIN:-}"

# If we are a PreToolUse hook, only proceed for `git push` commands
if [ "$IS_HOOK" = "1" ]; then
  # git's own options may sit between `git` and `push` (`git -C dir push`, `git -c k=v push`)
  if ! printf '%s' "$COMMAND" | grep -qE '(^|[^[:alnum:]_-])git([[:space:]]+(-[Cc][[:space:]]+[^[:space:]]+|-[-[:alnum:]]+(=[^[:space:]]*)?))*[[:space:]]+push([^[:alnum:]_-]|$)'; then
    exit 0
  fi
fi

# ---------------------------------------------------------------------------
# 2. [no-test] override check
# ---------------------------------------------------------------------------

SKIP_TESTS=0

if [ "${SHIPIT_NO_TEST:-}" = "1" ]; then
  SKIP_TESTS=1
fi

if [ "$SKIP_TESTS" = "0" ] && command -v git >/dev/null 2>&1; then
  last_msg="$(git log -1 --pretty=%B 2>/dev/null || true)"
  if printf '%s' "$last_msg" | grep -qF '[no-test]'; then
    SKIP_TESTS=1
  fi
fi

# Escape hatches ([no-docs], [no-test], [no-smoke], ...) are refused on factory branches
# (factory design D12 / R2): an agent must not be able to switch off the gate that judges it.
# SHIPIT_FACTORY_BRANCH_RE is the pattern (an ERE, default ^factory/). SHIPIT_BRANCH names the
# branch or branches under test when git cannot tell (CI sets it); "(unknown)" counts as factory.
#
# The branches checked are the env list (SHIPIT_BRANCH, else GITHUB_HEAD_REF, else
# GITHUB_REF_NAME on a CI branch event) PLUS every branch the push itself touches, read from
# git's pre-push stdin or parsed from the push command. The checked-out branch is only the
# fallback when neither says anything: `git push origin feature:factory/x` from a feature
# checkout touches a factory branch, and a detached HEAD names no branch at all.
PUSH_REFS=""
push_ref() { PUSH_REFS="${PUSH_REFS}${PUSH_REFS:+ }$1"; }

# The branch HEAD is on in <dir> ("" = here), or (unknown) when detached or unreadable.
shipit_head_branch() {
  local b
  b="$(git ${1:+-C "$1"} symbolic-ref -q --short HEAD 2>/dev/null || true)"
  printf '%s' "${b:-(unknown)}"
}

# A ref as the branch name to test: refs/heads/ dropped, anything that is not a plain name
# (a revision expression, a glob, a variable) is (unknown).
shipit_ref_name() { # <ref> <dir> <dir_known>
  local r="${1#refs/heads/}"
  case "$r" in
    HEAD|@) if [ "$3" = 1 ]; then shipit_head_branch "$2"; else printf '(unknown)'; fi ;;
    ""|*'$'*|*'`'*|*'*'*|*'?'*|*'['*|*'{'*|*'~'*|*'^'*|*'@{'*|*:*|*\\*) printf '(unknown)' ;;
    *) printf '%s' "$r" ;;
  esac
}

shipit_is_sha() { [ "${#1}" -ge 40 ] && [ -z "${1//[0-9a-f]/}" ]; }

# git pre-push mode: one "<local ref> <local sha> <remote ref> <remote sha>" line per ref.
# Git writes the local ref as "HEAD" whenever the push names HEAD, even on a branch.
shipit_refs_from_prepush() {
  local line lref lsha rref rsha extra
  while IFS= read -r line; do
    [ -z "${line//[[:space:]]/}" ] && continue
    lref="" lsha="" rref="" rsha="" extra=""
    read -r lref lsha rref rsha extra <<<"$line"
    if [ -n "$extra" ] || ! shipit_is_sha "$lsha" || ! shipit_is_sha "$rsha"; then push_ref "(unknown)"; continue; fi
    [ "$lref" != "(delete)" ] && push_ref "$(shipit_ref_name "$lref" "" 1)"
    push_ref "$(shipit_ref_name "$rref" "" 1)"
  done <<<"$1"
}

# Is <word> an abbreviation (min <n> chars) of the long option <full>? git accepts unique prefixes.
shipit_abbrev() { [ "${#1}" -ge "$3" ] && [ "${2#"$1"}" != "$2" ]; }

# A bare push (no refspec): the current branch, where its upstream/push config sends it,
# and (unknown) when repo config can make it push other branches.
shipit_bare_push_refs() { # <dir> <dir_known>
  local cur dst
  if [ "$2" != 1 ]; then push_ref "(unknown)"; return; fi
  cur="$(shipit_head_branch "$1")"; push_ref "$cur"
  [ "$cur" = "(unknown)" ] && return
  # where the branch's config sends a bare push (push.default=upstream, or a pushRemote mapping)
  for dst in $(git ${1:+-C "$1"} for-each-ref --format='%(push:remoteref) %(upstream:remoteref)' "refs/heads/$cur" 2>/dev/null) \
             $(git ${1:+-C "$1"} config --get "branch.$cur.merge" 2>/dev/null); do
    push_ref "$(shipit_ref_name "$dst" "$1" 1)"
  done
  if [ "$(git ${1:+-C "$1"} config --get push.default 2>/dev/null)" = matching ] \
     || [ -n "$(git ${1:+-C "$1"} config --get-regexp '^remote\..*\.push$' 2>/dev/null)" ]; then
    push_ref "(unknown)"
  fi
}

# PreToolUse mode: read every `git ... push` in the command, refspec by refspec. Anything the
# parser cannot resolve is (unknown). This is the early warning; git's own pre-push hook (above)
# sees the real refs when the push runs (unless the push says --no-verify, which is (unknown)).
#
# HEAD and a bare push are read from the repo as it is NOW, before the command runs. So once an
# earlier part of the command could have moved HEAD or changed config (`git checkout factory/x
# && git push origin HEAD`), they are (unknown). Only these leave the repo's branch state alone,
# and only when they write nothing through a redirect or tee (that check is in the loop below):
shipit_readonly_cmd() { # <command word> <git subcommand or "">
  case "$1" in
    echo|printf|true|false|test|\[|pwd|ls|cat|:) return 0 ;;
    git|*/git) case "$2" in status|add|commit|log|diff|show|fetch|rev-parse|ls-files|grep|shortlog|describe|push) return 0 ;; esac ;;
  esac
  return 1
}
# A word `git` (or .../git) followed later by a word `push`: a push this parser cannot read
# (eval, xargs, sh -c, a wrapper it does not know).
shipit_hidden_push() {
  local w seen_git=0
  for w in "$@"; do
    case "$w" in git|*/git) seen_git=1 ;; push) [ "$seen_git" = 1 ] && return 0 ;; esac
  done
  return 1
}
shipit_refs_from_command() {
  local cmd="$1" seg i n w dir dir_known state_moved=0 found=0 r src dst pos cmdword sub endopts
  local -a words refspecs
  # Run-time names for the current branch read as HEAD (the forms no-push-to-main.sh accepts).
  cmd="$(printf '%s' "$cmd" | sed -E \
    -e 's/\$\(git (branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref( -q)? --short( -q)? HEAD)\)/HEAD/g' \
    -e 's/`git (branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref( -q)? --short( -q)? HEAD)`/HEAD/g')"
  cmd="${cmd//\"/}"; cmd="${cmd//\'/}"
  # Redirects that write nothing: fd duplication (2>&1, >&-) and /dev/null, stdout, stderr.
  # Every other `>` left in a segment is a write (>, >>, >|, &>, <>, >& <file>).
  cmd="$(printf '%s' "$cmd" | sed -E \
    -e 's/[0-9]*[<>]&([0-9]+|-)([[:space:];|)}]|$)/ \2/g' \
    -e 's#(&>>?|[0-9]*(>>|>\||>))[[:space:]]*/dev/(null|stdout|stderr)([[:space:];&|)}]|$)# \4#g')"
  while IFS= read -r seg; do
    read -ra words <<<"$seg"
    n=${#words[@]}; i=0; dir=""; dir_known=1
    [ "$state_moved" = 1 ] && dir_known=0
    # A write through a redirect or tee can change HEAD or config (`echo ref: ... > .git/HEAD`),
    # whatever the command word is, so it moves state for every LATER segment. dir_known for
    # this segment was read above, before the write.
    case "$seg" in *'>'*) state_moved=1 ;; esac
    for w in ${words[@]+"${words[@]}"}; do case "$w" in tee|*/tee) state_moved=1 ;; esac; done
    # Skip shell keywords, wrappers and VAR=value prefixes in front of the command.
    while [ "$i" -lt "$n" ]; do
      w="${words[$i]}"
      case "$w" in
        then|do|else|!|time|nohup|exec|command|builtin|sudo|env|-*) i=$((i+1)) ;;
        GIT_DIR=*|GIT_DIR+=*|GIT_WORK_TREE=*|GIT_WORK_TREE+=*|GIT_CONFIG*=*|GIT_NAMESPACE=*|GIT_NAMESPACE+=*) dir_known=0; push_ref "(unknown)"; i=$((i+1)) ;;
        [A-Za-z_]*=*) i=$((i+1)) ;;
        *) break ;;
      esac
    done
    [ "$i" -ge "$n" ] && continue
    cmdword="${words[$i]}"
    case "$cmdword" in
      git|*/git) ;;
      *)
        # Not git itself, but mentions push (eval, xargs, sh -c, a script): cannot be read.
        shipit_hidden_push "${words[@]}" && push_ref "(unknown)"
        shipit_readonly_cmd "$cmdword" "" || state_moved=1
        continue ;;
    esac
    i=$((i+1))
    # git's own options before the subcommand.
    while [ "$i" -lt "$n" ]; do
      w="${words[$i]}"
      case "$w" in
        -C) i=$((i+1)); w="${words[$i]:-}"
            case "$w" in
              ""|*'$'*|*'`'*|*'~'*) dir_known=0 ;;
              /*) dir="$w" ;;
              *) dir="${dir:+$dir/}$w" ;;
            esac
            i=$((i+1)) ;;
        -c) i=$((i+1)); w="${words[$i]:-}"
            # git config section and key names are case-insensitive (Push.Default, CORE.HOOKSPATH)
            w="$(printf '%s' "${w%%=*}" | tr '[:upper:]' '[:lower:]')${w#"${w%%=*}"}"
            case "$w" in *push*|*remote*|*branch*|*alias*|*include*|*hook*) push_ref "(unknown)" ;; esac; i=$((i+1)) ;;
        --git-dir*|--work-tree*|--namespace*) dir_known=0; i=$((i+1)) ;;
        --config-env*) push_ref "(unknown)"; i=$((i+1)) ;;
        -*) i=$((i+1)) ;;
        *) break ;;
      esac
    done
    sub="${words[$i]:-}"
    if [ "$sub" != push ]; then
      # A subcommand git does not ship may be an alias; one that mentions push cannot be read.
      case "$sub" in
        status|add|commit|log|diff|show|fetch|rev-parse|ls-files|grep|shortlog|describe|checkout|switch|branch|config|reset|merge|rebase|pull|stash|tag|remote|worktree|restore|cherry-pick|revert|clone|init|rm|mv|notes|submodule|symbolic-ref|update-ref|for-each-ref) ;;
        *) case " ${words[*]:$i} " in *push*) push_ref "(unknown)" ;; esac ;;
      esac
      shipit_readonly_cmd "$cmdword" "$sub" || state_moved=1
      continue
    fi
    found=1; i=$((i+1)); pos=0; refspecs=(); endopts=0
    # A redirect left in the push itself (a write, a here-string): quotes are gone by now, so which
    # words were its operand cannot be told (`git push > "a b" origin` reads as a refspec list).
    case "$seg" in *'<'*|*'>'*) push_ref "(unknown)" ;; esac
    while [ "$i" -lt "$n" ]; do
      w="${words[$i]}"; i=$((i+1))
      if [ "$endopts" = 0 ]; then
        case "$w" in
          --) endopts=1; continue ;;
          -o|--push-option|--repo|--receive-pack|--exec) i=$((i+1)); continue ;;
          --*)
            if shipit_abbrev "$w" --all 4 || shipit_abbrev "$w" --branches 4; then
              if [ "$dir_known" = 1 ]; then
                for r in $(git ${dir:+-C "$dir"} for-each-ref --format='%(refname:short)' refs/heads 2>/dev/null); do push_ref "$r"; done
              else push_ref "(unknown)"; fi
            elif shipit_abbrev "$w" --mirror 4; then push_ref "(unknown)"
            elif shipit_abbrev "$w" --no-verify 6; then push_ref "(unknown)"   # skips git's own pre-push hook
            fi
            continue ;;
          -*) continue ;;
        esac
      fi
      pos=$((pos+1))
      [ "$pos" = 1 ] && continue          # the remote
      refspecs+=("$w")
    done
    if [ "${#refspecs[@]}" = 0 ]; then shipit_bare_push_refs "$dir" "$dir_known"; continue; fi
    for r in "${refspecs[@]}"; do
      r="${r#+}"
      if [ "$r" = ":" ] || [ -z "$r" ]; then push_ref "(unknown)"; continue; fi
      case "$r" in
        *:*) src="${r%%:*}"; dst="${r#*:}"
             [ -n "$src" ] && push_ref "$(shipit_ref_name "$src" "$dir" "$dir_known")"
             case "$dst" in HEAD|@|"") push_ref "(unknown)" ;; *) push_ref "$(shipit_ref_name "$dst" "$dir" "$dir_known")" ;; esac ;;
        *)   push_ref "$(shipit_ref_name "$r" "$dir" "$dir_known")"
             # with no :dst, remote.<name>.push can map it elsewhere, and earlier commands may have set it
             if [ "$dir_known" != 1 ] || [ -n "$(git ${dir:+-C "$dir"} config --get-regexp '^remote\..*\.push$' 2>/dev/null)" ]; then
               push_ref "(unknown)"
             fi ;;
      esac
    done
  done < <(printf '%s\n' "$cmd" | tr ';&|(){}' '\n\n\n\n\n\n\n')
  [ "$found" = 1 ] || push_ref "(unknown)"
}

FACTORY_HIT=""
shipit_on_factory_branch() {
  local re="${SHIPIT_FACTORY_BRANCH_RE:-^factory/}" b list=""
  local -a names
  if [ -n "${SHIPIT_BRANCH:-}" ]; then list="$SHIPIT_BRANCH"
  elif [ -n "${GITHUB_HEAD_REF:-}" ]; then list="$GITHUB_HEAD_REF"
  elif [ -n "${GITHUB_ACTIONS:-}" ] && [ "${GITHUB_REF_TYPE:-}" = branch ]; then list="${GITHUB_REF_NAME:-}"
  fi
  if [ "$IS_HOOK" = 1 ]; then shipit_refs_from_command "$COMMAND"
  elif [ -n "${PREPUSH_STDIN//[[:space:]]/}" ]; then shipit_refs_from_prepush "$PREPUSH_STDIN"
  fi
  list="$list $PUSH_REFS"
  # Outside CI the checked-out branch always counts too: the [no-test] token is read from its
  # latest commit. In CI (detached checkout) it is only the fallback when nothing else names a branch.
  if [ -z "${GITHUB_ACTIONS:-}" ] || [ -z "${list//[[:space:]]/}" ]; then list="$list $(shipit_head_branch "")"; fi
  read -ra names <<<"$list"
  for b in "${names[@]}"; do
    if [ "$b" = "(unknown)" ]; then FACTORY_HIT="$b"; return 0; fi
    # Git resolves short names loosely (`heads/factory/x` and `refs//heads/factory/x` reach
    # refs/heads/factory/x), so the pattern is tried on the name and on every path suffix of it.
    while [[ "$b" == *//* ]]; do b="${b//\/\//\/}"; done
    b="${b#/}"
    while :; do
      if printf '%s\n' "$b" | grep -qE -- "$re"; then FACTORY_HIT="$b"; return 0; fi
      case "$b" in */*) b="${b#*/}" ;; *) break ;; esac
    done
  done
  return 1
}
if [ "$SKIP_TESTS" = "1" ] && shipit_on_factory_branch; then
  printf '[ShipIt Gate S4] [no-test] / SHIPIT_NO_TEST is refused on factory branches (this push touches %s); running checks.\n' "$FACTORY_HIT" >&2
  SKIP_TESTS=0
fi

if [ "$SKIP_TESTS" = "1" ]; then
  printf '[ShipIt Gate S4] [no-test] override active — skipping test/typecheck/build.\n' >&2
fi

# ---------------------------------------------------------------------------
# 3. Check 1: Conflict markers in tracked source files
# ---------------------------------------------------------------------------

ERRORS=""

add_error() {
  if [ -z "$ERRORS" ]; then
    ERRORS="$1"
  else
    ERRORS="${ERRORS}

$1"
  fi
}

# Search common source directories; skip binary/generated paths
if command -v git >/dev/null 2>&1; then
  # Use git-aware search: only tracked files, no node_modules/.next/dist
  conflict_hits="$(git grep -n -E '^(<{7}|={7}|>{7})' \
    -- ':!node_modules' ':!.next' ':!dist' ':!build' ':!.git' \
    2>/dev/null || true)"
else
  # Fallback: filesystem grep across known source dirs
  conflict_hits="$(grep -rn \
    -e '^<<<<<<<' -e '^=======' -e '^>>>>>>>' \
    src/ app/ components/ lib/ pages/ 2>/dev/null || true)"
fi

if [ -n "$conflict_hits" ]; then
  add_error "Conflict markers found in source files:
${conflict_hits}"
fi

# ---------------------------------------------------------------------------
# 4. Checks 2-4: test / typecheck / build  (skip if [no-test])
# ---------------------------------------------------------------------------

if [ "$SKIP_TESTS" = "0" ]; then

  # Helper: does a script exist in package.json?
  has_script() {
    local script_name="$1"
    if command -v jq >/dev/null 2>&1; then
      jq -e --arg s "$script_name" '.scripts[$s] != null' package.json >/dev/null 2>&1
    else
      # grep fallback
      grep -qE "\"${script_name}\"[[:space:]]*:" package.json 2>/dev/null
    fi
  }

  if [ ! -f package.json ]; then
    printf '[ShipIt Gate S4] No package.json found — skipping test/typecheck/build checks.\n' >&2
  else
    # Check 2: Tests
    if has_script "test"; then
      printf '[ShipIt Gate S4] Running tests...\n' >&2
      # --run makes vitest non-interactive (CI mode); jest ignores unknown flags
      if ! npm test -- --run 2>&1 | tail -20 >&2; then
        add_error "Tests are failing. Run \`npm test\` locally and fix before pushing."
      fi
    fi

    # Check 3: Typecheck
    if has_script "typecheck"; then
      printf '[ShipIt Gate S4] Running typecheck...\n' >&2
      if ! npm run typecheck 2>&1 | tail -20 >&2; then
        add_error "Type errors found. Run \`npm run typecheck\` locally and fix before pushing."
      fi
    fi

    # Check 4: Build
    if has_script "build"; then
      printf '[ShipIt Gate S4] Running build...\n' >&2
      if ! npm run build 2>&1 | tail -20 >&2; then
        add_error "Build is failing. Run \`npm run build\` locally and fix before pushing."
      fi
    fi
  fi

fi  # end SKIP_TESTS=0 block

# ---------------------------------------------------------------------------
# 5. Result
# ---------------------------------------------------------------------------

if [ -n "$ERRORS" ]; then
  printf '\n[ShipIt Gate S4] Push blocked:\n\n%s\n\n' "$ERRORS" >&2
  exit 2
fi

exit 0
