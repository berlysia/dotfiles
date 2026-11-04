import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readClaudeSpool } from "../home/dot_local/share/ai-usage/history-spool.ts";
import type { ImportCursor } from "../home/dot_local/share/ai-usage/history-types.ts";

const tmpRoots: string[] = [];
function makeSpoolDir(): string {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "llmd-spool-")),
  );
  tmpRoots.push(root);
  return root;
}
after(() => {
  for (const root of tmpRoots)
    fs.rmSync(root, { recursive: true, force: true });
});

const FILE = "claude-rate-limits.ndjson";

function row(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    sampledAt: 1_790_000_000_000,
    window: "five_hour",
    usedPercent: 12.5,
    resetsAt: 1_792_435_313,
    ...overrides,
  });
}

function writeSpool(dir: string, body: string): void {
  fs.writeFileSync(path.join(dir, FILE), body);
}

describe("readClaudeSpool", () => {
  test("reads two terminated rows and ignores an unterminated tail", () => {
    const dir = makeSpoolDir();
    writeSpool(
      dir,
      `${row()}\n${row({ window: "seven_day", sampledAt: 1_790_000_001_000 })}\n${row({ sampledAt: 1_790_000_002_000 })}`,
    );
    const result = readClaudeSpool(dir);
    assert.equal(result.samples.length, 2);
    assert.deepEqual(result.skipped, {});
    assert.deepEqual(result.samples[0], {
      service: "claude_code",
      window: "five_hour",
      sampledAt: 1_790_000_000_000,
      usedPercent: 12.5,
      resetsAt: 1_792_435_313,
    });
    assert.equal(result.samples[1]?.window, "seven_day");
  });

  test("counts each kind of bad row, skips empty lines, accepts CRLF", () => {
    const dir = makeSpoolDir();
    const bigPad = "x".repeat(5000);
    const lines = [
      row({ v: 2 }), // unknown_version
      '{"v":1,"sampledAt":', // bad_json
      row({ window: "daily" }), // unknown_window
      row({ usedPercent: 120 }), // invalid_value
      row({ usedPercent: "50" }), // invalid_value
      row({ resetsAt: -1 }), // invalid_value
      row({ resetsAt: 1.5 }), // invalid_value
      row({ sampledAt: "x" }), // invalid_value
      JSON.stringify({
        v: 1,
        sampledAt: 1_790_000_000_000,
        usedPercent: 1,
        resetsAt: 5,
      }), // missing window: invalid_value
      row({ pad: bigPad }), // line_too_long
      "", // empty: not counted
      `${row({ sampledAt: 1_790_000_009_000 })}\r`, // CRLF: accepted
    ];
    writeSpool(dir, `${lines.join("\n")}\n`);
    const result = readClaudeSpool(dir);
    assert.equal(result.samples.length, 1);
    assert.equal(result.samples[0]?.sampledAt, 1_790_000_009_000);
    assert.deepEqual(result.skipped, {
      unknown_version: 1,
      bad_json: 1,
      unknown_window: 1,
      invalid_value: 6,
      line_too_long: 1,
    });
  });

  test("ignores unknown keys on a v:1 row", () => {
    const dir = makeSpoolDir();
    writeSpool(dir, `${row({ extra: "ignored" })}\n`);
    const result = readClaudeSpool(dir);
    assert.equal(result.samples.length, 1);
    assert.deepEqual(result.skipped, {});
    assert.equal("extra" in (result.samples[0] ?? {}), false);
  });

  test("returns rows with the same sampledAt in file order", () => {
    const dir = makeSpoolDir();
    writeSpool(
      dir,
      `${row({ usedPercent: 10 })}\n${row({ usedPercent: 20 })}\n`,
    );
    const result = readClaudeSpool(dir);
    assert.deepEqual(
      result.samples.map((s) => s.usedPercent),
      [10, 20],
    );
  });

  test("missing spool file gives zero samples", () => {
    const dir = makeSpoolDir();
    assert.deepEqual(readClaudeSpool(dir), { samples: [], skipped: {} });
  });

  test("missing spool directory gives zero samples", () => {
    const dir = makeSpoolDir();
    assert.deepEqual(readClaudeSpool(path.join(dir, "nope")), {
      samples: [],
      skipped: {},
    });
  });

  test("a symlinked spool file is not followed", () => {
    const dir = makeSpoolDir();
    const target = path.join(dir, "elsewhere.ndjson");
    fs.writeFileSync(target, `${row()}\n`);
    const spool = path.join(dir, "spool");
    fs.mkdirSync(spool);
    fs.symlinkSync(target, path.join(spool, FILE));
    assert.deepEqual(readClaudeSpool(spool), {
      samples: [],
      skipped: { symlink: 1 },
    });
  });

  test("a symlinked spool directory is not followed", () => {
    const dir = makeSpoolDir();
    const real = path.join(dir, "real");
    fs.mkdirSync(real);
    writeSpool(real, `${row()}\n`);
    const link = path.join(dir, "link");
    fs.symlinkSync(real, link);
    assert.deepEqual(readClaudeSpool(link), {
      samples: [],
      skipped: { symlink: 1 },
    });
  });

  test("claude-last.json and errors.log are not read as samples", () => {
    const dir = makeSpoolDir();
    fs.writeFileSync(path.join(dir, "claude-last.json"), `${row()}\n`);
    fs.writeFileSync(path.join(dir, "errors.log"), `${row()}\n`);
    assert.deepEqual(readClaudeSpool(dir), { samples: [], skipped: {} });
  });

  test("a file larger than 64MB is consumed in bounded passes", () => {
    const dir = makeSpoolDir();
    const fd = fs.openSync(path.join(dir, FILE), "w");
    fs.ftruncateSync(fd, 64 * 1024 * 1024 + 1);
    fs.closeSync(fd);
    const cursors = new Map<string, ImportCursor>();
    const result = readClaudeSpool(dir, { cursors });
    assert.equal(result.skipped.too_large, undefined);
    assert.equal(result.skipped.scan_pending, 1);
    assert.equal([...cursors.values()][0]?.offset, 8 * 1024 * 1024);
  });

  test("reads only appended complete rows after restoring saved progress", () => {
    const dir = makeSpoolDir();
    const file = path.join(dir, FILE);
    writeSpool(dir, `${row()}\n${row({ usedPercent: 42 })}`);
    const cursors = new Map<string, ImportCursor>();
    assert.equal(readClaudeSpool(dir, { cursors }).samples.length, 1);
    const restored = new Map<string, ImportCursor>(
      JSON.parse(JSON.stringify([...cursors])),
    );
    assert.equal(readClaudeSpool(dir, { cursors: restored }).samples.length, 0);
    fs.appendFileSync(file, "\n");
    assert.equal(
      readClaudeSpool(dir, { cursors: restored }).samples[0]?.usedPercent,
      42,
    );
    assert.deepEqual(readClaudeSpool(dir, { cursors: restored }), {
      samples: [],
      skipped: {},
    });
  });

  test("resets progress when the spool is truncated, rewritten or replaced", () => {
    const dir = makeSpoolDir();
    const file = path.join(dir, FILE);
    const cursors = new Map<string, ImportCursor>();
    writeSpool(dir, `${row()}\n${row()}\n`);
    readClaudeSpool(dir, { cursors });
    writeSpool(dir, `${row({ usedPercent: 20 })}\n`);
    assert.equal(readClaudeSpool(dir, { cursors }).samples[0]?.usedPercent, 20);
    writeSpool(dir, `${row({ usedPercent: 30 })}\n`);
    assert.equal(readClaudeSpool(dir, { cursors }).samples[0]?.usedPercent, 30);
    fs.renameSync(file, path.join(dir, "old.ndjson"));
    writeSpool(dir, `${row({ usedPercent: 40 })}\n`);
    assert.equal(readClaudeSpool(dir, { cursors }).samples[0]?.usedPercent, 40);
  });

  test("makes progress through oversized lines across bounded scans", () => {
    const dir = makeSpoolDir();
    writeSpool(dir, `${"x".repeat(30_000)}\n${row()}\n`);
    const cursors = new Map<string, ImportCursor>();
    let samples = 0;
    let oversized = 0;
    for (let pass = 0; pass < 5; pass++) {
      const result = readClaudeSpool(dir, { cursors, maxScanBytes: 8192 });
      samples += result.samples.length;
      oversized += result.skipped.line_too_long ?? 0;
    }
    assert.equal(samples, 1);
    assert.equal(oversized, 1);
  });
});
