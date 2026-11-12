// Process tests for wsl-lag-snapshot: the CLI is launched as a process with a
// stub powershell.exe on PATH, so no Windows host is needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const cli = join(root, "home/dot_local/bin/executable_wsl-lag-snapshot");

function fixture(t, powershellBody) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "wsl-lag-snapshot-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  mkdirSync(bin);
  if (powershellBody !== undefined) {
    writeFileSync(
      join(bin, "powershell.exe"),
      `#!/bin/bash\n${powershellBody}\n`,
      {
        mode: 0o755,
      },
    );
  }
  const env = {
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    PATH: `${bin}:/usr/bin:/bin`,
  };
  const run = (...args) =>
    spawnSync("bash", [cli, ...args], { env, encoding: "utf8" });
  return { home, run, outDir: join(home, "state/wsl-lag-snapshot") };
}

test("writes a snapshot with both sides and strips CR from Windows output", (t) => {
  const { run, outDir } = fixture(
    t,
    `printf -- '--- counters\\r\\nfake-counter 1.0\\r\\n'`,
  );
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  const path = r.stdout.trim();
  assert.match(path, /wsl-lag-snapshot\/\d{8}-\d{6}\.txt$/);
  assert.deepEqual(readdirSync(outDir).length, 1);
  const body = readFileSync(path, "utf8");
  assert.match(body, /### WSL: memory/);
  assert.match(body, /### Windows\n--- counters\nfake-counter 1\.0\n/);
  assert.doesNotMatch(body, /\r/);
});

test("records a failed powershell.exe instead of aborting", (t) => {
  const { run } = fixture(t, "exit 3");
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(
    readFileSync(r.stdout.trim(), "utf8"),
    /\(powershell\.exe failed or timed out\)/,
  );
});

test("exits 1 without writing when powershell.exe is absent", (t) => {
  const { run, outDir } = fixture(t, undefined);
  const r = run();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /powershell\.exe not found/);
  assert.throws(() => readdirSync(outDir));
});

test("rejects unknown arguments", (t) => {
  const { run } = fixture(t, "true");
  const r = run("--now");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown argument '--now'/);
});
