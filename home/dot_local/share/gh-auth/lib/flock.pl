#!/usr/bin/perl
# Exclusive locks for the four forms keys gh uses:
#   flock.pl [-n] [-w SECS] [-E CODE] FD            (lock an inherited fd)
#   flock.pl [-n] [-w SECS] [-E CODE] FILE CMD...   (lock a file, run CMD)
use strict;
use warnings;
use Fcntl qw(:flock);
use Time::HiRes qw(clock_gettime CLOCK_MONOTONIC sleep);
my ($nonblock, $wait, $code) = (0, undef, 1);
while (@ARGV && $ARGV[0] =~ /^-/) {
  my $o = shift @ARGV;
  if    ($o eq "-n") { $nonblock = 1 }
  elsif ($o eq "-w") { $wait = shift @ARGV }
  elsif ($o eq "-E") { $code = shift @ARGV }
  else  { die "flock.pl: unknown option $o\n" }
}
my $target = shift @ARGV // die "flock.pl: missing fd or file\n";
my $fh;
if ($target =~ /^\d+$/ && !@ARGV) {
  open($fh, "<&=", $target) or die "flock.pl: fd $target: $!\n";
} else {
  open($fh, ">>", $target) or die "flock.pl: $target: $!\n";
}
my $got = 0;
if ($nonblock) {
  $got = flock($fh, LOCK_EX | LOCK_NB);
} elsif (defined $wait) {
  my $deadline = clock_gettime(CLOCK_MONOTONIC) + $wait;
  while (1) {
    $got = flock($fh, LOCK_EX | LOCK_NB) and last;
    last if clock_gettime(CLOCK_MONOTONIC) >= $deadline;
    sleep(0.05);
  }
} else {
  $got = flock($fh, LOCK_EX);
}
exit $code unless $got;
exit 0 unless @ARGV;
# Keep the lock across exec: clear close-on-exec on the locked fd.
my $flags = fcntl($fh, Fcntl::F_GETFD(), 0) // die "flock.pl: get fd flags: $!\n";
fcntl($fh, Fcntl::F_SETFD(), $flags & ~Fcntl::FD_CLOEXEC())
  or die "flock.pl: clear close-on-exec: $!\n";
exec { $ARGV[0] } @ARGV or die "flock.pl: exec $ARGV[0]: $!\n";
