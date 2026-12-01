#!/usr/bin/env bash
# Contract tests for home/dot_shell_common/safe-chain-fastpath/executable_bun
unset BASH_ENV
set -euo pipefail

TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../.." && pwd)"
FASTPATH_SRC="$REPO_ROOT/home/dot_shell_common/safe-chain-fastpath/executable_bun"

TMP_BASE="$(mktemp -d -t sc-fp-test-XXXXXX)"
trap 'rm -rf "$TMP_BASE"' EXIT

PASS=0
FAIL=0
record_pass() { PASS=$((PASS + 1)); printf 'PASS %s\n' "$1"; }
record_fail() { FAIL=$((FAIL + 1)); printf 'FAIL %s\n' "$1"; }
assert_eq() {
  if [[ "$1" == "$2" ]]; then record_pass "$3"; else record_fail "$3 (expected: '$1' / actual: '$2')"; fi
}
assert_contains() {
  case "$1" in *"$2"*) record_pass "$3" ;; *) record_fail "$3 (missing: '$2' in '$1')" ;; esac
}

make_env() {
  local name="$1"
  local base="$TMP_BASE/$name"
  local h="$base/home"
  local fastpath="$h/.shell_common/safe-chain-fastpath"
  local shims="$h/.safe-chain/shims"
  local realbin="$base/realbin"
  local log="$base/calls.log"
  mkdir -p "$fastpath" "$shims" "$realbin"
  : >"$log"
  cp "$FASTPATH_SRC" "$fastpath/bun"
  chmod +x "$fastpath/bun"

  # Fake real bun
  cat >"$realbin/bun" <<'EOF'
#!/bin/sh
printf 'REAL_BUN PATH=%s ARGS=%s\n' "$PATH" "$*" >>"${TEST_CALL_LOG:?}"
exit 0
EOF
  chmod +x "$realbin/bun"

  # Fake safe-chain binary (simulates wrapping npm/bun via PATH lookup after shim strips itself)
  cat >"$realbin/safe-chain" <<'EOF'
#!/bin/sh
printf 'SAFE_CHAIN PATH=%s PKG_EXECPATH=%s ARGS=%s\n' "$PATH" "${PKG_EXECPATH-unset}" "$*" >>"${TEST_CALL_LOG:?}"
exit 0
EOF
  chmod +x "$realbin/safe-chain"

  # Mimic real Aikido safe-chain setup-ci shim behavior: removes ONLY its own shims dir, NOT safe-chain-fastpath
  cat >"$shims/bun" <<'EOF'
#!/bin/sh
self_dir="${0%/*}"
rest="$PATH"
new_path=""
while [ -n "$rest" ]; do
  case "$rest" in
    *:*) seg="${rest%%:*}"; rest="${rest#*:}" ;;
    *) seg="$rest"; rest="" ;;
  esac
  [ -n "$seg" ] || continue
  [ "$seg" = "$self_dir" ] && continue
  new_path="${new_path:+$new_path:}$seg"
done
PATH="$new_path"
export PATH
exec safe-chain bun "$@"
EOF
  chmod +x "$shims/bun"

  printf '%s\n' "$base"
}

run_case() {
  local base="$1"
  local run_path="$2"
  shift 2
  : >"$base/calls.log"
  env -i HOME="$base/home" PATH="$run_path" TEST_CALL_LOG="$base/calls.log" \
    "$@"
}

# 1. All 7 allowed prefixes (direct & run --silent) take fastpath AND preserve PATH (child protection intact)
test_allowed_prefixes() {
  local base h p rel target out child_path
  for rel in \
    ".claude/hooks/hook.ts" \
    ".claude/mods/mod.ts" \
    ".claude/scripts/script.ts" \
    ".local/share/gh-auth/route.ts" \
    ".local/share/ssh-route/sshk.ts" \
    ".local/share/delegation/main.ts" \
    ".local/share/ai-usage/main.ts"; do
    base=$(make_env "allow-${rel//\//_}")
    h="$base/home"
    target="$h/$rel"
    mkdir -p "${target%/*}"
    : >"$target"
    p="$h/.shell_common/safe-chain-fastpath:$h/.safe-chain/shims:$base/realbin:/usr/bin:/bin"

    run_case "$base" "$p" bun --config=/dev/null --no-env-file --no-install "$target" --arg1
    out=$(cat "$base/calls.log")
    assert_contains "$out" "REAL_BUN PATH=$p " "direct fastpath hits real bun and keeps full PATH ($rel)"

    run_case "$base" "$p" bun --config=/dev/null --no-env-file --no-install run --silent "$target" --arg2
    out=$(cat "$base/calls.log")
    assert_contains "$out" "REAL_BUN PATH=$p " "run --silent fastpath hits real bun and keeps full PATH ($rel)"
  done
}

# 2. Disallowed invocations go to official shim (and strip fastpath without recursion)
test_disallowed_invocations_use_shim() {
  local base h p target outside out rc
  base=$(make_env "disallow")
  h="$base/home"
  target="$h/.claude/hooks/ok.ts"
  outside="$h/.claude/evil.ts"
  mkdir -p "$h/.claude/hooks" "$h/.claude/hooks-evil" "$h/.claude/hooks/sub"
  : >"$target"
  : >"$outside"
  : >"$h/.claude/hooks-evil/x.ts"
  : >"$h/.claude/hooks/sub/nested.ts"
  p="$h/.shell_common/safe-chain-fastpath:$h/.safe-chain/shims:$base/realbin:/usr/bin:/bin"

  for case_desc in \
    "missing_no_install|bun --config=/dev/null --no-env-file $target" \
    "wrong_flag_order|bun --no-env-file --config=/dev/null --no-install $target" \
    "run_preload_injection|bun --config=/dev/null --no-env-file --no-install run --preload evil.ts $target" \
    "bare_run_without_silent|bun --config=/dev/null --no-env-file --no-install run $target" \
    "bun_add|bun add left-pad" \
    "outside_allowed_prefix|bun --config=/dev/null --no-env-file --no-install $outside" \
    "prefix_sibling_spoof|bun --config=/dev/null --no-env-file --no-install $h/.claude/hooks-evil/x.ts" \
    "non_ts_extension|bun --config=/dev/null --no-env-file --no-install $h/.claude/hooks/x.js" \
    "dotdot_traversal|bun --config=/dev/null --no-env-file --no-install $h/.claude/hooks/../evil.ts" \
    "double_slash|bun --config=/dev/null --no-env-file --no-install $h/.claude/hooks//sub/nested.ts" \
    "dot_segment|bun --config=/dev/null --no-env-file --no-install $h/.claude/hooks/./sub/nested.ts"; do
    label="${case_desc%%|*}"
    cmdline="${case_desc#*|}"
    # shellcheck disable=SC2086
    run_case "$base" "$p" $cmdline
    out=$(cat "$base/calls.log")
    assert_contains "$out" "SAFE_CHAIN " "disallowed case '$label' routes via safe-chain shim"
    if [[ "$out" == *"/.shell_common/safe-chain-fastpath"* ]]; then
      record_fail "disallowed case '$label' left safe-chain-fastpath on PATH ($out)"
    else
      record_pass "disallowed case '$label' stripped safe-chain-fastpath"
    fi
  done

  # Missing target regular file
  run_case "$base" "$p" bun --config=/dev/null --no-env-file --no-install "$h/.claude/hooks/missing.ts"
  assert_contains "$(cat "$base/calls.log")" "SAFE_CHAIN " "non-existent target routed via safe-chain shim"

  # Duplicated / trailing-slash fastpath on PATH does not cause recursion
  local dup_p="$h/.shell_common/safe-chain-fastpath/:$h/.shell_common/safe-chain-fastpath:$h/.safe-chain/shims/:$base/realbin:/usr/bin:/bin"
  run_case "$base" "$dup_p" bun add pkg
  out=$(cat "$base/calls.log")
  assert_contains "$out" "SAFE_CHAIN " "duplicated trailing-slash fastpath still reaches safe-chain without recursion"
  if [[ "$out" == *"/.shell_common/safe-chain-fastpath"* ]]; then
    record_fail "duplicated fastpath remained in PATH ($out)"
  else
    record_pass "duplicated trailing-slash fastpath fully stripped"
  fi
}

# 3. Symlink rejection on root, parent, intermediate subdir, and target file
test_symlink_rejections() {
  local base h p ext out
  base=$(make_env "symlinks")
  h="$base/home"
  ext="$base/external"
  mkdir -p "$ext" "$h/.claude/hooks/real" "$h/.claude/hooks/sub"
  : >"$ext/outside.ts"
  : >"$h/.claude/hooks/real/file.ts"
  p="$h/.shell_common/safe-chain-fastpath:$h/.safe-chain/shims:$base/realbin:/usr/bin:/bin"

  # Target symlink
  ln -s "$ext/outside.ts" "$h/.claude/hooks/target-link.ts"
  run_case "$base" "$p" bun --config=/dev/null --no-env-file --no-install "$h/.claude/hooks/target-link.ts"
  assert_contains "$(cat "$base/calls.log")" "SAFE_CHAIN " "target file symlink rejected by fastpath"

  # Intermediate subdir symlink
  ln -s "$ext" "$h/.claude/hooks/sub/dirlink"
  run_case "$base" "$p" bun --config=/dev/null --no-env-file --no-install "$h/.claude/hooks/sub/dirlink/outside.ts"
  assert_contains "$(cat "$base/calls.log")" "SAFE_CHAIN " "intermediate subdir symlink rejected by fastpath"

  # Allowed parent dir (.claude/hooks) symlink
  rm -rf "$h/.claude/hooks"
  ln -s "$ext" "$h/.claude/hooks"
  run_case "$base" "$p" bun --config=/dev/null --no-env-file --no-install "$h/.claude/hooks/outside.ts"
  assert_contains "$(cat "$base/calls.log")" "SAFE_CHAIN " "allowed parent dir (.claude/hooks) symlink rejected by fastpath"

  # Root dir (.local) symlink
  ln -s "$ext" "$h/.local"
  : >"$ext/share_dummy"
  mkdir -p "$ext/share/gh-auth"
  : >"$ext/share/gh-auth/r.ts"
  run_case "$base" "$p" bun --config=/dev/null --no-env-file --no-install "$h/.local/share/gh-auth/r.ts"
  assert_contains "$(cat "$base/calls.log")" "SAFE_CHAIN " "root (.local) symlink rejected by fastpath"
}

# 4. Fallback when ~/.safe-chain/shims/bun is absent: use safe-chain binary if present, fail-closed otherwise
test_missing_shim_fail_closed() {
  local base h p out err rc
  base=$(make_env "noshim-with-bin")
  h="$base/home"
  rm -f "$h/.safe-chain/shims/bun"
  p="$h/.shell_common/safe-chain-fastpath:$base/realbin:/usr/bin:/bin"

  : >"$base/calls.log"
  env -i HOME="$h" PATH="$p" TEST_CALL_LOG="$base/calls.log" PKG_EXECPATH=stale-val bun add foo
  out=$(cat "$base/calls.log")
  assert_contains "$out" "SAFE_CHAIN " "without shim, falls back to safe-chain binary"
  assert_contains "$out" "PKG_EXECPATH=unset " "without shim, unsets PKG_EXECPATH before exec safe-chain"
  assert_contains "$out" "ARGS=bun add foo" "without shim, safe-chain receives bun args"

  # Neither shim nor safe-chain binary -> fail-closed (exit 127, real bun NEVER called)
  base=$(make_env "failclosed")
  h="$base/home"
  rm -f "$h/.safe-chain/shims/bun" "$base/realbin/safe-chain"
  p="$h/.shell_common/safe-chain-fastpath:$base/realbin:/usr/bin:/bin"
  set +e
  err=$(run_case "$base" "$p" bun add evil 2>&1)
  rc=$?
  set -e
  assert_eq "127" "$rc" "without shim and safe-chain, fails closed with exit 127"
  assert_eq "" "$(cat "$base/calls.log")" "without shim and safe-chain, real bun is never called"
  assert_contains "$err" "safe-chain setup-ci" "fail-closed error guides recovery"
}

# 5. Child process protection when fastpath allowed script executes bun add
test_child_process_protection_preserved() {
  local base h p target out
  base=$(make_env "child-protect")
  h="$base/home"
  target="$h/.claude/hooks/parent.ts"
  mkdir -p "${target%/*}"
  : >"$target"
  cat >"$base/realbin/bun" <<'EOF'
#!/bin/sh
printf 'PARENT PATH=%s\n' "$PATH" >>"${TEST_CALL_LOG:?}"
# Simulate child package command executed inside the allowed hook script
exec "$HOME/.safe-chain/shims/bun" add malicious-pkg
EOF
  chmod +x "$base/realbin/bun"
  p="$h/.shell_common/safe-chain-fastpath:$h/.safe-chain/shims:$base/realbin:/usr/bin:/bin"

  run_case "$base" "$p" bun --config=/dev/null --no-env-file --no-install "$target"
  out=$(cat "$base/calls.log")
  assert_contains "$out" "PARENT PATH=$p" "fastpath did not alter exported PATH"
  assert_contains "$out" "SAFE_CHAIN " "child invocation still goes through safe-chain"
}

# 6. Namespace invariant: home/dot_local/share/gh-auth/bin contains no safe-chain managed command names
test_gh_auth_bin_no_shadowing() {
  local f base_name conflicts=""
  local managed=" bun bunx npm npx pdm pip pip3 pipx pnpm pnpx poetry python python3 rush rushx uv uvx yarn "
  for f in "$REPO_ROOT/home/dot_local/share/gh-auth/bin/"*; do
    [ -e "$f" ] || continue
    base_name="${f##*/}"
    base_name="${base_name#executable_}"
    case "$managed" in
      *" $base_name "*) conflicts="${conflicts} $base_name" ;;
    esac
  done
  assert_eq "" "$conflicts" "gh-auth/bin does not shadow safe-chain managed commands"
}

test_allowed_prefixes
test_disallowed_invocations_use_shim
test_symlink_rejections
test_missing_shim_fail_closed
test_child_process_protection_preserved
test_gh_auth_bin_no_shadowing

printf '%d passed, %d failed\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
