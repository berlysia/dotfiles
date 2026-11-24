// Keep the pipe open after EOF so script does not receive EOF before the command finishes.
/**
 * @param {string} command
 * @param {string} [scriptBin] the `script` binary; a fixture whose PATH holds
 *   only fakes passes the path it resolved before replacing PATH
 * @returns {[string, string[]]}
 */
export function terminal(command, scriptBin) {
  return process.platform === "darwin"
    ? [
        "perl",
        [
          "-e",
          'pipe(my $r, my $w) or die $!; my $parent=$$; my $copy=fork() // die $!; if (!$copy) { close $r; while (sysread(STDIN, my $buf, 4096)) { syswrite($w, $buf) } while (getppid() == $parent) { sleep 1 } exit } close $w; my $child=fork() // die $!; if (!$child) { open(STDIN, "<&", $r) or die $!; exec @ARGV or die $! } close $r; waitpid($child, 0); my $rc=$?; kill "KILL", $copy; waitpid($copy, 0); exit(($rc & 127) ? 128+($rc & 127) : $rc >> 8);',
          "--",
          scriptBin ?? "/usr/bin/script",
          "-q",
          "/dev/null",
          "bash",
          "-c",
          command,
        ],
      ]
    : [scriptBin ?? "script", ["-qec", command, "/dev/null"]];
}
