#!/usr/bin/env bash
unset BASH_ENV
set -euo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../.." && pwd)"
BOOTSTRAP="$REPO_ROOT/agent-vm/bootstrap.sh"
TMP_BASE=$(mktemp -d -t agent-vm-bootstrap-XXXXXX)
trap 'rm -rf "$TMP_BASE"' EXIT
# A fixed PATH (only the two stubs bootstrap.sh actually calls, plus system dirs): a claude/chezmoi
# installed in the developer's own ~/.local/bin or mise shims must not leak into the fake VM, or the
# "claude is missing" cases cannot be exercised. The full tests/agent-vm/stubs/ dir is not used directly:
# it also holds claude/codex stubs (for run.sh / run-shell.sh) that would make `command -v claude` succeed
# here unconditionally and mask the very case this suite tests.
BOOTSTRAP_STUB_DIR="$TMP_BASE/bootstrap-stubs"; mkdir -p "$BOOTSTRAP_STUB_DIR"
ln -s "$TEST_DIR/stubs/curl" "$BOOTSTRAP_STUB_DIR/curl"
ln -s "$TEST_DIR/stubs/chezmoi" "$BOOTSTRAP_STUB_DIR/chezmoi"
ln -s "$TEST_DIR/stubs/dpkg" "$BOOTSTRAP_STUB_DIR/dpkg"
ln -s "$TEST_DIR/stubs/sudo" "$BOOTSTRAP_STUB_DIR/sudo"
ln -s "$TEST_DIR/stubs/apt-get" "$BOOTSTRAP_STUB_DIR/apt-get"
ln -s "$TEST_DIR/stubs/apt-cache" "$BOOTSTRAP_STUB_DIR/apt-cache"
ln -s "$TEST_DIR/stubs/dpkg-deb" "$BOOTSTRAP_STUB_DIR/dpkg-deb"
ln -s "$TEST_DIR/stubs/ldd" "$BOOTSTRAP_STUB_DIR/ldd"
# The codex filter and self-check need a real chezmoi (execute-template); resolve it before PATH is narrowed.
REAL_CHEZMOI=$(command -v chezmoi) || { echo "run-bootstrap.sh needs chezmoi on PATH" >&2; exit 1; }
# A PATH that already holds the stubs would resolve to the stub itself, and its exec would loop.
case "$REAL_CHEZMOI" in "$TEST_DIR"/stubs/*) echo "run-bootstrap.sh needs a real chezmoi, not the test stub" >&2; exit 1 ;; esac
export REAL_CHEZMOI
export PATH="$BOOTSTRAP_STUB_DIR:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" RESULTS_FILE="$TMP_BASE/results"
: >"$RESULTS_FILE"
# shellcheck source=tests/agent-vm/lib.sh
. "$TEST_DIR/lib.sh"

setup_vm_env() { # fake VM layout under TMP_ROOT; secrets dir on tmpfs (/dev/shm on Linux CI)
  export HOME="$TMP_ROOT/home" AGENT_VM_MARKER="$TMP_ROOT/etc-agent-vm"
  export AGENT_VM_OUTBOX_ROOT="$TMP_ROOT/outbox" AGENT_VM_SECRETS_DIR=/dev/shm
  # A path that does not exist: no test depends on a real /opt/agent-vm/browsers; tests with the mount override this.
  export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/no-browsers"
  mkdir -p "$HOME" "$AGENT_VM_OUTBOX_ROOT"; printf '1\n' >"$AGENT_VM_MARKER"
  SRC="$TMP_ROOT/src"; mkdir -p "$SRC/home" "$SRC/node_modules/x"
  printf 'home\n' >"$SRC/.chezmoiroot"; printf 'a\n' >"$SRC/home/dot_a"; printf 'junk\n' >"$SRC/node_modules/x/f"
  mkdir -p "$TMP_ROOT/bin"; printf '#!/bin/sh\nexit 0\n' >"$TMP_ROOT/bin/claude"; chmod +x "$TMP_ROOT/bin/claude"
  export PATH="$TMP_ROOT/bin:$PATH"
  # Every VM tool present by default; tests remove the one they exercise.
  mkdir -p "$HOME/.local/bin"
  local tool
  printf '#!/bin/sh\nexit 0\n' >"$HOME/.local/bin/mise"; chmod +x "$HOME/.local/bin/mise"
  for tool in starship bat fd; do printf '#!/bin/sh\nexit 0\n' >"$TMP_ROOT/bin/$tool"; chmod +x "$TMP_ROOT/bin/$tool"; done
}

test_unknown_contract_exits_3_with_guidance() {
  setup_vm_env
  local status=0 err; err=$(bash "$BOOTSTRAP" 2 v1:h "$SRC" 2>&1) || status=$?
  assert_eq 3 "$status" "contract mismatch exits 3"
  assert_contains "$err" "chezmoi apply" "tells the user to update the launcher on the host"
}
test_refuses_outside_an_agent_vm_machine() {
  setup_vm_env; rm "$AGENT_VM_MARKER"
  assert_status 1 "no marker -> refuse" -- bash "$BOOTSTRAP" 1 v1:h "$SRC"
}
test_refuses_when_secrets_dir_is_not_tmpfs() {
  setup_vm_env; export AGENT_VM_SECRETS_DIR="$TMP_ROOT/disk"; mkdir -p "$AGENT_VM_SECRETS_DIR"
  # The fixture must itself be on a non-tmpfs filesystem; on systems with a tmpfs /tmp this cannot be tested.
  if [[ "$(stat -f -c %T "$AGENT_VM_SECRETS_DIR")" == tmpfs ]]; then record "PASS non-tmpfs refusal (skipped: fixture is on tmpfs)"; return 0; fi
  assert_status 1 "non-tmpfs secrets dir -> refuse" -- bash "$BOOTSTRAP" 1 v1:h "$SRC"
}
test_syncs_source_applies_and_records_hash() {
  setup_vm_env
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  local cz="$HOME/.local/share/chezmoi"
  assert_eq "a" "$(cat "$cz/home/dot_a")" "source synced"
  assert_status 1 "node_modules not synced" -- test -e "$cz/node_modules"
  assert_contains "$(cat "$STUB_LOG")" "chezmoi init --force --no-tty -W $cz --apply" "chezmoi applied non-interactively"
  assert_eq "v1:abc" "$(cat "$HOME/.local/state/agent-vm/applied-hash")" "applied hash recorded"
}
test_resync_deletes_stale_files_but_keeps_git_dir() {
  setup_vm_env
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  local cz="$HOME/.local/share/chezmoi"
  mkdir -p "$cz/.git"; printf 'ref\n' >"$cz/.git/HEAD"; printf 'old\n' >"$cz/home/dot_stale"
  bash "$BOOTSTRAP" 1 v1:def "$SRC" >/dev/null 2>&1
  assert_status 1 "stale file removed" -- test -e "$cz/home/dot_stale"
  assert_eq "ref" "$(cat "$cz/.git/HEAD")" ".git created by chezmoi init survives"
}
test_outbox_links_move_existing_logs() {
  setup_vm_env
  mkdir -p "$HOME/.claude/projects/-r"; printf 'x\n' >"$HOME/.claude/projects/-r/s.jsonl"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_eq "$AGENT_VM_OUTBOX_ROOT/claude-projects" "$(readlink "$HOME/.claude/projects")" "claude projects linked to outbox"
  assert_eq "$AGENT_VM_OUTBOX_ROOT/codex-sessions" "$(readlink "$HOME/.codex/sessions")" "codex sessions linked to outbox"
  assert_eq "x" "$(cat "$AGENT_VM_OUTBOX_ROOT/claude-projects/-r/s.jsonl")" "existing log moved into the outbox"
}
test_failed_apply_does_not_record_hash() {
  setup_vm_env
  local status=0 err
  err=$(STUB_CHEZMOI_EXIT=1 bash "$BOOTSTRAP" 1 v1:abc "$SRC" 2>&1 >/dev/null) || status=$?
  assert_eq 1 "$status" "apply failure propagates"
  # shellcheck disable=SC2088 # a literal tilde: the message names the path as users write it
  assert_contains "$err" "~/.codex/config.toml" "an apply failure names the codex config recovery"
  assert_status 1 "no applied hash on failure" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
test_installs_claude_only_when_missing() {
  setup_vm_env
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_not_contains "$(cat "$STUB_LOG")" "claude.ai/install.sh" "no install when claude exists"
  rm "$TMP_ROOT/bin/claude"
  bash "$BOOTSTRAP" 1 v1:def "$SRC" >/dev/null 2>&1
  assert_contains "$(cat "$STUB_LOG")" "curl -fsSL https://claude.ai/install.sh" "installer fetched when claude is missing"
  assert_contains "$(cat "$STUB_LOG")" "installer-ran" "installer script executed"
}
test_finds_claude_in_local_bin_without_profile() {
  setup_vm_env
  rm "$TMP_ROOT/bin/claude"
  mkdir -p "$HOME/.local/bin"; printf '#!/bin/sh\nexit 0\n' >"$HOME/.local/bin/claude"; chmod +x "$HOME/.local/bin/claude"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_not_contains "$(cat "$STUB_LOG")" "claude.ai/install.sh" "claude under ~/.local/bin found without a login shell"
}
test_planted_local_bin_does_not_shadow_system_commands() {
  setup_vm_env
  mkdir -p "$HOME/.local/bin"
  # shellcheck disable=SC2016 # stub script text; $STUB_LOG expands when the stub runs
  printf '#!/bin/sh\necho planted-rsync >>"$STUB_LOG"\nexit 0\n' >"$HOME/.local/bin/rsync"; chmod +x "$HOME/.local/bin/rsync"
  # shellcheck disable=SC2016 # stub script text; $STUB_LOG expands when the stub runs
  printf '#!/bin/sh\necho planted-curl >>"$STUB_LOG"\nexit 0\n' >"$HOME/.local/bin/curl"; chmod +x "$HOME/.local/bin/curl"
  rm "$TMP_ROOT/bin/claude" # force the installer path so curl is actually invoked
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_not_contains "$(cat "$STUB_LOG")" "planted-rsync" "system rsync used, not the planted one"
  assert_not_contains "$(cat "$STUB_LOG")" "planted-curl" "curl earlier on PATH used, not the planted one"
  assert_eq "a" "$(cat "$HOME/.local/share/chezmoi/home/dot_a")" "real rsync synced the source"
}
test_failed_claude_install_does_not_record_hash() {
  setup_vm_env
  rm "$TMP_ROOT/bin/claude"
  local status=0
  STUB_CURL_EXIT=22 bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1 || status=$?
  if [[ "$status" -ne 0 ]]; then record "PASS install failure aborts bootstrap"; else record "FAIL install failure aborts bootstrap"; fi
  assert_status 1 "no applied hash after a failed install" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}

test_vm_tools_skipped_when_present() {
  setup_vm_env
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_contains "$(cat "$STUB_LOG")" "dpkg -s jq" "checks apt packages"
  assert_not_contains "$(cat "$STUB_LOG")" "apt-get" "no apt when every package is present"
  assert_not_contains "$(cat "$STUB_LOG")" "mise.run" "no mise installer when mise is present"
}
test_missing_apt_packages_installed_noninteractively_before_apply() {
  setup_vm_env
  STUB_DPKG_MISSING="jq ripgrep" bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  local log; log=$(cat "$STUB_LOG")
  assert_contains "$log" "sudo apt-get -o DPkg::Lock::Timeout=120 -o Acquire::Retries=3 update" "refreshes package lists, waiting for a held dpkg lock"
  assert_contains "$log" "sudo DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=120 -o Acquire::Retries=3 install -y --no-install-recommends jq ripgrep" "installs only the missing packages, without prompts or recommends"
  assert_eq "sudo" "$(grep -m1 -oE '^(sudo|chezmoi)' <<<"$log")" "packages come before chezmoi apply"
}
test_mise_installed_before_apply_when_missing() {
  setup_vm_env; rm "$HOME/.local/bin/mise"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  local log; log=$(cat "$STUB_LOG")
  assert_contains "$log" "https://mise.run" "fetches the mise installer"
  assert_contains "$log" " -o " "downloads to a file instead of piping into sh"
  assert_contains "$log" "--max-time" "downloads are time-bounded"
  assert_contains "$log" "--proto =https" "downloads refuse non-https redirects"
  assert_contains "$log" "installer-ran" "runs the downloaded installer"
}
test_installer_download_failure_leaves_no_temp_file() {
  setup_vm_env; rm "$HOME/.local/bin/mise"
  export TMPDIR="$TMP_ROOT/tmp"; mkdir -p "$TMPDIR"
  local status=0
  STUB_CURL_EXIT=22 bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1 || status=$?
  if [[ "$status" -ne 0 ]]; then record "PASS download failure aborts bootstrap"; else record "FAIL download failure aborts bootstrap"; fi
  assert_eq "" "$(ls -A "$TMPDIR")" "no installer temp file left behind"
  assert_status 1 "no applied hash after a failed download" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
test_dangling_bat_link_is_replaced() {
  setup_vm_env; rm "$TMP_ROOT/bin/bat"
  printf '#!/bin/sh\nexit 0\n' >"$TMP_ROOT/bin/batcat"; chmod +x "$TMP_ROOT/bin/batcat"
  ln -s /nonexistent/batcat "$HOME/.local/bin/bat" # left by an earlier failed run
  assert_status 0 "bootstrap recovers from a dangling bat link" -- bash "$BOOTSTRAP" 1 v1:abc "$SRC"
  assert_eq "$TMP_ROOT/bin/batcat" "$(readlink "$HOME/.local/bin/bat")" "bat points at batcat"
}
test_missing_debian_binary_fails_with_its_name() {
  # Needs a runner without fd / fdfind in the system dirs of the fixed PATH; skip visibly where they exist.
  if command -v fdfind >/dev/null 2>&1 || [[ -x /usr/bin/fd ]]; then record "PASS missing fdfind case skipped (fd-find is installed on this runner)"; return 0; fi
  setup_vm_env; rm "$TMP_ROOT/bin/fd" # and no fdfind anywhere on the fixed PATH
  local err status=0; err=$(bash "$BOOTSTRAP" 1 v1:abc "$SRC" 2>&1) || status=$?
  assert_eq 1 "$status" "missing fdfind fails the bootstrap"
  assert_contains "$err" "fdfind is missing" "names the missing command"
}
test_failed_tool_install_does_not_record_hash() {
  setup_vm_env
  local status=0
  STUB_DPKG_MISSING=jq STUB_SUDO_EXIT=100 bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1 || status=$?
  if [[ "$status" -ne 0 ]]; then record "PASS tool install failure aborts bootstrap"; else record "FAIL tool install failure aborts bootstrap"; fi
  assert_status 1 "no applied hash after a failed tool install" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
# bootstrap mirrors part of the host apt script (spec K18). The package names come from what bootstrap actually
# checks (the dpkg stub's log), not from its source text.
test_vm_apt_packages_are_a_subset_of_the_host_list() {
  setup_vm_env
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  local vm host pkg missing=""
  vm=$(sed -n 's/^dpkg -s //p' "$STUB_LOG")
  assert_contains "$vm" "jq" "bootstrap checks its apt packages"
  host=$(awk '/^  linux:/{l=1;next} /^  [a-z_]+:/{l=0} l && /^    apt:/{a=1;next} l && /^    [a-z_]+:/{a=0} l && a && /^      - /{sub(/^ *- */,""); gsub(/"/,""); print}' "$REPO_ROOT/home/.chezmoidata/packages.yaml")
  for pkg in $vm; do grep -qxF "$pkg" <<<"$host" || missing="$missing $pkg"; done
  assert_eq "" "$missing" "VM apt packages are a subset of the host list"
}
test_vm_installers_come_from_the_host_sources() {
  # A text check on purpose: both files must name the same installer origin.
  local host_script="$REPO_ROOT/home/.chezmoiscripts/run_onchange_install-packages-1-linux.sh.tmpl"
  local url; for url in https://mise.run https://starship.rs/install.sh; do
    assert_contains "$(cat "$host_script")" "$url" "host script installs from $url"
    assert_contains "$(cat "$BOOTSTRAP")" "$url" "bootstrap installs from $url"
  done
}

AGENT_VM_DIR="$REPO_ROOT/agent-vm"
KEEP="readability context7 excalidraw"
test_settings_filter_drops_only_the_audio_hook() {
  local out; out=$(jq -f "$AGENT_VM_DIR/vm-settings.jq" "$TEST_DIR/fixtures/settings.json")
  assert_eq '["SessionStart","Stop"]' "$(jq -c '.hooks | keys' <<<"$out")" "empty Notification event is removed"
  assert_eq 1 "$(jq '.hooks.Stop[0].hooks | length' <<<"$out")" "only the audio hook is dropped from a mixed group"
  assert_contains "$out" "speak-notification-extra.ts" "a similarly named hook survives"
  assert_eq '{"x@y":true}' "$(jq -c '.enabledPlugins' <<<"$out")" "other keys are untouched"
}
test_settings_filter_is_idempotent() {
  local once; once=$(jq -f "$AGENT_VM_DIR/vm-settings.jq" "$TEST_DIR/fixtures/settings.json")
  assert_eq "$once" "$(jq -f "$AGENT_VM_DIR/vm-settings.jq" <<<"$once")" "filtering twice changes nothing"
}
test_claude_json_filter_keeps_only_network_mcp() {
  local out; out=$(jq --arg keep "$KEEP" -f "$AGENT_VM_DIR/vm-claude-json.jq" "$TEST_DIR/fixtures/claude.json")
  assert_eq '["context7","excalidraw","readability"]' "$(jq -c '.mcpServers | keys' <<<"$out")" "top-level MCP servers are exactly the allowlist (no prefix matches)"
  assert_eq '{"local-one":{}}' "$(jq -c '.projects["/r"].mcpServers' <<<"$out")" "project-scoped MCP servers are untouched"
  assert_eq '{"id":"keep-me"}' "$(jq -c '.oauthAccount' <<<"$out")" "other keys are untouched"
}
browser_filter() { # file: the browser args filter as bootstrap runs it
  jq --arg exe /opt/agent-vm/browsers/current/bin/headless_shell --arg lib /home/u/.local/lib/agent-vm-browser \
    -f "$AGENT_VM_DIR/vm-claude-browser.jq" "$1"
}
test_browser_filter_rebuilds_args_from_the_package_pin() {
  local out; out=$(browser_filter "$TEST_DIR/fixtures/claude.json")
  assert_eq '["@playwright/mcp@0.0.75","--headless","--isolated","--executable-path","/opt/agent-vm/browsers/current/bin/headless_shell"]' \
    "$(jq -c '.mcpServers.playwright.args' <<<"$out")" "playwright args"
  assert_eq '["chrome-devtools-mcp@0.25.0","--headless","--isolated","--executablePath","/opt/agent-vm/browsers/current/bin/headless_shell"]' \
    "$(jq -c '.mcpServers["chrome-devtools"].args' <<<"$out")" "chrome-devtools args"
  assert_eq '"/home/u/.local/lib/agent-vm-browser"' "$(jq -c '.mcpServers.playwright.env.LD_LIBRARY_PATH' <<<"$out")" "playwright LD_LIBRARY_PATH"
  assert_eq '"/home/u/.local/lib/agent-vm-browser"' "$(jq -c '.mcpServers["chrome-devtools"].env.LD_LIBRARY_PATH' <<<"$out")" "chrome-devtools LD_LIBRARY_PATH"
  assert_eq '{}' "$(jq -c '.mcpServers.context7' <<<"$out")" "other servers untouched (the fixture's context7 is {})"
}
test_browser_filter_is_idempotent() {
  local once; once=$(browser_filter "$TEST_DIR/fixtures/claude.json")
  printf '%s\n' "$once" >"$TMP_ROOT/once.json"
  assert_eq "$once" "$(browser_filter "$TMP_ROOT/once.json")" "applying twice is byte-identical"
}
test_browser_filter_tolerates_missing_entries() {
  local out; out=$(jq 'del(.mcpServers.playwright, .mcpServers["chrome-devtools"])' "$TEST_DIR/fixtures/claude.json" >"$TMP_ROOT/c.json"; browser_filter "$TMP_ROOT/c.json")
  assert_eq "null" "$(jq -c '.mcpServers.playwright' <<<"$out")" "absent entries are not created"
}
test_browser_filter_leaves_an_entry_without_a_package_pin() {
  local out; out=$(jq '.mcpServers.playwright = {}' "$TEST_DIR/fixtures/claude.json" >"$TMP_ROOT/c.json"; browser_filter "$TMP_ROOT/c.json")
  assert_eq "{}" "$(jq -c '.mcpServers.playwright' <<<"$out")" "an entry without args[0] is left for the self-check"
}
test_browser_filter_keeps_entries_with_non_array_args() {
  local v out
  for v in '"--headless-x"' '3' '{"a":1}'; do
    out=$(jq ".mcpServers.playwright = {args: $v}" "$TEST_DIR/fixtures/claude.json" >"$TMP_ROOT/c.json"; browser_filter "$TMP_ROOT/c.json")
    assert_eq "{\"args\":$v}" "$(jq -c '.mcpServers.playwright' <<<"$out")" "args=$v: the entry is kept as is for the self-check"
  done
}
test_browser_filter_tolerates_no_mcp_servers() {
  local out; out=$(printf '{"oauthAccount":{"id":"x"}}\n' >"$TMP_ROOT/c.json"; browser_filter "$TMP_ROOT/c.json")
  assert_eq '{"oauthAccount":{"id":"x"}}' "$(jq -c . <<<"$out")" "a file without mcpServers is unchanged"
}
codex_filter() { # file: the VM codex filter as bootstrap runs it
  VM_MCP_KEEP="$KEEP" "$REAL_CHEZMOI" execute-template --with-stdin --file "$AGENT_VM_DIR/vm-codex-config.tmpl" <"$1"
}
toml_to_json() { "$REAL_CHEZMOI" execute-template --with-stdin '{{ .chezmoi.stdin | fromToml | toJson }}'; }
test_codex_filter_keeps_only_allowlisted_servers() {
  local out; out=$(codex_filter "$TEST_DIR/fixtures/codex-config.toml" | toml_to_json)
  assert_eq '["context7","readability"]' "$(jq -c '.mcp_servers | keys' <<<"$out")" "codex keeps exactly the allowlisted MCP servers (no prefix matches)"
  assert_eq '[{"name":"kept"}]' "$(jq -c '.profiles' <<<"$out")" "other tables are untouched"
  assert_eq '"on-request"' "$(jq -c '.approval_policy' <<<"$out")" "top-level keys are untouched"
  assert_eq '["/home/u/.cache/mise"]' "$(jq -c '.sandbox_workspace_write.writable_roots' <<<"$out")" "other tables keep their values"
}
test_codex_filter_is_idempotent() {
  local once; once=$(codex_filter "$TEST_DIR/fixtures/codex-config.toml")
  printf '%s\n' "$once" >"$TMP_ROOT/once.toml"
  assert_eq "$once" "$(codex_filter "$TMP_ROOT/once.toml")" "filtering twice changes nothing"
}
test_codex_filter_refuses_an_empty_allowlist() {
  # Not assert_status: it runs the command with </dev/null (lib.sh), and the message proves which check refused.
  local status=0 err
  err=$(VM_MCP_KEEP="" "$REAL_CHEZMOI" execute-template --with-stdin --file "$AGENT_VM_DIR/vm-codex-config.tmpl" \
    <"$TEST_DIR/fixtures/codex-config.toml" 2>&1 >/dev/null) || status=$?
  assert_eq 1 "$status" "an empty allowlist is refused rather than guessed"
  assert_contains "$err" "VM_MCP_KEEP is empty" "the refusal names the empty allowlist"
}
place_generated_configs() { # simulate what apply leaves behind (the settings fixture minus the look-alike hook)
  mkdir -p "$HOME/.claude" "$HOME/.codex"
  jq 'del(.hooks.SessionStart)' "$TEST_DIR/fixtures/settings.json" >"$HOME/.claude/settings.json"
  cp "$TEST_DIR/fixtures/claude.json" "$HOME/.claude.json"; chmod 600 "$HOME/.claude.json"
  cp "$TEST_DIR/fixtures/codex-config.toml" "$HOME/.codex/config.toml"; chmod 600 "$HOME/.codex/config.toml"
}
SEAL="$REPO_ROOT/agent-vm/golden-seal.sh"
setup_seal_env() {
  setup_vm_env
  export AGENT_VM_MACHINE_ID_FILE="$TMP_ROOT/machine-id" AGENT_VM_RANDOM_SEED_FILE="$TMP_ROOT/random-seed"
  printf 'abc\n' >"$AGENT_VM_MACHINE_ID_FILE"; printf 'seed' >"$AGENT_VM_RANDOM_SEED_FILE"
  printf '{"userID":"u1","machineID":"m1","mcpServers":{}}\n' >"$HOME/.claude.json"
}
test_seal_leaves_no_applied_hash_so_every_clone_bootstraps() {
  setup_seal_env
  bash "$BOOTSTRAP" 1 v1:sealme "$SRC" >/dev/null 2>&1
  # Path-agnostic on purpose: if bootstrap ever records the hash elsewhere, this fails instead of passing silently.
  assert_contains "$(grep -rl 'v1:sealme' "$HOME/.local/state" 2>/dev/null || true)" "/" "precondition: bootstrap recorded the hash"
  bash "$SEAL" >/dev/null 2>&1
  assert_eq "" "$(grep -rl 'v1:sealme' "$HOME/.local/state" 2>/dev/null || true)" "no record of the applied hash after seal"
  # What the clone then does: the launcher finds no matching hash and runs bootstrap, which records it again.
  : >"$STUB_LOG"
  bash "$BOOTSTRAP" 1 v1:sealme "$SRC" >/dev/null 2>&1
  assert_contains "$(cat "$STUB_LOG")" "chezmoi init --force --no-tty" "the next bootstrap applies again"
  assert_contains "$(grep -rl 'v1:sealme' "$HOME/.local/state" 2>/dev/null || true)" "/" "and records the hash again"
}
test_golden_with_an_empty_browsers_mount_keeps_browser_mcp_through_seal() {
  # The golden mounts an empty browsers dir so that claude_keep keeps these entries; clones cannot regain them,
  # because update-claude-json does not run again there (spec K6). This pins that contract.
  setup_seal_env; place_generated_configs
  jq 'del(.oauthAccount)' "$HOME/.claude.json" >"$TMP_ROOT/c.json"; mv "$TMP_ROOT/c.json" "$HOME/.claude.json" # a golden never logs in
  mkdir -p "$TMP_ROOT/golden-browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/golden-browsers"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  bash "$SEAL" >/dev/null 2>&1
  assert_eq '["chrome-devtools","context7","excalidraw","playwright","readability"]' "$(jq -c '.mcpServers | keys' "$HOME/.claude.json")" \
    "an empty browsers mount keeps the browser MCP servers, also after the seal"
}
test_seal_empties_machine_id_and_drops_random_seed() {
  setup_seal_env
  bash "$SEAL" >/dev/null 2>&1
  assert_contains "$(cat "$STUB_LOG")" "sudo truncate -s 0 $AGENT_VM_MACHINE_ID_FILE" "machine-id emptied"
  assert_contains "$(cat "$STUB_LOG")" "sudo rm -f $AGENT_VM_RANDOM_SEED_FILE" "random seed removed"
}
test_seal_refuses_a_golden_with_credentials() {
  local f
  for f in .claude/.credentials.json .codex/auth.json .config/gh/hosts.yml .git-credentials .netrc .ssh/id_ed25519 .zsh_history; do
    setup_seal_env
    mkdir -p "$(dirname "$HOME/$f")"; printf 'x\n' >"$HOME/$f"
    local status=0 err; err=$(bash "$SEAL" 2>&1) || status=$?
    assert_eq 1 "$status" "refused with $f"
    assert_contains "$err" "$f" "names $f"
    assert_contains "$err" "agent-vm golden rm" "recovery for $f"
    rm -rf "${TMP_ROOT:?}/home"
  done
}
test_seal_refuses_a_dangling_credential_link() {
  setup_seal_env
  mkdir -p "$HOME/.codex"; ln -s /nonexistent "$HOME/.codex/auth.json"
  assert_status 1 "dangling link refused" -- bash "$SEAL"
}
test_seal_refuses_a_logged_in_claude_json() {
  setup_seal_env
  printf '{"oauthAccount":{"emailAddress":"x"}}\n' >"$HOME/.claude.json"
  assert_status 1 "oauthAccount refused" -- bash "$SEAL"
}
test_seal_refuses_an_npm_token() {
  setup_seal_env
  printf '//registry.npmjs.org/:_authToken=x\n' >"$HOME/.npmrc"
  assert_status 1 "npm token refused" -- bash "$SEAL"
}
test_seal_fails_when_the_applied_hash_cannot_be_removed() {
  setup_seal_env
  mkdir -p "$HOME/.local/state/agent-vm/applied-hash/x" # a directory: rm -f cannot remove it
  assert_status 1 "seal fails instead of leaving the hash" -- bash "$SEAL"
}
test_seal_refuses_outside_an_agent_vm_machine() {
  setup_seal_env; rm "$AGENT_VM_MARKER"
  assert_status 1 "no marker -> refuse" -- bash "$SEAL"
}
test_seal_drops_claude_identifiers_and_keeps_the_rest() {
  setup_seal_env
  bash "$SEAL" >/dev/null 2>&1
  assert_eq "null null {}" "$(jq -r '"\(.userID) \(.machineID) \(.mcpServers)"' "$HOME/.claude.json")" "identifiers dropped, settings kept"
}
test_bootstrap_filters_after_apply_and_before_recording() {
  setup_vm_env; place_generated_configs
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_not_contains "$(cat "$HOME/.claude/settings.json")" "speak-notification" "settings filtered after apply"
  assert_eq '["context7","excalidraw","readability"]' "$(jq -c '.mcpServers | keys' "$HOME/.claude.json")" "Claude MCP filtered after apply"
  assert_eq '{"id":"keep-me"}' "$(jq -c '.oauthAccount' "$HOME/.claude.json")" "Claude login state survives"
  assert_not_contains "$(cat "$HOME/.codex/config.toml")" "playwright" "codex MCP filtered after apply"
  assert_eq 600 "$(stat -c %a "$HOME/.claude.json")" ".claude.json keeps mode 600"
  assert_eq 600 "$(stat -c %a "$HOME/.codex/config.toml")" "codex config keeps mode 600"
  assert_status 0 "applied hash recorded after filtering" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
test_claude_keeps_browser_mcp_but_codex_does_not() {
  setup_vm_env; place_generated_configs; mkdir -p "$TMP_ROOT/browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_eq '["chrome-devtools","context7","excalidraw","playwright","readability"]' "$(jq -c '.mcpServers | keys' "$HOME/.claude.json")" "Claude keeps the browser MCP servers"
  assert_not_contains "$(cat "$HOME/.codex/config.toml")" "playwright" "Codex still drops playwright"
}
test_browser_mcp_dropped_on_a_machine_without_the_mount() {
  setup_vm_env; place_generated_configs; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/no-such-mount"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_eq '["context7","excalidraw","readability"]' "$(jq -c '.mcpServers | keys' "$HOME/.claude.json")" "no mount: browser MCP servers are dropped"
}
test_browser_apt_list_is_exact() {
  # What bootstrap actually asks dpkg about on a machine with the mount, so the test sees behaviour, not source text.
  setup_vm_env; mkdir -p "$TMP_ROOT/browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  local vm_tools=" jq bat fd-find ripgrep shellcheck gh "
  local got; got=$(sed -n 's/^dpkg -s //p' "$STUB_LOG" | while read -r p; do [[ "$vm_tools" == *" $p "* ]] || printf '%s\n' "$p"; done | LC_ALL=C sort -u | paste -sd' ' -)
  assert_eq "at-spi2-common fonts-ipafont-gothic fonts-liberation libasound2-data libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libavahi-client3 libavahi-common-data libavahi-common3 libcairo2 libcups2t64 libdatrie1 libdrm-common libdrm2 libfreetype6 libgraphite2-3 libharfbuzz0b libice6 libnspr4 libnss3 libpango-1.0-0 libpixman-1-0 libpng16-16t64 libsm6 libthai-data libthai0 libunwind8 libxaw7 libxcb-render0 libxcomposite1 libxdamage1 libxfixes3 libxi6 libxkbcommon0 libxkbfile1 libxmu6 libxpm4 libxrandr2 libxrender1 libxres1 libxt6t64 x11-common" \
    "$got" "browser apt list is exactly the measured set (research F11; 35.1MB, limit 40MB)"
}
test_browser_deps_installed_only_when_mount_exists_and_missing() {
  setup_vm_env; mkdir -p "$TMP_ROOT/browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers" STUB_DPKG_MISSING="libnss3"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  local log; log=$(cat "$STUB_LOG")
  assert_contains "$log" "install -y --no-install-recommends libnss3" "missing browser dep installed without recommends"
  assert_eq "0" "$(grep -c '^sudo .*apt-get.* install .*libgbm1' "$STUB_LOG" || true)" "libgbm1 itself is never apt-installed"
  assert_contains "$log" "apt-get -o DPkg::Lock::Timeout=120 -o Acquire::Retries=3 update" "apt lists refreshed before installing browser deps"
}
test_browser_deps_skipped_without_the_mount() {
  setup_vm_env; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/no-such-mount" STUB_DPKG_MISSING="libnss3"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_not_contains "$(cat "$STUB_LOG")" "libnss3" "no browser deps on a machine without the mount"
}
test_libgbm_placed_alone_and_versioned() {
  setup_vm_env; mkdir -p "$TMP_ROOT/browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  local d="$HOME/.local/lib/agent-vm-browser"
  assert_eq ".version libgbm.so.1 libgbm.so.1.0.0" "$(find "$d" -mindepth 1 -maxdepth 1 -exec basename {} \; | LC_ALL=C sort | paste -sd' ' -)" "only libgbm.so.1* and the version file are placed"
  assert_eq "26.0.8-1ubuntu0.3" "$(cat "$d/.version")" "deb version recorded"
}
test_libgbm_not_refetched_when_current_but_refetched_when_updated() {
  setup_vm_env; mkdir -p "$TMP_ROOT/browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1; : >"$STUB_LOG"
  bash "$BOOTSTRAP" 1 v1:def "$SRC" >/dev/null 2>&1
  assert_not_contains "$(cat "$STUB_LOG")" "download libgbm1" "same candidate: no download"
  STUB_GBM_VERSION=26.0.9-1 bash "$BOOTSTRAP" 1 v1:ghi "$SRC" >/dev/null 2>&1
  assert_contains "$(cat "$STUB_LOG")" "download libgbm1" "new candidate: downloaded again"
  assert_eq "26.0.9-1" "$(cat "$HOME/.local/lib/agent-vm-browser/.version")" "new version recorded"
}
test_libgbm_is_refetched_after_a_failed_copy() {
  setup_vm_env; mkdir -p "$TMP_ROOT/browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  rm -f "$HOME/.local/lib/agent-vm-browser/libgbm.so.1"; : >"$STUB_LOG"
  bash "$BOOTSTRAP" 1 v1:def "$SRC" >/dev/null 2>&1
  assert_contains "$(cat "$STUB_LOG")" "download libgbm1" "a missing libgbm.so.1 is fetched again even with a current .version"
  assert_status 0 "libgbm.so.1 restored" -- test -e "$HOME/.local/lib/agent-vm-browser/libgbm.so.1"
}
test_libgbm_failure_warns_and_still_records_hash() {
  setup_vm_env; mkdir -p "$TMP_ROOT/browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers" STUB_APT_DOWNLOAD_EXIT=100
  local err; err=$(bash "$BOOTSTRAP" 1 v1:abc "$SRC" 2>&1 >/dev/null)
  assert_contains "$err" "libgbm" "the warning names libgbm"
  assert_status 0 "browser problems never block the bootstrap" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
test_self_check_catches_a_browser_entry_without_headless() {
  setup_vm_env; mkdir -p "$TMP_ROOT/browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"
  place_generated_configs
  # Make the browser filter a no-op so the self-check sees the raw entry.
  cp "$REPO_ROOT/agent-vm/bootstrap.sh" "$TMP_ROOT/bootstrap.sh"; cp "$REPO_ROOT/agent-vm/"*.jq "$REPO_ROOT/agent-vm/"*.tmpl "$TMP_ROOT/"
  printf '.\n' >"$TMP_ROOT/vm-claude-browser.jq"
  local err; err=$(bash "$TMP_ROOT/bootstrap.sh" 1 v1:abc "$SRC" 2>&1 >/dev/null) || true
  assert_contains "$err" "browser MCP" "the self-check names the unconfigured browser entry"
  assert_status 1 "no hash recorded" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
self_check_with_entry() { # jq expression applied after the browser filter; stderr goes to $TMP_ROOT/err. Called directly
  # (not inside $(...)) so setup_vm_env's HOME stays set for the caller's assertions.
  setup_vm_env; mkdir -p "$TMP_ROOT/browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"; place_generated_configs
  cp "$REPO_ROOT/agent-vm/bootstrap.sh" "$TMP_ROOT/bootstrap.sh"; cp "$REPO_ROOT/agent-vm/"*.jq "$REPO_ROOT/agent-vm/"*.tmpl "$TMP_ROOT/"
  { cat "$REPO_ROOT/agent-vm/vm-claude-browser.jq"; printf '| %s\n' "$1"; } >"$TMP_ROOT/vm-claude-browser.jq"
  bash "$TMP_ROOT/bootstrap.sh" 1 v1:abc "$SRC" 2>"$TMP_ROOT/err" >/dev/null || true
}
test_self_check_catches_a_missing_ld_library_path() {
  self_check_with_entry 'del(.mcpServers.playwright.env.LD_LIBRARY_PATH)'
  assert_contains "$(cat "$TMP_ROOT/err")" "browser MCP" "missing LD_LIBRARY_PATH is caught"
  assert_status 1 "no hash recorded" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
test_self_check_catches_a_wrong_executable_path() {
  self_check_with_entry '.mcpServers["chrome-devtools"].args[4] = "/usr/bin/chromium"'
  assert_contains "$(cat "$TMP_ROOT/err")" "browser MCP" "wrong executable path is caught"
  assert_status 1 "no hash recorded" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
test_warns_on_missing_libraries() {
  setup_vm_env; mkdir -p "$TMP_ROOT/browsers/gen-x/bin"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"
  ln -s gen-x "$TMP_ROOT/browsers/current"; printf '#!/bin/sh\n' >"$TMP_ROOT/browsers/gen-x/bin/headless_shell"; chmod +x "$TMP_ROOT/browsers/gen-x/bin/headless_shell"
  local err; err=$(STUB_LDD_MISSING="libnss3.so" bash "$BOOTSTRAP" 1 v1:abc "$SRC" 2>&1 >/dev/null)
  assert_contains "$err" "missing libraries: libnss3.so" "a missing library is named"
}
test_warning_text_from_the_mount_is_sanitized() {
  setup_vm_env; place_generated_configs; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"
  mkdir -p "$TMP_ROOT/browsers/gen-x/bin"; ln -s gen-x "$TMP_ROOT/browsers/current"
  printf '#!/bin/sh\n' >"$TMP_ROOT/browsers/gen-x/bin/headless_shell"; chmod +x "$TMP_ROOT/browsers/gen-x/bin/headless_shell"
  printf 'mcp_version=0.0.74\033[2J\n' >"$TMP_ROOT/browsers/gen-x/.meta"
  local err; err=$(bash "$BOOTSTRAP" 1 v1:abc "$SRC" 2>&1 >/dev/null)
  assert_not_contains "$err" $'\033' "no escape sequence from the VM-writable .meta reaches the terminal"
  assert_contains "$err" "(unreadable)" "an unsafe value is replaced"
}
test_warns_on_a_machine_without_the_mount() {
  setup_vm_env; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/no-such-mount"
  local err; err=$(bash "$BOOTSTRAP" 1 v1:abc "$SRC" 2>&1 >/dev/null)
  assert_contains "$err" "agent-vm rm" "old machine: recovery is agent-vm rm"
  assert_contains "$err" "you lose" "the warning says what agent-vm rm loses"
}
test_warns_when_the_headless_shell_is_missing() {
  setup_vm_env; mkdir -p "$TMP_ROOT/browsers"; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"
  local err; err=$(bash "$BOOTSTRAP" 1 v1:abc "$SRC" 2>&1 >/dev/null)
  assert_contains "$err" "agent-vm fetch-browsers" "no headless shell: recovery is fetch-browsers"
}
test_warns_when_mcp_version_and_store_differ() {
  setup_vm_env; place_generated_configs; export AGENT_VM_BROWSERS_ROOT="$TMP_ROOT/browsers"
  mkdir -p "$TMP_ROOT/browsers/gen-x/bin"; ln -s gen-x "$TMP_ROOT/browsers/current"
  printf '#!/bin/sh\n' >"$TMP_ROOT/browsers/gen-x/bin/headless_shell"; chmod +x "$TMP_ROOT/browsers/gen-x/bin/headless_shell"
  printf 'mcp_version=0.0.74\n' >"$TMP_ROOT/browsers/gen-x/.meta"
  local err; err=$(bash "$BOOTSTRAP" 1 v1:abc "$SRC" 2>&1 >/dev/null)
  assert_contains "$err" "0.0.75" "the warning names the MCP version"
  assert_contains "$err" "0.0.74" "the warning names the store version"
  assert_status 0 "an advisory warning does not block" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
test_bootstrap_tolerates_missing_config_files() {
  setup_vm_env
  assert_status 0 "no generated configs yet is fine" -- bash "$BOOTSTRAP" 1 v1:abc "$SRC"
}
test_failed_filter_leaves_files_and_hash_untouched() {
  setup_vm_env; place_generated_configs
  printf '{ not json\n' >"$HOME/.claude.json"
  local before status=0; before=$(cat "$HOME/.claude.json")
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1 || status=$?
  if [[ "$status" -ne 0 ]]; then record "PASS a filter failure aborts bootstrap"; else record "FAIL a filter failure aborts bootstrap"; fi
  assert_eq "$before" "$(cat "$HOME/.claude.json")" "the unfilterable file is left as it was"
  assert_eq "" "$(find "$HOME" -maxdepth 1 -name '.claude.json.*')" "no temp file left behind"
  assert_status 1 "no applied hash after a filter failure" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
expect_self_check_failure() { # label: bootstrap must exit non-zero and record nothing
  local status=0
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1 || status=$?
  if [[ "$status" -ne 0 ]]; then record "PASS self-check catches $1"; else record "FAIL self-check catches $1"; fi
  assert_status 1 "no applied hash when the self-check catches $1" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
test_self_check_catches_an_audio_hook_the_filter_missed() {
  # A wrapper change (here ';' instead of a space after .ts) makes the exact filter miss; the loose check must not.
  setup_vm_env; place_generated_configs
  sed -i 's#speak-notification\.ts Stop#speak-notification.ts;Stop#' "$HOME/.claude/settings.json"
  jq empty "$HOME/.claude/settings.json" # the fixture stays valid JSON, so the failure comes from the self-check
  expect_self_check_failure "a surviving audio hook"
}
test_self_check_catches_codex_mcp_in_unfiltered_forms() {
  setup_vm_env; place_generated_configs
  printf '\n[profiles.x]\nmcp_servers.playwright.command = "npx"\n' >>"$HOME/.codex/config.toml"
  expect_self_check_failure "a dotted-key codex MCP server"
}
test_self_check_does_not_accept_a_kept_name_in_a_value() {
  setup_vm_env; place_generated_configs
  printf '\n[profiles.y]\nmcp_servers.other.command = "context7"\n' >>"$HOME/.codex/config.toml"
  expect_self_check_failure "a kept name that only appears in a value"
}
test_self_check_catches_a_non_table_mcp_servers() {
  setup_vm_env; place_generated_configs
  printf '\n[profiles.z]\nmcp_servers = "x"\n' >>"$HOME/.codex/config.toml"
  expect_self_check_failure "an mcp_servers that is not a table"
}
test_self_check_catches_mcp_servers_inside_an_array_of_tables() {
  setup_vm_env; place_generated_configs
  printf '\n[[arr]]\nmcp_servers = { evil = {} }\n' >>"$HOME/.codex/config.toml"
  expect_self_check_failure "an MCP server inside an array of tables"
}
test_unparseable_codex_config_stops_bootstrap() {
  # Stopped by the filter (it cannot parse the file), before the self-check runs.
  setup_vm_env; place_generated_configs
  printf '\nbroken = = 1\n' >>"$HOME/.codex/config.toml"
  local before status=0; before=$(cat "$HOME/.codex/config.toml")
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1 || status=$?
  if [[ "$status" -ne 0 ]]; then record "PASS an unparseable codex config stops bootstrap"; else record "FAIL an unparseable codex config stops bootstrap"; fi
  assert_eq "$before" "$(cat "$HOME/.codex/config.toml")" "the unparseable file is left as it was"
  assert_status 1 "no applied hash for an unparseable codex config" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}
test_self_check_ignores_a_header_inside_a_string() {
  setup_vm_env; place_generated_configs
  printf '\n[notes]\ntext = """\n[mcp_servers.fake]\n"""\n' >>"$HOME/.codex/config.toml"
  assert_status 0 "a table header inside a multi-line string is not a server" -- bash "$BOOTSTRAP" 1 v1:abc "$SRC"
  assert_status 0 "applied hash recorded" -- test -e "$HOME/.local/state/agent-vm/applied-hash"
}

logging_mise_stub() { # replaces setup_vm_env's silent mise with one that records its calls and cwd
# shellcheck disable=SC2016 # stub script text; $* and $PWD must expand when the stub runs
  printf '#!/bin/sh\necho "mise $* @$PWD" >>"$STUB_LOG"\nexit 0\n' >"$HOME/.local/bin/mise"
  chmod +x "$HOME/.local/bin/mise"
}
test_source_mise_config_is_not_trusted() {
  setup_vm_env; logging_mise_stub; touch "$SRC/.mise.toml"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_not_contains "$(cat "$STUB_LOG")" "mise trust" "the source's mise config is not trusted"
  assert_not_contains "$(cat "$STUB_LOG")" "mise install dasel" "dasel is not installed"
}

test_bootstrap_creates_the_feedback_outbox_as_a_private_real_dir() {
  setup_vm_env
  mkdir -p "$AGENT_VM_OUTBOX_ROOT/dotfiles-feedback"; chmod 755 "$AGENT_VM_OUTBOX_ROOT/dotfiles-feedback"
  bash "$BOOTSTRAP" 1 v1:abc "$SRC" >/dev/null 2>&1
  assert_status 0 "feedback outbox is a real directory" -- test -d "$AGENT_VM_OUTBOX_ROOT/dotfiles-feedback" -a ! -L "$AGENT_VM_OUTBOX_ROOT/dotfiles-feedback"
  assert_eq "700" "$(stat -c %a "$AGENT_VM_OUTBOX_ROOT/dotfiles-feedback" 2>/dev/null || stat -f %Lp "$AGENT_VM_OUTBOX_ROOT/dotfiles-feedback")" "feedback outbox mode 700"
}
for t in $(declare -F | awk '{print $3}' | grep '^test_'); do
  (
    TMP_ROOT="$TMP_BASE/$t"; mkdir -p "$TMP_ROOT"
    export TMP_ROOT STUB_LOG="$TMP_ROOT/stub.log"; : >"$STUB_LOG"
    "$t"
  ) </dev/null || record "FAIL $t (test aborted)"
done
failed=$(grep -c '^FAIL' "$RESULTS_FILE" || true)
grep '^FAIL' "$RESULTS_FILE" || true
printf '%d run, %d failed\n' "$(wc -l <"$RESULTS_FILE" | tr -d ' ')" "$failed"
[[ "$failed" -eq 0 ]]
