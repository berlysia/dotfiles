// Runs ~/.local/bin/keys (`bash <source>`; the source has no exec bit) as a
// process, against fake sshk and ghk scripts first on PATH. Each fake logs its
// name, arguments and whether stdin is a terminal, and exits with a code taken
// from FAKE_SSHK_EXIT / FAKE_GHK_EXIT. HOME is isolated.
import { terminal } from "./terminal-fixture.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const entry = path.join(repo, "home/dot_local/bin/executable_keys");
const scriptBin = spawnSync("sh", ["-c", "command -v script"], {
  encoding: "utf8",
}).stdout.trim();
const concurrency = { concurrency: true };

const FAKE = `#!/bin/bash
name=\${0##*/}
upper=\${name^^}
if [ -t 0 ]; then tty=tty; else tty=notty; fi
printf '%s %s [%s]\\n' "$name" "$*" "$tty" >> "$FAKE_STATE/calls"
var=FAKE_\${upper}_EXIT
exit "\${!var:-0}"
`;

function fixture(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "keys-test-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const state = path.join(root, "state");
  const home = path.join(root, "home");
  for (const dir of [bin, state, home]) fs.mkdirSync(dir);
  for (const name of ["sshk", "ghk"]) {
    fs.writeFileSync(path.join(bin, name), FAKE, { mode: 0o755 });
  }
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    FAKE_STATE: state,
  };
  const calls = () => {
    try {
      return fs.readFileSync(path.join(state, "calls"), "utf8");
    } catch {
      return "";
    }
  };
  const run = (args, extra = {}) => {
    const r = spawnSync("bash", [entry, ...args], {
      encoding: "utf8",
      env: { ...env, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ...r, lines: r.stderr.trimEnd().split("\n") };
  };
  return { env, calls, run, state };
}

const lastLine = (r) => r.lines[r.lines.length - 1];

describe("keys unlock runs sshk then ghk", concurrency, () => {
  test("both succeed", (t) => {
    const f = fixture(t);
    const r = f.run(["unlock"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.calls().trimEnd().split("\n"), [
      "sshk unlock [notty]",
      "ghk unlock [notty]",
    ]);
    assert.equal(lastLine(r), "keys: ssh ok; gh ok");
  });

  test("--lifetime goes to sshk only", (t) => {
    const f = fixture(t);
    const r = f.run(["unlock", "--lifetime", "600"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.calls().trimEnd().split("\n"), [
      "sshk unlock --lifetime 600 [notty]",
      "ghk unlock [notty]",
    ]);
  });

  test("repeated and bare trailing --lifetime pass through verbatim", (t) => {
    const f = fixture(t);
    f.run(["unlock", "--lifetime", "5", "--lifetime", "7", "--lifetime"]);
    assert.match(
      f.calls().split("\n")[0],
      /^sshk unlock --lifetime 5 --lifetime 7 --lifetime \[/,
    );
  });
});

describe("keys unlock exit codes", concurrency, () => {
  const cases = [
    [4, 0, 4, "keys: ssh exit 4; gh ok"],
    [0, 3, 3, "keys: ssh ok; gh exit 3"],
    [4, 3, 4, "keys: ssh exit 4; gh exit 3"],
    [5, 5, 5, "keys: ssh exit 5; gh exit 5"],
  ];
  for (const [ssh, gh, code, summary] of cases) {
    test(`sshk ${ssh}, ghk ${gh} -> ${code}`, (t) => {
      const f = fixture(t);
      const r = f.run(["unlock"], {
        FAKE_SSHK_EXIT: String(ssh),
        FAKE_GHK_EXIT: String(gh),
      });
      assert.equal(r.status, code);
      assert.equal(lastLine(r), summary);
      assert.equal(f.calls().trimEnd().split("\n").length, 2);
    });
  }

  for (const rc of [64, 130, 143]) {
    test(`sshk ${rc} stops before ghk, without a summary`, (t) => {
      const f = fixture(t);
      const r = f.run(["unlock"], { FAKE_SSHK_EXIT: String(rc) });
      assert.equal(r.status, rc);
      assert.deepEqual(f.calls().trimEnd().split("\n"), [
        "sshk unlock [notty]",
      ]);
      assert.ok(
        !r.lines.some((line) => line.startsWith("keys: ssh")),
        r.stderr,
      );
    });
  }
});

describe("keys argument handling", concurrency, () => {
  for (const args of [
    [],
    ["lock"],
    ["unlock", "extra"],
    ["unlock", "--lifetime", "5", "extra"],
  ]) {
    test(`keys ${args.join(" ")} is a usage error`, (t) => {
      const f = fixture(t);
      const r = f.run(args);
      assert.equal(r.status, 64);
      assert.match(r.stderr, /Usage: keys unlock/);
      assert.match(r.stderr, /^keys: /);
      assert.equal(f.calls(), "");
    });
  }

  for (const args of [
    ["--help"],
    ["unlock", "--help"],
    ["unlock", "--lifetime", "5", "--help"],
  ]) {
    test(`keys ${args.join(" ")} prints usage`, (t) => {
      const f = fixture(t);
      const r = f.run(args);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^Usage: keys unlock \[--lifetime <minutes>\]/);
      assert.equal(f.calls(), "");
    });
  }
});

test(
  "keys leaves the terminal to sshk and ghk",
  { skip: !scriptBin && "needs script" },
  (t) => {
    const f = fixture(t);
    const q = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
    const [cmd, args] = terminal(
      `bash ${q(entry)} unlock </dev/tty >/dev/null 2>&1`,
      scriptBin,
    );
    // script wants its own stdin open; the child sees the pty as stdin.
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      env: f.env,
      input: "",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.calls().trimEnd().split("\n"), [
      "sshk unlock [tty]",
      "ghk unlock [tty]",
    ]);
  },
);
