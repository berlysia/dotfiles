#!/usr/bin/env bash
# Entry point GitHub Codespaces runs from the dotfiles clone (docs/cloud-dev.md). Anywhere else it does
# nothing: hosts install chezmoi themselves (README), and the cloud VM gets it from cloud-dev/cloud-init.yaml.
#
# chezmoi is pinned and its tarball is checked against the sha256 recorded here, not against a checksums
# file fetched from the same release, so a swapped release asset is refused.
set -euo pipefail

CHEZMOI_VERSION=2.73.3
SHA256_LINUX_AMD64=6e5827598cbfc02d132b04f95b5ea10efb5b79230e2a4a0e52df4af144a8ee9f
SHA256_LINUX_ARM64=c9e6a6e71eb5291018e161a8426d7c313cd2e8553c2ca4029511fec2a33bc28c

main() {
  if [ "${CODESPACES:-}" != "true" ]; then
    echo "install.sh: not in GitHub Codespaces; nothing to do" >&2
    return 0
  fi

  local repo arch expected tarball work bin_dir
  repo="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  case "$(uname -m)" in
    x86_64) arch=amd64 expected=$SHA256_LINUX_AMD64 ;;
    aarch64 | arm64) arch=arm64 expected=$SHA256_LINUX_ARM64 ;;
    *)
      echo "install.sh: unsupported architecture $(uname -m)" >&2
      return 1
      ;;
  esac

  tarball="chezmoi_${CHEZMOI_VERSION}_linux_${arch}.tar.gz"
  work="$(mktemp -d)"
  trap 'rm -rf -- "$work"' RETURN
  curl --proto '=https' --proto-redir '=https' -fsSL -o "$work/$tarball" \
    "https://github.com/twpayne/chezmoi/releases/download/v${CHEZMOI_VERSION}/${tarball}"
  if [ "$(sha256sum "$work/$tarball" | cut -d' ' -f1)" != "$expected" ]; then
    echo "install.sh: sha256 mismatch for $tarball; refusing to run it" >&2
    return 1
  fi

  bin_dir="$HOME/.local/bin"
  mkdir -p "$bin_dir"
  tar -xzf "$work/$tarball" -C "$work" chezmoi
  install -m 0755 "$work/chezmoi" "$bin_dir/chezmoi"
  # Run scripts call `chezmoi execute-template` without --source, so the clone must sit at chezmoi's default
  # source path. The repository root carries .chezmoiroot, so chezmoi finds home/ by itself.
  local default_source="${XDG_DATA_HOME:-$HOME/.local/share}/chezmoi"
  if [ ! -e "$default_source" ]; then
    mkdir -p "$(dirname "$default_source")"
    ln -s "$repo" "$default_source"
  fi
  "$bin_dir/chezmoi" init --apply --source "$default_source"
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
