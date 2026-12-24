#!/usr/bin/env bash
# detect-secrets.sh — secret scanner, used two ways.
#
#   detect-secrets.sh                 PostToolUse hook. Reads the hook JSON on stdin, scans the
#                                     file just written, warns on stderr, always exits 0: the
#                                     write has already happened, so blocking could not undo it.
#
#   detect-secrets.sh --scan [PATH]   Blocking, for CI. Scans one file, or every tracked file
#                                     under a directory (default: here). Exit 0 clean, 1 findings,
#                                     2 the scan could not run (never reported as clean).
#
# Findings name the file, line and kind. The value itself is never printed: CI logs are public
# on a public repo.
#
# Patterns: AWS key ids, private key PEM headers, sk-… keys, GitHub and Slack tokens, JWTs,
# Bearer values, name-and-value shapes (including JSON, and JSON escaped inside a shell string),
# and bare hex of 32+ characters. The last two exist because a 64-hex webhook secret written as
# \"secret\":\"<hex>\" sat on a public default branch for about eight months: the old pattern
# needed the separator straight after the key name, and nothing looked at the value alone.
#
# Whether something is a placeholder is judged on the matched VALUE, never on the rest of its
# line. Judging the line hides real keys that sit next to a URL or the word "example".
#
# A false positive can be accepted with a comment on its line: detect-secrets: allow

set -uo pipefail

HOOK_MAX_BYTES=65536      # hook mode reads the first 64 KB, to stay quick
SCAN_MAX_BYTES=2097152    # scan mode reads the first 2 MB of each file, and says so if it stops there

PLACEHOLDER='example|placeholder|change[_-]?me|dummy|fake|redacted|sample|your[_-]|[_-]here|x{4,}|\.\.\.|0{8,}|1234567890'

NAMES='(api_?key|secret|token|password|passwd|credential|private_?key)'
CODE_VALUE=':(.*\(|[A-Z][A-Z0-9]*(_[A-Z0-9]+)+|\.{0,2}/[a-z._-]+/.*|[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)+)$'
# Looser than every pattern below, so one grep rules out most files.
ANY="AKIA|PRIVATE KEY|sk-|gh[pousr]_|github_pat_|xox[a-z]-|eyJ|Bearer |[0-9a-f]{32}|${NAMES}.*[=:].*[a-z0-9+/=_.-]{16}"

should_skip() { # should_skip <path>: true where a match is noise
  case "/$1" in
    *.png|*.jpg|*.jpeg|*.gif|*.ico|*.webp|*.avif|*.woff|*.woff2|*.ttf|*.otf|*.eot|\
    *.pdf|*.zip|*.gz|*.tgz|*.tar|*.bin|*.exe|*.so|*.dylib|*.wasm|*.mp4|*.mp3|*.wav) return 0 ;;
    # content hashes from end to end
    */package-lock.json|*/npm-shrinkwrap.json|*/pnpm-lock.yaml|*/go.sum|*.lock|*.min.js|*.min.css|*.map) return 0 ;;
    */node_modules/*|*/.git/*|*/dist/*|*/.next/*) return 0 ;;
    # dummy credentials are expected in tests and templates
    *.test.*|*.spec.*|*/__tests__/*|*/fixtures/*|*/__fixtures__/*|*.example|*.sample|*.template) return 0 ;;
  esac
  return 1
}

# Matching reads from a here-string, not a pipe: with pipefail, `printf | grep -q` can report
# "no match" when grep finds one early and printf dies of SIGPIPE.
matches() { grep -nEo -e "$1" <<<"$content"; }     # one "<line>:<match>" per match
real() { grep -Eiv -e "$PLACEHOLDER"; }            # drop placeholder values

report() { # report <kind> <matches>: one line per place, never the value
  local n
  [ -n "$2" ] || return 0
  for n in $(cut -d: -f1 <<<"$2" | sort -nu); do
    case " $allowed " in *" $n "*) continue ;; esac
    printf '  - line %s: %s\n' "$n" "$1"; found=1
  done
}

scan_file() { # scan_file <path> <max-bytes>: prints findings. 0 = findings, 1 = clean, 2 = unreadable
  local path="$1" content allowed found=0 q hits
  should_skip "$path" && return 1
  [ -r "$path" ] || return 2
  LC_ALL=C grep -aEiq -e "$ANY" "$path" || return 1
  # NUL bytes mean binary. bash drops them from variables, so compare sizes instead of grepping.
  [ "$(head -c 8192 "$path" | wc -c)" -eq "$(head -c 8192 "$path" | tr -d '\000' | wc -c)" ] || return 1
  content="$(head -c "$2" "$path")" || return 2
  [ -n "$content" ] || return 1
  allowed="$(grep -nE 'detect-secrets: allow' <<<"$content" | cut -d: -f1 | tr '\n' ' ')"

  report 'AWS access key ID' "$(matches 'AKIA[0-9A-Z]{16}' | real)"
  report 'private key' "$(matches '-----BEGIN ([A-Z]+ )*PRIVATE KEY-----')"
  report 'API key (sk-…)' "$(matches '(^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}' | grep -E 'sk-.*[0-9]' | real)"
  report 'GitHub token' "$(matches '(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50,})' | real)"
  report 'Slack token' "$(matches 'xox[abeoprs]-[A-Za-z0-9-]{10,}' | real)"
  report 'JWT' "$(matches 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' | real)"
  report 'Bearer token' "$(matches 'Bearer [A-Za-z0-9._~+/=-]{20,}' | grep -E 'Bearer .*[0-9]' | real)"

  # name=value, "name": "value", and \"name\":\"value\". A value with no digit, a path, a
  # constant's name, a property chain (args.token2) or a call is code or prose, not a credential.
  # (Assigned first, not inlined: bash 3.2 misreads nested quotes inside "$( … )".)
  q="(\\\\*[\"'\`])?"
  hits=$(grep -nEio -e "${NAMES}[a-z0-9_-]*${q}[[:space:]]*[=:][[:space:]]*${q}[a-z0-9+/=_.-]{16,}\(?" <<<"$content" \
    | sed -E "s/^([0-9]+):[^=:]*[=:][[:space:]]*(\\\\*[\"'\`])?/\1:/" \
    | grep -E ':.*[0-9]' | grep -E ':.*[A-Za-z]' | grep -Ev -e "$CODE_VALUE" | real)
  report 'secret assignment' "$hits"

  # Bare hex, unless it is plainly a hash: 40 characters is a git commit, or the line says so.
  hits=$(grep -nE '[0-9a-fA-F]{32,}' <<<"$content" \
    | grep -Eiv 'sha-?[0-9]|sha[^a-z]|md5|integrity|checksum|digest|etag|commit|revision|blob|oid|fingerprint|hash|uuid|guid' \
    | sed -E 's/(^|[^0-9A-Za-z])[0-9a-f]{40}([^0-9A-Za-z]|$)/\1\2/g' \
    | grep -E '(^|[^0-9A-Za-z])[0-9a-fA-F]{32,}([^0-9A-Za-z]|$)' | grep -E ':.*[a-fA-F]' | grep -Ev '(.)\1{15,}')
  report 'long hex value' "$hits"

  [ "$found" = 1 ]
}

if [ "${1:-}" = "--scan" ]; then
  target="${2:-.}"; hits=0; scanned=0; broken=0
  one() {
    local out rc
    out="$(scan_file "$1" "$SCAN_MAX_BYTES")"; rc=$?
    scanned=$((scanned + 1))
    if [ "$rc" = 2 ]; then printf 'ERROR [detect-secrets]: could not read %s\n' "$1" >&2; broken=1; return; fi
    if [ "$rc" = 0 ]; then printf 'FAIL [detect-secrets]: %s\n%s\n' "$1" "$out" >&2; hits=$((hits + 1)); fi
    if ! should_skip "$1" && [ "$(wc -c <"$1")" -gt "$SCAN_MAX_BYTES" ]; then
      printf 'note [detect-secrets]: only the first 2 MB of %s was scanned\n' "$1" >&2
    fi
  }
  if [ -f "$target" ]; then
    one "$target"
  elif [ -d "$target" ] && git -C "$target" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    # -z: names with spaces or accents would otherwise arrive quoted and be skipped.
    while IFS= read -r -d '' f; do
      f="${target%/}/$f"
      if [ -f "$f" ] && [ ! -L "$f" ]; then one "$f"; fi
    done < <(git -C "$target" ls-files -z)
  else
    printf 'ERROR [detect-secrets]: %s is not a file or a git repo, so nothing was scanned\n' "$target" >&2
    exit 2
  fi
  if [ "$hits" -gt 0 ]; then
    printf '\n%d file(s) flagged. Replace anything real at its source first, then remove it here.\nNot a secret? Add "detect-secrets: allow" in a comment on that line.\n' "$hits" >&2
    exit 1
  fi
  [ "$broken" = 0 ] || exit 2
  [ "$scanned" -gt 0 ] || { printf 'ERROR [detect-secrets]: no tracked files under %s\n' "$target" >&2; exit 2; }
  printf 'detect-secrets: clean (%d files)\n' "$scanned"
  exit 0
fi

# Hook mode. FAIL-OPEN BY DESIGN (decided 2026-12): this is a PostToolUse WARN-only gate, the
# write has already happened and exit 2 could not undo it. Without jq it cannot read the path,
# so it says so on stderr (not silently) and exits 0.
input="$(cat)"
if ! command -v jq >/dev/null 2>&1; then
  printf '[detect-secrets] jq is not installed: secret scanning is OFF for this write (brew install jq).\n' >&2
  exit 0
fi
file_path="$(jq -r '.tool_input.file_path // empty' <<<"$input" 2>/dev/null)" || exit 0
file_path="${file_path/#\~/$HOME}"
{ [ -n "$file_path" ] && [ -f "$file_path" ]; } || exit 0
if out="$(scan_file "$file_path" "$HOOK_MAX_BYTES")"; then
  printf 'WARNING [detect-secrets]: Potential secrets detected in %s\n%s\n' "$file_path" "$out" >&2
  printf 'Review before committing. This is a warning, not a block.\n' >&2
fi
exit 0
