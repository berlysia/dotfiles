# shellcheck shell=sh
# WSL only: warn at shell start when WSLg's compositor (weston) keeps crashing.
# A crash loop leaves GUI prompts such as the GNOME Keyring unlock dialog unable to appear,
# so keyring clients (gh) wait for the prompt to time out. wsl --shutdown has cleared it.
# /mnt/wslg/stderr.log is recreated on every WSL boot, so the count is per boot.
# Read from human.sh; defines no functions so the AI/human shell split stays unchanged.

if [ -n "${WSL_DISTRO_NAME:-}" ]; then
  _wslg_log="${WSLG_HEALTH_LOG:-/mnt/wslg/stderr.log}"
  # A few restarts can be legitimate; the loop seen in practice was about 30 per hour.
  _wslg_threshold="${WSLG_HEALTH_THRESHOLD:-3}"
  if [ -r "$_wslg_log" ]; then
    _wslg_crashes=$(grep -c -E 'terminated with signal [0-9]+, .*/usr/bin/weston' "$_wslg_log" 2>/dev/null)
    if [ "${_wslg_crashes:-0}" -ge "$_wslg_threshold" ] 2>/dev/null; then
      printf '%s\n' \
        "warning: WSLg の weston がこの起動から ${_wslg_crashes} 回異常終了しています。" \
        "  keyring の解除ダイアログが出ず、gh などが待たされます。PowerShell で wsl --shutdown を実行してください。" >&2
    fi
  fi
  unset _wslg_log _wslg_threshold _wslg_crashes
fi
