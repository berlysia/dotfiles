#!/usr/bin/env bash
unset BASH_ENV
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
test_root=$(mktemp -d "${TMPDIR:-/tmp}/quipu-verify.XXXXXX")
trap 'rm -rf "$test_root"' EXIT
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
fixture_home="$test_root/home"
fixture_data="$test_root/data"
mkdir -p "$fixture_home/.claude" "$fixture_data/quipu-active"
chezmoi execute-template --source "$root/home" <"$root/home/.chezmoiscripts/run_after_zz-verify-provisioning.sh.tmpl" >"$test_root/verify"
chezmoi execute-template --source "$root/home" <"$root/home/.chezmoiscripts/run_after_10-install-quipu.sh.tmpl" >"$test_root/install"
for target in .claude/skills .codex/skills .gemini/config/skills; do
    for entry in tanteki koncise japanese-tech-writing; do
        mkdir -p "$fixture_home/$target/$entry/references" "$fixture_home/$target/quipu/references"
        printf '# %s\n\n規範: facts, notation\n' "$entry" >"$fixture_home/$target/$entry/SKILL.md"
        printf 'see ../quipu/references/paragraph.md\n' >"$fixture_home/$target/$entry/references/nested.md"
    done
    for ref in facts notation paragraph; do
        printf '%s\n' "$ref" >"$fixture_home/$target/quipu/references/$ref.md"
    done
done
verify() {
    rc=0
    env HOME="$fixture_home" CHEZMOI_QUIPU_HOME="$fixture_data" bash "$test_root/verify" >"$test_root/output" 2>&1 || rc=$?
}
verify
[ "$rc" = 0 ]
echo 'PASS all three deployments have their references'
for target in .claude/skills .codex/skills .gemini/config/skills; do
    missing="$fixture_home/$target/quipu/references/notation.md"
    rm "$missing"
    verify
    [ "$rc" = 1 ]
    grep -Fq "$missing" "$test_root/output"
    grep -Fq 'Recover with: chezmoi apply' "$test_root/output"
    printf 'notation\n' >"$missing"
    echo "PASS missing notation in $target only"
done
rm "$fixture_home/.claude/skills/quipu/references/paragraph.md"
verify
[ "$rc" = 1 ]
grep -Fq '/quipu/references/paragraph.md' "$test_root/output"
echo 'PASS nested entry references are checked'

# Exercise the actual first-build failure path while a legacy skill is still deployed.
rm -r "$fixture_data/quipu-active"
legacy_skill="ja-"core
mkdir -p "$fixture_home/.claude/skills/$legacy_skill" "$test_root/bin" "$test_root/repo"
printf '# legacy card\n' >"$fixture_home/.claude/skills/$legacy_skill/SKILL.md"
git -C "$test_root/repo" init -q
git -C "$test_root/repo" -c user.name=Test -c user.email=test@example.invalid commit --allow-empty -qm first
cat >"$test_root/bin/mise" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
cat >"$test_root/bin/pnpm" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = run ]; then exit 1; fi
STUB
# Pin node to the real binary, resolved with the caller's HOME: when PATH holds
# only the mise shim, the shim fails under the fixture HOME and the installer
# would stop at its node version check instead of reaching the build failure.
real_node=$(mise which node 2>/dev/null || command -v node)
cat >"$test_root/bin/node" <<STUB
#!/usr/bin/env bash
exec "$real_node" "\$@"
STUB
chmod +x "$test_root/bin/mise" "$test_root/bin/pnpm" "$test_root/bin/node"
env HOME="$fixture_home" CHEZMOI_QUIPU_HOME="$fixture_data" CHEZMOI_QUIPU_SRC="$test_root/repo" \
    PATH="$test_root/bin:$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    bash "$test_root/install" >"$test_root/install-output" 2>&1
[ ! -d "$fixture_data/quipu-active" ]
grep -Fq 'quipu build failed' "$fixture_home/.claude/.quipu-install-failed"
verify
[ "$rc" = 1 ]
grep -Fq '[quipu-install]' "$test_root/output"
grep -Fq 'Recover with: chezmoi apply' "$test_root/output"
if grep -Fq '[quipu-skills]' "$test_root/output"; then exit 1; fi
echo 'PASS failed first build reports its marker and skips deployed references'
