// A stty stand-in whose terminal state lives in a file, for tests of chezmoi-tty-guard and its callers.
// The state file holds the flag words on one line. `-g` prints them as one token, `-a` prints them
// between a speed line and a cchars line (or the file in FAKE_STTY_FIXTURE, with onlcr flipped when
// the state has -onlcr), a `fake:` argument restores them (or fails with FAKE_STTY_FAIL_RESTORE=1),
// and any other argument sets that flag. Each call is appended to FAKE_STTY_CALLS.
export const FAKE_STTY = `#!/bin/sh
echo "$*" >>"$FAKE_STTY_CALLS"
words=$(cat "$FAKE_STTY_STATE")
case "$1" in
  -g) printf 'fake:%s\\n' "$(printf '%s' "$words" | tr ' ' ':')"; exit 0 ;;
  -a)
    if [ -n "\${FAKE_STTY_FIXTURE-}" ]; then
      case " $words " in
        *" -onlcr "*) sed -e 's/\\([[:space:]]\\)onlcr/\\1-onlcr/' "$FAKE_STTY_FIXTURE" ;;
        *) cat "$FAKE_STTY_FIXTURE" ;;
      esac
    else
      echo "speed 9600 baud; 24 rows; 80 columns;"
      echo "$words"
      echo "cchars: intr = ^C; min = 1;"
    fi
    exit 0 ;;
  fake:*)
    [ "\${FAKE_STTY_FAIL_RESTORE-}" = 1 ] && exit 1
    printf '%s\\n' "\${1#fake:}" | tr ':' ' ' >"$FAKE_STTY_STATE"; exit 0 ;;
esac
for a in "$@"; do
  n=\${a#-}
  words=$(printf '%s\\n' $words | grep -v -x -e "$n" -e "-$n" | tr '\\n' ' ')
  words="$words$a"
done
printf '%s\\n' "$words" >"$FAKE_STTY_STATE"
`;

export const INITIAL_TTY_FLAGS = "icanon isig echo opost onlcr -pendin";
