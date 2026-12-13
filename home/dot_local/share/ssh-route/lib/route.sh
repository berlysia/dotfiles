#!/usr/bin/env bash
# Shared parts of git-ssh-route and git-sign-route. Deployed at
# ~/.local/share/ssh-route/lib/route.sh and sourced, never executed.

# The two seam lines below are the only values the tests rewrite
# (tests/lib/ssh-route-seam.mjs). Neither is read from the environment: a
# variable that could move OpenSSH elsewhere would void the decision to call it
# by absolute path on a Mac.
route_host_os=$(uname -s) # ssh-route-seam
route_openssh_dir=/usr/bin # ssh-route-seam

# route_openssh NAME: how to call an OpenSSH tool. A Mac gets the absolute
# path so that a PATH entry (Homebrew, a shim) cannot stand in for the system
# agent client; elsewhere PATH decides, as before.
route_openssh() {
    if [ "$route_host_os" = Darwin ]; then
        printf '%s\n' "$route_openssh_dir/$1"
    else
        printf '%s\n' "$1"
    fi
}

# route_run_dir: the directory holding the fixed socket and keys ssh's lock on
# a Mac. Nothing on other systems: they use XDG_RUNTIME_DIR.
route_run_dir() {
    [ "$route_host_os" = Darwin ] && [ -n "${HOME:-}" ] || return 0
    printf '%s\n' "$HOME/.cache/ssh-route/run"
}

# The fixed socket is where the SSH key agent for git lives. Linux derives it
# from XDG_RUNTIME_DIR only: no fallback to /tmp, because a world-writable
# directory would let another user plant a socket we then trust. A Mac has no
# XDG_RUNTIME_DIR under launchd, so it uses a private directory under HOME.
route_fixed_sock() {
    local run
    if [ "$route_host_os" = Darwin ]; then
        run=$(route_run_dir)
        [ -n "$run" ] && printf '%s\n' "$run/agent.sock"
        return 0
    fi
    if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
        printf '%s\n' "$XDG_RUNTIME_DIR/ssh-route/agent.sock"
    fi
}

# route_lock_dir: where keys ssh keeps its lock; nothing when it cannot be
# derived.
route_lock_dir() {
    local run
    if [ "$route_host_os" = Darwin ]; then
        run=$(route_run_dir)
        [ -n "$run" ] && printf '%s\n' "$run/sshk"
        return 0
    fi
    if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
        printf '%s\n' "$XDG_RUNTIME_DIR/sshk"
    fi
}

# route_limit SECONDS CMD...: run CMD with a time limit, 124 on expiry.
# A hung agent must not hang git, and macOS has no `timeout`, hence the perl
# fallback (same approach as shell_common/time_limit.sh, but this file must
# work without ~/.shell_common being deployed).
route_limit() {
    local secs=$1
    shift
    if command -v timeout >/dev/null 2>&1; then
        timeout "$secs" "$@"
    elif command -v gtimeout >/dev/null 2>&1; then
        gtimeout "$secs" "$@"
    elif command -v perl >/dev/null 2>&1; then
        perl -e '
            my $s = shift; my $pid = fork();
            if (!$pid) { exec @ARGV or exit 127 }
            $SIG{ALRM} = sub { kill "TERM", $pid; waitpid($pid, 0); exit 124 };
            alarm $s; waitpid($pid, 0);
            exit($? & 127 ? 128 + ($? & 127) : $? >> 8);
        ' "$secs" "$@"
    else
        return 125
    fi
}

# route_dev_inode PATH: "device:inode" of what PATH points at, following
# symlinks. Comparing paths as strings would be fooled by a symlink or a bind
# mount; device+inode is the identity of the socket itself.
route_dev_inode() {
    stat -L -c '%d:%i' "$1" 2>/dev/null || stat -L -f '%d:%i' "$1" 2>/dev/null
}

# route_is_forwarded_agent: true when SSH_AUTH_SOCK is a live agent that is
# not one of the agents running on this machine for this user (the fixed
# socket, the Windows bridge, the wsl2-ssh-agent socket). Those local agents
# must never sign: signing goes through the Windows desk or a forwarded agent.
# The one `ssh-add -L` it runs doubles as the liveness check and the key
# listing: the output is kept in route_listing so that a caller asking about
# keys right after does not query the agent a second time (each query can cost
# the full time limit on a hung agent). A global, not a subshell result,
# because callers use it in `&&` chains of the current shell.
route_listing=
route_listing_set=0
route_is_forwarded_agent() {
    local sock=${SSH_AUTH_SOCK:-} mine other fixed
    # On a Mac the agent at SSH_AUTH_SOCK is 1Password's, which signs with the
    # user's approval at the desk; it is never a forwarded agent.
    [ "$route_host_os" = Darwin ] && return 1
    [ -n "$sock" ] && [ -S "$sock" ] || return 1
    mine=$(route_dev_inode "$sock") || return 1
    fixed=$(route_fixed_sock)
    # A missing comparison target simply cannot match.
    for other in "$fixed" "${SHELL_SSH_AGENT_BRIDGE:-}" "${HOME:-}/.ssh/wsl2-ssh-agent.sock"; do
        [ -n "$other" ] && [ -e "$other" ] || continue
        [ "$(route_dev_inode "$other")" = "$mine" ] && return 1
    done
    route_listing_set=0
    route_listing=$(route_limit "${SSH_ROUTE_AGENT_TIMEOUT:-2}" "$(route_openssh ssh-add)" -L 2>/dev/null)
    case $? in
        0 | 1) route_listing_set=1; return 0 ;;
        *) return 1 ;;
    esac
}

# route_pubkey_of FILE: "type body" of the public key FILE holds, or of
# FILE.pub when FILE is a private key. ssh-keygen is not asked to derive it:
# that would run a program found through PATH on a private key.
route_pubkey_of() {
    local file=$1 type body rest cand
    for cand in "$file" "$file.pub"; do
        [ -r "$cand" ] || continue
        read -r type body rest <"$cand" || [ -n "${type:-}" ] || continue
        case $type in
            ssh-* | ecdsa-* | sk-*)
                [ -n "$body" ] && { printf '%s %s\n' "$type" "$body"; return 0; }
                ;;
        esac
    done
    return 1
}

# route_agent_holds_key FILE: true when the agent at SSH_AUTH_SOCK lists the
# key of FILE. Compares type and body only; the comment is not identity.
route_agent_holds_key() {
    local want listing line type body rest
    want=$(route_pubkey_of "$1") || return 1
    if [ "$route_listing_set" -eq 1 ]; then
        listing=$route_listing
    else
        listing=$(route_limit 2 "$(route_openssh ssh-add)" -L 2>/dev/null) || return 1
    fi
    while IFS= read -r line; do
        read -r type body rest <<<"$line"
        [ "$type $body" = "$want" ] && return 0
    done <<<"$listing"
    return 1
}

# route_agent_holds_listed_key: true when the listing kept by
# route_is_forwarded_agent contains at least one public key of the key list
# (${SSH_ROUTE_KEYS:-~/.config/ssh-route/keys}). Same rules as keys.ts: blank
# and '#' lines are skipped, a line is "type body [comment]", identity is type
# and body. Malformed lines are skipped, not errors: this runs on the
# authentication path, and a missing or unreadable list must mean "use the
# fixed socket", never "stop". Strict validation is left to `keys ssh unlock`.
# The list is data: its lines are only compared, never evaluated.
route_agent_holds_listed_key() {
    local list=${SSH_ROUTE_KEYS:-${HOME:-}/.config/ssh-route/keys}
    local line type body rest have=$'\n'
    [ "$route_listing_set" -eq 1 ] && [ -r "$list" ] || return 1
    while IFS= read -r line; do
        read -r type body rest <<<"$line"
        [ -n "$body" ] && have+="$type $body"$'\n'
    done <<<"$route_listing"
    while IFS= read -r line || [ -n "$line" ]; do
        case $line in '' | '#'*) continue ;; esac
        read -r type body rest <<<"$line"
        case $type in ssh-* | ecdsa-* | sk-*) ;; *) continue ;; esac
        [ -n "$body" ] || continue
        case $have in *$'\n'"$type $body"$'\n'*) return 0 ;; esac
    done <"$list"
    return 1
}
