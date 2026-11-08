import { ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { getLearningsHealthNotice } from "../../lib/agent-learnings/claude/health.ts";
import {
  appendLedgerRecord,
  ledgerPath,
} from "../../lib/agent-learnings/core/votes.ts";
import type { LedgerRecord } from "../../lib/agent-learnings/core/votes.ts";
import type { RunGit } from "../../lib/run-git.ts";
import {
  formatFeedbackLine,
  formatInjectionLine,
} from "../../lib/agent-learnings/core/metrics.ts";
import {
  ensureStateDirs,
  LOG_HARD_MAX_BYTES,
  storePaths,
} from "../../lib/agent-learnings/core/store.ts";

// 実 git は使わない（unit は CLAUDE_TEST_FORBID_GIT=1）。upstream が無い store として振る舞う
const noGit: RunGit = () => ({ ok: false, status: 128 });
const NOW = new Date("2026-10-22T00:00:00.000Z");
const roots: string[] = [];
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});
function makeStore() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "al-health-unit-")));
  roots.push(root);
  const store = join(root, "s");
  mkdirSync(join(store, ".git"), { recursive: true });
  ensureStateDirs(store);
  return { store, paths: storePaths(store) };
}
const notice = (store: string) =>
  getLearningsHealthNotice({ store, now: NOW, runGit: noGit });
const at = new Date(NOW.getTime() - 3_600_000).toISOString();
const inj = {
  v: 1 as const,
  at,
  repoKey: "github.com/a/b",
  id: "L-000000000001",
  kind: "pre" as const,
  trigger: "cmd:git commit",
};
const fb = {
  ...inj,
  reader: "claude" as const,
  verdict: "mistimed" as const,
};
const apply = (
  id: `A-${string}`,
  target: `L-${string}`,
  action: "retire" | "replace" | "restore",
  at: string,
  by: "votes" | "human" = "votes",
  undoes?: `A-${string}`,
): Extract<LedgerRecord, { kind: "apply" }> => ({
  v: 1,
  kind: "apply",
  id,
  target,
  action,
  ...(undoes ? { undoes } : {}),
  by,
  before: null,
  after: null,
  from: action === "restore" ? "retired" : "common",
  to: action === "retire" ? "retired" : "common",
  evidence: [],
  at,
});
const append = (store: string, record: LedgerRecord): void => {
  const result = appendLedgerRecord(store, record);
  ok(result.ok, result.ok ? "" : result.reason);
};
const daysAgo = (days: number): string =>
  new Date(NOW.getTime() - days * 86_400_000).toISOString();

describe("getLearningsHealthNotice (metrics)", () => {
  it("is null without review candidates", () => {
    const { store, paths } = makeStore();
    writeFileSync(paths.injectionsLog, formatInjectionLine(inj));
    strictEqual(notice(store), null);
  });
  it("reports a review candidate in one line", () => {
    const { store, paths } = makeStore();
    writeFileSync(paths.injectionsLog, formatInjectionLine(inj).repeat(3));
    writeFileSync(paths.feedbackLog, formatFeedbackLine(fb).repeat(2));
    const line = notice(store) ?? "";
    ok(line.includes("見直す候補 1 件"));
    ok(line.includes("agent-learnings status"));
    strictEqual(line.split("\n").length, 1);
  });
  it("reports a log at the hard limit", () => {
    const { store, paths } = makeStore();
    writeFileSync(paths.injectionsLog, "");
    truncateSync(paths.injectionsLog, LOG_HARD_MAX_BYTES + 1);
    ok((notice(store) ?? "").includes("記録のログが上限"));
  });
  it("announces completed vote applies from the last seven days only", () => {
    const { store } = makeStore();
    const recent = daysAgo(3);
    const old = daysAgo(8);
    append(store, apply("A-000000000001", "L-000000000001", "retire", recent));
    append(store, { v: 1, kind: "done", apply: "A-000000000001", at: recent });
    append(store, apply("A-000000000002", "L-000000000002", "replace", recent));
    append(store, { v: 1, kind: "done", apply: "A-000000000002", at: recent });
    append(store, apply("A-000000000003", "L-000000000003", "retire", old));
    append(store, { v: 1, kind: "done", apply: "A-000000000003", at: old });
    append(store, apply("A-000000000004", "L-000000000004", "retire", recent));
    append(store, { v: 1, kind: "done", apply: "A-000000000004", at: recent });
    append(
      store,
      apply(
        "A-000000000005",
        "L-000000000004",
        "restore",
        recent,
        "votes",
        "A-000000000004",
      ),
    );
    append(store, { v: 1, kind: "done", apply: "A-000000000005", at: recent });
    append(
      store,
      apply("A-000000000006", "L-000000000006", "retire", recent, "human"),
    );
    append(store, { v: 1, kind: "done", apply: "A-000000000006", at: recent });
    append(store, apply("A-000000000007", "L-000000000007", "retire", recent));
    append(store, {
      v: 1,
      kind: "abandon",
      apply: "A-000000000007",
      reason: "manual",
      at: recent,
    });

    const line = notice(store) ?? "";

    ok(line.includes("7 日で common の学びを 1 件引退、1 件置き換えた"), line);
    ok(line.includes("agent-learnings status"));
    ok(!line.includes("L-000000000003"));
  });
  it("uses the retire-only notice wording", () => {
    const { store } = makeStore();
    const recent = daysAgo(3);
    for (let n = 1; n <= 2; n++) {
      const id = `A-${n.toString().padStart(12, "0")}` as `A-${string}`;
      const target = `L-${n.toString().padStart(12, "0")}` as `L-${string}`;
      append(store, apply(id, target, "retire", recent));
      append(store, { v: 1, kind: "done", apply: id, at: recent });
    }
    ok((notice(store) ?? "").includes("7 日で common の学びを 2 件引退した"));
  });

  it("uses the replace-only notice wording", () => {
    const { store } = makeStore();
    const recent = daysAgo(3);
    for (let n = 1; n <= 2; n++) {
      const id = `A-${n.toString().padStart(12, "0")}` as `A-${string}`;
      const target = `L-${n.toString().padStart(12, "0")}` as `L-${string}`;
      append(store, apply(id, target, "replace", recent));
      append(store, { v: 1, kind: "done", apply: id, at: recent });
    }
    ok((notice(store) ?? "").includes("7 日で common の学びを 2 件置き換えた"));
  });

  it("uses the combined retire-and-replace notice wording", () => {
    const { store } = makeStore();
    const recent = daysAgo(3);
    append(store, apply("A-000000000001", "L-000000000001", "retire", recent));
    append(store, { v: 1, kind: "done", apply: "A-000000000001", at: recent });
    append(store, apply("A-000000000002", "L-000000000002", "replace", recent));
    append(store, { v: 1, kind: "done", apply: "A-000000000002", at: recent });
    ok(
      (notice(store) ?? "").includes(
        "7 日で common の学びを 1 件引退、1 件置き換えた",
      ),
    );
  });
  it("announces inconsistent applies and keeps existing notices when the ledger is unreadable", () => {
    const inconsistent = makeStore();
    append(
      inconsistent.store,
      apply("A-000000000001", "L-000000000001", "retire", NOW.toISOString()),
    );
    append(
      inconsistent.store,
      apply("A-000000000002", "L-000000000002", "retire", NOW.toISOString()),
    );
    ok(
      (notice(inconsistent.store) ?? "").includes(
        "台帳の適用が途中で止まっている",
      ),
    );

    const unreadable = makeStore();
    writeFileSync(
      join(
        unreadable.paths.failed,
        "0f0e0d0c-0000-4000-8000-000000000001.json",
      ),
      "{}",
    );
    const target = join(unreadable.store, "ledger-target");
    writeFileSync(target, "");
    symlinkSync(target, ledgerPath(unreadable.store));
    ok((notice(unreadable.store) ?? "").includes("failed/ にジョブ 1 件"));
  });
  it(
    "keeps the failed notice and returns at once when injections.log is a FIFO",
    { timeout: 1000 },
    () => {
      const { store, paths } = makeStore();
      writeFileSync(
        join(paths.failed, "0f0e0d0c-0000-4000-8000-000000000001.json"),
        "{}",
      );
      execFileSync("mkfifo", [paths.injectionsLog]);
      const line = notice(store) ?? "";
      ok(line.includes("failed/ にジョブ 1 件"));
      ok(!line.includes("見直す候補"));
    },
  );
});
