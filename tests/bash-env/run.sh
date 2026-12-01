#!/usr/bin/env bash
# Contract tests for non-login BASH_ENV, init.sh, dot_bashrc, and 4-layer PATH precedence.
# shellcheck disable=SC2016 # inner shell probe strings are intentionally single-quoted
unset BASH_ENV
set -uo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../.." && pwd)"
TMP_BASE="$(mktemp -d -t bash-env-test-XXXXXX)"
trap 'rm -rf "$TMP_BASE"' EXIT

RESULTS_FILE="$TMP_BASE/results"
: >"$RESULTS_FILE"
record() { printf '%s\n' "$1" >>"$RESULTS_FILE"; }
assert_eq() {
  if [[ "$1" == "$2" ]]; then record "PASS $3"; else record "FAIL $3 (expected: '$1' / actual: '$2')"; fi
}
assert_contains() {
  case "$1" in *"$2"*) record "PASS $3" ;; *) record "FAIL $3 (missing: '$2' in '$1')" ;; esac
}
assert_not_contains() {
  case "$1" in *"$2"*) record "FAIL $3 (unexpected: '$2')" ;; *) record "PASS $3" ;; esac
}

FIX_HOME="$TMP_BASE/home"
STATE="$TMP_BASE/state"
STUB_BIN="$TMP_BASE/stubs"
mkdir -p "$FIX_HOME/.config" "$STATE" "$STUB_BIN"
: >"$FIX_HOME/.sudo_as_admin_successful"

(
  cd "$STATE" && HOME="$FIX_HOME" XDG_CACHE_HOME="$STATE/chezmoi-cache" chezmoi apply --no-tty \
    --source "$REPO_ROOT/home" --destination "$FIX_HOME" \
    --config "$REPO_ROOT/tests/shell-gate/fixtures/chezmoi.toml" \
    --persistent-state "$STATE/state.boltdb" \
    --exclude=scripts,externals \
    "$FIX_HOME/.shell_common" "$FIX_HOME/.zshenv" "$FIX_HOME/.zshrc" "$FIX_HOME/.zsh" \
    "$FIX_HOME/.bashrc" "$FIX_HOME/.bash_profile" "$FIX_HOME/.config/mise"
) || { echo "fixture chezmoi apply failed" >&2; exit 1; }

# Prepare minimal tool directories inside FIX_HOME
mkdir -p \
  "$FIX_HOME/.local/share/gh-auth/bin" \
  "$FIX_HOME/.safe-chain/shims" \
  "$FIX_HOME/.local/share/mise/shims" \
  "$FIX_HOME/.local/bin"

printf '#!/bin/sh\necho gh-stub\n' >"$FIX_HOME/.local/share/gh-auth/bin/gh"
printf '#!/bin/sh\necho bun-shim\n' >"$FIX_HOME/.safe-chain/shims/bun"
printf '#!/bin/sh\necho node-mise\n' >"$FIX_HOME/.local/share/mise/shims/node"
printf '#!/bin/sh\necho bun-mise\n' >"$FIX_HOME/.local/share/mise/shims/bun"
printf '#!/bin/sh\necho workflow-cli-stub\n' >"$FIX_HOME/.local/bin/workflow-cli"
printf '#!/bin/sh\necho casm-stub\n' >"$FIX_HOME/.local/bin/casm"
chmod +x \
  "$FIX_HOME/.local/share/gh-auth/bin/gh" \
  "$FIX_HOME/.safe-chain/shims/bun" \
  "$FIX_HOME/.local/share/mise/shims/node" \
  "$FIX_HOME/.local/share/mise/shims/bun" \
  "$FIX_HOME/.local/bin/workflow-cli" \
  "$FIX_HOME/.local/bin/casm"

# Fake gomi and claude in STUB_BIN
printf '#!/bin/sh\nexit 0\n' >"$STUB_BIN/gomi"
printf '#!/bin/sh\necho claude-passthrough\n' >"$STUB_BIN/claude"
chmod +x "$STUB_BIN/gomi" "$STUB_BIN/claude"

# Fake mise in FIX_HOME/.local/bin so init.sh runs predictably without touching host state.
# hook-env prepends mise shims (mirroring real mise) before init.sh promotes wrappers to the top.
cat >"$FIX_HOME/.local/bin/mise" <<'EOF'
#!/bin/sh
case "${1:-}" in
  hook-env)
    case ":${PATH:-}:" in
      *":$HOME/.local/share/mise/shims:"*) ;;
      *) printf 'export PATH="%s/.local/share/mise/shims:%s"\n' "$HOME" "$PATH" ;;
    esac
    ;;
esac
exit 0
EOF
chmod +x "$FIX_HOME/.local/bin/mise"

SHELL_DIRS="$(dirname "$(command -v zsh 2>/dev/null || command -v bash)")":"$(dirname "$(command -v bash)")"
BASH_ENV_FILE="$FIX_HOME/.shell_common/bash_env.sh"

run_tty() {
  local cmd
  cmd=$(printf '%q ' "$@")
  if script --version >/dev/null 2>&1; then
    script -qec "$cmd 2>/dev/null" /dev/null </dev/null
  else
    script -q /dev/null sh -c "$cmd 2>/dev/null" </dev/null
  fi | tr -d '\r'
}

first_four_path() {
  printf '%s' "$1" | tr ':' '\n' | head -n 4 | paste -sd ':' -
}

test_bashenv_minimal_and_strict() {
  local out err_file rc
  err_file="$TMP_BASE/stderr.txt"
  out=$(env -i HOME="$FIX_HOME" PATH=/usr/bin:/bin BASH_ENV="$BASH_ENV_FILE" bash -c 'true' 2>"$err_file")
  rc=$?
  assert_eq "0" "$rc" "bash -c true under minimal BASH_ENV exits 0"
  assert_eq "" "$out" "bash -c true produces empty stdout"
  assert_eq "" "$(cat "$err_file")" "bash -c true produces empty stderr"

  out=$(env -i HOME="$FIX_HOME" PATH=/usr/bin:/bin BASH_ENV="$BASH_ENV_FILE" bash -eu -c '
    printf "%s|%s|%s|%s\n" "$(command -v gh)" "$(command -v node)" "$(command -v workflow-cli)" "$(command -v casm)"
    printf "%s\n" "$PATH"
  ' 2>"$err_file")
  rc=$?
  assert_eq "0" "$rc" "bash -eu -c succeeds under set -eu"
  assert_eq "" "$(cat "$err_file")" "bash -eu -c emits empty stderr"
  assert_contains "$out" "$FIX_HOME/.local/share/gh-auth/bin/gh|$FIX_HOME/.local/share/mise/shims/node|$FIX_HOME/.local/bin/workflow-cli|$FIX_HOME/.local/bin/casm" "bash -eu -c resolves gh, node, workflow-cli, casm"

  local top4 expected_top4
  top4=$(first_four_path "$(printf '%s\n' "$out" | tail -n 1)")
  expected_top4="$FIX_HOME/.local/share/gh-auth/bin:$FIX_HOME/.shell_common/safe-chain-fastpath:$FIX_HOME/.safe-chain/shims:$FIX_HOME/.local/share/mise/shims"
  assert_eq "$expected_top4" "$top4" "bash_env sets exact top-4 PATH precedence"

  # Reversed incoming PATH (/usr/bin before gh-auth/bin and mise/shims)
  out=$(env -i HOME="$FIX_HOME" PATH="/usr/bin:$FIX_HOME/.local/share/gh-auth/bin:$FIX_HOME/.local/share/mise/shims:/bin" BASH_ENV="$BASH_ENV_FILE" bash -c 'printf "%s|%s" "$(command -v gh)" "$PATH"')
  assert_eq "$FIX_HOME/.local/share/gh-auth/bin/gh" "${out%%|*}" "promote_to_path moves gh-auth/bin ahead of /usr/bin"
  assert_eq "$expected_top4" "$(first_four_path "${out#*|}")" "reversed incoming PATH still produces exact top-4 precedence"

  # Unset HOME under set -eu
  out=$(env -i PATH=/usr/bin:/bin BASH_ENV="$BASH_ENV_FILE" bash -eu -c 'echo ok' 2>"$err_file")
  rc=$?
  assert_eq "0" "$rc" "bash -eu -c with unset HOME exits 0"
  assert_eq "ok" "$out" "bash -eu -c with unset HOME outputs ok"
  assert_eq "" "$(cat "$err_file")" "bash -eu -c with unset HOME emits no stderr"
}

test_linux_set_u_and_functions_loaded() {
  local out err_file rc
  err_file="$TMP_BASE/linux-err.txt"
  out=$(env -i HOME="$FIX_HOME" PATH="$STUB_BIN:$SHELL_DIRS:/usr/bin:/bin" BASH_ENV="$BASH_ENV_FILE" bash -eu -c '. "$HOME/.shell_common/init.sh"; type extract >/dev/null && claude --version' 2>"$err_file")
  rc=$?
  assert_eq "0" "$rc" "init.sh + linux.sh + functions.sh succeed under bash -eu -c"
  assert_eq "" "$(cat "$err_file")" "init.sh under bash -eu -c emits empty stderr"
  assert_eq "claude-passthrough" "$out" "functions.sh claude wrapper passes through when gateway vars unset"
}

test_pid_guard_reentry() {
  local out
  out=$(env -i HOME="$FIX_HOME" PATH="$SHELL_DIRS:/usr/bin:/bin" BASH_ENV="$BASH_ENV_FILE" bash -l -c '
    printf "init=%s\n" "${_SHELL_COMMON_INIT_PID:-unset}"
    printf "bashenv=%s\n" "${_SHELL_COMMON_BASH_ENV_PID:-unset}"
    printf "exported=%s\n" "$(env | grep -c "^_SHELL_COMMON_BASH_ENV_PID=" || true)"
    child_gh=$(PATH=/usr/bin:/bin bash -c "command -v gh")
    printf "child_gh=%s\n" "$child_gh"
    child_diff_pid=$(PATH=/usr/bin:/bin bash -c "echo \$_SHELL_COMMON_BASH_ENV_PID != \$\$ >/dev/null; [ \"\$_SHELL_COMMON_BASH_ENV_PID\" = \"\$\$\" ] && echo SAME_CHILD")
    printf "child_pid=%s\n" "$child_diff_pid"
  ')
  assert_contains "$out" "bashenv=unset" "bash -l -c skips bash_env.sh when _SHELL_COMMON_INIT_PID matches"
  assert_contains "$out" "exported=0" "_SHELL_COMMON_BASH_ENV_PID is never exported"
  assert_contains "$out" "child_gh=$FIX_HOME/.local/share/gh-auth/bin/gh" "narrowed child PATH=/usr/bin:/bin bash -c re-initializes gh"
  assert_contains "$out" "child_pid=SAME_CHILD" "child process gets its own _SHELL_COMMON_BASH_ENV_PID"
}

test_nonlogin_interactive_and_non_interactive_login_guards() {
  local out
  # Non-login interactive AI
  out=$(env -i HOME="$FIX_HOME" PATH="$STUB_BIN:$SHELL_DIRS:/usr/bin:/bin" TERM=xterm bash -i -c '
    alias .. >/dev/null 2>&1 && d=yes || d=no
    printf "ED=%s|DOT=%s|GH=%s\n" "$EDITOR" "$d" "$(command -v gh)"
  ' </dev/null 2>/dev/null)
  assert_contains "$out" "ED=true|DOT=no|GH=$FIX_HOME/.local/share/gh-auth/bin/gh" "non-login interactive AI bash gets PATH and AI env without dotdot"

  # Non-login interactive human (PTY)
  out=$(run_tty env -i HOME="$FIX_HOME" XDG_STATE_HOME="$FIX_HOME/.local/state" PATH="$STUB_BIN:$SHELL_DIRS:/usr/bin:/bin" TERM=xterm \
    bash -i -c 'alias .. >/dev/null 2>&1 && d=yes || d=no; printf "@@%s|%s|%s@@\n" "$EDITOR" "$d" "$(command -v gh)"' | sed -n 's/.*@@\(.*\)@@.*/\1/p' | tail -1)
  assert_contains "$out" "|yes|$FIX_HOME/.local/share/gh-auth/bin/gh" "non-login interactive human bash gets human.sh and PATH"
  assert_not_contains "$out" "true|yes" "non-login interactive human bash does not keep EDITOR=true"

  # Human PTY non-interactive login (bash -l -c) must NOT run human.sh aliases
  out=$(run_tty env -i HOME="$FIX_HOME" XDG_STATE_HOME="$FIX_HOME/.local/state" PATH="$STUB_BIN:$SHELL_DIRS:/usr/bin:/bin" TERM=xterm \
    bash -l -c 'alias .. >/dev/null 2>&1 && d=yes || d=no; printf "@@%s@@\n" "$d"' | sed -n 's/.*@@\(.*\)@@.*/\1/p' | tail -1)
  assert_eq "no" "$out" "human PTY non-interactive bash -l -c does not load human.sh"
}

test_zsh_nested_no_duplicates_and_shims_init_posix() {
  if ! command -v zsh >/dev/null 2>&1; then
    record "PASS zsh nested check skipped (zsh not installed)"
  else
    local dups
    dups=$(env -i HOME="$FIX_HOME" XDG_STATE_HOME="$FIX_HOME/.local/state" PATH="$STUB_BIN:$SHELL_DIRS:/usr/bin:/bin" TERM=xterm ZDOTDIR="$FIX_HOME" \
      zsh -l -c 'zsh -c "printf %s \"\$PATH\""' 2>/dev/null | tr ':' '\n' | grep -F "$FIX_HOME/" | sort | uniq -d || true)
    assert_eq "" "$dups" "zsh -l -c -> zsh -c produces zero duplicate HOME PATH entries"
  fi

  # init-posix.sh skip when shims exist, fallback when shims absent
  local copy="$TMP_BASE/home-initposix" marker="$TMP_BASE/initposix.calls" out
  cp -R "$FIX_HOME" "$copy"
  mkdir -p "$copy/.safe-chain/scripts"
  cat >"$copy/.safe-chain/scripts/init-posix.sh" <<EOF
printf 'called\n' >>"$marker"
EOF
  : >"$marker"
  env -i HOME="$copy" PATH="$STUB_BIN:$SHELL_DIRS:/usr/bin:/bin" bash -l -c true 2>/dev/null
  assert_eq "0" "$(wc -l <"$marker" | tr -d ' ')" "init.sh skips init-posix.sh when ~/.safe-chain/shims exists"

  rm -rf "$copy/.safe-chain/shims"
  : >"$marker"
  env -i HOME="$copy" PATH="$STUB_BIN:$SHELL_DIRS:/usr/bin:/bin" bash -l -c true 2>/dev/null
  assert_eq "1" "$(wc -l <"$marker" | tr -d ' ')" "init.sh loads init-posix.sh when ~/.safe-chain/shims is absent"
}

test_four_layer_path_precedence_consistency() {
  local expected="$FIX_HOME/.local/share/gh-auth/bin:$FIX_HOME/.shell_common/safe-chain-fastpath:$FIX_HOME/.safe-chain/shims:$FIX_HOME/.local/share/mise/shims"
  local p_bashenv p_init_bash p_init_zsh p_envd p_mise real_mise

  p_bashenv=$(env -i HOME="$FIX_HOME" PATH=/usr/bin:/bin BASH_ENV="$BASH_ENV_FILE" bash -c 'printf %s "$PATH"')
  assert_eq "$expected" "$(first_four_path "$p_bashenv")" "4-layer check: bash_env.sh top-4 matches"

  p_init_bash=$(env -i HOME="$FIX_HOME" PATH="$SHELL_DIRS:/usr/bin:/bin" bash -l -c 'printf %s "$PATH"')
  assert_eq "$expected" "$(first_four_path "$p_init_bash")" "4-layer check: init.sh (bash) top-4 matches"

  if command -v zsh >/dev/null 2>&1; then
    p_init_zsh=$(env -i HOME="$FIX_HOME" XDG_STATE_HOME="$FIX_HOME/.local/state" PATH="$STUB_BIN:$SHELL_DIRS:/usr/bin:/bin" TERM=xterm ZDOTDIR="$FIX_HOME" zsh -l -c 'printf %s "$PATH"' 2>/dev/null)
    assert_eq "$expected" "$(first_four_path "$p_init_zsh")" "4-layer check: init.sh (zsh) top-4 matches"
  fi

  local override="{\"chezmoi\":{\"os\":\"linux\",\"homeDir\":\"$FIX_HOME\"}}"
  p_envd=$(chezmoi execute-template --source "$REPO_ROOT/home" --override-data "$override" <"$REPO_ROOT/home/dot_config/environment.d/zz-dotfiles.conf.tmpl" | sed -n 's/^PATH=//p')
  assert_eq "$expected" "$(first_four_path "$p_envd")" "4-layer check: environment.d top-4 matches"

  if real_mise=$(type -P mise 2>/dev/null); then
    local real_mise_dir
    real_mise_dir="$(dirname "$real_mise")"
    # Verify mise merges config.toml (safe-chain-fastpath, safe-chain/shims) and conf.d/gh-auth.toml
    # ahead of tool bins and /usr/bin (all three wrappers have disjoint command sets).
    p_mise=$(cd "$FIX_HOME" && env -i HOME="$FIX_HOME" PATH="$real_mise_dir:/usr/bin:/bin" XDG_CONFIG_HOME="$FIX_HOME/.config" MISE_TRUSTED_CONFIG_PATHS="$FIX_HOME/.config/mise" "$real_mise" env --cd "$FIX_HOME" -s bash 2>/dev/null | sed -n "s/^export PATH=['\"]\\(.*\\)['\"]/\\1/p" || true)
    assert_contains "$p_mise" "$FIX_HOME/.shell_common/safe-chain-fastpath:$FIX_HOME/.safe-chain/shims:$FIX_HOME/.local/share/gh-auth/bin:" "4-layer check: mise merges fastpath -> shims -> gh-auth ahead of system/tool bins"
  fi
}

test_bashenv_minimal_and_strict
test_linux_set_u_and_functions_loaded
test_pid_guard_reentry
test_nonlogin_interactive_and_non_interactive_login_guards
test_zsh_nested_no_duplicates_and_shims_init_posix
test_four_layer_path_precedence_consistency

cat "$RESULTS_FILE"
failed=$(grep -c '^FAIL' "$RESULTS_FILE" || true)
printf '%d run, %d failed\n' "$(grep -c -E '^(PASS|FAIL)' "$RESULTS_FILE")" "$failed"
[ "$failed" -eq 0 ]
