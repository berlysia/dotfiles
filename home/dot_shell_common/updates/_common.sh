#!/bin/sh
# shellcheck shell=sh
# shellcheck disable=SC3043,SC2154,SC3067

_shell_updates_start() {
  local cache now last bin dir count timeout_cmd name interval
  cache=${XDG_CACHE_HOME:-$HOME/.cache}/shell-updates
  now=$(date +%s) || return 0
  for name in chezmoi mise; do
    case $name in
      chezmoi) bin=$(command -v chezmoi) ;;
      mise) bin=$HOME/.local/bin/mise; [ -f "$bin" ] || bin= ;;
    esac
    if [ -n "$bin" ] && [ -s "$cache/$name.msg" ] && ! [ "$bin" -nt "$cache/$name.msg" ]; then
      cat "$cache/$name.msg"
    fi
  done
  timeout_cmd=
  if command -v timeout >/dev/null 2>&1; then timeout_cmd=timeout
  elif command -v gtimeout >/dev/null 2>&1; then timeout_cmd=gtimeout
  fi
  if [ -n "$timeout_cmd" ] && [ -f "$cache/dotfiles.dir" ]; then
    IFS= read -r dir < "$cache/dotfiles.dir"
    if [ -d "$dir" ]; then
      # shellcheck disable=SC1083
      count=$(GIT_OPTIONAL_LOCKS=0 "$timeout_cmd" 1 git -C "$dir" rev-list --count HEAD..@{u} 2>/dev/null) || count=
      case $count in ''|*[!0-9]*) ;; *) [ "$count" -gt 0 ] && printf "💡 dotfiles: %s commit(s) behind remote (run 'chezmoi update' to update)\n" "$count" ;; esac
    fi
  fi
  set --
  for name in chezmoi mise dotfiles; do
    case $name in
      chezmoi|dotfiles) command -v chezmoi >/dev/null 2>&1 || continue ;;
      mise) [ -f "$HOME/.local/bin/mise" ] || continue ;;
    esac
    last=0
    [ ! -f "$cache/$name.checked" ] || IFS= read -r last < "$cache/$name.checked"
    case $last in ''|*[!0-9]*) last=0 ;; esac
    case $name in dotfiles) interval=3600 ;; *) interval=86400 ;; esac
    [ $((now - last)) -ge "$interval" ] || continue
    if [ "$name" = dotfiles ] && [ -n "${SSH_CONNECTION:-}" ] && [ -n "${SHELL_SSH_AGENT_BRIDGE:-}" ] && [ "${SSH_AUTH_SOCK:-}" = "$SHELL_SSH_AGENT_BRIDGE" ]; then
      last=0
      [ ! -f "$cache/dotfiles.skipnote" ] || IFS= read -r last < "$cache/dotfiles.skipnote"
      case $last in ''|*[!0-9]*) last=0 ;; esac
      if [ $((now - last)) -ge 3600 ]; then
        if [ ! -L "$cache" ] && { [ ! -e "$cache" ] || [ -O "$cache" ]; } && mkdir -p "$cache"; then
          printf '%s\n' "$now" > "$cache/dotfiles.skipnote"
          printf '%s\n' '💡 dotfiles: SSH session; skipped remote check (1Password approval would appear on the Windows screen)'
        fi
      fi
      continue
    fi
    set -- "$@" "$name"
  done
  if [ "$#" -gt 0 ]; then
    ( ( if command -v setsid >/dev/null 2>&1; then
      setsid sh "$SHELL_COMMON/updates/worker.sh" "$@" </dev/null >/dev/null 2>&1
    else
      sh "$SHELL_COMMON/updates/worker.sh" "$@" </dev/null >/dev/null 2>&1
    fi ) & ) >/dev/null 2>&1
  fi
  return 0
}
