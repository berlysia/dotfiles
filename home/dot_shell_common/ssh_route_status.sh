# shellcheck shell=sh
# Report at shell start when the ssh-agent that git authenticates with (the
# fixed socket of ssh-route) holds no key, is stopped or does not answer.
# Silent while it holds a key. Same switch and same human-shell conditions as
# gh_auth_unlock.sh: "promptOnShellStart": true in ~/.config/gh-auth/config.json,
# no AI agent, a terminal on stdin.
# Asks the agent with ssh-add directly, not through `keys ssh status`: starting bun
# would cost every shell start more than the one local socket query does.
# Read from human.sh; defines no functions of its own.

# shellcheck source=/dev/null
[ -f "${SHELL_COMMON:-$HOME/.shell_common}/time_limit.sh" ] && . "${SHELL_COMMON:-$HOME/.shell_common}/time_limit.sh"
if ! command -v has_ai_env >/dev/null 2>&1 &&
  [ -r "${SHELL_COMMON:-$HOME/.shell_common}/is_human.sh" ]; then
  # shellcheck source=/dev/null
  . "${SHELL_COMMON:-$HOME/.shell_common}/is_human.sh"
fi
# The host OS is decided once, here, while the file is read.
_ssh_route_os=$(uname -s) # ssh-route-seam
# The fixed socket: under HOME on a Mac (XDG_RUNTIME_DIR is not read there), under
# XDG_RUNTIME_DIR elsewhere. Empty when it cannot be derived.
_ssh_route_sock=
if [ "$_ssh_route_os" = Darwin ]; then
  # Only a Mac that has ssh-route deployed has anything to report.
  if [ -n "${HOME:-}" ] && [ -r "$HOME/.local/share/ssh-route/lib/route.sh" ]; then
    _ssh_route_sock="$HOME/.cache/ssh-route/run/agent.sock"
  fi
elif [ -n "${XDG_RUNTIME_DIR:-}" ]; then
  _ssh_route_sock="$XDG_RUNTIME_DIR/ssh-route/agent.sock"
fi
_ssh_route_config="$HOME/.config/gh-auth/config.json"
if [ -r "$_ssh_route_config" ] &&
  grep -Eq '"promptOnShellStart"[[:space:]]*:[[:space:]]*true' "$_ssh_route_config" &&
  {
    if command -v has_ai_env >/dev/null 2>&1; then
      ! has_ai_env
    else
      [ -z "${CLAUDECODE:-}${CODEX_SANDBOX:-}${GEMINI_CLI:-}${CURSOR_AGENT:-}${AI_AGENT:-}${ANTIGRAVITY_AGENT:-}" ]
    fi
  } &&
  [ -t 0 ] && [ -n "$_ssh_route_sock" ] && command -v ssh-add >/dev/null 2>&1 &&
  command -v time_limit_available >/dev/null 2>&1 && time_limit_available; then
  # A subshell, not a prefix assignment: time_limit is a shell function, and a
  # prefix assignment on a function call stays in the calling shell in some
  # shells. The human shell's own SSH_AUTH_SOCK (the 1Password bridge or a
  # forwarded agent) must not change here.
  (
    SSH_AUTH_SOCK="$_ssh_route_sock"
    export SSH_AUTH_SOCK
    time_limit "${SSH_ROUTE_STATUS_TIMEOUT:-1}" ssh-add -l >/dev/null 2>&1
  )
  case $? in
    1) _ssh_route_notice='agent=no-key' ;;
    2)
      if [ "$_ssh_route_os" = Darwin ]; then
        # launchd keeps the agent; there is no systemctl to name.
        _ssh_route_notice='agent=stopped'
      else
        _ssh_route_notice='agent=stopped (systemctl --user start ssh-route-agent)'
      fi
      ;;
    124) _ssh_route_notice='agent=no-answer' ;;
    # 0 holds a key. Anything else (ssh-add could not run) says nothing about
    # the agent, so nothing is reported.
    *) _ssh_route_notice= ;;
  esac
  # Over SSH, git-ssh-route authenticates with a forwarded agent that holds a
  # listed key and never asks the fixed agent: telling the user to unlock would
  # be wrong. route.sh is bash, so the same two tests run in a bash child, and
  # only when there is something to report.
  _ssh_route_lib="$HOME/.local/share/ssh-route/lib/route.sh"
  # A Mac never uses a forwarded agent for git, so there is nothing to exclude.
  if [ -n "$_ssh_route_notice" ] && [ "$_ssh_route_os" != Darwin ] && [ -n "${SSH_CONNECTION:-}" ] && [ -r "$_ssh_route_lib" ] &&
    command -v bash >/dev/null 2>&1 &&
    SSH_ROUTE_AGENT_TIMEOUT="${SSH_ROUTE_STATUS_TIMEOUT:-1}" bash -c \
      '. "$1" && route_is_forwarded_agent && route_agent_holds_listed_key' _ "$_ssh_route_lib" 2>/dev/null; then
    _ssh_route_notice=
  fi
  if [ -n "$_ssh_route_notice" ]; then
    printf 'ssh-route: %s (unlock: keys ssh unlock)\n' "$_ssh_route_notice" >&2
  fi
  unset _ssh_route_notice _ssh_route_lib
fi
unset _ssh_route_config _ssh_route_os _ssh_route_sock
