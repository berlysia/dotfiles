#!/bin/sh
# shellcheck shell=sh
# shellcheck disable=SC3043
# keys gh / keys ssh states for the prompts: sets PROMPT_AUTH_GH_{MINE,ORG,PAT} and
# PROMPT_AUTH_SSH to ok | off | warn, or empty where the part does not apply.
# Called right before drawing, with the previous command line as $1.
# ssh is asked at every prompt (one socket query, about 3 ms). gh is not:
# shell-status.ts starts bun (about 30 ms), so its answer is kept for 30 s in
# shell variables and dropped only after a command line containing `keys gh`,
# `keys unlock` or `keys lock` (the last two act on gh too).

# The host OS is decided once, while this file is read: the prompt runs this
# function before every line, and a uname per prompt would be a process each time.
_PROMPT_AUTH_OS=$(uname -s) # ssh-route-seam

__prompt_auth_status() {
  local previous_status=$? command_line="${1-}" now auth_output mine org pat result route_sock
  PROMPT_AUTH_GH_MINE='' PROMPT_AUTH_GH_ORG='' PROMPT_AUTH_GH_PAT='' PROMPT_AUTH_SSH=''
  if [ -r "$HOME/.config/gh-auth/config.json" ] &&
    grep -Eq '"promptOnShellStart"[[:space:]]*:[[:space:]]*true' "$HOME/.config/gh-auth/config.json"; then
    if command -v bun >/dev/null 2>&1 && [ -f "$HOME/.local/share/gh-auth/shell-status.ts" ]; then
      now=$(date +%s)
      case "$command_line" in *"keys gh"* | *"keys unlock"* | *"keys lock"*) _PROMPT_AUTH_TIME= ;; esac
      if [ -z "${_PROMPT_AUTH_TIME:-}" ] || [ "$now" -lt "$_PROMPT_AUTH_TIME" ] || [ $((now - _PROMPT_AUTH_TIME)) -ge 30 ]; then
        auth_output=$(bun --config=/dev/null --no-env-file --no-install run --silent "$HOME/.local/share/gh-auth/shell-status.ts" 2>/dev/null) || auth_output=
        mine='' org='' pat=''
        read -r mine org pat <<END_STATUS
$auth_output
END_STATUS
        case "$mine:$org:$pat" in
          ghtkn=*:org=*:pat=*) mine=${mine#ghtkn=}; org=${org#org=}; pat=${pat#pat=} ;;
          *) mine='' org='' pat='' ;;
        esac
        _PROMPT_AUTH_MINE=warn _PROMPT_AUTH_ORG=warn _PROMPT_AUTH_PAT=warn
        case "$mine" in unlocked|locked|stopped|unknown) ;; *) mine= ;; esac
        case "$org" in token|closed|stopped|no-answer) ;; *) org= ;; esac
        case "$pat" in token|closed|stopped|no-answer) ;; *) pat= ;; esac
        if [ -n "$mine" ] && [ -n "$org" ] && [ -n "$pat" ]; then
          case "$mine" in unlocked) _PROMPT_AUTH_MINE=ok ;; locked) _PROMPT_AUTH_MINE=off ;; esac
          case "$org" in token) _PROMPT_AUTH_ORG=ok ;; closed) _PROMPT_AUTH_ORG=off ;; esac
          case "$pat" in token) _PROMPT_AUTH_PAT=ok ;; closed) _PROMPT_AUTH_PAT=off ;; esac
        fi
        _PROMPT_AUTH_TIME=$now
      fi
      PROMPT_AUTH_GH_MINE=$_PROMPT_AUTH_MINE PROMPT_AUTH_GH_ORG=$_PROMPT_AUTH_ORG PROMPT_AUTH_GH_PAT=$_PROMPT_AUTH_PAT
    fi
    route_sock=
    if [ "$_PROMPT_AUTH_OS" = Darwin ]; then
      [ -n "${HOME:-}" ] && route_sock="$HOME/.cache/ssh-route/run/agent.sock"
    elif [ -n "${XDG_RUNTIME_DIR:-}" ]; then
      route_sock="$XDG_RUNTIME_DIR/ssh-route/agent.sock"
    fi
    if [ -r "$HOME/.local/share/ssh-route/lib/route.sh" ] && [ -n "$route_sock" ] &&
      command -v ssh-add >/dev/null 2>&1 && command -v time_limit_available >/dev/null 2>&1 && time_limit_available; then
      ( SSH_AUTH_SOCK="$route_sock"; export SSH_AUTH_SOCK
        time_limit "${SSH_ROUTE_STATUS_TIMEOUT:-1}" ssh-add -l >/dev/null 2>&1 )
      result=$?
      # A Mac never uses a forwarded agent for git.
      if [ "$result" -ne 0 ] && [ "$_PROMPT_AUTH_OS" != Darwin ] && [ -n "${SSH_CONNECTION:-}" ] && command -v bash >/dev/null 2>&1 &&
        SSH_ROUTE_AGENT_TIMEOUT="${SSH_ROUTE_STATUS_TIMEOUT:-1}" bash -c '. "$1" && route_is_forwarded_agent && route_agent_holds_listed_key' _ "$HOME/.local/share/ssh-route/lib/route.sh" 2>/dev/null; then
        result=0
      fi
      case "$result" in 0) PROMPT_AUTH_SSH=ok ;; 1) PROMPT_AUTH_SSH=off ;; 2|124) PROMPT_AUTH_SSH=warn ;; esac
    fi
  fi
  return "$previous_status"
}
