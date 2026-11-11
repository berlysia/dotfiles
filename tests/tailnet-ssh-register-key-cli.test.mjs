import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import {
  validateRegisterKeyRequestText,
  buildRegisterKeyEdit,
} from "../home/dot_local/bin/executable_tailnet-ssh.mts";
import {
  fx,
  key,
  requestText,
  newHost,
  lockPaths,
  assertLockClean,
  createRegisterCliHarness,
  spawnRegisterCli,
  waitForFile,
} from "./lib/tailnet-ssh-register-key-support.mjs";

after(() => fx.cleanup());

test("register-key CLI rejects duplicate keys before listing and validates argument counts", (t) => {
  const harness = createRegisterCliHarness(t, { name: "duplicate-cli-key" });
  writeFileSync(harness.requestPath, requestText("duplicate-cli-key", key(1)));
  const duplicate = spawnSync(
    process.execPath,
    [harness.helperPath, "register-key", harness.requestPath],
    { encoding: "utf8", env: harness.env },
  );
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /A key is registered more than once/);
  assert.deepEqual(
    readFileSync(harness.logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).slice(0, 2)),
    [["item", "get"]],
  );

  rmSync(harness.logPath);
  for (const args of [
    ["register-key"],
    ["register-key", harness.requestPath, "extra.json"],
  ]) {
    const result = spawnSync(process.execPath, [harness.helperPath, ...args], {
      encoding: "utf8",
      env: harness.env,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage: dotfiles tailnet-ssh register-key/);
  }
  assert.equal(existsSync(harness.logPath), false);
});

test("register-key help is side-effect free", (t) => {
  const harness = createRegisterCliHarness(t);
  const result = spawnSync(process.execPath, [harness.helperPath, "--help"], {
    encoding: "utf8",
    env: harness.env,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /register-key <request\.json>/);
  assert.equal(existsSync(harness.logPath), false);
});

test("register-key releases its lock after SIGTERM and SIGINT during op get", async (t) => {
  for (const signal of ["SIGTERM", "SIGINT"]) {
    await t.test(signal, async (st) => {
      const harness = createRegisterCliHarness(st, {
        markerFirstGet: true,
        holdFirstGet: true,
      });
      const running = spawnRegisterCli(harness);
      let result;
      try {
        await waitForFile(
          harness.markerPath,
          running.child,
          2500,
          running.output,
        );
        assert.equal(existsSync(lockPaths(harness.home).path), true);
        running.child.kill(signal);
      } finally {
        writeFileSync(harness.getReleasePath, "released");
        result = await running.exited;
      }
      assert.ok(result.code !== 0 || result.signal !== null);
      assertLockClean(harness.home);
    });
  }
});

test("register-key keeps the lock until a writing edit finishes after SIGTERM", async (t) => {
  const harness = createRegisterCliHarness(t, { host: newHost() });
  const driverPath = join(harness.home, "register-driver.mjs");
  writeFileSync(
    driverPath,
    `import { readFileSync } from "node:fs";
import { registerKey } from "./tailnet-ssh.mts";
try {
  registerKey(readFileSync(process.env.TAILNET_TEST_REQUEST, "utf8"), process.env.HOME, undefined, {
    stdinIsTTY: true,
    stdoutIsTTY: true,
    readConfirmation: () => "y",
    writeOutput: () => {},
  });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`,
  );
  const expected = buildRegisterKeyEdit(
    harness.initial,
    validateRegisterKeyRequestText(readFileSync(harness.requestPath, "utf8")),
  );
  const finalPath = join(harness.home, "final.json");
  writeFileSync(finalPath, JSON.stringify(expected.item));
  const editMarker = join(harness.home, "edit.marker");
  const editReleasePath = join(harness.home, "edit.release");
  const countedOpPath = join(harness.bin, "op");
  writeFakeBin(
    countedOpPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TAILNET_TEST_LOG, JSON.stringify(args) + "\\n");
if (args[1] === "get") {
  const count = Number(fs.existsSync(process.env.TAILNET_TEST_GET_COUNT) ? fs.readFileSync(process.env.TAILNET_TEST_GET_COUNT, "utf8") : "0") + 1;
  fs.writeFileSync(process.env.TAILNET_TEST_GET_COUNT, String(count));
  process.stdout.write(fs.readFileSync(count === 3 ? process.env.TAILNET_TEST_FINAL : process.env.TAILNET_TEST_ITEM, "utf8"));
} else if (args[1] === "list") {
  const item = JSON.parse(fs.readFileSync(process.env.TAILNET_TEST_ITEM, "utf8"));
  process.stdout.write(JSON.stringify([{ id: item.id, title: "Tailnet SSH inventory" }]));
} else if (args[1] === "edit" && args.includes("--dry-run")) {
  process.stdout.write(fs.readFileSync(process.env.TAILNET_TEST_DRY_RUN, "utf8"));
} else if (args[1] === "edit") {
  fs.writeFileSync(process.env.TAILNET_TEST_EDIT_MARKER, "edit");
  while (!fs.existsSync(process.env.TAILNET_TEST_EDIT_RELEASE)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
`,
  );
  const driverEnv = {
    ...harness.env,
    TAILNET_TEST_REQUEST: harness.requestPath,
    TAILNET_TEST_FINAL: finalPath,
    TAILNET_TEST_EDIT_MARKER: editMarker,
    TAILNET_TEST_EDIT_RELEASE: editReleasePath,
  };
  const driver = spawn(process.execPath, [driverPath], {
    env: driverEnv,
    stdio: ["ignore", "ignore", "ignore"],
  });
  const driverExit = new Promise((resolve) => driver.once("exit", resolve));
  let exit;
  try {
    await waitForFile(editMarker, driver);
    assert.equal(existsSync(lockPaths(harness.home).path), true);
    driver.kill("SIGTERM");
    const second = spawnSync(
      process.execPath,
      [harness.helperPath, "register-key", harness.requestPath],
      { encoding: "utf8", env: harness.env },
    );
    assert.equal(second.status, 1);
    assert.match(second.stderr, /register-key lock is held/);
    assert.equal(driver.exitCode, null);
    assert.equal(existsSync(lockPaths(harness.home).path), true);
  } finally {
    writeFileSync(editReleasePath, "released");
    exit = await driverExit;
  }
  assert.ok(exit !== 0);
  assertLockClean(harness.home);
});

test("register-key serializes simultaneous CLI processes", async (t) => {
  const concurrent = createRegisterCliHarness(t, {
    markerFirstGet: true,
    holdFirstGet: true,
  });
  const firstRun = spawnRegisterCli(concurrent);
  let secondOutcome;
  try {
    await waitForFile(concurrent.markerPath, firstRun.child);
    const secondRun = spawnRegisterCli(concurrent);
    secondOutcome = await secondRun.exited;
  } finally {
    writeFileSync(concurrent.getReleasePath, "released");
  }
  const firstOutcome = await firstRun.exited;
  const outcomes = [firstOutcome, secondOutcome];
  assert.ok(outcomes.every(({ code }) => code !== 0));
  const calls = readFileSync(concurrent.logPath, "utf8").trim().split("\n");
  assert.equal(calls.length, 3);
  const loggedArgs = calls.map((line) => JSON.parse(line));
  assert.deepEqual(
    loggedArgs.map((args) => args[1]),
    ["get", "list", "edit"],
  );
  assert.ok(loggedArgs[2].includes("--dry-run"));
  assertLockClean(concurrent.home);
});
