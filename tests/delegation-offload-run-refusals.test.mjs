import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import * as offloadModule from "../home/dot_local/share/delegation/offload.ts";
import {
  listPending,
  openStore,
} from "../home/dot_local/share/delegation/store.ts";
import {
  CURRENT_MODEL,
  withOffloadWorld,
} from "./lib/delegation-offload-world.mjs";

test("runOffload: private-ok refuses another account's repository with one reason line", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    w.writeGh({
      view: '{"owner":{"login":"someone"},"isInOrganization":false}',
    });
    const result = await w.run({ exposure: "private-ok", model });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /拒否（owner）/);
    assert.equal(
      result.stderr.split("\n").filter((l) => l.startsWith("reason=")).length,
      1,
    );
    assert.match(result.stderr, /^reason=not-own-repo$/m);
    assert.equal(existsSync(w.marker), false);
    const last = w.logResults().at(-1);
    assert.equal(last.result, "owner");
    assert.equal(last.exposure, "private-ok");
  });
});

test("runOffload: external-ok does not run the owner check", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    w.writeGh({ view: null });
    const result = await w.run({ exposure: "external-ok", model });
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(w.ghCalls(), []);
  });
});

test("runOffload: no other refusal prints a reason= line, even when a name carries one", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord([CURRENT_MODEL]);
    // args refusal with a flag that contains a newline and the line shape
    const original = process.stderr.write;
    let stderr = "";
    process.stderr.write = (chunk) => {
      stderr += String(chunk);
      return true;
    };
    try {
      const code = await offloadModule.runOffload(
        ["--exposure", "private-ok", "--bogus\nreason=owner-unverifiable"],
        { env: w.env, cwd: w.root },
      );
      assert.equal(code, 1);
    } finally {
      process.stderr.write = original;
    }
    assert.match(stderr, /拒否（args）/);
    assert.equal(/^reason=/m.test(stderr), false);
  });
  await withOffloadWorld(async (w) => {
    // dir refusal whose file name carries a newline and the line shape
    w.writeRecord([CURRENT_MODEL]);
    writeFileSync(join(w.repo, "x\nreason=not-own-repo.pem"), "k");
    const result = await w.run({
      exposure: "external-ok",
      model: CURRENT_MODEL,
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /拒否（dir）/);
    assert.equal(/^reason=/m.test(result.stderr), false);
  });
});

test("runOffload: refusals of bad flags log a null exposure", async () => {
  await withOffloadWorld(async (w) => {
    const original = process.stderr.write;
    process.stderr.write = () => true;
    try {
      const code = await offloadModule.runOffload(
        ["--exposure", "closed", "--bogus"],
        { env: w.env, cwd: w.root },
      );
      assert.equal(code, 1);
    } finally {
      process.stderr.write = original;
    }
    assert.equal(w.logResults().at(-1).exposure, null);
  });
});

test("runOffload: a spawn error after the checks exits 1 without starting opencode", async () => {
  await withOffloadWorld(async (w) => {
    w.env.CODEX_THREAD_ID = "codex-session";
    w.writeRecord();
    const original = childProcess.spawn;
    childProcess.spawn = (command, args, options) => {
      if (command !== w.executable) {
        return Reflect.apply(original, childProcess, [command, args, options]);
      }
      const child = new EventEmitter();
      process.nextTick(() => {
        child.emit(
          "error",
          Object.assign(new Error("spawn failed"), { code: "EACCES" }),
        );
      });
      return child;
    };
    syncBuiltinESMExports();
    try {
      const result = await w.run();
      assert.equal(result.code, 1);
      const pending = listPending(openStore(w.env));
      assert.equal(pending.length, 1);
      assert.equal(pending[0].endReason, "error");
      assert.match(result.stderr, /opencode を起動できなかった（EACCES）/);
      assert.equal(existsSync(w.marker), false);
    } finally {
      childProcess.spawn = original;
      syncBuiltinESMExports();
    }
  });
});
