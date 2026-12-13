#!/bin/sh
# A WSL shell that wsl.exe did not start (one opened over SSH, or from a
# systemd unit) gets neither WSL_INTEROP nor the Windows directories on PATH,
# so Windows commands such as op.exe cannot start from it. This restores the
# two pieces keys and ope need to pick op.exe there.
#   $1  the WSL runtime directory (default /run/WSL), for tests
#   $2  the Windows Users directory (default /mnt/c/Users), for tests
# WSL_INTEROP: the newest <pid>_interop socket whose process is alive. PATH:
# the WinGet Links directory holding op.exe, appended (Linux commands keep
# priority), and only when exactly one Windows user has it.
wsl_restore_interop() {
  _wri_run=${1:-/run/WSL}
  _wri_users=${2:-/mnt/c/Users}
  if [ -z "${WSL_INTEROP:-}" ] && [ -d "$_wri_run" ]; then
    # shellcheck disable=SC2012 # ls -t gives the newest first; names are read line by line
    _wri_sock=$(
      ls -t "$_wri_run" 2>/dev/null | while IFS= read -r _wri_name; do
        case "$_wri_name" in (*_interop) ;; (*) continue ;; esac
        _wri_pid=${_wri_name%_interop}
        case "$_wri_pid" in ('' | *[!0-9]*) continue ;; esac
        if [ -S "$_wri_run/$_wri_name" ] && [ -d "/proc/$_wri_pid" ]; then
          printf '%s\n' "$_wri_run/$_wri_name"
          break
        fi
      done
    )
    if [ -n "$_wri_sock" ]; then
      WSL_INTEROP=$_wri_sock
      export WSL_INTEROP
    fi
  fi
  if ! command -v op.exe >/dev/null 2>&1 && [ -d "$_wri_users" ]; then
    # shellcheck disable=SC2012 # one name per line is enough here
    _wri_links=$(
      ls "$_wri_users" 2>/dev/null | while IFS= read -r _wri_user; do
        _wri_dir="$_wri_users/$_wri_user/AppData/Local/Microsoft/WinGet/Links"
        [ -f "$_wri_dir/op.exe" ] && printf '%s\n' "$_wri_dir"
      done
    )
    case "$_wri_links" in
      '' | *"
"*) ;; # none, or more than one user: do not guess
      *) PATH="${PATH:+$PATH:}$_wri_links" ;;
    esac
  fi
  unset _wri_run _wri_users _wri_sock _wri_links
}
