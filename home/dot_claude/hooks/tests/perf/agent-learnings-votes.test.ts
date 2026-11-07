import { ok } from "node:assert";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { after, before, describe, it } from "node:test";
import type { LearningEntry } from "../../lib/agent-learnings/core/learnings-file.ts";
import { reachedThresholds } from "../../lib/agent-learnings/core/voting.ts";
import {
  ledgerPath,
  readLedger,
  revisionOf,
  type LedgerRecord,
} from "../../lib/agent-learnings/core/votes.ts";
import { LOG_HARD_MAX_BYTES } from "../../lib/agent-learnings/core/store.ts";

const RUNS = 20;
const P95_LIMIT_MS = 250;
const EMPTY_LIMIT_MS = 10;
const NOW = "2026-11-08T00:00:00.000Z";
const root = realpathSync(mkdtempSync(join(tmpdir(), "al-votes-perf-")));
const largeStore = join(root, "large");
const emptyStore = join(root, "empty");
mkdirSync(largeStore);
mkdirSync(emptyStore);
const largePath = ledgerPath(largeStore);
const emptyPath = ledgerPath(emptyStore);

type Timing = { p50: number; p95: number; bytes: number };

const common: LearningEntry[] = Array.from({ length: 40 }, (_, index) => ({
  id: `L-${String(index + 1).padStart(12, "0")}`,
  title: `Learning title ${index + 1}`,
  body: `Current body for learning ${index + 1}.`,
  seen: 1,
  repos: [],
  updated: "2026-11-08",
  extra: [],
}));

function corpus(): string {
  const lines: string[] = [];
  const fact = `Verified evidence: ${"x".repeat(61)}`;
  const applyIds: string[] = [];
  let proposalNumber = 1;
  let applyNumber = 1;
  for (let index = 0; index < 15_000; index += 1) {
    const entry = common[index % common.length];
    ok(entry);
    const target = entry.id as `L-${string}`;
    const rev = revisionOf(entry);
    if (index % 10 !== 0) {
      const record: LedgerRecord = {
        v: 1,
        kind: "vote",
        target,
        rev,
        fact,
        session: `session-${String(index).padStart(5, "0")}`,
        reader: "codex",
        repoKey: null,
        at: NOW,
      };
      lines.push(JSON.stringify(record));
      continue;
    }
    const mixed = Math.floor(index / 10) % 3;
    if (mixed === 0) {
      const record: LedgerRecord = {
        v: 1,
        kind: "propose",
        id: `P-${proposalNumber.toString(16).padStart(12, "0")}`,
        target,
        rev,
        title: "A concise replacement title",
        body: "A concise replacement that preserves the verified behavior.",
        fact,
        session: `proposal-${proposalNumber}`,
        reader: "worker",
        repoKey: null,
        at: NOW,
      };
      proposalNumber += 1;
      lines.push(JSON.stringify(record));
    } else if (mixed === 1) {
      const id =
        `A-${applyNumber.toString(16).padStart(12, "0")}` as `A-${string}`;
      applyNumber += 1;
      applyIds.push(id);
      const record: LedgerRecord = {
        v: 1,
        kind: "apply",
        id,
        target,
        action: "replace",
        by: "votes",
        before: null,
        after: null,
        from: "common",
        to: "common",
        evidence: [],
        at: NOW,
      };
      lines.push(JSON.stringify(record));
    } else {
      const apply = applyIds.at(-1) ?? "A-000000000000";
      const record: LedgerRecord = { v: 1, kind: "done", apply, at: NOW };
      lines.push(JSON.stringify(record));
    }
  }
  return `${lines.join("\n")}\n`;
}

function measure(store: string): Timing {
  const samples: number[] = [];
  const bytes = statSync(ledgerPath(store)).size;
  for (let index = 0; index < RUNS; index += 1) {
    const start = performance.now();
    const ledger = readLedger(store);
    ok(ledger.ok, ledger.ok ? "" : ledger.reason);
    reachedThresholds({ records: ledger.records, common, now: NOW });
    samples.push(performance.now() - start);
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const timing = {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1] ?? Infinity,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? Infinity,
    bytes,
  };
  console.error(
    `votes [${store === largeStore ? "near-4MB" : "empty"}]: ${timing.bytes} bytes p50=${timing.p50.toFixed(1)}ms p95=${timing.p95.toFixed(1)}ms (n=${RUNS})`,
  );
  return timing;
}

const timings = new Map<string, Timing>();
before(() => {
  writeFileSync(largePath, corpus());
  writeFileSync(emptyPath, "");
  timings.set("large", measure(largeStore));
  timings.set("empty", measure(emptyStore));
});
after(() => rmSync(root, { recursive: true, force: true }));

describe("votes ledger latency", () => {
  it("reads and evaluates a ledger near 4 MB within p95 250 ms", () => {
    const timing = timings.get("large");
    ok(timing);
    ok(timing.bytes >= 3_500_000, `ledger is not near 4 MB: ${timing.bytes}`);
    ok(
      timing.bytes < LOG_HARD_MAX_BYTES,
      `ledger exceeds cap: ${timing.bytes}`,
    );
    ok(
      timing.p95 <= P95_LIMIT_MS,
      `p95 ${timing.p95.toFixed(1)}ms > ${P95_LIMIT_MS}ms`,
    );
  });

  it("reads and evaluates an empty ledger within 10 ms", () => {
    const timing = timings.get("empty");
    ok(timing);
    ok(
      timing.p95 <= EMPTY_LIMIT_MS,
      `p95 ${timing.p95.toFixed(1)}ms > ${EMPTY_LIMIT_MS}ms`,
    );
  });
});
