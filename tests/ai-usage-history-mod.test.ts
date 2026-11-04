import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readClaudeModStore } from "../home/dot_local/share/ai-usage/history-mod.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
function home(): string {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "llmd-mod-store-")),
  );
  roots.push(root);
  fs.mkdirSync(path.join(root, "plugins/store"), { recursive: true });
  return root;
}
const sampledAt = Date.parse("2026-11-03T12:00:00Z");
const reading = [sampledAt, 0, 42, Math.floor(sampledAt / 1000) + 3600];
function write(root: string, value: unknown): string {
  const file = path.join(root, "plugins/store/usage-line_inline-1234.json");
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}
test("reads usage-line sample tuples while excluding external data and private fields", () => {
  const root = home();
  write(root, {
    "samples:v1:session": [reading, [sampledAt, 1, 70, 1794000000]],
    "external:v1": { private: "secret" },
  });
  const result = readClaudeModStore(root);
  assert.deepEqual(result.skipped, {});
  assert.deepEqual(result.samples[0], {
    service: "claude_code",
    window: "five_hour",
    sampledAt,
    usedPercent: 42,
    resetsAt: reading[3],
  });
  assert.equal(result.samples[1]?.window, "seven_day");
  assert.ok(!JSON.stringify(result).includes("secret"));
});
test("validates tuples and continues after malformed samples", () => {
  const root = home();
  write(root, {
    "samples:v1:one": [
      null,
      [sampledAt, 2, 30, 1],
      [sampledAt, 0, 101, 1],
      [1.5, 0, 20, 1],
      [sampledAt, 0, 20, -1],
      reading,
    ],
  });
  const result = readClaudeModStore(root);
  assert.equal(result.samples.length, 1);
  assert.equal(result.skipped.invalid_value, 5);
});
test("observes rewritten snapshots and tolerates absent or malformed stores", () => {
  const root = home();
  assert.deepEqual(readClaudeModStore(root), { samples: [], skipped: {} });
  const file = write(root, { "samples:v1:one": [reading] });
  assert.equal(readClaudeModStore(root).samples.length, 1);
  write(root, { "samples:v1:one": [[sampledAt + 1, 0, 50, reading[3]]] });
  assert.equal(readClaudeModStore(root).samples[0]?.usedPercent, 50);
  fs.writeFileSync(file, "broken");
  assert.equal(readClaudeModStore(root).skipped.bad_json, 1);
});
test("ignores unrelated stores and refuses symlinks and oversized snapshots", () => {
  const root = home();
  const target = path.join(root, "plugins/store/unrelated.json");
  fs.writeFileSync(target, JSON.stringify({ "samples:v1:one": [reading] }));
  assert.equal(readClaudeModStore(root).samples.length, 0);
  const file = path.join(root, "plugins/store/usage-line_inline-1234.json");
  fs.symlinkSync(target, file);
  assert.equal(readClaudeModStore(root).skipped.symlink, 1);
  fs.unlinkSync(file);
  fs.writeFileSync(file, "");
  fs.truncateSync(file, 4 * 1024 * 1024 + 1);
  assert.equal(readClaudeModStore(root).skipped.too_large, 1);
});
