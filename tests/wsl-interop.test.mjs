// wsl_restore_interop (home/dot_shell_common/wsl_interop.sh) against a fake
// /run/WSL and a fake Windows Users directory. A socket counts only when its
// process is alive, so the live one is named after this test's own pid.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const script = path.join(repo, "home/dot_shell_common/wsl_interop.sh");
const shells = ["bash", "sh", "zsh"].filter(
  (sh) => spawnSync("sh", ["-c", `command -v ${sh}`]).status === 0,
);

function fixture(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "wsl-interop-")),
  );
  const run = path.join(root, "run");
  const users = path.join(root, "Users");
  const bin = path.join(root, "bin");
  for (const dir of [run, users, bin]) fs.mkdirSync(dir);
  const servers = [];
  t.after(() => {
    for (const s of servers) s.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const socket = async (name) => {
    const server = net.createServer();
    servers.push(server);
    await new Promise((r) => server.listen(path.join(run, name), r));
  };
  const winget = (user) => {
    const dir = path.join(users, user, "AppData/Local/Microsoft/WinGet/Links");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "op.exe"), "");
    return dir;
  };
  const run_ = (shell, env = {}) => {
    const r = spawnSync(
      shell,
      [
        "-c",
        `before=$PATH; . "$0"; wsl_restore_interop "$1" "$2"; printf '%s\\n%s\\n%s\\n' "\${WSL_INTEROP:-}" "$before" "$PATH"`,
        script,
        run,
        users,
      ],
      {
        encoding: "utf8",
        env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
      },
    );
    assert.equal(r.status, 0, r.stderr);
    const [interop, before, after] = r.stdout.split("\n");
    // Shells may add their own entries before the script runs; compare to
    // PATH as the script found it.
    return { interop, added: after.slice(before.length) };
  };
  return { users, bin, socket, winget, run: run_, runDir: run };
}

for (const shell of shells) {
  test(`${shell}: picks the newest live socket and the one op.exe directory`, async (t) => {
    const f = fixture(t);
    await f.socket("999999999_interop"); // no such process
    await f.socket(`${process.pid}_interop`);
    fs.writeFileSync(path.join(f.runDir, "1_interop"), ""); // not a socket
    const now = Date.now() / 1000;
    fs.utimesSync(path.join(f.runDir, "999999999_interop"), now, now + 10);
    const dir = f.winget("someone");
    fs.mkdirSync(path.join(f.users, "Public"));
    const r = f.run(shell);
    assert.equal(r.interop, path.join(f.runDir, `${process.pid}_interop`));
    assert.equal(r.added, `:${dir}`);
  });

  test(`${shell}: leaves a set WSL_INTEROP, an op.exe on PATH, and two candidates alone`, async (t) => {
    const f = fixture(t);
    await f.socket(`${process.pid}_interop`);
    f.winget("a");
    f.winget("b");
    const r = f.run(shell, { WSL_INTEROP: "/given" });
    assert.equal(r.interop, "/given");
    assert.equal(r.added, "");

    fs.writeFileSync(path.join(f.bin, "op.exe"), "#!/bin/sh\n", {
      mode: 0o755,
    });
    fs.rmSync(path.join(f.users, "b"), { recursive: true });
    assert.equal(f.run(shell).added, "");
  });
}
