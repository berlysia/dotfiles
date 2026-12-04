#!/usr/bin/env bash
# Tests for the repository-root install.sh that GitHub Codespaces runs from the dotfiles clone.
set -euo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TEST_DIR/../.." && pwd)"
INSTALL="$REPO_ROOT/install.sh"
TMP_BASE=$(mktemp -d -t cloud-dev-install-XXXXXX)
trap 'rm -rf "$TMP_BASE"' EXIT
export RESULTS_FILE="$TMP_BASE/results"
: >"$RESULTS_FILE"
# shellcheck source=tests/cloud-dev/lib.sh
. "$TEST_DIR/lib.sh"

# setup_stubs <arch> <tarball_content>: curl writes a tarball holding a fake chezmoi that logs its argv;
# uname reports <arch>. The real checksum of the produced tarball is printed so a test can pin it.
setup_stubs() {
  local dir=$1 arch=$2 content=$3
  mkdir -p "$dir/bin" "$dir/pkg"
  printf '#!/bin/sh\necho "$@" >>"%s/chezmoi.log"\n# %s\n' "$dir" "$content" >"$dir/pkg/chezmoi"
  chmod +x "$dir/pkg/chezmoi"
  tar -czf "$dir/chezmoi.tar.gz" -C "$dir/pkg" chezmoi
  cat >"$dir/bin/curl" <<EOF
#!/bin/sh
echo "\$@" >>"$dir/curl.log"
out=""
while [ \$# -gt 0 ]; do case "\$1" in -o) out=\$2; shift 2 ;; *) shift ;; esac; done
cp "$dir/chezmoi.tar.gz" "\$out"
EOF
  cat >"$dir/bin/uname" <<EOF
#!/bin/sh
case "\$1" in -m) echo "$arch" ;; -s) echo Linux ;; *) echo Linux ;; esac
EOF
  chmod +x "$dir/bin/curl" "$dir/bin/uname"
}

run_install() { # dir env_assignments... ; runs from an unrelated cwd
  local dir=$1
  shift
  (cd "$dir" && env -u CODESPACES PATH="$dir/bin:$PATH" HOME="$dir/home" "$@" bash "$INSTALL")
}

test_noop_outside_codespaces() {
  local d="$TMP_BASE/noop" status=0
  setup_stubs "$d" x86_64 a
  run_install "$d" >/dev/null 2>&1 || status=$?
  assert_eq 0 "$status" "exit 0 without CODESPACES"
  assert_eq "no" "$([[ -e "$d/curl.log" ]] && echo yes || echo no)" "no download without CODESPACES"
  assert_eq "no" "$([[ -e "$d/chezmoi.log" ]] && echo yes || echo no)" "no chezmoi without CODESPACES"
}

test_checksum_mismatch_refuses() {
  local d="$TMP_BASE/bad" status=0
  setup_stubs "$d" x86_64 tampered
  run_install "$d" CODESPACES=true >/dev/null 2>&1 || status=$?
  assert_eq 1 "$status" "exit 1 on checksum mismatch"
  assert_eq "no" "$([[ -e "$d/chezmoi.log" ]] && echo yes || echo no)" "chezmoi not run on mismatch"
}

test_unknown_arch_refuses() {
  local d="$TMP_BASE/arch" status=0
  setup_stubs "$d" riscv64 a
  run_install "$d" CODESPACES=true >/dev/null 2>&1 || status=$?
  assert_eq 1 "$status" "exit 1 on unsupported architecture"
  assert_eq "no" "$([[ -e "$d/curl.log" ]] && echo yes || echo no)" "no download on unsupported architecture"
}

test_applies_with_source_next_to_install() {
  local d="$TMP_BASE/ok" status=0 sum
  setup_stubs "$d" x86_64 good
  sum=$(sha256sum "$d/chezmoi.tar.gz" | cut -d' ' -f1)
  # Source install.sh (it runs main only when executed) and pin the stub tarball's checksum.
  (cd "$d" && export CODESPACES=true PATH="$d/bin:$PATH" HOME="$d/home" && . "$INSTALL" && SHA256_LINUX_AMD64="$sum" && main) \
    >/dev/null 2>&1 || status=$?
  assert_eq 0 "$status" "exit 0 when the checksum matches"
  assert_contains "$(cat "$d/chezmoi.log" 2>/dev/null)" "init --apply --source $d/home/.local/share/chezmoi" "chezmoi init --apply from the default source path"
  assert_eq "$REPO_ROOT" "$(readlink "$d/home/.local/share/chezmoi")" "default source path links to the clone"
}

test_pinned_checksums_are_present() {
  local body
  body=$(cat "$INSTALL")
  assert_contains "$body" 'CHEZMOI_VERSION=2.73.3' "chezmoi version pinned"
  assert_contains "$body" '6e5827598cbfc02d132b04f95b5ea10efb5b79230e2a4a0e52df4af144a8ee9f' "linux amd64 checksum pinned"
  assert_contains "$body" 'c9e6a6e71eb5291018e161a8426d7c313cd2e8553c2ca4029511fec2a33bc28c' "linux arm64 checksum pinned"
}

for t in $(declare -F | awk '{print $3}' | grep '^test_'); do
  ("$t") </dev/null || record "FAIL $t (test aborted)"
done
failed=$(grep -c '^FAIL' "$RESULTS_FILE" || true)
grep '^FAIL' "$RESULTS_FILE" || true
printf '%d run, %d failed\n' "$(wc -l <"$RESULTS_FILE" | tr -d ' ')" "$failed"
[[ "$failed" -eq 0 ]]
