# shellcheck shell=sh
# Report the gh credential agents' status when a human shell starts.
# Runs only when ~/.config/gh-auth/config.json has "promptOnShellStart": true
# (absent on agent-vm and on hosts without gh-auth, where this does nothing).
# Read from human.sh; defines no functions.
# shellcheck disable=SC2154 # SHELL_COMMON is set by init.sh / the rc preamble

_gh_auth_config="${XDG_CONFIG_HOME:-$HOME/.config}/gh-auth/config.json"
if [ -r "$_gh_auth_config" ] &&
  grep -Eq '"promptOnShellStart"[[:space:]]*:[[:space:]]*true' "$_gh_auth_config" &&
  [ -z "${CLAUDECODE:-}${CODEX_SANDBOX:-}${GEMINI_CLI:-}${CURSOR_AGENT:-}${AI_AGENT:-}" ] &&
  [ -t 0 ] && command -v bun >/dev/null 2>&1; then
  (
    _status=$(bun --config=/dev/null --no-env-file --no-install run --silent "$HOME/.local/share/gh-auth/shell-status.ts" 2>/dev/null)
    _notice=
    case "$_status" in
      *ghtkn=locked*)
        _notice='mine=locked'
        ;;
      *ghtkn=stopped*)
        _notice='mine=stopped (systemctl --user start ghtkn-agent.service)'
        ;;
    esac
    case "$_status" in
      *org=closed*)
        _notice="${_notice}${_notice:+ }org=closed"
        ;;
      *org=stopped*)
        _notice="${_notice}${_notice:+ }org=stopped (systemctl --user start gh-org-agent.service)"
        ;;
    esac
    if [ -n "$_notice" ]; then
      printf 'gh-auth: %s (unlock: ghk unlock)\n' "$_notice" >&2
    fi
  )
fi
unset _gh_auth_config
