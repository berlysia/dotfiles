#!/usr/bin/env bash
# Contract tests for home/dot_config/environment.d/zz-dotfiles.conf.tmpl,
# .chezmoiignore exclusion, and run_onchange_after_reload-environment-d.sh.tmpl.
unset BASH_ENV
set -euo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../.." && pwd)"
SRC="$REPO_ROOT/home"
TMP_BASE="$(mktemp -d -t environment-d-test-XXXXXX)"
trap 'rm -rf "$TMP_BASE"' EXIT

RESULTS_FILE="$TMP_BASE/results"
: >"$RESULTS_FILE"
record() { printf '%s\n' "$1" >>"$RESULTS_FILE"; }
assert_eq() {
  if [[ "$1" == "$2" ]]; then record "PASS $3"; else record "FAIL $3 (expected: '$1' / actual: '$2')"; fi
}
assert_contains() {
  case "$1" in *"$2"*) record "PASS $3" ;; *) record "FAIL $3 (missing: '$2')" ;; esac
}
assert_not_contains() {
  case "$1" in *"$2"*) record "FAIL $3 (unexpected: '$2')" ;; *) record "PASS $3" ;; esac
}

managed_for() {
  chezmoi managed --source "$SRC" --destination "$TMP_BASE/dst" --config "$TMP_BASE/chezmoi.toml" \
    --cache "$TMP_BASE/cache" --persistent-state "$TMP_BASE/state.boltdb" --refresh-externals=never \
    --include all --override-data "$1" | LC_ALL=C sort
}

test_managed_targets_by_os_and_vm() {
  local linux_host vm darwin windows
  linux_host=$'\n'"$(managed_for '{"agent_vm":false,"chezmoi":{"os":"linux","kernel":{"osrelease":"6.8.0"}}}') "$'\n'
  vm=$'\n'"$(managed_for '{"agent_vm":true,"chezmoi":{"os":"linux","kernel":{"osrelease":"6.8.0-orbstack"}}}') "$'\n'
  darwin=$'\n'"$(managed_for '{"agent_vm":false,"chezmoi":{"os":"darwin"}}') "$'\n'
  windows=$'\n'"$(managed_for '{"agent_vm":false,"chezmoi":{"os":"windows"}}') "$'\n'

  assert_contains "$linux_host" $'\n.config/environment.d/zz-dotfiles.conf\n' "linux host manages zz-dotfiles.conf"
  assert_contains "$linux_host" $'\n.chezmoiscripts/reload-environment-d.sh\n' "linux host manages reload-environment-d.sh"
  assert_not_contains "$vm" '.config/environment.d' "agent_vm excludes zz-dotfiles.conf"
  assert_not_contains "$vm" 'reload-environment-d.sh' "agent_vm excludes reload-environment-d.sh"
  assert_not_contains "$darwin" '.config/environment.d' "darwin excludes zz-dotfiles.conf"
  assert_not_contains "$darwin" 'reload-environment-d.sh' "darwin excludes reload-environment-d.sh"
  assert_not_contains "$windows" '.config/environment.d' "windows excludes zz-dotfiles.conf"
  assert_not_contains "$windows" 'reload-environment-d.sh' "windows excludes reload-environment-d.sh"
}

test_rendered_conf_contents_and_generator() {
  local test_home="/home/testuser"
  local rendered top4
  rendered=$(chezmoi execute-template --source "$SRC" \
    --override-data "{\"chezmoi\":{\"os\":\"linux\",\"homeDir\":\"$test_home\"}}" \
    <"$SRC/dot_config/environment.d/zz-dotfiles.conf.tmpl")

  assert_not_contains "$rendered" "~" "rendered zz-dotfiles.conf contains no unexpanded tilde"
  assert_contains "$rendered" "BASH_ENV=$test_home/.shell_common/bash_env.sh" "BASH_ENV uses expanded homeDir"
  for forbidden in "EDITOR=" "VISUAL=" "GIT_EDITOR=" "GIT_TERMINAL_PROMPT=" "YOMIYASU_STATE_DIR="; do
    assert_not_contains "$rendered" "$forbidden" "AI variable $forbidden is absent from zz-dotfiles.conf"
  done

  top4=$(printf '%s\n' "$rendered" | sed -n 's/^PATH=//p' | tr ':' '\n' | head -n 4 | paste -sd ':' -)
  assert_eq "$test_home/.local/share/gh-auth/bin:$test_home/.shell_common/safe-chain-fastpath:$test_home/.safe-chain/shims:$test_home/.local/share/mise/shims" \
    "$top4" "zz-dotfiles.conf PATH starts with gh-auth/bin -> fastpath -> shims -> mise/shims"

  local gen="/usr/lib/systemd/user-environment-generators/30-systemd-environment-d-generator"
  if [[ -x "$gen" ]]; then
    local cfg="$TMP_BASE/gen-xdg/environment.d" gen_out gen_path_line gen_path_top4
    mkdir -p "$cfg"
    printf '%s\n' "$rendered" >"$cfg/zz-dotfiles.conf"
    gen_out=$(env -i HOME="$test_home" XDG_CONFIG_HOME="$TMP_BASE/gen-xdg" "$gen")
    assert_contains "$gen_out" "BASH_ENV=$test_home/.shell_common/bash_env.sh" "real systemd generator expands BASH_ENV cleanly"
    assert_contains "$gen_out" "GOPATH=$test_home/go" "real systemd generator expands GOPATH cleanly"
    gen_path_line=$(printf '%s\n' "$gen_out" | sed -n 's/^PATH=//p')
    gen_path_top4=$(printf '%s\n' "$gen_path_line" | tr ':' '\n' | head -n 4 | paste -sd ':' -)
    assert_eq "$test_home/.local/share/gh-auth/bin:$test_home/.shell_common/safe-chain-fastpath:$test_home/.safe-chain/shims:$test_home/.local/share/mise/shims" \
      "$gen_path_top4" "real systemd generator keeps top-4 PATH precedence after /usr/lib/environment.d/*"
    assert_contains "$gen_path_line" "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" "real systemd generator preserves system PATH entries"
    assert_contains "$gen_out" "$test_home/go/bin:$test_home/.local/share/pnpm" "real systemd generator expands \${GOPATH}/bin"
  else
    record "PASS real systemd generator check skipped (not installed on host)"
  fi
}

test_reload_script_behavior() {
  local rendered stub_ok stub_fail log rc
  rendered="$TMP_BASE/reload.sh"
  chezmoi execute-template --source "$SRC" --override-data '{"chezmoi":{"os":"linux"}}' \
    <"$SRC/.chezmoiscripts/run_onchange_after_reload-environment-d.sh.tmpl" >"$rendered"

  # OS-gated on darwin
  assert_eq "" "$(chezmoi execute-template --source "$SRC" --override-data '{"chezmoi":{"os":"darwin"}}' \
    <"$SRC/.chezmoiscripts/run_onchange_after_reload-environment-d.sh.tmpl" | tr -d '[:space:]')" \
    "reload script renders empty on darwin"

  stub_ok="$TMP_BASE/stub-ok"
  stub_fail="$TMP_BASE/stub-fail"
  log="$TMP_BASE/systemctl.log"
  mkdir -p "$stub_ok" "$stub_fail"

  cat >"$stub_ok/systemctl" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >>"$log"
exit 0
EOF
  cat >"$stub_fail/systemctl" <<EOF
#!/bin/sh
printf 'fail:%s\n' "\$*" >>"$log"
exit 1
EOF
  chmod +x "$stub_ok/systemctl" "$stub_fail/systemctl"

  : >"$log"
  rc=0
  PATH="$stub_ok:/usr/bin:/bin" bash "$rendered" 2>"$TMP_BASE/err-ok" || rc=$?
  assert_eq "0" "$rc" "reload script exits 0 when systemctl works"
  assert_eq $'--user show-environment\n--user daemon-reload' "$(cat "$log")" "reload script calls only show-environment and daemon-reload"
  assert_not_contains "$(cat "$log")" "restart" "reload script never calls restart"
  assert_not_contains "$(cat "$log")" "stop" "reload script never calls stop"

  : >"$log"
  rc=0
  PATH="$stub_fail:/usr/bin:/bin" bash "$rendered" 2>"$TMP_BASE/err-fail" || rc=$?
  assert_eq "0" "$rc" "reload script exits 0 even without systemd user instance"
  assert_eq "fail:--user show-environment" "$(cat "$log")" "reload script skips daemon-reload when show-environment fails"
}

test_managed_targets_by_os_and_vm
test_rendered_conf_contents_and_generator
test_reload_script_behavior

cat "$RESULTS_FILE"
failed=$(grep -c '^FAIL' "$RESULTS_FILE" || true)
printf '%d run, %d failed\n' "$(grep -c -E '^(PASS|FAIL)' "$RESULTS_FILE")" "$failed"
[ "$failed" -eq 0 ]
