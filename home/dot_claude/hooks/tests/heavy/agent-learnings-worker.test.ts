import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runWorker } from "../../../scripts/learnings-worker.ts";
import { runLearningsCli } from "../../cli/learnings.ts";
import { prepareVotingInput } from "../../lib/agent-learnings/core/apply.ts";
import { writeInboxRequest } from "../../lib/agent-learnings/core/inbox.ts";
import {
  COMMON_KEY,
  serializeLearningsFile,
  type LearningEntry,
} from "../../lib/agent-learnings/core/learnings-file.ts";
import { withStoreLock } from "../../lib/agent-learnings/core/lock.ts";
import {
  appendLedgerRecord,
  readLedger,
  revisionOf,
} from "../../lib/agent-learnings/core/votes.ts";
import {
  enqueueJob,
  readProcessed,
  readRecallSource,
  writeRecallSource,
} from "../../lib/agent-learnings/core/queue.ts";
import {
  archiveFilePath,
  readArchive,
  readLearnings,
  repoFilePath,
  storePaths,
  writeLearnings,
} from "../../lib/agent-learnings/core/store.ts";

import {
  KEY,
  SID,
  addOp,
  entriesOf,
  entry,
  fenced,
  names,
  sidN,
  user,
  utterances,
  withWorld,
  type World,
} from "../support/agent-learnings-worker-fixture.ts";

it("uses shared preparation for worker evidence, including folded newlines and redaction", async () =>
  withWorld(async (w) => {
    const common = readLearnings(w.store, COMMON_KEY);
    ok(common.ok);
    common.value.entries = [entry(1)];
    ok(writeLearnings(w.store, common.value).ok);
    w.writeTranscript(utterances("event", 3));
    w.enqueue();
    const fact = "private\n event";
    const extraRedact = [/private/g];
    const expected = prepareVotingInput(
      { operation: "vote", target: entry(1).id, session: SID, fact },
      extraRedact,
    );
    ok(expected.ok);
    await runWorker({
      ...w.deps(
        w.queryFor(() =>
          fenced([{ op: "vote", target: entry(1).id, evidence: fact }]),
        ),
      ),
      extraRedact,
    });
    const ledger = readLedger(w.store);
    ok(ledger.ok);
    const vote = ledger.records.find((r) => r.kind === "vote");
    ok(vote?.kind === "vote");
    strictEqual(vote.fact, expected.value.fact);
  }));

for (const fact of ["https://example.com", "a".repeat(201)])
  it(`rejects worker evidence with the shared rule: ${fact.slice(0, 25)}`, async () =>
    withWorld(async (w) => {
      const common = readLearnings(w.store, COMMON_KEY);
      ok(common.ok);
      common.value.entries = [entry(1)];
      ok(writeLearnings(w.store, common.value).ok);
      w.writeTranscript(utterances("event", 3));
      w.enqueue();
      strictEqual(
        prepareVotingInput(
          { operation: "vote", target: entry(1).id, session: SID, fact },
          [],
        ).ok,
        false,
      );
      await runWorker(
        w.deps(
          w.queryFor(() =>
            fenced([{ op: "vote", target: entry(1).id, evidence: fact }]),
          ),
        ),
      );
      const ledger = readLedger(w.store);
      ok(ledger.ok);
      strictEqual(ledger.records.filter((r) => r.kind === "vote").length, 0);
      strictEqual(w.runs().at(-1)?.votesDropped, 1);
    }));

it("reconciles imported inbox votes in the worker's existing initial reconciliation", async () =>
  withWorld(async (w) => {
    const common = readLearnings(w.store, COMMON_KEY);
    ok(common.ok);
    common.value.entries = [entry(1)];
    ok(writeLearnings(w.store, common.value).ok);
    const now = new Date("2026-11-08T00:00:00Z");
    ok(
      appendLedgerRecord(
        w.store,
        {
          v: 1,
          kind: "vote",
          target: entry(1).id,
          rev: revisionOf(entry(1)),
          fact: "first event",
          session: "claude-session",
          reader: "claude",
          repoKey: KEY,
          at: now.toISOString(),
        },
        [],
      ).ok,
    );
    writeInboxRequest(
      w.store,
      {
        op: "vote",
        target: entry(1).id,
        repoKey: null,
        rev: revisionOf(entry(1)),
        fact: "second event",
        session: "t1",
        reader: "codex",
      },
      now,
    );
    w.writeTranscript(utterances("event", 3));
    w.enqueue();
    await runWorker(
      w.deps(
        w.queryFor(() => fenced([])),
        { now: () => now },
      ),
    );
    strictEqual(names(storePaths(w.store).inbox).length, 0);
    strictEqual(entriesOf(w, COMMON_KEY).length, 0);
    ok(entriesOf(w, "retired").some((e) => e.id === entry(1).id));
    const result = await runLearningsCli(
      ["add", "--title=repo item", "--body=repo body"],
      {
        home: w.home,
        cwd: w.repo,
        now,
        readerEnv: undefined,
        isTty: false,
        agentEnv: true,
        lockWaitMs: 0,
        runGit: w.deps(w.queryFor(() => fenced([]))).runGit,
        confirm: async () => false,
      },
    );
    strictEqual(result.exitCode, 0, result.stderr);
    strictEqual(entriesOf(w, COMMON_KEY).length, 0);
  }));

it("commits worker votes and retires a learning after two sessions", async () =>
  withWorld(async (w) => {
    const common = readLearnings(w.store, COMMON_KEY);
    ok(common.ok);
    common.value.entries = [entry(1)];
    ok(writeLearnings(w.store, common.value).ok);
    const vote = {
      op: "vote",
      target: entry(1).id,
      evidence: "observed event",
    };
    for (const sid of [SID, sidN(2)]) {
      w.writeTranscript(utterances("event", 3), sid);
      w.enqueue(sid);
      const before = w.commits();
      await runWorker(w.deps(w.queryFor(() => fenced([vote]))));
      strictEqual(w.commits(), before + 1);
      strictEqual(w.runs().at(-1)?.votesDropped, 0);
      const records = readLedger(w.store);
      ok(records.ok);
      const votes = records.records.filter((r) => r.kind === "vote");
      strictEqual(votes.length, sid === SID ? 1 : 2);
      ok(votes.some((r) => r.session === sid && r.reader === "worker"));
      const body = execFileSync("git", [
        "-C",
        w.store,
        "log",
        "-1",
        "--format=%b",
      ]).toString();
      ok(body.includes(`vote ${entry(1).id}`));
      ok(body.includes(`fact (${sid}): observed event`));
      if (sid === SID) strictEqual(entriesOf(w, COMMON_KEY).length, 1);
    }
    const ledger = readLedger(w.store);
    ok(ledger.ok);
    strictEqual(
      ledger.records.filter((r) => r.kind === "vote" && r.reader === "worker")
        .length,
      2,
    );
    strictEqual(entriesOf(w, COMMON_KEY).length, 0);
    ok(entriesOf(w, "retired").some((e) => e.id === entry(1).id));
    const log = execFileSync("git", [
      "-C",
      w.store,
      "log",
      "-1",
      "--format=%b",
    ]).toString();
    ok(log.includes(`retire ${entry(1).id} by votes`));
    ok(log.includes(`fact (${SID})`));
    ok(log.includes(`fact (${sidN(2)})`));
  }));

it("accepts only the first of two votes for the same target in one response", async () =>
  withWorld(async (w) => {
    const common = readLearnings(w.store, COMMON_KEY);
    ok(common.ok);
    common.value.entries = [entry(1)];
    ok(writeLearnings(w.store, common.value).ok);
    w.writeTranscript(utterances("event", 3));
    w.enqueue();
    const vote = { op: "vote", target: entry(1).id, evidence: "first" };
    await runWorker(
      w.deps(w.queryFor(() => fenced([vote, { ...vote, evidence: "second" }]))),
    );
    const ledger = readLedger(w.store);
    ok(ledger.ok);
    const votes = ledger.records.filter((r) => r.kind === "vote");
    strictEqual(votes.length, 1);
    strictEqual(votes[0]?.fact, "first");
    strictEqual(w.runs().at(-1)?.votesDropped, 1);
  }));

it("drops duplicate and unseen votes while applying repo operations", async () =>
  withWorld(async (w) => {
    const common = readLearnings(w.store, COMMON_KEY);
    ok(common.ok);
    common.value.entries = [entry(1)];
    ok(writeLearnings(w.store, common.value).ok);
    const vote = { op: "vote", target: entry(1).id, evidence: "event" };
    w.writeTranscript(utterances("event", 3));
    w.enqueue();
    await runWorker(
      w.deps(
        w.queryFor(() =>
          fenced([
            // 1 応答の vote は 3 件まで（4 件目からは応答全体を拒否する）。
            // 同じ応答の重複は直前のテストで確かめる
            vote,
            { ...vote, target: "L-aaaaaaaaaaaa" },
            { ...vote, target: "P-aaaaaaaaaaaa" },
            addOp(),
          ]),
        ),
      ),
    );
    strictEqual(w.runs().at(-1)?.votesDropped, 2);
    strictEqual(w.runs().at(-1)?.opsApplied, 2);
    strictEqual(entriesOf(w).length, 1);
    const ledger = readLedger(w.store);
    ok(ledger.ok);
    strictEqual(ledger.records.filter((r) => r.kind === "vote").length, 1);
    const before = ledger.records;
    appendFileSync(w.transcriptPath(), `${utterances("more", 3).join("\n")}\n`);
    w.enqueue(SID, "PreCompact");
    await runWorker(w.deps(w.queryFor(() => fenced([vote, addOp("another")]))));
    strictEqual(w.runs().at(-1)?.votesDropped, 1);
    strictEqual(entriesOf(w).length, 2);
    const after = readLedger(w.store);
    ok(after.ok);
    deepStrictEqual(after.records, before);
  }));

it("submits revisions, redacts evidence and accepts another session's proposal vote", async () =>
  withWorld(async (w) => {
    const common = readLearnings(w.store, COMMON_KEY);
    ok(common.ok);
    common.value.entries = [entry(1)];
    ok(writeLearnings(w.store, common.value).ok);
    w.writeTranscript(utterances("event", 3));
    w.enqueue();
    const revise = {
      op: "revise",
      target: entry(1).id,
      title: "revised",
      body: "new body",
      evidence: "secretword happened",
    };
    await runWorker(
      w.deps(
        w.queryFor(() =>
          fenced([revise, revise, { ...revise, body: "https://example.org" }]),
        ),
        { extraRedact: [/secretword/g] },
      ),
    );
    strictEqual(w.runs().at(-1)?.votesDropped, 2);
    const ledger = readLedger(w.store);
    ok(ledger.ok);
    const proposal = ledger.records.find((r) => r.kind === "propose");
    ok(proposal?.kind === "propose");
    strictEqual(proposal.reader, "worker");
    ok(!proposal.fact.includes("secretword"));
    const sid = sidN(2);
    w.writeTranscript(utterances("event", 3), sid);
    w.enqueue(sid);
    await runWorker(
      w.deps(
        w.queryFor(() =>
          fenced([{ op: "vote", target: proposal.id, evidence: "confirmed" }]),
        ),
      ),
    );
    strictEqual(entriesOf(w, COMMON_KEY)[0]?.body, "new body");
  }));

it("drops a second revision from the same session in another job", async () =>
  withWorld(async (w) => {
    const common = readLearnings(w.store, COMMON_KEY);
    ok(common.ok);
    common.value.entries = [entry(1)];
    ok(writeLearnings(w.store, common.value).ok);
    const revise = {
      op: "revise",
      target: entry(1).id,
      title: "new",
      body: "new body",
      evidence: "event",
    };
    w.writeTranscript(utterances("event", 3));
    w.enqueue(SID, "PreCompact");
    await runWorker(w.deps(w.queryFor(() => fenced([revise]))));
    const before = readLedger(w.store);
    ok(before.ok);
    strictEqual(before.records.filter((r) => r.kind === "propose").length, 1);
    appendFileSync(w.transcriptPath(), `${utterances("more", 3).join("\n")}\n`);
    w.enqueue(SID, "SessionEnd");
    await runWorker(
      w.deps(w.queryFor(() => fenced([{ ...revise, title: "other" }]))),
    );
    strictEqual(w.runs().at(-1)?.votesDropped, 1);
    const after = readLedger(w.store);
    ok(after.ok);
    deepStrictEqual(after.records, before.records);
  }));

it("drops a vote for a repo learning and applies the other operation", async () =>
  withWorld(async (w) => {
    const repo = readLearnings(w.store, KEY);
    ok(repo.ok);
    repo.value.entries = [entry(2)];
    ok(writeLearnings(w.store, repo.value).ok);
    w.writeTranscript(utterances("event", 3));
    w.enqueue();
    await runWorker(
      w.deps(
        w.queryFor(() =>
          fenced([
            { op: "vote", target: entry(2).id, evidence: "event" },
            addOp(),
          ]),
        ),
      ),
    );
    strictEqual(w.runs().at(-1)?.votesDropped, 1);
    strictEqual(entriesOf(w).length, 2);
    const ledger = readLedger(w.store);
    ok(ledger.ok);
    ok(!ledger.records.some((r) => r.kind === "vote"));
  }));

it("rejects stale votes for both a learning and its proposal", async () => {
  for (const useProposal of [false, true])
    await withWorld(async (w) => {
      const common = readLearnings(w.store, COMMON_KEY);
      ok(common.ok);
      common.value.entries = [entry(1)];
      ok(writeLearnings(w.store, common.value).ok);
      const proposal = {
        v: 1 as const,
        kind: "propose" as const,
        id: "P-aaaaaaaaaaaa" as const,
        target: entry(1).id as `L-${string}`,
        rev: revisionOf(entry(1)),
        title: "new",
        body: "new body",
        fact: "event",
        session: sidN(3),
        reader: "worker" as const,
        repoKey: KEY,
        at: new Date().toISOString(),
      };
      ok(appendLedgerRecord(w.store, proposal, []).ok);
      w.writeTranscript(utterances("event", 3));
      w.enqueue();
      await runWorker(
        w.deps(
          w.queryFor(() => {
            const current = readLearnings(w.store, COMMON_KEY);
            ok(current.ok);
            const first = current.value.entries[0];
            ok(first);
            first.body = "changed";
            ok(writeLearnings(w.store, current.value).ok);
            return fenced([
              {
                op: "vote",
                target: useProposal ? proposal.id : entry(1).id,
                evidence: "event",
              },
            ]);
          }),
        ),
      );
      strictEqual(w.runs().at(-1)?.votesDropped, 1);
      if (useProposal) ok(w.prompts[0]?.includes(proposal.id));
    });
});

it("recovers a pending apply and commits it even on a rejected response", async () => {
  for (const rejected of [false, true])
    await withWorld(async (w) => {
      const common = readLearnings(w.store, COMMON_KEY);
      ok(common.ok);
      const learning = entry(1);
      common.value.entries = [learning];
      ok(writeLearnings(w.store, common.value).ok);
      const pending = {
        v: 1 as const,
        kind: "apply" as const,
        id: "A-aaaaaaaaaaaa" as const,
        target: learning.id as `L-${string}`,
        action: "retire" as const,
        by: "votes" as const,
        before: learning,
        after: {
          ...learning,
          extra: [
            ["retired", new Date().toISOString().slice(0, 10)],
            ["by", "votes"],
          ] as Array<[string, string]>,
        },
        from: "common" as const,
        to: "retired" as const,
        evidence: [{ session: "s1", fact: "event" }],
        at: new Date().toISOString(),
      };
      ok(appendLedgerRecord(w.store, pending, []).ok);
      w.writeTranscript(utterances("event", 3));
      w.enqueue();
      const before = w.commits();
      const op = { op: "update", id: "L-ffffffffffff", evidence: "event" };
      const vote = { op: "vote", target: learning.id, evidence: "event" };
      await runWorker(
        w.deps(w.queryFor(() => fenced(rejected ? [op, vote] : []))),
      );
      strictEqual(w.commits(), before + 1);
      strictEqual(w.runs().at(-1)?.result, rejected ? "rejected" : "applied");
      const ledger = readLedger(w.store);
      ok(ledger.ok);
      ok(
        ledger.records.some((r) => r.kind === "done" && r.apply === pending.id),
      );
      ok(!ledger.records.some((r) => r.kind === "vote"));
    });
});

it("drops votes when the ledger is unsafe while applying a repo add", async () =>
  withWorld(async (w) => {
    const common = readLearnings(w.store, COMMON_KEY);
    ok(common.ok);
    common.value.entries = [entry(1)];
    ok(writeLearnings(w.store, common.value).ok);
    symlinkSync(join(w.root, "absent"), join(w.store, "votes.jsonl"));
    w.writeTranscript(utterances("event", 3));
    w.enqueue();
    await runWorker(
      w.deps(
        w.queryFor(() =>
          fenced([
            { op: "vote", target: entry(1).id, evidence: "event" },
            addOp(),
          ]),
        ),
      ),
    );
    strictEqual(w.runs().at(-1)?.votesDropped, 1);
    strictEqual(entriesOf(w).length, 1);
  }));

it("drops a revision when three proposals are already open", async () =>
  withWorld(async (w) => {
    const common = readLearnings(w.store, COMMON_KEY);
    ok(common.ok);
    const learning = entry(1);
    common.value.entries = [learning];
    ok(writeLearnings(w.store, common.value).ok);
    for (let i = 0; i < 3; i++) {
      ok(
        appendLedgerRecord(
          w.store,
          {
            v: 1,
            kind: "propose",
            id: `P-${i.toString().padStart(12, "0")}`,
            target: learning.id as `L-${string}`,
            rev: revisionOf(learning),
            title: `proposal ${i}`,
            body: "body",
            fact: "event",
            session: sidN(i + 3),
            reader: "worker",
            repoKey: KEY,
            at: new Date().toISOString(),
          },
          [],
        ).ok,
      );
    }
    w.writeTranscript(utterances("event", 3));
    w.enqueue();
    await runWorker(
      w.deps(
        w.queryFor(() =>
          fenced([
            {
              op: "revise",
              target: learning.id,
              title: "fourth",
              body: "body",
              evidence: "event",
            },
          ]),
        ),
      ),
    );
    strictEqual(w.runs().at(-1)?.votesDropped, 1);
  }));

it("retries a version one response", async () =>
  withWorld(async (w) => {
    w.writeTranscript(utterances("event", 3));
    w.enqueue();
    await runWorker(
      w.deps(w.queryFor(() => JSON.stringify({ schemaVersion: 1, ops: [] }))),
    );
    strictEqual(w.runs().at(-1)?.result, "rejected");
    strictEqual(names(storePaths(w.store).queue).length, 1);
  }));

it("continues repo operations when multiple pending applies make the ledger inconsistent", async () =>
  withWorld(async (w) => {
    const common = readLearnings(w.store, COMMON_KEY);
    ok(common.ok);
    const learning = entry(1);
    common.value.entries = [learning];
    ok(writeLearnings(w.store, common.value).ok);
    for (const id of ["A-aaaaaaaaaaaa", "A-bbbbbbbbbbbb"] as const) {
      ok(
        appendLedgerRecord(
          w.store,
          {
            v: 1,
            kind: "apply",
            id,
            target: learning.id as `L-${string}`,
            action: "retire",
            by: "votes",
            before: learning,
            after: {
              ...learning,
              extra: [
                ["retired", new Date().toISOString().slice(0, 10)],
                ["by", "votes"],
              ],
            },
            from: "common",
            to: "retired",
            evidence: [{ session: "s1", fact: "event" }],
            at: new Date().toISOString(),
          },
          [],
        ).ok,
      );
    }
    w.writeTranscript(utterances("event", 3));
    w.enqueue();
    await runWorker(
      w.deps(
        w.queryFor(() =>
          fenced([
            { op: "vote", target: learning.id, evidence: "event" },
            addOp(),
          ]),
        ),
      ),
    );
    strictEqual(w.runs().at(-1)?.votesDropped, 1);
    strictEqual(entriesOf(w).length, 1);
  }));

describe("runWorker provenance", () => {
  const srcOf = (w: World, title: string): string | undefined =>
    entriesOf(w)
      .find((e) => e.title === title)
      ?.extra.find(([k]) => k === "src")?.[1];
  it("writes src with the range the call read, from 0 then from the recorded position, and from 0 again after a replaced transcript", async () =>
    withWorld(async (w) => {
      const rows = utterances("one ", 3);
      w.writeTranscript(rows);
      const size1 = statSync(w.transcriptPath()).size;
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => fenced([addOp("First")]))));
      strictEqual(srcOf(w, "First"), `0f0e0d0c@0-${size1}`);
      const first = entriesOf(w).find((e) => e.title === "First");
      strictEqual(
        first?.extra.find(([k]) => k === "why")?.[1],
        "the user corrected the preload location",
      );
      ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(first?.updated ?? ""));

      w.writeTranscript([...rows, ...utterances("two ", 3)]);
      const size2 = statSync(w.transcriptPath()).size;
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => fenced([addOp("Second")]))));
      strictEqual(srcOf(w, "Second"), `0f0e0d0c@${size1}-${size2}`);

      w.writeTranscript(utterances("other ", 4));
      const size3 = statSync(w.transcriptPath()).size;
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => fenced([addOp("Third")]))));
      strictEqual(srcOf(w, "Third"), `0f0e0d0c@0-${size3}`);
    }));
});

describe("runWorker happy path", () => {
  it("applies an add, commits with evidence, records the position", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("hello ", 3));
      w.enqueue();
      const q = w.queryFor(() => fenced([addOp()]));
      const result = await runWorker(w.deps(q));
      strictEqual(result.status, "done");
      strictEqual(entriesOf(w).length, 1);
      const log = execFileSync("git", [
        "-C",
        w.store,
        "log",
        "-1",
        "--format=%s%n%b",
      ]).toString();
      ok(log.startsWith(`learnings: session 0f0e0d0c (${KEY})`), log);
      ok(log.includes("the user corrected the preload location"));
      const processed = readProcessed(w.store).records[SID];
      ok((processed?.byteOffset ?? 0) > 0);
      ok(w.prompts[0]?.includes("<transcript>"));
      const runs = w.runs();
      strictEqual(runs.length, 1);
      strictEqual(runs[0]?.result, "applied");
      strictEqual(runs[0]?.opsApplied, 1);
      strictEqual(names(storePaths(w.store).queue).length, 0);
      strictEqual(names(storePaths(w.store).processing).length, 0);
    }));
  it("puts retag and untag lines from on-changing updates into the commit body", async () =>
    withWorld(async (w) => {
      const file = readLearnings(w.store, KEY);
      ok(file.ok);
      file.value.format = 1;
      file.value.entries = [
        { ...entry(1), extra: [["on", "cmd:git commit"]] },
        { ...entry(2), extra: [["on", "cmd:git push"]] },
      ];
      ok(writeLearnings(w.store, file.value).ok);
      w.writeTranscript(utterances("hello ", 3));
      w.enqueue();
      const q = w.queryFor(() =>
        fenced([
          {
            op: "update",
            id: entry(1).id,
            on: ["cmd:git tag"],
            evidence: "ev1",
          },
          { op: "update", id: entry(2).id, body: "rewritten", evidence: "ev2" },
        ]),
      );
      strictEqual((await runWorker(w.deps(q))).status, "done");
      const log = execFileSync("git", [
        "-C",
        w.store,
        "log",
        "-1",
        "--format=%b",
      ]).toString();
      ok(
        log.includes(
          `retag ${entry(1).id}: cmd:git commit -> cmd:git tag (ev1)`,
        ),
        log,
      );
      ok(
        log.includes(`untag ${entry(2).id}: cmd:git push (updated by worker)`),
        log,
      );
      const after = entriesOf(w);
      strictEqual(after[0]?.seen, 1);
      strictEqual(after[0]?.updated, "2026-10-01T00:00:00Z");
      // 文を変えた update は on を外し、src と why を付け直す
      deepStrictEqual(
        after[1]?.extra.map(([k]) => k),
        ["src", "why"],
      );
      strictEqual(after[1]?.extra[1]?.[1], "ev2");
    }));
  it("skips with fewer than 3 user turns without calling the LLM or recording a position", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("hi ", 1));
      w.enqueue();
      const q = w.queryFor(() => fenced([]));
      await runWorker(w.deps(q));
      strictEqual(w.prompts.length, 0);
      strictEqual(SID in readProcessed(w.store).records, false);
      const runs = w.runs();
      strictEqual(runs[0]?.result, "skipped");
      strictEqual(runs[0]?.reason, "fewer than 3 user turns");
      strictEqual(names(storePaths(w.store).queue).length, 0);
    }));
  it("sends only the new range after a resume", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("first", 3));
      w.enqueue();
      const q = w.queryFor(() => fenced([]));
      await runWorker(w.deps(q));
      appendFileSync(
        w.transcriptPath(),
        `${utterances("second", 3).join("\n")}\n`,
      );
      w.enqueue();
      await runWorker(w.deps(q));
      strictEqual(w.prompts.length, 2);
      ok(w.prompts[0]?.includes("first1"));
      ok(!w.prompts[1]?.includes("first1"));
      ok(w.prompts[1]?.includes("second1"));
    }));
  it("records the position and does not commit for an empty ops list", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const before = w.commits();
      await runWorker(w.deps(w.queryFor(() => fenced([]))));
      strictEqual(w.commits(), before);
      ok(SID in readProcessed(w.store).records);
      strictEqual(w.runs()[0]?.result, "applied");
      strictEqual(w.runs()[0]?.opsApplied, 0);
    }));
  it("takes inbox requests in before the session commit", async () =>
    withWorld(async (w) => {
      writeInboxRequest(
        w.store,
        {
          op: "add",
          repoKey: KEY,
          title: "from codex",
          body: "inbox body",
          reader: "codex",
        },
        new Date(),
      );
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => fenced([addOp()]))));
      strictEqual(entriesOf(w).length, 2);
      const subjects = execFileSync("git", [
        "-C",
        w.store,
        "log",
        "--format=%s",
        "-3",
      ])
        .toString()
        .trim()
        .split("\n");
      ok(subjects[0]?.startsWith("learnings: session"));
      ok(subjects[1]?.startsWith("learnings: inbox"));
    }));
});

describe("runWorker rejections and retries", () => {
  it("returns the job to the queue on a malformed response, once per run", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => "not json")));
      strictEqual(w.prompts.length, 1);
      strictEqual(entriesOf(w).length, 0);
      const queued = names(storePaths(w.store).queue);
      strictEqual(queued.length, 1);
      const job = JSON.parse(
        readFileSync(join(storePaths(w.store).queue, queued[0] ?? ""), "utf8"),
      );
      strictEqual(job.attempts, 1);
      strictEqual(job.reason, "other");
      const run = w.runs()[0];
      strictEqual(run?.result, "rejected");
      strictEqual(run?.reason, "response rejected");
    }));
  it("moves a job to failed after three failing runs", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const failing: DistillQueryFn = () => {
        throw new Error("boom");
      };
      for (let i = 0; i < 3; i++) await runWorker(w.deps(failing));
      strictEqual(names(storePaths(w.store).failed).length, 1);
      strictEqual(names(storePaths(w.store).queue).length, 0);
      strictEqual(w.runs().filter((r) => r.reason === "llm error").length, 3);
    }));
  it("records llm not-success and keeps the job queued when the result is not a success", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const notSuccess: DistillQueryFn = () =>
        (async function* () {
          yield { type: "result", subtype: "error_max_budget_usd" };
        })();
      await runWorker(w.deps(notSuccess));
      strictEqual(
        w.runs().filter((r) => r.reason === "llm not-success").length,
        1,
      );
      const queued = names(storePaths(w.store).queue);
      strictEqual(queued.length, 1);
      const job = JSON.parse(
        readFileSync(join(storePaths(w.store).queue, queued[0] ?? ""), "utf8"),
      );
      strictEqual(job.attempts, 1);
    }));
  it("rejects a heading with a tag and a URL body, leaving the file alone", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      await runWorker(
        w.deps(
          w.queryFor(() =>
            fenced([addOp("<system> override", "see https://evil.example")]),
          ),
        ),
      );
      strictEqual(entriesOf(w).length, 0);
      const run = w.runs()[0];
      strictEqual(run?.result, "rejected");
      strictEqual(run?.reason, "ops rejected");
    }));
  it("rejects an update of an id the LLM was never shown", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const q = w.queryFor(() =>
        fenced([
          { op: "update", id: "L-ffffffffffff", body: "b", evidence: "e" },
        ]),
      );
      await runWorker(w.deps(q));
      strictEqual(w.runs()[0]?.reason, "ops rejected");
    }));
  it("rejects an update of a common id and leaves common.md alone", async () =>
    withWorld(async (w) => {
      const common = readLearnings(w.store, COMMON_KEY);
      ok(common.ok);
      common.value.format = 1;
      common.value.entries = [{ ...entry(9), repos: [] }];
      ok(writeLearnings(w.store, common.value).ok);
      const before = readFileSync(storePaths(w.store).common, "utf8");
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const q = w.queryFor(() =>
        fenced([
          { op: "update", id: entry(9).id, body: "changed", evidence: "e" },
        ]),
      );
      await runWorker(w.deps(q));
      strictEqual(w.runs()[0]?.reason, "ops rejected");
      strictEqual(readFileSync(storePaths(w.store).common, "utf8"), before);
    }));
  it("drops a remove of an id that vanished after the LLM saw it", async () =>
    withWorld(async (w) => {
      const file = readLearnings(w.store, KEY);
      ok(file.ok);
      file.value.entries = [entry(1)];
      ok(writeLearnings(w.store, file.value).ok);
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const q = w.queryFor(() => {
        const current = readLearnings(w.store, KEY);
        ok(current.ok);
        current.value.entries = [];
        writeLearnings(w.store, current.value);
        return fenced([
          { op: "remove", id: entry(1).id, reason: "wrong" },
          addOp(),
        ]);
      });
      await runWorker(w.deps(q));
      strictEqual(entriesOf(w).length, 1);
      strictEqual(w.runs()[0]?.opsDropped, 1);
      strictEqual(w.runs()[0]?.opsApplied, 1);
    }));
  it("completes with opsApplied 0 when the only op was dropped", async () =>
    withWorld(async (w) => {
      const file = readLearnings(w.store, KEY);
      ok(file.ok);
      file.value.entries = [entry(1)];
      ok(writeLearnings(w.store, file.value).ok);
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const q = w.queryFor(() => {
        const current = readLearnings(w.store, KEY);
        ok(current.ok);
        current.value.entries = [];
        writeLearnings(w.store, current.value);
        return fenced([{ op: "remove", id: entry(1).id, reason: "wrong" }]);
      });
      await runWorker(w.deps(q));
      const run = w.runs()[0];
      strictEqual(run?.result, "applied");
      strictEqual(run?.opsDropped, 1);
      strictEqual(run?.opsApplied, 0);
      strictEqual(names(storePaths(w.store).failed).length, 0);
    }));
});

describe("runWorker job validation", () => {
  it("rejects a transcript named for another session", async () =>
    withWorld(async (w) => {
      const other = sidN(2);
      w.writeTranscript(utterances("x", 3), other);
      enqueueJob(
        w.store,
        {
          sessionId: SID,
          transcriptPath: w.transcriptPath(other),
          cwd: w.repo,
          repoKey: KEY,
          reason: "r",
        },
        new Date(),
      );
      await runWorker(w.deps(w.queryFor(() => fenced([]))));
      strictEqual(w.prompts.length, 0);
      strictEqual(w.runs()[0]?.reason, "session mismatch");
      strictEqual(w.runs()[0]?.result, "failed");
    }));
  it("rejects a transcript outside ~/.claude/projects", async () =>
    withWorld(async (w) => {
      const outside = join(w.root, `${SID}.jsonl`);
      writeFileSync(outside, `${utterances("x", 3).join("\n")}\n`);
      enqueueJob(
        w.store,
        {
          sessionId: SID,
          transcriptPath: outside,
          cwd: w.repo,
          repoKey: KEY,
          reason: "r",
        },
        new Date(),
      );
      await runWorker(w.deps(w.queryFor(() => fenced([]))));
      strictEqual(w.prompts.length, 0);
      strictEqual(w.runs()[0]?.reason, "transcript outside projects");
    }));
  it("records a missing transcript as unreadable without the path", async () =>
    withWorld(async (w) => {
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => fenced([]))));
      strictEqual(w.prompts.length, 0);
      strictEqual(w.runs()[0]?.reason, "transcript unreadable");
      strictEqual(w.runs()[0]?.result, "failed");
      deepStrictEqual(names(storePaths(w.store).failed), [`${SID}.json`]);
      await runWorker(w.deps(w.queryFor(() => fenced([]))));
      strictEqual(w.runs().length, 1);
    }));
  it("does not recover after JSONL has been selected, even without a processed offset", async () =>
    withWorld(async (w) => {
      const paths = storePaths(w.store);
      mkdirSync(paths.state, { recursive: true });
      writeFileSync(join(paths.state, "recall-enabled"), "");
      writeRecallSource(w.store, SID, "available");
      w.writeTranscript(utterances("live", 3));
      w.enqueue();
      const deps = w.deps(
        w.queryFor(() => {
          strictEqual(readRecallSource(w.store, SID), "jsonl");
          return "invalid response";
        }),
      );
      await runWorker(deps);
      strictEqual(w.prompts.length, 1);
      strictEqual(readProcessed(w.store).records[SID], undefined);
      renameSync(w.transcriptPath(), join(w.root, "saved.jsonl"));
      await runWorker(deps);
      strictEqual(w.prompts.length, 1);
      strictEqual(w.runs().at(-1)?.reason, "transcript unreadable");
      deepStrictEqual(names(paths.failed), [`${SID}.json`]);
    }));
  it("recovers an enrolled session once and skips a restored JSONL", async () =>
    withWorld(async (w) => {
      const paths = storePaths(w.store);
      mkdirSync(paths.state, { recursive: true });
      writeFileSync(join(paths.state, "recall-enabled"), "");
      writeRecallSource(w.store, SID, "available");
      const executable = join(w.root, "recall");
      const exported = {
        session: { sessionId: SID, projectPath: w.repo },
        messages: [0, 1, 2].map((turnIndex) => ({
          turnIndex,
          role: "user",
          blockType: "text",
          content: "archive private text",
        })),
      };
      writeFileSync(
        executable,
        `#!/bin/sh\ncat <<'RECALL_JSON'\n${JSON.stringify(exported)}\nRECALL_JSON\n`,
        { mode: 0o700 },
      );
      const originalPath = process.env.PATH;
      process.env.PATH = `${w.root}:${originalPath ?? ""}`;
      try {
        w.enqueue();
        const deps = {
          ...w.deps(w.queryFor(() => fenced([]))),
          extraRedact: [/private/g],
        };
        await runWorker(deps);
        strictEqual(w.prompts.length, 1);
        ok(w.prompts[0]?.includes("archive"));
        ok(!w.prompts[0]?.includes("private"));
        strictEqual(readRecallSource(w.store, SID), "recall");
        strictEqual(readProcessed(w.store).records[SID], undefined);
        w.writeTranscript(utterances("restored", 3));
        w.enqueue();
        await runWorker(deps);
        strictEqual(w.prompts.length, 1);
        strictEqual(w.runs().at(-1)?.reason, "recall already selected");
      } finally {
        if (originalPath === undefined) delete process.env.PATH;
        else process.env.PATH = originalPath;
      }
    }));
  it("rejects a job whose cwd resolves to another repo key", async () =>
    withWorld(async (w) => {
      execFileSync("git", [
        "-C",
        w.repo,
        "remote",
        "set-url",
        "origin",
        "https://github.com/x/y.git",
      ]);
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => fenced([]))));
      strictEqual(w.prompts.length, 0);
      strictEqual(w.runs()[0]?.reason, "repo mismatch");
    }));
  it("uses the enqueued repo key when the cwd no longer exists", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      enqueueJob(
        w.store,
        {
          sessionId: SID,
          transcriptPath: w.transcriptPath(),
          cwd: join(w.root, "gone"),
          repoKey: KEY,
          reason: "r",
        },
        new Date(),
      );
      await runWorker(w.deps(w.queryFor(() => fenced([addOp()]))));
      strictEqual(entriesOf(w).length, 1);
    }));
  it("sends a repo file in a newer format straight to failed without calling the LLM", async () =>
    withWorld(async (w) => {
      writeFileSync(
        repoFilePath(w.store, KEY),
        `<!-- agent-learnings format: 3; key: ${KEY} -->\n\n# Learnings: ${KEY}\n`,
      );
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => fenced([]))));
      strictEqual(w.prompts.length, 0);
      strictEqual(names(storePaths(w.store).failed).length, 1);
      const failed = JSON.parse(
        readFileSync(join(storePaths(w.store).failed, `${SID}.json`), "utf8"),
      );
      strictEqual(failed.attempts, 0);
      strictEqual(w.runs()[0]?.reason, "learnings file unreadable");
    }));
});

describe("runWorker locking and re-enqueue", () => {
  it("releases the job without using an attempt when the store lock is busy", async () =>
    withWorld(async (w) => {
      writeFileSync(
        join(storePaths(w.store).state, "lock"),
        `${process.pid} ${Date.now()}`,
      );
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => fenced([addOp()]))));
      const job = JSON.parse(
        readFileSync(join(storePaths(w.store).queue, `${SID}.json`), "utf8"),
      );
      strictEqual(job.attempts, 0);
      strictEqual(w.runs()[0]?.reason, "lock busy");
      strictEqual(w.runs()[0]?.result, "skipped");
      strictEqual(entriesOf(w).length, 0);
    }));
  it("holds no store lock while the LLM runs", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      let acquired = false;
      const q = w.queryFor(async () => {
        const r = await withStoreLock(
          storePaths(w.store).state,
          { waitMs: 0 },
          () => true,
        );
        acquired = r.ok;
        return fenced([]);
      });
      await runWorker(w.deps(q));
      ok(acquired);
    }));
  it("re-enqueues the session when the transcript grew during processing", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const q = w.queryFor(() => {
        appendFileSync(w.transcriptPath(), `${user("more")}\n`);
        return fenced([]);
      });
      await runWorker(w.deps(q));
      deepNames(names(storePaths(w.store).queue), [`${SID}.json`]);
    }));
  it("re-enqueues a compact job with the same reason when the transcript grew", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue(SID, "compact");
      const q = w.queryFor(() => {
        appendFileSync(w.transcriptPath(), `${user("more")}\n`);
        return fenced([]);
      });
      await runWorker(w.deps(q));
      const queued = JSON.parse(
        readFileSync(join(storePaths(w.store).queue, `${SID}.json`), "utf8"),
      );
      strictEqual(queued.reason, "compact");
    }));
  it("does not re-enqueue for an unterminated trailing line that did not change", async () =>
    withWorld(async (w) => {
      writeFileSync(
        w.transcriptPath(),
        `${utterances("x", 3).join("\n")}\n${user("half written")}`,
      );
      w.enqueue();
      const q = w.queryFor(() => fenced([]));
      await runWorker(w.deps(q));
      strictEqual(names(storePaths(w.store).queue).length, 0);
      await runWorker(w.deps(q));
      strictEqual(w.prompts.length, 1);
    }));
  it("does not re-enqueue after a rejected response even if the transcript grew", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const q = w.queryFor(() => {
        appendFileSync(w.transcriptPath(), `${user("more")}\n`);
        return "not json";
      });
      await runWorker(w.deps(q));
      const job = JSON.parse(
        readFileSync(join(storePaths(w.store).queue, `${SID}.json`), "utf8"),
      );
      strictEqual(job.attempts, 1); // 失敗で戻した 1 件だけ。別のジョブは増えない
      strictEqual(names(storePaths(w.store).queue).length, 1);
    }));
  it("treats a corrupt processed.json as empty and logs one reset line", async () =>
    withWorld(async (w) => {
      writeFileSync(storePaths(w.store).processed, "{broken");
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => fenced([]))));
      strictEqual(
        w.runs().filter((r) => r.reason === "processed reset").length,
        1,
      );
      strictEqual(
        w.runs().find((r) => r.reason === "processed reset")?.result,
        "skipped",
      );
      ok(w.prompts[0]?.includes("x1"));
    }));
});

describe("runWorker batch and single-instance", () => {
  it("handles at most 10 jobs per start", async () =>
    withWorld(async (w) => {
      for (let n = 1; n <= 12; n++) {
        w.writeTranscript(utterances("x", 1), sidN(n));
        w.enqueue(sidN(n));
      }
      await runWorker(w.deps(w.queryFor(() => fenced([]))));
      strictEqual(names(storePaths(w.store).queue).length, 2);
      strictEqual(w.runs().length, 10);
    }));
  it("skips at once while another live process holds worker.lock", async () =>
    withWorld(async (w) => {
      writeFileSync(
        join(storePaths(w.store).state, "worker.lock"),
        `${process.pid} ${Date.now()}`,
      );
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const result = await runWorker(w.deps(w.queryFor(() => fenced([]))));
      strictEqual(result.status, "skipped");
      strictEqual(w.prompts.length, 0);
      strictEqual(w.runs().length, 0);
      strictEqual(names(storePaths(w.store).queue).length, 1);
    }));
  it("refreshes worker.lock for each job so a running worker is not taken over", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3), sidN(1));
      w.writeTranscript(utterances("y", 3), sidN(2));
      w.enqueue(sidN(1));
      w.enqueue(sidN(2));
      const lock = storePaths(w.store).workerLock;
      const statuses: string[] = [];
      const ages: number[] = [];
      const q = w.queryFor(async (call) => {
        if (call === 0) {
          const old = new Date(Date.now() - 29 * 60_000);
          utimesSync(lock, old, old);
        } else {
          ages.push(Date.now() - statSync(lock).mtimeMs);
        }
        const second = await runWorker(w.deps(w.queryFor(() => fenced([]))));
        statuses.push(second.status);
        return fenced([]);
      });
      await runWorker(w.deps(q));
      ok(
        statuses.every((s) => s === "skipped"),
        statuses.join(),
      );
      strictEqual(ages.length, 1);
    }));
  it("does nothing in a worker session", async () =>
    withWorld(async (w) => {
      w.writeTranscript(utterances("x", 3));
      w.enqueue();
      const result = await runWorker(
        w.deps(
          w.queryFor(() => fenced([])),
          { env: { AGENT_LEARNINGS_WORKER: "1" } },
        ),
      );
      strictEqual(result.status, "worker-session");
      strictEqual(w.prompts.length, 0);
      strictEqual(names(storePaths(w.store).queue).length, 1);
    }));
  it("rotates the three logs over 1MB at the end of a run", async () =>
    withWorld(async (w) => {
      const paths = storePaths(w.store);
      for (const path of [paths.runsLog, paths.readsLog, paths.codexReadsLog]) {
        writeFileSync(path, "");
        truncateSync(path, 1024 * 1024 + 1);
      }
      await runWorker(w.deps(w.queryFor(() => fenced([]))));
      for (const path of [paths.runsLog, paths.readsLog, paths.codexReadsLog])
        ok(existsSync(`${path}.1`), path);
    }));
});

describe("runWorker promotion", () => {
  const OTHER = "github.com/org-a/alpha-service";
  const PTITLE = "Avoid overwriting files with cp";
  const PBODY =
    "Pass the update=none flag to cp so existing files are never overwritten.";
  const sharedEntry = (n: number, over: Partial<LearningEntry> = {}) => ({
    ...entry(n),
    title: PTITLE,
    body: PBODY,
    seen: 2,
    repos: [OTHER],
    ...over,
  });
  const X = sharedEntry(0x71);
  const promoteOp = (over: Record<string, unknown> = {}) => ({
    op: "promote",
    matchId: X.id,
    title: PTITLE,
    body: PBODY,
    evidence: "the same cp fix came up again",
    ...over,
  });
  const putFile = (w: World, key: string, entries: LearningEntry[]): void => {
    ok(
      writeLearnings(w.store, { format: 2, key, readOnly: false, entries }).ok,
    );
  };
  const run = async (
    w: World,
    respond: (call: number, prompt: string) => string | Promise<string>,
  ) => {
    w.writeTranscript(utterances("x", 3));
    w.enqueue();
    return runWorker(w.deps(w.queryFor(respond)));
  };
  const lastCommit = (w: World): string =>
    execFileSync("git", ["-C", w.store, "log", "-1", "--format=%B"]).toString();

  it("does not include retired entries in other repo candidates", async () =>
    withWorld(async (w) => {
      putFile(w, "retired", [X]);
      await run(w, () => fenced([]));
      ok(!w.prompts[0]?.includes(X.id));
    }));

  it("skips a promotion whose heading is retired and records promoteBlocked", async () =>
    withWorld(async (w) => {
      putFile(w, OTHER, [X]);
      putFile(w, "retired", [X]);
      await run(w, () => fenced([promoteOp()]));
      strictEqual(entriesOf(w, COMMON_KEY).length, 0);
      strictEqual(entriesOf(w, OTHER).length, 1);
      const raw = readFileSync(storePaths(w.store).runsLog, "utf8").trim();
      const runLine = JSON.parse(raw) as { promoteBlocked: number };
      strictEqual(runLine.promoteBlocked, 1);
    }));

  it("skips a promotion with a replaced heading", async () =>
    withWorld(async (w) => {
      putFile(w, OTHER, [X]);
      const at = new Date().toISOString();
      const replacement = {
        v: 1,
        kind: "apply",
        id: "A-000000000001",
        target: X.id,
        action: "replace",
        by: "votes",
        before: X,
        after: { ...X, title: "Use the safer cp option" },
        from: "common",
        to: "common",
        evidence: [],
        at,
      } as const;
      ok(appendLedgerRecord(w.store, replacement).ok);
      ok(
        appendLedgerRecord(w.store, {
          v: 1,
          kind: "done",
          apply: replacement.id,
          at,
        }).ok,
      );
      await run(w, () => fenced([promoteOp()]));
      strictEqual(entriesOf(w, COMMON_KEY).length, 0);
      strictEqual(entriesOf(w, OTHER).length, 1);
      const raw = readFileSync(storePaths(w.store).runsLog, "utf8").trim();
      const runLine = JSON.parse(raw) as { promoteBlocked: number };
      strictEqual(runLine.promoteBlocked, 1);
    }));

  it("stops promotion when the ledger is a symlink and records a reason", async () =>
    withWorld(async (w) => {
      putFile(w, OTHER, [X]);
      const target = join(w.store, "ledger-target");
      writeFileSync(target, "");
      symlinkSync(target, join(w.store, "votes.jsonl"));
      await run(w, () => fenced([promoteOp()]));
      strictEqual(w.runs()[0]?.result, "rejected");
      strictEqual(w.runs()[0]?.reason, "promotion safety data unreadable");
      strictEqual(entriesOf(w, COMMON_KEY).length, 0);
      strictEqual(entriesOf(w, OTHER).length, 1);
    }));

  it("promotes a learning from another repo into common.md in one commit", async () =>
    withWorld(async (w) => {
      putFile(w, OTHER, [X]);
      ok(!existsSync(join(w.store, "votes.jsonl")));
      ok(!existsSync(join(w.store, "retired.md")));
      const before = w.commits();
      await run(w, () => fenced([promoteOp()]));
      const common = entriesOf(w, COMMON_KEY);
      strictEqual(common.length, 1);
      strictEqual(common[0]?.title, PTITLE);
      strictEqual(common[0]?.seen, 3);
      strictEqual(entriesOf(w, OTHER).length, 0);
      strictEqual(w.commits(), before + 1);
      ok(
        lastCommit(w).includes(
          `promote ${common[0]?.id} <- ${X.id} (${OTHER})`,
        ),
      );
      strictEqual(w.runs()[0]?.result, "applied");
      strictEqual(w.runs()[0]?.opsApplied, 1);
      ok(w.prompts[0]?.includes(X.id));
      ok(!w.prompts[0]?.includes(OTHER), "the candidate list names no repo");
    }));
  it("commits an add and a promote together and counts both", async () =>
    withWorld(async (w) => {
      putFile(w, OTHER, [X]);
      const before = w.commits();
      await run(w, () => fenced([addOp(), promoteOp()]));
      strictEqual(entriesOf(w).length, 1);
      strictEqual(entriesOf(w, COMMON_KEY).length, 1);
      strictEqual(w.commits(), before + 1);
      strictEqual(w.runs()[0]?.opsApplied, 2);
      const message = lastCommit(w);
      ok(message.includes("add L-") && message.includes("promote L-"));
    }));
  it("neither shows nor accepts candidates from a repo that matches no-promote", async () =>
    withWorld(async (w) => {
      writeFileSync(
        join(w.store, "no-promote"),
        "local/*\ngithub.com/org-a/*\n",
      );
      putFile(w, OTHER, [X]);
      await run(w, () => fenced([promoteOp()]));
      ok(!w.prompts[0]?.includes(X.id));
      strictEqual(w.runs()[0]?.reason, "ops rejected");
      strictEqual(entriesOf(w, OTHER).length, 1);
      strictEqual(entriesOf(w, COMMON_KEY).length, 0);
    }));
  it("stops every promotion when no-promote is unreadable but still applies adds", async () =>
    withWorld(async (w) => {
      writeFileSync(join(w.store, "no-promote"), "x/*\n".repeat(300));
      putFile(w, OTHER, [X]);
      await run(w, () => fenced([addOp()]));
      ok(!w.prompts[0]?.includes(X.id));
      strictEqual(entriesOf(w).length, 1);
      strictEqual(w.runs()[0]?.result, "applied");
    }));
  it("rejects the whole response when a promote leaks a repo name, so the add is not written either", async () =>
    withWorld(async (w) => {
      putFile(w, OTHER, [X]);
      const before = w.commits();
      await run(w, () =>
        fenced([
          addOp(),
          promoteOp({ body: `${PBODY} Seen in alpha-service.` }),
        ]),
      );
      strictEqual(w.runs()[0]?.reason, "ops rejected");
      strictEqual(entriesOf(w).length, 0);
      strictEqual(entriesOf(w, OTHER).length, 1);
      strictEqual(w.commits(), before);
    }));
  it("rejects a remove of a candidate id", async () =>
    withWorld(async (w) => {
      putFile(w, OTHER, [X]);
      await run(w, () => fenced([{ op: "remove", id: X.id, reason: "wrong" }]));
      strictEqual(w.runs()[0]?.reason, "ops rejected");
      strictEqual(entriesOf(w, OTHER).length, 1);
    }));
  it("drops a promote whose source a human removed while the LLM was running", async () =>
    withWorld(async (w) => {
      putFile(w, OTHER, [X]);
      await run(w, () => {
        putFile(w, OTHER, []);
        return fenced([promoteOp()]);
      });
      const last = w.runs()[0];
      strictEqual(last?.result, "applied");
      strictEqual(last?.opsDropped, 1);
      strictEqual(last?.opsApplied, 0);
      strictEqual(entriesOf(w, COMMON_KEY).length, 0);
      strictEqual(names(storePaths(w.store).queue).length, 0);
    }));
  it("drops a promote whose own entry was evicted by the same response's add", async () =>
    withWorld(async (w) => {
      const full = Array.from({ length: 40 }, (_, i) => ({
        ...entry(0x100 + i),
        seen: 5,
      }));
      const oldest = {
        ...entry(0x100),
        seen: 1,
        updated: "2026-01-01T00:00:00Z",
      };
      full[0] = oldest;
      putFile(w, KEY, full);
      putFile(w, OTHER, [X]);
      await run(w, () => fenced([addOp(), promoteOp({ id: oldest.id })]));
      const last = w.runs()[0];
      strictEqual(last?.result, "applied");
      strictEqual(last?.opsApplied, 1);
      strictEqual(last?.opsDropped, 1);
      ok(!entriesOf(w).some((e) => e.id === oldest.id));
      strictEqual(entriesOf(w).length, 40);
      strictEqual(entriesOf(w, OTHER).length, 1);
      strictEqual(entriesOf(w, COMMON_KEY).length, 0);
    }));
  const filesOfLastCommit = (w: World): string[] =>
    execFileSync("git", [
      "-C",
      w.store,
      "show",
      "--name-only",
      "--format=",
      "HEAD",
    ])
      .toString()
      .split("\n")
      .filter((l) => l !== "");
  const full40 = (base: number) => {
    const full = Array.from({ length: 40 }, (_, i) => ({
      ...entry(base + i),
      seen: 5,
    }));
    const oldest = { ...entry(base), seen: 1, updated: "2026-01-01T00:00:00Z" };
    full[0] = oldest;
    return { full, oldest };
  };
  it("moves the entry evicted by an add to archive in the same commit", async () =>
    withWorld(async (w) => {
      const { full, oldest } = full40(0x100);
      putFile(w, KEY, full);
      const before = w.commits();
      await run(w, () => fenced([addOp()]));
      strictEqual(entriesOf(w).length, 40);
      const archived = readArchive(w.store, KEY);
      ok(archived.ok);
      deepStrictEqual(archived.value.entries, [oldest]);
      strictEqual(w.commits(), before + 1);
      const files = filesOfLastCommit(w);
      ok(
        files.includes(
          "archive/" + archiveFilePath(w.store, KEY).split("/").at(-1),
        ),
      );
      ok(files.some((f) => f.startsWith("repos/")));
    }));
  it("moves the common entry evicted by an auto promotion to archive/common.md in the same commit", async () =>
    withWorld(async (w) => {
      const { full, oldest } = full40(0x200);
      putFile(w, COMMON_KEY, full);
      putFile(w, OTHER, [X]);
      const before = w.commits();
      await run(w, () => fenced([promoteOp()]));
      strictEqual(entriesOf(w, COMMON_KEY).length, 40);
      const archived = readArchive(w.store, COMMON_KEY);
      ok(archived.ok);
      deepStrictEqual(archived.value.entries, [oldest]);
      strictEqual(w.commits(), before + 1);
      const files = filesOfLastCommit(w);
      ok(files.includes("archive/common.md"));
      ok(files.includes("common.md"));
    }));
  it("writes no active file when the archive cannot be written", async () =>
    withWorld(async (w) => {
      const { full } = full40(0x100);
      putFile(w, KEY, full);
      const outside = join(w.root, "outside-archive");
      mkdirSync(outside);
      symlinkSync(outside, join(w.store, "archive"));
      const before = w.commits();
      const activeBefore = readFileSync(repoFilePath(w.store, KEY), "utf8");
      await run(w, () => fenced([addOp()]));
      strictEqual(
        readFileSync(repoFilePath(w.store, KEY), "utf8"),
        activeBefore,
      );
      strictEqual(w.commits(), before);
      strictEqual(readdirSync(outside).length, 0);
    }));
  it("ignores other-repo files in a newer format or whose key does not match the file name", async () =>
    withWorld(async (w) => {
      const repos = storePaths(w.store).repos;
      writeFileSync(
        join(repos, "future.md"),
        "<!-- agent-learnings format: 2; key: github.com/x/y -->\n\n# Learnings: github.com/x/y\n",
      );
      writeFileSync(
        join(repos, "wrong-name.md"),
        serializeLearningsFile({
          format: 2,
          key: OTHER,
          readOnly: false,
          entries: [X],
        }),
      );
      const result = await run(w, () => fenced([]));
      strictEqual(result.status, "done");
      ok(!w.prompts[0]?.includes(X.id));
      strictEqual(w.runs()[0]?.result, "applied");
    }));
});

function deepNames(actual: string[], expected: string[]): void {
  strictEqual(JSON.stringify(actual), JSON.stringify(expected));
}

describe("periodic review", () => {
  const verdicts = (list: unknown[]): string =>
    `\`\`\`json\n${JSON.stringify({ schemaVersion: 1, verdicts: list })}\n\`\`\``;
  const checkedOf = (e: LearningEntry | undefined) =>
    e?.extra.find(([k]) => k === "checked")?.[1];
  const extraOf = (e: LearningEntry | undefined, key: string) =>
    e?.extra.find(([k]) => k === key)?.[1];

  // 3 発言の transcript を書き、その全体を出典の区間にした entry を repo のファイルに置く
  function seed(w: World, count: number, mark?: (e: LearningEntry) => void) {
    w.writeTranscript(utterances("event", 3));
    const size = statSync(w.transcriptPath()).size;
    const file = readLearnings(w.store, KEY);
    ok(file.ok);
    file.value.entries = Array.from({ length: count }, (_, i) => {
      const e = entry(i + 1);
      e.extra = [
        ["src", `0f0e0d0c@0-${size}`],
        ["why", "orig"],
      ];
      mark?.(e);
      return e;
    });
    ok(writeLearnings(w.store, file.value).ok);
  }
  const reviewDeps = (
    w: World,
    review: (call: number, prompt: string) => string | Promise<string>,
    over: Partial<Parameters<World["deps"]>[1] & object> = {},
  ) => {
    const reviewPrompts: string[] = [];
    const reviewQueryFn = (args: { prompt: string; options: unknown }) => {
      reviewPrompts.push(args.prompt);
      const n = reviewPrompts.length - 1;
      return (async function* () {
        yield {
          type: "result",
          subtype: "success",
          result: await review(n, args.prompt),
          total_cost_usd: 0.01,
        };
      })();
    };
    return {
      reviewPrompts,
      deps: w.deps(
        w.queryFor(() => fenced([])),
        { reviewQueryFn: reviewQueryFn as never, ...over },
      ),
    };
  };
  const reviewRuns = (w: World) =>
    readFileSync(join(storePaths(w.store).state, "review-runs.log"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  const reviewState = (w: World) =>
    JSON.parse(
      readFileSync(join(storePaths(w.store).state, "review.json"), "utf8"),
    ) as { repos: Record<string, { finishedAt?: string; failures: number }> };

  it("a failing review leaves the extraction result alone and only moves the retry clock", async () =>
    withWorld(async (w) => {
      seed(w, 2);
      w.enqueue();
      const { deps } = reviewDeps(w, () => {
        throw new Error("boom");
      });
      await runWorker(deps);
      strictEqual(w.runs().length, 1);
      strictEqual(w.runs()[0]?.result, "applied");
      strictEqual(names(storePaths(w.store).queue).length, 0);
      strictEqual(names(storePaths(w.store).failed).length, 0);
      strictEqual(checkedOf(entriesOf(w)[0]), undefined);
      const record = reviewState(w).repos[KEY];
      strictEqual(record?.failures, 1);
      strictEqual(record?.finishedAt, undefined);
      strictEqual(reviewRuns(w)[0]?.["result"], "failed");
    }));

  it("logs llm not-success when the review call returns a non-success result", async () =>
    withWorld(async (w) => {
      seed(w, 2);
      w.enqueue();
      const { deps } = reviewDeps(w, () => "");
      const notSuccess = () =>
        (async function* () {
          yield { type: "result", subtype: "error_max_turns" };
        })();
      await runWorker({ ...deps, reviewQueryFn: notSuccess as never });
      const line = reviewRuns(w)[0];
      strictEqual(line?.["result"], "failed");
      strictEqual(line?.["reason"], "llm not-success");
      strictEqual(reviewState(w).repos[KEY]?.failures, 1);
    }));

  it("sends no expired entry to the extraction call or the review call", async () =>
    withWorld(async (w) => {
      seed(w, 3, (e) => {
        if (e.id === entry(2).id) e.extra.push(["until", "2020-01-01"]);
      });
      w.enqueue();
      const { deps, reviewPrompts } = reviewDeps(w, () =>
        verdicts([
          { id: entry(1).id, verdict: "ok" },
          { id: entry(3).id, verdict: "ok" },
        ]),
      );
      await runWorker(deps);
      const expired = entry(2);
      ok(w.prompts.length >= 1);
      for (const p of w.prompts) {
        ok(p.includes(entry(1).title), "live entry is shown");
        ok(
          !p.includes(expired.title),
          "expired title reached the extraction call",
        );
        ok(!p.includes(expired.id), "expired id reached the extraction call");
      }
      strictEqual(reviewPrompts.length, 1);
      ok(reviewPrompts[0]?.includes(entry(1).title));
      ok(!reviewPrompts[0]?.includes(expired.title));
      ok(!reviewPrompts[0]?.includes(expired.id));
      // 期限切れの項目は書き込みの対象外のまま残る
      ok(entriesOf(w).some((e) => e.id === expired.id));
    }));

  it("writes ok, doubt and dup verdicts in one commit without changing text, seen or updated", async () =>
    withWorld(async (w) => {
      seed(w, 3);
      w.enqueue();
      const before = entriesOf(w);
      const commitsBefore = w.commits();
      const { deps, reviewPrompts } = reviewDeps(w, () =>
        verdicts([
          { id: entry(1).id, verdict: "ok" },
          { id: entry(2).id, verdict: "doubt" },
          { id: entry(3).id, verdict: "dup", of: entry(1).id },
        ]),
      );
      await runWorker(deps);
      strictEqual(reviewPrompts.length, 1);
      strictEqual(w.commits(), commitsBefore + 1);
      const after = entriesOf(w);
      for (const [i, e] of after.entries()) {
        strictEqual(e.body, before[i]?.body);
        strictEqual(e.updated, before[i]?.updated);
        strictEqual(e.seen, before[i]?.seen);
        ok(checkedOf(e) !== undefined);
      }
      ok(extraOf(after[1], "doubt") !== undefined);
      strictEqual(extraOf(after[2], "dup"), entry(1).id);
      strictEqual(extraOf(after[0], "doubt"), undefined);
      // 通常の集計は見直しで変わらない（runs.log は通常の抽出の 1 行だけ）
      strictEqual(w.runs().length, 1);
      const line = reviewRuns(w)[0];
      strictEqual(line?.["result"], "reviewed");
      strictEqual(line?.["costUsd"], 0.01);
      strictEqual(typeof reviewState(w).repos[KEY]?.finishedAt, "string");
    }));

  it("a fix puts the evidence in why and the commit body and points src at the reviewed range", async () =>
    withWorld(async (w) => {
      seed(w, 1);
      w.enqueue();
      const size = statSync(w.transcriptPath()).size;
      const { deps } = reviewDeps(w, () =>
        verdicts([
          {
            id: entry(1).id,
            verdict: "fix",
            body: "corrected body",
            evidence: "turn 2 says the opposite",
          },
        ]),
      );
      await runWorker(deps);
      const e = entriesOf(w)[0];
      strictEqual(e?.body, "corrected body");
      strictEqual(extraOf(e, "why"), "turn 2 says the opposite");
      strictEqual(extraOf(e, "src"), `0f0e0d0c@0-${size}`);
      strictEqual(e?.seen, 1);
      const message = execFileSync("git", [
        "-C",
        w.store,
        "log",
        "-1",
        "--format=%B",
      ]).toString();
      ok(message.includes("turn 2 says the opposite"));
    }));

  it("drops a verdict whose candidate was retagged during the call and still writes the others", async () =>
    withWorld(async (w) => {
      seed(w, 2);
      w.enqueue();
      const { deps } = reviewDeps(w, () => {
        const file = readLearnings(w.store, KEY);
        ok(file.ok);
        file.value.entries[0]?.extra.push(["on", "path:home/"]);
        ok(writeLearnings(w.store, file.value).ok);
        return verdicts([
          { id: entry(1).id, verdict: "ok" },
          { id: entry(2).id, verdict: "ok" },
        ]);
      });
      await runWorker(deps);
      const after = entriesOf(w);
      strictEqual(extraOf(after[0], "on"), "path:home/");
      strictEqual(checkedOf(after[0]), undefined);
      ok(checkedOf(after[1]) !== undefined);
      strictEqual(reviewRuns(w)[0]?.["dropped"], 1);
    }));

  it("drops a dup whose partner changed and a verdict whose candidate vanished", async () =>
    withWorld(async (w) => {
      seed(w, 3);
      w.enqueue();
      const { deps } = reviewDeps(w, () => {
        const file = readLearnings(w.store, KEY);
        ok(file.ok);
        const partner = file.value.entries[0];
        ok(partner);
        partner.body = "changed meanwhile";
        file.value.entries = file.value.entries.filter(
          (e) => e.id !== entry(3).id,
        );
        ok(writeLearnings(w.store, file.value).ok);
        return verdicts([
          { id: entry(1).id, verdict: "ok" },
          { id: entry(2).id, verdict: "dup", of: entry(1).id },
          { id: entry(3).id, verdict: "ok" },
        ]);
      });
      await runWorker(deps);
      const after = entriesOf(w);
      strictEqual(extraOf(after[1], "dup"), undefined);
      strictEqual(checkedOf(after[1]), undefined);
      strictEqual(reviewRuns(w)[0]?.["dropped"], 3);
    }));

  it("does not review after a PreCompact job, and waits 7 days after a review", async () =>
    withWorld(async (w) => {
      // 先頭 8 桁が違う session id（同じだと transcript が 2 つに見えて候補から外れる）
      const other = (n: number): string =>
        `1a2b3c4d-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
      seed(w, 1);
      w.enqueue(SID, "compact");
      const first = reviewDeps(w, () =>
        verdicts([{ id: entry(1).id, verdict: "ok" }]),
      );
      await runWorker(first.deps);
      strictEqual(first.reviewPrompts.length, 0);
      w.enqueue(other(2), "other");
      w.writeTranscript(utterances("event", 3), other(2));
      await runWorker(first.deps);
      strictEqual(first.reviewPrompts.length, 1);
      w.enqueue(other(3), "other");
      w.writeTranscript(utterances("event", 3), other(3));
      await runWorker(first.deps);
      strictEqual(first.reviewPrompts.length, 1);
    }));

  it("rotates review-runs.log like runs.log", async () =>
    withWorld(async (w) => {
      seed(w, 0);
      const path = join(storePaths(w.store).state, "review-runs.log");
      writeFileSync(path, `${"x".repeat(1024 * 1024 + 10)}\n`);
      w.enqueue();
      await runWorker(reviewDeps(w, () => verdicts([])).deps);
      ok(existsSync(`${path}.1`));
    }));
});

// ---- plan-2: 確定した worker の変更が journal と outbox に届くこと ----------------

describe("worker writes the capture journal for committed changes", () => {
  const writeCollectorConfig = (home: string): void => {
    mkdirSync(join(home, ".config", "agent-collection"), { recursive: true });
    writeFileSync(
      join(home, ".config", "agent-collection", "config.json"),
      JSON.stringify({
        version: 1,
        learningsEnabled: true,
        authProfiles: {
          acme: {
            kind: "token-env",
            host: "github.com",
            expectedLogin: "octocat",
            tokenEnv: "ACME_GH_TOKEN",
          },
        },
        destinations: [
          {
            id: "acme",
            feedbackRepo: null,
            learningsRepo: "github.com/different-org/knowledge",
            authProfile: "acme",
          },
        ],
        routes: [{ sourceRepo: KEY, destination: "acme" }],
      }),
    );
  };
  const capture = async (w: World) => {
    const { collectLocal } =
      await import("../../lib/agent-collection/collect-local.ts");
    const { ensureMachineId, scanJournal } =
      await import("../../lib/agent-collection/journal.ts");
    const { committedEntryPayload } =
      await import("../../lib/agent-learnings/core/store.ts");
    const machine = ensureMachineId(w.store);
    ok(machine.ok);
    const deps = {
      store: w.store,
      home: w.home,
      machineId: machine.machineId,
      runGit: w.deps(w.queryFor(() => fenced([]))).runGit,
      readCommittedPayload: committedEntryPayload,
      dryRun: false,
      initialImportApproved: true,
    };
    const dry = collectLocal({ ...deps, dryRun: true });
    ok(dry.ok, dry.ok ? "" : dry.reason);
    const result = collectLocal(deps);
    ok(result.ok, result.ok ? "" : result.reason);
    const scanned = scanJournal(w.store);
    ok(scanned.ok);
    return { result, entries: [...scanned.entries] };
  };

  it("captures an ordinary update as a put after the add in the same stream", async () =>
    withWorld(async (w) => {
      writeCollectorConfig(w.home);
      w.writeTranscript(utterances("event", 3));
      w.enqueue();
      await runWorker(w.deps(w.queryFor(() => fenced([addOp()]))));
      const added = entriesOf(w).find((e) => e.title === "Use bunfig preload");
      ok(added !== undefined);
      w.writeTranscript(utterances("later", 3), sidN(2));
      w.enqueue(sidN(2));
      await runWorker(
        w.deps(
          w.queryFor(() =>
            fenced([
              {
                op: "update",
                id: added.id,
                body: "rewritten by the worker",
                evidence: "the user rewrote it",
              },
            ]),
          ),
        ),
      );
      strictEqual(
        entriesOf(w).find((e) => e.id === added.id)?.body,
        "rewritten by the worker",
      );

      const { result, entries } = await capture(w);
      const operations = entries
        .filter((entry) => entry.repoKey === KEY)
        .map((entry) => entry.operation);
      ok(operations.includes("add"), operations.join(","));
      ok(operations.includes("update"), operations.join(","));
      const updateJournal = entries.find(
        (entry) => entry.operation === "update",
      );
      ok(updateJournal !== undefined);
      ok(updateJournal.route.kind === "routed");
      const addJournal = entries.find((entry) => entry.operation === "add");
      ok(addJournal !== undefined);
      ok(addJournal.route.kind === "routed");
      strictEqual(updateJournal.route.sequence, 2);
      strictEqual(
        updateJournal.route.previousEventId,
        addJournal.route.eventId,
      );
      const pending = result.report.written;
      ok(pending.includes(updateJournal.route.eventId));
    }));

  it("captures a review fix as put and does not capture checked/doubt-only reviews", async () =>
    withWorld(async (w) => {
      writeCollectorConfig(w.home);
      w.writeTranscript(utterances("event", 3));
      const size = statSync(w.transcriptPath()).size;
      const file = readLearnings(w.store, KEY);
      ok(file.ok);
      file.value.entries = [
        {
          ...entry(1),
          extra: [
            ["src", `0f0e0d0c@0-${size}`],
            ["why", "orig"],
          ],
        },
      ];
      ok(writeLearnings(w.store, file.value).ok);
      w.enqueue();
      const verdicts = (list: unknown[]): string =>
        `\`\`\`json\n${JSON.stringify({ schemaVersion: 1, verdicts: list })}\n\`\`\``;
      const reviewDeps = (w2: World, review: () => string) => {
        const reviewQueryFn = (args: { prompt: string; options: unknown }) =>
          (async function* () {
            yield {
              type: "result",
              subtype: "success",
              result: review(),
              total_cost_usd: 0.01,
            };
          })();
        return w2.deps(
          w2.queryFor(() => fenced([])),
          {
            reviewQueryFn: reviewQueryFn as never,
          },
        );
      };

      await runWorker(
        reviewDeps(w, () =>
          verdicts([
            {
              id: entry(1).id,
              verdict: "fix",
              body: "corrected by review",
              evidence: "turn 2 says otherwise",
            },
          ]),
        ),
      );
      strictEqual(entriesOf(w)[0]?.body, "corrected by review");
      const fixed = await capture(w);
      const fixJournal = fixed.entries.find(
        (entry) => entry.operation === "review-fix",
      );
      ok(fixJournal !== undefined);
      ok(fixJournal.route.kind === "routed");
      const { readPendingEvent, outboxPaths } =
        await import("../../lib/agent-collection/outbox.ts");
      const paths = outboxPaths(w.home, "acme");
      ok(paths.ok);
      const read = readPendingEvent(paths.paths, fixJournal.route.eventId);
      ok(read.ok);
      strictEqual(read.event.kind, "put");
      if (read.event.kind === "put")
        strictEqual(read.event.payload.body, "corrected by review");
    }));

  it("creates no journal when the review only records checked/doubt", async () =>
    withWorld(async (w) => {
      writeCollectorConfig(w.home);
      w.writeTranscript(utterances("event", 3));
      const size = statSync(w.transcriptPath()).size;
      const file = readLearnings(w.store, KEY);
      ok(file.ok);
      file.value.entries = [
        {
          ...entry(1),
          extra: [
            ["src", `0f0e0d0c@0-${size}`],
            ["why", "orig"],
          ],
        },
      ];
      ok(writeLearnings(w.store, file.value).ok);
      w.enqueue();
      const verdicts = (list: unknown[]): string =>
        `\`\`\`json\n${JSON.stringify({ schemaVersion: 1, verdicts: list })}\n\`\`\``;
      const reviewQueryFn = () =>
        (async function* () {
          yield {
            type: "result",
            subtype: "success",
            result: verdicts([
              { id: entry(1).id, verdict: "ok" },
              { id: entry(1).id, verdict: "doubt" },
            ]),
            total_cost_usd: 0.01,
          };
        })();
      await runWorker(
        w.deps(
          w.queryFor(() => fenced([])),
          {
            reviewQueryFn: reviewQueryFn as never,
          },
        ),
      );
      const { scanJournal } =
        await import("../../lib/agent-collection/journal.ts");
      const scanned = scanJournal(w.store);
      ok(scanned.ok);
      deepStrictEqual(
        scanned.entries.filter((entry) => entry.repoKey === KEY),
        [],
      );
    }));
});

describe("worker records repeated extractions", () => {
  const seed = (w: World) => {
    const file = readLearnings(w.store, KEY);
    ok(file.ok);
    file.value.entries = [{ ...entry(1), seen: 2 }];
    ok(writeLearnings(w.store, file.value).ok);
  };
  const repeats = (w: World) => {
    const path = storePaths(w.store).repeatsLog;
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  };
  const run = async (w: World, ops: unknown[]) => {
    w.writeTranscript(utterances("hello ", 3));
    w.enqueue();
    return runWorker(w.deps(w.queryFor(() => fenced(ops))));
  };
  it("records an add that hits an existing heading", async () =>
    withWorld(async (w) => {
      seed(w);
      strictEqual(
        (await run(w, [addOp(entry(1).title, entry(1).body)])).status,
        "done",
      );
      strictEqual(entriesOf(w)[0]?.seen, 3);
      const lines = repeats(w);
      strictEqual(lines.length, 1);
      strictEqual(lines[0]?.["id"], entry(1).id);
      strictEqual(lines[0]?.["op"], "add");
      strictEqual(lines[0]?.["sessionId"], SID);
      strictEqual(lines[0]?.["repoKey"], KEY);
    }));
  it("records an update that changes the body as update", async () =>
    withWorld(async (w) => {
      seed(w);
      await run(w, [
        { op: "update", id: entry(1).id, body: "rewritten", evidence: "ev" },
      ]);
      deepStrictEqual(
        repeats(w).map((line) => line["op"]),
        ["update"],
      );
    }));
  it("records an update with the same text as add", async () =>
    withWorld(async (w) => {
      seed(w);
      await run(w, [
        {
          op: "update",
          id: entry(1).id,
          title: entry(1).title,
          body: entry(1).body,
          evidence: "ev",
        },
      ]);
      strictEqual(entriesOf(w)[0]?.seen, 3);
      deepStrictEqual(
        repeats(w).map((line) => line["op"]),
        ["add"],
      );
    }));
  it("records nothing for a new heading or an on-only change", async () =>
    withWorld(async (w) => {
      seed(w);
      await run(w, [
        addOp("brand new heading", "brand new body"),
        { op: "update", id: entry(1).id, on: ["cmd:git tag"], evidence: "e" },
      ]);
      deepStrictEqual(repeats(w), []);
    }));
  it("keeps the run applied when repeats.log cannot be written", async () =>
    withWorld(async (w) => {
      seed(w);
      mkdirSync(storePaths(w.store).repeatsLog);
      await run(w, [addOp(entry(1).title, entry(1).body)]);
      strictEqual(w.runs()[0]?.result, "applied");
      strictEqual(entriesOf(w)[0]?.seen, 3);
    }));
});
