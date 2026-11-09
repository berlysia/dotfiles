import assert from "node:assert/strict";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  makeDb,
  LEGACY_GLM,
  SARASHINA_MODEL,
  withOffloadWorld,
} from "./lib/delegation-offload-world.mjs";

test("runOffload: private-ok launches a Go model and logs the exposure", async () => {
  for (const [exposure, model] of [
    ["private-ok", "opencode-go/kimi-k2.7-code"],
    ["external-ok", "opencode-go/kimi-k2.7-code"],
  ]) {
    await withOffloadWorld(async (w) => {
      w.writeRecord([model]);
      const result = await w.run({ exposure, model });
      assert.equal(result.code, 0, result.stderr);
      const last = w.logResults().at(-1);
      assert.equal(last.result, "spawned");
      assert.equal(last.exposure, exposure);
      assert.equal(last.v, 1);
    });
  }
});

test("runOffload: private-ok with a non-Go model is refused with exposure and model in the log", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord([SARASHINA_MODEL]);
    const result = await w.run({
      exposure: "private-ok",
      model: SARASHINA_MODEL,
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（args）/);
    assert.match(result.stderr, /自分の非公開を渡せる/);
    const last = w.logResults().at(-1);
    assert.equal(last.result, "args");
    assert.equal(last.exposure, "private-ok");
    assert.equal(last.model, SARASHINA_MODEL);
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: the removed GLM model is refused before opencode starts", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord([LEGACY_GLM]);
    const result = await w.run({ model: LEGACY_GLM });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（args）/);
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: private-ok without a verified record is refused", async () => {
  await withOffloadWorld(async (w) => {
    const result = await w.run({
      exposure: "private-ok",
      model: "opencode-go/kimi-k2.7-code",
    });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.equal(w.logResults().at(-1).exposure, "private-ok");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: private-ok refusals after parsing keep the exposure in the log (secret brief, foreign auth)", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    writeFileSync(w.brief, `token ghp_${"a".repeat(24)}\n`, { mode: 0o600 });
    const result = await w.run({ exposure: "private-ok", model });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（brief）/);
    assert.match(result.stderr, /秘密/);
    assert.equal(w.logResults().at(-1).exposure, "private-ok");
    assert.equal(existsSync(w.marker), false);
  });
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    makeDb(join(w.authDir, "opencode.db"), [["google", 1]]).close();
    const result = await w.run({ exposure: "private-ok", model });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.match(result.stderr, /許可されない provider/);
    assert.equal(w.logResults().at(-1).exposure, "private-ok");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: stored zai auth is refused and names the logout recovery", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    makeDb(join(w.authDir, "opencode.db"), [
      ["opencode-go", 1],
      ["zai-coding-plan", 1],
    ]).close();
    w.writeRecord([model]);
    const result = await w.run({ exposure: "private-ok", model });
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /opencode auth logout zai-coding-plan/);
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: private-ok asks gh in the resolved git root even through a symlinked --dir", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    const alias = join(w.root, "alias");
    symlinkSync(w.repo, alias);
    w.writeGh({ extra: `pwd -P >> '${join(w.root, "gh-pwd.log")}'` });
    const result = await w.run({ exposure: "private-ok", model, dir: alias });
    assert.equal(result.code, 0, result.stderr);
    const pwds = readFileSync(join(w.root, "gh-pwd.log"), "utf8")
      .split("\n")
      .filter(Boolean);
    assert.deepEqual(pwds, [w.repo, w.repo]);
  });
});
