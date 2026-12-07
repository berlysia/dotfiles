#!/bin/bash
# The casm dependency installer: installs on every apply, records a failure for
# the verifier, and restarts a running casm web (never casm hub) only when the
# clone moved to another commit. pnpm and systemctl are stubs that log their
# arguments; the real home is never touched.
unset BASH_ENV
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
test_root=$(mktemp -d "${TMPDIR:-/tmp}/casm-deps-test.XXXXXX")
report_failure() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    { echo "FAIL rc=$rc"; cat "$test_root/output" 2>/dev/null; } >&2
  fi
  rm -rf "$test_root"
}
trap report_failure EXIT
export HOME="$test_root/home" XDG_CONFIG_HOME="$test_root/config" XDG_CACHE_HOME="$test_root/cache" XDG_DATA_HOME="$test_root/data" XDG_STATE_HOME="$test_root/state"
mkdir -p "$HOME/.claude" "$test_root/bin" "$test_root/repo"
export CHEZMOI_CASM_SRC="$test_root/repo"
export PATH="$test_root/bin:$PATH" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
cat >"$test_root/bin/pnpm" <<'STUB'
#!/bin/bash
echo "$PWD $*" >> "$HOME/pnpm.log"
[ "${FAIL_INSTALL:-0}" != 1 ]
STUB
# Linux path only: uname reports Linux so the systemd branch runs everywhere.
cat >"$test_root/bin/uname" <<'STUB'
#!/bin/bash
echo Linux
STUB
cat >"$test_root/bin/systemctl" <<'STUB'
#!/bin/bash
echo "$*" >> "$HOME/systemctl.log"
case "$*" in
  *is-active*casm-web*) [ "${WEB_ACTIVE:-1}" = 1 ] ;;
  *is-active*casm-hub*) [ "${HUB_ACTIVE:-1}" = 1 ] ;;
  *) exit 0 ;;
esac
STUB
chmod +x "$test_root/bin/"*
chezmoi execute-template --source "$root/home" <"$root/home/.chezmoiscripts/run_after_10-install-casm-deps.sh.tmpl" >"$test_root/install"
chezmoi execute-template --source "$root/home" <"$root/home/.chezmoiscripts/run_after_zz-verify-provisioning.sh.tmpl" >"$test_root/verify"
git -C "$test_root/repo" init -q
git -C "$test_root/repo" config user.email test@example.invalid
git -C "$test_root/repo" config user.name Test
commit() {
  echo "$1" >"$test_root/repo/pnpm-lock.yaml"
  git -C "$test_root/repo" add -A
  git -C "$test_root/repo" commit -qm "$1"
}
install_deps() { bash "$test_root/install" >"$test_root/output" 2>&1; }
reset_logs() { : >"$HOME/pnpm.log"; : >"$HOME/systemctl.log"; }

commit one
reset_logs
install_deps
grep -qx "$test_root/repo install --frozen-lockfile" "$HOME/pnpm.log"
grep -q 'try-restart casm-web.service' "$HOME/systemctl.log"
! grep -q 'restart casm-hub' "$HOME/systemctl.log" || exit 1
grep -q 'casm hub still runs the previous commit' "$test_root/output"
grep -q 'casm upgrade --no-pull' "$test_root/output"
[ ! -e "$HOME/.claude/.casm-deps-install-failed" ]
echo 'PASS first install restarts a running casm web only'

reset_logs
install_deps
grep -q 'install --frozen-lockfile' "$HOME/pnpm.log"
! grep -q 'restart' "$HOME/systemctl.log" || exit 1
echo 'PASS unchanged HEAD installs again without a restart'

commit two
reset_logs
WEB_ACTIVE=0 install_deps
! grep -q 'try-restart' "$HOME/systemctl.log" || exit 1
echo 'PASS a stopped casm web is not started'

commit three
reset_logs
FAIL_INSTALL=1 install_deps
grep -q '^reason=pnpm-install-frozen-lockfile-failed' "$HOME/.claude/.casm-deps-install-failed"
! grep -q 'restart' "$HOME/systemctl.log" || exit 1
if bash "$test_root/verify" >"$test_root/verify.out" 2>&1; then exit 1; fi
grep -q '\[casm-deps\]' "$test_root/verify.out"
echo 'PASS failed install leaves casm web alone and fails the verifier'

reset_logs
install_deps
[ ! -e "$HOME/.claude/.casm-deps-install-failed" ]
grep -q 'try-restart casm-web.service' "$HOME/systemctl.log"
echo 'PASS recovery clears the marker and restarts on the new commit'

rm -rf "$test_root/repo/.git"
reset_logs
install_deps
[ ! -s "$HOME/pnpm.log" ]
echo 'PASS no clone skips'
