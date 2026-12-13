#!/usr/bin/env bash
# Template rendering tests for the cloud development profiles (cloud_dev = "vm" | "codespaces").
set -euo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../.." && pwd)"
SRC="$REPO_ROOT/home"
TMP_BASE=$(mktemp -d -t cloud-dev-templates-XXXXXX)
trap 'rm -rf "$TMP_BASE"' EXIT
export RESULTS_FILE="$TMP_BASE/results"
: >"$RESULTS_FILE"
# shellcheck source=tests/cloud-dev/lib.sh
. "$TEST_DIR/lib.sh"

render() { # template_relpath override_data_json
  chezmoi execute-template --source "$SRC" --override-data "$2" <"$SRC/$1"
}
render_init() { # env_assignments...
  env -u CODESPACES "$@" chezmoi execute-template --source "$SRC" --init <"$SRC/.chezmoi.toml.tmpl"
}

test_config_template_derives_cloud_dev() {
  if [[ -e /etc/cloud-dev ]]; then
    record "SKIP /etc/cloud-dev exists on this host"
    return 0
  fi
  assert_contains "$(render_init CODESPACES=true)" 'cloud_dev = "codespaces"' "CODESPACES=true gives codespaces"
  assert_contains "$(render_init)" 'cloud_dev = ""' "no marker and no CODESPACES gives empty"
  assert_contains "$(render_init CODESPACES=false)" 'cloud_dev = ""' "CODESPACES must be exactly true"
}

test_config_template_asks_is_private_machine() {
  if [[ -e /etc/cloud-dev || -e /etc/agent-vm ]]; then
    record "SKIP this host never asks is_private_machine"
    return 0
  fi
  local tmpl="$TMP_BASE/with-terminal.tmpl" question='Is this a private machine' prev out
  # chezmoi 2.75.0 ignores execute-template --stdinisatty here, so put the terminal into the template.
  sed 's/stdinIsATTY/true/g' "$SRC/.chezmoi.toml.tmpl" >"$tmpl"
  init_with() { # previous_is_private_machine ("" for a first init) args...
    prev="$1"; shift
    if [[ -n "$prev" ]]; then printf '[data]\nis_private_machine = %s\n' "$prev" >"$TMP_BASE/private.toml"; else : >"$TMP_BASE/private.toml"; fi
    env -u CODESPACES chezmoi --config "$TMP_BASE/private.toml" execute-template --source "$SRC" --init "$@" <"$tmpl"
  }
  assert_contains "$(init_with '' --promptBool "$question=true")" 'is_private_machine = true' "answering yes makes the machine private"
  assert_contains "$(init_with true --promptBool "$question=false")" 'is_private_machine = false' "answering no overrides the previous answer"
  assert_contains "$(init_with '')" 'is_private_machine = false' "an unanswered first init is not private"
  assert_contains "$(init_with true)" 'is_private_machine = true' "the previous answer is the default"
  out=$(env CODESPACES=true chezmoi --config "$TMP_BASE/private.toml" execute-template --source "$SRC" --init --promptBool "$question=true" <"$tmpl")
  assert_contains "$out" 'is_private_machine = false' "cloud machines are never private and are not asked"
}

test_former_only_private_name() {
  local cfg="$TMP_BASE/former.toml" out status=0
  printf '[data]\nonly_private = true\n' >"$cfg"
  if [[ ! -e /etc/cloud-dev && ! -e /etc/agent-vm ]]; then
    out=$(env -u CODESPACES chezmoi --config "$cfg" execute-template --source "$SRC" --init <"$SRC/.chezmoi.toml.tmpl")
    assert_contains "$out" 'is_private_machine = true' "init carries the former only_private over"
  fi
  out=$(chezmoi --config "$cfg" execute-template --source "$SRC" <"$SRC/.chezmoiignore" 2>&1) || status=$?
  assert_eq 1 "$status" "apply stops on a private machine that has only the former name"
  assert_contains "$out" 'chezmoi init' "the stop names the recovery command"
  printf '[data]\nonly_private = false\n' >"$cfg"
  status=0
  chezmoi --config "$cfg" execute-template --source "$SRC" <"$SRC/.chezmoiignore" >/dev/null 2>&1 || status=$?
  assert_eq 0 "$status" "other machines are not stopped"
}

# The real init, since execute-template simulates the prompts and never reads stdin.
test_init_without_terminal_keeps_answers() {
  local dir="$TMP_BASE/no-tty" prev want status
  for prev in "" true; do
    rm -rf "$dir"; mkdir -p "$dir"
    [[ -z "$prev" ]] || printf '[data]\nis_private_machine = true\nmac_role = "server"\n' >"$dir/chezmoi.toml"
    status=0
    env -u CODESPACES chezmoi init --no-tty --source "$REPO_ROOT" --destination "$dir/home" --cache "$dir/cache" \
      --persistent-state "$dir/state.boltdb" --config "$dir/chezmoi.toml" --config-path "$dir/chezmoi.toml" \
      </dev/null >/dev/null 2>&1 || status=$?
    assert_eq 0 "$status" "init without a terminal succeeds (previous is_private_machine: ${prev:-none})"
    want="${prev:-false}"
    [[ ! -e /etc/cloud-dev && ! -e /etc/agent-vm && "${CODESPACES:-}" != true ]] || want=false
    assert_contains "$(cat "$dir/chezmoi.toml" 2>/dev/null)" "is_private_machine = $want" "init without a terminal takes the default ($want)"
    if [[ "$(uname)" == Darwin && -n "$prev" ]]; then
      assert_contains "$(cat "$dir/chezmoi.toml")" 'mac_role = "server"' "init without a terminal keeps mac_role"
    fi
  done
}

test_agent_vm_allowlist_unchanged() {
  local out
  out=$(render .chezmoiignore '{"agent_vm":true}')
  assert_eq "$(cat "$TEST_DIR/fixtures/agent-vm-chezmoiignore.golden")" "$out" "agent_vm .chezmoiignore matches the golden render"
}

test_chezmoiignore_codespaces_allowlist() {
  local out
  out=$(render .chezmoiignore '{"cloud_dev":"codespaces"}')
  assert_contains "$out" $'\n**\n' "codespaces ignores everything by default"
  assert_contains "$out" '!.claude/**' "codespaces keeps .claude"
  assert_contains "$out" '!.chezmoiscripts/00-install-mise-tools.sh' "codespaces keeps the mise install script"
  assert_not_contains "$out" '!.local/share/private-skills' "codespaces drops private-skills (no token for other repos)"
}

test_chezmoiignore_cloud_dev_excludes_gh_auth() {
  local vm host p
  vm=$(render .chezmoiignore '{"cloud_dev":"vm"}')
  host=$(render .chezmoiignore '{"cloud_dev":""}')
  for p in .config/gh-auth .config/ghtkn .config/mise/conf.d/gh-auth.toml .local/share/gh-auth .local/bin/keys \
    .shell_common/gh_auth_unlock.sh .shell_common/keyring_health.sh .config/systemd/user/ghtkn-agent.service; do
    assert_contains "$vm" $'\n'"$p"$'\n' "vm ignores $p"
  done
  assert_not_contains "$vm" $'\n**\n' "vm is not an allowlist profile"
  assert_not_contains "$host" $'\n.local/share/gh-auth\n' "ordinary Linux hosts keep gh-auth"
}

test_chezmoiignore_cloud_dev_tools_only_on_vm() {
  local vm host cs
  vm=$(render .chezmoiignore '{"cloud_dev":"vm"}')
  host=$(render .chezmoiignore '{"cloud_dev":""}')
  cs=$(render .chezmoiignore '{"cloud_dev":"codespaces"}')
  assert_not_contains "$vm" $'\n.local/bin/cloud-dev-gh-token\n' "vm gets the token helper"
  assert_not_contains "$vm" $'\n.local/share/cloud-dev\n' "vm gets the gh wrapper"
  assert_contains "$host" $'\n.local/bin/cloud-dev-gh-token\n' "other hosts do not get the token helper"
  assert_contains "$host" $'\n.local/share/cloud-dev\n' "other hosts do not get the gh wrapper"
  assert_not_contains "$cs" '!.local/bin/cloud-dev-gh-token' "codespaces does not get the token helper"
}

test_gitconfig_cloud_dev_uses_https() {
  local vm cs host
  vm=$(render dot_gitconfig.tmpl '{"cloud_dev":"vm"}')
  cs=$(render dot_gitconfig.tmpl '{"cloud_dev":"codespaces"}')
  host=$(render dot_gitconfig.tmpl '{"cloud_dev":""}')
  assert_not_contains "$vm" 'insteadOf' "vm has no URL rewrites"
  assert_contains "$vm" '[credential "https://github.com"]' "vm sets a github.com-only credential helper"
  assert_contains "$vm" '.local/bin/cloud-dev-gh-token git-credential' "vm helper is the App token helper"
  assert_contains "$vm" 'path = ~/.config/cloud-dev/gitconfig' "vm includes the bot identity"
  assert_not_contains "$cs" 'insteadOf' "codespaces has no URL rewrites"
  assert_not_contains "$cs" '[credential "https://github.com"]' "codespaces keeps its own credential helper"
  assert_contains "$host" 'insteadOf = https://github.com/' "ordinary hosts keep the SSH rewrite"
}

test_gitconfig_agent_vm_unchanged() {
  local out
  out=$(render dot_gitconfig.tmpl '{"agent_vm":true}')
  assert_contains "$out" 'pushInsteadOf = https://github.com/' "agent_vm keeps push over SSH"
  assert_not_contains "$out" 'cloud-dev' "agent_vm has no cloud-dev settings"
}

test_external_cloud_dev_uses_https() {
  local vm host
  vm=$(render .chezmoiexternal.toml.tmpl '{"cloud_dev":"vm"}')
  host=$(render .chezmoiexternal.toml.tmpl '{"cloud_dev":""}')
  assert_not_contains "$vm" 'git@github.com:' "vm clones externals over HTTPS"
  assert_contains "$vm" 'https://github.com/berlysia/casm.git' "vm clones casm over HTTPS"
  assert_contains "$vm" 'https://github.com/berlysia/private-skills.git' "vm clones private-skills over HTTPS"
  assert_contains "$host" 'git@github.com:berlysia/casm.git' "ordinary hosts keep SSH"
}

test_apm_failure_is_warning_on_codespaces() {
  local cs host
  cs=$(render .chezmoiscripts/run_after_10-install-apm-skills.sh.tmpl '{"cloud_dev":"codespaces"}')
  host=$(render .chezmoiscripts/run_after_10-install-apm-skills.sh.tmpl '{"cloud_dev":""}')
  assert_contains "$cs" 'WARN_ONLY_PROFILE=1' "codespaces only warns on APM failures"
  assert_contains "$host" 'WARN_ONLY_PROFILE=0' "ordinary hosts record APM failures"
}

test_codespaces_allowlist_has_no_op_templates() {
  local home="$TMP_BASE/cs-home" listed=0 bad="" src
  mkdir -p "$home"
  while IFS= read -r src; do
    [[ -f "$src" ]] || continue
    listed=$((listed + 1))
    if grep -Eq '\{\{[^}]*onepassword' "$src"; then
      bad+="${src#"$SRC"/} "
    fi
  done < <(chezmoi managed --source "$SRC" --destination "$home" --override-data '{"cloud_dev":"codespaces"}' \
    --include=files,scripts --path-style=source-absolute 2>/dev/null)
  [[ "$listed" -gt 0 ]] || { record "FAIL codespaces managed list is empty"; return 0; }
  assert_eq "" "$bad" "no codespaces target calls onepassword template functions"
}

test_self_memory_external_only_on_private_hosts() {
  local priv pub
  priv=$(render .chezmoiexternal.toml.tmpl '{"is_private_machine":true}')
  pub=$(render .chezmoiexternal.toml.tmpl '{"is_private_machine":false}')
  assert_contains "$priv" '[".local/share/self-memory"]' "is_private_machine clones self-memory"
  assert_contains "$priv" 'git@github.com:berlysia/self-memory.git' "self-memory uses the ssh URL"
  assert_not_contains "$pub" 'self-memory' "other hosts do not clone self-memory"
}

test_self_memory_agy_hook_rendered() {
  local out
  out=$(render dot_gemini/config/hooks.json.tmpl '{}')
  assert_contains "$out" '/.claude/hooks/implementations/agy-self-memory-session.ts' "Antigravity runs the self-memory adapter"
}

for t in $(declare -F | awk '{print $3}' | grep '^test_'); do
  ("$t") </dev/null || record "FAIL $t (test aborted)"
done
failed=$(grep -c '^FAIL' "$RESULTS_FILE" || true)
grep '^FAIL' "$RESULTS_FILE" || true
printf '%d run, %d failed\n' "$(wc -l <"$RESULTS_FILE" | tr -d ' ')" "$failed"
[[ "$failed" -eq 0 ]]
