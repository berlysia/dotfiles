#!/bin/sh
# Common PATH configuration for all shells

if [ -n "${WSL_DISTRO_NAME:-}" ] && [ -d /usr/lib/wsl/lib ]; then
  # shellcheck disable=SC2123 # PATH is intentionally extended
  case ":${PATH:-}:" in *:/usr/lib/wsl/lib:*) :;; *) PATH="${PATH:+$PATH:}/usr/lib/wsl/lib";; esac
fi

# Define paths to add (as an array for easier maintenance)
# shellcheck disable=SC2154 # PNPM_HOME is exported in env.sh
_common_paths=(
  "$HOME/.local/bin"
  "$HOME/.local/.bin"
  "$HOME/.deno/bin"
  "$HOME/.moon/bin"
  "$HOME/.opencode/bin"
  "$HOME/.grok/bin"
  "$HOME/google-cloud-sdk/bin"
  "$HOME/workspace/depot_tools"
  "${GOPATH:-$HOME/go}/bin"
  "${PNPM_HOME:-}"
)

# Function to add paths to PATH without duplication
# This function will be called by shell-specific scripts
add_to_path() {
  local new_path="${1:-}"
  [ -n "$new_path" ] || return 0
  case ":${PATH:-}:" in
    *":$new_path:"*) :;; # Already in PATH
    *) PATH="${new_path}${PATH:+:$PATH}";;
  esac
}

# Remove all occurrences of a directory from PATH and prepend it once
promote_to_path() {
  local target="${1:-}"
  [ -n "$target" ] || return 0
  local rest="${PATH:-}"
  local seg=""
  local acc=""
  while [ -n "$rest" ]; do
    case "$rest" in
      *:*)
        seg="${rest%%:*}"
        rest="${rest#*:}"
        ;;
      *)
        seg="$rest"
        rest=""
        ;;
    esac
    [ -n "$seg" ] || continue
    [ "$seg" = "$target" ] && continue
    acc="${acc:+$acc:}$seg"
  done
  PATH="${target}${acc:+:$acc}"
}

# Apply all COMMON_PATHS entries once without duplication (bash and zsh)
apply_common_paths() {
  local p
  # shellcheck disable=SC2154,SC3054 # COMMON_PATHS is an array in bash/zsh callers
  for p in "${COMMON_PATHS[@]}"; do
    add_to_path "$p"
  done
  export PATH
}

# Export the paths array for shell-specific handling
COMMON_PATHS=("${_common_paths[@]}")
