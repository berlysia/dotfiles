// Interpreter cases of fake-bin.test.ts, split out so that the two files run in
// parallel: every case here pays macOS's first-exec scan for a new inode.

import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { writeFakeBin } from "../support/fake-bin.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "fake-bin-test-")));
after(() => rmSync(root, { recursive: true, force: true }));
let index = 0;
const dest = () => join(root, String(index++));
const run = (path: string, env: NodeJS.ProcessEnv = process.env) =>
  execFileSync(path, { encoding: "utf8", env });

test("node shebang forms receive a JavaScript guard", () => {
  for (const interpreter of ["/usr/bin/env node", process.execPath]) {
    const a = writeFakeBin(
      dest(),
      `#!${interpreter}\nconsole.log('node ok');\n`,
    );
    assert.match(
      readFileSync(a, "utf8"),
      /\nif \(process\.env\.FAKE_BIN_WARMUP\) process\.exit\(0\);\n/,
    );
    assert.equal(run(a), "node ok\n");
  }
});

test("bun is found through warmupPath", () => {
  const bun = (process.env.PATH || "")
    .split(delimiter)
    .map((p) => join(p, "bun"))
    .find(existsSync);
  assert.ok(bun, "bun must be on PATH");
  const bin = dirname(bun);
  const a = writeFakeBin(
    dest(),
    "#!/usr/bin/env bun\nconsole.log('bun ok');\n",
    { warmupPath: bin },
  );
  assert.equal(
    run(a, { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` }),
    "bun ok\n",
  );
});

test("syntax checks and warmups ignore parent startup hooks", () => {
  const marker = dest(),
    nodeHook = dest(),
    bashHook = dest();
  writeFileSync(
    nodeHook,
    `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'node')`,
  );
  writeFileSync(bashHook, `echo bash > '${marker}'\n`);
  const oldNode = process.env.NODE_OPTIONS,
    oldBash = process.env.BASH_ENV;
  try {
    process.env.NODE_OPTIONS = `--require ${nodeHook}`;
    process.env.BASH_ENV = bashHook;
    writeFakeBin(dest(), `#!${process.execPath}\nconsole.log('isolated');\n`);
    writeFakeBin(dest(), "#!/bin/bash\necho isolated\n");
    assert.equal(existsSync(marker), false);
  } finally {
    if (oldNode === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = oldNode;
    if (oldBash === undefined) delete process.env.BASH_ENV;
    else process.env.BASH_ENV = oldBash;
  }
});

test("process exit removes its cache directory", () => {
  const helper = resolve("home/dot_claude/hooks/tests/support/fake-bin.ts");
  const script = `import {writeFakeBinForTest} from ${JSON.stringify(helper)}; writeFakeBinForTest(${JSON.stringify(dest())}, '#!/bin/sh\\necho child\\n', undefined, {onCheck: p => console.log(p)});`;
  const path = execFileSync(
    process.execPath,
    ["--input-type=module", "-e", script],
    { encoding: "utf8" },
  ).trim();
  assert.equal(existsSync(dirname(path)), false);
});
