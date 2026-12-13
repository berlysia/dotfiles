# shellcheck shell=sh
# Report the gh credential agents' status when a human shell starts.
# Runs only when ~/.config/gh-auth/config.json has "promptOnShellStart": true
# (absent on agent-vm and on hosts without gh-auth, where this does nothing).
# Read from human.sh; helper functions stay inside its subshell.
# shellcheck disable=SC2154 # SHELL_COMMON is set by init.sh / the rc preamble

_gh_auth_config="$HOME/.config/gh-auth/config.json"
if ! command -v has_ai_env >/dev/null 2>&1 &&
  [ -r "${SHELL_COMMON:-$HOME/.shell_common}/is_human.sh" ]; then
  # shellcheck source=/dev/null
  . "${SHELL_COMMON:-$HOME/.shell_common}/is_human.sh"
fi
if [ -r "$_gh_auth_config" ] &&
  grep -Eq '"promptOnShellStart"[[:space:]]*:[[:space:]]*true' "$_gh_auth_config" &&
  {
    if command -v has_ai_env >/dev/null 2>&1; then
      ! has_ai_env
    else
      [ -z "${CLAUDECODE:-}${CODEX_SANDBOX:-}${GEMINI_CLI:-}${CURSOR_AGENT:-}${AI_AGENT:-}${ANTIGRAVITY_AGENT:-}" ]
    fi
  } &&
  [ -t 0 ] && command -v bun >/dev/null 2>&1; then
  (
    _gh_auth_start_hint() {
      case "$(uname -s)" in
        Linux) printf ' (systemctl --user start %s)' "$1" ;;
        Darwin)
          case "$1" in
            ghtkn-agent.service) _kind=ghtkn ;;
            gh-org-agent.service) _kind=org ;;
            gh-pat-agent.service) _kind=pat ;;
          esac
          _domain=
          [ ! -r "$HOME/.config/gh-auth/launchd-domain" ] || _domain=$(cat "$HOME/.config/gh-auth/launchd-domain")
          case "$_domain" in
            # The unlock named at the end of the line registers the job itself.
            user) return 0 ;;
            gui) ;;
            *) printf ' (chezmoi apply)'; return 0 ;;
          esac
          printf ' (launchctl kickstart -k gui/%s/com.berlysia.gh-auth.%s-agent)' "$(id -u)" "$_kind"
          ;;
        *) printf '%s' ' (agent service control is not supported on this OS)' ;;
      esac
    }
    _status=$(bun --config=/dev/null --no-env-file --no-install run --silent "$HOME/.local/share/gh-auth/shell-status.ts" 2>/dev/null)
    _notice=
    _mine_unlock=
    _org_unlock=
    case "$_status" in
      *ghtkn=locked*)
        _notice='mine=locked'
        _mine_unlock=1
        ;;
      *ghtkn=stopped*)
        _notice="mine=stopped$(_gh_auth_start_hint ghtkn-agent.service)"
        _mine_unlock=1
        ;;
    esac
    case "$_status" in
      *org=closed*)
        _notice="${_notice}${_notice:+ }org=closed"
        _org_unlock=1
        ;;
      *org=stopped*)
        _notice="${_notice}${_notice:+ }org=stopped$(_gh_auth_start_hint gh-org-agent.service)"
        _org_unlock=1
        ;;
      *org=no-answer*)
        _notice="${_notice}${_notice:+ }org=no-answer"
        _org_unlock=1
        ;;
    esac
    case "$_status" in
      *pat=closed*)
        _notice="${_notice}${_notice:+ }pat=closed"
        _mine_unlock=1
        ;;
      *pat=stopped*)
        _notice="${_notice}${_notice:+ }pat=stopped$(_gh_auth_start_hint gh-pat-agent.service)"
        _mine_unlock=1
        ;;
      *pat=no-answer*)
        _notice="${_notice}${_notice:+ }pat=no-answer"
        _mine_unlock=1
        ;;
    esac
    if [ -n "$_notice" ]; then
      _unlock=
      if [ -n "$_mine_unlock" ]; then _unlock='keys gh unlock mine'; fi
      if [ -n "$_org_unlock" ]; then _unlock="${_unlock}${_unlock:+; }keys gh unlock org"; fi
      printf 'gh-auth: %s (unlock: %s)\n' "$_notice" "$_unlock" >&2
    fi
  )
fi
unset _gh_auth_config
