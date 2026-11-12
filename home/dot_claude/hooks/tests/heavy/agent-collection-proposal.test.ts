// 実際の一時 Git store を使う。proposal の保存（journal+snapshot）、working tree を
// 消した後の復旧、再試行、移行（active/archive・2 回目 no-op・outbox 再作成）を確かめる。
import { deepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runGit } from "../../lib/run-git.ts";
import {
  readProposalSnapshot,
  writeSharedProposal,
} from "../../cli/learnings-share.ts";
import { collectLocal } from "../../lib/agent-collection/collect-local.ts";
import {
  applyMigration,
  commitPaths as commitSelectedPaths,
  planMigration,
  readCommittedSnapshot,
  headCommitOf,
} from "../../lib/agent-collection/migrate.ts";
import {
  readCommittedJournalTransactions,
  scanJournal,
} from "../../lib/agent-collection/journal.ts";
import {
  outboxPaths,
  movePendingToSent,
  movePendingToRejected,
  listPendingEventIds,
  readPendingEvent,
} from "../../lib/agent-collection/outbox.ts";
import {
  committedEntryPayload,
  defaultStoreDir,
  storeGitArgs,
} from "../../lib/agent-learnings/core/store.ts";
import { keyToFileName } from "../../lib/repo-key.ts";
import { withStoreLock } from "../../lib/agent-learnings/core/lock.ts";
import {
  parseLearningsFile,
  serializeLearningsFile,
} from "../../lib/agent-learnings/core/learnings-file.ts";
import type {
  DestinationRef,
  RouteDecision,
  SharedEntryPayload,
} from "../../lib/agent-collection/types.ts";

const MACHINE = "11111111-1111-4111-8111-111111111111";
const REPO_KEY = "github.com/acme/app";
const DESTINATION: DestinationRef = {
  id: "company",
  repo: "github.com/acme/learnings",
  authProfile: "work",
  policyHash: "a".repeat(64),
};
const ROUTE: RouteDecision = {
  kind: "routed",
  sourceRepo: REPO_KEY,
  destination: DESTINATION,
};

const payload = (title: string, body: string): SharedEntryPayload => ({
  title,
  body,
  on: null,
  src: null,
  why: null,
  updated: "2026-11-01T00:00:00Z",
});

type Fixture = { root: string; home: string; store: string };

function setup(fn: (fixture: Fixture) => Promise<void>): Promise<void> {
  return (async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "agent-collection-proposal-")),
    );
    const home = join(root, "home");
    const store = defaultStoreDir(home);
    mkdirSync(join(store, "repos"), { recursive: true });
    mkdirSync(join(store, ".state"), { recursive: true });
    writeFileSync(join(store, ".state/machine-id"), `${MACHINE}\n`);
    execFileSync("git", ["init", "-q", store]);
    // 既存のローカル学び（HEAD の確定 blob）
    writeFileSync(
      join(store, "repos", storeFileName(REPO_KEY)),
      serializeLearningsFile({
        format: 2,
        key: REPO_KEY,
        readOnly: false,
        entries: [
          {
            id: "L-000000000001",
            title: "既存",
            body: "既存の本文",
            seen: 0,
            repos: [REPO_KEY],
            updated: "2026-11-01T00:00:00Z",
            extra: [],
          },
        ],
      }),
    );
    commit(store, "initial");
    try {
      await fn({ root, home, store });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  })();
}

const storeFileName = keyToFileName;

function commit(store: string, message: string): void {
  execFileSync("git", [...storeGitArgs(store, ["add", "-A"])], {
    stdio: "ignore",
  });
  execFileSync("git", [
    "--git-dir",
    join(store, ".git"),
    "--work-tree",
    store,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@localhost",
    "commit",
    "-q",
    "-m",
    message,
  ]);
}

function commitPaths(store: string, paths: readonly string[], message: string) {
  return commitSelectedPaths(store, paths, message, runGit);
}

const proposalDeps = (store: string, home: string) => ({
  store,
  home,
  runGit,
  machineId: MACHINE,
  now: new Date("2026-11-11T00:00:00Z"),
  commit: (paths: readonly string[], message: string) =>
    commitPaths(store, paths, message),
});

const pendingEvents = (home: string) => {
  const paths = outboxPaths(home, DESTINATION.id);
  ok(paths.ok);
  const ids = listPendingEventIds(paths.paths);
  ok(ids.ok);
  return ids.ids.map((id) => {
    const read = readPendingEvent(paths.paths, id);
    ok(read.ok);
    return read.event;
  });
};

describe("shared proposal persistence", () => {
  it("journal と snapshot を 1 commit にし、working tree を消しても確定 commit から復旧する", () =>
    setup(async ({ home, store }) => {
      const outcome = await writeSharedProposal(proposalDeps(store, home), {
        kind: "put",
        destination: DESTINATION,
        repoKey: REPO_KEY,
        targetSharedId: "L-aaaaaaaaaaaa",
        expectedRevision: 1,
        payload: payload("提案", "提案の本文"),
      });
      ok(outcome.ok, JSON.stringify(outcome));
      const head = headCommitOf(store, runGit);
      ok(head !== null);
      strictEqual(outcome.ok ? outcome.commit : "", head);

      // snapshot は commit に含まれる
      const inCommit = readCommittedSnapshot({
        store,
        transactionId: outcome.ok ? outcome.transactionId : "",
        commit: head,
        runGit,
      });
      strictEqual(inCommit.kind, "ok");

      // outbox は確定 commit を sourceCommit に持つ
      const events = pendingEvents(home);
      strictEqual(events.length, 1);
      strictEqual(events[0]?.sourceCommit, head);

      // working tree の snapshot を消しても、確定 commit から同じ event を作れる
      rmSync(join(store, "collection-proposals"), {
        recursive: true,
        force: true,
      });
      const collected = collectLocal({
        store,
        home,
        machineId: MACHINE,
        runGit,
        readCommittedPayload: committedEntryPayload,
        readProposalSnapshot: (input) => {
          const read = readCommittedSnapshot(input);
          return read.kind === "ok"
            ? { kind: "ok", event: read.event }
            : read.kind === "absent"
              ? { kind: "absent" }
              : { kind: "invalid", reason: read.reason };
        },
        dryRun: true,
      });
      ok(collected.ok, JSON.stringify(collected));
      deepStrictEqual(collected.report.wouldWrite, [events[0]?.eventId]);
    }));

  it("同じ提案の再実行は同じ transaction と event を使い、commit を作り直さない", () =>
    setup(async ({ home, store }) => {
      const request = {
        kind: "withdraw" as const,
        destination: DESTINATION,
        repoKey: REPO_KEY,
        targetSharedId: "L-aaaaaaaaaaaa",
        expectedRevision: 2,
        payload: null,
      };
      const first = await writeSharedProposal(
        proposalDeps(store, home),
        request,
      );
      ok(first.ok);
      const headAfterFirst = headCommitOf(store, runGit);
      const second = await writeSharedProposal(
        proposalDeps(store, home),
        request,
      );
      ok(second.ok);
      strictEqual(
        first.ok ? first.transactionId : "",
        second.ok ? second.transactionId : "",
      );
      strictEqual(
        first.ok ? first.eventId : "",
        second.ok ? second.eventId : "",
      );
      strictEqual(second.ok ? second.reused : false, true);
      strictEqual(headCommitOf(store, runGit), headAfterFirst);
      strictEqual(pendingEvents(home).length, 1);
      // withdraw と restore は別の提案として扱う（kind を混ぜない）
      const restore = await writeSharedProposal(proposalDeps(store, home), {
        ...request,
        kind: "restore",
      });
      ok(restore.ok);
      // 種別が違うので別の提案（同じ transaction を使い回さない）
      notStrictEqual(
        restore.ok ? restore.transactionId : "",
        first.ok ? first.transactionId : "",
      );
    }));
  it("commit 失敗の後も、同じ transaction と snapshot で再試行できる", () =>
    setup(async ({ home, store }) => {
      const request = {
        kind: "put" as const,
        destination: DESTINATION,
        repoKey: REPO_KEY,
        targetSharedId: "L-bbbbbbbbbbbb",
        expectedRevision: 1,
        payload: payload("失敗", "失敗の本文"),
      };
      const failing = {
        ...proposalDeps(store, home),
        commit: () => ({ ok: false as const, reason: "commit-failed" }),
      };
      const first = await writeSharedProposal(failing, request);
      strictEqual(first.ok, false);
      // 未確定の journal と snapshot は残る（内容を捨てない）
      const journalFiles = readdirSync(join(store, "collection-journal"));
      strictEqual(journalFiles.length, 1);
      const transactionId = journalFiles[0]?.replace(/\.json$/, "") ?? "";
      ok(
        existsSync(
          join(store, "collection-proposals", `${transactionId}.json`),
        ),
      );
      ok(!existsSync(join(store, "collection-proposals", "..", "pending")));
      strictEqual(pendingEvents(home).length, 0);

      const second = await writeSharedProposal(
        proposalDeps(store, home),
        request,
      );
      ok(second.ok, JSON.stringify(second));
      strictEqual(second.ok ? second.transactionId : "", transactionId);
      strictEqual(second.ok ? second.reused : false, true);
      strictEqual(pendingEvents(home).length, 1);
    }));

  it("outbox の pending を消しても、確定 snapshot から collect で作り直せる", () =>
    setup(async ({ home, store }) => {
      const outcome = await writeSharedProposal(proposalDeps(store, home), {
        kind: "withdraw",
        destination: DESTINATION,
        repoKey: REPO_KEY,
        targetSharedId: "L-cccccccccccc",
        expectedRevision: 3,
        payload: null,
      });
      ok(outcome.ok, JSON.stringify(outcome));
      const eventId = outcome.ok ? outcome.eventId : "";
      const paths = outboxPaths(home, DESTINATION.id);
      ok(paths.ok);
      // pending を本当に消す（記録も消して、journal+snapshot だけを根拠にする）
      rmSync(paths.paths.pending, { recursive: true, force: true });
      rmSync(paths.paths.sent, { recursive: true, force: true });
      rmSync(paths.paths.cursor, { recursive: true, force: true });
      strictEqual(pendingEvents(home).length, 0);

      const collected = collectLocal({
        store,
        home,
        machineId: MACHINE,
        runGit,
        readCommittedPayload: committedEntryPayload,
        readProposalSnapshot,
        dryRun: false,
        initialImportApproved: true,
      });
      ok(collected.ok, JSON.stringify(collected));
      deepStrictEqual(collected.report.written, [eventId]);
      const events = pendingEvents(home);
      strictEqual(events.length, 1);
      strictEqual(events[0]?.eventId, eventId);
      strictEqual(events[0]?.kind, "withdraw");
    }));
});

describe("migration", () => {
  const planOf = (store: string, dryRun: boolean, archived = false) => {
    const relative = archived
      ? `archive/${storeFileName(REPO_KEY)}`
      : `repos/${storeFileName(REPO_KEY)}`;
    const blob = runGit(
      storeGitArgs(store, ["show", `HEAD:${relative}`]),
      store,
    );
    ok(blob.ok);
    const bytes = Buffer.from(blob.stdout, "utf8");
    const parsed = parseLearningsFile(bytes.toString("utf8"));
    ok(parsed.ok);
    const entries = parsed.value.entries.map((entry) => {
      const value = committedEntryPayload({
        repoKey: REPO_KEY,
        localId: entry.id,
        bytes,
      });
      ok(value !== null);
      return { localId: entry.id, payload: value };
    });
    return planMigration({
      dryRun,
      scope: archived ? "archive" : "active",
      repoKey: REPO_KEY,
      route: ROUTE,
      entries,
      committedJournal: [],
      machineId: MACHINE,
      sharedLocalIds: [],
      journalProblem: null,
    });
  };

  const applyDeps = (store: string, _home: string, archived = false) => ({
    store,
    machineId: MACHINE,
    withLock: async (fn: () => never) => {
      mkdirSync(join(store, ".state"), { recursive: true });
      const locked = await withStoreLock(
        join(store, ".state"),
        { waitMs: 2_000 },
        fn,
      );
      return locked.ok ? locked.value : { ok: false as const, reason: "lock" };
    },
    runGit,
    verifyPlan: () => ({ ok: true as const }),
    readHeadPayload: (localId: string) => {
      const relative = archived
        ? `archive/${storeFileName(REPO_KEY)}`
        : `repos/${storeFileName(REPO_KEY)}`;
      const blob = runGit(
        storeGitArgs(store, ["show", `HEAD:${relative}`]),
        store,
      );
      if (!blob.ok) return null;
      return committedEntryPayload({
        repoKey: REPO_KEY,
        localId,
        bytes: Buffer.from(blob.stdout, "utf8"),
      });
    },
    commit: (paths: readonly string[], message: string) =>
      commitPaths(store, paths, message),
  });

  it("migration retries the same uncommitted transaction after commit failure", () =>
    setup(async ({ home, store }) => {
      const plan = planOf(store, false);
      const failed = await applyMigration(plan, {
        ...applyDeps(store, home),
        commit: () => ({ ok: false as const, reason: "commit-failed" }),
      });
      strictEqual(failed.ok, false);
      const scan = scanJournal(store);
      ok(scan.ok);
      strictEqual(scan.entries.length, 1);
      const transactionId = scan.entries[0]?.transactionId;
      const retried = await applyMigration(plan, applyDeps(store, home));
      ok(retried.ok, JSON.stringify(retried));
      const committed = readCommittedJournalTransactions(store, runGit);
      ok(committed.ok);
      ok(committed.transactions.has(transactionId ?? ""));
      const collected = collectLocal({
        store,
        home,
        machineId: MACHINE,
        runGit,
        readCommittedPayload: committedEntryPayload,
        readProposalSnapshot,
        dryRun: false,
        initialImportApproved: true,
      });
      ok(collected.ok, JSON.stringify(collected));
      strictEqual(pendingEvents(home).length, 1);
    }));
  it("移行は 1 commit で journal+snapshot を残し、2 回目は no-op、outbox は再作成できる", () =>
    setup(async ({ home, store }) => {
      const plan = planOf(store, false);
      strictEqual(plan.candidates.length, 1);
      const applied = await applyMigration(plan, applyDeps(store, home));
      ok(applied.ok, JSON.stringify(applied));
      ok(existsSync(join(store, "collection-journal")));
      ok(existsSync(join(store, "collection-proposals")));

      const again = planOf(store, false);
      // 確定 journal があれば「移行済み」として除外する
      const committedPlan = planMigration({
        dryRun: false,
        scope: "active",
        repoKey: REPO_KEY,
        route: ROUTE,
        entries: [
          { localId: "L-000000000001", payload: payload("既存", "既存の本文") },
        ],
        committedJournal: [
          {
            version: 1,
            transactionId: "22222222-2222-4222-8222-222222222222",
            machineId: MACHINE,
            repoKey: REPO_KEY,
            localId: "L-000000000001",
            operation: "add",
            move: null,
            payloadHash: again.candidates[0]?.payloadHash ?? "",
            route: {
              kind: "routed",
              destinationId: DESTINATION.id,
              channel: "learnings",
              policyHash: DESTINATION.policyHash,
              eventId: "33333333-3333-4333-8333-333333333333",
              targetSharedId: null,
              sequence: 1,
              previousEventId: null,
              expected: { kind: "absent" },
            },
          },
        ],
        machineId: MACHINE,
        sharedLocalIds: [],
        journalProblem: null,
      });
      strictEqual(committedPlan.candidates.length, 0);
      strictEqual(committedPlan.skipped[0]?.reason, "already-migrated");

      // 確定 journal を根拠にした 2 回目の plan は候補 0 件（no-op）
      const committed = readCommittedJournalTransactions(store, runGit);
      ok(committed.ok);
      const secondPlan = planMigration({
        dryRun: false,
        scope: "active",
        repoKey: REPO_KEY,
        route: ROUTE,
        entries: [
          { localId: "L-000000000001", payload: payload("既存", "既存の本文") },
        ],
        committedJournal: scanJournal(store).ok
          ? scanJournal(store).entries.filter((entry) =>
              committed.transactions.has(entry.transactionId),
            )
          : [],
        machineId: MACHINE,
        sharedLocalIds: [],
        journalProblem: null,
      });
      strictEqual(secondPlan.candidates.length, 0);
      strictEqual(secondPlan.skipped[0]?.reason, "already-migrated");
    }));

  it("archive は同じ ID でも archive の確定本文を提案する", () =>
    setup(async ({ home, store }) => {
      mkdirSync(join(store, "archive"), { recursive: true });
      writeFileSync(
        join(store, "archive", storeFileName(REPO_KEY)),
        serializeLearningsFile({
          format: 2,
          key: REPO_KEY,
          readOnly: false,
          entries: [
            {
              id: "L-000000000001",
              title: "退避",
              body: "退避の本文",
              seen: 0,
              repos: [REPO_KEY],
              updated: "2026-10-01T00:00:00Z",
              extra: [],
            },
          ],
        }),
      );
      commit(store, "archive");
      const plan = planOf(store, false, true);
      strictEqual(plan.candidates[0]?.payload.body, "退避の本文");
      const applied = await applyMigration(plan, applyDeps(store, home, true));
      ok(applied.ok, JSON.stringify(applied));
      const collected = collectLocal({
        store,
        home,
        machineId: MACHINE,
        runGit,
        readCommittedPayload: committedEntryPayload,
        readProposalSnapshot: (input) => {
          const read = readCommittedSnapshot(input);
          return read.kind === "ok"
            ? { kind: "ok", event: read.event }
            : read.kind === "absent"
              ? { kind: "absent" }
              : { kind: "invalid", reason: read.reason };
        },
        dryRun: false,
        initialImportApproved: true,
      });
      ok(collected.ok, JSON.stringify(collected));
      const events = pendingEvents(home);
      strictEqual(events.length, 1);
      strictEqual(
        events[0]?.kind === "put" ? events[0].payload.body : "",
        "退避の本文",
      );
      ok(!existsSync(join(store, "unexpected")));
    }));
});

it("proposal commit preserves unrelated staged source changes", () =>
  setup(async ({ home, store }) => {
    const file = join(store, "repos", keyToFileName(REPO_KEY));
    const before = execFileSync(
      "git",
      storeGitArgs(store, ["show", `HEAD:repos/${keyToFileName(REPO_KEY)}`]),
      { encoding: "utf8" },
    );
    writeFileSync(
      file,
      before.replace("既存の本文", "unrelated-staged-sentinel"),
    );
    execFileSync(
      "git",
      storeGitArgs(store, ["add", "--", `repos/${keyToFileName(REPO_KEY)}`]),
    );
    const result = await writeSharedProposal(proposalDeps(store, home), {
      kind: "put",
      destination: DESTINATION,
      repoKey: REPO_KEY,
      targetSharedId: "L-dddddddddddd",
      expectedRevision: 1,
      payload: payload("proposal", "proposal body"),
    });
    ok(result.ok, JSON.stringify(result));
    strictEqual(
      execFileSync(
        "git",
        storeGitArgs(store, ["show", `HEAD:repos/${keyToFileName(REPO_KEY)}`]),
        { encoding: "utf8" },
      ),
      before,
    );
    ok(
      execFileSync("git", storeGitArgs(store, ["diff", "--cached"]), {
        encoding: "utf8",
      }).includes("unrelated-staged-sentinel"),
    );
  }));

it("cursor loss never recreates sent or rejected shared proposals", async () => {
  for (const disposition of ["sent", "rejected"] as const)
    await setup(async ({ home, store }) => {
      const outcome = await writeSharedProposal(proposalDeps(store, home), {
        kind: "withdraw",
        destination: DESTINATION,
        repoKey: REPO_KEY,
        targetSharedId: "L-eeeeeeeeeeee",
        expectedRevision: 1,
        payload: null,
      });
      ok(outcome.ok);
      const paths = outboxPaths(home, DESTINATION.id);
      ok(paths.ok);
      const moved =
        disposition === "sent"
          ? movePendingToSent(paths.paths, {
              eventId: outcome.eventId,
              sentCommit: outcome.commit,
              remoteTip: "a".repeat(40),
            })
          : movePendingToRejected(
              paths.paths,
              outcome.eventId,
              "synthetic-rejection",
            );
      ok(moved.ok);
      rmSync(paths.paths.cursor, { recursive: true, force: true });
      const recovered = collectLocal({
        store,
        home,
        machineId: MACHINE,
        runGit,
        readCommittedPayload: committedEntryPayload,
        readProposalSnapshot,
        dryRun: false,
        initialImportApproved: true,
      });
      ok(recovered.ok, JSON.stringify(recovered));
      strictEqual(pendingEvents(home).length, 0, disposition);
      strictEqual(recovered.report.written.length, 0);
      ok(
        recovered.report.skipped.some(
          (item) => item.reason === `already-${disposition}`,
        ),
      );
    });
});

it("an exact shared proposal retry preserves its sent disposition", () =>
  setup(async ({ home, store }) => {
    const request = {
      kind: "withdraw" as const,
      destination: DESTINATION,
      repoKey: REPO_KEY,
      targetSharedId: "L-ffffffffffff",
      expectedRevision: 1,
      payload: null,
    };
    const first = await writeSharedProposal(proposalDeps(store, home), request);
    ok(first.ok);
    const paths = outboxPaths(home, DESTINATION.id);
    ok(paths.ok);
    ok(
      movePendingToSent(paths.paths, {
        eventId: first.eventId,
        sentCommit: first.commit,
        remoteTip: "a".repeat(40),
      }).ok,
    );
    const again = await writeSharedProposal(proposalDeps(store, home), request);
    ok(again.ok);
    strictEqual(again.eventId, first.eventId);
    strictEqual(pendingEvents(home).length, 0);
  }));
