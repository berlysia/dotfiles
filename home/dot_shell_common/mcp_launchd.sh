# shellcheck shell=sh
# Register the shared MCP servers with launchd when a reboot left them out.
# launchd loads ~/Library/LaunchAgents at a login on the Mac's screen. A server
# Mac used over SSH has none, so after a reboot the jobs stay unregistered until
# someone bootstraps them. Only plists limited to a Background session belong to
# the user domain; on other Macs the login loads them and nothing runs here.
# launchd finds jobs by user id, not by HOME, so a HOME without the plists (a
# test's) must never reach launchctl. Read from human.sh; defines no functions.

for _mcp_label in com.berlysia.mcp-readability com.berlysia.mcp-context7 com.berlysia.mcp-drawio; do
  _mcp_plist="$HOME/Library/LaunchAgents/$_mcp_label.plist"
  [ -f "$_mcp_plist" ] || continue
  grep -q '<string>Background</string>' "$_mcp_plist" || continue
  _mcp_domain="user/$(id -u)"
  launchctl print "$_mcp_domain/$_mcp_label" >/dev/null 2>&1 && continue
  if _mcp_out=$(launchctl bootstrap "$_mcp_domain" "$_mcp_plist" 2>&1); then
    printf '%s\n' "💡 $_mcp_label を launchd に登録した（再起動の後は未登録になる）" >&2
  # Another shell may have registered it between the check and here.
  elif ! launchctl print "$_mcp_domain/$_mcp_label" >/dev/null 2>&1; then
    printf '%s\n' "warning: $_mcp_label を launchd に登録できない。chezmoi apply で登録し直す: $_mcp_out" >&2
  fi
done
unset _mcp_label _mcp_plist _mcp_domain _mcp_out
