#!/usr/bin/env node --test

import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import hook, {
  REVIEWER_SLUGS,
} from "../../implementations/reviewer-run-recorder.ts";
import {
  createPostToolUseContextFor,
  createWorkflowRepo,
  EnvironmentHelper,
  invokeRun,
  pendingWorkflowRepo,
  TEST_WORKFLOW_DIR,
} from "../support/test-helpers.ts";

describe("reviewer-run-recorder.ts", () => {
  const envHelper = new EnvironmentHelper();

  it("records document and round from the designated metadata line", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const doc = join(repo, TEST_WORKFLOW_DIR, "plan.md");
    const ctx = createPostToolUseContextFor(hook, "Agent", {
      subagent_type: "logic-validator",
      prompt: `workflow-review: ${JSON.stringify({ doc, round: 1, reviewer: "logic-validator" })}`,
    });
    await invokeRun(hook, ctx);
    const log = readFileSync(
      join(repo, TEST_WORKFLOW_DIR, "reviewer-runs.log"),
      "utf8",
    );
    assert.match(log, /\tplan\.md\t1\n$/);
    envHelper.restore();
  });

  const openSpec = [
    "## Reviewer Outputs (Round 1)",
    "",
    "### logic-validator",
    "- verdict: ",
    "",
    "<!-- auto-review: pending -->",
    "",
  ].join("\n");

  function setupRepo(extra: Record<string, string> = {}): {
    repo: string;
    wf: string;
    ledger: () => string[];
  } {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const wf = join(repo, TEST_WORKFLOW_DIR);
    for (const [name, body] of Object.entries(extra))
      writeFileSync(join(wf, name), body);
    return {
      repo,
      wf,
      ledger: () => {
        const path = join(wf, "reviewer-runs.log");
        return existsSync(path)
          ? readFileSync(path, "utf8").split("\n").filter(Boolean)
          : [];
      },
    };
  }

  async function launch(
    subagentType: string,
    prompt?: string,
  ): Promise<ReturnType<typeof createPostToolUseContextFor>> {
    const ctx = createPostToolUseContextFor(hook, "Agent", {
      subagent_type: subagentType,
      ...(prompt === undefined ? {} : { prompt }),
    });
    await invokeRun(hook, ctx);
    return ctx;
  }

  function warningText(ctx: { jsonCalls: unknown[] }): string {
    const call = ctx.jsonCalls[0] as {
      hookSpecificOutput: { additionalContext: string };
    };
    return call.hookSpecificOutput.additionalContext;
  }

  const metaLine = (value: object) =>
    `workflow-review: ${JSON.stringify(value)}`;

  it("records a 4-column not-line-1 row and warns when a sentence precedes the line", async () => {
    const { wf, ledger } = setupRepo();
    const valid = metaLine({
      doc: join(wf, "plan.md"),
      round: 1,
      reviewer: "logic-validator",
    });
    const ctx = await launch("logic-validator", `intro\n${valid}`);
    const rows = ledger().map((r) => r.split("\t"));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.length, 4);
    assert.equal(rows[0]?.[3], "not-line-1");
    assert.match(warningText(ctx), /1 行目以外に/);
    assert.match(warningText(ctx), /workflow-cli review-brief/);
    envHelper.restore();
  });

  it("records multiple-lines when a later line starts with the prefix", async () => {
    const { wf, ledger } = setupRepo();
    const valid = metaLine({
      doc: join(wf, "plan.md"),
      round: 1,
      reviewer: "logic-validator",
    });
    const ctx = await launch("logic-validator", `${valid}\nworkflow-review: x`);
    assert.equal(ledger()[0]?.split("\t")[3], "multiple-lines");
    assert.equal(ctx.jsonCalls.length, 1);
    envHelper.restore();
  });

  it("records no-line without a warning when no round is open", async () => {
    const { ledger } = setupRepo();
    const ctx = await launch("logic-validator", "plain brief");
    const row = ledger()[0]?.split("\t") ?? [];
    assert.equal(row.length, 4);
    assert.equal(row[3], "no-line");
    ctx.assertSuccess({});
    envHelper.restore();
  });

  it("warns naming the open spec.md for a no-line launch, and stops once it is stamped", async () => {
    const { wf, ledger } = setupRepo({ "spec.md": openSpec });
    const ctx = await launch("plug:logic-validator", "plain brief");
    assert.equal(ledger()[0]?.split("\t")[3], "no-line");
    const text = warningText(ctx);
    assert.match(text, /spec\.md/);
    assert.match(text, /workflow-cli review-brief spec\.md logic-validator/);
    assert.ok(!text.includes("review-brief spec.md plug:"));
    assert.match(text, /review でなければ無視してよい/);
    writeFileSync(
      join(wf, "spec.md"),
      openSpec.replace(
        "<!-- auto-review: pending -->",
        "<!-- auto-review: verdict=pass; hash=a; round=1; at=x -->",
      ),
    );
    const ctx2 = await launch("logic-validator", "plain brief");
    ctx2.assertSuccess({});
    envHelper.restore();
  });

  it("fails open on an oversized or unreadable document", async () => {
    const { ledger } = setupRepo({
      "spec.md": `${openSpec}${"x".repeat(1024 * 1024 + 1)}`,
    });
    const ctx = await launch("logic-validator", "plain brief");
    ctx.assertSuccess({});
    assert.equal(ledger()[0]?.split("\t")[3], "no-line");
    envHelper.restore();
  });

  it("records invalid-json outside any round and warns", async () => {
    const { ledger } = setupRepo();
    const ctx = await launch("logic-validator", "workflow-review: {");
    assert.equal(ledger()[0]?.split("\t")[3], "invalid-json");
    assert.equal(ctx.jsonCalls.length, 1);
    envHelper.restore();
  });

  it("writes nothing for a subagent_type with a tab", async () => {
    const { ledger } = setupRepo();
    const ctx = await launch("x\ty:logic-validator", "plain");
    assert.equal(ledger().length, 0);
    ctx.assertSuccess({});
    envHelper.restore();
  });

  it("records each metadata failure reason as a 4-column row with a warning", async () => {
    const { wf, ledger } = setupRepo();
    const doc = join(wf, "plan.md");
    const cases: Array<[string, string]> = [
      [
        metaLine({
          doc: join(wf, "..", "other", "spec.md"),
          round: 1,
          reviewer: "logic-validator",
        }),
        "doc-outside-wfdir",
      ],
      [
        metaLine({ doc, round: 0, reviewer: "logic-validator" }),
        "invalid-round",
      ],
      [metaLine({ doc, round: 1, reviewer: "other" }), "reviewer-mismatch"],
    ];
    for (const [prompt, reason] of cases) {
      const ctx = await launch("logic-validator", prompt);
      assert.equal(ctx.jsonCalls.length, 1, reason);
      assert.equal(ledger().at(-1)?.split("\t")[3], reason);
    }
    envHelper.restore();
  });

  it("keeps a 5-column row and stays silent for a valid line 1, even with a trailing path", async () => {
    const { wf, ledger } = setupRepo();
    const valid = metaLine({
      doc: join(wf, "plan.md"),
      round: 1,
      reviewer: "logic-validator",
    });
    const ctx = await launch(
      "logic-validator",
      `${valid}\nsee also ${join(wf, "plan-1.md")}`,
    );
    ctx.assertSuccess({});
    assert.equal(ledger()[0]?.split("\t").length, 5);
    envHelper.restore();
  });

  it("REVIEWER_SLUGS derives from the shared spec/plan/catalog rosters", () => {
    assert.ok(REVIEWER_SLUGS.has("logic-validator"));
    assert.ok(REVIEWER_SLUGS.has("scope-justification-reviewer"));
    assert.ok(REVIEWER_SLUGS.has("security-vulnerability-analyzer"));
    assert.ok(!REVIEWER_SLUGS.has("Explore"));
    assert.ok(!REVIEWER_SLUGS.has("general-purpose"));
  });

  it("records a reviewer Agent run to the ledger", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const ctx = createPostToolUseContextFor(hook, "Agent", {
      subagent_type: "logic-validator",
    });
    await invokeRun(hook, ctx);
    ctx.assertSuccess({});
    const log = readFileSync(
      join(repo, TEST_WORKFLOW_DIR, "reviewer-runs.log"),
      "utf-8",
    );
    assert.match(log, /logic-validator/);
    envHelper.restore();
  });

  it("counts a plugin-namespaced run of a reviewer slug (accepted behaviour)", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const ctx = createPostToolUseContextFor(hook, "Agent", {
      subagent_type: "some-plugin:review:security-vulnerability-analyzer",
    });
    await invokeRun(hook, ctx);
    const log = readFileSync(
      join(repo, TEST_WORKFLOW_DIR, "reviewer-runs.log"),
      "utf-8",
    );
    assert.match(log, /some-plugin:review:security-vulnerability-analyzer/);
    envHelper.restore();
  });

  for (const subagentType of [
    "review-reframer",
    "some-plugin:review-reframer",
  ]) {
    it(`ignores a ${subagentType} launch`, async () => {
      envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
      const repo = createWorkflowRepo(pendingWorkflowRepo());
      envHelper.set("CLAUDE_TEST_CWD", repo);
      const ctx = createPostToolUseContextFor(hook, "Agent", {
        subagent_type: subagentType,
      });
      await invokeRun(hook, ctx);
      ctx.assertSuccess({});
      assert.equal(
        existsSync(join(repo, TEST_WORKFLOW_DIR, "reviewer-runs.log")),
        false,
      );
      envHelper.restore();
    });
  }

  it("still ignores general-purpose", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const ctx = createPostToolUseContextFor(hook, "Agent", {
      subagent_type: "general-purpose",
    });
    await invokeRun(hook, ctx);
    ctx.assertSuccess({});
    assert.equal(
      existsSync(join(repo, TEST_WORKFLOW_DIR, "reviewer-runs.log")),
      false,
    );
    envHelper.restore();
  });

  it("ignores non-reviewer subagents (Explore)", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const ctx = createPostToolUseContextFor(hook, "Agent", {
      subagent_type: "Explore",
    });
    await invokeRun(hook, ctx);
    ctx.assertSuccess({});
    assert.equal(
      existsSync(join(repo, TEST_WORKFLOW_DIR, "reviewer-runs.log")),
      false,
    );
    envHelper.restore();
  });

  it("ignores non-Agent tools", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const ctx = createPostToolUseContextFor(hook, "Bash", {
      command: "echo hi",
    });
    await invokeRun(hook, ctx);
    ctx.assertSuccess({});
    envHelper.restore();
  });

  it("does nothing when the workflow dir is unresolvable", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);
    envHelper.set("CLAUDE_TEST_CWD", "/tmp");
    const ctx = createPostToolUseContextFor(
      hook,
      "Agent",
      { subagent_type: "logic-validator" },
      {},
      { session_id: "" },
    );
    await invokeRun(hook, ctx);
    ctx.assertSuccess({});
    envHelper.restore();
  });

  it("keeps every line (no cap: stamp filters by round baseline, not by tail)", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    for (let i = 0; i < 205; i++) {
      const ctx = createPostToolUseContextFor(hook, "Agent", {
        subagent_type: "logic-validator",
      });
      await invokeRun(hook, ctx);
    }
    const log = readFileSync(
      join(repo, TEST_WORKFLOW_DIR, "reviewer-runs.log"),
      "utf-8",
    );
    const lines = log.split("\n").filter((l) => l.length > 0);
    assert.equal(lines.length, 205);
    envHelper.restore();
  });

  it("refuses to write through a symlinked ledger", async () => {
    envHelper.set("DOCUMENT_WORKFLOW_DIR", TEST_WORKFLOW_DIR);
    const repo = createWorkflowRepo(pendingWorkflowRepo());
    envHelper.set("CLAUDE_TEST_CWD", repo);
    const target = join(repo, "elsewhere.log");
    writeFileSync(target, "");
    symlinkSync(target, join(repo, TEST_WORKFLOW_DIR, "reviewer-runs.log"));
    const ctx = createPostToolUseContextFor(hook, "Agent", {
      subagent_type: "logic-validator",
    });
    await invokeRun(hook, ctx);
    ctx.assertSuccess({});
    assert.equal(readFileSync(target, "utf-8"), "");
    envHelper.restore();
  });
});

const hasBun =
  spawnSync("sh", ["-c", "command -v bun"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "" },
  }).status === 0;

const recorderEntry = join(
  import.meta.dirname,
  "..",
  "..",
  "implementations",
  "reviewer-run-recorder.ts",
);

function runRecorderProcess(repo: string, slug: string): Promise<number> {
  const payload = JSON.stringify({
    hook_event_name: "PostToolUse",
    session_id: "concurrent-session",
    transcript_path: join(repo, "transcript.jsonl"),
    cwd: repo,
    tool_name: "Agent",
    tool_use_id: `toolu-${slug}`,
    tool_input: { subagent_type: slug, prompt: "p", description: "d" },
    tool_response: {},
  });
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("bun", [recorderEntry], {
      env: {
        ...process.env,
        CLAUDE_TEST_CWD: repo,
        DOCUMENT_WORKFLOW_DIR: TEST_WORKFLOW_DIR,
      },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise(code ?? -1));
    child.stdin.end(payload);
  });
}

describe(
  "reviewer-run-recorder.ts as concurrent processes",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    // Reviewers launched in one message fire their PostToolUse hooks as
    // separate processes at the same time. A read-modify-write ledger loses
    // lines under that interleaving; the race is timing-dependent, so several
    // rounds of many processes are run to make a regression likely to show.
    it("keeps one line per launch when hooks run at the same time", async () => {
      const slugs = [...REVIEWER_SLUGS].slice(0, 12);
      for (let round = 0; round < 3; round++) {
        const repo = createWorkflowRepo(pendingWorkflowRepo());
        const codes = await Promise.all(
          slugs.map((slug) => runRecorderProcess(repo, slug)),
        );
        assert.deepEqual(
          codes,
          slugs.map(() => 0),
        );
        const recorded = readFileSync(
          join(repo, TEST_WORKFLOW_DIR, "reviewer-runs.log"),
          "utf-8",
        )
          .split("\n")
          .filter((l) => l.length > 0)
          .map((l) => l.split("\t")[1]);
        assert.deepEqual(recorded.sort(), [...slugs].sort());
      }
    });
  },
);
