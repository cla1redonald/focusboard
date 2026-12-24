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
# Patterns: AWS, GitHub, Slack, Stripe, Google and SendGrid keys, sk-… keys, private key blocks,
# passwords inside URLs, JWTs, Bearer values, name-and-value shapes (including JSON, and JSON escaped inside a shell string),
# and bare hex of 32+ characters. The last two exist because a 64-hex webhook secret written as
# \"secret\":\"<hex>\" sat on a public default branch for about eight months: the old pattern
# needed the separator straight after the key name, and nothing looked at the value alone.
#
# Whether something is a placeholder is judged on the matched VALUE, never on the rest of its
# line. Judging the line hides real keys that sit next to a URL or the word "example".
#
# A false positive can be accepted with a comment on its line: detect-secrets: allow
# (in JSON, a "_note" field on that line does it).
#
# Limits: test and template files, and binary files, are checked only for the shapes that belong
# to one provider. Not seen at all: values with no digit, 40-character hex under a neutral name
# (a git commit looks the same), XML elements, {"name": …, "value": …} pairs, and
# `process.env.X || "literal"`. Lockfiles and vendored folders are skipped.

set -uo pipefail
export LC_ALL=C   # bytes, not characters: in a UTF-8 locale macOS tools stop at the first odd byte

HOOK_MAX_BYTES=65536   # hook mode reads the first 64 KB, to stay quick; a scan reads everything

PLACEHOLDER='example|placeholder|change[_-]?me|dummy|fake|redacted|sample|your[_-]|[_-]here|x{4,}|\.\.\.|0{8,}|1234567890'

NAMES='(api_?key|secret|token|password|passwd|credential|private_?key)'
SEP='(:[[:space:]]*[A-Za-z]+[[:space:]]*=|:=|=>|[=:])[[:space:]]*b?'   # also `x: string =`, Go :=, PHP =>, b"…"
QUOTE="(\\\\*[\"'\`])?"
VALUE='[A-Za-z0-9+/=_.~-]'
SEGMENT='[A-Za-z_][A-Za-z0-9_]{0,31}'   # longer than this in a dotted value is a token (SendGrid, Vault), not code
CODE_VALUE=":(.*\\(|[A-Z][A-Z0-9]*(_[A-Z0-9]+)+|\\.{0,2}/[a-z._-]+/.*|${SEGMENT}(\\.(${SEGMENT}|[A-Z][A-Z0-9_]*))+|[0-9A-Za-z]{1,12}/[A-Za-z]+=[0-9A-Za-z]{1,12})\$"
# Looser than every pattern below, so one grep rules out most files.
ANY="AKIA|PRIVATE KEY|sk-|[sr]k_live_|AIza|SG\\.|hv[sbr]\\.|gh[pousr]_|github_pat_|xox[a-z]-|eyJ|Bearer |://[^/]*:[^/]*@|[0-9a-f]{32}|${NAMES}.*[=:].*${VALUE}{16}"

should_skip() { # should_skip <path>: true for content that is hashes or other people's code
  case "/$1" in
    */package-lock.json|*/npm-shrinkwrap.json|*/pnpm-lock.yaml|*/go.sum|*.lock|*.min.js|*.min.css|*.map) return 0 ;;
    */node_modules/*|*/.git/*|*/dist/*|*/.next/*) return 0 ;;
  esac
  return 1
}
is_test() { # dummy credentials are expected here, so only provider shapes count
  case "/$1" in *.test.*|*.spec.*|*/__tests__/*|*/fixtures/*|*/__fixtures__/*|*.example|*.sample|*.template) return 0 ;; esac
  return 1
}

# Matching reads from a here-string, not a pipe: with pipefail, `printf | grep -q` can report
# "no match" when grep finds one early and printf dies of SIGPIPE.
matches() { grep -naEo -e "$1" <<<"$content"; }     # one "<line>:<match>" per match
real() { grep -Eiv -e "$PLACEHOLDER"; }            # drop placeholder values

report() { # report <kind> <matches>: one line per place, never the value
  local n
  [ -n "$2" ] || return 0
  for n in $(cut -d: -f1 <<<"$2" | sort -nu); do
    case " $allowed " in *" $n "*) continue ;; esac
    printf '  - line %s: %s\n' "$n" "$1"; found=1
  done
}

# Bare hex of 32+ characters that nothing just before it calls a hash or a public id.
# awk without {n,}: older mawk does not know it.
hex_lines() {
  sed -E 's#https?://([a-z0-9-]+[.])*(notion[.]so|notion[.]site|gist[.]github[.]com|arcgis[.]com)/[^[:space:]"<>)]*##g' <<<"$content" | awk '
    function run(t,  i, n) { n = 1
      for (i = 2; i <= length(t); i++) { n = (substr(t, i, 1) == substr(t, i-1, 1)) ? n + 1 : 1; if (n > 15) return 1 }
      return 0 }
    { rest = $0; seen = ""
      while (match(rest, /[0-9A-Za-z]+/)) {
        word = substr(rest, RSTART, RLENGTH); seen = seen substr(rest, 1, RSTART - 1)
        rest = substr(rest, RSTART + RLENGTH)   # before the match() calls below, which reset RSTART
        before = tolower(substr(seen, length(seen) > 40 ? length(seen) - 39 : 1))
        # Only the key this value belongs to counts, not an earlier one on the line.
        if (match(before, /[,;&][ \t]*["\047\\]*[a-z0-9_.-]+["\047\\]*[ \t]*[:=][ \t]*["\047\\]*$/) ||
            match(before, /[ \t][a-z0-9_.-]+=["\047\\]*$/)) before = substr(before, RSTART)
        if (length(word) >= 32 && length(word) != 40 && word !~ /[^0-9A-Fa-f]/ && word ~ /[A-Fa-f]/ && !run(word) &&
            before !~ /sha-?[0-9]|md5|integrity|checksum|digest|commit|revision|fingerprint|hash|uuid|guid|trace_?id|account_?id|(^|[^a-z])(sha|etag|blob|oid)[^a-z]/)
          print NR ":hex"
        seen = seen word; seen = substr(seen, length(seen) > 60 ? length(seen) - 59 : 1);
      } }'
}

scan_file() { # scan_file <path> [max-bytes] [name]: prints findings. 0 = findings, 1 = clean, 2 = could not scan
  local path="$1" name="${3:-$1}" content allowed found=0 strict=0 rc hits
  should_skip "$name" && return 1
  [ -r "$path" ] || return 2
  is_test "$name" && strict=1
  case "$(head -c 2 "$path" | od -An -tx1 | tr -d ' \n')" in
    fffe|feff) ;;   # UTF-16 (a Windows redirect writes it): dropping the NULs below leaves plain text
    *) grep -aEiq -e "$ANY" "$path"; rc=$?
       [ "$rc" = 1 ] && return 1
       [ "$rc" = 0 ] || return 2
       [ "$(head -c 8192 "$path" | wc -c)" -eq "$(head -c 8192 "$path" | tr -d '\000' | wc -c)" ] || strict=1 ;;   # binary
  esac
  if [ -n "${2:-}" ]; then content="$(head -c "$2" "$path" | tr -d '\000')"; else content="$(tr -d '\000' <"$path")"; fi || return 2
  [ -n "$content" ] || return 1
  # A here-string needs a temp file. Without one every grep below sees nothing and looks clean.
  grep -q '' <<<"$content" || return 2
  allowed="$(grep -naE 'detect-secrets: allow' <<<"$content" | cut -d: -f1 | tr '\n' ' ')"

  report 'AWS access key ID' "$(matches 'AKIA[0-9A-Z]{16}' | real)"
  report 'private key' "$(matches '-----BEGIN ([A-Z]+ )*PRIVATE KEY( BLOCK)?-----')"
  report 'GitHub token' "$(matches '(gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{50,})' | real)"
  report 'Slack token' "$(matches 'xox[abeoprs]-[0-9]{6,}-[A-Za-z0-9-]{10,}' | real)"
  report 'Stripe live key' "$(matches '[sr]k_live_[A-Za-z0-9]{20,}' | real)"
  report 'Google API key' "$(matches 'AIza[A-Za-z0-9_-]{35}' | real)"
  report 'SendGrid key' "$(matches 'SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}' | real)"
  report 'Vault token' "$(matches 'hv[sbr]\.[A-Za-z0-9_-]{20,}' | grep -E 'hv[sbr]\..*[0-9]' | real)"
  report 'Anthropic key' "$(matches 'sk-ant-[a-z]+[0-9]+-[A-Za-z0-9_-]{20,}' | real)"
  if [ "$strict" = 0 ]; then
    report 'API key (sk-…)' "$(matches '(^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}' | grep -E 'sk-.*[0-9]' | real)"
    report 'Slack token' "$(matches 'xox[abeoprs]-[A-Za-z0-9-]{10,}' | real)"
    report 'JWT' "$(matches 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' | real)"
    report 'Bearer token' "$(matches 'Bearer [A-Za-z0-9._~+/=-]{20,}' | grep -E 'Bearer .*[0-9]' | real)"
    report 'password in a URL' "$(matches '[a-z][a-z0-9+]*://[^:/@[:space:]"]*:[^@/[:space:]"$<{]{12,}@' \
      | sed -E 's#^([0-9]+):[^:]*://[^:]*:(.*)@$#\1:\2#' | grep -Eiv 'password' | real)"

    # name=value, "name": "value", and \"name\":\"value\". A value with no digit, a path, a
    # constant's name, a property chain (args.token2) or a call is code or prose, not a credential.
    # (Assigned first, not inlined: bash 3.2 misreads nested quotes inside "$( … )".)
    hits=$(grep -naEio -e "${NAMES}[a-z0-9_-]*${QUOTE}[[:space:]]*${SEP}${QUOTE}${VALUE}{16,}\(?" <<<"$content" \
      | sed -E "s/^([0-9]+):[^=:]*${SEP}${QUOTE}/\1:/" \
      | grep -E ':.*[0-9]' | grep -E ':.*[A-Za-z]' | grep -Ev -e "$CODE_VALUE" | real)
    report 'secret assignment' "$hits"
    report 'long hex value' "$(hex_lines)"
  fi

  [ "$found" = 1 ]
}

if [ "${1:-}" = "--scan" ]; then
  target="${2:-.}"; hits=0; scanned=0; broken=0
  one() { # one <path> <name>
    local out rc
    out="$(scan_file "$1" '' "$2")"; rc=$?
    scanned=$((scanned + 1))
    if [ "$rc" = 0 ]; then printf 'FAIL [detect-secrets]: %s\n%s\n' "$1" "$out" >&2; hits=$((hits + 1)); fi
    if [ "$rc" = 2 ]; then printf 'ERROR [detect-secrets]: could not scan %s\n' "$1" >&2; broken=1; fi
  }
  if [ -f "$target" ]; then
    one "$target" "$(basename "$target")"
  elif [ -d "$target" ] && git -C "$target" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    # -z: names with spaces or accents would otherwise arrive quoted and be skipped.
    while IFS= read -r -d '' f; do
      if [ -f "$target/$f" ] && [ ! -L "$target/$f" ]; then one "${target%/}/$f" "$f"; fi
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
