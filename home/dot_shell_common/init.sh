# Common shell initialization script for both zsh and bash

# Detect current shell
# shellcheck disable=SC2206
if [ -n "${ZSH_VERSION:-}" ]; then
  CURRENT_SHELL="zsh"
elif [ -n "${BASH_VERSION:-}" ]; then
  CURRENT_SHELL="bash"
else
  CURRENT_SHELL="sh" # Fallback
fi

# Not exported: lets .bashrc and bash_env.sh tell whether init.sh ran in this very process
_SHELL_COMMON_INIT_PID="$$"

# Set common directory path
if [ -z "${SHELL_COMMON:-}" ]; then
  # Default path for deployed files
  SHELL_COMMON="$HOME/.shell_common"
fi

# shellcheck source=/dev/null
[ -f "$SHELL_COMMON/is_human.sh" ] && . "$SHELL_COMMON/is_human.sh"

# A human shell may have inherited AI values from an AI-judged parent; env.sh below re-sets EDITOR.
command -v is_human >/dev/null 2>&1 && is_human && clear_inherited_ai_env

# Load common environment variables
# shellcheck source=/dev/null # env.sh is rendered from env.sh.tmpl by chezmoi apply
[ -f "$SHELL_COMMON/env.sh" ] && . "$SHELL_COMMON/env.sh"

# AI-only environment; must come after env.sh to override it. Missing is_human falls to human.
if command -v is_human >/dev/null 2>&1 && ! is_human && [ -f "$SHELL_COMMON/ai.env.sh" ]; then
  # shellcheck source=/dev/null
  . "$SHELL_COMMON/ai.env.sh"
fi

# Load common path settings
if [ -f "$SHELL_COMMON/path.sh" ]; then
  # shellcheck source=/dev/null
  . "$SHELL_COMMON/path.sh"
  apply_common_paths
fi

# Load common functions
[ -f "$SHELL_COMMON/functions.sh" ] && . "$SHELL_COMMON/functions.sh"

if [ -n "${SHELL_SSH_AGENT_BRIDGE:-}" ] && [ "${SSH_AUTH_SOCK:-}" != "$SHELL_SSH_AGENT_BRIDGE" ]; then
  unset SHELL_SSH_AGENT_BRIDGE
fi

# Load OS-specific common settings
case "$(uname -s)" in
  Darwin*)
    # macOS
    [ -f "$SHELL_COMMON/darwin.sh" ] && . "$SHELL_COMMON/darwin.sh"
    ;;
  Linux*)
    # Linux
    [ -f "$SHELL_COMMON/linux.sh" ] && . "$SHELL_COMMON/linux.sh"
    # WSL detection
    # shellcheck disable=SC2263 # plain grep is wanted; color aliases live in the human layer and are not defined here
    if grep -q microsoft /proc/version 2>/dev/null; then
      # Not started by wsl.exe (SSH, systemd): bring back Windows interop and op.exe.
      if [ -z "${WSL_DISTRO_NAME:-}" ] && [ -f "$SHELL_COMMON/wsl_interop.sh" ]; then
        # shellcheck source=/dev/null
        . "$SHELL_COMMON/wsl_interop.sh"
        wsl_restore_interop
      fi
      if [ -x "$HOME/.local/bin/wsl2-ssh-agent" ] && [ -f "$SHELL_COMMON/wsl_ssh_agent.sh" ]; then
        . "$SHELL_COMMON/wsl_ssh_agent.sh"
        if ! wsl_forwarded_agent_available; then
          if initialize_wsl_ssh_agent "$HOME/.local/bin/wsl2-ssh-agent"; then
            SHELL_SSH_AGENT_BRIDGE=${SSH_AUTH_SOCK:-}
            export SHELL_SSH_AGENT_BRIDGE
          fi
        fi
      fi
      export BROWSER=wslview
    fi
    ;;
  MINGW* | MSYS* | CYGWIN*)
    # Windows
    [ -f "$SHELL_COMMON/windows.sh" ] && . "$SHELL_COMMON/windows.sh"
    ;;
esac

# Load common tool integrations
[ -f "$SHELL_COMMON/tools.sh" ] && . "$SHELL_COMMON/tools.sh"

# Aikido Safe Chain: wrap package managers with malware scanning, in every shell (AI included).
# When official setup-ci shims exist (~/.safe-chain/shims), skip init-posix.sh to avoid
# double-wrapping and chpwd hook latency (~70ms). Fall back to init-posix.sh only if shims
# have not been generated yet.
if [ ! -d "$HOME/.safe-chain/shims" ] && [ -f "$HOME/.safe-chain/scripts/init-posix.sh" ]; then
  _sc_prev_path=$PATH
  # shellcheck source=/dev/null
  . "$HOME/.safe-chain/scripts/init-posix.sh"
  case ":$_sc_prev_path:" in
    *":$HOME/.safe-chain/bin:"*) PATH=$_sc_prev_path ;;
  esac
  unset _sc_prev_path
fi

# Shell-specific tool activations
# shellcheck disable=SC2154
if [ "${HAS_MISE:-}" = "1" ] && [ -f "$HOME/.local/bin/mise" ]; then
  if [ "$CURRENT_SHELL" = "zsh" ]; then
    eval "$("$HOME"/.local/bin/mise activate zsh)"
    eval "$("$HOME"/.local/bin/mise hook-env -s zsh)"
  else
    eval "$("$HOME"/.local/bin/mise activate bash)"
    eval "$("$HOME"/.local/bin/mise hook-env -s bash)"
  fi
fi

# Load Rust/Cargo environment
if [ -f "$HOME/.cargo/env" ]; then
  # shellcheck source=/dev/null # installed by rustup, outside this repository
  . "$HOME/.cargo/env"
fi

# shellcheck disable=SC2154
if [ "${HAS_OPAM:-}" = "1" ] && type opam >/dev/null 2>&1; then
  eval "$(opam env)"
fi

# Guarantee wrapper precedence ahead of mise shims / tool bins regardless of incoming PATH order
if command -v promote_to_path >/dev/null 2>&1; then
  [ -d "$HOME/.safe-chain/shims" ] && promote_to_path "$HOME/.safe-chain/shims"
  if { [ -d "$HOME/.safe-chain/shims" ] || command -v safe-chain >/dev/null 2>&1; } &&
    [ -d "$SHELL_COMMON/safe-chain-fastpath" ]; then
    promote_to_path "$SHELL_COMMON/safe-chain-fastpath"
  fi
  [ -d "$HOME/.local/share/gh-auth/bin" ] && promote_to_path "$HOME/.local/share/gh-auth/bin"
  # Cloud VM only (docs/cloud-dev.md): gh wrapper that supplies the GitHub App token.
  [ -d "$HOME/.local/share/cloud-dev/bin" ] && promote_to_path "$HOME/.local/share/cloud-dev/bin"
  export PATH
fi
