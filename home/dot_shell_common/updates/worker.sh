#!/bin/sh
# shellcheck shell=sh
# shellcheck disable=SC3067
trap '' HUP
# A server Mac authenticates git through git-ssh-route (ADR-0107). The seam line
# is the only value tests rewrite; no variable can choose the OS.
_ssh_route_os=$(uname -s) # ssh-route-seam
cache=${XDG_CACHE_HOME:-$HOME/.cache}/shell-updates
[ ! -L "$cache" ] || exit 0
if [ -e "$cache" ] && [ ! -O "$cache" ]; then exit 0; fi
mkdir -p "$cache" || exit 0
chmod 700 "$cache" || exit 0
now=$(date +%s) || exit 0
token="$$ $now"
lock=$cache/lock
if ! mkdir "$lock" 2>/dev/null; then
  old=$(cat "$lock/token" 2>/dev/null)
  if [ -n "$old" ]; then
    # shellcheck disable=SC2086
    set -- $old -- "$@"
    pid=$1; stamp=$2; shift 3
    case $pid:$stamp in *[!0-9:]*|:*|*:) exit 0 ;; esac
    if kill -0 "$pid" 2>/dev/null && [ $((now - stamp)) -lt 600 ]; then exit 0; fi
  else
    # A worker writes its token right after mkdir, so a young lock without one is
    # being taken. One that stays without a token was moved away by a reclaiming
    # worker mid-write and moved back; with no pid to probe, its age decides.
    [ -n "$(find "$lock" -maxdepth 0 -mmin +10 2>/dev/null)" ] || exit 0
  fi
  reclaim=$cache/lock.reclaim.$$
  mv "$lock" "$reclaim" 2>/dev/null || exit 0
  moved=$(cat "$reclaim/token" 2>/dev/null)
  if [ "$old" != "$moved" ]; then mv "$reclaim" "$lock" 2>/dev/null; exit 0; fi
  rm -rf "$reclaim"
  mkdir "$lock" 2>/dev/null || exit 0
fi
# Failing here means a reclaiming worker moved the lock away: the race was lost,
# like a failed mkdir above.
printf '%s\n' "$token" > "$lock/token.$$" 2>/dev/null || exit 0
mv "$lock/token.$$" "$lock/token" 2>/dev/null || exit 0
cleanup() {
  current=$(cat "$lock/token" 2>/dev/null)
  if [ "$current" = "$token" ]; then rm -rf "$lock"; fi
}
trap cleanup EXIT
trap 'exit 1' INT TERM
rm -rf "$cache"/lock.reclaim.*
# This script runs as its own `sh`, so it cannot rely on the parent's functions;
# SHELL_COMMON is exported by the shell rc files but not guaranteed here, so locate
# time_limit.sh relative to this file.
# shellcheck source=/dev/null
. "$(dirname "$0")/../time_limit.sh" || exit 0
have_time_limit=
time_limit_available && have_time_limit=1
scale=${SHELL_UPDATES_TIMEOUT_SCALE:-1}
seconds() { awk -v n="$1" -v s="$scale" 'BEGIN { print n * s }'; }
write_msg() {
  tmp=$(mktemp "$cache/.msg.XXXXXXXX") || return 1
  printf '%s' "$2" > "$tmp" && mv "$tmp" "$cache/$1.msg"
}
for name do
  case $name in chezmoi|mise|dotfiles) ;; *) continue ;; esac
  date +%s > "$cache/$name.checked"
  case $name in
    chezmoi)
      current=$(chezmoi --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
      response=$(curl -fsSL --max-time "$(seconds 5)" https://api.github.com/repos/twpayne/chezmoi/releases/latest 2>/dev/null) || continue
      latest=$(printf '%s\n' "$response" | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"v[0-9]+\.[0-9]+\.[0-9]+"' | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
      [ -n "$current" ] && [ -n "$latest" ] || continue
      if [ "$current" != "$latest" ]; then
        write_msg chezmoi "💡 chezmoi: New version v$latest available (current: v$current, run 'chezmoi upgrade' to update)
"
      else write_msg chezmoi ''; fi
      ;;
    mise)
      [ -n "$have_time_limit" ] || continue
      output=$(time_limit -k "$(seconds 5)" "$(seconds 10)" "$HOME/.local/bin/mise" --version 2>&1) || continue
      latest=$(printf '%s\n' "$output" | grep 'available' | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
      current=$(printf '%s\n' "$output" | head -1 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
      if [ -n "$latest" ] && [ -n "$current" ]; then
        write_msg mise "💡 mise: New version $latest available (current: $current, run 'mise self-update' to update)
"
      else write_msg mise ''; fi
      ;;
    dotfiles)
      if [ -n "$have_time_limit" ]; then
        ssh_command=ssh
        if [ "$_ssh_route_os" = Darwin ] && [ -x "$HOME/.local/bin/git-ssh-route" ]; then
          # git runs GIT_SSH_COMMAND through a shell: quote the path as one word.
          quoted=$(printf '%s' "$HOME/.local/bin/git-ssh-route" | sed "s/'/'\\\\''/g")
          ssh_command="'$quoted'"
        fi
        GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND="$ssh_command -o BatchMode=yes -o ConnectTimeout=10" time_limit -k "$(seconds 5)" "$(seconds 60)" chezmoi git fetch -- --quiet >/dev/null 2>&1 || :
        chezmoi source-path > "$cache/dotfiles.dir"
      fi
      ;;
  esac
done
