import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  listPending,
  openStore,
} from "../home/dot_local/share/delegation/store.ts";
import { requiredTargetsOf } from "../home/dot_local/share/delegation/offload.ts";
import { withOffloadWorld } from "./lib/delegation-offload-world.mjs";

test("runOffload: explicit harness overrides Codex detection without a duplicate pending", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord();
    w.env.CODEX_THREAD_ID = "codex-session";
    const result = await w.run({ harness: "claude" });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(listPending(openStore(w.env)).length, 0);
  });
});

test("runOffload: explicit session wins and nonzero exit records error", async () => {
  await withOffloadWorld(async (w) => {
    w.env.CODEX_THREAD_ID = "codex-session";
    writeFileSync(
      w.executable,
      w.fakeSource().replace(/process.exit\(0\);\n$/, "process.exit(3);\n"),
    );
    w.writeRecord();
    const result = await w.run({ session: "explicit-session" });
    assert.equal(result.code, 3, result.stderr);
    const pending = listPending(openStore(w.env));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].sessionId, "explicit-session");
    assert.equal(pending[0].endReason, "error");
  });
});

test("runOffload: Codex timeout closes the pending as aborted", async () => {
  await withOffloadWorld(async (w) => {
    w.env.CODEX_THREAD_ID = "codex-session";
    w.env.DELEGATION_OFFLOAD_TIMEOUT_MS = "30";
    writeFileSync(
      w.executable,
      w
        .fakeSource()
        .replace(/process.exit\(0\);\n$/, "setInterval(() => {}, 1000);\n"),
    );
    w.writeRecord();
    const result = await w.run();
    assert.equal(result.code, 124, result.stderr);
    const pending = listPending(openStore(w.env));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].endReason, "aborted");
    assert.ok(pending[0].closedAt);
  });
});

test("runOffload: the launched opencode gets the record's five targets in OFFLOAD_SANDBOX_TARGETS and no XDG_DATA_HOME", async () => {
  await withOffloadWorld(async (w) => {
    const dump = join(w.root, "child-env.json");
    writeFileSync(
      w.executable,
      `#!${process.execPath}
const fs = require("node:fs");
if (process.argv[2] === "--version") { process.stdout.write("2.2.0\\n"); process.exit(0); }
fs.writeFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env));
process.exit(0);
`,
      { mode: 0o755 },
    );
    chmodSync(w.executable, 0o755);
    const record = w.writeRecord();
    const result = await w.run();
    assert.equal(result.code, 0, result.stderr);
    const childEnv = JSON.parse(readFileSync(dump, "utf8"));
    assert.equal("XDG_DATA_HOME" in childEnv, false);
    const labels = new Set(["safe_grep.ts", "sandbox_run.ts"]);
    const expected = requiredTargetsOf(w.env)
      .filter((t) => !labels.has(t.label))
      .map((t) => record.targets.find((r) => r.path === t.path));
    assert.equal(expected.length, 5);
    assert.ok(expected.every((t) => t !== undefined));
    assert.deepEqual(JSON.parse(childEnv.OFFLOAD_SANDBOX_TARGETS), expected);
  });
});
