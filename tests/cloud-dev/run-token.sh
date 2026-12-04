#!/usr/bin/env bash
# Tests for cloud-dev-gh-token (GitHub App installation token on the cloud VM) and the VM gh wrapper.
set -euo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../.." && pwd)"
HELPER="$REPO_ROOT/home/dot_local/bin/executable_cloud-dev-gh-token"
WRAPPER="$REPO_ROOT/home/dot_local/share/cloud-dev/bin/executable_gh"
TMP_BASE=$(mktemp -d -t cloud-dev-token-XXXXXX)
trap 'rm -rf "$TMP_BASE"' EXIT
export RESULTS_FILE="$TMP_BASE/results"
: >"$RESULTS_FILE"
# shellcheck source=tests/cloud-dev/lib.sh
. "$TEST_DIR/lib.sh"

# One RSA key for every test (generation is the slow part).
openssl genrsa -out "$TMP_BASE/key.pem" 2048 2>/dev/null
openssl rsa -in "$TMP_BASE/key.pem" -pubout -out "$TMP_BASE/pub.pem" 2>/dev/null

# setup <dir>: HOME with config, and a curl stub that records the request headers and answers with a token.
setup() {
  local d=$1
  mkdir -p "$d/home/.config/cloud-dev" "$d/bin"
  printf 'APP_ID=12345\nINSTALLATION_ID=678\n' >"$d/home/.config/cloud-dev/github-app.env"
  install -m 0600 "$TMP_BASE/key.pem" "$d/home/.config/cloud-dev/github-app.pem"
  cat >"$d/bin/curl" <<EOF
#!/usr/bin/env bash
n=\$(cat "$d/curl.count" 2>/dev/null || echo 0); echo \$((n + 1)) >"$d/curl.count"
printf '%s\n' "\$@" >>"$d/curl.argv"
while [ \$# -gt 0 ]; do
  case "\$1" in -H) case "\$2" in @*) cat "\${2#@}" >>"$d/curl.headers" ;; esac; shift 2 ;; *) shift ;; esac
done
exp=\$(date -u -d "@\$(( \$(date +%s) + 3600 ))" +%Y-%m-%dT%H:%M:%SZ)
printf '{"token":"ghs_fresh%s","expires_at":"%s"}' "\$n" "\$exp"
EOF
  chmod +x "$d/bin/curl"
}
helper() { # dir args... (stdin passes through)
  local d=$1
  shift
  env HOME="$d/home" PATH="$d/bin:$PATH" XDG_CONFIG_HOME= XDG_CACHE_HOME= bash "$HELPER" "$@"
}
write_cache() { # dir seconds_left token
  mkdir -p "$1/home/.cache/cloud-dev"
  printf '{"token":"%s","expires_epoch":%d}' "$3" "$(($(date +%s) + $2))" >"$1/home/.cache/cloud-dev/token.json"
  chmod 600 "$1/home/.cache/cloud-dev/token.json"
}
curl_count() { cat "$1/curl.count" 2>/dev/null || echo 0; }

test_key_with_loose_mode_is_refused() {
  local d="$TMP_BASE/mode" status=0 out
  setup "$d"
  chmod 0644 "$d/home/.config/cloud-dev/github-app.pem"
  out=$(helper "$d" token 2>/dev/null) || status=$?
  assert_eq 2 "$status" "0644 key exits 2"
  assert_eq "" "$out" "no token printed"
  assert_eq 0 "$(curl_count "$d")" "no API call with a loose key"
}

test_missing_files_point_to_secrets_push() {
  local d="$TMP_BASE/missing" status=0 err
  setup "$d"
  rm "$d/home/.config/cloud-dev/github-app.pem"
  err=$(helper "$d" token 2>&1 >/dev/null) || status=$?
  assert_eq 3 "$status" "missing key exits 3"
  assert_contains "$err" "cloud-dev secrets push" "message names the fix"
}

test_fresh_cache_is_reused() {
  local d="$TMP_BASE/fresh" out
  setup "$d"
  write_cache "$d" 600 ghs_cached
  out=$(helper "$d" token)
  assert_eq ghs_cached "$out" "cached token printed"
  assert_eq 0 "$(curl_count "$d")" "no API call with 10 minutes left"
}

test_stale_cache_is_refreshed() {
  local d="$TMP_BASE/stale" out mode
  setup "$d"
  write_cache "$d" 240 ghs_old
  out=$(helper "$d" token)
  assert_eq ghs_fresh0 "$out" "new token printed with 4 minutes left"
  assert_eq 1 "$(curl_count "$d")" "one API call"
  mode=$(stat -c '%a' "$d/home/.cache/cloud-dev/token.json")
  assert_eq 600 "$mode" "cache is 0600"
  assert_eq ghs_fresh0 "$(jq -r .token "$d/home/.cache/cloud-dev/token.json")" "cache holds the new token"
}

test_jwt_is_valid_and_not_in_argv() {
  local d="$TMP_BASE/jwt" jwt h p s claims
  setup "$d"
  helper "$d" token >/dev/null
  jwt=$(sed -n 's/^Authorization: Bearer //p' "$d/curl.headers")
  IFS=. read -r h p s <<<"$jwt"
  b64d() { local x=$1; x=${x//-/+}; x=${x//_//}; while ((${#x} % 4)); do x+="="; done; printf '%s' "$x" | openssl base64 -d -A; }
  assert_eq RS256 "$(b64d "$h" | jq -r .alg)" "alg is RS256"
  claims=$(b64d "$p")
  assert_eq 600 "$(jq '.exp - .iat' <<<"$claims")" "exp - iat is 600 seconds"
  assert_eq 12345 "$(jq -r .iss <<<"$claims")" "iss is the App id"
  printf '%s' "$h.$p" >"$d/signed"
  b64d "$s" >"$d/sig"
  if openssl dgst -sha256 -verify "$TMP_BASE/pub.pem" -signature "$d/sig" "$d/signed" >/dev/null 2>&1; then
    record "PASS signature verifies with the App public key"
  else
    record "FAIL signature verifies with the App public key"
  fi
  assert_not_contains "$(cat "$d/curl.argv")" "$h.$p" "JWT not in curl argv"
  assert_contains "$(cat "$d/curl.argv")" "/app/installations/678/access_tokens" "installation endpoint"
}

test_git_credential_answers_only_github() {
  local d="$TMP_BASE/cred" out
  setup "$d"
  write_cache "$d" 600 ghs_cached
  out=$(printf 'protocol=https\nhost=example.com\n\n' | helper "$d" git-credential get)
  assert_eq "" "$out" "no answer for example.com"
  out=$(printf 'protocol=https\nhost=github.com\n\n' | helper "$d" git-credential get)
  assert_eq $'username=x-access-token\npassword=ghs_cached' "$out" "github.com gets the token"
  out=$(printf 'protocol=https\nhost=github.com\n\n' | helper "$d" git-credential store)
  assert_eq "" "$out" "store is a no-op"
}

test_concurrent_refresh_leaves_a_valid_cache() {
  local d="$TMP_BASE/race" a b
  setup "$d"
  write_cache "$d" 60 ghs_old
  helper "$d" token >"$d/a" &
  helper "$d" token >"$d/b" &
  wait
  a=$(cat "$d/a")
  b=$(cat "$d/b")
  assert_contains "$a" ghs_fresh "first caller got a token"
  assert_contains "$b" ghs_fresh "second caller got a token"
  if jq -e .token "$d/home/.cache/cloud-dev/token.json" >/dev/null 2>&1; then
    record "PASS cache parses after concurrent refresh"
  else
    record "FAIL cache parses after concurrent refresh"
  fi
}

test_gh_wrapper_passes_token_in_env() {
  local d="$TMP_BASE/gh" out
  setup "$d"
  write_cache "$d" 600 ghs_cached
  mkdir -p "$d/home/.local/bin" "$d/wrap" "$d/real"
  cp "$HELPER" "$d/home/.local/bin/cloud-dev-gh-token"
  chmod +x "$d/home/.local/bin/cloud-dev-gh-token"
  cp "$WRAPPER" "$d/wrap/gh"
  chmod +x "$d/wrap/gh"
  # shellcheck disable=SC2016 # expanded by the stub, not here
  printf '#!/bin/sh\necho "token=$GH_TOKEN args=$*"\n' >"$d/real/gh"
  chmod +x "$d/real/gh"
  out=$(env -u GH_TOKEN HOME="$d/home" PATH="$d/wrap:$d/real:$d/bin:$PATH" XDG_CONFIG_HOME= XDG_CACHE_HOME= gh api user)
  assert_eq "token=ghs_cached args=api user" "$out" "real gh gets GH_TOKEN and the original args"
  out=$(env HOME="$d/home" GH_TOKEN=mine PATH="$d/wrap:$d/real:$d/bin:$PATH" gh pr list)
  assert_eq "token=mine args=pr list" "$out" "a caller's GH_TOKEN is kept"
}

for t in $(declare -F | awk '{print $3}' | grep '^test_'); do
  ("$t") </dev/null || record "FAIL $t (test aborted)"
done
failed=$(grep -c '^FAIL' "$RESULTS_FILE" || true)
grep '^FAIL' "$RESULTS_FILE" || true
printf '%d run, %d failed\n' "$(wc -l <"$RESULTS_FILE" | tr -d ' ')" "$failed"
[[ "$failed" -eq 0 ]]
