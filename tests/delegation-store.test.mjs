import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { sandbox as cliSandbox, REC } from "./lib/delegation-cli-support.mjs";
import { parseRow } from "../home/dot_local/share/delegation/schema.ts";
import {
  StoreError,
  appendLedger,
  createPending,
  foldLedger,
  listPending,
  lapsePending,
  newDelegationId,
  openStore,
  readLedger,
  readPending,
  resolveDataDir,
  reviewDue,
  updatePending,
  withPendingLock,
} from "../home/dot_local/share/delegation/store.ts";

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "delegation-store-")));
  const home = join(root, "home");
  mkdirSync(home);
  const env = { HOME: home };
  return { root, home, env, done: () => rmSync(root, { recursive: true }) };
}

const pendingOf = (id, extra = {}) => ({
  v: 1,
  id,
  openedAt: "2026-10-29T00:00:00.000Z",
  sessionId: "s1",
  toolUseId: `tu-${id}`,
  harness: "claude-code-agent",
  invocation: [],
  model: "sonnet",
  effort: "high",
  agentId: null,
  closedAt: null,
  endReason: null,
  durationMs: null,
  ...extra,
});
const delegationOf = (id, extra = {}) => ({
  v: 1,
  type: "delegation",
  id,
  at: "2026-10-29T00:00:00.000Z",
  harness: "claude-code-agent",
  invocation: [],
  model: "sonnet",
  effort: "high",
  kind: "impl",
  size: "M",
  sessionId: "s1",
  manual: false,
  durationMs: null,
  endReason: null,
  verdict: "adopted",
  ...extra,
});
const lapseOf = (id, extra = {}) => ({
  v: 1,
  type: "lapse",
  id,
  at: "2026-10-29T00:00:00.000Z",
  openedAt: null,
  harness: "codex-cli",
  invocation: [],
  model: "unknown",
  effort: "unknown",
  sessionId: null,
  durationMs: null,
  endReason: null,
  ...extra,
});
const amendOf = (id, extra = {}) => ({
  v: 1,
  type: "amend",
  id,
  at: "2026-10-29T00:00:00.000Z",
  ...extra,
});
const parsedAmend = (id, extra) => {
  const parsed = parseRow(JSON.stringify(amendOf(id, extra)));
  assert.equal(parsed.ok, true);
  return parsed.row;
};
const reviewOf = (at) => ({ v: 1, type: "review", at });
const A = "d-aaaaaaaaaaaa";
const B = "d-bbbbbbbbbbbb";
const C = "d-cccccccccccc";
const fast = { retryDelayMs: 0 };

test("pending durationBasis normalizes unknown values and omits legacy fields", () => {
  const sb = cliSandbox();
  try {
    const store = sb.store();
    for (const durationBasis of [
      "notified",
      "unknown-result",
      "zzz",
      undefined,
    ]) {
      writeFileSync(
        join(store.pendingDir, `${A}.json`),
        JSON.stringify(pendingOf(A, { durationBasis })),
      );
      const p = readPending(store, A);
      assert.equal(
        p.durationBasis,
        durationBasis === "zzz" ? "?" : durationBasis,
      );
      assert.equal("durationBasis" in p, durationBasis !== undefined);
    }
  } finally {
    sb.done();
  }
});

test("an operation sweeps an eight-day-old pending with reason stale", async () => {
  const sb = cliSandbox();
  try {
    const store = sb.store();
    createPending(
      store,
      pendingOf(A, { openedAt: "2026-10-21T00:00:00.000Z" }),
    );
    const r = await sb.run(["review"]);
    assert.equal(r.status, 0, r.stderr);
    const lapse = readLedger(store).rows.find((r) => r.type === "lapse");
    assert.equal(lapse.id, A);
    assert.equal(lapse.reason, "stale");
    assert.equal(readPending(store, A), null);
  } finally {
    sb.done();
  }
});

test("record preserves durationBasis from pending", async () => {
  const sb = cliSandbox();
  try {
    createPending(sb.store(), pendingOf(A, { durationBasis: "notified" }));
    const r = await sb.run(["record", A, ...REC]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readLedger(sb.store()).rows[0].durationBasis, "notified");
  } finally {
    sb.done();
  }
});

test("record after capacity lapse preserves durationBasis and excludes estimated duration", async () => {
  const sb = cliSandbox();
  try {
    const store = sb.store();
    createPending(
      store,
      pendingOf(A, {
        durationBasis: "notified",
        durationMs: 900000,
        closedAt: "2026-10-29T00:15:00.000Z",
        endReason: "answer",
      }),
    );
    assert.equal(
      lapsePending(store, A, new Date("2026-10-29T00:15:00.000Z"), "capacity"),
      true,
    );
    assert.equal(readLedger(store).rows[0].durationBasis, "notified");
    const r = await sb.run(["record", A, ...REC], {
      now: "2026-10-29T00:16:00.000Z",
    });
    assert.equal(r.status, 0, r.stderr);
    const row = readLedger(store).rows.find((r) => r.type === "delegation");
    assert.equal(row.durationBasis, "notified");
    assert.equal(row.durationMs, 900000);
    const review = await sb.run(["review"], {
      now: "2026-10-29T00:16:00.000Z",
    });
    assert.equal(review.status, 0, review.stderr);
    assert.match(review.stdout, /所要時間 中央値 - /);
    assert.doesNotMatch(review.stdout, /900000ms/);
  } finally {
    sb.done();
  }
});

test("relative XDG_DATA_HOME is ignored", () => {
  const sb = sandbox();
  try {
    assert.equal(
      resolveDataDir({ HOME: sb.home, XDG_DATA_HOME: "relative/path" }),
      join(sb.home, ".local/share/delegation-ledger"),
    );
    assert.equal(
      resolveDataDir({ HOME: sb.home, XDG_DATA_HOME: join(sb.root, "xdg") }),
      join(sb.root, "xdg/delegation-ledger"),
    );
  } finally {
    sb.done();
  }
});

test("data dir that is a symlink is refused", () => {
  const sb = sandbox();
  try {
    const target = join(sb.root, "elsewhere");
    mkdirSync(target);
    mkdirSync(join(sb.home, ".local/share"), { recursive: true });
    symlinkSync(target, join(sb.home, ".local/share/delegation-ledger"));
    assert.throws(
      () => openStore(sb.env),
      (e) => e instanceof StoreError && e.code === "symlink",
    );
  } finally {
    sb.done();
  }
});

for (const mask of [0o022, 0o077]) {
  test(`modes are 0700 dir / 0600 files under umask ${mask.toString(8)}`, () => {
    const sb = sandbox();
    const old = process.umask(mask);
    try {
      const store = openStore(sb.env, fast);
      createPending(store, pendingOf(A));
      appendLedger(store, delegationOf(A));
      assert.equal(statSync(store.dir).mode & 0o777, 0o700);
      assert.equal(statSync(store.pendingDir).mode & 0o777, 0o700);
      assert.equal(statSync(store.ledgerPath).mode & 0o777, 0o600);
      assert.equal(
        statSync(join(store.pendingDir, `${A}.json`)).mode & 0o777,
        0o600,
      );
    } finally {
      process.umask(old);
      sb.done();
    }
  });
}

test("ledger or pending file that is a symlink is refused", () => {
  const sb = sandbox();
  try {
    const store = openStore(sb.env, fast);
    const decoy = join(sb.root, "decoy");
    writeFileSync(decoy, "");
    symlinkSync(decoy, store.ledgerPath);
    assert.throws(() => readLedger(store), /symlink/);
    assert.throws(() => appendLedger(store, delegationOf(A)), /symlink/);
    writeFileSync(decoy, JSON.stringify(pendingOf(B)));
    symlinkSync(decoy, join(store.pendingDir, `${B}.json`));
    assert.throws(() => readPending(store, B), /symlink/);
  } finally {
    sb.done();
  }
});

test("createPending is exclusive", () => {
  const sb = sandbox();
  try {
    const store = openStore(sb.env, fast);
    assert.equal(createPending(store, pendingOf(A)), true);
    assert.equal(createPending(store, pendingOf(A)), false);
  } finally {
    sb.done();
  }
});

test("ids avoid pending and ledger collisions", () => {
  const sb = sandbox();
  try {
    const store = openStore(sb.env, fast);
    const id = newDelegationId(store, new Set());
    assert.match(id, /^d-[0-9a-f]{12}$/);
  } finally {
    sb.done();
  }
});

test("fold: first delegation row wins", () => {
  const folded = foldLedger([
    delegationOf(A, { verdict: "adopted" }),
    delegationOf(A, { verdict: "discarded" }),
  ]);
  assert.equal(folded.delegations.length, 1);
  assert.equal(folded.delegations[0].verdict, "adopted");
});

test("fold without exclusions keeps the existing rows", () => {
  const folded = foldLedger([delegationOf(A), lapseOf(C)]);
  assert.deepEqual(
    folded.delegations.map((row) => row.id),
    [A],
  );
  assert.deepEqual(
    folded.lapses.map((row) => row.id),
    [C],
  );
  assert.deepEqual(folded.exclusions, []);
  assert.equal(folded.excluded, 0);
});

test("fold: lapse rows collapse per id and lose to a delegation row", () => {
  const lapse = (id) => ({
    v: 1,
    type: "lapse",
    id,
    at: "2026-10-29T00:00:00.000Z",
    openedAt: null,
    harness: "codex-cli",
    invocation: [],
    model: "unknown",
    effort: "unknown",
    sessionId: null,
    durationMs: null,
    endReason: null,
  });
  assert.equal(foldLedger([lapse(A), lapse(A)]).lapses.length, 1);
  assert.equal(foldLedger([lapse(A), delegationOf(A)]).lapses.length, 0);
  assert.equal(foldLedger([delegationOf(A), lapse(A)]).lapses.length, 0);
});

test("fold excludes a delegation from the returned delegations", () => {
  const folded = foldLedger([
    delegationOf(A),
    delegationOf(B),
    amendOf(A, { excluded: { reason: "comparison" } }),
  ]);
  assert.deepEqual(
    folded.delegations.map((row) => row.id),
    [B],
  );
  assert.equal(folded.excluded, 1);
  assert.deepEqual(folded.exclusions, [{ id: A, reason: "comparison" }]);
});

test("fold excludes a lapse and does not count the amend as ignored", () => {
  const folded = foldLedger([
    lapseOf(C),
    amendOf(C, { excluded: { reason: "comparison" } }),
  ]);
  assert.deepEqual(folded.lapses, []);
  assert.equal(folded.excluded, 1);
  assert.equal(folded.ignoredAmends, 0);
});

test("fold applies exclusion amends before a delegation row", () => {
  const folded = foldLedger([
    amendOf(A, { excluded: { reason: "comparison" } }),
    delegationOf(A),
  ]);
  assert.deepEqual(folded.delegations, []);
  assert.equal(folded.excluded, 1);
  assert.equal(folded.ignoredAmends, 0);
});

test("fold applies exclusion amends before a lapse row", () => {
  const folded = foldLedger([
    amendOf(C, { excluded: { reason: "comparison" } }),
    lapseOf(C),
  ]);
  assert.deepEqual(folded.lapses, []);
  assert.equal(folded.excluded, 1);
  assert.equal(folded.ignoredAmends, 0);
});

test("fold counts exclusion amends without a corresponding row as ignored", () => {
  const folded = foldLedger([
    amendOf(C, { excluded: { reason: "comparison" } }),
  ]);
  assert.equal(folded.ignoredAmends, 1);
  assert.equal(folded.excluded, 0);
});

test("fold ignores delegation exclusions that are later revoked", () => {
  const folded = foldLedger([
    delegationOf(A),
    amendOf(A, { excluded: { reason: "comparison" } }),
    amendOf(A, { unexcluded: true }),
  ]);
  assert.deepEqual(
    folded.delegations.map((row) => row.id),
    [A],
  );
  assert.equal(folded.excluded, 0);
});

test("fold applies a later exclusion after an unexclude amend", () => {
  const folded = foldLedger([
    delegationOf(A),
    amendOf(A, { unexcluded: true }),
    amendOf(A, { excluded: { reason: "comparison" } }),
  ]);
  assert.deepEqual(folded.delegations, []);
  assert.equal(folded.excluded, 1);
});

test("fold exclusions apply regardless of delegation or lapse row order", () => {
  const delegationFirst = foldLedger([
    delegationOf(A, { at: "2026-10-19T00:00:00.000Z" }),
    amendOf(A, {
      at: "2026-10-29T00:00:00.000Z",
      excluded: { reason: "comparison" },
    }),
  ]);
  const lapseFirst = foldLedger([
    lapseOf(C),
    amendOf(C, { excluded: { reason: "comparison" } }),
  ]);
  assert.deepEqual(delegationFirst.delegations, []);
  assert.deepEqual(lapseFirst.lapses, []);
});

test("fold counts one exclusion when an id has both delegation and lapse rows", () => {
  const folded = foldLedger([
    delegationOf(A),
    lapseOf(A),
    amendOf(A, { excluded: { reason: "comparison" } }),
  ]);
  assert.equal(folded.excluded, 1);
  assert.deepEqual(folded.exclusions, [{ id: A, reason: "comparison" }]);
});

test("fold restores an excluded lapse after unexclude", () => {
  const folded = foldLedger([
    lapseOf(C),
    amendOf(C, { excluded: { reason: "comparison" } }),
    amendOf(C, { unexcluded: true }),
  ]);
  assert.deepEqual(
    folded.lapses.map((row) => row.id),
    [C],
  );
  assert.equal(folded.excluded, 0);
  assert.equal(folded.ignoredAmends, 0);
});

test("fold keeps a final exclusion after exclude, unexclude, exclude", () => {
  const folded = foldLedger([
    delegationOf(A),
    amendOf(A, { excluded: { reason: "comparison" } }),
    amendOf(A, { unexcluded: true }),
    amendOf(A, { excluded: { reason: "comparison" } }),
  ]);
  assert.deepEqual(folded.delegations, []);
  assert.equal(folded.excluded, 1);
});

test("fold lists only the id that remains excluded", () => {
  const folded = foldLedger([
    delegationOf(A),
    delegationOf(B),
    amendOf(A, { excluded: { reason: "comparison" } }),
    amendOf(B, { excluded: { reason: "duplicate" } }),
    amendOf(A, { unexcluded: true }),
  ]);
  assert.deepEqual(folded.exclusions, [{ id: B, reason: "duplicate" }]);
  assert.equal(folded.excluded, 1);
});

test("fold counts a malformed exclusion without applying it", () => {
  const folded = foldLedger([
    delegationOf(A),
    parsedAmend(A, { excluded: { reason: "Has Space" } }),
  ]);
  assert.deepEqual(
    folded.delegations.map((row) => row.id),
    [A],
  );
  assert.equal(folded.badAmends, 1);
});

test("fold keeps an exclusion when a malformed unexclude follows", () => {
  const folded = foldLedger([
    delegationOf(A),
    amendOf(A, { excluded: { reason: "comparison" } }),
    parsedAmend(A, { unexcluded: "yes" }),
  ]);
  assert.deepEqual(folded.delegations, []);
  assert.equal(folded.badAmends, 1);
});

test("fold does not apply an amend with both exclusion fields", () => {
  const folded = foldLedger([
    delegationOf(A),
    parsedAmend(A, {
      excluded: { reason: "comparison" },
      unexcluded: true,
    }),
  ]);
  assert.deepEqual(
    folded.delegations.map((row) => row.id),
    [A],
  );
  assert.equal(folded.badAmends, 1);
});

test("reviewDue counts a delegation after exclusion is revoked", () => {
  const rows = [
    reviewOf("2026-10-28T00:00:00.000Z"),
    delegationOf(A),
    delegationOf(B),
    amendOf(A, { excluded: { reason: "comparison" } }),
    amendOf(A, { unexcluded: true }),
  ];
  assert.equal(reviewDue(rows, new Date("2026-10-29T00:00:00.000Z")).count, 2);
});

test("reviewDue excludes one delegation from three records", () => {
  const rows = [
    reviewOf("2026-10-28T00:00:00.000Z"),
    delegationOf(A),
    delegationOf(B),
    delegationOf(C),
    amendOf(A, { excluded: { reason: "comparison" } }),
  ];
  assert.equal(reviewDue(rows, new Date("2026-10-29T00:00:00.000Z")).count, 2);
});

test("reviewDue applies an exclusion written before its delegation", () => {
  const rows = [
    reviewOf("2026-10-28T00:00:00.000Z"),
    amendOf(A, { excluded: { reason: "comparison" } }),
    delegationOf(A),
    delegationOf(B),
  ];
  assert.equal(reviewDue(rows, new Date("2026-10-29T00:00:00.000Z")).count, 1);
});

test("reviewDue keeps the day threshold when all records are excluded", () => {
  const rows = [
    reviewOf("2026-10-01T00:00:00.000Z"),
    delegationOf(A),
    delegationOf(B),
    amendOf(A, { excluded: { reason: "comparison" } }),
    amendOf(B, { excluded: { reason: "comparison" } }),
  ];
  assert.deepEqual(reviewDue(rows, new Date("2026-10-29T00:00:00.000Z")), {
    due: true,
    count: 0,
    days: 28,
  });
});

test("fold: amend reworks add up and cap at 999; orphan amends are counted", () => {
  const amend = (id) => ({ v: 1, type: "amend", id, at: "x", reworks: 1 });
  const folded = foldLedger([
    delegationOf(A, { reworks: 998 }),
    amend(A),
    amend(A),
    amend(A),
    amend(B),
    {
      v: 1,
      type: "amend",
      id: A,
      at: "x",
      laterDefect: { foundBy: "reviewer" },
    },
  ]);
  assert.equal(folded.delegations[0].reworks, 999);
  assert.deepEqual(folded.delegations[0].laterDefects, ["reviewer"]);
  assert.equal(folded.ignoredAmends, 1);
});

test("readLedger counts skipped rows by kind and reports size", () => {
  const sb = sandbox();
  try {
    const store = openStore(sb.env, fast);
    appendLedger(store, delegationOf(A));
    appendFileSync(store.ledgerPath, '{"v":2,"type":"delegation"}\n');
    appendFileSync(store.ledgerPath, '{"v":1,"type":"zzz"}\n');
    appendFileSync(store.ledgerPath, "{broken\n");
    const r = readLedger(store);
    assert.equal(r.rows.length, 1);
    assert.deepEqual(r.skipped, { version: 1, type: 1, broken: 1 });
    assert.equal(r.large, false);
  } finally {
    sb.done();
  }
});

test("bind and close in either order keep both updates (10 rounds)", () => {
  const sb = sandbox();
  try {
    const store = openStore(sb.env, fast);
    for (let i = 0; i < 10; i++) {
      const id = `d-${String(i).padStart(12, "0")}`;
      createPending(store, pendingOf(id));
      const bind = () =>
        updatePending(store, id, (p) => ({ ...p, agentId: "ag1" }));
      const close = () =>
        updatePending(store, id, (p) => ({
          ...p,
          closedAt: "2026-10-29T01:00:00.000Z",
        }));
      if (i % 2 === 0) {
        bind();
        close();
      } else {
        close();
        bind();
      }
      const p = readPending(store, id);
      assert.equal(p.agentId, "ag1");
      assert.equal(p.closedAt, "2026-10-29T01:00:00.000Z");
    }
  } finally {
    sb.done();
  }
});

test("update while the lock is held gives up as busy and changes nothing", () => {
  const sb = sandbox();
  try {
    const store = openStore(sb.env, fast);
    createPending(store, pendingOf(A));
    withPendingLock(store, A, () => {
      assert.throws(
        () => updatePending(store, A, (p) => ({ ...p, agentId: "x" })),
        (e) => e instanceof StoreError && e.code === "busy",
      );
    });
    assert.equal(readPending(store, A).agentId, null);
    // lock is released afterwards
    updatePending(store, A, (p) => ({ ...p, agentId: "x" }));
    assert.equal(readPending(store, A).agentId, "x");
  } finally {
    sb.done();
  }
});

test("a lock older than 10 s is taken over", () => {
  const sb = sandbox();
  try {
    const store = openStore(sb.env, fast);
    createPending(store, pendingOf(A));
    const lock = join(store.pendingDir, `${A}.lock`);
    mkdirSync(lock);
    const old = new Date(Date.now() - 11_000);
    utimesSync(lock, old, old);
    updatePending(store, A, (p) => ({ ...p, agentId: "y" }));
    assert.equal(readPending(store, A).agentId, "y");
    assert.equal(existsSync(lock), false);
  } finally {
    sb.done();
  }
});

test("listPending ignores locks and temp files", () => {
  const sb = sandbox();
  try {
    const store = openStore(sb.env, fast);
    createPending(store, pendingOf(A));
    mkdirSync(join(store.pendingDir, `${B}.lock`));
    writeFileSync(join(store.pendingDir, `${B}.json.tmp-zz`), "{}");
    assert.deepEqual(
      listPending(store).map((p) => p.id),
      [A],
    );
    assert.deepEqual(readdirSync(store.pendingDir).length, 3);
  } finally {
    sb.done();
  }
});

test("ledger over 5 MB is flagged", () => {
  const sb = sandbox();
  try {
    const store = openStore(sb.env, fast);
    writeFileSync(store.ledgerPath, "x".repeat(5 * 1024 * 1024 + 1) + "\n", {
      mode: 0o600,
    });
    assert.equal(readLedger(store).large, true);
    assert.ok(readFileSync(store.ledgerPath).length > 0);
  } finally {
    sb.done();
  }
});

test("verdict corrections retain original and apply by ledger order at cutoff", async () => {
  const { foldedAsOf } =
    await import("../home/dot_local/share/delegation/aggregate.ts");
  const rows = [
    delegationOf(A),
    parsedAmend(A, {
      at: "2026-10-29T11:00:00Z",
      verdictCorrection: { verdict: "patched", reason: "repair" },
    }),
    parsedAmend(A, {
      at: "2026-10-29T10:00:00Z",
      verdictCorrection: { verdict: "redone", reason: "retry" },
    }),
  ];
  const folded = foldLedger(rows);
  assert.equal(folded.delegations[0].verdict, "redone");
  assert.equal(folded.delegations[0].originalVerdict, "adopted");
  assert.equal(
    foldedAsOf(folded, Date.parse("2026-10-29T09:00:00Z")).delegations[0]
      .verdict,
    "adopted",
  );
  assert.equal(
    foldedAsOf(folded, Date.parse("2026-10-29T10:00:00Z")).delegations[0]
      .verdict,
    "redone",
  );
});

test("invalid corrections are diagnosed and later valid correction still applies", () => {
  const folded = foldLedger([
    delegationOf(A),
    parsedAmend(A, { verdictCorrection: { verdict: "patched", reason: " " } }),
    parsedAmend(A, {
      verdictCorrection: { verdict: "patched", reason: "ok" },
      reworks: 1,
    }),
    parsedAmend(A, {
      at: "not a time",
      verdictCorrection: { verdict: "patched", reason: "ok" },
    }),
    parsedAmend(A, { verdictCorrection: { verdict: "redone", reason: "ok" } }),
  ]);
  assert.equal(folded.badAmends, 3);
  assert.equal(folded.delegations[0].verdict, "redone");
  assert.equal(folded.delegations[0].reworks, undefined);
});

test("rates use effective verdicts and unknown verdicts prevent comparison", async () => {
  const { groupsForCell, formatRates, comparable } =
    await import("../home/dot_local/share/delegation/aggregate.ts");
  const ids = [A, B, C, "d-dddddddddddd", "d-eeeeeeeeeeee"];
  const rows = ids.map((id, index) =>
    delegationOf(id, {
      verdict: ["adopted", "adopted", "patched", "patched", "redone"][index],
    }),
  );
  const now = new Date("2026-10-30T00:00:00Z");
  let group = groupsForCell(foldLedger(rows), "impl", "M", now, 60)[0];
  assert.match(formatRates(group), /利用率 80% 無修正採用率 40%/);
  assert.equal(comparable(group), true);
  rows[0].verdict = "?";
  group = groupsForCell(foldLedger(rows), "impl", "M", now, 60)[0];
  assert.match(formatRates(group), /利用率 未確定.*未知 1 件/);
  assert.equal(comparable(group), false);
});

test("future corrections are excluded from time-based groups", async () => {
  const { groupsForCell } =
    await import("../home/dot_local/share/delegation/aggregate.ts");
  const rows = [
    delegationOf(A),
    parsedAmend(A, {
      at: "2026-10-31T00:00:00Z",
      verdictCorrection: { verdict: "patched", reason: "later" },
    }),
  ];
  const group = groupsForCell(
    foldLedger(rows),
    "impl",
    "M",
    new Date("2026-10-30T00:00:00Z"),
    60,
  )[0];
  assert.equal(group.adopted, 1);
  assert.equal(group.patched, 0);
});

test("corrections do not renew old records and apply at the exact cutoff", async () => {
  const { groupsForCell, foldedAsOf } =
    await import("../home/dot_local/share/delegation/aggregate.ts");
  const at = "2026-10-29T11:00:00Z";
  const folded = foldLedger([
    delegationOf(A),
    delegationOf(B, { at: "2026-01-01T00:00:00Z" }),
    ...[A, B].map((id) =>
      parsedAmend(id, {
        at,
        verdictCorrection: { verdict: "patched", reason: "repair" },
      }),
    ),
  ]);
  const cutoff = Date.parse(at);
  assert.equal(
    foldedAsOf(folded, cutoff - 1).delegations[0].verdict,
    "adopted",
  );
  assert.equal(foldedAsOf(folded, cutoff).delegations[0].verdict, "patched");
  const groups = groupsForCell(folded, "impl", "M", new Date(cutoff), 60);
  assert.equal(groups[0].n, 1);
  assert.equal(groups[0].patched, 1);
});
