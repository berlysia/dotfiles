import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readCodexSessions } from "../home/dot_local/share/ai-usage/history-codex.ts";
import type { CodexCursor } from "../home/dot_local/share/ai-usage/history-types.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
function home(): string {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "llmd-codex-")),
  );
  roots.push(root);
  return root;
}
const primary = {
  used_percent: 37,
  window_minutes: 300,
  resets_at: 1_792_608_196,
};
const secondary = {
  used_percent: 6,
  window_minutes: 10_080,
  resets_at: 1_793_194_996,
};
function row(
  limits: Record<string, unknown> = {},
  timestamp = "2026-10-21T16:54:56.536Z",
): string {
  return JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: {
      type: "token_count",
      info: { private: "conversation-must-not-leave-reader" },
      rate_limits: { limit_id: "codex", primary, secondary, ...limits },
    },
  });
}
function write(root: string, relative: string, contents: string): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}

test("reads nested sessions and archived sessions, with only quota fields returned", async () => {
  const root = home();
  write(root, "sessions/2026/10/21/a.jsonl", `${row()}\r\n`);
  write(
    root,
    "archived_sessions/b.jsonl",
    `${row({ primary: { ...primary, used_percent: 40 } })}\n`,
  );
  const result = await readCodexSessions(root);
  assert.equal(result.samples.length, 4);
  assert.deepEqual(result.skipped, {});
  assert.deepEqual(result.samples[0], {
    service: "codex",
    window: "five_hour",
    sampledAt: Date.parse("2026-10-21T16:54:56.536Z"),
    usedPercent: 37,
    resetsAt: primary.resets_at,
  });
  assert.ok(
    !JSON.stringify(result).includes("conversation-must-not-leave-reader"),
  );
});

test("uses window duration, supports older bucketless logs, skips other buckets and null data", async () => {
  const root = home();
  write(
    root,
    "sessions/a.jsonl",
    `${[
      row({ limit_id: null, primary: secondary, secondary: primary }),
      row({ limit_id: "codex_other" }),
      row({ primary: null, secondary: null }),
      row({ primary: { ...primary, window_minutes: 15 }, secondary: null }),
    ].join("\n")}\n`,
  );
  const result = await readCodexSessions(root);
  assert.deepEqual(
    result.samples.map((s) => s.window),
    ["seven_day", "five_hour"],
  );
  assert.deepEqual(result.skipped, { other_limit: 1, unknown_window: 1 });
});

test("rejects invalid values while continuing through malformed and unrelated lines", async () => {
  const root = home();
  const lines = [
    '{"rate_limits":broken}',
    row({}, "bad-date"),
    ...[-1, 101, "37", null].map((used_percent) =>
      row({ primary: { ...primary, used_percent }, secondary: null }),
    ),
    row({ primary: { ...primary, resets_at: 1.5 }, secondary: null }),
    JSON.stringify({
      type: "response_item",
      payload: { rate_limits: { primary } },
    }),
    row(),
  ];
  write(root, "sessions/a.jsonl", `${lines.join("\n")}\n`);
  const result = await readCodexSessions(root);
  assert.equal(result.samples.length, 2);
  assert.deepEqual(result.skipped, { bad_json: 1, invalid_value: 6 });
});

test("ignores an incomplete tail until its newline is appended", async () => {
  const root = home();
  write(root, "sessions/a.jsonl", `${row()}\n${row()}`);
  assert.equal((await readCodexSessions(root)).samples.length, 2);
  fs.appendFileSync(path.join(root, "sessions/a.jsonl"), "\n");
  assert.equal((await readCodexSessions(root)).samples.length, 4);
});

test("reads records crossing chunk boundaries and resumes after an oversized line", async () => {
  const root = home();
  write(
    root,
    "sessions/a.jsonl",
    `${"x".repeat(65_500)}\n${row()}\n${"x".repeat(1024 * 1024 + 1)}\n${row()}\n`,
  );
  const result = await readCodexSessions(root);
  assert.equal(result.samples.length, 4);
  assert.deepEqual(result.skipped, { line_too_long: 1 });
});

test("missing trees are empty; symlinked roots, nested directories and files are not followed", async () => {
  const root = home();
  assert.deepEqual(await readCodexSessions(root), { samples: [], skipped: {} });
  write(root, "private/a.jsonl", `${row()}\n`);
  fs.mkdirSync(path.join(root, "sessions"));
  fs.symlinkSync(
    path.join(root, "private"),
    path.join(root, "sessions", "linked"),
  );
  fs.symlinkSync(
    path.join(root, "private", "a.jsonl"),
    path.join(root, "sessions", "linked.jsonl"),
  );
  fs.symlinkSync(
    path.join(root, "private"),
    path.join(root, "archived_sessions"),
  );
  assert.deepEqual(await readCodexSessions(root), {
    samples: [],
    skipped: { symlink: 3 },
  });
});

test("resumes only appended complete lines, including after serializing the cursor", async () => {
  const root = home();
  const file = path.join(root, "sessions/a.jsonl");
  write(root, "sessions/a.jsonl", `${row()}\n${row()}`);
  const cursors = new Map<string, CodexCursor>();
  assert.equal((await readCodexSessions(root, { cursors })).samples.length, 2);
  const restored = new Map<string, CodexCursor>(
    JSON.parse(JSON.stringify([...cursors])),
  );
  assert.equal(
    (await readCodexSessions(root, { cursors: restored })).samples.length,
    0,
  );
  fs.appendFileSync(file, "\n");
  assert.equal(
    (await readCodexSessions(root, { cursors: restored })).samples.length,
    2,
  );
  assert.equal(
    (await readCodexSessions(root, { cursors: restored })).samples.length,
    0,
  );
});

test("bounded scans make progress through a large line instead of skipping the file", async () => {
  const root = home();
  write(root, "sessions/a.jsonl", `${"x".repeat(5 * 1024 * 1024)}\n${row()}\n`);
  const cursors = new Map<string, CodexCursor>();
  let samples = 0;
  let oversized = 0;
  for (let pass = 0; pass < 5; pass++) {
    const result = await readCodexSessions(root, {
      cursors,
      maxScanBytes: 2 * 1024 * 1024,
    });
    samples += result.samples.length;
    oversized += result.skipped.line_too_long ?? 0;
    assert.equal(result.skipped.too_large, undefined);
  }
  assert.equal(samples, 2);
  assert.equal(oversized, 1);
});

test("resets cursors for truncation and replacement, and ignores expired files", async () => {
  const root = home();
  const file = path.join(root, "sessions/a.jsonl");
  write(root, "sessions/a.jsonl", `${row()}\n${row()}\n`);
  const cursors = new Map<string, CodexCursor>();
  await readCodexSessions(root, { cursors });
  fs.writeFileSync(
    file,
    `${row({ primary: { ...primary, used_percent: 80 } })}\n`,
  );
  assert.equal(
    (await readCodexSessions(root, { cursors })).samples[0]?.usedPercent,
    80,
  );
  fs.renameSync(file, path.join(root, "old.jsonl"));
  fs.writeFileSync(file, `${row()}\n`);
  assert.equal((await readCodexSessions(root, { cursors })).samples.length, 2);
  fs.utimesSync(file, new Date(0), new Date(0));
  assert.deepEqual(await readCodexSessions(root, { cursors, since: 1 }), {
    samples: [],
    skipped: {},
  });
  assert.equal(cursors.size, 0);
});

test("imports a file larger than the former 256 MiB limit within a bounded pass", async () => {
  const root = home();
  write(root, "sessions/a.jsonl", `${row()}\n`);
  fs.truncateSync(path.join(root, "sessions/a.jsonl"), 300 * 1024 * 1024);
  const cursors = new Map<string, CodexCursor>();
  const result = await readCodexSessions(root, { cursors });
  assert.equal(result.samples.length, 2);
  assert.equal(result.skipped.too_large, undefined);
  assert.equal(result.skipped.scan_pending, 1);
  assert.equal([...cursors.values()][0]?.offset, 8 * 1024 * 1024);
});
