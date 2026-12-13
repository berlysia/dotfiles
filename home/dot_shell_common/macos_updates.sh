# shellcheck shell=sh
# List the available macOS updates in a shell opened over SSH, for a Mac without
# a display where the update notification is never seen. One line per update,
# silent when there is none and on hosts without plutil or the plist.
# Reads the result macOS saved at its last check instead of asking
# `softwareupdate --list`, which takes seconds of network time.
# plutil rather than `defaults read`, which escapes non-ASCII names.
# Read from human.sh; defines no functions of its own.

_macos_updates_plist="${MACOS_UPDATES_PLIST:-/Library/Preferences/com.apple.SoftwareUpdate.plist}"
if [ -n "${SSH_CONNECTION:-}" ] && [ -r "$_macos_updates_plist" ] && command -v plutil >/dev/null 2>&1; then
  # A missing key makes plutil fail with nothing on stdout, so awk prints nothing.
  plutil -extract RecommendedUpdates xml1 -o - "$_macos_updates_plist" 2>/dev/null | awk '
    function text(line) {
      sub(/^[^>]*>/, "", line)
      sub(/<\/string>.*$/, "", line)
      gsub(/&lt;/, "<", line)
      gsub(/&gt;/, ">", line)
      gsub(/&amp;/, "\\&", line)
      return line
    }
    /<key>/ { key = $0; next }
    key ~ /<key>Display Name</ && /<string>/ { name = text($0) }
    key ~ /<key>Display Version</ && /<string>/ { version = text($0) }
    /<\/dict>/ {
      # Safari has no version in its name; the macOS updates do.
      if (name != "") print "Update available: " name (index(name, version) ? "" : " " version)
      name = version = ""
    }
  ' >&2
fi
unset _macos_updates_plist
