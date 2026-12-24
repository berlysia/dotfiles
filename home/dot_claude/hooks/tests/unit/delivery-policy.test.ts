#!/usr/bin/env node --test

import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  appendLedger,
  buildDeliveryPolicyQuestion,
  decideLedger,
  decideMerge,
  decideWait,
  DELIVERY_POLICY_QUESTION_PREFIX,
  ghCommand,
  guardedHomeDenyRules,
  GUARDED_HOME_PATHS,
  isDeliveryPolicyQuestion,
  isProtectedPath,
  judgeDeliveryPolicyBash,
  ledgerDir,
  ledgerPath,
  mergeRequiredContexts,
  parseLedger,
  passwdHome,
  readLedger,
  resolveRepo,
  SCOPES,
  scopeFromAnswers,
  createGh,
  type CheckRun,
  type Gh,
  type Ledger,
  type MergeState,
  type WaitState,
  type RepoInfo,
  type StatusContext,
} from "../../lib/delivery-policy.ts";

const REPO: RepoInfo = {
  nameWithOwner: "berlysia/dotfiles",
  ownerLogin: "berlysia",
  isInOrganization: false,
  defaultBranch: "main",
  url: "https://github.com/berlysia/dotfiles",
};

const LINE = (scope: string, at = "2026-10-23T00:00:00.000Z") =>
  JSON.stringify({ v: 1, repo: REPO.nameWithOwner, scope, at });

function ledgerOf(...lines: string[]): Ledger {
  return parseLedger(lines.map((l) => `\n${l}`).join(""));
}

function passingState(overrides: Partial<MergeState> = {}): MergeState {
  return {
    ledger: ledgerOf(LINE("merge")),
    repo: REPO,
    viewer: "berlysia",
    pr: {
      state: "OPEN",
      author: "berlysia",
      baseRepository: "berlysia/dotfiles",
      baseRefName: "main",
      headRefName: "feat/x",
      isCrossRepository: false,
      changedFiles: 1,
      mergeStateStatus: "CLEAN",
    },
    files: [{ path: "docs/a.md" }],
    requiredContexts: [{ context: "status-check" }],
    checkRuns: [
      {
        name: "status-check",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        appId: 15368,
      },
    ],
    statusContexts: [],
    ...overrides,
  };
}

describe("ledger", () => {
  let home: string;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "delivery-policy-lib-")));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("the last valid line of a repo wins", () => {
    const ledger = ledgerOf(LINE("merge"), LINE("pr"));
    assert.equal(ledger.latest.get("berlysia/dotfiles")?.scope, "pr");
    assert.deepEqual(ledger.invalid, []);
  });

  it("a v:2 line after the writer's line is invalid at its physical line", () => {
    appendLedger(home, {
      repo: "berlysia/dotfiles",
      scope: "merge",
      at: "2026-10-23T00:00:00.000Z",
    });
    appendFileSync(
      ledgerPath(home),
      `\n${JSON.stringify({ v: 2, repo: "berlysia/dotfiles", scope: "pr", at: "x" })}`,
    );
    const ledger = readLedger(home);
    assert.deepEqual(ledger.invalid, [{ line: 3, reason: "version" }]);
    const decision = decideMerge(passingState({ ledger }));
    assert.deepEqual(
      decision.kind === "stop" && decision.code,
      40,
      JSON.stringify(decision),
    );
  });

  it("round trip: the writer's bytes are valid, and the first physical line is blank", () => {
    appendLedger(home, {
      repo: "a/b",
      scope: "pr",
      at: "2026-01-01T00:00:00Z",
    });
    appendLedger(home, {
      repo: "a/b",
      scope: "merge",
      at: "2026-01-02T00:00:00Z",
    });
    const text = readFileSync(ledgerPath(home), "utf-8");
    const lines = text.split("\n");
    assert.equal(lines[0], "");
    assert.equal(lines.length, 3);
    const ledger = readLedger(home);
    assert.deepEqual(ledger.invalid, []);
    assert.equal(ledger.latest.get("a/b")?.scope, "merge");
  });

  it("an invalid line is numbered by its position when the file is split on newlines", () => {
    const text = `\n${LINE("pr")}\n\n{not json\n${LINE("merge")}\n`;
    const ledger = parseLedger(text);
    // physical lines: 1 blank, 2 valid, 3 blank, 4 broken, 5 valid, 6 blank
    assert.deepEqual(ledger.invalid, [{ line: 4, reason: "json" }]);
    assert.equal(text.split("\n")[3], "{not json");
  });

  it("a truncated tail is invalid (json) and stops merge with 40", () => {
    const text = `\n${LINE("merge")}\n{"v":1,"repo":"berlysia/dot`;
    const ledger = parseLedger(text);
    assert.deepEqual(ledger.invalid, [{ line: 3, reason: "json" }]);
    const decision = decideMerge(passingState({ ledger }));
    assert.equal(decision.kind === "stop" && decision.code, 40);
  });

  it("a future at is valid; order, not the clock, decides", () => {
    const ledger = ledgerOf(LINE("merge", "2999-01-01T00:00:00.000Z"));
    assert.deepEqual(ledger.invalid, []);
    assert.equal(ledger.latest.get("berlysia/dotfiles")?.scope, "merge");
  });

  it("a line without at is invalid (shape)", () => {
    const ledger = ledgerOf(
      JSON.stringify({ v: 1, repo: "a/b", scope: "merge" }),
    );
    assert.deepEqual(ledger.invalid, [{ line: 2, reason: "shape" }]);
  });

  it("rejects an unknown scope, an empty repo and a non-object line as shape", () => {
    const ledger = ledgerOf(
      JSON.stringify({ v: 1, repo: "a/b", scope: "all", at: "x" }),
      JSON.stringify({ v: 1, repo: "", scope: "pr", at: "x" }),
      "5",
    );
    assert.deepEqual(ledger.invalid, [
      { line: 2, reason: "shape" },
      { line: 3, reason: "shape" },
      { line: 4, reason: "shape" },
    ]);
  });

  it("a missing ledger is empty, not an error", () => {
    const ledger = readLedger(home);
    assert.equal(ledger.latest.size, 0);
    assert.deepEqual(ledger.invalid, []);
    assert.equal(ledger.readError, undefined);
  });

  it("does not steal an existing writer lock or append while it is held", () => {
    mkdirSync(ledgerDir(home), { recursive: true, mode: 0o700 });
    const lockPath = join(ledgerDir(home), ".write-lock");
    appendFileSync(lockPath, "active writer\n", { mode: 0o600 });
    assert.throws(
      () =>
        appendLedger(home, {
          repo: "a/b",
          scope: "commit",
          at: "2026-01-01T00:00:00Z",
        }),
      /verify no writer is active/,
    );
    assert.equal(readFileSync(lockPath, "utf-8"), "active writer\n");
    assert.equal(readLedger(home).latest.size, 0);
  });

  it("a ledger path that cannot be read is reported and stops merge with 40", () => {
    mkdirSync(ledgerPath(home), { recursive: true });
    const ledger = readLedger(home);
    assert.ok(ledger.readError);
    const decision = decideMerge(passingState({ ledger }));
    assert.equal(decision.kind === "stop" && decision.code, 40);
  });
});

describe("question", () => {
  const build = () =>
    buildDeliveryPolicyQuestion(
      "berlysia/dotfiles",
      "https://github.com/berlysia/dotfiles",
    );

  it("asks two questions: the reach, then the way to merge", () => {
    const [reach, method] = build();
    assert.ok(reach && method);
    assert.ok(reach.question.startsWith(DELIVERY_POLICY_QUESTION_PREFIX));
    assert.ok(method.question.startsWith(DELIVERY_POLICY_QUESTION_PREFIX));
    assert.notEqual(reach.question, method.question);
    assert.ok(reach.question.includes("berlysia/dotfiles"));
    assert.ok(reach.question.includes("https://github.com/berlysia/dotfiles"));
    assert.ok(
      reach.question.includes(
        "merge を選ぶと、この repo では agent が自分の PR を、確認なしで default branch に merge する",
      ),
    );
    assert.ok(
      reach.question.includes(
        "方法が via-pr のとき、必須の check がない repo では merge せず人間に戻す",
      ),
    );
    assert.deepEqual(
      reach.options.map((o) => o.label),
      ["commit", "push", "pr", "merge"],
    );
    assert.deepEqual(
      method.options.map((o) => o.label),
      ["via-pr", "via-pr-checks-optional", "no-pr", "local"],
    );
  });

  it("via-pr-checks-optional says it merges unchecked, stops on a failure, and how to require CI", () => {
    const [, method] = build();
    const text =
      method?.options.find((o) => o.label === "via-pr-checks-optional")
        ?.description ?? "";
    assert.match(text, /何も検査せずに merge/);
    assert.match(text, /CI が起動しなかった PR/);
    assert.match(text, /失敗していれば止まる/);
    assert.match(text, /必須 check を設定/);
  });

  it("the way-to-merge question says CI does not run before a direct push, that rules stop it, and that it matters only for merge", () => {
    const [, method] = build();
    assert.ok(method);
    const text = `${method.question}\n${method.options.map((o) => o.description).join("\n")}`;
    assert.match(text, /CI/);
    assert.match(text, /事前|前/);
    assert.match(text, /ルール/);
    assert.match(text, /merge の場合のみ/);
  });

  it("isDeliveryPolicyQuestion holds for the prefix whatever the repo name", () => {
    const other = buildDeliveryPolicyQuestion("x/y", "https://example.com/x/y");
    assert.equal(isDeliveryPolicyQuestion(other), true);
    assert.equal(
      isDeliveryPolicyQuestion([{ question: "進めてよいか", options: [] }]),
      false,
    );
    assert.equal(isDeliveryPolicyQuestion("x"), false);
    assert.equal(isDeliveryPolicyQuestion(null), false);
    const hostile = [
      {
        get question(): string {
          throw new Error("boom");
        },
      },
    ];
    assert.equal(isDeliveryPolicyQuestion(hostile), false);
  });

  it("isDeliveryPolicyQuestion holds when only the second question is present", () => {
    const [, method] = build();
    assert.equal(isDeliveryPolicyQuestion([method]), true);
  });
});

describe("scope values", () => {
  it("has the seven scopes, and push and direct are valid ledger lines while land is not", () => {
    assert.deepEqual(
      [...SCOPES],
      [
        "commit",
        "push",
        "pr",
        "merge",
        "merge-checks-optional",
        "direct",
        "local",
      ],
    );
    const ledger = ledgerOf(LINE("push"), LINE("direct"));
    assert.deepEqual(ledger.invalid, []);
    assert.equal(ledger.latest.get("berlysia/dotfiles")?.scope, "direct");
    assert.deepEqual(ledgerOf(LINE("land")).invalid, [
      { line: 2, reason: "shape" },
    ]);
  });

  it("appendLedger writes v 1 for direct", () => {
    const home = realpathSync(
      mkdtempSync(join(tmpdir(), "delivery-policy-lib-direct-")),
    );
    try {
      appendLedger(home, {
        repo: "a/b",
        scope: "direct",
        at: "2026-01-01T00:00:00Z",
      });
      const line = readFileSync(ledgerPath(home), "utf-8").trim();
      assert.equal(JSON.parse(line).v, 1);
      assert.equal(JSON.parse(line).scope, "direct");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("decideLedger stops direct and push with 20", () => {
    for (const scope of ["direct", "push"]) {
      const d = decideLedger(ledgerOf(LINE(scope)), REPO);
      assert.equal(d.kind === "stop" && d.code, 20, scope);
    }
  });

  it("scopeFromAnswers maps merge + via-pr-checks-optional to merge-checks-optional", () => {
    const method = "via-pr-checks-optional";
    assert.equal(scopeFromAnswers("merge", method), "merge-checks-optional");
    for (const reach of ["commit", "push", "pr"]) {
      assert.equal(scopeFromAnswers(reach, method), reach);
    }
  });

  it("scopeFromAnswers maps the pair, and rejects labels of the other question", () => {
    assert.equal(scopeFromAnswers("merge", "local"), "local");
    assert.equal(scopeFromAnswers("push", "local"), "push");
    const localLedger = parseLedger(LINE("local"));
    assert.deepEqual(localLedger.invalid, []);
    assert.equal(localLedger.latest.get("berlysia/dotfiles")?.scope, "local");
    assert.equal(scopeFromAnswers("merge", "no-pr"), "direct");
    assert.equal(scopeFromAnswers("merge", "via-pr"), "merge");
    assert.equal(scopeFromAnswers("pr", "no-pr"), "pr");
    assert.equal(scopeFromAnswers("push", "via-pr"), "push");
    assert.equal(scopeFromAnswers("commit", "no-pr"), "commit");
    assert.equal(scopeFromAnswers("via-pr", "via-pr"), null);
    assert.equal(scopeFromAnswers("merge", "merge"), null);
    assert.equal(scopeFromAnswers("direct", "no-pr"), null);
    assert.equal(scopeFromAnswers(["merge"], "no-pr"), null);
  });
});

describe("resolveRepo", () => {
  const view = JSON.stringify({
    nameWithOwner: "Berlysia/Dotfiles",
    owner: { id: "x", login: "Berlysia" },
    isInOrganization: false,
    defaultBranchRef: { name: "main" },
    url: "https://github.com/Berlysia/dotfiles",
  });

  it("calls gh repo view once and lowercases the name and owner", async () => {
    const calls: string[][] = [];
    const gh: Gh = async (args) => {
      calls.push(args);
      return { status: 0, stdout: view, stderr: "" };
    };
    const result = await resolveRepo(gh);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], [
      "repo",
      "view",
      "--json",
      "nameWithOwner,owner,isInOrganization,defaultBranchRef,url",
    ]);
    assert.deepEqual(result, {
      ok: true,
      repo: {
        nameWithOwner: "berlysia/dotfiles",
        ownerLogin: "berlysia",
        isInOrganization: false,
        defaultBranch: "main",
        url: "https://github.com/Berlysia/dotfiles",
      },
    });
  });

  it("fails on a non-zero status and on a malformed answer", async () => {
    const failed = await resolveRepo(async () => ({
      status: 1,
      stdout: "",
      stderr: "no remote",
    }));
    assert.equal(failed.ok, false);
    const malformed = await resolveRepo(async () => ({
      status: 0,
      stdout: "{}",
      stderr: "",
    }));
    assert.equal(malformed.ok, false);
  });
});

describe("decideMerge table", () => {
  it("merges when every condition holds", () => {
    assert.deepEqual(decideMerge(passingState()), { kind: "merge" });
  });

  it("scope other than merge (including unrecorded) is 20", () => {
    for (const ledger of [ledgerOf(LINE("pr")), ledgerOf()]) {
      const d = decideMerge(passingState({ ledger }));
      assert.equal(d.kind === "stop" && d.code, 20);
    }
  });

  it("an invalid line wins over a non-merge scope (row 1 before row 2)", () => {
    const d = decideMerge(
      passingState({ ledger: ledgerOf(LINE("pr"), "{broken") }),
    );
    assert.equal(d.kind === "stop" && d.code, 40);
  });

  it("each row-3 condition alone gives 30, each with its own reason", () => {
    const base = passingState();
    const cases: Array<[string, Partial<MergeState>]> = [
      ["viewer", { viewer: "someone-else" }],
      ["org", { repo: { ...REPO, isInOrganization: true } }],
      ["author", { pr: { ...base.pr, author: "other" } }],
      ["state", { pr: { ...base.pr, state: "CLOSED" } }],
      ["baseRepo", { pr: { ...base.pr, baseRepository: "x/y" } }],
      ["base", { pr: { ...base.pr, baseRefName: "release" } }],
      ["head", { pr: { ...base.pr, headRefName: "main" } }],
      ["fork", { pr: { ...base.pr, isCrossRepository: true } }],
    ];
    const reasons = new Set<string>();
    for (const [name, override] of cases) {
      const d = decideMerge({ ...base, ...override });
      assert.ok(
        d.kind === "stop" && d.code === 30,
        `${name}: ${JSON.stringify(d)}`,
      );
      reasons.add(d.reason);
    }
    assert.equal(reasons.size, cases.length);
  });

  it("compares the viewer and owner logins without case", () => {
    const d = decideMerge(passingState({ viewer: "BerLysia" }));
    assert.deepEqual(d, { kind: "merge" });
  });

  const PROTECTED_FILES = [{ path: ".github/workflows/ci.yml" }];

  it("a protected path with every check passed and CLEAN is confirm, not merge", () => {
    const d = decideMerge(passingState({ files: PROTECTED_FILES }));
    assert.deepEqual(d, {
      kind: "confirm",
      paths: [".github/workflows/ci.yml"],
    });
  });

  it("a protected path waits while a check is pending, and is not 30 or confirm", () => {
    const d = decideMerge(
      passingState({ files: PROTECTED_FILES, checkRuns: [] }),
    );
    assert.equal(d.kind, "wait");
  });

  it("a protected path with a failed required check is 33", () => {
    const d = decideMerge(
      passingState({
        files: PROTECTED_FILES,
        checkRuns: [
          { name: "status-check", status: "COMPLETED", conclusion: "FAILURE" },
        ],
      }),
    );
    assert.equal(d.kind === "stop" && d.code, 33);
  });

  it("a protected path with BLOCKED is 30 and UNKNOWN waits", () => {
    const base = passingState({ files: PROTECTED_FILES });
    const blocked = decideMerge({
      ...base,
      pr: { ...base.pr, mergeStateStatus: "BLOCKED" },
    });
    assert.equal(blocked.kind === "stop" && blocked.code, 30);
    const unknown = decideMerge({
      ...base,
      pr: { ...base.pr, mergeStateStatus: "UNKNOWN" },
    });
    assert.equal(unknown.kind, "wait");
  });

  it("a protected path with zero required contexts is 30", () => {
    const d = decideMerge(
      passingState({ files: PROTECTED_FILES, requiredContexts: [] }),
    );
    assert.equal(d.kind === "stop" && d.code, 30);
  });

  it("a protected path with a ledger of pr is 20", () => {
    const d = decideMerge(
      passingState({
        files: PROTECTED_FILES,
        ledger: ledgerOf(LINE("pr")),
      }),
    );
    assert.equal(d.kind === "stop" && d.code, 20);
  });

  it("zero required contexts is 30", () => {
    const d = decideMerge(passingState({ requiredContexts: [] }));
    assert.equal(d.kind === "stop" && d.code, 30);
  });

  describe("merge-checks-optional", () => {
    const run = (
      conclusion: string | null,
      status = conclusion === null ? "IN_PROGRESS" : "COMPLETED",
    ): CheckRun => ({ name: "ci", status, conclusion, appId: 1 });
    const decide = (
      overrides: Partial<MergeState>,
      mergeStateStatus = "CLEAN",
    ) => {
      const base = passingState({
        ledger: ledgerOf(LINE("merge-checks-optional")),
        requiredContexts: [],
        checkRuns: [],
        elapsedMs: 60_000,
        ...overrides,
      });
      const d = decideMerge({ ...base, pr: { ...base.pr, mergeStateStatus } });
      return d.kind === "stop" ? d.code : d.kind;
    };

    it("merge-checks-optional waits 30 seconds when none is required", () => {
      for (const checkRuns of [[], [run("SUCCESS")]]) {
        assert.equal(decide({ checkRuns, elapsedMs: undefined }), "wait");
        assert.equal(decide({ checkRuns, elapsedMs: 29_999 }), "wait");
        assert.equal(decide({ checkRuns, elapsedMs: 30_000 }), "merge");
      }
    });

    it("merge-checks-optional judges the reported checks when none is required", () => {
      for (const status of ["CLEAN", "UNSTABLE"]) {
        assert.equal(decide({ checkRuns: [run(null)] }, status), "wait");
        assert.equal(decide({ checkRuns: [run("FAILURE")] }, status), 30);
        assert.equal(
          decide({ checkRuns: [run(null), run("FAILURE")] }, status),
          30,
        );
      }
      assert.equal(decide({ checkRuns: [run("CANCELLED")] }), 30);
      assert.equal(decide({ checkRuns: [run("SKIPPED")] }), "merge");
    });

    it("counts a commit status whoever created it", () => {
      const status = (state: string) => ({
        statusContexts: [{ context: "deploy", state, creatorType: "User" }],
      });
      assert.equal(decide(status("PENDING")), "wait");
      assert.equal(decide(status("FAILURE")), 30);
      assert.equal(decide(status("SUCCESS")), "merge");
    });

    it("judges a required check like merge, without the 30 seconds", () => {
      const requiredContexts = [{ context: "ci" }];
      const elapsedMs = 0;
      assert.equal(
        decide({ requiredContexts, elapsedMs, checkRuns: [run("SUCCESS")] }),
        "merge",
      );
      assert.equal(
        decide({ requiredContexts, elapsedMs, checkRuns: [run("FAILURE")] }),
        33,
      );
      assert.equal(decide({ requiredContexts }), "wait");
    });

    it("keeps the other gates: a protected path is confirm, BLOCKED is 30, another author is 30", () => {
      assert.equal(decide({ files: PROTECTED_FILES }), "confirm");
      assert.equal(decide({}, "BLOCKED"), 30);
      assert.equal(decide({ viewer: "someone-else" }), 30);
    });
  });

  it("stops on conflicts before waiting for required checks", () => {
    const state = passingState({ checkRuns: [] });
    const decision = decideMerge({
      ...state,
      pr: { ...state.pr, mergeStateStatus: "DIRTY" },
    });
    assert.ok(decision.kind === "stop" && decision.code === 30);
    assert.match(decision.reason, /merge or rebase.*base branch/i);
  });

  it("a failure wins over a pending check (row 6 before 7)", () => {
    const d = decideMerge(
      passingState({
        requiredContexts: [{ context: "a" }, { context: "b" }],
        checkRuns: [
          { name: "a", status: "IN_PROGRESS", conclusion: null, appId: 1 },
          { name: "b", status: "COMPLETED", conclusion: "FAILURE", appId: 1 },
        ],
      }),
    );
    assert.equal(d.kind === "stop" && d.code, 33);
  });

  it("all checks pass: UNKNOWN waits, BLOCKED is 30 naming the value, CLEAN merges", () => {
    const state = passingState();
    const unknown = decideMerge({
      ...state,
      pr: { ...state.pr, mergeStateStatus: "UNKNOWN" },
    });
    assert.equal(unknown.kind, "wait");
    const blocked = decideMerge({
      ...state,
      pr: { ...state.pr, mergeStateStatus: "BLOCKED" },
    });
    assert.ok(blocked.kind === "stop" && blocked.code === 30);
    assert.match(blocked.reason, /BLOCKED/);
  });

  it("waits for a pending non-required check when UNSTABLE", () => {
    const base = passingState();
    const decision = decideMerge({
      ...base,
      pr: { ...base.pr, mergeStateStatus: "UNSTABLE" },
      checkRuns: [
        ...base.checkRuns,
        { name: "optional", status: "IN_PROGRESS", conclusion: null, appId: 1 },
      ],
    });
    assert.equal(decision.kind, "wait");
  });

  it("stops on UNSTABLE when a non-required check failed even if another is pending", () => {
    const base = passingState();
    const decision = decideMerge({
      ...base,
      pr: { ...base.pr, mergeStateStatus: "UNSTABLE" },
      checkRuns: [
        ...base.checkRuns,
        { name: "optional", status: "IN_PROGRESS", conclusion: null, appId: 1 },
        {
          name: "failed",
          status: "COMPLETED",
          conclusion: "FAILURE",
          appId: 1,
        },
      ],
    });
    assert.ok(decision.kind === "stop" && decision.code === 30);
  });

  it("an in-progress run waits, a cancelled run is 33, lowercase success passes", () => {
    const run = (r: Partial<CheckRun>): CheckRun => ({
      name: "status-check",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      appId: 15368,
      ...r,
    });
    const waiting = decideMerge(
      passingState({
        checkRuns: [run({ status: "IN_PROGRESS", conclusion: null })],
      }),
    );
    assert.equal(waiting.kind, "wait");
    const cancelled = decideMerge(
      passingState({ checkRuns: [run({ conclusion: "CANCELLED" })] }),
    );
    assert.equal(cancelled.kind === "stop" && cancelled.code, 33);
    const lower = decideMerge(
      passingState({
        checkRuns: [run({ status: "completed", conclusion: "success" })],
      }),
    );
    assert.deepEqual(lower, { kind: "merge" });
  });

  it("counts check-runs per required context", () => {
    const run = (name: string, conclusion: string | null, appId = 15368) => ({
      name,
      status: conclusion === null ? "QUEUED" : "COMPLETED",
      conclusion,
      appId,
    });
    const mixed = decideMerge(
      passingState({
        checkRuns: [
          run("status-check", "SUCCESS"),
          run("status-check", "FAILURE"),
        ],
      }),
    );
    assert.equal(mixed.kind === "stop" && mixed.code, 33);
    const soft = decideMerge(
      passingState({
        checkRuns: [
          run("status-check", "NEUTRAL"),
          run("status-check", "SKIPPED"),
        ],
      }),
    );
    assert.deepEqual(soft, { kind: "merge" });
    // a commit status from a non-Bot creator is not reported by anyone we trust
    const userOnly = decideMerge(
      passingState({
        checkRuns: [],
        statusContexts: [
          { context: "status-check", state: "SUCCESS", creatorType: "User" },
        ],
      }),
    );
    assert.equal(userOnly.kind, "wait");
    const none = decideMerge(passingState({ checkRuns: [] }));
    assert.equal(none.kind, "wait");
    // the required context pins the app; a run from another app does not count
    const pinned = decideMerge(
      passingState({
        requiredContexts: [{ context: "status-check", integrationId: 15368 }],
        checkRuns: [run("status-check", "SUCCESS", 999)],
      }),
    );
    assert.equal(pinned.kind, "wait");
    const pinnedOk = decideMerge(
      passingState({
        requiredContexts: [{ context: "status-check", integrationId: 15368 }],
        checkRuns: [run("status-check", "SUCCESS", 15368)],
      }),
    );
    assert.deepEqual(pinnedOk, { kind: "merge" });
  });
});

describe("commit statuses", () => {
  const status = (
    state: string,
    creatorType = "Bot",
    context = "status-check",
  ): StatusContext => ({ context, state, creatorType });
  const decide = (
    statusContexts: StatusContext[],
    overrides: Partial<MergeState> = {},
  ) =>
    decideMerge(passingState({ checkRuns: [], statusContexts, ...overrides }));
  const checkRun = (
    conclusion: string | null,
    name = "status-check",
  ): CheckRun => ({
    name,
    status: conclusion === null ? "IN_PROGRESS" : "COMPLETED",
    conclusion,
    appId: 15368,
  });
  const NOT_REPORTED = "required check status-check has not been reported";
  const NOT_FINISHED = "required check status-check is not finished";
  const NON_BOT =
    "required check status-check has only a commit status from a non-Bot creator, which does not count";
  const PINNED =
    "required check status-check is pinned to app 15368; a commit status does not count";

  it("a Bot's SUCCESS status merges, in any case", () => {
    assert.deepEqual(decide([status("SUCCESS")]), { kind: "merge" });
    assert.deepEqual(decide([status("success")]), { kind: "merge" });
  });

  it("a creator that is not exactly Bot waits and says so", () => {
    for (const type of [
      "User",
      "Mannequin",
      "Organization",
      "EnterpriseUserAccount",
      "bot",
      "",
    ]) {
      assert.deepEqual(decide([status("SUCCESS", type)]), {
        kind: "wait",
        reason: NON_BOT,
      });
    }
  });

  it("a non-Bot FAILURE does not stop, it waits", () => {
    assert.equal(decide([status("FAILURE", "User")]).kind, "wait");
  });

  it("PENDING, EXPECTED and unknown states wait as not finished", () => {
    for (const state of ["PENDING", "EXPECTED", "WEIRD", "", " SUCCESS"]) {
      assert.deepEqual(decide([status(state)]), {
        kind: "wait",
        reason: NOT_FINISHED,
      });
    }
  });

  it("FAILURE and ERROR from a Bot stop with 33", () => {
    for (const state of ["FAILURE", "ERROR"]) {
      assert.deepEqual(decide([status(state)]), {
        kind: "stop",
        code: 33,
        reason: "required check status-check failed",
      });
    }
  });

  it("a context name must match exactly", () => {
    for (const context of ["Status-Check", "status-check ", "other"]) {
      assert.deepEqual(decide([status("SUCCESS", "Bot", context)]), {
        kind: "wait",
        reason: NOT_REPORTED,
      });
    }
  });

  it("nothing reported waits as not reported", () => {
    assert.deepEqual(decide([]), { kind: "wait", reason: NOT_REPORTED });
  });

  it("a context pinned to an app never takes a commit status", () => {
    const requiredContexts = [
      { context: "status-check", integrationId: 15368 },
    ];
    for (const type of ["Bot", "User"]) {
      assert.deepEqual(
        decide([status("SUCCESS", type)], { requiredContexts }),
        {
          kind: "wait",
          reason: PINNED,
        },
      );
    }
  });

  it("a check run and a commit status for one context are combined", () => {
    const both = (run: CheckRun, st: StatusContext) =>
      decideMerge(passingState({ checkRuns: [run], statusContexts: [st] }));
    assert.deepEqual(both(checkRun("SUCCESS"), status("SUCCESS")), {
      kind: "merge",
    });
    const failed = both(checkRun("SUCCESS"), status("FAILURE"));
    assert.equal(failed.kind === "stop" && failed.code, 33);
    assert.equal(both(checkRun(null), status("SUCCESS")).kind, "wait");
    assert.deepEqual(both(checkRun("NEUTRAL"), status("SUCCESS")), {
      kind: "merge",
    });
  });

  it("each required context may be satisfied by a different kind", () => {
    const d = decideMerge(
      passingState({
        requiredContexts: [{ context: "a" }, { context: "b" }],
        checkRuns: [checkRun("SUCCESS", "a")],
        statusContexts: [status("SUCCESS", "Bot", "b")],
      }),
    );
    assert.deepEqual(d, { kind: "merge" });
  });
});

describe("mergeRequiredContexts", () => {
  it("asks for both the ruleset's and the classic protection's contexts", () => {
    const merged = mergeRequiredContexts(
      [{ context: "a" }],
      [{ context: "b" }],
    );
    assert.deepEqual(merged.map((c) => c.context).sort(), ["a", "b"]);
  });

  it("a classic protection that is absent (404) contributes nothing", () => {
    assert.deepEqual(mergeRequiredContexts([{ context: "a" }], null), [
      { context: "a" },
    ]);
  });

  it("the entry with an integration id replaces the one without", () => {
    const merged = mergeRequiredContexts(
      [{ context: "a", integrationId: 15368 }],
      [{ context: "a" }],
    );
    assert.deepEqual(merged, [{ context: "a", integrationId: 15368 }]);
    const reversed = mergeRequiredContexts(
      [{ context: "a" }],
      [{ context: "a", integrationId: 15368 }],
    );
    assert.deepEqual(reversed, [{ context: "a", integrationId: 15368 }]);
  });
});

describe("decideWait", () => {
  const waitState = (overrides: Partial<WaitState> = {}): WaitState => {
    const {
      ledger: _ledger,
      viewer: _viewer,
      files: _files,
      ...rest
    } = passingState();
    return { ...rest, ...overrides };
  };

  it("is ready when every required check passed, whatever mergeStateStatus says", () => {
    const base = waitState();
    for (const mergeStateStatus of ["CLEAN", "BLOCKED", "UNKNOWN"]) {
      assert.deepEqual(
        decideWait({ ...base, pr: { ...base.pr, mergeStateStatus } }),
        { kind: "ready" },
      );
    }
  });

  it("a failed required check is 33, zero required contexts is 30, a pending check waits", () => {
    const failed = decideWait(
      waitState({
        checkRuns: [
          { name: "status-check", status: "COMPLETED", conclusion: "FAILURE" },
        ],
      }),
    );
    assert.equal(failed.kind === "stop" && failed.code, 33);
    const none = decideWait(waitState({ requiredContexts: [] }));
    assert.equal(none.kind === "stop" && none.code, 30);
    assert.equal(decideWait(waitState({ checkRuns: [] })).kind, "wait");
  });

  it("a CLOSED PR is 30 even when its checks passed", () => {
    const base = waitState();
    const d = decideWait({ ...base, pr: { ...base.pr, state: "CLOSED" } });
    assert.equal(d.kind === "stop" && d.code, 30);
  });
});

describe("protected paths", () => {
  it("matches prefixes, globs and exact paths, on the new and the old path", () => {
    assert.equal(isProtectedPath(".github/workflows/ci.yml"), true);
    assert.equal(isProtectedPath("mods/x/hooks.ts"), true);
    assert.equal(isProtectedPath("home/.chezmoiexternal.toml.tmpl"), true);
    assert.equal(
      isProtectedPath("home/dot_claude/hooks/lib/delivery-policy.ts"),
      true,
    );
    assert.equal(
      isProtectedPath("home/dot_claude/hooks/lib/delivery-policy-codex.ts"),
      true,
    );
    assert.equal(
      isProtectedPath("home/dot_claude/hooks/lib/workflow-codex.ts"),
      true,
    );
    assert.equal(isProtectedPath("home/dot_claude/rules/workflow.md"), false);
    assert.equal(isProtectedPath("docs/a.md"), false);
    const d = decideMerge(
      passingState({
        files: [
          {
            path: "home/dot_claude/hooks/lib/renamed.ts",
            previousPath: "home/dot_claude/hooks/lib/delivery-policy.ts",
          },
        ],
      }),
    );
    assert.deepEqual(d, {
      kind: "confirm",
      paths: ["home/dot_claude/hooks/lib/delivery-policy.ts"],
    });
  });

  it("protects every gh credential source and not its neighbours", () => {
    const protectedSources = [
      "home/dot_local/share/gh-auth/bin/executable_gh",
      "home/dot_local/share/gh-auth/lib/config.ts",
      "home/dot_config/ghtkn/config.yaml",
      "home/dot_config/gh-auth/config.json",
      "home/dot_config/systemd/user/ghtkn-agent.service.tmpl",
      "home/dot_config/systemd/user/ghtkn-agent.service.d/override.conf",
      "home/dot_config/systemd/user/gh-org-agent.service.tmpl",
      "home/dot_config/systemd/user/gh-org-agent.service.d/override.conf",
      "home/dot_local/bin/executable_keys",
      "home/dot_local/share/gh-auth/keys-gh.sh",
      "home/dot_local/share/ssh-route/keys-ssh.sh",
      "home/dot_local/share/ssh-route/sshk.ts",
      "home/dot_shell_common/gh_auth_unlock.sh",
      "home/dot_config/mise/conf.d/gh-auth.toml",
      "home/dot_claude/hooks/implementations/gh-approval-mark.ts",
    ];
    for (const path of protectedSources) {
      assert.equal(isProtectedPath(path), true, path);
    }
    const neighbours = [
      "home/dot_config/systemd/user/happy-daemon.service",
      "home/dot_local/bin/executable_gh-dash",
      "home/dot_config/mise/conf.d/other.toml",
      "home/dot_shell_common/aliases.sh",
    ];
    for (const path of neighbours) {
      assert.equal(isProtectedPath(path), false, path);
    }
  });
});

describe("guarded home paths", () => {
  it("protects the pat agent unit and drop-in at source and destination", () => {
    assert.equal(
      isProtectedPath("home/dot_config/systemd/user/gh-pat-agent.service.tmpl"),
      true,
    );
    assert.equal(
      isProtectedPath(
        "home/dot_config/systemd/user/gh-pat-agent.service.d/override.conf",
      ),
      true,
    );
    assert.ok(
      GUARDED_HOME_PATHS.includes(".config/systemd/user/gh-pat-agent.service"),
    );
    assert.ok(
      GUARDED_HOME_PATHS.includes(
        ".config/systemd/user/gh-pat-agent.service.d/",
      ),
    );
  });

  // keys is the one human entry for gh and ssh credentials. The retired
  // ghk and sshk names stay guarded so no stand-in can be planted where a
  // person still types them by habit.
  it("guards keys, the ssh-route share and the retired ghk and sshk names", () => {
    for (const path of [
      ".local/bin/keys",
      ".local/share/ssh-route/",
      ".local/bin/ghk",
      ".local/bin/sshk",
    ]) {
      assert.ok(GUARDED_HOME_PATHS.includes(path), path);
    }
    assert.equal(isProtectedPath("home/dot_local/bin/executable_ghk"), false);
  });

  it("explicitly denies editing the deployed pat agent unit and drop-ins", () => {
    const settings = JSON.parse(
      readFileSync(
        new URL("../../../.settings.permissions.json", import.meta.url),
        "utf8",
      ),
    ) as { deny: string[] };
    assert.ok(
      settings.deny.includes(
        "Edit(~/.config/systemd/user/gh-pat-agent.service)",
      ),
    );
    assert.ok(
      settings.deny.includes(
        "Edit(~/.config/systemd/user/gh-pat-agent.service.d/**)",
      ),
    );
  });

  it("lists each path as an Edit deny rule", () => {
    const rules = guardedHomeDenyRules();
    for (const path of GUARDED_HOME_PATHS) {
      const pattern = path.endsWith("/") ? `~/${path}**` : `~/${path}`;
      assert.ok(rules.includes(`Edit(${pattern})`), path);
    }
    assert.equal(rules.length, GUARDED_HOME_PATHS.length);
  });
});

describe("judgeDeliveryPolicyBash", () => {
  const home = "/home/someone";
  it("allows wait-unlock only in the background without arguments", () => {
    const command = "~/.local/bin/delivery-policy wait-unlock";
    assert.equal(judgeDeliveryPolicyBash(command, home, true), null);
    assert.match(
      judgeDeliveryPolicyBash(command, home, false) ?? "",
      /background/,
    );
    assert.ok(judgeDeliveryPolicyBash(`${command} 1`, home, true));
    assert.ok(judgeDeliveryPolicyBash(`${command}; x`, home, true));
  });
  const mergeReason = (): string => {
    const reason = judgeDeliveryPolicyBash(
      "~/.local/bin/delivery-policy merge 12",
      home,
      false,
    );
    assert.ok(reason);
    return reason;
  };
  const shapeReason = (): string => {
    const reason = judgeDeliveryPolicyBash(
      "cat ~/.local/bin/delivery-policy",
      home,
      true,
    );
    assert.ok(reason);
    return reason;
  };

  it("passes a background merge, on the tilde form and the absolute form", () => {
    assert.equal(
      judgeDeliveryPolicyBash(
        "~/.local/bin/delivery-policy merge 12",
        home,
        true,
      ),
      null,
    );
    assert.equal(
      judgeDeliveryPolicyBash(
        `${home}/.local/bin/delivery-policy merge 12`,
        home,
        true,
      ),
      null,
    );
  });

  it("passes a background wait and refuses a foreground one, `wait 5 --x` in both", () => {
    const wait = "~/.local/bin/delivery-policy wait 5";
    assert.equal(judgeDeliveryPolicyBash(wait, home, true), null);
    assert.equal(judgeDeliveryPolicyBash(wait, home, false), mergeReason());
    for (const command of [
      `${wait} --x`,
      "~/.local/bin/delivery-policy wait 0",
      "~/.local/bin/delivery-policy wait",
      `${wait}; rm -rf x`,
    ]) {
      for (const background of [true, false]) {
        assert.equal(
          judgeDeliveryPolicyBash(command, home, background),
          shapeReason(),
        );
      }
    }
  });

  it("keeps show and ask in the foreground: they finish at once", () => {
    assert.equal(
      judgeDeliveryPolicyBash("~/.local/bin/delivery-policy show", home, false),
      null,
    );
    assert.equal(
      judgeDeliveryPolicyBash("~/.local/bin/delivery-policy ask", home, false),
      null,
    );
    assert.equal(
      judgeDeliveryPolicyBash("~/.local/bin/delivery-policy sync", home, false),
      null,
    );
    assert.equal(
      judgeDeliveryPolicyBash(
        `${home}/.local/bin/delivery-policy sync`,
        home,
        false,
      ),
      null,
    );
  });

  it("refuses a foreground merge and says how to restart it", () => {
    const reason = mergeReason();
    assert.match(reason, /run_in_background: true/);
    assert.match(reason, /notification arrives when it finishes/);
    assert.match(reason, /Do not poll the output file/);
  });

  it("the merge reason and the shape reason are different strings", () => {
    assert.notEqual(mergeReason(), shapeReason());
  });

  it("judges the shape first: a bad shape is refused in the background too", () => {
    for (const command of [
      "~/.local/bin/delivery-policy merge 3; rm -rf x",
      "~/.local/bin/delivery-policy merge 0",
      "~/.local/bin/delivery-policy merge 012",
      "~/.local/bin/delivery-policy merge 12 --x",
      "~/.local/bin/delivery-policy sync --x",
      "~/.local/bin/delivery-policy sync; rm -rf x",
      "~/.local/bin/delivery-policy sync > /tmp/result",
      "bash -c '~/.local/bin/delivery-policy merge 3'",
      "env X=1 ~/.local/bin/delivery-policy merge 3",
    ]) {
      assert.equal(judgeDeliveryPolicyBash(command, home, true), shapeReason());
    }
  });

  describe("--repo-dir", () => {
    const dir = "/home/someone/worktrees/other-repo/feat-x@1+2_3.4";
    const sha = "a".repeat(40);
    it("is allowed once at the end of every form, and keeps the background rule", () => {
      for (const form of [
        "show",
        "ask",
        "sync",
        `land ${sha}`,
        `integrate ${sha}`,
        `integrate ${sha} main`,
      ]) {
        const command = `~/.local/bin/delivery-policy ${form} --repo-dir=${dir}`;
        assert.equal(judgeDeliveryPolicyBash(command, home, false), null, form);
      }
      for (const form of ["merge 12", "wait 12", "wait-unlock"]) {
        const command = `~/.local/bin/delivery-policy ${form} --repo-dir=${dir}`;
        assert.equal(judgeDeliveryPolicyBash(command, home, true), null, form);
        assert.equal(
          judgeDeliveryPolicyBash(command, home, false),
          mergeReason(),
          form,
        );
      }
    });

    it("is refused with any other value, place or count", () => {
      for (const rest of [
        "merge 12 --repo-dir=relative/dir",
        "merge 12 --repo-dir=~/dir",
        "merge 12 --repo-dir=",
        "merge 12 --repo-dir /abs",
        "merge 12 --repo-dir=/a b",
        "merge 12 --repo-dir='/a'",
        'merge 12 --repo-dir="/a"',
        "merge 12 --repo-dir=/a*",
        "merge 12 --repo-dir=/{a,b}",
        "merge 12 --repo-dir=/$HOME",
        "merge 12 --repo-dir=/a\\ b",
        "merge 12 --repo-dir=/a; rm x",
        "merge 12 --repo-dir=/a\nrm x",
        "merge 12 --repo-dir=/a --repo-dir=/b",
        "--repo-dir=/a merge 12",
        "merge --repo-dir=/a 12",
        "--repo-dir=/a",
        "merge 0 --repo-dir=/a",
      ]) {
        const command = `~/.local/bin/delivery-policy ${rest}`;
        assert.equal(
          judgeDeliveryPolicyBash(command, home, true),
          shapeReason(),
          rest,
        );
      }
    });
  });

  it("a merge on a second home's path is judged by that home with the flag", () => {
    const second = "/home/second-user";
    const command = `${second}/.local/bin/delivery-policy merge 3`;
    assert.ok(judgeDeliveryPolicyBash(command, second, false));
    assert.equal(judgeDeliveryPolicyBash(command, second, true), null);
  });
});

describe("passwdHome", () => {
  it("reads the 6th field of the passwd entry for the current uid", () => {
    const calls: string[][] = [];
    const home = passwdHome((file, args) => {
      calls.push([file, ...args]);
      return "me:x:1000:1000:Me:/home/me:/bin/bash\n";
    });
    if (process.platform !== "darwin") {
      assert.equal(home, "/home/me");
      assert.deepEqual(calls[0], [
        "/usr/bin/getent",
        "passwd",
        String(process.getuid?.()),
      ]);
    }
  });

  it("is null, never HOME, when the lookup fails or answers a relative path", () => {
    assert.equal(
      passwdHome(() => null),
      null,
    );
    assert.equal(
      passwdHome(() => "me:x:1000:1000::relative:/bin/sh\n"),
      null,
    );
  });

  it("the real lookup does not follow HOME", () => {
    const real = passwdHome();
    assert.ok(real === null || real.startsWith("/"));
  });
});

describe("gh command selection", () => {
  it("uses the deployed wrapper when it exists under home", (t) => {
    const home = realpathSync(
      mkdtempSync(join(tmpdir(), "delivery-policy-gh-")),
    );
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const wrapper = join(home, ".local/share/gh-auth/bin/gh");
    mkdirSync(join(home, ".local/share/gh-auth/bin"), { recursive: true });
    writeFileSync(wrapper, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    assert.equal(ghCommand(home), wrapper);
  });

  it("uses PATH gh when no wrapper exists, including a null home", (t) => {
    const home = realpathSync(
      mkdtempSync(join(tmpdir(), "delivery-policy-gh-")),
    );
    t.after(() => rmSync(home, { recursive: true, force: true }));

    assert.equal(ghCommand(home), "gh");
    assert.equal(ghCommand(null), "gh");
  });
});

describe("gh call environment", () => {
  it("passes extra environment for one call only when using PATH gh", async (t) => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "delivery-policy-gh-env-")),
    );
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "gh"),
      "#!/usr/bin/env node\n" +
        'process.stdout.write((process.env.GH_AUTH_CALLER ?? "unset") + "\\n");\n',
      { mode: 0o755 },
    );

    const oldPath = process.env.PATH;
    const oldCaller = process.env.GH_AUTH_CALLER;
    const oldGetuid = process.getuid;
    assert.ok(oldGetuid);
    try {
      // Use an id with no passwd entry so ghCommand selects this PATH shim
      // instead of this machine's deployed absolute-path wrapper.
      process.getuid = () => Number.MAX_SAFE_INTEGER;
      assert.equal(ghCommand(), "gh");
      process.env.PATH = [bin, oldPath].filter(Boolean).join(":");
      delete process.env.GH_AUTH_CALLER;
      const gh = createGh(root);
      const marked = await gh(["--test"], {
        env: { GH_AUTH_CALLER: "delivery-policy-merge" },
      });
      assert.equal(marked.status, 0, marked.stderr);
      assert.equal(marked.stdout, "delivery-policy-merge\n");

      const ordinary = await gh(["--test"]);
      assert.equal(ordinary.status, 0, ordinary.stderr);
      assert.equal(ordinary.stdout, "unset\n");
    } finally {
      process.getuid = oldGetuid;
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldCaller === undefined) delete process.env.GH_AUTH_CALLER;
      else process.env.GH_AUTH_CALLER = oldCaller;
    }
  });
});
