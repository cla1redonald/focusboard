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
#   env -C dir / a cd beside git / a # comment / an alias chain or ! alias / a .git/config edit
#   remote.*.mirror or pushurl set inline or in repo config (a bare push then mirrors)
#   git <alias to push> (even without the word push) / git send-pack / git subtree push
#   git switch|checkout|rebase|branch -M ... && git push origin HEAD   (HEAD changes first)
#   X=$(...) && git push  /  python3 -c ... && git push origin HEAD   (run-time state; push by name)
#   npm test && git push   (a bare or HEAD push beside any command not on the read-only allowlist)
#   git push  /  git push origin    (BARE push while the current branch IS main)
#   git push origin feature-x       (when remote.*.push in config can map it to main, the repo
#                                    is unknown, or the same command sets HOME/PATH or writes config)
# Allows:
#   git push origin feature-x       (explicit non-main branch — even from a main checkout)
#   git push origin feature-x:feature-x   (an explicit destination never follows remote.*.push)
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

# Anything that runs git is read: an alias can push without the word `push` in the command.
# The push-specific checks below run only when the word appears (in either order).
printf '%s' "$cmd" | grep -Eq '\bgit\b' || exit 0
has_push=0
printf '%s' "$cmd" | grep -Eq '\bpush\b' && has_push=1

block() {
  printf '[ShipIt gate: no-push-to-main] BLOCKED — %s\n' "$1" >&2
  printf 'MANDATORY rule #2: never push directly to main. Branch, then PR:\n' >&2
  printf '  git switch -c my-branch && git push -u origin my-branch && gh pr create\n' >&2
  exit 2
}

# Normalise the command before reading it. Redirections are read first, on the raw command,
# because quotes decide where an operand ends: with quotes dropped first, `<<< "x echo" sh` left
# `echo sh` behind and `> "a b" origin` left `b origin`. A plain operand (no quote, backslash, `$`,
# backtick, `<` or `>`, ending where a word ends) is dropped with its operator. Any other operand
# keeps its words and only the operator is replaced, by __SHIPIT_WRITEQ__ or __SHIPIT_READQ__: the
# gate cannot tell which words belong to the operand, so a segment with one is never vouched for
# and a push carrying one is blocked. An input redirect, here-string or heredoc (<, <<, <<-, <<<)
# with a plain operand leaves __SHIPIT_READ__, and a segment with it never reads `git` as an
# argument of the word before it. A redirect that writes a file (>, >>, >|, &>, &>>, <>, >& <file>)
# leaves __SHIPIT_WRITE__, so the allowlist below knows that segment wrote something: a git dir
# need not be named .git (a `gitdir:` pointer can send it anywhere), so the target name proves
# nothing. fd duplication (2>&1, >&-) and /dev/null, /dev/stdout, /dev/stderr write nothing and are
# dropped. Then quotes and backslashes are dropped, so `git push origin "main"` and
# `git push origin 'HEAD:main'` read like their unquoted forms. An escaped `\\`, `\<` or `\>` is a
# literal character in its word, not a redirect, so each is set aside as a placeholder word (the
# escaped backslash first, which leaves the next `<` or `>` a real operator) and put back once
# redirects are read. A placeholder is a word, so `<\\ sh` reads the backslash as the operand.
rop="[^[:space:];&|(){}<>\$\`\"'\\\\]+"   # a plain redirect operand
rend='([[:space:];&|(){}]|$)'              # where a word ends
norm="$(printf '%s' "$cmd" | sed -E \
    -e 's/\\\\/__SHIPIT_BS__/g' -e 's/\\</__SHIPIT_LT__/g' -e 's/\\>/__SHIPIT_GT__/g' \
    -e 's/[0-9]*[<>]&([0-9]+|-)([[:space:];&|(){}]|$)/ \2/g' \
    -e 's#(&>>?|[0-9]*(>>|>\||>))[[:space:]]*/dev/(null|stdout|stderr)([[:space:];&|(){}]|$)# \4#g' \
    -e "s/(&>>?|[0-9]*(>>|>\\||<>|>&|>))[[:space:]]*${rop}${rend}/ __SHIPIT_WRITE__ \\3/g" \
    -e 's/(&>>?|[0-9]*(>>|>\||<>|>&|>))/ __SHIPIT_WRITEQ__ /g' \
    -e "s/[0-9]*(<<<|<<-?|<)[[:space:]]*${rop}${rend}/ __SHIPIT_READ__ \\2/g" \
    -e 's/[0-9]*(<<<|<<-?|<)/ __SHIPIT_READQ__ /g' \
    -e 's/__SHIPIT_BS__//g' -e 's/__SHIPIT_LT__/</g' -e 's/__SHIPIT_GT__/>/g' \
  | tr -d "\"'\\\\")"
# The run-time names that always mean the current branch read as HEAD. Any OTHER run-time
# value ($VAR, ${x}, $(...), `...`) left in a refspec cannot be read here and is blocked.
cur_re='git (branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref( -q)? --short( -q)? HEAD)'
norm="$(printf '%s' "$norm" | sed -E 's/\$\('"$cur_re"'\)/HEAD/g; s/`'"$cur_re"'`/HEAD/g')"

# 1. Explicit `main` target anywhere in the command (a standalone ref or a refspec dst). The
#    boundary is any character that cannot be part of a ref, so `(git push origin main)` and
#    `{ git push origin main; }` match too. `heads/main` counts: git expands it to refs/heads/main.
if [ "$has_push" = 1 ] && printf '%s' "$norm" | grep -Eq '(^|[^[:alnum:]_./@-])\+?(refs/heads/|heads/)?main([^[:alnum:]_./@-]|$)'; then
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
      # a glob goes wherever the shell expands it (`cd [m]x` lands in mx), not the literal name
      ''|-|*'$'*|*'*'*|*'?'*|*'['*) echo '?' ;;
      '~'|'~/'*) printf '%s\n' "$HOME${2#\~}" ;;
      /*) printf '%s\n' "$2" ;;
      *) case "$d" in '?') echo '?' ;; *) printf '%s\n' "${d%/}/$2" ;; esac ;;
    esac
  done <<DIRS
$1
DIRS
}
# A remote.<name>.push value (read as `remote.<name>.push <value>` lines) that can send a ref to
# main: a glob, the `:` matching refspec, or a destination of main or HEAD (main on most remotes).
map_re='\*|[ :+](refs/heads/|heads/)?main$| \+?:$|:(HEAD|@)$'
bare_config_risk() { # bare_config_risk <dirs> → 0 if repo config makes a bare push reach main
  local d pd b m
  while IFS= read -r d; do
    [ -d "$d" ] || continue
    pd="$(git -C "$d" config --get push.default 2>/dev/null)"
    [ "$pd" = matching ] && return 0
    git -C "$d" config --get-regexp '^remote\..*\.push$' 2>/dev/null \
      | grep -Eq "$map_re" && return 0
    # remote.<name>.mirror=true turns a bare `git push <name>` into a mirror push. git's own
    # boolean parser decides what counts as true; a value it cannot parse counts as risky.
    if git -C "$d" config --get-regexp '^remote\..*\.mirror$' >/dev/null 2>&1; then
      m="$(git -C "$d" config --type=bool --get-regexp '^remote\..*\.mirror$' 2>/dev/null)" || return 0
      printf '%s\n' "$m" | grep -q ' true$' && return 0
    fi
    case "$pd" in upstream|tracking)
      b="$(current_branch "$d")"; m="$(git -C "$d" config --get "branch.$b.merge" 2>/dev/null)"
      [ "${m#refs/heads/}" = main ] && return 0 ;;
    esac
  done <<DIRS
$1
DIRS
  return 1
}
# A refspec with no `:dst` (`git push origin feature-x`) is not always pushed to the same name:
# git maps it through remote.<name>.push, so `refs/heads/feature-x:refs/heads/main` in config sends
# it to main. (HEAD, @, an explicit src:dst and a URL remote do not follow the mapping; git 2.50.)
named_map_risk() { # named_map_risk <config dirs> <head dirs> → "main" if config can map a named ref
  # to main, "unknown", "include" if the command names a file git config includes, or ""
  local d inc p b r="" moved
  while IFS= read -r d; do
    case "$d" in ''|'?'|*'$'*) echo unknown; return ;; esac
    [ -d "$d" ] || { echo unknown; return; }
    # config can depend on the branch or on other config (includeIf "onbranch:..." or
    # "hasconfig:..."): once HEAD may have moved, or anything not vouched for (a `git remote
    # set-url`, a script) runs earlier in the command, what is read now is not what the push reads
    case "$2" in *'?'*) moved=1 ;; *) moved=0 ;; esac
    if [ "$moved" = 1 ] || [ -n "$unsafe_cmd" ]; then
      git -C "$d" config --name-only --get-regexp '^includeif\.(onbranch|hasconfig):' >/dev/null 2>&1 \
        && { echo unknown; return; }
    fi
    # every remote is read, not just the one named: a remote given as a URL or path is not
    # checked against names here, and a wrong guess must not open the gate
    git -C "$d" config --get-regexp '^remote\..*\.push$' 2>/dev/null \
      | grep -Eq "$map_re" && { echo main; return; }
    # a file pulled in by include.path / includeIf.*.path can be written by an earlier part of
    # this command under any name: a command that names one counts as naming git config
    inc="$(git -C "$d" config --get-regexp '^include(if\..*)?\.path$' 2>/dev/null)"
    while IFS= read -r p; do
      p="${p#* }"; b="${p##*/}"
      [ -n "$b" ] || continue
      case "$gitpaths" in *"$b"*) r=include ;; esac   # keep reading: main or unknown elsewhere wins
    done <<INC
$inc
INC
  done <<DIRS
$1
DIRS
  echo "$r"
}

# sets_var <names, an ERE alternation>: does the command assign one of these variables, in any
# syntax the shell accepts? NAME=, NAME+=, NAME[i]=, `export|declare|typeset|readonly|local NAME`
# (also after `=`, as in the nameref `declare -n r=NAME`), `read`/`mapfile NAME`, `printf -v NAME`.
sets_var() {
  printf '%s' "$norm" | grep -Eq \
    "(^|[^[:alnum:]_])($1)(\\[[^]]*\\])?\\+?=|(^|[[:space:];&|(){}])(export|declare|typeset|readonly|local|read|mapfile|readarray|printf[[:space:]]+-v)[[:space:]]([^;&|(){}]*[[:space:]=])?($1)([^[:alnum:]_]|$)|(^|[[:space:];&|(){}])printf[[:space:]]+-v($1)([^[:alnum:]_]|$)"
}
# GIT_DIR / GIT_WORK_TREE point git at a repo this gate does not read.
ctx_env=0
sets_var 'GIT_DIR|GIT_WORK_TREE' && ctx_env=1
# A `cd` inside ( ) or { } may not carry over to what follows, so with grouping every
# directory the command visits is a candidate, and HEAD counts as main if it is main in any.
grouped=0; case "$norm" in *'('*|*'{'*) grouped=1 ;; esac
# A `#` comment hides the rest of its line from the shell but not from this parser, so a
# `cd` the shell never runs could look real. With a comment, treat it like grouping.
printf '%s' "$norm" | grep -Eq '(^|[[:space:];&|(){}])#' && grouped=1
# Other ways to change git config for this one command: --config-env, the GIT_CONFIG*
# variables, or a `git config` write of push / remote.*.push / branch.*.merge / alias /
# include earlier in the same command. Any of them alongside a push is blocked.
cfg_env=0
sets_var 'GIT_CONFIG[A-Z_0-9]*' && cfg_env=1
printf '%s' "$norm" | grep -Eq -- '--config-env' && cfg_env=1
printf '%s' "$norm" | grep -Eiq '(^|[^[:alnum:]_])git[[:space:]][^;&|]*config[[:space:]][^;&|]*(push\.|remote\.[^[:space:]]*\.(push|pushurl|mirror)|branch\.[^[:space:]]*\.merge|alias\.|include)' && cfg_env=1
# GIT_EXEC_PATH and --exec-path=<dir> make git run programs from a directory this gate does not
# read: a git-<name> command, and the remote helper (git-remote-https) that does the push itself.
# Set as a prefix, through env, or by an export earlier in the command, it is blocked outright.
if sets_var GIT_EXEC_PATH || printf '%s' "$norm" | grep -Eq '(^|[[:space:]])--exec-path=' \
   || printf '%s\n' "$norm" | grep -Eq '(^|[[:space:]])--exec-path[[:space:]]+[^[:space:];&|(){}]'; then
  block "GIT_EXEC_PATH or 'git --exec-path=<dir>' makes git run programs this gate cannot read (a git-<name> command, the remote helper that pushes); run git without it"
fi
# Variables that change which config git reads (HOME and XDG_CONFIG_HOME move the global config,
# GIT_CONFIG_NOSYSTEM drops the system one) or which git-<name> program runs (PATH). Prepared in
# an earlier Bash call (`printf '[push]...' > /tmp/h/.gitconfig`), they need only a name here.
# Like the other run-time state below: they block a bare or HEAD push, or a possible alias.
src_env=""
for v in HOME XDG_CONFIG_HOME GIT_CONFIG_NOSYSTEM PATH; do sets_var "$v" && { src_env="$v"; break; }; done
# A git directory or config file named anywhere in the command (an echo >> .git/config, a
# write to .git/HEAD, a cd .git, a cp, a sed -i) may change git state before the push runs.
# Read with quotes and backslashes dropped and `//`, `/./` collapsed, but redirect targets kept.
# It blocks a push whose target depends on that state (bare, HEAD, @) or a possible alias.
cfg_file=0
gitpaths="$(printf '%s' "$cmd" | tr -d "\"'\\\\" | sed -E 's#/+#/#g; s#/\./#/#g; s#/\./#/#g; s#/\./#/#g; s#/+#/#g')"
printf '%s' "$gitpaths" | grep -Eiq '(^|[^[:alnum:]_.-])\.git([^[:alnum:]_.-]|$)|gitconfig|\.config/git([^[:alnum:]_.-]|$)' && cfg_file=1
# A write whose target is a glob (`>| .gi?/HEAD`, `/bin/cp x .g*/HEAD`) may land in the git dir
# under a name this gate cannot read: same treatment as naming a git file. Every output
# redirect counts (>, >>, >|, &>, &>>, <>), and a write tool may be called by path (/bin/cp).
printf '%s' "$gitpaths" | grep -Eq '(>\|?|>>|>&|&>>?|<>)[[:space:]]*[^[:space:];&|>]*[*?[]' && cfg_file=1
printf '%s' "$gitpaths" | grep -Eq '(^|[[:space:];&|({`])([^[:space:];&|]*/)?(cp|mv|ln|install|tee|dd|rsync|truncate|sed[[:space:]]+-i|perl[[:space:]]+-[a-z]*i)[[:space:]][^;&|]*[*?[]' && cfg_file=1
# For a push by name: the same, plus a file called `config` reached by a path or a redirect
# (`>> ../gd/config`), since a git dir need not be named .git. Not the `git config` subcommand.
cfg_named=$cfg_file
printf '%s' "$gitpaths" | grep -Eq '(/|[<>][[:space:]]*)config([^[:alnum:]_.-]|$)' && cfg_named=1
# Anything resolved at run time ($VAR, ${..}, $(..), backticks) or inline interpreter code
# (python3 -c, perl -e, node -e, sh -c, eval) can write git state under a name this gate never
# sees, so a bare or HEAD push in such a command fails closed rather than chase each spelling.
# The current-branch forms that read as HEAD (`$(git branch --show-current)`, ...) do not count.
rt_any=0
printf '%s' "$gitpaths" | sed -E 's/\$\('"$cur_re"'\)//g; s/`'"$cur_re"'`//g' | grep -Eq '[$`]' && rt_any=1
printf '%s' "$gitpaths" | grep -Eq '(^|[[:space:];&|({`])([^[:space:];&|]*/)?(python[0-9.]*|perl|ruby|node|deno|bun|php|osascript|bash|sh|zsh|dash|ksh|fish)[[:space:]]+(-[[:alnum:]]*[ceE]|--eval)|(^|[[:space:];&|({`])eval([[:space:]]|$)' && rt_any=1
# Brace expansion (`ma{i,}n`, `{a..b}`) makes the shell produce refs this gate never sees.
# Checked per command, before `{ }` become separators below.
if printf '%s\n' "$norm" | tr ';&|' '\n\n\n' \
     | grep -E '(^|[^[:alnum:]_])git([[:space:]].*)?[[:space:]]push([[:space:]]|$)' \
     | grep -Eq '\{[^[:space:]{}]*(,|\.\.)[^[:space:]{}]*\}'; then
  block "a push with brace expansion ({a,b} or {a..b}) cannot be checked; name each branch"
fi

# One segment per simple command: split on ; & | ( ) { } ` and newlines.
segments="$(printf '%s\n' "$norm" | tr ';&|(){}`' '\n\n\n\n\n\n\n\n')"
# Two lists of candidate directories. `dirs` is where HEAD is read: a branch switch earlier in
# the command puts '?' in it, since HEAD is no longer what the gate can read now. `cdirs` is
# where config is read: a branch switch leaves it alone (the repo, and its config, is the same).
dirs="${cwd:-.}"; cdirs="$dirs"
set_dirs() { # set_dirs <new dirs> [<new cdirs>]: replace, or with grouping add to the candidates
  local c="${2-$1}"
  if [ "$grouped" = 1 ]; then dirs="$dirs"$'\n'"$1"; cdirs="$cdirs"$'\n'"$c"; else dirs="$1"; cdirs="$c"; fi
}
set_head_unknown() { # a branch switch: HEAD is unknown, the directory is not
  if [ "$grouped" = 1 ]; then dirs="$dirs"$'\n''?'; else dirs='?'; fi
}
# Subcommands git ships. Anything else may be an alias, which can run push under another name.
# send-pack and http-push are left out on purpose: they push, and are blocked below.
git_builtins=" add am annotate apply archive backfill bisect blame branch bugreport bundle cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout-index cherry cherry-pick citool clean clone column commit commit-graph commit-tree config count-objects credential describe diagnose diff diff-files diff-index diff-tree difftool fast-export fast-import fetch fetch-pack filter-branch for-each-ref for-each-repo format-patch fsck gc get-tar-commit-id grep gui hash-object help index-pack init instaweb interpret-trailers lfs log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base merge-file merge-tree mergetool mktag mktree multi-pack-index mv name-rev notes pack-objects pack-refs patch-id prune prune-packed pull push range-diff read-tree rebase reflog refs remote repack replace replay request-pull rerere reset restore rev-list rev-parse revert rm shortlog show show-branch show-index show-ref sparse-checkout stash status stripspace submodule switch symbolic-ref tag unpack-objects update-index update-ref update-server-info var verify-commit verify-pack verify-tag version whatchanged worktree write-tree "
is_builtin() { case "$git_builtins" in *" $1 "*) return 0 ;; esac; return 1; }
alias_runs_push() { # alias_runs_push <dirs> <name> [arg] -> 0 if <name> may run push in any dir
  # "arg": git was an argument to another command (`grep -C 2 git README.md`, `xargs git ...`),
  # so <name> may not be a subcommand at all; only a configured alias counts there. The
  # allowlist of neighbours (below) still covers xargs and the like.
  local d name val w depth strict
  while IFS= read -r d; do
    name="$2"; depth=0; strict=1; [ "${3:-}" = arg ] && strict=0
    while :; do
      case "$name" in send-pack|http-push) return 0 ;; esac
      if is_builtin "$name"; then [ "$name" = push ] && return 0; break; fi
      [ -d "$d" ] || return 0                 # unknown dir: cannot rule out an alias there
      # Not an alias: git then runs a git-<name> program from its exec path or PATH, which can do
      # anything, push included. The gate cannot look this up reliably (the command's PATH comes
      # from the user's shell profile, not this hook's, and a name with a / is a path), and a
      # name with no such program is only an error, so it fails closed.
      if ! val="$(git -C "$d" config --get "alias.$name" 2>/dev/null)"; then
        [ "$strict" = 1 ] && return 0; break
      fi
      strict=1                                # an alias's own subcommand is a real subcommand
      case "$val" in '!'*) return 0 ;; esac   # a shell alias can run anything
      # git splits an alias value like a shell (split_cmdline): `pu"sh"` runs push. Read it
      # with quotes and backslashes dropped, as the command itself is read.
      val="$(printf '%s' "$val" | tr -d "\"'\\\\")"
      case "$val" in '!'*) return 0 ;; esac
      printf '%s' "$val" | grep -Eqi 'push' && return 0
      depth=$((depth + 1)); [ "$depth" -gt 5 ] && return 0
      # follow the chain: the alias's own subcommand, after any global options
      name=""
      set -f
      # shellcheck disable=SC2086
      for w in $val; do
        case "$w" in
          -c|-C|--git-dir*|--work-tree*|--config-env*|--namespace*|--exec-path*) set +f; return 0 ;;
          -*) continue ;;
          *) name="$w"; break ;;
        esac
      done
      set +f
      [ -n "$name" ] || break
    done
  done <<DIRS
$1
DIRS
  return 1
}

# A bare or HEAD push depends on state (the branch, the config) that any other command in the
# same line could change. Listing every way to change it has not worked, so it goes the other
# way: such a push is allowed only when every other command beside it is one this gate can
# vouch for. A push that names its branch does not depend on that state and is unaffected.
# `sort` (-o, --compress-program), `uniq` (an output operand) and `rg` (--pre runs a program)
# can write files or run programs, so they are not on the list.
safe_cmds=" : true false echo printf test [ [[ ]] cd pushd popd pwd ls cat head tail wc grep cut which type date sleep exit set export unset shift fi done esac then do else elif if while until { } "
safe_git=" add commit status diff log show fetch pull stash tag rev-parse ls-files ls-tree blame describe shortlog grep reflog restore rm mv merge cherry-pick revert reset clean show-ref for-each-ref cat-file version help "
long_abbrev() { # long_abbrev <arg> <option name> → 0 if <arg> is --<p> or --<p>=..., <p> a non-empty prefix of the name
  # git accepts any unambiguous prefix of a long option (git grep --op=<pager> is --open-files-in-pager),
  # so every prefix counts; an ambiguous one is an error in git, so blocking it costs nothing.
  case "$1" in --?*) ;; *) return 1 ;; esac
  local p="${1#--}"; p="${p%%=*}"
  [ -n "$p" ] || return 1
  case "$2" in "$p"*) return 0 ;; esac
  return 1
}
git_writes() { # git_writes <subcommand> <args...> → 0 if a safe subcommand's options write a file or run a program
  local sub="$1" a; shift
  for a in "$@"; do
    long_abbrev "$a" output && return 0                      # diff/log/show --output=<file>
    case "$sub" in
      grep) long_abbrev "$a" open-files-in-pager && return 0  # -O<pager> runs a program
            case "$a" in -O*|-[!-]*O*) return 0 ;; esac ;;
      fetch|pull) long_abbrev "$a" upload-pack && return 0 ;; # --upload-pack=<cmd> runs on local transports
    esac
    case "$sub" in
      merge|pull|cherry-pick|revert)                         # -s <name> runs a git-merge-<name> program
        long_abbrev "$a" strategy && return 0
        case "$a" in -[!-]*s*|-s*) return 0 ;; esac ;;
    esac
  done
  return 1
}
# Commands known not to run their arguments as a command: after one of these, `git` is a word
# being searched for, printed or installed, not a command. A fixed list, so anything not on it
# (xargs, find -exec, timeout, a shell, npx, a different case such as Xargs) keeps the strict
# check. Known gap: GNU sed's `e` command can run its argument; accepted, since a search such as
# `sed -n '/git clone/p'` is far more common, and the threat model is accidental pushes.
argonly_cmds="$safe_cmds rg ag ack egrep fgrep sed awk gawk jq yq less more man file stat diff cmp tr brew apt apt-get dnf yum apk port pip pip3 curl wget "
seg_kind() { # seg_kind <words of one segment> → push | safe | <name of a command not vouched for>
  while [ $# -gt 0 ]; do
    case "$1" in
      then|do|else|elif|if|while|until|'!'|builtin|command|time|[A-Za-z_]*=*) shift ;;
      env|sudo|doas|nohup|exec) shift
        while [ $# -gt 0 ]; do case "$1" in -*|[A-Za-z_]*=*) shift ;; *) break ;; esac; done ;;
      *) break ;;
    esac
  done
  [ $# -gt 0 ] || { echo safe; return; }
  case "$1" in
    '#'*) echo safe; return ;;
    printf) case "${2:-}" in -v*) echo "printf -v"; return ;; esac; echo safe; return ;;
    git|*/git)
      shift
      while [ $# -gt 0 ]; do
        case "$1" in
          -C) shift; [ $# -gt 0 ] && shift ;;
          --no-pager|-p|-P|--paginate) shift ;;
          -*) echo "git $1"; return ;;               # -c, --git-dir, --exec-path ...
          *) break ;;
        esac
      done
      [ $# -gt 0 ] || { echo safe; return; }
      case "$1" in push) echo push ;; *)
        case "$safe_git" in
          *" $1 "*) if git_writes "$@"; then echo "git $1 (an option that writes a file or runs a program)"; else echo safe; fi ;;
          *) echo "git $1" ;;
        esac ;;
      esac ;;
    *) case "$safe_cmds" in *" $1 "*) echo safe ;; *) echo "$1" ;; esac ;;
  esac
}
unsafe_cmd=""; unsafe_nongit=""
while IFS= read -r seg; do
  seg="${seg//__SHIPIT_READ__/}"
  [ -n "${seg//[[:space:]]/}" ] || continue
  case "$seg" in
    *__SHIPIT_WRITE__*) k="a redirect that writes a file" ;;  # even behind echo or git log
    *__SHIPIT_WRITEQ__*|*__SHIPIT_READQ__*) k="a redirect with a quoted or escaped operand" ;;
    *) set -f
       # shellcheck disable=SC2086
       k="$(seg_kind $seg)"
       set +f ;;
  esac
  case "$k" in
    push|safe) ;;
    'git '*) [ -n "$unsafe_cmd" ] || unsafe_cmd="$k" ;;
    *) [ -n "$unsafe_cmd" ] || unsafe_cmd="$k"; [ -n "$unsafe_nongit" ] || unsafe_nongit="$k" ;;
  esac
done <<EOF
$segments
EOF

while IFS= read -r seg; do
  seg_q=0; case "$seg" in *__SHIPIT_WRITEQ__*|*__SHIPIT_READQ__*) seg_q=1 ;; esac
  seg="${seg//__SHIPIT_WRITEQ__/}"; seg="${seg//__SHIPIT_WRITE__/}"   # counted above
  seg_reads=0
  case "$seg" in *__SHIPIT_READ*) seg_reads=1; seg="${seg//__SHIPIT_READQ__/}"; seg="${seg//__SHIPIT_READ__/}" ;; esac
  [ -n "${seg//[[:space:]]/}" ] || continue
  set -f
  # shellcheck disable=SC2086
  set -- $seg
  set +f
  # step over shell keywords, command prefixes and VAR=value assignments. env, sudo, doas,
  # nohup and exec run their command in another process, so a cd behind them does not move
  # this shell, and their options (env -C, sudo -D, --chdir, bundles like -iC) may move git.
  wrapped=0
  while [ $# -gt 0 ]; do
    case "$1" in
      env|sudo|doas|nohup|exec) wrapped=1; shift ;;
      then|do|else|elif|if|while|until|'!'|builtin|command|time|[A-Za-z_]*=*) shift ;;
      *) break ;;
    esac
  done
  [ $# -gt 0 ] || continue
  case "$1" in
    cd|pushd)
      if [ "$wrapped" = 1 ]; then set_dirs '?'
      else set_dirs "$(with_dir "$dirs" "${2:-$HOME}")" "$(with_dir "$cdirs" "${2:-$HOME}")"; fi
      continue ;;
    popd)     set_dirs '?'; continue ;;
    gh|*/gh)  # gh pr checkout / gh co switch this repo's branch
      case " $* " in *' checkout '*|*' co '*) set_head_unknown ;; esac
      continue ;;
  esac
  # a cd this parser did not understand (eval cd ..., a cd past other words, a cd in the
  # same command as git): from here on the directory is unknown, this segment included
  case " $* " in
    *' cd '*|*' pushd '*|*' popd '*) set_dirs '?' ;;
  esac
  # find `git`, step over its global options, then expect `push`
  segdirs="$dirs"; segcdirs="$cdirs"; found=0; is_push=0; cfg_push=0; ctx=0; sub=""; gitpos=cmd
  # git is only an argument (`grep -C 2 git README.md`, `rg git notes.md`, `brew install git gh`,
  # `sed -n '/git clone/p' f`) when the command word is on argonly_cmds (above), no wrapper (env,
  # sudo, doas, nohup, exec) comes first, and no redirect operand was dropped from this segment.
  # There only a configured alias counts. Anything else keeps the strict check.
  case "$1" in git|*/git) ;; *)
    if [ "$wrapped" = 0 ] && [ "$seg_reads" = 0 ] && [ "$seg_q" = 0 ]; then
      case "$argonly_cmds" in *" ${1##*/} "*) gitpos=arg ;; esac
    fi ;;
  esac
  while [ $# -gt 0 ]; do
    case "$1" in
      git|*/git) found=1; shift; break ;;
      env|*/env|sudo|*/sudo|doas|*/doas) wrapped=1 ;;
      -*) [ "$wrapped" = 1 ] && { segdirs='?'; segcdirs='?'; } ;;  # any env/sudo option: git may run elsewhere
    esac
    shift
  done
  [ "$found" = 1 ] || continue
  while [ $# -gt 0 ]; do
    case "$1" in
      -C) segdirs="$(with_dir "$segdirs" "${2:-}")"; segcdirs="$(with_dir "$segcdirs" "${2:-}")"
          shift; [ $# -gt 0 ] && shift ;;
      # an inline alias or include can define any subcommand, under a name that never says push
      -c) case "${2:-}" in *[Pp][Uu][Ss][Hh]*|*[Mm][Ii][Rr][Rr][Oo][Rr]*|[Aa][Ll][Ii][Aa][Ss].*|*[Ii][Nn][Cc][Ll][Uu][Dd][Ee]*) cfg_push=1 ;; esac; shift; [ $# -gt 0 ] && shift ;;
      --git-dir=*|--work-tree=*) ctx=1; shift ;;
      --git-dir|--work-tree) ctx=1; shift; [ $# -gt 0 ] && shift ;;
      --namespace) shift; [ $# -gt 0 ] && shift ;;
      -*) shift ;;
      push) is_push=1; shift; break ;;
      *) sub="$1"; break ;;                           # some other git subcommand
    esac
  done
  if [ "$cfg_push" = 1 ]; then  # push.default, remote.*.push or an alias to push, set inline
    block "'git -c' with a push setting, an alias or an include changes what a push targets; run it without -c"
  fi
  if [ "$is_push" = 1 ] && [ "$seg_q" = 1 ]; then  # which words were the redirect operand?
    block "a push with a quoted or escaped redirect operand cannot be read; write the redirect target as a plain word, or drop the redirect"
  fi
  case "$sub" in
    send-pack|http-push) block "'git $sub' pushes refs directly and cannot be checked here; use git push" ;;
    subtree) case " $* " in *' push '*) block "'git subtree push' cannot be checked here; push a branch and open a PR" ;; esac ;;
  esac
  if [ "$is_push" = 0 ] && [ -n "$sub" ] && alias_runs_push "$segdirs" "$sub" "$gitpos"; then
    block "'git $sub' is not a git builtin, so it is an alias that runs push or a git-$sub program that could (or may be, in a directory this gate cannot read); use git push, or run the program directly"
  fi
  # a subcommand that can switch this repo's branch (or rename it): what HEAD is, for the
  # rest of the command, is not what the gate can read now
  if [ "$is_push" = 0 ]; then
    case "$sub" in
      checkout|switch|rebase|bisect|symbolic-ref) set_head_unknown ;;
      branch) case " $* " in *' -m'*|*' -M'*|*' --m'*) set_head_unknown ;; esac ;;
      stash)  case " $* " in *' branch '*) set_head_unknown ;; esac ;;   # `git stash branch <name>` switches to it
    esac
  fi
  # config changed in this same command, then a push (or anything that could be an alias)
  if [ "$cfg_env" = 1 ] && { [ "$is_push" = 1 ] || { [ -n "$sub" ] && ! is_builtin "$sub"; }; }; then
    block "this command changes git config before a push (--config-env, GIT_CONFIG*, or git config of push/remote/branch/alias/include); run the config change on its own first"
  fi
  if [ "$cfg_file" = 1 ] && [ -n "$sub" ] && ! is_builtin "$sub"; then
    block "this command names a git directory or config file and runs 'git $sub', which may be an alias; change the config on its own first"
  fi
  # the same for anything else that could have written the alias first: a run-time path
  # (`>> $G/config`), inline code, or a command this gate cannot vouch for
  # (with git only an argument of a listed command, the unvouched command is usually that very
  # command, `brew install git gh`, and git does not run, so only run-time expansion counts there)
  if [ -n "$sub" ] && ! is_builtin "$sub" && { [ "$rt_any" = 1 ] || { [ "$gitpos" = cmd ] && [ -n "$unsafe_nongit" ]; }; }; then
    block "'git $sub' may be an alias, and this command also runs something that could have just written it ($unsafe_nongit${unsafe_nongit:+, }run-time expansion or inline code); run that on its own first"
  fi
  if [ -n "$sub" ] && ! is_builtin "$sub" && [ -n "$src_env" ]; then
    block "'git $sub' may be an alias or a git-$sub program, and this command sets $src_env, which changes which config or programs git reads; run git without it"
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
        [ "$risk" = unknown ] && block "refspec '$tok': cannot tell which branch HEAD will be (a cd to a variable or missing dir, or a branch switch earlier in the command)"
        [ "$cfg_file" = 1 ] && block "refspec '$tok': this command names a git directory or config file, which can change what HEAD is; run that on its own first"
        [ -n "$src_env" ] && block "refspec '$tok': this command sets $src_env, which changes which git config is read and so what HEAD is; push the branch by name"
        [ "$rt_any" = 1 ] && block "refspec '$tok': this command expands something at run time (\$VAR, \$(...), a backtick) or runs inline code, which can change what HEAD is; push the branch by name"
        [ -n "$unsafe_cmd" ] && block "refspec '$tok': this command also runs '$unsafe_cmd', which could change what HEAD is; push the branch by name, or run that on its own first" ;;
      *)
        d="${dst#refs/heads/}"; d="${d#heads/}"
        [ "$d" = main ] && block "refspec '$tok' resolves to refs/heads/main"
        # no `:dst`: git maps the name through remote.<name>.push, read from config at push time
        case "$ref" in *:*) ;; *)
          fix="push to an explicit destination instead: git push <remote> $ref:$ref"
          risk="$(named_map_risk "$segcdirs" "$segdirs")"
          [ "$risk" = main ] && block "refspec '$tok' has no :dst, and remote.*.push in this repo's config can map it to main (a glob, ':', or a main or HEAD destination); $fix"
          [ "$risk" = unknown ] && block "refspec '$tok' has no :dst, so remote.*.push config decides where it goes, and this gate cannot read that config as the push will (an unknown repo after a cd to a variable or missing dir, env -C or popd, or an includeIf onbranch:/hasconfig: config beside a branch switch or a command it cannot vouch for); $fix"
          [ "$rt_any" = 1 ] && [ -n "$unsafe_cmd" ] && block "refspec '$tok' has no :dst, and this command expands something at run time and also runs '$unsafe_cmd', so it could write git config under a name this gate never sees; $fix"
          [ -n "$src_env" ] && block "refspec '$tok' has no :dst, and this command sets $src_env, which changes which git config (remote.*.push) is read; $fix"
          [ "$risk" = include ] && [ -n "$unsafe_cmd" ] && block "refspec '$tok' has no :dst, and this command names a file that git config includes and also runs '$unsafe_cmd', which could write a remote.*.push mapping into it first; $fix"
          [ "$cfg_named" = 1 ] && [ -n "$unsafe_cmd" ] && block "refspec '$tok' has no :dst, and this command names a git config file and also runs '$unsafe_cmd', which could write a remote.*.push mapping first; $fix"
          ;;
        esac ;;
    esac
  done

  # 3. Bare push (no explicit branch/refspec): main if HEAD is main, or if this repo's config
  #    (push.default=matching, a remote.*.push refspec, upstream tracking main) sends it there.
  if [ "$explicit_ref" -eq 0 ]; then
    risk="$(head_risk "$segdirs")"
    [ "$risk" = main ] && block "a bare push from the 'main' branch would push main"
    [ "$risk" = unknown ] && block "a bare push where this gate cannot tell the branch (an unknown directory, or a branch switch earlier in the command)"
    [ "$cfg_file" = 1 ] && block "a bare push in a command that names a git directory or config file, which can change where it goes; run that on its own first"
    [ -n "$src_env" ] && block "a bare push in a command that sets $src_env, which changes which git config is read and so where it goes; push the branch by name"
    [ "$rt_any" = 1 ] && block "a bare push in a command that expands something at run time (\$VAR, \$(...), a backtick) or runs inline code, which can change where it goes; push the branch by name"
    [ -n "$unsafe_cmd" ] && block "a bare push in a command that also runs '$unsafe_cmd', which could change where it goes; push the branch by name, or run that on its own first"
    bare_config_risk "$segdirs" && block "this repo's push config (push.default=matching, remote.*.push, or upstream tracking main) sends a bare push to main"
  fi
done <<EOF
$segments
EOF

exit 0
