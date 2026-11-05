import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(repoRoot, "home/dot_shell_common/wslg_health.sh");

const westonCrash = (pid) =>
  `[11:30:23.426] <5>WSLGd: Run:110: pid ${pid} terminated with signal 11, /usr/bin/sh -c /usr/bin/weston --backend=rdp-backend.so --socket=wayland-0`;
const msrdcExit =
  "[11:30:23.770] <5>WSLGd: Run:108: pid 9 exited with status 0, /init /mnt/c/Program Files/WSL/msrdc.exe msrdc.exe /wslg";
const otherCrash =
  "[11:30:24.000] <5>WSLGd: Run:110: pid 7 terminated with signal 11, /usr/bin/pulseaudio --log-time=true";

let dir;
before(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "wslg-health-")));
});
after(() => rmSync(dir, { recursive: true, force: true }));

function writeLog(name, lines) {
  const path = join(dir, name);
  writeFileSync(path, lines.join("\n") + "\n");
  return path;
}

// Sources the script the way human.sh does, then prints any helper variable that leaked.
function runShell(shell, env) {
  const probe = `. "${script}"; echo "leak=[\${_wslg_log-}\${_wslg_threshold-}\${_wslg_crashes-}]"`;
  const result = spawnSync(shell, ["-c", probe], {
    env: { PATH: process.env.PATH, HOME: dir, ...env },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result;
}

// The unit CI job has no zsh; the zsh cases run wherever zsh is installed (WSL, where this matters).
const hasShell = (shell) => spawnSync(shell, ["-c", ":"]).status === 0;

for (const shell of ["sh", "zsh"]) {
  describe(
    `wslg_health.sh (${shell})`,
    { skip: !hasShell(shell) && `${shell} is not installed` },
    () => {
      it("warns with the count when weston crashed 3 times", () => {
        const log = writeLog(`three-${shell}`, [
          westonCrash(1),
          msrdcExit,
          westonCrash(2),
          westonCrash(3),
        ]);
        const { stderr, stdout } = runShell(shell, {
          WSL_DISTRO_NAME: "Ubuntu",
          WSLG_HEALTH_LOG: log,
        });
        assert.match(stderr, /3 回異常終了/);
        assert.match(stderr, /wsl --shutdown/);
        assert.equal(stdout.trim(), "leak=[]");
      });

      it("stays silent at 2 weston crashes and ignores other processes", () => {
        const log = writeLog(`two-${shell}`, [
          westonCrash(1),
          otherCrash,
          otherCrash,
          westonCrash(2),
        ]);
        const { stderr } = runShell(shell, {
          WSL_DISTRO_NAME: "Ubuntu",
          WSLG_HEALTH_LOG: log,
        });
        assert.equal(stderr, "");
      });

      it("stays silent outside WSL even with a crashing log", () => {
        const log = writeLog(`nowsl-${shell}`, [
          westonCrash(1),
          westonCrash(2),
          westonCrash(3),
        ]);
        const { stderr } = runShell(shell, { WSLG_HEALTH_LOG: log });
        assert.equal(stderr, "");
      });

      it("stays silent when the log does not exist", () => {
        const { stderr, stdout } = runShell(shell, {
          WSL_DISTRO_NAME: "Ubuntu",
          WSLG_HEALTH_LOG: join(dir, "missing.log"),
        });
        assert.equal(stderr, "");
        assert.equal(stdout.trim(), "leak=[]");
      });
    },
  );
}
