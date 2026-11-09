import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { writeFakeBin, writeFakeBinForTest } from "../support/fake-bin.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "fake-bin-test-")));
after(() => rmSync(root, { recursive: true, force: true }));
let index = 0;
const dest = () => join(root, String(index++));
const run = (path: string, env: NodeJS.ProcessEnv = process.env) =>
  execFileSync(path, { encoding: "utf8", env });
const one = "#!/bin/sh\necho one\n";

test("same content shares an inode and executes", () => {
  const a = writeFakeBin(dest(), one);
  const b = writeFakeBin(dest(), one);
  assert.equal(statSync(a).ino, statSync(b).ino);
  assert.equal(statSync(a).nlink, 3);
  assert.equal(run(a), "one\n");
  assert.equal(run(b), "one\n");
});

test("cache checks and warms once without changing mtime", () => {
  let checks = 0,
    warms = 0,
    cachePath = "";
  const hooks = {
    onCheck: (p: string) => {
      checks++;
      cachePath = p;
    },
    onWarmup: () => {
      warms++;
    },
  };
  const content = "#!/bin/sh\necho cache\n";
  writeFakeBinForTest(dest(), content, undefined, hooks);
  const mtime = statSync(cachePath).mtimeMs;
  writeFakeBinForTest(dest(), content, undefined, hooks);
  assert.equal(checks, 1);
  assert.equal(warms, 1);
  assert.equal(statSync(cachePath).mtimeMs, mtime);
});

test("different content has different inodes", () => {
  assert.notEqual(
    statSync(writeFakeBin(dest(), "#!/bin/sh\necho alpha\n")).ino,
    statSync(writeFakeBin(dest(), "#!/bin/sh\necho beta\n")).ino,
  );
});

test("replacing a hardlink preserves the old cached executable", () => {
  const a = writeFakeBin(dest(), one);
  const b = writeFakeBin(dest(), one);
  writeFakeBin(a, "#!/bin/sh\necho replacement\n");
  assert.equal(run(b), "one\n");
  assert.equal(run(a), "replacement\n");
});

test("warmup guard prevents side effects and normal execution writes", () => {
  const log = dest();
  const a = writeFakeBin(dest(), '#!/bin/sh\necho "$1" >> "$LOG"\n');
  assert.equal(existsSync(log), false);
  execFileSync(a, ["hello"], { env: { ...process.env, LOG: log } });
  assert.equal(readFileSync(log, "utf8"), "hello\n");
});

test("unsupported and missing interpreters are rejected before writing", () => {
  for (const content of ["#!/usr/bin/python3\n", "echo hi"]) {
    const a = dest();
    assert.throws(
      () => writeFakeBin(a, content),
      (error: Error) =>
        error instanceof TypeError &&
        error.message.includes(a) &&
        error.message.includes(
          content.startsWith("#!") ? "python3" : "<missing>",
        ),
    );
    assert.equal(existsSync(a), false);
  }
});

test("warmup exits before a failing script body", () => {
  const a = writeFakeBin(dest(), "#!/bin/sh\nexit 3\n");
  assert.equal(spawnSync(a).status, 3);
});

test("invalid shell and JavaScript syntax leaves no destination", () => {
  for (const content of ["#!/bin/sh\n)\n", `#!${process.execPath}\n{\n`]) {
    const a = dest();
    assert.throws(() => writeFakeBin(a, content), /Syntax check/);
    assert.equal(existsSync(a), false);
  }
});

test("EXDEV copies and warms an independent executable", () => {
  let warms = 0;
  const a = writeFakeBinForTest(dest(), "#!/bin/sh\necho exdev\n", undefined, {
    link: () => {
      throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    },
    onWarmup: () => {
      warms++;
    },
  });
  assert.equal(warms, 2);
  assert.equal(statSync(a).nlink, 1);
  assert.equal(statSync(a).mode & 0o777, 0o755);
  assert.equal(run(a), "exdev\n");
});
