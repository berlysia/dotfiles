import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { spawn } from "node:child_process";
import { writeFakeBin } from "../../home/dot_claude/hooks/tests/support/fake-bin.ts";
import {
  inventoryTemplate,
  validateRegisterKeyRequestText,
  buildRegisterKeyEdit,
} from "../../home/dot_local/bin/executable_tailnet-ssh.mts";
import {
  createTailnetFixture,
  legacyInventoryItem,
} from "./tailnet-ssh-fixture.mjs";

export const fx = createTailnetFixture();
export const { keyDirectory, key, fixture, scenario } = fx;

export function sectionItemFromModel(model) {
  return inventoryTemplate(legacyInventoryItem(model.inventory));
}

export function requestText(name, publicKey, host, keyFingerprint = undefined) {
  return JSON.stringify({
    name,
    publicKey,
    ...(keyFingerprint !== undefined ? { keyFingerprint } : {}),
    ...(host ? { host } : {}),
  });
}

export function newHost(overrides = {}) {
  return {
    name: "new-host",
    hostname: "new-host.invalid",
    user: "fictional-user",
    platform: process.platform === "darwin" ? "darwin" : "linux",
    localHostname: "new-host-machine.invalid",
    ...overrides,
  };
}

export function registrationScenario(t) {
  const model = scenario(t);
  model.inventory.machines.forEach((machine, index) => {
    machine.localHostname = `fixture-machine-${index}.invalid`;
  });
  return model;
}
export function lockPaths(home) {
  const directory = join(home, ".config", "tailnet-ssh");
  return { directory, path: join(directory, "register-key.lock") };
}

export function assertLockClean(home) {
  const { directory, path } = lockPaths(home);
  assert.equal(existsSync(path), false);
  assert.deepEqual(readdirSync(directory), []);
}

export function createRegisterCliHarness(t, options = {}) {
  const model = registrationScenario(t);
  const home = fixture(t);
  const initial = sectionItemFromModel(model);
  const publicKey = options.publicKey ?? key(82);
  const request = requestText(
    options.name ?? "cli-register-key",
    publicKey,
    options.host,
  );
  const validated = validateRegisterKeyRequestText(request);
  const dryRun = buildRegisterKeyEdit(initial, validated).item;
  const bin = join(home, "bin");
  mkdirSync(bin);
  const itemPath = join(home, "item.json");
  const dryRunPath = join(home, "dry-run.json");
  const requestPath = join(home, "request.json");
  const helperPath = join(home, "tailnet-ssh.mts");
  const logPath = join(home, "op.log");
  const markerPath = join(home, "op.marker");
  const getReleasePath = join(home, "get.release");
  const getCountPath = join(home, "get-count");
  writeFileSync(itemPath, JSON.stringify(initial));
  writeFileSync(dryRunPath, JSON.stringify(options.dryRun ?? dryRun));
  writeFileSync(requestPath, request);
  copyFileSync(
    new URL(
      "../../home/dot_local/bin/executable_tailnet-ssh.mts",
      import.meta.url,
    ),
    helperPath,
  );
  const opPath = join(bin, "op");
  writeFakeBin(
    opPath,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.TAILNET_TEST_LOG, JSON.stringify(args) + "\\n");
if (args[1] === "get") {
  const countPath = process.env.TAILNET_TEST_GET_COUNT;
  const count = Number(fs.existsSync(countPath) ? fs.readFileSync(countPath, "utf8") : "0") + 1;
  fs.writeFileSync(countPath, String(count));
  if (count === 1 && process.env.TAILNET_TEST_MARKER) {
    fs.writeFileSync(process.env.TAILNET_TEST_MARKER, "get");
    if (process.env.TAILNET_TEST_GET_RELEASE) {
      while (!fs.existsSync(process.env.TAILNET_TEST_GET_RELEASE)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
  }
  process.stdout.write(fs.readFileSync(process.env.TAILNET_TEST_ITEM, "utf8"));
} else if (args[1] === "list") {
  const item = JSON.parse(fs.readFileSync(process.env.TAILNET_TEST_ITEM, "utf8"));
  process.stdout.write(JSON.stringify([{ id: item.id, title: "Tailnet SSH inventory" }]));
} else if (args[1] === "edit" && args.includes("--dry-run")) {
  process.stdout.write(fs.readFileSync(process.env.TAILNET_TEST_DRY_RUN, "utf8"));
} else if (args[1] === "edit") {
  if (process.env.TAILNET_TEST_EDIT_MARKER) {
    fs.writeFileSync(process.env.TAILNET_TEST_EDIT_MARKER, "edit");
    process.kill(process.ppid, "SIGTERM");
  }
}
`,
  );
  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`,
    TAILNET_TEST_ITEM: itemPath,
    TAILNET_TEST_DRY_RUN: dryRunPath,
    TAILNET_TEST_LOG: logPath,
    TAILNET_TEST_MARKER: options.markerFirstGet ? markerPath : "",
    TAILNET_TEST_GET_RELEASE: options.holdFirstGet ? getReleasePath : "",
    TAILNET_TEST_GET_COUNT: getCountPath,
  };
  return {
    bin,
    dryRun,
    env,
    getCountPath,
    getReleasePath,
    helperPath,
    home,
    initial,
    logPath,
    markerPath,
    opPath,
    requestPath,
  };
}

export function spawnRegisterCli(
  harness,
  args = ["register-key", harness.requestPath],
) {
  const child = spawn(process.execPath, [harness.helperPath, ...args], {
    env: harness.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  child.stdin.end();
  return {
    child,
    output: () => ({ stdout, stderr }),
    exited: new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    }),
  };
}

export async function waitForFile(path, child, timeoutMs = 2500, output) {
  const deadline = Date.now() + timeoutMs;
  while (
    !existsSync(path) &&
    Date.now() < deadline &&
    child.exitCode === null
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(
    existsSync(path),
    `timed out waiting for ${path} (exit ${child.exitCode}; stderr: ${output ? output().stderr : "n/a"})`,
  );
}
