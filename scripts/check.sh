#!/usr/bin/env bash
# Fast checks for the changes since a base commit, for a session to run before it ends a turn.
#
# Claude Projects threads run this from the Stop hook of the projects-instructions plugin
# (plugins/projects-instructions/hooks/stop-check.mjs). They merge their own PRs, and a CI run
# per PR does not fit the budget, so this is the check that stands before the merge.
#
# It runs what the pre-commit hook runs, over everything that differs from the base instead of
# the index: the format of the changed files, oxlint, shellcheck on the changed files, tsc when
# a TypeScript file changed, and the unit tests related to the changed paths. The slow suites
# (perf, heavy) are left out.
#
# CHECK_BASE: the commit to compare with. Without it, the merge base with origin's default
# branch.
#
# Exit codes: 0 all passed / 1 something failed (a summary of the failures comes last).

set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

base="${CHECK_BASE:-}"
if [ -z "$base" ]; then
    for ref in origin/HEAD origin/master origin/main; do
        base=$(git merge-base HEAD "$ref" 2>/dev/null) && break
    done
fi
if [ -z "$base" ]; then
    echo "check.sh: no base commit (set CHECK_BASE)" >&2
    exit 1
fi

list=$(mktemp)
trap 'rm -f "$list"' EXIT
# Tracked changes against the base, working tree included, then untracked files as additions.
git diff --name-status -z --no-renames "$base" >"$list"
git ls-files --others --exclude-standard -z | while IFS= read -r -d '' path; do
    printf 'A\0%s\0' "$path"
done >>"$list"

changed=()
while IFS= read -r -d '' status && IFS= read -r -d '' path; do
    [ "$status" = D ] && continue
    changed+=("$path")
done <"$list"

if [ ! -s "$list" ]; then
    echo "check.sh: nothing changed since ${base:0:12}"
    exit 0
fi

failed=()
step() {
    local name=$1
    shift
    echo "== $name"
    if ! "$@"; then
        failed+=("$name")
    fi
}

if [ ! -d node_modules ]; then
    echo "== bun install"
    bun install --frozen-lockfile --ignore-scripts >/dev/null || failed+=("bun install")
fi

if [ ${#changed[@]} -gt 0 ]; then
    step "format (oxfmt)" bun run --silent format:files --check "${changed[@]}"
fi
step "lint (oxlint)" bun run --silent lint:oxlint --quiet

if [ ${#changed[@]} -gt 0 ]; then
    echo "== shellcheck"
    rc=0
    ./scripts/lint-shell.sh "${changed[@]}" || rc=$?
    case "$rc" in
        0) ;;
        2) echo "shellcheck could not run here; CI's lint is the check for shell files" ;;
        *) failed+=("shellcheck") ;;
    esac
fi

if grep -qE '\.(ts|tsx|mts|cts)$' < <(printf '%s\n' "${changed[@]}"); then
    step "typecheck (tsc)" bun run --silent typecheck
fi

step "unit tests (related)" bun run --silent test "--related-staged=$list"

echo
if [ ${#failed[@]} -eq 0 ]; then
    echo "check.sh: all passed (base ${base:0:12})"
    exit 0
fi
echo "check.sh: failed: ${failed[*]}"
exit 1
