#!/usr/bin/env bash
# keys gh: the one command a human types for gh credentials. Subcommands unlock,
# lock and inspect three agents (ghtkn for your own repos, pat for public
# writes, org for company orgs) and sign in for the org token. Deployed at
# ~/.local/share/gh-auth/keys-gh.sh, started as `bash <file>` by `keys gh`; the
# rest of the logic lives under ~/.local/share/gh-auth/.
# Order (plan-5): --help first, then argument checks, then core dumps off once
# for every subcommand and child, then the work under per-agent locks.
set -uo pipefail

usage() {
    cat <<'USAGE'
Usage: keys gh <subcommand> [args]
  unlock [mine|org] [--manual]  Unlock your repos (mine), company orgs (org), or both.
                                mine unlocks ghtkn and loads the PAT from 1Password.
                                The ghtkn passphrase comes from 1Password; --manual
                                types it instead (mine only). If no GitHub
                                App token exists yet, asks before starting the device flow.
  lock [mine|org]               Close mine (ghtkn and PAT), org, or all three agents.
                                Does not need a human.
  status                        Show all three agents and any refresh-pending notice.
  wait [mine|pat|org|all] [--timeout <minutes>]
                                Wait for open agents (default: all, 1440 minutes; range 1-1440).
                                all means mine and org, excluding PAT. Does not need a human.
  login-org                     Sign in for the org OAuth token and store it in 1Password.
  revoke-old                    Not available yet (plan-3).
GH_AUTH_OP=op or op.exe picks the 1Password CLI (default: op.exe in WSL, op over SSH).
Exit codes: 0 ok, 2 config, 3 lifetime cap, 4 agent, 5 not a human, 6-8 see the
unlock message, 9 another keys gh holds the lock, 10 cannot check the App token,
11 device flow failed, 64 usage; wait: 10 timeout, 130 SIGINT, 143 SIGTERM.
unlock without a target tries both and exits
with the first failure; its last line says which stage failed.
USAGE
}

bad_usage() {
    printf 'keys gh: %s\n' "$1" >&2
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
target=""
manual=""
case "$sub" in
wait) ;;
unlock)
    for arg in "$@"; do
        case "$arg" in
        mine | org) [ -z "$target" ] || bad_usage "only one target"; target="$arg" ;;
        --manual) manual="--manual" ;;
        *) bad_usage "unknown argument: $arg" ;;
        esac
    done
    [ "$target" = org ] && [ -n "$manual" ] && bad_usage "--manual is for mine only"
    ;;
lock)
    for arg in "$@"; do
        case "$arg" in
        mine | org) [ -z "$target" ] || bad_usage "only one target"; target="$arg" ;;
        *) bad_usage "unknown argument: $arg" ;;
        esac
    done
    ;;
status | login-org | revoke-old)
    [ $# -eq 0 ] || bad_usage "$sub takes no arguments"
    ;;
*) bad_usage "unknown subcommand: $sub" ;;
esac

if [ "$sub" = revoke-old ]; then
    echo "keys gh: revoke-old is not available yet (plan-3)" >&2
    exit 64
fi

share="${HOME:?HOME is not set}/.local/share/gh-auth"

# 3. Core dumps off for this process and every child (secrets are in memory).
ulimit -c 0 || { echo "keys gh: could not disable core dumps" >&2; exit 8; }

if [ "$sub" = wait ]; then
    exec bun --config=/dev/null --no-env-file --no-install run --silent "$share/wait.ts" "$@"
fi

gh_auth_os=$(uname -s)
case "$gh_auth_os" in
Linux) lock_dir="${XDG_RUNTIME_DIR:?XDG_RUNTIME_DIR is not set}/gh-auth" ;;
Darwin) lock_dir="$HOME/.cache/gh-auth/run" ;;
*) echo "keys gh: unsupported OS: $gh_auth_os" >&2; exit 4 ;;
esac
mkdir -p "$lock_dir" && chmod 700 "$lock_dir" || exit 4
flock_helper="$share/lib/flock.pl"

agent_service() {
    local action="$1" kind="$2" label output
    shift 2
    case "$gh_auth_os" in
    Linux)
        case "$action" in
        active) systemctl --user is-active --quiet "gh-$kind-agent.service" ;;
        restart) "$@" systemctl --user restart "gh-$kind-agent.service" ;;
        esac
        ;;
    Darwin)
        label="gui/$(id -u)/com.berlysia.gh-auth.$kind-agent"
        case "$action" in
        active)
            output=$(launchctl print "$label" 2>/dev/null) || return 1
            printf '%s\n' "$output" | grep -Eq '^[[:space:]]*state = running[[:space:]]*$'
            ;;
        restart) "$@" launchctl kickstart -k "$label" ;;
        esac
        ;;
    esac
}
BUSY=209 # flock's exit code when a lock cannot be taken in time

# Lists the processes that have a lock file open (the holder and any waiter),
# so a busy lock names what to stop instead of leaving the human guessing.
lock_holders() {
    local file="$1" fd pid pids=""
    if [ -d /proc/self/fd ]; then
        for fd in /proc/[0-9]*/fd/*; do
            [ "$(readlink "$fd" 2>/dev/null)" = "$file" ] || continue
            pid=${fd#/proc/}
            pid=${pid%%/*}
            case " $pids " in *" $pid "*) ;; *) pids="$pids $pid" ;; esac
        done
    elif command -v lsof >/dev/null 2>&1; then
        pids=$(lsof -t -- "$file" 2>/dev/null | tr '\n' ' ')
    fi
    pids=$(printf '%s' "$pids" | tr -s ' ' ',' | sed 's/^,//; s/,$//')
    [ -n "$pids" ] || return 0
    ps -o pid=,etime=,tty=,args= -p "$pids" 2>/dev/null | sed 's/^/  /'
}

# An unlock waits for a human (1Password approval, a typed passphrase) and may
# be left waiting in another terminal. A second one must not queue behind it
# without a word: it waits a few seconds (a lock finishes quickly), then names
# the processes that hold the lock and exits 9.
locked_run() {
    local what="$1" file="$2" rc holders
    shift 2
    perl "$flock_helper" -w "${GH_AUTH_LOCK_WAIT_SECONDS:-5}" -E "$BUSY" "$file" "$@"
    rc=$?
    [ "$rc" -eq "$BUSY" ] || return "$rc"
    holders=$(lock_holders "$file")
    echo "keys gh $what: another keys gh holds $file; finish or stop it (^C or kill), then try again" >&2
    [ -z "$holders" ] || printf 'keys gh %s: processes with the lock open:\n%s\n' "$what" "$holders" >&2
    return 9
}

unlock_mine() {
    locked_run "unlock mine" "$lock_dir/ghtkn-unlock.lock" bun --config=/dev/null --no-env-file --no-install run --silent "$share/ghtkn-unlock.ts" ${manual:+"$manual"}
    local rc=$?
    [ "$rc" -eq 0 ] || return "$rc"
    # The App token check and the device flow, once at a time across terminals.
    (
        perl "$flock_helper" -n 9 || { echo "keys gh unlock mine: another keys gh is checking the App token; try again" >&2; exit 9; }
        # exec, not get, so the token never reaches stdout; ghtkn tells the
        # causes apart only in its message (research §5.11).
        if err=$(ghtkn exec -e GH_TOKEN -- true 2>&1 >/dev/null); then
            exit 0
        fi
        case "$err" in
        *"no valid GitHub App User access token"*)
            answer=""
            if { exec 3<>/dev/tty; } 2>/dev/null; then
                printf 'keys gh: no GitHub App token yet. Start the device flow now? [y/N] ' >&3
                read -r answer <&3 || answer=""
                exec 3>&-
            fi
            case "$answer" in
            [yY]*) ghtkn auth </dev/tty >/dev/tty 2>&1 || exit 11 ;;
            *) echo "keys gh unlock mine: run keys gh unlock mine again when ready" >&2; exit 100 ;;
            esac
            ;;
        *)
            reason=$(printf '%s' "$err" | sed -n 's/.*error="\([^"]*\)".*/\1/p' | head -n 1)
            echo "keys gh unlock mine: cannot check the GitHub App token: ${reason:-ghtkn failed}" >&2
            exit 10
            ;;
        esac
    ) 9>"$lock_dir/ghtkn-auth.lock"
}

unlock_org() {
    locked_run "unlock org" "$lock_dir/org.lock" bun --config=/dev/null --no-env-file --no-install run --silent "$share/unlock-org.ts"
}

ghtkn_running() {
    GHTKN_BACKEND=agent ghtkn info 2>/dev/null | grep -q '"running": true'
}

lock_ghtkn() {
    if ! ghtkn_running 9>&-; then
        echo "keys gh lock mine: ghtkn already closed"
        return 0
    fi
    # ghtkn's own log line tells the user to run `ghtkn agent unlock`; keys gh is
    # the command to type, so its output is kept back unless the lock failed.
    local out rc
    out=$(ghtkn agent lock 9>&- 2>&1 >/dev/null)
    rc=$?
    if [ "$rc" -ne 0 ]; then
        reason=$(printf '%s' "$out" | sed -n 's/.*error="\([^"]*\)".*/\1/p' | head -n 1)
        echo "keys gh lock mine: ghtkn could not lock the agent: ${reason:-exit $rc}" >&2
    else
        echo "keys gh lock mine: ghtkn closed"
    fi
    return "$rc"
}

lock_pat() {
    if ! agent_service active pat 9>&-; then
        echo "keys gh lock mine: pat already closed"
        return 0
    fi
    agent_service restart pat 9>&-
    local rc=$?
    if [ "$rc" -ne 0 ]; then
        echo "keys gh lock mine: pat could not close the agent: exit $rc" >&2
    else
        echo "keys gh lock mine: pat closed"
    fi
    return "$rc"
}

lock_mine() (
    local rc mine_rc pat_rc
    perl "$flock_helper" -w "${GH_AUTH_LOCK_WAIT_SECONDS:-5}" -E "$BUSY" 9
    rc=$?
    [ "$rc" -eq "$BUSY" ] && { echo "keys gh lock mine: an unlock is in progress" >&2; return 9; }
    [ "$rc" -eq 0 ] || return "$rc"
    lock_ghtkn
    mine_rc=$?
    lock_pat
    pat_rc=$?
    [ "$mine_rc" -eq 0 ] || return "$mine_rc"
    return "$pat_rc"
) 9>"$lock_dir/ghtkn-unlock.lock"

lock_org() {
    if ! agent_service active org; then
        echo "keys gh lock org: already closed"
        return 0
    fi
    agent_service restart org perl "$flock_helper" -w "${GH_AUTH_LOCK_WAIT_SECONDS:-5}" -E "$BUSY" "$lock_dir/org.lock"
    local rc=$?
    [ "$rc" -eq "$BUSY" ] && { echo "keys gh lock org: an unlock is in progress" >&2; return 9; }
    return "$rc"
}

# Runs one stage and records its outcome for the summary line.
summary=""
first_failure=0
stage() {
    local name="$1"
    shift
    "$@"
    local rc=$?
    case "$rc" in
    0) summary="${summary}${summary:+; }$name ok" ;;
    100) summary="${summary}${summary:+; }$name skipped (no token)"; rc=0 ;;
    *) summary="${summary}${summary:+; }$name exit $rc"; [ "$first_failure" -eq 0 ] && first_failure=$rc ;;
    esac
    return 0
}

# One 1Password signin for mine and org: see step 4 of ~/.local/bin/keys,
# which sets KEYS_OP_SESSION_FILE when it runs this body itself.
if [ "$sub" = unlock ] && [ -z "${KEYS_OP_SESSION_FILE:-}" ]; then
    if handoff_dir=$(mktemp -d "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/keys-op.XXXXXX" 2>/dev/null); then
        trap 'rm -rf "$handoff_dir"' EXIT
        trap 'exit 129' HUP
        trap 'exit 130' INT
        trap 'exit 143' TERM
        export KEYS_OP_SESSION_FILE="$handoff_dir/session"
    fi
fi

case "$sub" in
unlock)
    if [ -n "$target" ]; then
        if [ "$target" = mine ]; then unlock_mine; rc=$?; [ "$rc" -eq 100 ] && rc=0; exit "$rc"; fi
        unlock_org
        exit $?
    fi
    echo "keys gh: unlocking mine" >&2
    stage mine unlock_mine
    echo "keys gh: unlocking org" >&2
    stage org unlock_org
    echo "keys gh: $summary" >&2
    exit "$first_failure"
    ;;
lock)
    case "$target" in
    mine) lock_mine; exit $? ;;
    org) lock_org; exit $? ;;
    esac
    stage mine lock_mine
    stage org lock_org
    echo "keys gh: $summary" >&2
    exit "$first_failure"
    ;;
status)
    bun --config=/dev/null --no-env-file --no-install run --silent "$share/shell-status.ts" --human
    exit 0
    ;;
login-org)
    locked_run login-org "$lock_dir/org.lock" bun --config=/dev/null --no-env-file --no-install run --silent "$share/login-org.ts"
    exit $?
    ;;
esac
