#!/usr/bin/env bash
# Shared parts of git-ssh-route and git-sign-route. Deployed at
# ~/.local/share/ssh-route/lib/route.sh and sourced, never executed.

# The fixed socket is where the SSH key agent for git lives. It is derived
# from XDG_RUNTIME_DIR only: no fallback to /tmp, because a world-writable
# directory would let another user plant a socket we then trust.
route_fixed_sock() {
    if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
        printf '%s\n' "$XDG_RUNTIME_DIR/ssh-route/agent.sock"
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
route_is_forwarded_agent() {
    local sock=${SSH_AUTH_SOCK:-} mine other fixed
    [ -n "$sock" ] && [ -S "$sock" ] || return 1
    mine=$(route_dev_inode "$sock") || return 1
    fixed=$(route_fixed_sock)
    # A missing comparison target simply cannot match.
    for other in "$fixed" "${SHELL_SSH_AGENT_BRIDGE:-}" "${HOME:-}/.ssh/wsl2-ssh-agent.sock"; do
        [ -n "$other" ] && [ -e "$other" ] || continue
        [ "$(route_dev_inode "$other")" = "$mine" ] && return 1
    done
    route_limit 2 ssh-add -L >/dev/null 2>&1
    case $? in 0 | 1) return 0 ;; *) return 1 ;; esac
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
    listing=$(route_limit 2 ssh-add -L 2>/dev/null) || return 1
    while IFS= read -r line; do
        read -r type body rest <<<"$line"
        [ "$type $body" = "$want" ] && return 0
    done <<<"$listing"
    return 1
}
