#!/usr/bin/env bash
# Tests for `cloud-dev secrets push` with stub op and ssh.
set -euo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../.." && pwd)"
CLI="$REPO_ROOT/home/dot_local/bin/executable_cloud-dev"
TMP_BASE=$(mktemp -d -t cloud-dev-cli-XXXXXX)
trap 'rm -rf "$TMP_BASE"' EXIT
export RESULTS_FILE="$TMP_BASE/results"
: >"$RESULTS_FILE"
# shellcheck source=tests/cloud-dev/lib.sh
. "$TEST_DIR/lib.sh"

SECRET='-----BEGIN KEY-----s3cr3t-value-----END KEY-----'

# setup <dir> <op mode: ok|fail>: op prints $SECRET (or part of it and fails); ssh records argv and stdin.
setup() {
  local d=$1 mode=$2
  mkdir -p "$d/bin"
  cat >"$d/bin/op" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >>"$d/op.argv"
if [ "$mode" = fail ]; then printf 'partial'; exit 1; fi
printf '%s' '$SECRET'
EOF
  cat >"$d/bin/ssh" <<EOF
#!/bin/sh
n=\$(cat "$d/ssh.count" 2>/dev/null || echo 0); echo \$((n + 1)) >"$d/ssh.count"
printf '%s\n' "\$@" >>"$d/ssh.argv"
cat >"$d/ssh.stdin.\$n"
EOF
  chmod +x "$d/bin/op" "$d/bin/ssh"
}
cli() { # dir list_content args...
  local d=$1 list=$2
  shift 2
  printf '%s' "$list" >"$d/list"
  env PATH="$d/bin:$PATH" CLOUD_DEV_SECRETS_LIST="$d/list" bash "$CLI" "$@"
}
count() { cat "$1" 2>/dev/null || echo 0; }

test_push_sends_value_on_stdin_only() {
  local d="$TMP_BASE/ok" out
  setup "$d" ok
  out=$(cli "$d" $'github-app.pem op://Private/cloud-dev-app/key\n# comment\n\ngitconfig op://Private/cloud-dev-app/gitconfig\n' secrets push vm1 2>&1)
  assert_eq 2 "$(count "$d/ssh.count")" "one ssh per item"
  assert_eq "$SECRET" "$(cat "$d/ssh.stdin.0")" "value arrives on ssh stdin"
  assert_not_contains "$(cat "$d/ssh.argv")" "s3cr3t" "value not in ssh argv"
  assert_not_contains "$out" "s3cr3t" "value not printed"
  assert_contains "$(cat "$d/ssh.argv")" "umask 077" "remote write uses umask 077"
  # shellcheck disable=SC2088 # the literal tilde is what the remote shell receives
  assert_contains "$(cat "$d/ssh.argv")" "~/.config/cloud-dev/github-app.pem" "remote path is under ~/.config/cloud-dev"
  assert_contains "$(head -1 "$d/ssh.argv")" "vm1" "ssh goes to the given host"
}

test_bad_name_is_refused_before_sending() {
  local d="$TMP_BASE/bad" status=0
  setup "$d" ok
  cli "$d" $'ok op://a/b/c\n../x op://a/b/c\n' secrets push vm1 >/dev/null 2>&1 || status=$?
  assert_eq 2 "$status" "../x exits 2"
  assert_eq 0 "$(count "$d/ssh.count")" "nothing sent when any line is bad"
  status=0
  cli "$d" $'a;rm op://a/b/c\n' secrets push vm1 >/dev/null 2>&1 || status=$?
  assert_eq 2 "$status" "shell metacharacters exit 2"
  status=0
  cli "$d" $'name not-an-op-ref\n' secrets push vm1 >/dev/null 2>&1 || status=$?
  assert_eq 2 "$status" "a non op:// reference exits 2"
}

test_op_failure_sends_nothing() {
  local d="$TMP_BASE/opfail" status=0 out
  setup "$d" fail
  out=$(cli "$d" $'github-app.pem op://a/b/c\n' secrets push vm1 2>&1) || status=$?
  assert_eq 1 "$status" "op failure exits 1"
  assert_eq 0 "$(count "$d/ssh.count")" "no ssh after op failure"
  assert_not_contains "$out" "partial" "partial value not printed"
}

test_missing_host_is_usage_error() {
  local d="$TMP_BASE/usage" status=0
  setup "$d" ok
  cli "$d" $'a op://a/b/c\n' secrets push >/dev/null 2>&1 || status=$?
  assert_eq 2 "$status" "no host exits 2"
}

for t in $(declare -F | awk '{print $3}' | grep '^test_'); do
  ("$t") </dev/null || record "FAIL $t (test aborted)"
done
failed=$(grep -c '^FAIL' "$RESULTS_FILE" || true)
grep '^FAIL' "$RESULTS_FILE" || true
printf '%d run, %d failed\n' "$(wc -l <"$RESULTS_FILE" | tr -d ' ')" "$failed"
[[ "$failed" -eq 0 ]]
