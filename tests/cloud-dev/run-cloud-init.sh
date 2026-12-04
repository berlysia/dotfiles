#!/usr/bin/env bash
# Tests for cloud-dev/cloud-init.yaml (parsed with python3's yaml).
set -euo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../.." && pwd)"
YAML="$REPO_ROOT/cloud-dev/cloud-init.yaml"
TMP_BASE=$(mktemp -d -t cloud-dev-cloud-init-XXXXXX)
trap 'rm -rf "$TMP_BASE"' EXIT
export RESULTS_FILE="$TMP_BASE/results"
: >"$RESULTS_FILE"
# shellcheck source=tests/cloud-dev/lib.sh
. "$TEST_DIR/lib.sh"

q() { # python expression over `d` (the parsed YAML)
  python3 -I -c 'import sys, yaml; d = yaml.safe_load(open(sys.argv[1])); print(eval(sys.argv[2]))' "$YAML" "$1"
}
file_content() { q "next(f['content'] for f in d['write_files'] if f['path'] == '$1')"; }

test_header_and_parse() {
  assert_eq "#cloud-config" "$(head -1 "$YAML")" "starts with #cloud-config"
  assert_eq "True" "$(q "isinstance(d, dict)")" "parses as a mapping"
}

test_marker_and_sshd() {
  assert_eq "1" "$(file_content /etc/cloud-dev)" "writes /etc/cloud-dev"
  assert_contains "$(file_content /etc/ssh/sshd_config.d/10-cloud-dev.conf)" "AllowAgentForwarding no" "sshd refuses agent forwarding"
}

test_firstboot_script() {
  local s
  s=$(file_content /usr/local/sbin/cloud-dev-firstboot)
  assert_contains "$s" "loginctl enable-linger ubuntu" "enables linger for the default user"
  assert_contains "$s" "c9e6a6e71eb5291018e161a8426d7c313cd2e8553c2ca4029511fec2a33bc28c" "pins the arm64 chezmoi checksum"
  assert_contains "$s" "sha256sum -c" "checks the chezmoi tarball"
  assert_contains "$s" "tskey-*)" "joins Tailscale only with a real key"
  assert_not_contains "$s" "chezmoi init" "does not apply dotfiles before secrets are pushed"
}

test_authkey_placeholder_once() {
  assert_eq 1 "$(grep -o '__TAILSCALE_AUTHKEY__' "$YAML" | wc -l | tr -d ' ')" "placeholder appears once"
}

test_no_open_doors() {
  local body
  body=$(cat "$YAML")
  assert_not_contains "$body" "PasswordAuthentication yes" "no password SSH"
  assert_not_contains "$body" "0.0.0.0" "no listen-anywhere rules"
}

for t in $(declare -F | awk '{print $3}' | grep '^test_'); do
  ("$t") </dev/null || record "FAIL $t (test aborted)"
done
failed=$(grep -c '^FAIL' "$RESULTS_FILE" || true)
grep '^FAIL' "$RESULTS_FILE" || true
printf '%d run, %d failed\n' "$(wc -l <"$RESULTS_FILE" | tr -d ' ')" "$failed"
[[ "$failed" -eq 0 ]]
