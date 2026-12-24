#!/usr/bin/env bash
# Self-test for detect-secrets.sh. Run: bash gates/detect-secrets.test.sh
# Values are put together at run time, so this file holds no credential-shaped text.
set -uo pipefail
GATE="$(cd "$(dirname "$0")" && pwd)/detect-secrets.sh"
TMP="$(mktemp -d)" && [ -d "$TMP" ] || { echo "detect-secrets self-test: could not make a temp dir" >&2; exit 1; }
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0; n=0
ok() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); printf '  FAIL  %s (wanted exit %s, got %s)\n' "$1" "$2" "$3"; fi; }
scan() { bash "$GATE" --scan "$1" >"$TMP/out" 2>&1; echo $?; }
# %V stands for a made-up value that looks random.
flag()  { n=$((n+1)); printf '%s\n' "$2" >"$TMP/f$n.txt"; ok "flags: $1" 1 "$(scan "$TMP/f$n.txt")"; }
clean() { n=$((n+1)); printf '%s\n' "$2" >"$TMP/f$n.txt"; ok "clean: $1" 0 "$(scan "$TMP/f$n.txt")"; }

hex="$(printf '%s%s%s' a0e9c519d5464330ef25 70e4c546aee22f5f651d ff1732265350e51372dc40b5)"
sha="${hex:0:40}"
rnd="$(printf '%s%s%s' q7Zt2LmX9vRb 4KsW1nYc8HdP 3gJf6TaE5uQo)"
sk="$(printf 'sk-%s-%s' ant-api03 "$rnd")"
gh="$(printf 'ghp_%s' "$rnd")"
aws="$(printf 'AKIA%s' Q7ZT2LMX9VRB4KSW)"
xox="$(printf 'xoxb-%s-%s' 2718281828 "$rnd")"
jwt="$(printf 'eyJ%s.eyJ%s.%s' "$rnd" "$rnd" "$rnd")"

flag 'escaped JSON (the real miss)'      "  -d \"{\\\"content\\\":\$X,\\\"secret\\\":\\\"$hex\\\"}\""
flag 'escaped JSON beside a URL'         "curl https://app.example.com/api -d \"{\\\"secret\\\":\\\"$hex\\\"}\" # commit"
flag 'plain JSON'                        "  \"clientSecret\": \"$rnd\","
flag 'bare hex under a neutral name'     "WEBHOOK=$hex"
flag 'env assignment'                    "SOME_API_KEY=$rnd"
flag 'env assignment with a suffix'      "SECRET_KEY_BASE='$rnd'"
flag 'YAML'                              "password: $rnd"
flag 'second assignment on one line'     "token = getToken(); secret = \"$rnd\""
flag 'sk- key beside a property access'  "const client = new Anthropic.Client({ key: \"$sk\" }); // e.g. for example.com"
flag 'sk- key on a TODO line'            "// TODO move $sk out"
flag 'AWS key beside process.env'        "const k = process.env.AWS ?? \"$aws\";"
flag 'GitHub token'                      "git clone https://$gh@github.com/a/b"
flag 'Slack token'                       "slack.send('$xox')"
flag 'JWT'                               "const anon = '$jwt'"
flag 'Bearer value'                      "curl -H 'Authorization: Bearer $rnd' https://api.example.com"
flag 'private key'                       "$(printf -- '-----BEGIN %s KEY-----' PRIVATE)"
flag 'typed private key'                 "$(printf -- '-----BEGIN RSA %s KEY-----' PRIVATE)"

flag 'hex indented 16 spaces'            "                \"webhook\": \"$hex\","
flag 'hex on a line with void'           "static void init() { sign(\"$hex\"); }"
flag 'hex before the word commit'        "HOOK_URL_PART=$hex   # see the commit message"
flag 'hex in a webhook URL'              "https://hooks.app.io/in/$hex"
flag 'typed TypeScript'                  "const apiKey: string = \"$rnd\";"
flag 'Go assignment'                     "password := \"$rnd\""
flag 'PHP array'                         "'password' => '$rnd',"
flag 'Python bytes'                      "SECRET_KEY = b\"$rnd\""
flag 'dotted token'                      "VAULT_TOKEN=$(printf 'hvs.%s%s' "$rnd" "$rnd")"
flag 'SendGrid key without a name'       "send('$(printf 'SG.%s.%s' "${rnd:0:22}" "$rnd")')"
flag 'Azure client secret'               "AZURE_CLIENT_SECRET=$(printf 'abc8Q~%s' "${rnd:0:34}")"
flag 'Stripe live key'                   "new Stripe('$(printf 'sk_%s_%s' live "$rnd")')"
flag 'Google key'                        "init('$(printf 'AIza%s' "${rnd:0:35}")')"
flag 'password in a database URL'        "DATABASE_URL=postgres://app:$rnd@db.host.io/x"
flag 'PGP private key'                   "$(printf -- '-----BEGIN PGP %s KEY BLOCK-----' PRIVATE)"

flag 'URL password, placeholder user'    "postgres://example_user:$rnd@db.host.io/x"
flag 'hex after another key (JSON)'      "{\"account_id\": \"12345\", \"signing\": \"$hex\"}"
flag 'hex after another key (env)'       "ACCOUNT_ID=12345 SIGNING=$hex"
flag 'short Vault token'                 "VAULT_TOKEN=$(printf 'hvs.%s' "${rnd:0:24}")"

clean 'env references'        'const t = process.env.UPSTASH_REDIS_REST_TOKEN2; const s = import.meta.env.VITE_TOKEN;'
clean 'property chains'       'const confirmToken = args.confirm_token2 as string;'
clean 'constants and calls'   'token: DEFAULT_TOKEN_V2_NAME, secret = generateSecretValue2(32)'
clean 'shell interpolation'   'curl -d "{\"secret\":\"${VALUE_FROM_FILE_NUMBER_1}\"}"'
clean 'secret read from file' 'SECRET="$(cat "$HOME/.config/app/secret")"'
clean 'GitHub secrets'        'ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY_2 }}'
clean 'autocomplete values'   '<input type="password" autoComplete="current-password" />'
clean 'placeholder key'       'api_key: your_anthropic_key_1_here'
clean 'placeholder Slack'     'slack: xoxb-your-bot-token-1'
clean 'placeholder sk-'       'k: sk-ant-xxxxxxxxxxxxxxxxxxxx1'
clean 'token counts'          '// logged with inputTokens=0/outputTokens=0 for this provider'
clean 'Notion link'           "see https://www.notion.so/team/Spec-${hex:0:32}"
clean 'trace and account ids' "$(printf 'traceId: "%s"\naccount_id = "%s"' "${hex:0:32}" "${hex:0:32}")"
clean 'local database URL'    'postgres://postgres:postgres@localhost:5432/app and postgres://user:my_password_1@host/db'
clean 'pinned actions'        "- uses: actions/checkout@$sha # v5.1.0"
clean 'commit and integrity'  "$(printf 'Fixed in commit %s.\nintegrity sha512-%s==' "$sha" "$rnd$rnd")"
clean 'uuid'                  'const uuid = "550e8400e29b41d4a716446655440000";'
clean 'words that end in sk'  'see task-force-2026-long-branch-name and desk-booking-app-v2-final-copy'
clean 'accepted on its line'  "fixture = '$hex' # detect-secrets: allow"

# Test files: made-up values are fine, a provider's own shape is not.
printf 'const token = "%s";\n' "$rnd" >"$TMP/a.test.ts"; ok 'dummy value in a test file' 0 "$(scan "$TMP/a.test.ts")"
printf 'const token = "%s";\n' "$gh" >"$TMP/b.test.ts"; ok 'GitHub token in a test file' 1 "$(scan "$TMP/b.test.ts")"

# Odd bytes must not hide a finding, whatever the locale.
{ printf 'k = "%s"\n' "$sk"; head -c 8144 /dev/zero | tr '\0' ' '; printf 'caf\303\251 \351\n'; } >"$TMP/latin.txt"
ok 'non-UTF-8 bytes' 1 "$(LC_ALL=en_GB.UTF-8 scan "$TMP/latin.txt")"
{ printf '\377\376'; printf 'password: %s\n' "$rnd" | sed 's/./&~/g' | tr '~' '\0'; } >"$TMP/utf16.txt"
ok 'UTF-16 text' 1 "$(scan "$TMP/utf16.txt")"

# The allow comment covers its own line only.
printf 'a = "%s" # detect-secrets: allow\nb = "%s"\n' "$hex" "$hex" >"$TMP/two.txt"
ok 'allow covers one line only' 1 "$(scan "$TMP/two.txt")"
{ grep -q 'line 2' "$TMP/out" && ! grep -q 'line 1' "$TMP/out"; }; ok 'names the right line' 0 $?
grep -q "$hex" "$TMP/out"; ok 'never prints the value' 1 $?

# A match at the top of a big file: `printf | grep -q` with pipefail loses these.
filler() { head -c 900000 /dev/zero | tr '\0' 'a' | fold -w 100; }
{ printf 'k = "%s"\n' "$sk"; filler; } >"$TMP/big.txt"
ok 'key at the top of a large file' 1 "$(scan "$TMP/big.txt")"
{ filler; printf '\nk = "%s"\n' "$sk"; } >"$TMP/big2.txt"
ok 'key at the end of a large file' 1 "$(scan "$TMP/big2.txt")"

# A scan that could not run is not a clean scan.
ok 'missing path is an error' 2 "$(scan "$TMP/nope")"
printf 'k = "%s"\n' "$sk" >"$TMP/locked.txt"; chmod 000 "$TMP/locked.txt"
[ -r "$TMP/locked.txt" ] || ok 'unreadable file is an error' 2 "$(scan "$TMP/locked.txt")"
mkdir "$TMP/plain"; ok 'folder outside git is an error' 2 "$(scan "$TMP/plain")"

# A repo: tracked files only, awkward names included, from a folder other than its root.
R="$TMP/repo"; mkdir -p "$R/sub"; git -C "$R" init -q
ok 'repo with no tracked files is an error' 2 "$(scan "$R")"
printf 'fine\n' >"$R/a.txt"; printf 'k = "%s"\n' "$sk" >"$R/untracked.txt"; git -C "$R" add a.txt
ok 'untracked files are left out' 0 "$(scan "$R")"
printf 'k = "%s"\n' "$sk" >"$R/sub/Send to café.wflow"; git -C "$R" add sub
ok 'names with spaces and accents' 1 "$(scan "$R")"
ok 'a folder inside the repo' 1 "$(scan "$R/sub")"

mkdir -p "$TMP/dist"; cp -R "$R" "$TMP/dist/repo"
ok 'a repo kept under a folder called dist' 1 "$(scan "$TMP/dist/repo")"

# Hook mode warns and never blocks.
hook() { printf '{"tool_input":{"file_path":"%s"}}' "$1" | bash "$GATE" 2>"$TMP/err"; }
hook "$TMP/two.txt"; ok 'hook exits 0 on a finding' 0 $?
grep -q WARNING "$TMP/err"; ok 'hook warns' 0 $?
hook "$R/a.txt"; [ ! -s "$TMP/err" ]; ok 'hook is quiet on a clean file' 0 $?

printf 'detect-secrets self-test: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" = 0 ]
