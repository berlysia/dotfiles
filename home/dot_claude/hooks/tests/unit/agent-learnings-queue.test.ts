import { ok, strictEqual } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  realpathSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  countJobs,
  enqueueJob,
  summarizeRuns,
} from "../../lib/agent-learnings/core/queue.ts";
import {
  ensureStateDirs,
  storePaths,
} from "../../lib/agent-learnings/core/store.ts";
import { NOW, SID, input } from "../support/agent-learnings-queue-fixture.ts";

describe("ensureStateDirs / enqueueJob", () => {
  it("creates queue directories for a plan-1 shaped store", () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "agent-learnings-queue-")),
    );
    try {
      const store = join(root, "s");
      const paths = storePaths(store);
      mkdirSync(paths.inbox, { recursive: true });
      ok(!existsSync(paths.queue));
      strictEqual(enqueueJob(store, input(), NOW).status, "enqueued");
      for (const dir of [
        paths.queue,
        paths.processing,
        paths.failed,
        paths.workerCwd,
      ]) {
        strictEqual(statSync(dir).mode & 0o777, 0o700);
      }
      strictEqual(
        statSync(join(paths.queue, `${SID}.json`)).mode & 0o777,
        0o600,
      );
      ensureStateDirs(store); // idempotent
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("unreadable queue data", () => {
  it("counts unreadable failed jobs", () => {
    const store = realpathSync(mkdtempSync(join(tmpdir(), "al-queue-")));
    try {
      ensureStateDirs(store);
      enqueueJob(store, input(), NOW);
      const paths = storePaths(store);
      writeFileSync(
        join(paths.failed, "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json"),
        Buffer.alloc(439),
      );
      writeFileSync(
        join(paths.failed, `${SID}.json`),
        readFileSync(join(paths.queue, `${SID}.json`)),
      );
      const counts = countJobs(store);
      strictEqual(counts.failed, 2);
      strictEqual(counts.unreadable, 1);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });
  it("counts incomplete runs and accepts a complete final line without newline", () => {
    const store = realpathSync(mkdtempSync(join(tmpdir(), "al-runs-")));
    try {
      ensureStateDirs(store);
      const path = storePaths(store).runsLog;
      writeFileSync(
        path,
        `{"at":"${NOW.toISOString()}","result":"applied"}\n{"at":`,
      );
      strictEqual(summarizeRuns(store, NOW, 14).unreadable, 1);
      writeFileSync(path, `{"at":"${NOW.toISOString()}","result":"applied"}`);
      const summary = summarizeRuns(store, NOW, 14);
      strictEqual(summary.applied, 1);
      strictEqual(summary.unreadable, 0);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });
  it("keeps a complete first record at the truncated tail boundary", () => {
    const store = realpathSync(
      mkdtempSync(join(tmpdir(), "al-runs-boundary-")),
    );
    try {
      ensureStateDirs(store);
      const line = `{"at":"${NOW.toISOString()}","result":"applied"}\n`;
      const tail = line + "\n".repeat(1024 * 1024 - line.length);
      writeFileSync(storePaths(store).runsLog, `${"x".repeat(100)}${tail}`);
      const summary = summarizeRuns(store, NOW, 14);
      strictEqual(summary.applied, 1);
      strictEqual(summary.unreadable, 0);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });
  it("ignores the first partial line of a truncated tail", () => {
    const store = realpathSync(mkdtempSync(join(tmpdir(), "al-runs-tail-")));
    try {
      ensureStateDirs(store);
      writeFileSync(
        storePaths(store).runsLog,
        `${"x".repeat(1024 * 1024)}\n{broken\n`,
      );
      strictEqual(summarizeRuns(store, NOW, 14).unreadable, 1);
    } finally {
      rmSync(store, { recursive: true, force: true });
    }
  });
});
