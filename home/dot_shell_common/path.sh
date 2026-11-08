#!/bin/sh
# Common PATH configuration for all shells

if [ -n "${WSL_DISTRO_NAME:-}" ] && [ -d /usr/lib/wsl/lib ]; then
  # shellcheck disable=SC2123 # PATH is intentionally extended
  case ":$PATH:" in *:/usr/lib/wsl/lib:*) :;; *) PATH="${PATH:+$PATH:}/usr/lib/wsl/lib";; esac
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
  "$PNPM_HOME"
)

# Function to add paths to PATH without duplication
# This function will be called by shell-specific scripts
add_to_path() {
  local new_path="$1"
  case ":$PATH:" in
    *":$new_path:"*) :;; # Already in PATH
    *) PATH="$new_path:$PATH";;
  esac
}

# Export the paths array for shell-specific handling
COMMON_PATHS=("${_common_paths[@]}")
