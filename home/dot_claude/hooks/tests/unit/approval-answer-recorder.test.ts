#!/usr/bin/env node --test

import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import hook from "../../implementations/approval-answer-recorder.ts";
import {
  APPROVALS_LOG,
  buildApprovalQuestionText,
  describeApprovalWorkflow,
  DELEGATION_QUESTION_TEXT,
  buildApprovalQuestions,
  withEvidence,
} from "../../lib/workflow-approval.ts";
import { appendEvidence } from "../../lib/test-evidence.ts";
import { deriveDefaultWorkflowDir } from "../../lib/workflow-paths.ts";
import {
  buildPlanContent,
  buildPlanNContent,
  buildSpecWithScope,
  computeWorkflowRepoPlanHash,
  createPostToolUseContext,
  EnvironmentHelper,
  invokeRun,
  TEST_SESSION_ID,
  type WorkflowRepoOptions,
} from "../support/test-helpers.ts";

const REVIEWED: WorkflowRepoOptions = {
  planStatus: "complete",
  approvalStatus: "pending",
  review: { verdict: "pass" },
};

interface Output {
  systemMessage: string;
  hookSpecificOutput: { hookEventName: string; additionalContext: string };
}

describe("approval-answer-recorder (spec K2/K3)", () => {
  const envHelper = new EnvironmentHelper();
  let repo: string;
  let wf: string;
  let specHash: string;
  let plan1Hash: string;

  beforeEach(() => {
    repo = realpathSync(mkdtempSync(join(tmpdir(), "approval-answer-")));
    wf = join(repo, deriveDefaultWorkflowDir(TEST_SESSION_ID));
    mkdirSync(wf, { recursive: true });
    writeFileSync(join(wf, "research.md"), "x");
    envHelper.set("CLAUDE_TEST_CWD", repo);
    envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);
    const spec = buildPlanContent(REVIEWED);
    specHash = computeWorkflowRepoPlanHash(spec);
    writeFileSync(join(wf, "spec.md"), spec);
    const plan1 = buildPlanNContent(REVIEWED, ["src/a.ts"], specHash);
    plan1Hash = computeWorkflowRepoPlanHash(plan1);
    writeFileSync(join(wf, "plan-1.md"), plan1);
  });

  afterEach(() => {
    envHelper.restore();
  });

  const questionsFor = (docs = ["spec.md", "plan-1.md"]) =>
    buildApprovalQuestions(
      docs.map((name) => ({
        name,
        hash: name === "spec.md" ? specHash : plan1Hash,
        title: null,
      })),
      describeApprovalWorkflow(wf),
    );

  const questionKey = () =>
    buildApprovalQuestionText(describeApprovalWorkflow(wf));

  const answerResponse = (answer: unknown, docs?: string[]) => ({
    questions: questionsFor(docs),
    answers: { [questionKey()]: answer },
  });

  const logText = () =>
    existsSync(join(wf, APPROVALS_LOG))
      ? readFileSync(join(wf, APPROVALS_LOG), "utf-8")
      : "";

  it("records the document and hash from an evidence-bearing question", async () => {
    appendEvidence(wf, "plan-1.md", plan1Hash, "none", null, {
      reason: "documentation only",
    });
    const questions = buildApprovalQuestions(
      withEvidence(wf, [{ name: "plan-1.md", hash: plan1Hash, title: null }]),
      describeApprovalWorkflow(wf),
    );
    assert.match(
      questions[0]?.options[0]?.description ?? "",
      /NO TEST: documentation only/,
    );
    await fire({ questions, answers: { [questionKey()]: "plan-1.md" } });
    assert.match(
      logText(),
      new RegExp(`"doc":"plan-1.md","hash":"${plan1Hash}"`),
    );
  });

  it("contract DW-4: rejects an old question after an identical new basis, then records a fresh answer", async () => {
    const data = {
      argv: ["node", "new.test.ts"],
      tail: "fail",
      fresh: ["new.test.ts"],
      trackedTests: [],
    };
    appendEvidence(wf, "plan-1.md", plan1Hash, "run", 1, data);
    const question = () =>
      buildApprovalQuestions(
        withEvidence(wf, [{ name: "plan-1.md", hash: plan1Hash, title: null }]),
        describeApprovalWorkflow(wf),
      );
    const old = question();
    appendEvidence(wf, "plan-1.md", plan1Hash, "run", 1, data);
    await fire({ questions: old, answers: { [questionKey()]: "plan-1.md" } });
    assert.equal(logText(), "");
    await fire({
      questions: question(),
      answers: { [questionKey()]: "plan-1.md" },
    });
    assert.match(
      logText(),
      new RegExp(`"doc":"plan-1.md","hash":"${plan1Hash}"`),
    );
  });

  async function fire(
    response: unknown,
    {
      input = {},
      extra = {},
    }: { input?: unknown; extra?: Record<string, unknown> } = {},
  ) {
    const ctx = createPostToolUseContext(
      "AskUserQuestion",
      input as never,
      response as never,
    );
    Object.assign(ctx.input, extra);
    await invokeRun(hook, ctx);
    const output = ctx.jsonCalls[0] as unknown as Output | undefined;
    return {
      ctx,
      output,
      text: output === undefined ? "" : JSON.stringify(output),
    };
  }

  for (const scenario of ["pending", "absent", "done", "unreadable"]) {
    it(`reports impl-notes (${scenario}) without changing approval recording`, async () => {
      const path = join(wf, "impl-notes.md");
      if (scenario === "pending")
        writeFileSync(path, "- [ ] first\n- [ ] second\n- [x] done\n");
      if (scenario === "done") writeFileSync(path, "- [x] done\n");
      if (scenario === "unreadable") mkdirSync(path);
      const { output } = await fire(answerResponse("spec.md"));
      assert.ok(output);
      const lines = output.hookSpecificOutput.additionalContext.split("\n");
      const notice = lines.filter((line) => line.includes("impl-notes"));
      if (scenario === "pending") {
        assert.equal(notice.length, 1);
        assert.ok(notice[0]?.includes("2") && notice[0].includes(path));
      } else if (scenario === "unreadable") {
        assert.equal(notice.length, 1);
        assert.match(notice[0] ?? "", /impl-notes\.md を読めなかった.*EISDIR/);
      } else assert.equal(notice.length, 0);
      assert.match(logText(), /"doc":"spec\.md"/);
    });
  }

  it("records the approved documents and reports them", async () => {
    const { output } = await fire(answerResponse("spec.md"));
    assert.ok(output);
    assert.match(output.systemMessage, /\[approval-answer-recorder\]/);
    assert.match(
      output.systemMessage,
      new RegExp(
        `spec\\.md を hash=${specHash.slice(0, 12)} で承認として記録した`,
      ),
    );
    assert.equal(output.hookSpecificOutput.hookEventName, "PostToolUse");
    assert.match(logText(), /"doc":"spec\.md"/);
  });

  it("records the delegation chosen in the second question", async () => {
    const spec = buildSpecWithScope(REVIEWED, ["src/"]);
    writeFileSync(join(wf, "spec.md"), spec);
    const questions = buildApprovalQuestions(
      [
        {
          name: "spec.md",
          hash: computeWorkflowRepoPlanHash(spec),
          title: null,
        },
      ],
      describeApprovalWorkflow(wf),
      [{ entry: "src/", protected: false }],
    );
    const { output } = await fire({
      questions,
      answers: {
        [questionKey()]: "spec.md",
        [DELEGATION_QUESTION_TEXT]: "委任する",
      },
    });
    assert.ok(output);
    assert.match(output.systemMessage, /Scope に収まる plan-N\.md を委任/);
    assert.match(logText(), /"delegate":"plans-in-scope"/);
  });

  it("reads tool_response only, never tool_input", async () => {
    const decline = await fire(answerResponse("承認しない"), {
      input: { answers: { [questionKey()]: "spec.md, plan-1.md" } },
    });
    assert.match(decline.text, /承認しなかった/);
    assert.equal(logText(), "");

    const recorded = await fire(answerResponse("spec.md"), { input: {} });
    assert.match(recorded.text, /承認として記録した/);
  });

  it("writes via=ask as a constant, whatever tool_input says", async () => {
    await fire(answerResponse("spec.md"), {
      input: { via: "utterance", answers: { x: "y" } },
    });
    const line = JSON.parse(logText().trim().split("\n")[0] ?? "{}");
    assert.equal(line.via, "ask");
  });

  it("ignores a tool whose name only resembles AskUserQuestion", async () => {
    const { ctx } = await fire(answerResponse("spec.md"), {
      extra: { tool_name: "mcp__x__AskUserQuestion" },
    });
    assert.equal(ctx.jsonCalls.length, 0);
    assert.equal(logText(), "");
  });

  it("does not record inside a subagent, and only speaks for an approval question", async () => {
    const approval = await fire(answerResponse("spec.md"), {
      extra: { agent_id: "sub" },
    });
    assert.match(approval.text, /subagent/);
    assert.equal(logText(), "");

    const general = await fire(
      {
        questions: [
          {
            question: "進めてよいか",
            header: "確認",
            multiSelect: false,
            options: [{ label: "はい" }, { label: "いいえ" }],
          },
        ],
        answers: { 進めてよいか: "はい" },
      },
      { extra: { agent_id: "sub" } },
    );
    assert.equal(general.ctx.jsonCalls.length, 0);
  });

  it("refuses to record when the workflow dir cannot be resolved", async () => {
    const approval = await fire(answerResponse("spec.md"), {
      extra: { session_id: "../bad" },
    });
    assert.match(approval.text, /workflow dir を解決できない/);
    assert.equal(logText(), "");

    const general = await fire(
      { questions: [{ question: "x", options: [{ label: "a" }] }] },
      { extra: { session_id: "../bad" } },
    );
    assert.equal(general.ctx.jsonCalls.length, 0);
  });

  it("reports an away user and does not ask again", async () => {
    const { text } = await fire({
      ...answerResponse("spec.md"),
      afkTimeoutMs: 1000,
    });
    assert.match(text, /離席/);
    assert.match(text, /出し直さない/);
    assert.equal(logText(), "");
  });

  it("treats a decline as a decision, not a failure", async () => {
    const { text } = await fire(answerResponse("承認しない"));
    assert.match(text, /承認しなかった/);
    assert.doesNotMatch(text, /ask-approval/);
    assert.equal(logText(), "");
  });

  it("returns the notes and records nothing", async () => {
    const { text } = await fire({
      ...answerResponse("spec.md"),
      annotations: { [questionKey()]: { notes: "ここ直して" } },
    });
    assert.match(text, /ここ直して/);
    assert.equal(logText(), "");
  });

  it("returns free text as the user's words and records nothing", async () => {
    const { text } = await fire(answerResponse("やっぱり待って"));
    assert.match(text, /やっぱり待って/);
    assert.equal(logText(), "");
  });

  it("reports a malformed question with the way to retry", async () => {
    const { output } = await fire({ ...answerResponse("spec.md"), extra: 1 });
    assert.ok(output);
    assert.match(
      output.hookSpecificOutput.additionalContext,
      /質問形式が異なる/,
    );
    assert.match(output.hookSpecificOutput.additionalContext, /ask-approval/);
    assert.match(
      output.hookSpecificOutput.additionalContext,
      /それ以上出し直さず/,
    );
    assert.match(
      output.hookSpecificOutput.additionalContext,
      /approve <文書名>/,
    );
    assert.match(output.systemMessage, /approve /);
    assert.equal(logText(), "");
  });

  it("records an answer sent as an array", async () => {
    const { text } = await fire(answerResponse(["spec.md"]));
    assert.match(text, /spec\.md を hash=[0-9a-f]{12} で承認として記録した/);
    assert.equal(logText().trim().split("\n").length, 1);
  });

  it("returns free text sent as an array as the user's words", async () => {
    const { text } = await fire(answerResponse(["やっぱり待って"]));
    assert.match(text, /やっぱり待って/);
    assert.match(text, /発言として扱い/);
    assert.equal(logText(), "");
  });

  it("reports an unknown answer shape without asking to retry the question", async () => {
    const { output } = await fire(answerResponse([1]));
    assert.ok(output);
    const context = output.hookSpecificOutput.additionalContext;
    assert.match(context, /回答の形が想定と違う/);
    assert.match(context, /array\[1\] of number/);
    assert.match(context, /出し直さず/);
    assert.match(context, /approve <文書名>/);
    assert.doesNotMatch(context, /ask-approval/);
    assert.match(output.systemMessage, /approve spec\.md plan-1\.md/);
    assert.equal(logText(), "");
  });

  it("reports a document that is no longer awaiting approval", async () => {
    writeFileSync(
      join(wf, "plan-2.md"),
      buildPlanNContent(
        { ...REVIEWED, review: { verdict: "needs-work" } },
        ["src/b.ts"],
        specHash,
      ),
    );
    const { text } = await fire({
      questions: buildApprovalQuestions(
        [{ name: "plan-2.md", hash: plan1Hash, title: null }],
        describeApprovalWorkflow(wf),
      ),
      answers: { [questionKey()]: "plan-2.md" },
    });
    assert.match(text, /承認待ちでなくなった/);
    assert.equal(logText(), "");
  });

  it("reports each document's state when only some are recorded", async () => {
    renameSync(join(wf, "plan-1.md"), join(wf, "real-plan-1.md"));
    symlinkSync(join(wf, "real-plan-1.md"), join(wf, "plan-1.md"));
    const { output } = await fire(answerResponse("spec.md, plan-1.md"));
    assert.ok(output);
    assert.match(
      output.hookSpecificOutput.additionalContext,
      /spec\.md を hash=/,
    );
    assert.match(
      output.hookSpecificOutput.additionalContext,
      /plan-1\.md は log には記録したが承認行の書き換えに失敗した/,
    );
    assert.match(
      output.hookSpecificOutput.additionalContext,
      /ask-approval` をもう一度呼ぶとこの文書が質問に出る/,
    );
    assert.match(output.systemMessage, /approve plan-1\.md/);
  });

  it("says nothing for an ordinary question", async () => {
    const { ctx } = await fire({
      questions: [
        {
          question: "この方針で進めてよいか",
          header: "確認",
          multiSelect: false,
          options: [{ label: "はい" }, { label: "いいえ" }],
        },
      ],
      answers: { この方針で進めてよいか: "はい" },
    });
    assert.equal(ctx.jsonCalls.length, 0);
  });

  it("reports a possible failure when verification throws", async () => {
    const response = {
      questions: questionsFor(),
      get answers(): never {
        throw new Error("boom");
      },
    };
    const { text } = await fire(response);
    assert.match(text, /記録できなかった可能性/);
    assert.match(text, /workflow-cli status/);
  });

  it("contract DW-5: does not record AskUserQuestion approval when CASM_SELF is set", async () => {
    envHelper.set("CASM_SELF", "claude:casm-1");
    const { text } = await fire({
      questions: questionsFor(),
      answers: { [questionKey()]: "plan-1.md" },
    });
    assert.match(text, /CASM_SELF/);
    assert.match(text, /記録していない/);
    assert.equal(logText(), "");
  });
});
