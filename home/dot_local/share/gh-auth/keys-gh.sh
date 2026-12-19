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
                                Agents already open are restarted, so the
                                lifetime always starts again.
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
  kill-stale [mine|org]         Stop the processes that hold the unlock lock of mine,
                                org, or both (an unlock left waiting in another
                                terminal). Lists them and asks before stopping.
  revoke-old                    Not available yet (plan-3).
GH_AUTH_OP=op or op.exe picks the 1Password CLI (default: op.exe in WSL, op over SSH).
Exit codes: 0 ok, 2 config, 3 lifetime cap, 4 agent, 5 not a human, 6-8 and 12
see the unlock message, 9 another keys gh holds the lock, 10 cannot check the App token,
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
lock | kill-stale)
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

launchd_running() {
    local output
    output=$(launchctl print "$1" 2>/dev/null) || return 1
    grep -Eq '^[[:space:]]*state = running[[:space:]]*$' <<<"$output"
}

# Why lock looks at both launchd domains instead of the configured one: a job
# left in the other domain by a failed move still holds its token.
agent_service() {
    local action="$1" kind="$2" label rc=0 domain
    shift 2
    case "$gh_auth_os" in
    Linux)
        case "$action" in
        active) systemctl --user is-active --quiet "gh-$kind-agent.service" ;;
        restart) "$@" systemctl --user restart "gh-$kind-agent.service" ;;
        esac
        ;;
    Darwin)
        label="$(id -u)/com.berlysia.gh-auth.$kind-agent"
        case "$action" in
        active) launchd_running "gui/$label" || launchd_running "user/$label" ;;
        restart)
            for domain in gui user; do
                launchd_running "$domain/$label" || continue
                "$@" launchctl kickstart -k "$domain/$label" || rc=$?
            done
            return "$rc"
            ;;
        esac
        ;;
    esac
}
BUSY=209 # flock's exit code when a lock cannot be taken in time

# The PIDs (one per line) of the processes that have any of the lock files
# open: the holder and any waiter.
lock_pids() {
    local file fd pid
    {
        if [ -d /proc/self/fd ]; then
            for fd in /proc/[0-9]*/fd/*; do
                for file in "$@"; do
                    [ "$(readlink "$fd" 2>/dev/null)" = "$file" ] || continue
                    pid=${fd#/proc/}
                    echo "${pid%%/*}"
                done
            done
        elif command -v lsof >/dev/null 2>&1; then
            for file in "$@"; do
                [ -e "$file" ] && lsof -t -- "$file" 2>/dev/null
            done
        fi
    } | sort -un
}

# Lists those processes, so a busy lock names what to stop instead of leaving
# the human guessing.
lock_holders() {
    local pids
    pids=$(lock_pids "$@" | paste -sd, -)
    [ -n "$pids" ] || return 0
    ps -o pid=,etime=,tty=,args= -p "$pids" 2>/dev/null | sed 's/^/  /'
}

# keys gh kill-stale: stops what lock_holders lists, after the human says yes
# at the terminal (a coding agent cannot answer, so it cannot stop an unlock a
# human is in the middle of). TERM first, so an unlock that is typing into
# ghtkn closes the agent again; KILL for what is left after 5 seconds.
kill_stale() {
    local files=() pids holders answer pid left="" what="${target:-mine or org}"
    case "$target" in
    mine) files=("$lock_dir/ghtkn-unlock.lock" "$lock_dir/ghtkn-auth.lock") ;;
    org) files=("$lock_dir/org.lock") ;;
    *) files=("$lock_dir/ghtkn-unlock.lock" "$lock_dir/ghtkn-auth.lock" "$lock_dir/org.lock") ;;
    esac
    pids=$(lock_pids "${files[@]}" | grep -vx "$$" | paste -sd' ' -)
    if [ -z "$pids" ]; then
        echo "keys gh kill-stale: no process holds the $what lock"
        return 0
    fi
    holders=$(ps -o pid=,etime=,tty=,args= -p "${pids// /,}" 2>/dev/null | sed 's/^/  /')
    printf 'keys gh kill-stale: processes with the %s lock open:\n%s\n' "$what" "$holders"
    answer=""
    if { exec 3<>/dev/tty; } 2>/dev/null; then
        printf 'keys gh kill-stale: stop them? [y/N] ' >&3
        read -r answer <&3 || answer=""
        exec 3>&-
    else
        echo "keys gh kill-stale: refusing: only a human at a terminal stops them" >&2
        return 5
    fi
    case "$answer" in
    [yY]*) ;;
    *) echo "keys gh kill-stale: nothing stopped"; return 0 ;;
    esac
    # shellcheck disable=SC2086 # a space-separated list of numbers
    kill -TERM $pids 2>/dev/null
    for _ in $(seq 50); do
        left=""
        for pid in $pids; do kill -0 "$pid" 2>/dev/null && left="$left $pid"; done
        [ -n "$left" ] || break
        sleep 0.1
    done
    if [ -n "$left" ]; then
        # shellcheck disable=SC2086
        kill -KILL $left 2>/dev/null
        sleep 0.2
        left=""
        for pid in $pids; do kill -0 "$pid" 2>/dev/null && left="$left $pid"; done
    fi
    if [ -n "$left" ]; then
        echo "keys gh kill-stale: could not stop:$left" >&2
        return 4
    fi
    echo "keys gh kill-stale: stopped; check the agents with keys gh status, then run keys gh unlock${target:+ $target} again"
    return 0
}

# An unlock waits for a human (1Password approval, a typed passphrase) and may
# be left waiting in another terminal. A second one must not queue behind it
# without a word: it waits a few seconds (a lock finishes quickly), then names
# the processes that hold the lock and exits 9.
locked_run() {
    local what="$1" file="$2" kill_target="$3" rc holders
    shift 3
    perl "$flock_helper" -w "${GH_AUTH_LOCK_WAIT_SECONDS:-5}" -E "$BUSY" "$file" "$@"
    rc=$?
    [ "$rc" -eq "$BUSY" ] || return "$rc"
    holders=$(lock_holders "$file")
    echo "keys gh $what: another keys gh holds $file; finish or stop it (^C or kill), then try again" >&2
    [ -z "$holders" ] || printf 'keys gh %s: processes with the lock open:\n%s\n' "$what" "$holders" >&2
    echo "keys gh $what: to stop them, run: keys gh kill-stale $kill_target" >&2
    return 9
}

unlock_mine() {
    locked_run "unlock mine" "$lock_dir/ghtkn-unlock.lock" mine bun --config=/dev/null --no-env-file --no-install run --silent "$share/ghtkn-unlock.ts" ${manual:+"$manual"}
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
    locked_run "unlock org" "$lock_dir/org.lock" org bun --config=/dev/null --no-env-file --no-install run --silent "$share/unlock-org.ts"
}

ghtkn_running() {
    grep -q '"running": true' < <(GHTKN_BACKEND=agent ghtkn info 2>/dev/null)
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

# One 1Password CLI choice and signin for mine and org: see step 4 of
# ~/.local/bin/keys, which sets KEYS_OP_SESSION_FILE and KEYS_OP_CHOICE_FILE
# when it runs this body itself.
if [ "$sub" = unlock ] && { [ -z "${KEYS_OP_SESSION_FILE:-}" ] || [ -z "${KEYS_OP_CHOICE_FILE:-}" ]; }; then
    if handoff_dir=$(mktemp -d "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}/keys-op.XXXXXX" 2>/dev/null); then
        trap 'rm -rf "$handoff_dir"' EXIT
        trap 'exit 129' HUP
        trap 'exit 130' INT
        trap 'exit 143' TERM
        [ -n "${KEYS_OP_SESSION_FILE:-}" ] || export KEYS_OP_SESSION_FILE="$handoff_dir/session"
        [ -n "${KEYS_OP_CHOICE_FILE:-}" ] || export KEYS_OP_CHOICE_FILE="$handoff_dir/choice"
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
kill-stale)
    kill_stale
    exit $?
    ;;
login-org)
    locked_run login-org "$lock_dir/org.lock" org bun --config=/dev/null --no-env-file --no-install run --silent "$share/login-org.ts"
    exit $?
    ;;
esac
