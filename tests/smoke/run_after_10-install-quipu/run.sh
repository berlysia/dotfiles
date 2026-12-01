#!/bin/bash
unset BASH_ENV
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
test_root=$(mktemp -d "${TMPDIR:-/tmp}/quipu-test.XXXXXX")
# A failing check exits through set -e without a message, and the install
# output lives under $test_root, which the EXIT trap deletes. Print both first
# so a rare failure (one seen while other tests ran) can be read afterwards.
failed_line='' failed_cmd=''
trap 'failed_line=$LINENO failed_cmd=$BASH_COMMAND' ERR
report_failure() {
  local rc=$?
  if [ "$rc" -ne 0 ]; then
    {
      echo "FAIL rc=$rc line=${failed_line:-?} cmd=${failed_cmd:-?}"
      echo "--- install output"
      cat "$test_root/output" 2>/dev/null || echo "(none)"
    } >&2
  fi
  rm -rf "$test_root"
}
trap report_failure EXIT
# Resolve the real node binary before HOME moves. When the caller's PATH holds
# only the mise shim (mise activate sets PATH per directory, and a script's own
# cd does not update it), the shim run under the fake HOME cannot trust the
# mise config and fails, so the installer sees no node 24 and skips the build.
real_node=$(mise which node 2>/dev/null || command -v node)
export HOME="$test_root/home" XDG_CONFIG_HOME="$test_root/config" XDG_CACHE_HOME="$test_root/cache" XDG_DATA_HOME="$test_root/data" XDG_STATE_HOME="$test_root/state"
mkdir -p "$HOME/.claude" "$test_root/bin" "$test_root/repo"
export CHEZMOI_QUIPU_SRC="$test_root/repo" CHEZMOI_QUIPU_HOME="$test_root/data"
export PATH="$test_root/bin:$PATH" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
cat >"$test_root/bin/node" <<STUB
#!/bin/bash
if [ "\${NODE_OLD:-0}" = 1 ] && [ "\${1:-}" = -p ]; then echo 22; else exec "$real_node" "\$@"; fi
STUB
cat >"$test_root/bin/pnpm" <<'STUB'
#!/bin/bash
echo "$*" >> "$HOME/pnpm.log"
if [ "${FAIL_BUILD:-0}" = 1 ] && [ "$1" = run ]; then exit 1; fi
if [ "$1" = run ]; then mkdir -p dist/src; echo cli > dist/src/cli.js; fi
STUB
cat >"$test_root/bin/mv" <<'STUB'
#!/bin/bash
for arg in "$@"; do [ "$arg" != -T ] || exit 1; done
exec /bin/mv "$@"
STUB
chmod +x "$test_root/bin/"*
chezmoi execute-template --source "$root/home" <"$root/home/.chezmoiscripts/run_after_10-install-quipu.sh.tmpl" >"$test_root/install"
chezmoi execute-template --source "$root/home" <"$root/home/.chezmoiscripts/run_after_zz-verify-provisioning.sh.tmpl" >"$test_root/verify"
git -C "$test_root/repo" init -q
git -C "$test_root/repo" config user.email test@example.invalid
git -C "$test_root/repo" config user.name Test
mkdir -p "$test_root/repo/skills/quipu/references" "$test_root/repo/skills/quipu-card"
for name in facts audience structure notation paragraph explain-first card; do echo "$name" >"$test_root/repo/skills/quipu/references/$name.md"; done
echo skill >"$test_root/repo/skills/quipu/SKILL.md"
echo card >"$test_root/repo/skills/quipu-card/SKILL.md"
commit() {
  git -C "$test_root/repo" add -A
  git -C "$test_root/repo" commit -qm "$1"
  git -C "$test_root/repo" rev-parse HEAD
}
install_quipu() { bash "$test_root/install" >"$test_root/output" 2>&1; }
h1=$(commit one)
install_quipu
[ "$(readlink "$test_root/data/quipu-active")" = "$test_root/data/quipu-builds/$h1" ]
[ ! -e "$HOME/.claude/.quipu-install-failed" ]
echo 'PASS first build'
: >"$HOME/pnpm.log"
install_quipu
[ ! -s "$HOME/pnpm.log" ]
echo 'PASS unchanged HEAD'
echo two >"$test_root/repo/change"
h2=$(commit two)
FAIL_BUILD=1 install_quipu
[ "$(readlink "$test_root/data/quipu-active")" = "$test_root/data/quipu-builds/$h1" ]
[ -z "$(find "$test_root/data/quipu-builds" -name '*.tmp.*' -print)" ]
grep -q '^reason=' "$HOME/.claude/.quipu-install-failed"
grep -q '^recover=' "$HOME/.claude/.quipu-install-failed"
if bash "$test_root/verify" >"$test_root/verify.out" 2>&1; then exit 1; fi
echo 'PASS failed build and verifier'
NODE_OLD=1 install_quipu
grep -q WARNING "$test_root/output"
[ "$(readlink "$test_root/data/quipu-active")" = "$test_root/data/quipu-builds/$h1" ]
echo 'PASS old node'
rm "$test_root/repo/skills/quipu-card/SKILL.md"
missing=$(commit missing)
install_quipu
[ "$(readlink "$test_root/data/quipu-active")" = "$test_root/data/quipu-builds/$h1" ]
[ -e "$HOME/.claude/.quipu-install-failed" ]
echo 'PASS missing required file'
git -C "$test_root/repo" checkout -q "$h2" -- skills/quipu-card/SKILL.md
h3=$(commit three)
install_quipu
[ "$(readlink "$test_root/data/quipu-active")" = "$test_root/data/quipu-builds/$h3" ]
echo 'PASS switch without mv -T'
echo four >"$test_root/repo/change"
h4=$(commit four)
install_quipu
[ -d "$test_root/data/quipu-builds/$h3" ] && [ -d "$test_root/data/quipu-builds/$h4" ] && [ ! -e "$test_root/data/quipu-builds/$h1" ]
echo 'PASS retention'
chezmoi execute-template --source "$root/home" <"$root/home/dot_local/bin/executable_quipu.tmpl" >"$test_root/wrapper"
if bash "$test_root/wrapper" >"$test_root/wrapper.out" 2>&1; then exit 1; fi
grep -q 'Recover with: chezmoi apply' "$test_root/wrapper.out"
echo 'PASS wrapper without active version'
mkdir -p "$test_root/extra/quipu" "$test_root/extra/quipu-card" "$test_root/extra/unapproved" "$test_root/private"
names=$(bash "$root/scripts/skill-inventory.sh" quipu-names)
args=()
while IFS= read -r name; do args+=(--private-skill "$test_root/extra/$name"); done <<<"$names"
allow=$(bash "$root/scripts/skill-inventory.sh" allow --md "$test_root/md" --self-skills-dir "$test_root/none" --commands-dir "$test_root/none" --private-dir "$test_root/private" "${args[@]}" --apm-lock "$test_root/lock" --chezmoi-external "$test_root/external")
[ "$allow" = '["quipu","quipu-card"]' ]
echo 'PASS unapproved skill excluded from allow'
