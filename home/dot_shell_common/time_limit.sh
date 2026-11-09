#!/bin/sh
# shellcheck shell=sh
# shellcheck disable=SC3043
# time_limit: run a command with a time limit, with GNU `timeout` semantics, on every
# platform this repository targets. This file is the only place that chooses the method
# (timeout -> gtimeout -> perl); callers must not check for those commands themselves.
#
# Why a perl fallback and not a node/bun helper: perl is in /usr/bin on stock macOS and
# Ubuntu, while node and bun are not guaranteed to be on a minimal PATH such as
# /usr/bin:/bin (the PATH of the test fixtures and of some cron-like starts).
# Why not only `timeout`/`gtimeout`: stock macOS has neither (coreutils is a Homebrew
# package), and the callers run at shell start before Homebrew is on PATH.

# Returns 0 if some method to limit time exists.
time_limit_available() {
  command -v timeout >/dev/null 2>&1 && return 0
  command -v gtimeout >/dev/null 2>&1 && return 0
  # dash's `command -v` exits 127 for a missing name (bash: 1), so map every "no" to 1.
  command -v perl >/dev/null 2>&1 && perl -MTime::HiRes -MPOSIX -e 1 >/dev/null 2>&1 || return 1
}

# time_limit [-k GRACE] SECS CMD [ARGS...]
# SECS and GRACE may be fractional. On expiry the command's whole process group gets
# TERM, and KILL after GRACE (when given and non-zero). Exit status: 124 on timeout,
# 125 if no method exists (the command is not run), 127 if the command cannot be
# executed, otherwise the command's own status (128+N when killed by signal N).
time_limit() {
  local grace=0
  if [ "${1:-}" = -k ]; then
    grace=${2:?time_limit: -k needs a value}
    shift 2
  fi
  if command -v timeout >/dev/null 2>&1; then
    timeout -k "$grace" "$@"
  elif command -v gtimeout >/dev/null 2>&1; then
    gtimeout -k "$grace" "$@"
  elif command -v perl >/dev/null 2>&1 && perl -MTime::HiRes -MPOSIX -e 1 >/dev/null 2>&1; then
    # The child is moved into its own process group and the group is signalled, as GNU
    # timeout does, so grandchildren die too; the perl parent stays outside the group and
    # never signals itself. Signals sent to the perl parent are forwarded to the group.
    perl -e '
      use Time::HiRes qw(alarm);
      use POSIX qw(setpgid);
      my ($grace, $secs, @cmd) = @ARGV;
      my $pid = fork();
      exit 125 unless defined $pid;
      if (!$pid) {
        setpgid(0, 0);
        { exec {$cmd[0]} @cmd; }
        exit 127;
      }
      setpgid($pid, $pid);
      my $timed_out = 0;
      $SIG{ALRM} = sub {
        if (!$timed_out) {
          $timed_out = 1;
          kill "TERM", -$pid;
          alarm($grace) if $grace > 0;
        } else {
          kill "KILL", -$pid;
        }
      };
      $SIG{$_} = sub { kill "TERM", -$pid } for qw(TERM INT HUP);
      alarm($secs) if $secs > 0;
      my $reaped;
      do { $reaped = waitpid($pid, 0) } while ($reaped == -1 && $!{EINTR});
      alarm(0);
      my $status = $?;
      exit 124 if $timed_out;
      exit(($status & 127) ? 128 + ($status & 127) : $status >> 8);
    ' -- "$grace" "$@"
  else
    return 125
  fi
}
