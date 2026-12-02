import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  existsSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";

const root = realpathSync(
  mkdtempSync(join(tmpdir(), "delegation-in-process-")),
);
const decoy = join(root, "decoy");
const home = join(root, "home");
mkdirSync(decoy);
mkdirSync(home);
const oldHome = process.env.HOME;
const oldData = process.env.XDG_DATA_HOME;
process.env.HOME = decoy;
process.env.XDG_DATA_HOME = decoy;
let processOut = "";
let processErr = "";
const originalOut = process.stdout.write;
const originalErr = process.stderr.write;
process.stdout.write = (chunk) => {
  processOut += String(chunk);
  return true;
};
process.stderr.write = (chunk) => {
  processErr += String(chunk);
  return true;
};
const { runCli } = await import("../home/dot_local/share/delegation/cli.ts");
process.stdout.write = originalOut;
process.stderr.write = originalErr;

after(() => {
  try {
    assert.deepEqual(readdirSync(decoy), []);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = oldData;
    rmSync(root, { recursive: true, force: true });
  }
});

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      env: { HOME: home, PATH: "" },
      cwd: root,
      stdin: Readable.from([]),
      stdout: {
        write: (s) => {
          stdout += s;
        },
      },
      stderr: {
        write: (s) => {
          stderr += s;
        },
      },
    },
    output: () => ({ stdout, stderr }),
  };
}

async function withoutProcessOutput(fn) {
  let stdout = "";
  let stderr = "";
  const out = process.stdout.write;
  const err = process.stderr.write;
  process.stdout.write = (chunk) => ((stdout += String(chunk)), true);
  process.stderr.write = (chunk) => ((stderr += String(chunk)), true);
  try {
    const result = await fn();
    assert.equal(stdout, "");
    assert.equal(stderr, "");
    return result;
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

test("import has no output or files", () => {
  assert.equal(processOut, "");
  assert.equal(processErr, "");
  assert.deepEqual(readdirSync(decoy), []);
  assert.deepEqual(readdirSync(home), []);
});

test("record uses injected HOME and output streams", async () => {
  const c = capture();
  const code = await withoutProcessOutput(() =>
    runCli(
      [
        "record",
        "--manual",
        "--harness",
        "codex-cli",
        "--model",
        "test",
        "--effort",
        "high",
        "--kind",
        "impl",
        "--size",
        "M",
        "--verdict",
        "adopted",
        "--reworks",
        "0",
      ],
      c.io,
    ),
  );
  assert.equal(code, 0, c.output().stderr);
  assert.match(c.output().stdout, /^recorded d-/);
  assert.equal(c.output().stderr, "");
  assert.equal(
    existsSync(
      join(home, ".local", "share", "delegation-ledger", "ledger.jsonl"),
    ),
    true,
  );
  assert.deepEqual(readdirSync(decoy), []);
});

test("offload is an unknown command and reports on injected stderr", async () => {
  const c = capture();
  let leaked = "";
  const original = process.stderr.write;
  process.stderr.write = (chunk) => {
    leaked += String(chunk);
    return true;
  };
  let code;
  try {
    code = await runCli(["offload", "--bogus"], c.io);
  } finally {
    process.stderr.write = original;
  }
  assert.equal(code, 2);
  assert.match(c.output().stderr, /unknown command: offload/);
  assert.equal(c.output().stdout, "");
  assert.equal(leaked, "");
});

test("route invalid exclusion returns usage error without stdout", async () => {
  const c = capture();
  assert.equal(
    await withoutProcessOutput(() =>
      runCli(["route", "--exclude", "bogus"], c.io),
    ),
    2,
  );
  assert.equal(c.output().stdout, "");
  assert.match(c.output().stderr, /bogus/);
});
