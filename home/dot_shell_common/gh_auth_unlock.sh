# shellcheck shell=sh
# Offer to unlock the gh credential agents when a human shell starts.
# Runs only when ~/.config/gh-auth/config.json has "promptOnShellStart": true
# (absent on agent-vm and on hosts without gh-auth, where this does nothing).
# Enter or Ctrl-C skips. Read from human.sh; defines no functions.
# shellcheck disable=SC2154 # SHELL_COMMON is set by init.sh / the rc preamble

_gh_auth_config="${XDG_CONFIG_HOME:-$HOME/.config}/gh-auth/config.json"
if [ -r "$_gh_auth_config" ] &&
  grep -Eq '"promptOnShellStart"[[:space:]]*:[[:space:]]*true' "$_gh_auth_config" &&
  [ -z "${CLAUDECODE:-}${CODEX_SANDBOX:-}${GEMINI_CLI:-}${CURSOR_AGENT:-}${AI_AGENT:-}" ] &&
  [ -t 0 ] && command -v bun >/dev/null 2>&1; then
  (
    trap 'echo; exit 0' INT
    _status=$(bun run --silent "$HOME/.local/share/gh-auth/shell-status.ts" 2>/dev/null)
    case "$_status" in
      *ghtkn=locked*)
        printf 'gh-auth: ghtkn (your repos) is locked. Unlock now? [y/N] ' >&2
        read -r _ans || _ans=
        case "$_ans" in [yY]*) ghk unlock mine ;; esac
        ;;
      *ghtkn=stopped*)
        echo "gh-auth: the ghtkn agent is not running; start it with: systemctl --user start ghtkn-agent.service" >&2
        ;;
    esac
    case "$_status" in
      *org=closed*)
        printf 'gh-auth: the org token is not loaded. Unlock now? [y/N] ' >&2
        read -r _ans || _ans=
        case "$_ans" in [yY]*) ghk unlock org ;; esac
        ;;
      *org=stopped*)
        echo "gh-auth: the org agent is not running; start it with: systemctl --user start gh-org-agent.service" >&2
        ;;
    esac
  )
fi
unset _gh_auth_config
