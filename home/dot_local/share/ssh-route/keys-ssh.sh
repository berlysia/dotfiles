#!/usr/bin/env bash
# keys ssh: the command a human types to put SSH keys for git into the fixed agent
# (git-ssh-route authenticates with it). Subcommands unlock, lock, status and wait.
# Deployed at ~/.local/share/ssh-route/keys-ssh.sh and started by `keys ssh`
# (bash <file>); the rest of the logic lives under ~/.local/share/ssh-route/.
# Order: --help first, then argument checks, then core dumps off once for every
# subcommand and child, then the work under one lock.
set -uo pipefail

usage() {
    cat <<'USAGE'
Usage: keys ssh <subcommand>
  unlock [--lifetime <minutes>]
           Load the SSH keys listed in ~/.config/ssh-route/keys from 1Password
           into the agent, for agentLifetimeMinutes of ~/.config/gh-auth/config.json,
           or for --lifetime minutes (whole minutes, 1-1440) in this call only.
           Needs a human at a terminal. Never loads the git signing key.
  lock     Remove every key from the agent. Does not need a human.
  status   Show whether the agent runs and which keys it holds. Does not need a human.
  wait [--timeout <minutes>]
           Wait until the agent holds a key (default 1440 minutes; range 1-1440).
           Takes no lock and does not call 1Password. Does not need a human.
SSHK_OP=op or op.exe picks the 1Password CLI (default: op.exe in WSL, op over SSH).
Exit codes: 0 ok, 2 config (key list, gh-auth config, XDG_RUNTIME_DIR, op choice,
signing key), 4 agent or 1Password, 5 not a human, 9 another keys ssh is running,
64 usage. status always exits 0; wait: 10 timeout, 130 SIGINT, 143 SIGTERM.
USAGE
}

bad_usage() {
    printf 'keys ssh: %s\n' "$1" >&2
    usage >&2
    exit 64
}

# 1. --help anywhere wins, before anything runs.
for arg in "$@"; do
    case "$arg" in -h | --help) usage; exit 0 ;; esac
done

# 2. Arguments.
[ $# -ge 1 ] || bad_usage "a subcommand is required"
sub="$1"
shift
case "$sub" in
wait | unlock) ;; # these parse their own arguments (exit 64 from the TypeScript side)
lock | status) [ $# -eq 0 ] || bad_usage "$sub takes no arguments" ;;
*) bad_usage "unknown subcommand: $sub" ;;
esac

share="${HOME:?HOME is not set}/.local/share/ssh-route"
run_ts() {
    bun --config=/dev/null --no-env-file --no-install run --silent "$share/sshk.ts" "$@"
}

# 3. Core dumps off for this process and every child (a 1Password session and
# the keys in transit must not reach a core file).
ulimit -c 0 || { echo "keys ssh: could not disable core dumps" >&2; exit 2; }

# wait reads only and may run for hours: no lock, so it answers while an unlock
# runs; exec so that a signal reaches the TypeScript process directly.
if [ "$sub" = wait ]; then
    exec bun --config=/dev/null --no-env-file --no-install run --silent "$share/sshk.ts" wait "$@"
fi

# status reads only; it takes no lock so it answers while an unlock waits.
if [ "$sub" = status ]; then
    run_ts status
    exit 0
fi

# The lock directory follows the platform (route.sh): a Mac has no
# XDG_RUNTIME_DIR. Not being able to read route.sh is a configuration error,
# not a reason to guess a path.
# shellcheck source=/dev/null
. "$share/lib/route.sh" 2>/dev/null || {
    echo "keys ssh: cannot read $share/lib/route.sh; run chezmoi apply" >&2
    exit 2
}

# Without a lock directory there is no fixed socket and nothing to lock: the
# TypeScript side reports it (after the terminal check for unlock).
lock_dir=$(route_lock_dir)
if [ -z "$lock_dir" ]; then
    exec bun --config=/dev/null --no-env-file --no-install run --silent "$share/sshk.ts" "$sub" "$@"
fi

# umask 077 so that the parents of the lock directory are private too.
if ! (umask 077 && mkdir -p "$lock_dir") || ! chmod 700 "$lock_dir"; then
    echo "keys ssh: cannot create $lock_dir" >&2
    exit 2
fi
flock_helper="$HOME/.local/share/gh-auth/lib/flock.pl"
BUSY=9

# One lock for unlock and lock, so they never interleave. unlock does not wait:
# a second unlock would only ask the human for another approval. lock waits a
# few seconds, because it is the quick way out.
if [ "$sub" = unlock ]; then
    wait_args=(-n -E "$BUSY")
else
    wait_args=(-w "${SSHK_LOCK_WAIT_SECONDS:-5}" -E "$BUSY")
fi
perl "$flock_helper" "${wait_args[@]}" "$lock_dir/sshk.lock" \
    bun --config=/dev/null --no-env-file --no-install run --silent "$share/sshk.ts" "$sub" "$@"
rc=$?
[ "$rc" -eq "$BUSY" ] && echo "keys ssh: another keys ssh is running; try again" >&2
exit "$rc"
