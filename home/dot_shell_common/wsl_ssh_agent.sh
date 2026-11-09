#!/bin/sh
# wsl2-ssh-agent defaults to the absolute path of Windows PowerShell.
initialize_wsl_ssh_agent() {
  if _wsl_ssh_agent_env=$("$1"); then
    eval "$_wsl_ssh_agent_env"
    unset _wsl_ssh_agent_env
  else
    unset _wsl_ssh_agent_env
    echo "wsl2-ssh-agent: could not start the Windows SSH Agent bridge" >&2
    return 1
  fi
}

wsl_forwarded_agent_available() {
  [ -n "${SSH_CONNECTION:-}" ] && [ -n "${SSH_AUTH_SOCK:-}" ] || return 1
  if [ -n "${SHELL_SSH_AGENT_BRIDGE:-}" ] && [ "$SSH_AUTH_SOCK" = "$SHELL_SSH_AGENT_BRIDGE" ]; then return 1; fi
  # shellcheck source=/dev/null
  [ -f "${SHELL_COMMON:-$HOME/.shell_common}/time_limit.sh" ] && . "${SHELL_COMMON:-$HOME/.shell_common}/time_limit.sh"
  command -v time_limit_available >/dev/null 2>&1 && time_limit_available || return 1
  time_limit "${SHELL_SSH_AGENT_TIMEOUT:-2}" ssh-add -l >/dev/null 2>&1
  _wsl_agent_status=$?
  [ "$_wsl_agent_status" -eq 0 ] || [ "$_wsl_agent_status" -eq 1 ]
}
