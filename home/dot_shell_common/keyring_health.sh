# shellcheck shell=sh
# Warn at shell start when the Secret Service (GNOME Keyring) does not answer.
# A stuck keyring makes keyring clients (gh) hang until their own timeout.
# Reads the login collection's Locked property with a time limit; whether it
# is locked is not reported. Silent without busctl, a session bus, a secret
# service or a login collection, so hosts without a keyring (agent-vm) never
# see a warning. Read from human.sh; defines no functions.

if command -v busctl >/dev/null 2>&1 && command -v timeout >/dev/null 2>&1 &&
  { [ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ] || [ -S "${XDG_RUNTIME_DIR:-/nonexistent}/bus" ]; }; then
  _kr_limit="${KEYRING_HEALTH_TIMEOUT:-1}"
  _kr_out=$(timeout "$_kr_limit" busctl --user --timeout="$_kr_limit" get-property \
    org.freedesktop.secrets /org/freedesktop/secrets/collection/login \
    org.freedesktop.Secret.Collection Locked 2>&1)
  _kr_rc=$?
  _kr_warn=
  if [ "$_kr_rc" -eq 124 ]; then
    _kr_warn=1
  elif [ "$_kr_rc" -ne 0 ]; then
    case "$_kr_out" in
      *ServiceUnknown* | *UnknownObject* | *"was not provided by any .service files"* | *"Unknown object"*) ;;
      *Timeout* | *NoReply* | *"timed out"*) _kr_warn=1 ;;
    esac
  fi
  if [ -n "$_kr_warn" ]; then
    printf '%s\n' \
      "warning: keyring (Secret Service) が ${_kr_limit} 秒以内に応答しません。gh などが待たされます。" \
      "  WSL なら PowerShell で wsl --shutdown を実行してください（weston の異常終了で解除ダイアログが出ないことがあります）。" >&2
  fi
  unset _kr_limit _kr_out _kr_rc _kr_warn
fi
