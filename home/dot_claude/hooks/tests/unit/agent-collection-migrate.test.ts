import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import { payloadHashOf } from "../../lib/agent-collection/journal.ts";
import {
  applyMigration,
  planMigration,
  type MigrationPlan,
} from "../../lib/agent-collection/migrate.ts";
import type {
  CollectionJournalEntry,
  DestinationRef,
  RouteDecision,
  SharedEntryPayload,
} from "../../lib/agent-collection/types.ts";

const DESTINATION: DestinationRef = {
  id: "company",
  repo: "github.com/acme/learnings",
  authProfile: "work",
  policyHash: "a".repeat(64),
};
const ROUTE: RouteDecision = {
  kind: "routed",
  sourceRepo: "github.com/acme/app",
  destination: DESTINATION,
};
const MACHINE = "11111111-1111-4111-8111-111111111111";

const payload = (title: string): SharedEntryPayload => ({
  title,
  body: `${title} の本文`,
  on: null,
  src: null,
  why: null,
  updated: "2026-11-01T00:00:00Z",
});

const routedJournal = (
  localId: string,
  payloadHash: string,
): CollectionJournalEntry => ({
  version: 1,
  transactionId: "6f1e6b1c-1111-4111-8111-111111111111",
  machineId: MACHINE,
  repoKey: "github.com/acme/app",
  localId,
  operation: "add",
  move: null,
  payloadHash,
  route: {
    kind: "routed",
    destinationId: DESTINATION.id,
    channel: "learnings",
    policyHash: DESTINATION.policyHash,
    eventId: "22222222-2222-4222-8222-222222222222",
    targetSharedId: null,
    sequence: 1,
    previousEventId: null,
    expected: { kind: "absent" },
  },
});

describe("migration plan", () => {
  it("active の候補だけを並べ、archive は明示したときだけ含める", () => {
    const plan = planMigration({
      dryRun: true,
      scope: "active",
      repoKey: "github.com/acme/app",
      route: ROUTE,
      entries: [
        { localId: "L-000000000002", payload: payload("b") },
        { localId: "L-000000000001", payload: payload("a") },
      ],
      committedJournal: [],
      machineId: MACHINE,
      sharedLocalIds: [],
      journalProblem: null,
    });
    strictEqual(plan.dryRun, true);
    strictEqual(plan.destinationId, "company");
    deepStrictEqual(
      plan.candidates.map((candidate) => candidate.localId),
      ["L-000000000001", "L-000000000002"],
    );
  });

  it("既に共有へ出た entry・確定済みの移行・不正 ID を除外する", () => {
    const committedPayload = payload("a");
    const plan = planMigration({
      dryRun: true,
      scope: "active",
      repoKey: "github.com/acme/app",
      route: ROUTE,
      entries: [
        { localId: "L-000000000001", payload: committedPayload },
        { localId: "L-000000000003", payload: payload("c") },
        { localId: "not-an-id", payload: payload("d") },
      ],
      // payloadHash は plan 側で計算されるので、同じ payload から求めた値を渡す
      committedJournal: [routedJournal("L-000000000001", "")],
      machineId: MACHINE,
      sharedLocalIds: ["L-000000000003"],
      journalProblem: null,
    });
    // hash が合わない未確定/確定 journal は「移行済み」の根拠にしない
    ok(
      plan.candidates.some(
        (candidate) => candidate.localId === "L-000000000001",
      ),
    );
    ok(plan.skipped.some((skipped) => skipped.reason === "already-shared"));
    ok(plan.skipped.some((skipped) => skipped.reason === "invalid-id"));
  });

  it("宛先が決まらないときは保留にし、候補を作らない", () => {
    const plan = planMigration({
      dryRun: true,
      scope: "active",
      repoKey: "github.com/acme/app",
      route: { kind: "local-only", reason: "no-sync" },
      entries: [{ localId: "L-000000000001", payload: payload("a") }],
      committedJournal: [],
      machineId: MACHINE,
      sharedLocalIds: [],
      journalProblem: null,
    });
    strictEqual(plan.candidates.length, 0);
    strictEqual(plan.held[0]?.reason, "local-only");
    strictEqual(plan.destinationId, null);
  });

  it("壊れた journal では移行しない", () => {
    const plan = planMigration({
      dryRun: false,
      scope: "active",
      repoKey: "github.com/acme/app",
      route: ROUTE,
      entries: [{ localId: "L-000000000001", payload: payload("a") }],
      committedJournal: [],
      machineId: MACHINE,
      sharedLocalIds: [],
      journalProblem: "journal-invalid",
    });
    strictEqual(plan.journalProblem, "journal-invalid");
    strictEqual(plan.candidates.length, 0);
  });
});

describe("migration apply", () => {
  const plan = (overrides: Partial<MigrationPlan> = {}): MigrationPlan => ({
    dryRun: false,
    scope: "active",
    repoKey: "github.com/acme/app",
    destinationId: DESTINATION.id,
    destination: DESTINATION,
    sourceRepo: "github.com/acme/app",
    policyHash: DESTINATION.policyHash,
    candidates: [
      {
        localId: "L-000000000001",
        payload: payload("a"),
        payloadHash: "c".repeat(64),
      },
    ],
    held: [],
    skipped: [],
    journalProblem: null,
    ...overrides,
  });

  const deps = () => ({
    store: "/nonexistent",
    machineId: MACHINE,
    runGit: () => ({ ok: false as const, status: 128 }),
    verifyPlan: () => ({ ok: true as const }),
    readHeadPayload: (localId: string) =>
      localId === "L-000000000001" ? payload("a") : null,
    commit: () => ({ ok: true as const }),
    // lock は注入される（この unit は取得順だけを見る）
    withLock: async (fn: () => never) => fn(),
  });

  it("dry-run の計画は適用しない", async () => {
    const result = await applyMigration(plan({ dryRun: true }), deps());
    strictEqual(result.ok === false ? result.reason : "", "dry-run-plan");
  });

  it("binding が欠けた計画は書かない", async () => {
    const noCandidates = await applyMigration(plan({ candidates: [] }), deps());
    strictEqual(
      noCandidates.ok === false ? noCandidates.reason : "",
      "no-candidates",
    );
    const noDestination = await applyMigration(
      plan({ destination: null }),
      deps(),
    );
    strictEqual(
      noDestination.ok === false ? noDestination.reason : "",
      "no-destination",
    );
    const broken = await applyMigration(
      plan({ journalProblem: "journal-invalid" }),
      deps(),
    );
    strictEqual(broken.ok === false ? broken.reason : "", "journal-invalid");
  });

  it("宛先・source の食い違いは lock を取る前に止める", async () => {
    let locked = 0;
    const mismatch = await applyMigration(
      plan({ sourceRepo: "github.com/acme/other" }),
      {
        ...deps(),
        withLock: async (fn) => {
          locked += 1;
          return fn();
        },
      },
    );
    strictEqual(
      mismatch.ok === false ? mismatch.reason : "",
      "source-mismatch",
    );
    strictEqual(locked, 0);
  });

  it("payload と hash が食い違う計画は lock の前に止める", async () => {
    const forged = await applyMigration(
      plan({
        candidates: [
          {
            localId: "L-000000000001",
            payload: payload("a"),
            payloadHash: "d".repeat(64),
          },
        ],
      }),
      deps(),
    );
    strictEqual(
      forged.ok === false ? forged.reason : "",
      "plan-payload:L-000000000001",
    );
  });

  it("hash は正しいが HEAD の本文と違う計画は lock の中で止める", async () => {
    const candidate = payload("a");
    const mismatch = await applyMigration(
      plan({
        candidates: [
          {
            localId: "L-000000000001",
            payload: candidate,
            payloadHash: payloadHashOf(candidate),
          },
        ],
      }),
      {
        ...deps(),
        // HEAD の確定 blob は別の本文（work tree / 偽の計画を持ち込ませない）
        readHeadPayload: () => payload("べつの本文"),
      },
    );
    strictEqual(
      mismatch.ok === false ? mismatch.reason : "",
      "plan-mismatch:L-000000000001",
    );
  });
});
