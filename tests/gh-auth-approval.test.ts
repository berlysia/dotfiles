import assert from "node:assert/strict";
import { Worker } from "node:worker_threads";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  APPROVAL_VALUE_RE,
  consumeApproval as consumeApprovalOnPlatform,
} from "../home/dot_local/share/gh-auth/lib/approval.ts";
import { issueApproval } from "../home/dot_claude/hooks/implementations/gh-approval-mark.ts";

const consumeApproval = (value: string, env: NodeJS.ProcessEnv, now: Date) =>
  consumeApprovalOnPlatform(value, env, now, "linux");
const NOW = new Date("2026-11-06T03:04:05.000Z");

function freshRuntime(t: { after(fn: () => void): void }): string {
  const run = realpathSync(mkdtempSync(join(tmpdir(), "gh-auth-approval-")));
  chmodSync(run, 0o700);
  t.after(() => rmSync(run, { recursive: true, force: true }));
  return run;
}

function approvalDir(run: string): string {
  const dir = join(run, "gh-auth", "approvals");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function writeValue(
  dir: string,
  value: string,
  body: string,
  mode = 0o600,
): string {
  const file = join(dir, value);
  writeFileSync(file, `${body}\n`, { mode });
  chmodSync(file, mode);
  return file;
}

test("a valid issued value is accepted once and removed", (t) => {
  const run = freshRuntime(t);
  const value = "a".repeat(64);
  const dir = approvalDir(run);
  writeValue(dir, value, NOW.toISOString());
  const env = { XDG_RUNTIME_DIR: run };

  assert.deepEqual(consumeApproval(value, env, NOW), { ok: true });
  assert.equal(existsSync(join(dir, value)), false);
  assert.equal(consumeApproval(value, env, NOW).ok, false);
  assert.deepEqual(lstatSync(dir).mode & 0o777, 0o700);
});

test("two concurrent consumes produce exactly one success", (t) => {
  const run = freshRuntime(t);
  const value = "b".repeat(64);
  writeValue(approvalDir(run), value, NOW.toISOString());
  const workers = Array.from(
    { length: 2 },
    () =>
      new Worker(
        `
          const { parentPort, workerData } = require("node:worker_threads");
          void (async () => {
            const { consumeApproval } = await import(workerData.moduleUrl);
            parentPort.postMessage("ready");
            parentPort.once("message", () => {
              parentPort.postMessage(consumeApproval(
                workerData.value,
                workerData.env,
                new Date(workerData.now),
                "linux",
              ));
            });
          })();
        `,
        {
          eval: true,
          workerData: {
            moduleUrl: new URL(
              "../home/dot_local/share/gh-auth/lib/approval.ts",
              import.meta.url,
            ).href,
            value,
            env: { XDG_RUNTIME_DIR: run },
            now: NOW.toISOString(),
          },
        },
      ),
  );
  t.after(() => {
    for (const worker of workers) void worker.terminate();
  });
  const messages = (worker: Worker) =>
    new Promise((resolve, reject) => {
      worker.once("message", resolve);
      worker.once("error", reject);
    });
  const ready = workers.map(messages);
  return Promise.all(ready).then(async () => {
    const results = workers.map(messages);
    for (const worker of workers) worker.postMessage("consume now");
    const consumed = await Promise.all(results);
    assert.equal(consumed.filter((result) => result.ok).length, 1);
  });
});

test("an issue time 11 minutes ago is expired even with a fresh file", (t) => {
  const run = freshRuntime(t);
  const value = "c".repeat(64);
  writeValue(
    approvalDir(run),
    value,
    new Date(NOW.getTime() - 11 * 60_000).toISOString(),
  );
  assert.deepEqual(consumeApproval(value, { XDG_RUNTIME_DIR: run }, NOW), {
    ok: false,
    reason: "expired",
  });
});

test("malformed and outside values are refused without touching outside files", (t) => {
  const run = freshRuntime(t);
  const outside = join(run, "outside");
  writeFileSync(outside, "leave this file alone\n", { mode: 0o600 });
  const env = { XDG_RUNTIME_DIR: run };

  assert.deepEqual(consumeApproval("../x", env, NOW), {
    ok: false,
    reason: "malformed",
  });
  assert.deepEqual(consumeApproval(outside, env, NOW), {
    ok: false,
    reason: "malformed",
  });
  assert.equal(readFileSync(outside, "utf8"), "leave this file alone\n");
});

test("a symlink in approvals is refused without following it", (t) => {
  const run = freshRuntime(t);
  const value = "d".repeat(64);
  const outside = join(run, "outside");
  writeFileSync(outside, `${NOW.toISOString()}\n`, { mode: 0o600 });
  const dir = approvalDir(run);
  symlinkSync(outside, join(dir, value));

  assert.deepEqual(consumeApproval(value, { XDG_RUNTIME_DIR: run }, NOW), {
    ok: false,
    reason: "unsafe",
  });
  assert.equal(existsSync(outside), true);
});

test("a mode 644 approval file is refused", (t) => {
  const run = freshRuntime(t);
  const value = "e".repeat(64);
  writeValue(approvalDir(run), value, NOW.toISOString(), 0o644);

  assert.deepEqual(consumeApproval(value, { XDG_RUNTIME_DIR: run }, NOW), {
    ok: false,
    reason: "unsafe",
  });
});

test("a value from the real hook is accepted by consumeApproval", (t) => {
  const run = freshRuntime(t);
  const env = { XDG_RUNTIME_DIR: run };
  const value = issueApproval(env, NOW, "linux");
  assert.notEqual(value, null);
  assert.match(value ?? "", APPROVAL_VALUE_RE);
  assert.deepEqual(consumeApproval(value ?? "", env, NOW), { ok: true });
});

test("hook and wrapper keep equal approval value regex source text", () => {
  const root = join(import.meta.dirname, "..");
  const approvalSource = readFileSync(
    join(root, "home/dot_local/share/gh-auth/lib/approval.ts"),
    "utf8",
  );
  const hookSource = readFileSync(
    join(root, "home/dot_claude/hooks/implementations/gh-approval-mark.ts"),
    "utf8",
  );
  const valueLine = (source: string) =>
    source
      .split(/\r?\n/)
      .find((line) => line.startsWith("export const APPROVAL_VALUE_RE = "));

  assert.ok(valueLine(approvalSource));
  assert.equal(valueLine(approvalSource), valueLine(hookSource));
});
