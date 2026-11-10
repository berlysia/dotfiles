import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  appendLedgerRecord,
  ledgerPath,
  readLedger,
  revisionOf,
  type LedgerRecord,
} from "../../lib/agent-learnings/core/votes.ts";
import { LOG_HARD_MAX_BYTES } from "../../lib/agent-learnings/core/store.ts";

const NOW = "2026-11-08T00:00:00.000Z";
const A = "L-000000000001" as const;
const R = "0123456789abcdef";
const entry = {
  id: A,
  title: "A title",
  body: "A body with enough text.",
  seen: 1,
  repos: ["github.com/org/project"],
  updated: "2026-11-08",
  extra: [],
};
const propose: LedgerRecord = {
  v: 1,
  kind: "propose",
  id: "P-000000000001",
  target: A,
  rev: R,
  title: "A new title",
  body: "A replacement body.",
  fact: "A verified fact.",
  session: "s1",
  reader: "claude",
  repoKey: "github.com/org/other",
  at: NOW,
};
const vote: LedgerRecord = {
  v: 1,
  kind: "vote",
  target: A,
  rev: R,
  fact: "A separate verified fact.",
  session: "s2",
  reader: "codex",
  repoKey: null,
  at: NOW,
};
const apply: LedgerRecord = {
  v: 1,
  kind: "apply",
  id: "A-000000000001",
  target: A,
  action: "retire",
  by: "votes",
  before: entry,
  after: null,
  from: "common",
  to: "retired",
  evidence: [{ session: "s1", fact: "A verified fact." }],
  at: NOW,
};
const done: LedgerRecord = { v: 1, kind: "done", apply: apply.id, at: NOW };
const abandon: LedgerRecord = {
  v: 1,
  kind: "abandon",
  apply: apply.id,
  reason: "target missing",
  at: NOW,
};

const withStore = (fn: (store: string) => void): void => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "al-votes-")));
  try {
    const store = join(root, "store");
    mkdirSync(store);
    fn(store);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe("votes ledger", () => {
  it("appends and reads all five record kinds in order", () => {
    withStore((store) => {
      for (const record of [propose, vote, apply, done, abandon])
        deepStrictEqual(appendLedgerRecord(store, record), { ok: true });
      deepStrictEqual(readLedger(store), {
        ok: true,
        records: [propose, vote, apply, done, abandon],
        malformedCount: 0,
      });
    });
  });

  it("accepts a snapshot whose updated is a time down to the second, next to a date-only one", () => {
    withStore((store) => {
      const timed = {
        ...apply,
        before: { ...entry, updated: "2026-11-08T01:02:03Z" },
      };
      const dated = { ...apply, id: "A-000000000002" as const };
      for (const record of [timed, dated])
        deepStrictEqual(appendLedgerRecord(store, record), { ok: true });
      const result = readLedger(store);
      ok(result.ok);
      strictEqual(result.malformedCount, 0);
      deepStrictEqual(result.records, [timed, dated]);
    });
  });

  it("rejects a snapshot with an impossible time", () => {
    withStore((store) => {
      const bad = {
        ...apply,
        before: { ...entry, updated: "2026-11-08T25:00:00Z" },
      };
      writeFileSync(ledgerPath(store), `${JSON.stringify(bad)}\n`);
      const result = readLedger(store);
      ok(result.ok);
      strictEqual(result.records.length, 0);
      strictEqual(result.malformedCount, 1);
    });
  });

  it("reads a missing ledger as empty", () => {
    withStore((store) => {
      deepStrictEqual(readLedger(store), {
        ok: true,
        records: [],
        malformedCount: 0,
      });
    });
  });

  it("separates a vote from a truncated final line", () => {
    withStore((store) => {
      writeFileSync(ledgerPath(store), '{"v":1,"kind":"vo');
      deepStrictEqual(appendLedgerRecord(store, vote), { ok: true });
      const result = readLedger(store);
      ok(result.ok);
      deepStrictEqual(result.records, [vote]);
      strictEqual(result.malformedCount, 1);
    });
  });

  it("ignores unsupported versions and invalid JSON without stopping", () => {
    withStore((store) => {
      writeFileSync(
        ledgerPath(store),
        `${JSON.stringify({ ...vote, v: 2 })}\nno json\n${JSON.stringify(propose)}\n`,
      );
      const result = readLedger(store);
      ok(result.ok);
      deepStrictEqual(result.records, [propose]);
      strictEqual(result.malformedCount, 2);
    });
  });

  it("refuses vote at exactly 4 MB without changing the file", () => {
    withStore((store) => {
      const path = ledgerPath(store);
      writeFileSync(path, "");
      truncateSync(path, LOG_HARD_MAX_BYTES);
      deepStrictEqual(appendLedgerRecord(store, vote), {
        ok: false,
        reason: "ledger-full",
      });
      strictEqual(statSync(path).size, LOG_HARD_MAX_BYTES);
    });
  });

  it("allows a vote when the ledger is one byte below 4 MB", () => {
    withStore((store) => {
      const path = ledgerPath(store);
      writeFileSync(path, "");
      truncateSync(path, LOG_HARD_MAX_BYTES - 1);
      deepStrictEqual(appendLedgerRecord(store, vote), { ok: true });
    });
  });

  it("allows apply and done records above 4 MB", () => {
    withStore((store) => {
      const path = ledgerPath(store);
      writeFileSync(path, "");
      truncateSync(path, LOG_HARD_MAX_BYTES);
      deepStrictEqual(appendLedgerRecord(store, apply), { ok: true });
      deepStrictEqual(appendLedgerRecord(store, done), { ok: true });
    });
  });

  it("rejects invalid fact length, URLs, and target repo names", () => {
    withStore((store) => {
      const tooLong = { ...vote, fact: "x".repeat(201) };
      const url = { ...vote, fact: "See https://example.com" };
      const repo = { ...vote, fact: "The project-specific behavior" };
      deepStrictEqual(appendLedgerRecord(store, tooLong), {
        ok: false,
        reason: "invalid-ledger-record",
      });
      deepStrictEqual(appendLedgerRecord(store, url), {
        ok: false,
        reason: "invalid-ledger-record",
      });
      deepStrictEqual(
        appendLedgerRecord(store, repo, ["github.com/org/project"]),
        {
          ok: false,
          reason: "repo-name-in-text",
        },
      );
    });
  });

  it("does not include seen or other metadata in the revision", () => {
    strictEqual(revisionOf(entry), revisionOf({ ...entry, seen: 99 }));
  });

  it("refuses a ledger symlink without following it", () => {
    withStore((store) => {
      const target = join(store, "target");
      writeFileSync(target, "untouched");
      symlinkSync(target, ledgerPath(store));
      const result = readLedger(store);
      deepStrictEqual(result, { ok: false, reason: "symlinked ledger" });
      deepStrictEqual(appendLedgerRecord(store, vote), {
        ok: false,
        reason: "symlinked ledger",
      });
      strictEqual(readFileSync(target, "utf8"), "untouched");
    });
  });
});
