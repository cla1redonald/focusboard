#!/usr/bin/env bash
# no-push-to-main.sh — ShipIt V4 gate, MANDATORY rule #2: never push directly to main.
#
# A PreToolUse(Bash) hook. Reads the hook JSON from stdin, looks at the proposed shell
# command, and BLOCKS (exit 2) if it would push to `main`. Branch first, then PR.
#
# Blocks:
#   git push origin main            (explicit main target)
#   git push -u origin main
#   git push origin HEAD:main       (refspec dst = main)
#   git push origin +main           (force ref)
#   git push origin "main"          (quoted: quotes are stripped before parsing)
#   git push origin HEAD            (HEAD and @ are the current branch: blocked on main)
#   git push origin x:refs/heads/main, x:HEAD   (a destination that resolves to main)
#   git push --all / --mirror       (pushes every branch, main included; also --al, --mi, ...)
#   git push origin :  /  'refs/heads/*'   (matching and glob refspecs can reach main)
#   (git push origin HEAD)  /  cd <main checkout> && git push origin HEAD   (subshells, cd)
#   git push origin $BRANCH         (a run-time ref other than $(git branch --show-current))
#   GIT_DIR=.. / --git-dir / -c push.default=.. / -c alias.x=push   (context the gate can't see)
#   git push  /  git push origin    (BARE push while the current branch IS main)
# Allows:
#   git push origin feature-x       (explicit non-main branch — even from a main checkout)
#   anything that isn't a git push
#
# exit 0 = allow, exit 2 = block.
#
# FAIL-CLOSED, NARROWLY (decided 2026-12): this hook sees EVERY Bash call, so blocking all
# of them when jq is missing would wedge the session. Instead:
#   * jq present            → parse with jq (as before)
#   * jq missing, python3   → parse with python3 (same checks, nothing lost)
#   * neither, or bad JSON  → if the raw input mentions both "git" and "push", BLOCK with an
#                             install hint (cannot prove it is not a push to main);
#                             anything else is allowed, since it cannot be a push.

set -uo pipefail

input="$(cat)"

parsed=0; cmd=""; cwd=""
if command -v jq >/dev/null 2>&1; then
  if cmd="$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null)"; then
    cwd="$(printf '%s' "$input" | jq -r '.cwd // empty' 2>/dev/null)"; parsed=1
  fi
elif command -v python3 >/dev/null 2>&1; then
  # Two lines out: cwd first (never contains a newline in practice), then the command.
  if out="$(printf '%s' "$input" | python3 -c '
import json, sys
d = json.load(sys.stdin)
print(d.get("cwd") or "")
sys.stdout.write(((d.get("tool_input") or {}).get("command") or "") + "\n.")' 2>/dev/null)"; then
    # the trailing "\n." sentinel keeps an empty command from collapsing into the cwd line
    cwd="${out%%$'\n'*}"; cmd="${out#*$'\n'}"; cmd="${cmd%$'\n'.}"; parsed=1
  fi
fi

if [ "$parsed" -eq 0 ]; then
  if printf '%s' "$input" | grep -Eq '\bgit\b' && printf '%s' "$input" | grep -Eq '\bpush\b'; then
    printf '[ShipIt gate: no-push-to-main] BLOCKED: cannot inspect this command (no jq or python3, or unparseable hook input) and it looks like a git push.\n' >&2
    printf 'This gate fails closed for pushes. Install jq (brew install jq) and retry.\n' >&2
    exit 2
  fi
  exit 0
fi
[ -n "$cmd" ] || exit 0

# Must actually be a git push (covers `git -C dir push`, compound `... && git push`).
printf '%s' "$cmd" | grep -Eq '\bgit\b.*\bpush\b' || exit 0

block() {
  printf '[ShipIt gate: no-push-to-main] BLOCKED — %s\n' "$1" >&2
  printf 'MANDATORY rule #2: never push directly to main. Branch, then PR:\n' >&2
  printf '  git switch -c my-branch && git push -u origin my-branch && gh pr create\n' >&2
  exit 2
}

# Normalise the command before reading it. Quotes and backslashes are dropped, so
# `git push origin "main"` and `git push origin 'HEAD:main'` read like their unquoted forms.
# Redirections are dropped, so `git push origin 2>&1` is not mistaken for a refspec.
norm="$(printf '%s' "$cmd" | tr -d "\"'\\\\" \
  | sed -E 's/[0-9]*[<>]&[0-9-]+//g; s/[0-9]*(>>|>|<)[[:space:]]*[^[:space:]]+//g')"
# The run-time names that always mean the current branch read as HEAD. Any OTHER run-time
# value ($VAR, ${x}, $(...), `...`) left in a refspec cannot be read here and is blocked.
cur_re='git (branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref( -q)? --short( -q)? HEAD)'
norm="$(printf '%s' "$norm" | sed -E 's/\$\('"$cur_re"'\)/HEAD/g; s/`'"$cur_re"'`/HEAD/g')"

# 1. Explicit `main` target anywhere in the command (a standalone ref or a refspec dst). The
#    boundary is any character that cannot be part of a ref, so `(git push origin main)` and
#    `{ git push origin main; }` match too. `heads/main` counts: git expands it to refs/heads/main.
if printf '%s' "$norm" | grep -Eq '(^|[^[:alnum:]_./@-])\+?(refs/heads/|heads/)?main([^[:alnum:]_./@-]|$)'; then
  block "the command pushes to main explicitly"
fi

# 2. Read every `git ... push` in the command, refspec by refspec, and resolve each
#    destination the way git does: `HEAD` and `@` are the current branch, a refspec with no
#    `:dst` pushes to the branch of the same name, `refs/heads/X` and `heads/X` are X.
#    Where the answer depends on something this gate cannot see (a run-time ref, a repo
#    redirected with --git-dir / GIT_DIR, a `cd` to a variable, `-c` push settings), it blocks.
current_branch() { # current_branch <dir> → branch, "" outside a repo, "?" if the dir is unknown
  case "$1" in ''|'?'|*'$'*) echo '?'; return ;; esac
  [ -d "$1" ] || { echo '?'; return; }
  git -C "$1" symbolic-ref --short -q HEAD 2>/dev/null \
    || git -C "$1" rev-parse --abbrev-ref HEAD 2>/dev/null || echo ''
}
head_risk() { # head_risk <dirs, one per line> → "main" if HEAD is main in any, "unknown", or ""
  local d b r=""
  while IFS= read -r d; do
    b="$(current_branch "$d")"
    [ "$b" = main ] && { echo main; return; }
    [ "$b" = '?' ] && r=unknown
  done <<DIRS
$1
DIRS
  echo "$r"
}
with_dir() { # with_dir <dirs, one per line> <path> → each dir after `cd <path>`
  local d
  while IFS= read -r d; do
    case "$2" in
      ''|-|*'$'*) echo '?' ;;
      '~'|'~/'*) printf '%s\n' "$HOME${2#\~}" ;;
      /*) printf '%s\n' "$2" ;;
      *) case "$d" in '?') echo '?' ;; *) printf '%s\n' "${d%/}/$2" ;; esac ;;
    esac
  done <<DIRS
$1
DIRS
}
bare_config_risk() { # bare_config_risk <dirs> → 0 if repo config makes a bare push reach main
  local d pd b m
  while IFS= read -r d; do
    [ -d "$d" ] || continue
    pd="$(git -C "$d" config --get push.default 2>/dev/null)"
    [ "$pd" = matching ] && return 0
    git -C "$d" config --get-regexp '^remote\..*\.push$' 2>/dev/null \
      | grep -Eq '\*|[ :+](refs/heads/|heads/)?main$| \+?:$' && return 0
    case "$pd" in upstream|tracking)
      b="$(current_branch "$d")"; m="$(git -C "$d" config --get "branch.$b.merge" 2>/dev/null)"
      [ "${m#refs/heads/}" = main ] && return 0 ;;
    esac
  done <<DIRS
$1
DIRS
  return 1
}

# GIT_DIR / GIT_WORK_TREE point git at a repo this gate does not read.
ctx_env=0
printf '%s' "$norm" | grep -Eq '(^|[^[:alnum:]_])GIT_(DIR|WORK_TREE)=' && ctx_env=1
# A `cd` inside ( ) or { } may not carry over to what follows, so with grouping every
# directory the command visits is a candidate, and HEAD counts as main if it is main in any.
grouped=0; case "$norm" in *'('*|*'{'*) grouped=1 ;; esac
# Other ways to change git config for this one command: --config-env, the GIT_CONFIG*
# variables, or a `git config` write of push / remote.*.push / branch.*.merge / alias /
# include earlier in the same command. Any of them alongside a push is blocked.
cfg_env=0
printf '%s' "$norm" | grep -Eq '(^|[^[:alnum:]_])GIT_CONFIG[A-Z_0-9]*=|--config-env' && cfg_env=1
printf '%s' "$norm" | grep -Eiq '(^|[^[:alnum:]_])git[[:space:]][^;&|]*config[[:space:]][^;&|]*(push\.|remote\.[^[:space:]]*\.push|branch\.[^[:space:]]*\.merge|alias\.|include)' && cfg_env=1
# Brace expansion (`ma{i,}n`, `{a..b}`) makes the shell produce refs this gate never sees.
# Checked per command, before `{ }` become separators below.
if printf '%s\n' "$norm" | tr ';&|' '\n\n\n' \
     | grep -E '(^|[^[:alnum:]_])git([[:space:]].*)?[[:space:]]push([[:space:]]|$)' \
     | grep -Eq '\{[^[:space:]{}]*(,|\.\.)[^[:space:]{}]*\}'; then
  block "a push with brace expansion ({a,b} or {a..b}) cannot be checked; name each branch"
fi

# One segment per simple command: split on ; & | ( ) { } ` and newlines.
segments="$(printf '%s\n' "$norm" | tr ';&|(){}`' '\n\n\n\n\n\n\n\n')"
dirs="${cwd:-.}"
set_dirs() { # set_dirs <new dirs>: replace, or with grouping add to the candidates
  if [ "$grouped" = 1 ]; then dirs="$dirs"$'\n'"$1"; else dirs="$1"; fi
}
alias_runs_push() { # alias_runs_push <dirs> <name> → 0 if alias.<name> mentions push in any
  local d
  while IFS= read -r d; do
    [ -d "$d" ] || continue
    git -C "$d" config --get "alias.$2" 2>/dev/null | grep -Eqi 'push' && return 0
  done <<DIRS
$1
DIRS
  return 1
}
while IFS= read -r seg; do
  [ -n "$seg" ] || continue
  set -f
  # shellcheck disable=SC2086
  set -- $seg
  set +f
  # step over shell keywords, command prefixes and VAR=value assignments
  while [ $# -gt 0 ]; do
    case "$1" in
      then|do|else|elif|if|while|until|'!'|builtin|command|exec|time|nohup|sudo|env|[A-Za-z_]*=*) shift ;;
      *) break ;;
    esac
  done
  [ $# -gt 0 ] || continue
  case "$1" in
    cd|pushd) set_dirs "$(with_dir "$dirs" "${2:-$HOME}")"; continue ;;
    popd)     set_dirs '?'; continue ;;
  esac
  # a cd this parser did not understand (eval cd ..., a cd past other words): dir unknown
  case " $* " in
    *' git '*|*'/git '*) ;;
    *' cd '*|*' pushd '*|*' popd '*) set_dirs '?'; continue ;;
  esac
  # find `git`, step over its global options, then expect `push`
  segdirs="$dirs"; found=0; is_push=0; cfg_push=0; ctx=0; sub=""
  while [ $# -gt 0 ]; do
    case "$1" in git|*/git) found=1; shift; break ;; esac
    shift
  done
  [ "$found" = 1 ] || continue
  while [ $# -gt 0 ]; do
    case "$1" in
      -C) segdirs="$(with_dir "$segdirs" "${2:-}")"; shift; [ $# -gt 0 ] && shift ;;
      -c) case "${2:-}" in *[Pp][Uu][Ss][Hh]*) cfg_push=1 ;; esac; shift; [ $# -gt 0 ] && shift ;;
      --git-dir=*|--work-tree=*) ctx=1; shift ;;
      --git-dir|--work-tree) ctx=1; shift; [ $# -gt 0 ] && shift ;;
      --namespace) shift; [ $# -gt 0 ] && shift ;;
      -*) shift ;;
      push) is_push=1; shift; break ;;
      *) sub="$1"; break ;;                           # some other git subcommand
    esac
  done
  if [ "$cfg_push" = 1 ]; then  # push.default, remote.*.push or an alias to push, set inline
    block "'git -c' with a push setting or alias changes what a push targets; run it without -c"
  fi
  if [ "$is_push" = 0 ] && [ -n "$sub" ] && alias_runs_push "$segdirs" "$sub"; then
    block "'git $sub' is an alias that runs push, which this gate cannot follow; use git push"
  fi
  # config changed in this same command, then a push (or anything that could be an alias)
  if [ "$cfg_env" = 1 ] && { [ "$is_push" = 1 ] || { [ -n "$sub" ] && [ "$sub" != config ]; }; }; then
    block "this command changes git config before a push (--config-env, GIT_CONFIG*, or git config of push/remote/branch/alias/include); run the config change on its own first"
  fi
  [ "$is_push" = 1 ] || continue
  if [ "$ctx" = 1 ] || [ "$ctx_env" = 1 ]; then
    block "a push with --git-dir, --work-tree, GIT_DIR or GIT_WORK_TREE cannot be checked; push from the repo itself"
  fi

  remote_seen=0; explicit_ref=0
  while [ $# -gt 0 ]; do
    tok="$1"; shift
    case "$tok" in
      # git accepts any unambiguous prefix of a long option: --al is --all, --mi is --mirror
      --al*|--m|--mi*|--b|--br*) block "'push $tok' pushes every branch, main included" ;;
      --*=*) continue ;;                              # --repo=x, --force-with-lease=..., ...
      -o|--pu*|--rec*|--ex*) [ $# -gt 0 ] && shift; continue ;;  # options that take a value
      --rep*) remote_seen=1; [ $# -gt 0 ] && shift; continue ;;
      -*) continue ;;                                 # -u, --force, ...
    esac
    if [ "$remote_seen" -eq 0 ]; then remote_seen=1; continue; fi  # first positional = remote
    explicit_ref=1                                    # a positional past the remote = a refspec
    ref="${tok#+}"
    case "$ref" in
      *'$'*) block "refspec '$tok' is built at run time and cannot be checked; name the branch" ;;
      :)     block "the ':' refspec pushes every matching branch, main included" ;;
      *'*'*|*'?'*|*'['*|*']'*) block "refspec '$tok' is a pattern and can match main" ;;
    esac
    dst="$ref"
    case "$ref" in *:*) dst="${ref#*:}"; [ -n "$dst" ] || dst="${ref%%:*}" ;; esac
    case "$dst" in
      HEAD|@)
        case "$ref" in *:*) block "refspec '$tok' pushes to the remote's HEAD, which is main on most remotes" ;; esac
        risk="$(head_risk "$segdirs")"
        [ "$risk" = main ] && block "refspec '$tok': HEAD is main here"
        [ "$risk" = unknown ] && block "refspec '$tok': cannot tell which branch HEAD is (cd to a variable or a missing dir)" ;;
      *)
        d="${dst#refs/heads/}"; d="${d#heads/}"
        [ "$d" = main ] && block "refspec '$tok' resolves to refs/heads/main" ;;
    esac
  done

  # 3. Bare push (no explicit branch/refspec): main if HEAD is main, or if this repo's config
  #    (push.default=matching, a remote.*.push refspec, upstream tracking main) sends it there.
  if [ "$explicit_ref" -eq 0 ]; then
    risk="$(head_risk "$segdirs")"
    [ "$risk" = main ] && block "a bare push from the 'main' branch would push main"
    [ "$risk" = unknown ] && block "a bare push from a directory this gate cannot resolve"
    bare_config_risk "$segdirs" && block "this repo's push config (push.default=matching, remote.*.push, or upstream tracking main) sends a bare push to main"
  fi
done <<EOF
$segments
EOF

exit 0
