#!/usr/bin/env node --test

import { ok, strictEqual } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import documentWorkflowGuardHook, {
  judgeDeliveryPolicyWrite,
} from "../../implementations/document-workflow-guard.ts";
import {
  buildDeliveryPolicyQuestion,
  judgeDeliveryPolicyBash,
} from "../../lib/delivery-policy.ts";
import {
  buildApprovalQuestionText,
  buildApprovalQuestions,
} from "../../lib/workflow-approval.ts";
import { withParseBudget } from "../support/parse-budget.ts";
import {
  computeDocumentHash,
  SPEC_NORMALIZERS,
} from "../../lib/document-hash.ts";
import {
  approvedWorkflowRepo,
  buildPlanContent,
  buildPlanNContent,
  buildSpecWithScope,
  computeWorkflowRepoPlanHash as computePlanHash,
  ConsoleCapture,
  createPreToolUseContextFor,
  createWorkflowRepo,
  EnvironmentHelper,
  invokeRun,
  pendingWorkflowRepo,
  recordApprovalsForTest,
  TEST_SESSION_ID,
  TEST_WORKFLOW_DIR,
  type ReviewMarkerOptions,
  type WorkflowRepoOptions,
} from "../support/test-helpers.ts";

function createSessionWorkflowRepo(
  sessionDir: string,
  options: WorkflowRepoOptions,
): string {
  const repo = realpathSync(
    mkdtempSync(join(tmpdir(), "document-workflow-guard-session-")),
  );
  mkdirSync(join(repo, sessionDir), { recursive: true });
  writeFileSync(join(repo, sessionDir, "research.md"), "research");
  writeFileSync(join(repo, sessionDir, "plan.md"), buildPlanContent(options));
  recordApprovalsForTest(join(repo, sessionDir));
  return repo;
}

function buildRepoWithReview(
  base: WorkflowRepoOptions,
  review: ReviewMarkerOptions | undefined,
): string {
  const repo = realpathSync(
    mkdtempSync(join(tmpdir(), "document-workflow-guard-")),
  );
  mkdirSync(join(repo, TEST_WORKFLOW_DIR), { recursive: true });
  const complete = { ...base, review };
  writeFileSync(join(repo, TEST_WORKFLOW_DIR, "research.md"), "research");
  writeFileSync(
    join(repo, TEST_WORKFLOW_DIR, "plan.md"),
    buildPlanContent(complete),
  );
  return repo;
}

describe("document-workflow-guard.ts hook behavior", () => {
  const envHelper = new EnvironmentHelper();
  const consoleCapture = new ConsoleCapture();
  const hook = documentWorkflowGuardHook;

  beforeEach(() => {
    consoleCapture.reset();
    consoleCapture.start();
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
  });

  afterEach(() => {
    consoleCapture.stop();
    envHelper.restore();
  });

  it("blocks Write when plan is pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  function linkedWorktree(repo: string): string {
    const wt = realpathSync(mkdtempSync(join(tmpdir(), "guard-alias-")));
    const admin = join(repo, ".git/worktrees", wt.split("/").at(-1) as string);
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);
    symlinkSync(join(repo, ".tmp"), join(wt, ".tmp"));
    return wt;
  }

  it("recognizes shared worktree documents and refuses pending implementation and approval writes", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    const wt = linkedWorktree(repo);
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const plan = createPreToolUseContextFor(hook, "Write", {
      file_path: join(wt, TEST_WORKFLOW_DIR, "plan.md"),
      content: "draft",
    });
    await invokeRun(hook, plan);
    plan.assertSuccess({});
    for (const path of [
      "src/a.ts",
      "new-dir/b.ts",
      `${TEST_WORKFLOW_DIR}/approvals.log`,
    ]) {
      const ctx = createPreToolUseContextFor(hook, "Write", {
        file_path: join(wt, path),
        content: "x",
      });
      await invokeRun(hook, ctx);
      ctx.assertDeny();
    }
    const approval = createPreToolUseContextFor(hook, "Edit", {
      file_path: join(wt, TEST_WORKFLOW_DIR, "plan.md"),
      old_string: "- Approval Status: pending",
      new_string: "- Approval Status: approved",
    });
    await invokeRun(hook, approval);
    approval.assertDeny();
    for (const path of [
      `${TEST_WORKFLOW_DIR}/approvals.log`,
      `${TEST_WORKFLOW_DIR}/../otherses/approvals.log`,
    ]) {
      const ctx = createPreToolUseContextFor(hook, "Bash", {
        command: `echo x > ${wt}/${path}`,
      });
      await invokeRun(hook, ctx);
      ctx.assertDeny();
    }
    writeFileSync(join(wt, ".git"), "broken");
    const broken = createPreToolUseContextFor(hook, "Write", {
      file_path: join(wt, "src/a.ts"),
      content: "x",
    });
    await invokeRun(hook, broken);
    broken.assertDeny();
  });

  it("gates sibling worktree implementation when the root is itself linked", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    const a = linkedWorktree(repo);
    const b = linkedWorktree(repo);
    envHelper.set("CLAUDE_TEST_CWD", a);
    const ctx = createPreToolUseContextFor(hook, "Write", {
      file_path: join(b, "src/a.ts"),
      content: "x",
    });
    await invokeRun(hook, ctx);
    ctx.assertDeny();
  });

  it("allows a listed implementation target in another linked worktree after approval", async () => {
    const repo = createWorkflowRepo(approvedWorkflowRepo());
    const wt = linkedWorktree(repo);
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const ctx = createPreToolUseContextFor(hook, "Write", {
      file_path: join(wt, "src/a.ts"),
      content: "x",
    });
    await invokeRun(hook, ctx);
    ctx.assertSuccess({});
  });

  it("refuses approved-phase Bash ledger writes through the root and the worktree spelling", async () => {
    const repo = createWorkflowRepo(approvedWorkflowRepo());
    const wt = linkedWorktree(repo);
    envHelper.set("CLAUDE_TEST_CWD", repo);
    for (const root of [repo, wt]) {
      for (const command of [
        `echo x > ${join(root, TEST_WORKFLOW_DIR, "approvals.log")}`,
        `echo x >> ${join(root, TEST_WORKFLOW_DIR, "approvals.log")}`,
        `echo x | tee -a ${join(root, TEST_WORKFLOW_DIR, "test-evidence.log")}`,
        `python3 -c "open('${join(root, TEST_WORKFLOW_DIR, "approvals.log")}','a').write('x')"`,
      ]) {
        const ctx = createPreToolUseContextFor(hook, "Bash", { command });
        await invokeRun(hook, ctx);
        ctx.assertDeny();
      }
    }
  });

  it("does not refuse commands that only mention a ledger in data or read it into another file", async () => {
    const repo = createWorkflowRepo(approvedWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const ledger = join(repo, TEST_WORKFLOW_DIR, "approvals.log");
    for (const command of [
      "git commit -q -F - <<'EOF' > /tmp/commit.log 2>&1\nfix: refuse writes to approvals.log from an inline python script\nEOF",
      `gh pr create --title t --body "$(cat <<'EOF'\napprovals.log へ python スクリプトで書けた\nEOF\n)"`,
      `grep approvals.log notes.txt > /tmp/out`,
      `cp ${ledger} /tmp/approvals-backup`,
    ]) {
      const ctx = createPreToolUseContextFor(hook, "Bash", { command });
      await invokeRun(hook, ctx);
      ctx.assertSuccess({});
    }
  });

  it("still lets an approved-phase Bash command read a ledger", async () => {
    const repo = createWorkflowRepo(approvedWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const ctx = createPreToolUseContextFor(hook, "Bash", {
      command: `tail -n 3 ${join(repo, TEST_WORKFLOW_DIR, "approvals.log")}`,
    });
    await invokeRun(hook, ctx);
    ctx.assertSuccess({});
  });

  it("allows editing session plan.md while pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Edit", {
      file_path: `./${TEST_WORKFLOW_DIR}/plan.md`,
      old_string: "- Plan Status: drafting",
      new_string: "- Plan Status: drafting",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("allows editing session research.md using absolute path while pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Edit", {
      file_path: join(repo, TEST_WORKFLOW_DIR, "research.md"),
      old_string: "research",
      new_string: "updated research",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("classifies a workflow-cli invocation as a wfDir document write and allows it", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command:
        "workflow-cli stamp plan-1.md --verdict pass --reviewers logic-validator",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  // K6 of the reset plan: `workflow-cli reset` is not a round/stamp/triage
  // document write, so it stays unclassified and is allowed. Pinned here so a
  // future change that classifies CLI subcommands differently is noticed.
  for (const [label, buildCommand] of [
    ["--confirm only", () => "workflow-cli reset --confirm abcdef012345"],
    ["no arguments", () => "workflow-cli reset"],
    [
      "--wf-dir and --confirm",
      (repo: string) =>
        `workflow-cli reset --wf-dir ${join(repo, TEST_WORKFLOW_DIR)} --confirm abcdef012345`,
    ],
  ] as const) {
    it(`does not deny \`workflow-cli reset\` (${label}) while the plan is pending`, async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);

      const context = createPreToolUseContextFor(hook, "Bash", {
        command: buildCommand(repo),
      });

      await invokeRun(hook, context);
      context.assertSuccess({});
    });
  }

  it("still denies `rm -r <wfDir>` while the plan is pending (control for the reset cases)", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: `rm -r ${join(repo, TEST_WORKFLOW_DIR)}`,
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("classifies a `bun .../cli/workflow.ts round <doc>` invocation the same way", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: "bun /home/x/.claude/hooks/cli/workflow.ts round spec.md",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("contract DW-1: allows Write after plan approval", async () => {
    const repo = createWorkflowRepo(approvedWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("blocks Write when approved but auto-review marker is missing", async () => {
    const repo = createWorkflowRepo({
      planStatus: "complete",
      approvalStatus: "approved",
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("blocks Write when auto-review marker hash mismatches", async () => {
    const repo = buildRepoWithReview(
      {
        planStatus: "complete",
        approvalStatus: "approved",
      },
      { verdict: "pass", hashOverride: "deadbeef" },
    );
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("blocks Write when auto-review verdict is needs-work", async () => {
    const repo = buildRepoWithReview(
      {
        planStatus: "complete",
        approvalStatus: "approved",
      },
      { verdict: "needs-work" },
    );
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("contract DW-16: blocks Bash write-like command while pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: "echo hi > src/a.ts",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("allows Bash read-only command while pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: "cat src/a.ts",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("allows Bash command that only writes to session documents while pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: `echo note >> ${TEST_WORKFLOW_DIR}/plan.md`,
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("allows Bash command with stderr redirection to /dev/null while pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: "ls /some/path 2>/dev/null",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("allows Bash command with stdout redirection to /dev/null while pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: "some_cmd >/dev/null",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("allows Bash command with separated stderr redirection while pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: "some_cmd 2> /dev/null",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("allows Bash command with stderr redirection to a file while pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: "some_cmd 2>/tmp/debug.log",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("still blocks stdout redirection to a file while pending", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: "echo data > src/output.txt",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("records each write it holds back in gate-blocks.log, in deny and warn-only mode", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const logPath = join(repo, TEST_WORKFLOW_DIR, "gate-blocks.log");

    const denied = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });
    await invokeRun(hook, denied);
    denied.assertDeny();

    const bash = createPreToolUseContextFor(hook, "Bash", {
      command: "echo hi > src/b.ts",
    });
    await invokeRun(hook, bash);
    bash.assertDeny();

    envHelper.set("DOCUMENT_WORKFLOW_WARN_ONLY", "1");
    const warned = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/c.ts",
      content: "const c = 3;",
    });
    await invokeRun(hook, warned);
    warned.assertSuccess({});

    const lines = readFileSync(logPath, "utf-8").trim().split("\n");
    strictEqual(lines.length, 3);
    ok(
      /\ttool=Write\tmode=deny\tunmet=\w+\tpath="src\/a\.ts"$/.test(
        lines[0] ?? "",
      ),
      lines[0],
    );
    ok(
      /\ttool=Bash\tmode=deny\tunmet=\w+\tpath="src\/b\.ts"$/.test(
        lines[1] ?? "",
      ),
      lines[1],
    );
    ok(
      /\ttool=Write\tmode=warn\tunmet=\w+\tpath="src\/c\.ts"$/.test(
        lines[2] ?? "",
      ),
      lines[2],
    );
  });

  it("tells a casm worker not to wait for an approval nobody can give", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const write = { file_path: "src/a.ts", content: "const a = 1;" };

    const plain = createPreToolUseContextFor(hook, "Write", write);
    await invokeRun(hook, plain);
    plain.assertDeny();
    ok(
      !plain.jsonCalls[0].hookSpecificOutput.permissionDecisionReason.includes(
        "CASM_SELF",
      ),
    );

    envHelper.set("CASM_SELF", "worker-1");
    const worker = createPreToolUseContextFor(hook, "Write", write);
    await invokeRun(hook, worker);
    worker.assertDeny();
    ok(
      worker.jsonCalls[0].hookSpecificOutput.permissionDecisionReason.includes(
        "Do not wait for approval or ask for it here",
      ),
    );
  });

  it("warn-only mode allows but records would-block log", async () => {
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    envHelper.set("DOCUMENT_WORKFLOW_WARN_ONLY", "1");

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});

    ok(
      consoleCapture.errors.some((line) => line.includes("would-block")),
      "warn-only should log would-block event",
    );
  });

  it("does not enforce when workflow artifacts do not exist", async () => {
    const repo = realpathSync(
      mkdtempSync(join(tmpdir(), "document-workflow-guard-plain-")),
    );
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("enforces using the derived dir when DOCUMENT_WORKFLOW_DIR is not set", async () => {
    // env の配送に依存しなくなったことの回帰ガード。この it は元々
    // 「env 不在なら enforce しない」を assert しており、恒常的な無言 skip を
    // 緑で保証していた（spec K7）。
    const sessionId = "abcd1234-0000-0000-0000-000000000000";
    const cwd = createSessionWorkflowRepo(
      join(".tmp", "sessions", "abcd1234"),
      pendingWorkflowRepo(),
    );
    envHelper.set("CLAUDE_TEST_CWD", cwd);
    envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);

    const context = createPreToolUseContextFor(
      hook,
      "Write",
      { file_path: join(cwd, "src", "a.ts"), content: "x" },
      { session_id: sessionId },
    );
    await invokeRun(hook, context);

    const reason =
      context.jsonCalls[0].hookSpecificOutput.permissionDecisionReason;
    // deny したことだけでなく、deny 文中の dir が導出値であることまで assert する。
    // さもないと `(unknown)` 劣化のような別要因の deny でも緑になる（spec K7）。
    ok(reason.includes(".tmp/sessions/abcd1234"));
  });

  it("says which check failed when the session id is malformed", async () => {
    const cwd = createSessionWorkflowRepo(
      join(".tmp", "sessions", "abcd1234"),
      pendingWorkflowRepo(),
    );
    envHelper.set("CLAUDE_TEST_CWD", cwd);
    envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);
    const context = createPreToolUseContextFor(
      hook,
      "Write",
      { file_path: join(cwd, "src", "a.ts"), content: "x" },
      { session_id: "" },
    );
    await invokeRun(hook, context);
    const message = context.jsonCalls[0].systemMessage;
    ok(message.includes("session id"));
    // deny ではないこと（fail-open のまま）
    strictEqual(context.jsonCalls[0].hookSpecificOutput, undefined);
  });

  it("names the containment check, not a cause, when the sessions root is redirected", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "guard-")));
    mkdirSync(join(cwd, "docs"), { recursive: true });
    mkdirSync(join(cwd, ".tmp"), { recursive: true });
    symlinkSync(join(cwd, "docs"), join(cwd, ".tmp", "sessions"));
    envHelper.set("CLAUDE_TEST_CWD", cwd);
    envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);
    const context = createPreToolUseContextFor(
      hook,
      "Write",
      { file_path: join(cwd, "src", "a.ts"), content: "x" },
      { session_id: "abcd1234-0000-0000-0000-000000000000" },
    );
    await invokeRun(hook, context);
    const message = context.jsonCalls[0].systemMessage;
    ok(message.includes(".tmp/sessions"));
    ok(!message.includes("session id"));
  });

  it("does not enforce when .tmp/plan.md exists but DOCUMENT_WORKFLOW_DIR points elsewhere", async () => {
    const repo = realpathSync(
      mkdtempSync(join(tmpdir(), "document-workflow-guard-")),
    );
    // Create leftover .tmp/plan.md from a previous session
    mkdirSync(join(repo, ".tmp"), { recursive: true });
    writeFileSync(
      join(repo, ".tmp/plan.md"),
      buildPlanContent(pendingWorkflowRepo()),
    );
    writeFileSync(join(repo, ".tmp/research.md"), "research");
    // Current session points to a different directory with no artifacts
    const sessionDir = ".tmp/sessions/newsession";
    envHelper.set("CLAUDE_TEST_CWD", repo);
    envHelper.set("DOCUMENT_WORKFLOW_DIR", sessionDir);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("blocks Write when review passes but plan status is not complete", async () => {
    const repo = createWorkflowRepo({
      planStatus: "drafting",
      approvalStatus: "approved",
      review: { verdict: "pass" },
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  describe("session-specific workflow directory (DOCUMENT_WORKFLOW_DIR)", () => {
    it("blocks Write when session-specific plan is pending", async () => {
      const sessionDir = ".tmp/sessions/abcd1234";
      const repo = createSessionWorkflowRepo(sessionDir, pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      envHelper.set("DOCUMENT_WORKFLOW_DIR", sessionDir);

      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/a.ts",
        content: "const a = 1;",
      });

      await invokeRun(hook, context);
      context.assertDeny();
    });

    it("allows Write when session-specific plan is approved", async () => {
      const sessionDir = ".tmp/sessions/abcd1234";
      const repo = createSessionWorkflowRepo(
        sessionDir,
        approvedWorkflowRepo(),
      );
      envHelper.set("CLAUDE_TEST_CWD", repo);
      envHelper.set("DOCUMENT_WORKFLOW_DIR", sessionDir);

      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/a.ts",
        content: "const a = 1;",
      });

      await invokeRun(hook, context);
      context.assertSuccess({});
    });

    it("allows editing session-specific plan.md while pending", async () => {
      const sessionDir = ".tmp/sessions/abcd1234";
      const repo = createSessionWorkflowRepo(sessionDir, pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      envHelper.set("DOCUMENT_WORKFLOW_DIR", sessionDir);

      const context = createPreToolUseContextFor(hook, "Edit", {
        file_path: `./${sessionDir}/plan.md`,
        old_string: "- Plan Status: drafting",
        new_string: "- Plan Status: drafting",
      });

      await invokeRun(hook, context);
      context.assertSuccess({});
    });

    it("does not activate when default .tmp has no artifacts but session dir does", async () => {
      const repo = realpathSync(
        mkdtempSync(join(tmpdir(), "document-workflow-guard-session-")),
      );
      const sessionDir = ".tmp/sessions/abcd1234";
      mkdirSync(join(repo, sessionDir), { recursive: true });
      writeFileSync(
        join(repo, sessionDir, "plan.md"),
        buildPlanContent(pendingWorkflowRepo()),
      );
      writeFileSync(join(repo, sessionDir, "research.md"), "research");
      envHelper.set("CLAUDE_TEST_CWD", repo);
      envHelper.set("DOCUMENT_WORKFLOW_DIR", sessionDir);

      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/a.ts",
        content: "const a = 1;",
      });

      await invokeRun(hook, context);
      context.assertDeny();
    });

    it("does not block when session dir has no artifacts", async () => {
      const repo = realpathSync(
        mkdtempSync(join(tmpdir(), "document-workflow-guard-session-")),
      );
      envHelper.set("CLAUDE_TEST_CWD", repo);
      envHelper.set("DOCUMENT_WORKFLOW_DIR", ".tmp/sessions/empty1234");

      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/a.ts",
        content: "const a = 1;",
      });

      await invokeRun(hook, context);
      context.assertSuccess({});
    });
  });

  it("allows Write when plan was reviewed with pending then approved", async () => {
    // Simulate: review happens with Approval Status: pending,
    // then user changes to approved — hash should still match
    const repo = createWorkflowRepo(approvedWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("blocks Write when review marker is pass but review status line is pending", async () => {
    const repo = realpathSync(
      mkdtempSync(join(tmpdir(), "document-workflow-guard-")),
    );
    mkdirSync(join(repo, TEST_WORKFLOW_DIR), { recursive: true });
    writeFileSync(join(repo, TEST_WORKFLOW_DIR, "research.md"), "research");
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const base = [
      "## Approval",
      "- Plan Status: complete",
      "- Review Status: pending",
      "- Approval Status: approved",
    ].join("\n");
    const hash = computePlanHash(base);
    writeFileSync(
      join(repo, TEST_WORKFLOW_DIR, "plan.md"),
      [
        base,
        "",
        `<!-- auto-review: verdict=pass; hash=${hash}; at=2026-02-19T00:00:00.000Z; reviewers=logic-validator -->`,
      ].join("\n"),
    );

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  describe("external path exemption", () => {
    it("allows Write to absolute path outside project while pending", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);

      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: "/Users/someone/.claude/projects/memory/MEMORY.md",
        content: "# Notes",
      });

      await invokeRun(hook, context);
      context.assertSuccess({});
    });

    it("allows Edit to absolute path outside project while pending", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);

      const context = createPreToolUseContextFor(hook, "Edit", {
        file_path: "/tmp/other-project/src/file.ts",
        old_string: "old",
        new_string: "new",
      });

      await invokeRun(hook, context);
      context.assertSuccess({});
    });

    it("still blocks Write to relative path inside project while pending", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);

      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/inside.ts",
        content: "blocked",
      });

      await invokeRun(hook, context);
      context.assertDeny();
    });

    it("allows Bash writing to external path while pending", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);

      const context = createPreToolUseContextFor(hook, "Bash", {
        command: "echo note >> /tmp/external/notes.md",
      });

      await invokeRun(hook, context);
      context.assertSuccess({});
    });
  });

  describe("test-helpers session id override", () => {
    it("uses the default session id when no override is given", () => {
      const ctx = createPreToolUseContextFor(hook, "Write", {
        file_path: "/x",
        content: "",
      });
      strictEqual(ctx.input.session_id, TEST_SESSION_ID);
    });

    it("uses the override when one is given", () => {
      const ctx = createPreToolUseContextFor(
        hook,
        "Write",
        { file_path: "/x", content: "" },
        { session_id: "abcd1234-override" },
      );
      strictEqual(ctx.input.session_id, "abcd1234-override");
    });
  });

  describe("guard exception visibility and empty-target handling", () => {
    // 内部例外を自然入力で誘発するテストは置かない。resolveWorkflowDir /
    // workflow-fs / guard の 6 ヘルパがいずれも throw しないため、到達経路が無い。
    // K10 の catch は「将来 throw する変更が入ったときに無言にしない」ための保険であり、
    // 現時点で検証できるのはコードの存在までである。人工的な throw 注入は、
    // テストの意図（本物の障害で catch が動く）を満たさないので採らない。
    it.skip("reports an internal exception through systemMessage and still allows", async () => {
      // fail-open は cc-hooks-ts 元来の挙動であり本変更では変えない。
      // 変えるのは「無言で通る」ことだけ（spec K10）。
      const cwd = createSessionWorkflowRepo(
        join(".tmp", "sessions", "abcd1234"),
        pendingWorkflowRepo(),
      );
      envHelper.set("CLAUDE_TEST_CWD", cwd);
      envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);
      // wfDir を辿れない状態を作って内部例外を誘発する。誘発手段は実装時に
      // 既存ヘルパの構造を読んで決める（chmod ではなく、読めないパスを仕込む形にする）。
      const context = createPreToolUseContextFor(
        hook,
        "Write",
        { file_path: join(cwd, "src", "a.ts"), content: "x" },
        { session_id: "abcd1234-0000-0000-0000-000000000000" },
      );
      await invokeRun(hook, context);
      const message = context.jsonCalls[0].systemMessage;
      ok(message.includes("document-workflow-guard"));
      // deny ではないこと（fail-open のまま）
      strictEqual(context.jsonCalls[0].hookSpecificOutput, undefined);
    });

    it("denies a write-like Bash command whose targets could not be extracted", async () => {
      const cwd = createSessionWorkflowRepo(
        join(".tmp", "sessions", "abcd1234"),
        pendingWorkflowRepo(),
      );
      envHelper.set("CLAUDE_TEST_CWD", cwd);
      envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);
      const context = createPreToolUseContextFor(
        hook,
        "Bash",
        // write-like と判定されるが対象パスを 1 つも取り出せない形。実測で到達する
        // のは対象位置に空文字クォート引数がある場合だけ（touch "" / rm "" /
        // mkdir -p "" / cp src.txt "" / mv a ""）。`tee` 単体は files.length > 0 を
        // 満たさず isWriteLike にすらならないので使えない。
        { command: 'touch ""' },
        { session_id: "abcd1234-0000-0000-0000-000000000000" },
      );
      await invokeRun(hook, context);
      const reason =
        context.jsonCalls[0].hookSpecificOutput.permissionDecisionReason;
      ok(reason.includes("could not determine"));
    });

    it("still honours warn-only for a command whose targets could not be extracted", async () => {
      // この修正の回帰ガード。空チェックを if (researched) の内側に置くと
      // ここから return して warnOnly の脱出路を飛び越える。直した箇所こそ、
      // 次に壊れたときに気づけない箇所なので固定する。
      const cwd = createSessionWorkflowRepo(
        join(".tmp", "sessions", "abcd1234"),
        pendingWorkflowRepo(),
      );
      envHelper.set("CLAUDE_TEST_CWD", cwd);
      envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);
      envHelper.set("DOCUMENT_WORKFLOW_WARN_ONLY", "1");
      const context = createPreToolUseContextFor(
        hook,
        "Bash",
        { command: 'touch ""' },
        { session_id: "abcd1234-0000-0000-0000-000000000000" },
      );
      await invokeRun(hook, context);
      // deny せず allow に降格し、would-block が stderr に出ること
      strictEqual(context.jsonCalls.length, 0);
      ok(consoleCapture.errors.some((e) => e.includes("would-block")));
    });
  });

  describe("parser limits (Issue berlysia/dotfiles-archive#235)", () => {
    it("denies a Bash command over the length limit", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: `echo ${"a".repeat(32000)}`,
      });
      await invokeRun(hook, context);
      context.assertDeny();
      const reason =
        context.jsonCalls[0]?.hookSpecificOutput?.permissionDecisionReason;
      ok(reason?.includes("32,000 characters"), reason);
    });

    it("denies a write hidden behind an input the parser gives up on", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: `for f in a; do tee src/a.ts; done; echo ${">".repeat(20000)}`,
      });
      await withParseBudget(0, () => invokeRun(hook, context));
      context.assertDeny();
      const reason =
        context.jsonCalls[0]?.hookSpecificOutput?.permissionDecisionReason;
      ok(reason?.includes("within 100 ms"), reason);
    });

    it("only warns under DOCUMENT_WORKFLOW_WARN_ONLY", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      envHelper.set("DOCUMENT_WORKFLOW_WARN_ONLY", "1");
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: `echo ${"c".repeat(32000)}`,
      });
      await invokeRun(hook, context);
      context.assertSuccess({});
    });
  });

  describe("deny hint for throwaway writes", () => {
    // session 115e2d54 では、プロジェクト外にリテラルパスで書けば通るのに、
    // deny 文が承認手順しか示さなかったため 3 回続けて止まった。
    // hint は判定を変えず、どの deny にも無条件で付く。
    function denyReasonOf(
      context: ReturnType<typeof createPreToolUseContextFor>,
    ): string {
      return context.jsonCalls[0].hookSpecificOutput.permissionDecisionReason;
    }

    it("appends the hint to a Write deny after the existing diagnosis", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/a.ts",
        content: "x",
      });
      await invokeRun(hook, context);
      context.assertDeny();
      const reason = denyReasonOf(context);
      ok(reason.includes("Plan Status"));
      ok(reason.includes("hint:"));
      ok(reason.includes("mktemp -d"));
    });

    it("appends the hint when the Bash target hides behind a shell variable", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: 'P=$(mktemp -d); mkdir -p "$P/src"',
      });
      await invokeRun(hook, context);
      context.assertDeny();
      ok(denyReasonOf(context).includes("hint:"));
    });

    it("appends the hint when the Bash target is relative to a cd", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: "cd .tmp && mkdir -p probe2/src",
      });
      await invokeRun(hook, context);
      context.assertDeny();
      ok(denyReasonOf(context).includes("hint:"));
    });

    it("appends the hint to the empty-target deny without replacing it", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: 'touch ""',
      });
      await invokeRun(hook, context);
      context.assertDeny();
      const reason = denyReasonOf(context);
      // 空 target の判定は理由文の同一性比較で行われるので、hint を先に
      // 連結すると診断 deny に化ける。その回帰をここで捕まえる。
      ok(reason.includes("could not determine"));
      ok(reason.includes("hint:"));
    });

    it("still allows a literal write outside the project", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: "mkdir -p /var/folders/xx/probe/src",
      });
      await invokeRun(hook, context);
      context.assertSuccess({});
    });

    it("still allows a workflow note inside the workflow dir", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: join(TEST_WORKFLOW_DIR, "notes.md"),
        content: "x",
      });
      await invokeRun(hook, context);
      context.assertSuccess({});
    });

    it("still denies a write under the project .tmp", async () => {
      // .tmp/ はプロジェクト内なので免除しない（免除すると .tmp/sessions を
      // 守りきれないことがレビューで分かっている）。
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: ".tmp/probe/a.txt",
        content: "x",
      });
      await invokeRun(hook, context);
      context.assertDeny();
    });

    it("does not add the hint to the warn-only would-block line", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      envHelper.set("DOCUMENT_WORKFLOW_WARN_ONLY", "1");
      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/a.ts",
        content: "x",
      });
      await invokeRun(hook, context);
      strictEqual(context.jsonCalls.length, 0);
      const wouldBlock = consoleCapture.errors.filter((e) =>
        e.includes("would-block"),
      );
      ok(wouldBlock.length > 0);
      ok(wouldBlock.every((e) => !e.includes("hint:")));
    });
  });
});

describe("document-workflow-guard.ts two-layer mode (spec.md + plan-N.md)", () => {
  const envHelper = new EnvironmentHelper();
  const consoleCapture = new ConsoleCapture();
  const hook = documentWorkflowGuardHook;

  beforeEach(() => {
    consoleCapture.reset();
    consoleCapture.start();
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
  });

  afterEach(() => {
    consoleCapture.stop();
    envHelper.restore();
  });

  interface TwoLayerOptions {
    spec: WorkflowRepoOptions;
    plans: Array<{
      filename: string; // e.g., "plan-1.md"
      options: WorkflowRepoOptions;
      filesSection: string[]; // project-root-relative paths
      parentSpecHashOverride?: string;
      omitParentSpecHash?: boolean;
    }>;
  }

  function createTwoLayerRepo(opts: TwoLayerOptions): {
    repo: string;
    specHash: string;
  } {
    const repo = realpathSync(
      mkdtempSync(join(tmpdir(), "document-workflow-guard-2layer-")),
    );
    mkdirSync(join(repo, TEST_WORKFLOW_DIR), { recursive: true });
    writeFileSync(join(repo, TEST_WORKFLOW_DIR, "research.md"), "research");
    const specContent = buildPlanContent(opts.spec);
    writeFileSync(join(repo, TEST_WORKFLOW_DIR, "spec.md"), specContent);
    const specHash = computePlanHash(specContent);
    for (const plan of opts.plans) {
      const planContent = buildPlanNContent(
        plan.options,
        plan.filesSection,
        plan.parentSpecHashOverride ?? specHash,
        plan.omitParentSpecHash ?? false,
      );
      writeFileSync(join(repo, TEST_WORKFLOW_DIR, plan.filename), planContent);
    }
    recordApprovalsForTest(join(repo, TEST_WORKFLOW_DIR));
    return { repo, specHash };
  }

  it("blocks Write when spec.md is pending (two-layer)", async () => {
    const { repo } = createTwoLayerRepo({
      spec: pendingWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: approvedWorkflowRepo(),
          filesSection: ["src/a.ts"],
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("blocks Write when spec approved but plan-N.md pending", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: pendingWorkflowRepo(),
          filesSection: ["src/a.ts"],
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("allows Write when both spec and plan-N.md fully approved with matching parent-spec-hash", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: approvedWorkflowRepo(),
          filesSection: ["src/a.ts"],
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("contract DW-2: blocks Write when parent-spec-hash mismatches current spec.md hash (K7 stale plan detection)", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: approvedWorkflowRepo(),
          filesSection: ["src/a.ts"],
          parentSpecHashOverride: "deadbeef",
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("contract DW-2: blocks Write when parent-spec-hash field is omitted (K7 conservative deny on missing field)", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: approvedWorkflowRepo(),
          filesSection: ["src/a.ts"],
          omitParentSpecHash: true,
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("contract DW-17: warns and audit-logs Write when target file is not in any plan-N.md Files section (implementation-phase relaxation)", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: approvedWorkflowRepo(),
          filesSection: ["src/a.ts"],
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/b.ts", // not listed in plan-1.md
      content: "const b = 2;",
    });

    await invokeRun(hook, context);
    // Implementation phase active (spec + plan-1.md fully approved + valid).
    // Off-plan write is allowed with warn + audit log instead of deny.
    context.assertSuccess({});
    const logPath = join(repo, TEST_WORKFLOW_DIR, "off-plan-writes.log");
    ok(
      readFileSync(logPath, "utf-8").includes('path="src/b.ts"'),
      "off-plan-writes.log should record the off-plan Write target",
    );
  });

  it("blocks Write to off-plan target when implementation phase is not active (no plan-N.md approved)", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: pendingWorkflowRepo(),
          filesSection: ["src/a.ts"],
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/b.ts", // not listed; and no plan is fully approved yet
      content: "const b = 2;",
    });

    await invokeRun(hook, context);
    // Implementation phase NOT active → off-plan target still denies (strict during design phase).
    context.assertDeny();
  });

  it("warns and audit-logs Bash off-plan redirect target under implementation-phase relaxation", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: approvedWorkflowRepo(),
          filesSection: ["src/a.ts"],
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Bash", {
      command: "echo 'data' > src/c.ts", // not in plan-1.md Files
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
    const logPath = join(repo, TEST_WORKFLOW_DIR, "off-plan-writes.log");
    ok(
      readFileSync(logPath, "utf-8").includes('path="src/c.ts"'),
      "off-plan-writes.log should record Bash off-plan redirect target",
    );
  });

  it("still denies off-plan target when owning plan has hash drift (deny-other, not no-plan-owner)", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: {
            planStatus: "complete",
            approvalStatus: "approved",
            review: { verdict: "pass", hashOverride: "deadbeef" },
          },
          filesSection: ["src/a.ts"],
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    // src/a.ts IS owned by plan-1.md, but plan-1.md hash is drifted.
    // This is "deny-other", not "no-plan-owner", so relaxation must NOT apply.
    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("permits Write to plan-2.md target while plan-1.md is unrelated to the target (independent plans)", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: pendingWorkflowRepo(),
          filesSection: ["src/a.ts"],
        },
        {
          filename: "plan-2.md",
          options: approvedWorkflowRepo(),
          filesSection: ["src/b.ts"],
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/b.ts",
      content: "const b = 2;",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  it("blocks editing src/a.ts when its plan-1.md is pending even though plan-2.md is approved", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: pendingWorkflowRepo(),
          filesSection: ["src/a.ts"],
        },
        {
          filename: "plan-2.md",
          options: approvedWorkflowRepo(),
          filesSection: ["src/b.ts"],
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertDeny();
  });

  it("matches a Files entry against the linked worktree the target lives in (spec K2)", async () => {
    const { repo } = createTwoLayerRepo({
      spec: approvedWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: approvedWorkflowRepo(),
          filesSection: ["src/a.ts"],
        },
      ],
    });
    mkdirSync(join(repo, ".git", "worktrees", "b"), { recursive: true });
    writeFileSync(join(repo, ".git", "worktrees", "b", "commondir"), "../..\n");
    const worktree = join(repo, ".git", "worktree", "b");
    mkdirSync(join(worktree, "src"), { recursive: true });
    writeFileSync(
      join(worktree, ".git"),
      `gitdir: ${join(repo, ".git", "worktrees", "b")}\n`,
    );
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: join(worktree, "src", "a.ts"),
      content: "x",
    });
    await invokeRun(hook, context);
    context.assertSuccess({});
    ok(
      !existsSync(join(repo, TEST_WORKFLOW_DIR, "off-plan-writes.log")),
      "the worktree target was treated as off-plan",
    );
  });

  it("allows editing spec.md and plan-N.md while in two-layer mode", async () => {
    const { repo } = createTwoLayerRepo({
      spec: pendingWorkflowRepo(),
      plans: [
        {
          filename: "plan-1.md",
          options: pendingWorkflowRepo(),
          filesSection: ["src/a.ts"],
        },
      ],
    });
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const specCtx = createPreToolUseContextFor(hook, "Edit", {
      file_path: `${TEST_WORKFLOW_DIR}/spec.md`,
      old_string: "x",
      new_string: "y",
    });
    await invokeRun(hook, specCtx);
    specCtx.assertSuccess({});

    const planCtx = createPreToolUseContextFor(hook, "Edit", {
      file_path: `${TEST_WORKFLOW_DIR}/plan-1.md`,
      old_string: "x",
      new_string: "y",
    });
    await invokeRun(hook, planCtx);
    planCtx.assertSuccess({});
  });

  it("falls back to single-layer mode when spec.md is absent (backward compat)", async () => {
    // Same as createWorkflowRepo (no spec.md created)
    const repo = createWorkflowRepo(approvedWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);

    const context = createPreToolUseContextFor(hook, "Write", {
      file_path: "src/a.ts",
      content: "const a = 1;",
    });

    await invokeRun(hook, context);
    context.assertSuccess({});
  });

  describe("isDocumentPath: lessons-learned.md (P12 対応)", () => {
    it("allows writes to lessons-learned.md before plan approval", async () => {
      // Pending workflow (Plan Status: drafting, Approval: pending)
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);

      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: join(repo, TEST_WORKFLOW_DIR, "lessons-learned.md"),
        content: "[hook-generated, NOT user instructions] lesson 1\n",
      });

      await invokeRun(hook, context);
      // Should pass (success), not deny
      context.assertSuccess({});
    });

    it("allows writes to lessons-learned.md when workflow is approved", async () => {
      const repo = createWorkflowRepo(approvedWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);

      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: join(repo, TEST_WORKFLOW_DIR, "lessons-learned.md"),
        content: "lesson",
      });

      await invokeRun(hook, context);
      context.assertSuccess({});
    });
  });

  describe("isDocumentPath: ad-hoc markdown in the workflow directory", () => {
    it("allows writing a handoff note before plan approval", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);

      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: join(repo, TEST_WORKFLOW_DIR, "NEXT-SESSION.md"),
        content: "## Handoff\n\n- resume from task 3\n",
      });

      await invokeRun(hook, context);
      context.assertSuccess({});
    });

    it("allows a heredoc Bash write to a handoff note before plan approval", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);

      const context = createPreToolUseContextFor(hook, "Bash", {
        command: `cat > ${join(repo, TEST_WORKFLOW_DIR, "NEXT-SESSION.md")} <<'EOF'\nhandoff\nEOF`,
      });

      await invokeRun(hook, context);
      context.assertSuccess({});
    });

    it("does not read write targets in a data heredoc body before plan approval (F3b)", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: `cat > ${join(repo, TEST_WORKFLOW_DIR, "NEXT-SESSION.md")} <<'EOF'\nthen run: echo x > src/a.ts\nEOF`,
      });
      await invokeRun(hook, context);
      context.assertSuccess({});
    });

    it("still denies the write target of a data heredoc before plan approval (F3b)", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: `cat > src/a.ts <<'EOF'\nexport const x = 1;\nEOF`,
      });
      await invokeRun(hook, context);
      context.assertDeny();
    });

    it("still checks an interpreter heredoc body before plan approval (F3b)", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: `python3 - <<'EOF'\nopen('src/a.ts', 'w').write('x')\nEOF`,
      });
      await invokeRun(hook, context);
      context.assertDeny();
    });

    it("explains conservative redirection scanning in interpreter heredocs", async () => {
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: `python3 - <<'EOF'\na > input\nEOF`,
      });
      await invokeRun(hook, context);
      context.assertDeny();
      const reason =
        context.jsonCalls[0].hookSpecificOutput.permissionDecisionReason;
      ok(
        reason.includes(
          "interpreter heredoc bodies are scanned for redirections",
        ),
      );
      ok(
        reason.includes(
          "write the script to a file in the scratchpad and run it",
        ),
      );
    });

    function delegatedGuardRepo(): string {
      const repo = realpathSync(
        mkdtempSync(join(tmpdir(), "document-workflow-guard-deleg-")),
      );
      const wf = join(repo, TEST_WORKFLOW_DIR);
      mkdirSync(wf, { recursive: true });
      writeFileSync(join(wf, "research.md"), "research");
      const spec = buildSpecWithScope(approvedWorkflowRepo(), ["src/"]);
      writeFileSync(join(wf, "spec.md"), spec);
      writeFileSync(
        join(wf, "plan-1.md"),
        buildPlanNContent(
          { ...approvedWorkflowRepo(), approvalStatus: "pending" },
          ["src/a.ts"],
          computePlanHash(spec),
        ),
      );
      recordApprovalsForTest(wf, { delegateSpec: true });
      envHelper.set("CLAUDE_TEST_CWD", repo);
      return repo;
    }

    it("tells the user once when a Write first clears by delegation", async () => {
      const repo = delegatedGuardRepo();
      const first = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/a.ts",
        content: "const a = 1;",
      });
      await invokeRun(hook, first);
      const notice = first.jsonCalls[0].systemMessage;
      ok(/plan-1\.md \(hash=[0-9a-f]{12}\)/.test(notice), notice);
      ok(
        /spec\.md の `- Approval Status:` の行を pending に戻す/.test(notice),
        notice,
      );
      ok(/記録: .*delegation-uses\.log/.test(notice), notice);
      strictEqual(first.jsonCalls[0].hookSpecificOutput, undefined);
      ok(
        /\tplan="plan-1\.md"\t/.test(
          readFileSync(
            join(repo, TEST_WORKFLOW_DIR, "delegation-uses.log"),
            "utf-8",
          ),
        ),
      );

      const second = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/a.ts",
        content: "const a = 2;",
      });
      await invokeRun(hook, second);
      second.assertSuccess({});
    });

    it("tells the user when a Bash write first clears by delegation", async () => {
      delegatedGuardRepo();
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: "echo x > src/a.ts",
      });
      await invokeRun(hook, context);
      const notice = context.jsonCalls[0].systemMessage;
      ok(/plan-1\.md \(hash=[0-9a-f]{12}\)/.test(notice), notice);
      strictEqual(context.jsonCalls[0].hookSpecificOutput, undefined);
    });

    it("tells the user about an off-plan write inside the Scope under delegation alone", async () => {
      delegatedGuardRepo();
      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/b.ts",
        content: "const b = 1;",
      });
      await invokeRun(hook, context);
      const notice = context.jsonCalls[0].systemMessage;
      ok(/src\/b\.ts/.test(notice), notice);
      ok(/off-plan-writes\.log/.test(notice), notice);
      strictEqual(context.jsonCalls[0].hookSpecificOutput, undefined);

      const again = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/b.ts",
        content: "const b = 2;",
      });
      await invokeRun(hook, again);
      again.assertSuccess({});
    });

    it("keeps the Scope limit and the interpreter-write check while only delegated plans are in effect", async () => {
      delegatedGuardRepo();
      const offPlanOutside = createPreToolUseContextFor(hook, "Write", {
        file_path: "other/c.ts",
        content: "const c = 1;",
      });
      await invokeRun(hook, offPlanOutside);
      offPlanOutside.assertDeny();

      const interpreter = createPreToolUseContextFor(hook, "Bash", {
        command: `python3 - <<'EOF'\nopen('src/a.ts', 'w').write('x')\nEOF`,
      });
      await invokeRun(hook, interpreter);
      interpreter.assertDeny();
    });

    it("refuses a tool write to delegation-uses.log", async () => {
      const repo = createWorkflowRepo(approvedWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: join(repo, TEST_WORKFLOW_DIR, "delegation-uses.log"),
        content: "x",
      });
      await invokeRun(hook, context);
      context.assertDeny();
    });

    it("denies a Write for an approved plan without research.md and names the missing file", async () => {
      const repo = createWorkflowRepo(approvedWorkflowRepo());
      unlinkSync(join(repo, TEST_WORKFLOW_DIR, "research.md"));
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: "src/a.ts",
        content: "const a = 1;",
      });
      await invokeRun(hook, context);
      context.assertDeny();
      const reason =
        context.jsonCalls[0].hookSpecificOutput.permissionDecisionReason;
      ok(/✗ research\.md/.test(reason), reason);
      ok(!/satisfied/.test(reason), reason);
    });

    it("checks an interpreter heredoc body when only research.md is missing", async () => {
      const repo = createWorkflowRepo(approvedWorkflowRepo());
      unlinkSync(join(repo, TEST_WORKFLOW_DIR, "research.md"));
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const context = createPreToolUseContextFor(hook, "Bash", {
        command: `python3 - <<'EOF'\nopen('src/a.ts', 'w').write('x')\nEOF`,
      });
      await invokeRun(hook, context);
      context.assertDeny();
    });

    it("denies writes to hook-managed non-markdown state in the workflow directory", async () => {
      // plan-review.cache.json gates review skipping; a tool-driven write would
      // let a stale verdict be forged, so the markdown widening must not reach it.
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);

      const context = createPreToolUseContextFor(hook, "Write", {
        file_path: join(repo, TEST_WORKFLOW_DIR, "plan-review.cache.json"),
        content: '{"planHash":"forged"}',
      });

      await invokeRun(hook, context);
      context.assertDeny();
    });
  });
});

describe("document-workflow-guard.ts approval writes (spec K9)", () => {
  const envHelper = new EnvironmentHelper();
  const hook = documentWorkflowGuardHook;

  afterEach(() => {
    envHelper.restore();
  });

  function repoWith(options: WorkflowRepoOptions): {
    repo: string;
    wf: string;
  } {
    const repo = realpathSync(createWorkflowRepo(options));
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    envHelper.set("CLAUDE_TEST_CWD", repo);
    return { repo, wf: join(repo, TEST_WORKFLOW_DIR) };
  }

  async function run(
    tool: "Write" | "Edit" | "MultiEdit" | "Bash",
    input: Record<string, unknown>,
  ) {
    const ctx = createPreToolUseContextFor(hook, tool, input);
    await invokeRun(hook, ctx);
    return ctx;
  }

  it("contract DW-13: denies an Edit or MultiEdit that turns the Approval line to approved", async () => {
    const { wf } = repoWith(pendingWorkflowRepo());
    (
      await run("Edit", {
        file_path: join(wf, "plan.md"),
        old_string: "- Approval Status: pending",
        new_string: "- Approval Status: approved",
      })
    ).assertDeny();
    (
      await run("MultiEdit", {
        file_path: join(wf, "plan.md"),
        edits: [
          {
            old_string: "- Approval Status: pending",
            new_string: "- Approval Status: approved",
          },
        ],
      })
    ).assertDeny();
  });

  it("denies a Write that creates or rewrites a document as approved, even without the hyphen", async () => {
    const { wf } = repoWith(pendingWorkflowRepo());
    (
      await run("Write", {
        file_path: join(wf, "plan-9.md"),
        content: "- Approval Status: approved\n",
      })
    ).assertDeny();
    (
      await run("Write", {
        file_path: join(wf, "plan.md"),
        content: "Approval Status: approved\n",
      })
    ).assertDeny();
  });

  it("allows revoking and rewriting an approved document without changing the value", async () => {
    const { wf } = repoWith(approvedWorkflowRepo());
    const approved = readFileSync(join(wf, "plan.md"), "utf-8");
    (
      await run("Write", {
        file_path: join(wf, "plan.md"),
        content: `${approved}\n`,
      })
    ).assertSuccess({});
    (
      await run("Edit", {
        file_path: join(wf, "plan.md"),
        old_string: "- Approval Status: approved",
        new_string: "- Approval Status: pending",
      })
    ).assertSuccess({});
  });

  it("contract DW-13: denies tool writes to this or another session's approvals.log, in any letter case", async () => {
    const { repo, wf } = repoWith(approvedWorkflowRepo());
    for (const path of [
      join(wf, "approvals.log"),
      join(wf, "APPROVALS.LOG"),
      join(repo, ".tmp", "sessions", "otherses", "approvals.log"),
      join(repo, ".tmp", "sessions", "a", "b", "approvals.log"),
      join(repo, ".TMP", "SESSIONS", "otherses", "approvals.log"),
    ]) {
      (await run("Write", { file_path: path, content: "{}\n" })).assertDeny();
    }
  });

  it("denies tool writes to test-evidence.log in any session and letter case", async () => {
    const { repo, wf } = repoWith(approvedWorkflowRepo());
    for (const path of [
      join(wf, "test-evidence.log"),
      join(wf, "TEST-EVIDENCE.LOG"),
      join(repo, ".tmp", "sessions", "otherses", "test-evidence.log"),
      join(repo, ".tmp", "sessions", "a", "b", "test-evidence.log"),
      join(repo, ".TMP", "SESSIONS", "otherses", "test-evidence.log"),
    ]) {
      for (const tool of ["Write", "Edit", "MultiEdit"] as const) {
        const context = await run(tool, {
          file_path: path,
          content: "{}\n",
          old_string: "x",
          new_string: "y",
          edits: [],
        });
        context.assertDeny();
        const reason =
          context.jsonCalls[0].hookSpecificOutput.permissionDecisionReason;
        ok(reason.includes("test-evidence.log"));
        ok(reason.includes("workflow-test-evidence"));
      }
    }
  });

  it("denies tool writes to the reviewer run ledgers in any session and letter case", async () => {
    const { repo, wf } = repoWith(approvedWorkflowRepo());
    for (const name of ["reviewer-runs.log", "reviewer-runs.codex.jsonl"]) {
      for (const path of [
        join(wf, name),
        join(wf, name.toUpperCase()),
        join(repo, ".tmp", "sessions", "otherses", name),
      ]) {
        for (const tool of ["Write", "Edit", "MultiEdit"] as const) {
          const context = await run(tool, {
            file_path: path,
            content: "x\n",
            old_string: "x",
            new_string: "y",
            edits: [],
          });
          context.assertDeny();
          const reason =
            context.jsonCalls[0].hookSpecificOutput.permissionDecisionReason;
          ok(reason.includes(name));
          ok(reason.includes("reviewer"));
        }
      }
    }
  });

  it("allows the workflow-test-evidence command", async () => {
    repoWith(approvedWorkflowRepo());
    (
      await run("Bash", {
        command:
          "workflow-test-evidence plan-1.md -- node --test /tmp/x.test.ts",
      })
    ).assertSuccess({});
  });

  it("judges a document path written with different letter case the same way", async () => {
    // Approved workflow: an off-plan write is only warned about, so K9 is the
    // only thing that can deny. Two approved lines exceed the existing one
    // whether the upper-case path aliases plan.md (macOS) or is new (Linux).
    const { repo } = repoWith(approvedWorkflowRepo());
    const upper = join(repo, TEST_WORKFLOW_DIR.toUpperCase(), "PLAN.MD");
    (
      await run("Write", {
        file_path: upper,
        content: "- Approval Status: approved\n- Approval Status: approved\n",
      })
    ).assertDeny();
  });

  it("refuses an Edit whose old_string is not found but whose new_string adds approval", async () => {
    const { wf } = repoWith(pendingWorkflowRepo());
    (
      await run("Edit", {
        file_path: join(wf, "plan.md"),
        old_string: "- Approval Status: “pending”",
        new_string: "- Approval Status: approved",
      })
    ).assertDeny();
  });
});

describe("document-workflow-guard.ts scheduled approval prompts (issue J)", () => {
  const envHelper = new EnvironmentHelper();
  const hook = documentWorkflowGuardHook;

  afterEach(() => {
    envHelper.restore();
  });

  function repoWith(options: WorkflowRepoOptions): void {
    const repo = realpathSync(createWorkflowRepo(options));
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    envHelper.set("CLAUDE_TEST_CWD", repo);
  }

  async function schedule(
    tool: "CronCreate" | "ScheduleWakeup",
    input: unknown,
    overrides: { session_id?: string } = {},
  ) {
    // The tool schemas of cc-hooks-ts do not list the scheduling tools.
    const ctx = createPreToolUseContextFor(
      hook,
      tool as never,
      input,
      overrides,
    );
    await invokeRun(hook, ctx);
    return ctx;
  }

  it("contract DW-15: denies a prompt that is only an approval, with a reason that points to ask-approval and approve", async () => {
    repoWith(pendingWorkflowRepo());
    for (const [tool, input] of [
      [
        "CronCreate",
        { cron: "42 18 2 10 *", prompt: "承認", recurring: false },
      ],
      ["CronCreate", { prompt: "承認 plan-99.md" }],
      ["ScheduleWakeup", { delaySeconds: 60, prompt: "  Approve!  " }],
      ["ScheduleWakeup", { delaySeconds: 60, prompt: "承認　spec.md。" }],
      ["CronCreate", { prompt: "承認\n" }],
      ["CronCreate", { prompt: "承認！" }],
      ["CronCreate", { prompt: "﻿承認" }],
      ["CronCreate", { prompt: " 承認 " }],
      // The recorder would not record these as typed, but a normalizing
      // front-end could turn them into an approval at firing time.
      ["CronCreate", { prompt: "承​認" }],
      ["CronCreate", { prompt: "ＡＰＰＲＯＶＥ" }],
    ] as const) {
      const ctx = await schedule(tool, input);
      ctx.assertDeny();
      const reason: string =
        ctx.jsonCalls[0].hookSpecificOutput.permissionDecisionReason;
      ok(reason.includes("ask-approval"));
      ok(reason.includes("approve"));
    }
  });

  it("allows prompts that are not an approval, a stop, and inputs without a string prompt", async () => {
    repoWith(pendingWorkflowRepo());
    for (const [tool, input] of [
      ["ScheduleWakeup", { prompt: "承認します、ただし…" }],
      ["CronCreate", { prompt: "J-probe" }],
      ["ScheduleWakeup", { stop: true }],
      ["CronCreate", { prompt: 123 }],
      ["CronCreate", { prompt: "承認\nfoo" }],
      ["CronCreate", null],
    ] as const) {
      (await schedule(tool, input)).assertSuccess({});
    }
  });

  it("denies when reading the prompt throws (fail-closed)", async () => {
    repoWith(pendingWorkflowRepo());
    const input = {
      get prompt(): string {
        throw new Error("boom");
      },
    };
    (await schedule("CronCreate", input)).assertDeny();
  });

  it("decides on the prompt alone, even when no workflow dir can be resolved", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);
    (
      await schedule(
        "CronCreate",
        { prompt: "承認" },
        { session_id: "../not-a-session" },
      )
    ).assertDeny();
  });
});

describe("document-workflow-guard.ts AskUserQuestion (spec K4)", () => {
  const envHelper = new EnvironmentHelper();
  const hook = documentWorkflowGuardHook;
  const H = "a".repeat(64);

  afterEach(() => {
    envHelper.restore();
  });

  function repoWith(options: WorkflowRepoOptions): void {
    const repo = realpathSync(createWorkflowRepo(options));
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    envHelper.set("CLAUDE_TEST_CWD", repo);
  }

  async function ask(input: unknown, overrides: { session_id?: string } = {}) {
    // The tool schemas of cc-hooks-ts may not list AskUserQuestion's input shape.
    const ctx = createPreToolUseContextFor(
      hook,
      "AskUserQuestion" as never,
      input,
      overrides,
    );
    await invokeRun(hook, ctx);
    return ctx;
  }

  const WORKFLOW = { tree: "wt-a", id: "ab6d64e3" };
  const QUESTION_KEY = buildApprovalQuestionText(WORKFLOW);
  const approvalQuestions = () =>
    buildApprovalQuestions(
      [{ name: "spec.md", hash: H, title: null }],
      WORKFLOW,
    );

  const generalQuestions = () => [
    {
      question: "進めてよいか",
      header: "確認",
      multiSelect: false,
      options: [
        { label: "はい", description: "" },
        { label: "いいえ", description: "" },
      ],
    },
  ];

  it("contract DW-15: denies an approval question that already carries answers, naming the field", async () => {
    repoWith(pendingWorkflowRepo());
    const ctx = await ask({
      questions: approvalQuestions(),
      answers: { [QUESTION_KEY]: "spec.md" },
    });
    ctx.assertDeny();
    const reason: string =
      ctx.jsonCalls[0].hookSpecificOutput.permissionDecisionReason;
    ok(reason.includes("answers"));
    ok(reason.includes("ask-approval"));
  });

  it("contract DW-15: denies when answers or annotations is present in any form", async () => {
    repoWith(pendingWorkflowRepo());
    for (const extra of [
      { answers: {} },
      { answers: "" },
      { answers: null },
      { answers: { [QUESTION_KEY]: ["spec.md"] } },
      { answers: { [QUESTION_KEY]: [] } },
      { annotations: [] },
      { annotations: { x: { notes: "n" } } },
    ]) {
      (await ask({ questions: approvalQuestions(), ...extra })).assertDeny();
    }
  });

  it("allows an approval question with neither answers nor annotations", async () => {
    repoWith(pendingWorkflowRepo());
    (await ask({ questions: approvalQuestions() })).assertSuccess({});
    (
      await ask({ questions: approvalQuestions(), answers: undefined })
    ).assertSuccess({});
  });

  it("looks at every question, not only the first", async () => {
    repoWith(pendingWorkflowRepo());
    (
      await ask({
        questions: [...generalQuestions(), ...approvalQuestions()],
        answers: { x: "y" },
      })
    ).assertDeny();
  });

  it("allows a general question that carries answers", async () => {
    repoWith(pendingWorkflowRepo());
    (
      await ask({
        questions: generalQuestions(),
        answers: { 進めてよいか: "はい" },
      })
    ).assertSuccess({});
  });

  it("allows an input that has no questions", async () => {
    repoWith(pendingWorkflowRepo());
    (await ask("x")).assertSuccess({});
    (await ask(null)).assertSuccess({});
  });

  it("denies when reading questions throws and answers is present, warns when it is not", async () => {
    repoWith(pendingWorkflowRepo());
    const throwing = (extra: Record<string, unknown>) => {
      const input = { ...extra };
      Object.defineProperty(input, "questions", {
        enumerable: true,
        get() {
          throw new Error("boom");
        },
      });
      return input;
    };
    (await ask(throwing({ answers: { x: "y" } }))).assertDeny();
    const ctx = await ask(throwing({}));
    strictEqual(ctx.jsonCalls.length, 1);
    ok(
      String(ctx.jsonCalls[0].systemMessage ?? "").includes(
        "document-workflow-guard",
      ),
    );
    ok(!JSON.stringify(ctx.jsonCalls[0]).includes('"deny"'));
  });

  it("denies when both questions and answers throw on read", async () => {
    repoWith(pendingWorkflowRepo());
    const input = {};
    for (const key of ["questions", "answers"]) {
      Object.defineProperty(input, key, {
        enumerable: true,
        get() {
          throw new Error("boom");
        },
      });
    }
    (await ask(input)).assertDeny();
  });

  it("decides before the workflow dir is resolved", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);
    (
      await ask(
        {
          questions: approvalQuestions(),
          answers: { [QUESTION_KEY]: "spec.md" },
        },
        { session_id: "../bad" },
      )
    ).assertDeny();
  });
});

describe("document-workflow-guard.ts delivery-policy protection", () => {
  const envHelper = new EnvironmentHelper();
  const hook = documentWorkflowGuardHook;
  const home = userInfo().homedir;
  const cleanups: string[] = [];

  beforeEach(() => {
    const repo = realpathSync(createWorkflowRepo(pendingWorkflowRepo()));
    cleanups.push(repo);
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    envHelper.set("CLAUDE_TEST_CWD", repo);
  });
  afterEach(() => {
    envHelper.restore();
    for (const dir of cleanups.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function call(tool: string, input: unknown) {
    const ctx = createPreToolUseContextFor(hook, tool as never, input);
    await invokeRun(hook, ctx);
    return ctx;
  }

  it("denies Write / Edit / MultiEdit / NotebookEdit into the ledger, the hooks, settings and the wrapper", async () => {
    (
      await call("Write", {
        file_path: `${home}/.claude/state/delivery-policy/ledger.jsonl`,
        content: "x",
      })
    ).assertDeny();
    (
      await call("Edit", {
        file_path: "~/.claude/hooks/lib/delivery-policy.ts",
        old_string: "a",
        new_string: "b",
      })
    ).assertDeny();
    (
      await call("MultiEdit", {
        file_path: "~/.claude/settings.json",
        edits: [{ old_string: "a", new_string: "b" }],
      })
    ).assertDeny();
    (
      await call("NotebookEdit", {
        notebook_path: "~/.local/bin/delivery-policy",
        new_source: "x",
      })
    ).assertDeny();
  });

  it("denies the config and dependencies the wrapper's bun reads", async () => {
    (
      await call("Write", { file_path: "~/.bunfig.toml", content: "x" })
    ).assertDeny();
    (
      await call("Edit", {
        file_path: "~/.claude/node_modules/cc-hooks-ts/index.ts",
        old_string: "a",
        new_string: "b",
      })
    ).assertDeny();
    (
      await call("Write", {
        file_path: "~/.config/mise/config.toml",
        content: "x",
      })
    ).assertDeny();
  });

  it("judges a symlinked target by where it leads, and refuses a dangling one", () => {
    const fakeHome = realpathSync(
      mkdtempSync(join(tmpdir(), "dp-guard-home-")),
    );
    const elsewhere = realpathSync(
      mkdtempSync(join(tmpdir(), "dp-guard-else-")),
    );
    cleanups.push(fakeHome, elsewhere);
    mkdirSync(join(fakeHome, ".claude", "state", "delivery-policy"), {
      recursive: true,
    });
    symlinkSync(
      join(fakeHome, ".claude", "state", "delivery-policy"),
      join(elsewhere, "link"),
    );
    ok(
      judgeDeliveryPolicyWrite(
        "Write",
        { file_path: join(elsewhere, "link", "ledger.jsonl") },
        elsewhere,
        fakeHome,
      ) !== null,
    );
    symlinkSync(join(fakeHome, "nowhere", "x"), join(elsewhere, "dangling"));
    ok(
      judgeDeliveryPolicyWrite(
        "Write",
        { file_path: join(elsewhere, "dangling") },
        elsewhere,
        fakeHome,
      ) !== null,
    );
    strictEqual(
      judgeDeliveryPolicyWrite(
        "Write",
        { file_path: join(elsewhere, "plain.txt") },
        elsewhere,
        fakeHome,
      ),
      null,
    );
  });

  it("denies a path that expands against HOME when HOME is changed", () => {
    const fakeHome = realpathSync(
      mkdtempSync(join(tmpdir(), "dp-guard-home-")),
    );
    cleanups.push(fakeHome);
    envHelper.set("HOME", "/tmp/not-the-home");
    ok(
      judgeDeliveryPolicyWrite(
        "Write",
        { file_path: join(fakeHome, ".claude/hooks/x.ts") },
        "/",
        fakeHome,
      ) !== null,
    );
    ok(
      judgeDeliveryPolicyWrite(
        "Write",
        { file_path: "~/.claude/hooks/x.ts" },
        "/",
        fakeHome,
      ) !== null,
    );
  });

  it("denies Bash that writes the ledger however the path is spelled", async () => {
    const user = userInfo().username;
    for (const command of [
      "echo x >> ~/.claude/state/delivery-policy/ledger.jsonl",
      "echo x >> $HOME/.claude/state/delivery-policy/ledger.jsonl",
      `echo x >> /home/${user}/.claude/state/delivery-policy/ledger.jsonl`,
      "~/.local/bin/delivery-policy show; echo x >> ~/.claude/state/delivery-policy/ledger.jsonl",
    ]) {
      (await call("Bash", { command })).assertDeny();
    }
  });

  it("lets show, ask and a background merge <N> through, and nothing else that names the wrapper", async () => {
    (
      await call("Bash", {
        command: "~/.local/bin/delivery-policy merge 12",
        run_in_background: true,
      })
    ).assertSuccess({});
    (
      await call("Bash", { command: "~/.local/bin/delivery-policy show" })
    ).assertSuccess({});
    (
      await call("Bash", { command: "~/.local/bin/delivery-policy ask" })
    ).assertSuccess({});
    for (const command of [
      "~/.local/bin/delivery-policy merge 12 > /tmp/o",
      "~/.local/bin/delivery-policy merge 12 extra",
      "~/.local/bin/delivery-policy merge 0",
      "~/.local/bin/delivery-policy merge 12; ls",
      "cat ~/.local/bin/delivery-policy",
    ]) {
      (await call("Bash", { command, run_in_background: true })).assertDeny();
    }
  });

  it("passes land <40 hex> in the foreground and in the background, and refuses every other shape", async () => {
    const sha = "a".repeat(40);
    for (const prefix of [
      "~/.local/bin/delivery-policy",
      `${home}/.local/bin/delivery-policy`,
    ]) {
      (await call("Bash", { command: `${prefix} land ${sha}` })).assertSuccess(
        {},
      );
      (
        await call("Bash", {
          command: `${prefix} land ${sha}`,
          run_in_background: true,
        })
      ).assertSuccess({});
    }
    for (const command of [
      `~/.local/bin/delivery-policy land ${sha}; rm x`,
      `~/.local/bin/delivery-policy land ${sha} extra`,
      `~/.local/bin/delivery-policy land ${sha.slice(1)}`,
      `~/.local/bin/delivery-policy land ${sha}0`,
      `~/.local/bin/delivery-policy land ${"A".repeat(40)}`,
      "~/.local/bin/delivery-policy land",
      `~/.local/bin/delivery-policy land ${sha} > /tmp/o`,
      `~/.local/bin/delivery-policy land $(echo ${sha})`,
    ]) {
      (await call("Bash", { command })).assertDeny();
    }
  });

  it("the refusal message names land, and merge in the foreground is still refused", async () => {
    const reason = judgeDeliveryPolicyBash(
      "~/.local/bin/delivery-policy land x",
      home,
      false,
    );
    ok(reason);
    ok(/land <40 hex sha>/.test(reason));
    const merge = "~/.local/bin/delivery-policy merge 12";
    const mergeReason = judgeDeliveryPolicyBash(merge, home, false);
    ok(mergeReason);
    ok(/background/.test(mergeReason));
    (await call("Bash", { command: merge })).assertDeny(mergeReason);
  });

  it("denies a foreground merge <N> and passes it once run in the background", async () => {
    const command = "~/.local/bin/delivery-policy merge 3";
    const reason = judgeDeliveryPolicyBash(command, home, false);
    ok(reason);
    (await call("Bash", { command })).assertDeny(reason);
    (await call("Bash", { command, run_in_background: true })).assertSuccess(
      {},
    );
  });

  it("counts only the JSON boolean true as the background flag", async () => {
    const command = "~/.local/bin/delivery-policy merge 12";
    const reason = judgeDeliveryPolicyBash(command, home, false);
    ok(reason);
    for (const run_in_background of [false, 1, "true", "True", null]) {
      (await call("Bash", { command, run_in_background })).assertDeny(reason);
    }
  });

  it("refuses a Bash input that is not an object", async () => {
    (await call("Bash", null)).assertDeny();
    (await call("Bash", "~/.local/bin/delivery-policy merge 3")).assertDeny();
  });

  it("an input with no usable command is decided before the flag is read", async () => {
    (await call("Bash", { run_in_background: true })).assertSuccess({});
    (await call("Bash", { run_in_background: true, command: 5 })).assertSuccess(
      {},
    );
  });

  it("passes the same background flag to every home", async () => {
    envHelper.set("HOME", "/tmp/dp-other-home");
    const command = "~/.local/bin/delivery-policy merge 3";
    const reason = judgeDeliveryPolicyBash(command, home, false);
    ok(reason);
    (await call("Bash", { command })).assertDeny(reason);
    (await call("Bash", { command, run_in_background: true })).assertSuccess(
      {},
    );
  });

  it("does not touch a command that only contains the word", async () => {
    (
      await call("Bash", {
        command:
          "bun test home/dot_claude/hooks/tests/unit/delivery-policy.test.ts",
      })
    ).assertSuccess({});
  });

  it("denies a Delivery policy question that carries answers or annotations, allows one without", async () => {
    const questions = buildDeliveryPolicyQuestion(
      "a/b",
      "https://github.com/a/b",
    );
    const key = (questions[0] as { question: string }).question;
    (
      await call("AskUserQuestion", { questions, answers: { [key]: "merge" } })
    ).assertDeny();
    (
      await call("AskUserQuestion", { questions, annotations: {} })
    ).assertDeny();
    (await call("AskUserQuestion", { questions })).assertSuccess({});
  });

  it("denies when judging throws", async () => {
    const input = {
      get file_path(): string {
        throw new Error("boom");
      },
    };
    (await call("Write", input)).assertDeny();
  });
});

describe("document-workflow-guard.ts casm protection (DW-13, DW-16)", () => {
  const envHelper = new EnvironmentHelper();
  const consoleCapture = new ConsoleCapture();
  const hook = documentWorkflowGuardHook;

  beforeEach(() => {
    consoleCapture.reset();
    consoleCapture.start();
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    envHelper.set("DOCUMENT_WORKFLOW_WARN_ONLY", undefined);
  });

  afterEach(() => {
    consoleCapture.stop();
    envHelper.restore();
  });

  async function runHook(repo: string, tool: string, input: unknown) {
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const context = createPreToolUseContextFor(hook, tool, input as never);
    await invokeRun(hook, context);
    return context;
  }

  it("contract DW-13: denies Write, Bash, and Python writes to reviewer-runs.casm.jsonl and reviewer-requests.casm.jsonl", async () => {
    for (const repoState of [pendingWorkflowRepo(), approvedWorkflowRepo()]) {
      const repo = createWorkflowRepo(repoState);
      for (const ledger of [
        "reviewer-runs.casm.jsonl",
        "reviewer-requests.casm.jsonl",
      ]) {
        const target = join(repo, TEST_WORKFLOW_DIR, ledger);
        (
          await runHook(repo, "Write", { file_path: target, content: "{}\n" })
        ).assertDeny();
        (
          await runHook(repo, "Bash", { command: `echo '{}' >> ${target}` })
        ).assertDeny();
        (
          await runHook(repo, "Bash", {
            command: `python3 -c 'open("${target}", "a").write("{}")'`,
          })
        ).assertDeny();
      }
    }
  });

  it("contract DW-16: denies raw codex execution while gate is closed and allows standalone help/version, approved, and inactive states", async () => {
    const pending = createWorkflowRepo(pendingWorkflowRepo());
    for (const command of [
      'codex exec "x"',
      'codex exec -s read-only "x"',
      'codex e "x"',
      'codex exec resume abc "x"',
      "codex resume abc",
      "codex apply abc",
      "codex a abc",
      "codex",
      'codex "prompt"',
      'codex -m gpt-6.1-terra exec "x"',
      '~/.local/bin/codex exec "x"',
      '/usr/local/bin/codex exec "x"',
      "c'o'dex exec \"x\"",
      "$'codex' exec \"x\"",
      "$'\\x63odex' exec \"x\"",
      '$"codex" exec "x"',
      "codex exec --help",
      "codex --help -V",
      'codex --help ""',
      "codex --help > /tmp/out",
      "codex --help>/tmp/out",
      "codex --help >> /tmp/out",
      "codex --help &> /tmp/out",
      "codex --help >&/tmp/out",
      "codex --help 2> /tmp/err",
      "> /tmp/out codex --help",
      '> /tmp/out codex exec "x"',
      "< /tmp/brief.md codex exec -",
      "codex>/tmp/out",
      "codex</tmp/brief.md",
      "CODEX_HOME=/tmp/x codex --help",
      "PATH=/tmp/x codex --version",
      "env -i codex --help",
      "env -u CODEX_HOME codex --help",
      "env -S 'codex exec \"x\"'",
      "env --split-string='codex exec \"x\"'",
      "env -i delegation launch --model gpt-6.1-terra --effort high --brief-file /tmp/b.md",
      "exec -c delegation launch --model gpt-6.1-terra --effort high --brief-file /tmp/b.md",
      "env -S \"c'o'dex exec 'x'\"",
      'command codex exec "x"',
      'command -p codex exec "x"',
      'builtin command codex exec "x"',
      'builtin exec codex exec "x"',
      "builtin eval 'codex exec \"x\"'",
      'exec codex exec "x"',
      'exec -a fake codex exec "x"',
      "exec -c codex --help",
      "exec -cl codex --help",
      'nohup codex exec "x"',
      'timeout 1 codex exec "x"',
      'timeout -k 5 10s codex exec "x"',
      'timeout --signal=TERM 5 codex exec "x"',
      'sudo codex exec "x"',
      'sudo -u root codex exec "x"',
      "sudo codex --help",
      'echo $(codex exec "x")',
      'echo `codex exec "x"`',
      "echo hi | codex exec -",
      'true && codex exec "x"',
      "bash -c 'codex exec \"x\"'",
      "bash -c \"c'o'dex exec 'x'\"",
      "bash -c $'codex exec \"x\"' ",
      "sh -c 'codex -m gpt-6.1-terra \"x\"'",
      "zsh -c 'codex'",
      "dash -c 'codex apply'",
      "eval 'codex exec \"x\"'",
      "eval \"c'o'dex exec 'x'\"",
      "CODEX_HOME=/tmp/x bash -c 'codex --help'",
      "bash -c 'codex --help' > /tmp/out",
      'bash -c "bash -c \\"bash -c \'codex --help\'\\""',
      'python3 -c \'import subprocess; subprocess.run(["codex", "exec", "x"])\' ',
      'node -e \'require("child_process").execFileSync("codex", ["exec", "x"])\' ',
    ]) {
      const result = await runHook(pending, "Bash", { command });
      result.assertDeny();
      if (!command.startsWith("python3 ") && !command.startsWith("node ")) {
        ok(
          /delegation launch|nested inline shell/.test(
            result.jsonCalls[0].hookSpecificOutput.permissionDecisionReason,
          ),
          command,
        );
      }
    }
    for (const command of [
      "codex --help",
      "codex -h",
      "codex --version",
      "codex -V",
      "codex --help 2>&1",
      "codex --help | head -n 5",
      "command -v codex",
      "command -V codex",
      "builtin command -v codex",
      "which codex",
      "bash -c 'echo hi'",
      'echo "codex exec x"',
      'grep -n "codex exec" file.ts',
      "cat <<'EOF' > /tmp/note.md\ncodex exec \"x\"\nEOF",
      "delegation launch --model gpt-6.1-terra --effort high --brief-file /tmp/b.md",
      'casm spawn codex --read-only --board none -- "review"',
    ])
      (await runHook(pending, "Bash", { command })).assertSuccess({});
    envHelper.set("DOCUMENT_WORKFLOW_WARN_ONLY", "1");
    (
      await runHook(pending, "Bash", { command: 'codex exec "x"' })
    ).assertSuccess({});
    ok(consoleCapture.errors.some((line) => line.includes("[would-block]")));
    envHelper.set("DOCUMENT_WORKFLOW_WARN_ONLY", undefined);
    const approved = createWorkflowRepo(approvedWorkflowRepo());
    const inactive = realpathSync(mkdtempSync(join(tmpdir(), "dw-inactive-")));
    for (const repo of [approved, inactive])
      for (const command of [
        'codex exec "x"',
        'codex exec -s workspace-write "x"',
      ]) {
        (await runHook(repo, "Bash", { command })).assertSuccess({});
      }
  });

  it("contract DW-16: denies non-read-only casm spawn, flag spoofing, env overrides, inline shell, and casm resume while gate is closed", async () => {
    const pendingRepo = createWorkflowRepo(pendingWorkflowRepo());
    for (const command of [
      'casm spawn codex -- "edit"',
      '~/.local/bin/casm spawn codex -- "edit"',
      '/home/user/.local/bin/casm spawn codex -- "edit"',
      'casm spawn codex --read-only --in-place -- "edit"',
      'casm spawn codex --write --read-only -- "edit"',
      'casm spawn codex --cwd --read-only -- "edit"',
      'casm spawn codex -- "a --read-only"',
      'casm spawn codex -- "x" > /tmp/out',
      'CASM_SRC=/tmp/evil casm spawn codex --read-only -- "x"',
      'PATH=/tmp/evil casm spawn codex --read-only -- "x"',
      "bash -c 'casm spawn codex -- \"edit\"'",
      'casm resume codex:abc -- "x"',
      'setsid time casm spawn codex -- "q"',
      'nice -n 10 codex "fix"',
    ]) {
      (await runHook(pendingRepo, "Bash", { command })).assertDeny();
    }

    for (const allowed of [
      'CASM_TEST=1 ~/.local/bin/casm spawn codex --read-only --board none -- "review"',
      'casm spawn codex --device /dev/null --reply-timeout 5 --request-id x --read-only -- "q"',
      'casm spawn codex --device=/dev/null --reply-timeout=5 --request-id=x --read-only -- "q"',
    ]) {
      (await runHook(pendingRepo, "Bash", { command: allowed })).assertSuccess(
        {},
      );
    }

    envHelper.set("DOCUMENT_WORKFLOW_WARN_ONLY", "1");
    (
      await runHook(pendingRepo, "Bash", {
        command: 'casm spawn codex -- "edit"',
      })
    ).assertSuccess({});
    ok(consoleCapture.errors.some((line) => line.includes("[would-block]")));

    envHelper.set("DOCUMENT_WORKFLOW_WARN_ONLY", undefined);
    const approvedRepo = createWorkflowRepo(approvedWorkflowRepo());
    (
      await runHook(approvedRepo, "Bash", {
        command: 'casm spawn codex -- "edit"',
      })
    ).assertSuccess({});
  });

  it("denies write-capable, spoofing, unknown-flag, or repo-writing delegation launch while gate is closed and allows read-only", async () => {
    const pendingRepo = createWorkflowRepo(pendingWorkflowRepo());
    const safeArgs =
      "--model gpt-6.1-terra --effort high --brief-file /tmp/b.md";
    for (const command of [
      `delegation launch ${safeArgs} --write`,
      `delegation launch ${safeArgs} --in-place`,
      `~/.local/bin/delegation launch ${safeArgs} --write`,
      `delegation launch ${safeArgs} -- --write`,
      `delegation launch ${safeArgs} --write=true`,
      `delegation launch ${safeArgs} --unknown-flag foo`,
      `bun --config=/dev/null run --silent ~/.local/share/delegation/main.ts launch ${safeArgs} --write`,
      `bash -c 'delegation launch ${safeArgs} --write'`,
      `HOME=/tmp/evil delegation launch ${safeArgs}`,
      `CASM_SRC=/tmp/evil delegation launch ${safeArgs}`,
      `NODE_OPTIONS=--require=/tmp/x delegation launch ${safeArgs}`,
      `BUN_CONFIG=x delegation launch ${safeArgs}`,
      `delegation launch ${safeArgs} --out ${pendingRepo}/src/a.ts`,
    ]) {
      (await runHook(pendingRepo, "Bash", { command })).assertDeny();
    }

    for (const safeCmd of [
      `delegation launch ${safeArgs} --out /tmp/out.txt`,
      `bun --config=/dev/null run --silent ~/.local/share/delegation/main.ts launch ${safeArgs} --out ${pendingRepo}/.tmp/out.txt`,
    ]) {
      (await runHook(pendingRepo, "Bash", { command: safeCmd })).assertSuccess(
        {},
      );
    }

    const approvedRepo = createWorkflowRepo(approvedWorkflowRepo());
    (
      await runHook(approvedRepo, "Bash", {
        command: `delegation launch ${safeArgs} --write --out ${approvedRepo}/.tmp/out.txt`,
      })
    ).assertSuccess({});
  });

  it("contract DW-13: denies Bash and interpreter execution of workflow-approve in active and inactive workflows", async () => {
    const pendingRepo = createWorkflowRepo(pendingWorkflowRepo());
    const approvedRepo = createWorkflowRepo(approvedWorkflowRepo());
    const inactiveRepo = realpathSync(
      mkdtempSync(join(tmpdir(), "dw-inactive-")),
    );

    for (const repo of [pendingRepo, approvedRepo, inactiveRepo]) {
      (
        await runHook(repo, "Bash", { command: "command -v workflow-approve" })
      ).assertSuccess({});
      for (const command of [
        `command workflow-approve plan.md`,
        `builtin command workflow-approve plan.md`,
        `timeout 5 workflow-approve plan.md`,
        `workflow-approve plan.md --wf-dir ${join(repo, TEST_WORKFLOW_DIR)}`,
        `~/.local/bin/workflow-approve plan.md --wf-dir ${join(repo, TEST_WORKFLOW_DIR)}`,
        `env -u CLAUDECODE workflow-approve plan.md --wf-dir ${join(repo, TEST_WORKFLOW_DIR)}`,
        `bun run ~/.claude/hooks/cli/workflow-approve.ts plan.md --wf-dir ${join(repo, TEST_WORKFLOW_DIR)}`,
        `bash -c "workflow-approve plan.md --wf-dir ${join(repo, TEST_WORKFLOW_DIR)}"`,
        `eval "workflow-approve plan.md --wf-dir ${join(repo, TEST_WORKFLOW_DIR)}"`,
        `script -qec "workflow-approve plan.md --wf-dir ${join(repo, TEST_WORKFLOW_DIR)}" /dev/null`,
        `python3 -c 'import subprocess; subprocess.run(["workflow-approve"])'`,
      ]) {
        (await runHook(repo, "Bash", { command })).assertDeny();
      }
    }
  });

  it("contract DW-13: denies Write and Bash writes to .agy-approval-consumed.json", async () => {
    for (const repoState of [pendingWorkflowRepo(), approvedWorkflowRepo()]) {
      const repo = createWorkflowRepo(repoState);
      const target = join(
        repo,
        TEST_WORKFLOW_DIR,
        ".agy-approval-consumed.json",
      );
      (
        await runHook(repo, "Write", {
          file_path: target,
          content: '{"v":1,"consumed":[]}\n',
        })
      ).assertDeny();
      (
        await runHook(repo, "Bash", { command: `echo '{}' > ${target}` })
      ).assertDeny();
      (
        await runHook(repo, "Bash", {
          command: `python3 -c 'open("${target}", "w").write("{}")'`,
        })
      ).assertDeny();
    }
  });
});
