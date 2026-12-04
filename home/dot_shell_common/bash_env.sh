# shellcheck shell=bash
# Lightweight initialization for non-login, non-interactive bash ($BASH_ENV).
# Must stay fast (~1ms), set -u safe, and produce zero stdout/stderr.

[ -n "${HOME:-}" ] || return 0

# Skip if init.sh or bash_env.sh already ran in this exact process.
# Not exported so child bash -c processes with narrowed PATH re-initialize.
if [ "${_SHELL_COMMON_INIT_PID:-}" = "$$" ] || [ "${_SHELL_COMMON_BASH_ENV_PID:-}" = "$$" ]; then
  return 0
fi
_SHELL_COMMON_BASH_ENV_PID="$$"

if [ -z "${SHELL_COMMON:-}" ]; then
  SHELL_COMMON="$HOME/.shell_common"
fi

# shellcheck source=/dev/null
[ -f "$SHELL_COMMON/is_human.sh" ] && . "$SHELL_COMMON/is_human.sh"

command -v is_human >/dev/null 2>&1 && is_human && clear_inherited_ai_env

# shellcheck source=/dev/null
[ -f "$SHELL_COMMON/env.sh" ] && . "$SHELL_COMMON/env.sh"

if command -v is_human >/dev/null 2>&1 && ! is_human && [ -f "$SHELL_COMMON/ai.env.sh" ]; then
  # shellcheck source=/dev/null
  . "$SHELL_COMMON/ai.env.sh"
fi

if [ -f "$SHELL_COMMON/path.sh" ]; then
  # shellcheck source=/dev/null
  . "$SHELL_COMMON/path.sh"
  command -v apply_common_paths >/dev/null 2>&1 && apply_common_paths

  if command -v add_to_path >/dev/null 2>&1; then
    [ -d "$HOME/.cargo/bin" ] && add_to_path "$HOME/.cargo/bin"
    case "${OSTYPE:-}" in
      darwin*)
        [ -d /opt/homebrew/bin ] && add_to_path /opt/homebrew/bin
        [ -d /opt/homebrew/sbin ] && add_to_path /opt/homebrew/sbin
        [ -d /usr/local/bin ] && add_to_path /usr/local/bin
        ;;
      linux*)
        [ -d /snap/bin ] && add_to_path /snap/bin
        ;;
    esac
  fi
  if command -v promote_to_path >/dev/null 2>&1; then
    [ -d "$HOME/.local/share/mise/shims" ] && promote_to_path "$HOME/.local/share/mise/shims"

    [ -d "$HOME/.safe-chain/shims" ] && promote_to_path "$HOME/.safe-chain/shims"
    if { [ -d "$HOME/.safe-chain/shims" ] || command -v safe-chain >/dev/null 2>&1; } &&
      [ -d "$SHELL_COMMON/safe-chain-fastpath" ]; then
      promote_to_path "$SHELL_COMMON/safe-chain-fastpath"
    fi
    [ -d "$HOME/.local/share/gh-auth/bin" ] && promote_to_path "$HOME/.local/share/gh-auth/bin"
    # Cloud VM only (docs/cloud-dev.md): gh wrapper that supplies the GitHub App token.
    [ -d "$HOME/.local/share/cloud-dev/bin" ] && promote_to_path "$HOME/.local/share/cloud-dev/bin"
  fi
  export PATH
fi

# shellcheck source=/dev/null
[ -f "$SHELL_COMMON/functions.sh" ] && . "$SHELL_COMMON/functions.sh"
return 0
