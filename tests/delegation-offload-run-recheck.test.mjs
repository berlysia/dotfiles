import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  buildVerifiedRecord,
  collectOffloadInputs,
  offloadRecordPath,
} from "../home/dot_local/share/delegation/offload.ts";
import {
  SARASHINA_MODEL,
  withOffloadWorld,
  seedEntranceFiles,
} from "./lib/delegation-offload-world.mjs";

test("runOffload: a plugin added during --version fails the launch re-check", async () => {
  await withOffloadWorld(async (w) => {
    const plugin = join(w.legacy, "plugin");
    w.writeFake({
      versionHook: `fs.mkdirSync(${JSON.stringify(plugin)}, { recursive: true });`,
    });
    w.writeRecord();
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.match(result.stderr, /起動直前の再照合/);
    assert.ok(result.stderr.includes(plugin), result.stderr);
    assert.equal(w.logResults().at(-1).result, "verify");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: opencode.jsonc added during --version fails the dir check", async () => {
  await withOffloadWorld(async (w) => {
    const config = join(w.repo, "opencode.jsonc");
    w.writeFake({
      versionHook: `fs.writeFileSync(${JSON.stringify(config)}, ${JSON.stringify("{}\\n")});`,
    });
    w.writeRecord();
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（dir）/);
    assert.ok(result.stderr.includes(config), result.stderr);
    assert.equal(w.logResults().at(-1).result, "dir");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: an outside symlink added during --version fails the dir check", async () => {
  await withOffloadWorld(async (w) => {
    const outside = join(w.root, "outside");
    const link = join(w.repo, "outside-link");
    mkdirSync(outside);
    w.writeFake({
      versionHook: `fs.symlinkSync(${JSON.stringify(outside)}, ${JSON.stringify(link)});`,
    });
    w.writeRecord();
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（dir）/);
    assert.equal(w.logResults().at(-1).result, "dir");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: a record without the requested model during --version fails the re-check", async () => {
  await withOffloadWorld(async (w) => {
    const replacement = join(w.root, "record-after-version.json");
    const recordPath = offloadRecordPath(w.env);
    w.writeFake({
      versionHook: `fs.copyFileSync(${JSON.stringify(replacement)}, ${JSON.stringify(recordPath)});`,
    });
    w.writeRecord();
    const inputs = collectOffloadInputs(w.env);
    const replacementRecord = buildVerifiedRecord({
      inputs,
      version: "2.2.0",
      models: [SARASHINA_MODEL],
      targets: seedEntranceFiles(w.env, w.bin),
      now: new Date("2026-10-30T00:00:00.000Z"),
    });
    writeFileSync(replacement, JSON.stringify(replacementRecord), {
      mode: 0o600,
    });
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.match(result.stderr, /起動直前の再照合/);
    assert.equal(w.logResults().at(-1).result, "verify");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: an executable replaced during --version fails the re-check", async () => {
  await withOffloadWorld(async (w) => {
    const replacement = join(w.root, "opencode-replacement");
    w.writeFake({
      versionHook: `fs.copyFileSync(${JSON.stringify(replacement)}, process.argv[1]);`,
    });
    w.writeRecord();
    writeFileSync(replacement, w.fakeSource("", 1), { mode: 0o755 });
    chmodSync(replacement, 0o755);
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.match(result.stderr, /起動直前の再照合/);
    assert.equal(w.logResults().at(-1).result, "verify");
    assert.equal(existsSync(w.marker), false);
  });
});
