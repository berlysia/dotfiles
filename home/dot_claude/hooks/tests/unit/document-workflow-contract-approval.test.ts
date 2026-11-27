// Real-process scenarios for the approval contracts (CONTRACTS.md DW-4, 6,
// 7, 14, 15): `workflow-cli ask-approval` builds the question, and the hooks
// registered in .settings.hooks.json.tmpl see it as Claude Code passes it.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import {
  evidenceCli,
  fixture,
  pending,
} from "../support/dw-contract-fixture.ts";
import {
  buildPlanNContent,
  buildSpecWithScope,
  computeWorkflowRepoPlanHash,
} from "../support/test-helpers.ts";

interface Question {
  question: string;
  options: { label: string; description: string }[];
}

type Fixture = ReturnType<typeof fixture>;

const ask = (f: Fixture) => {
  const r = f.cliRun(["ask-approval", "--wf-dir", f.wf]);
  assert.equal(r.status, 0, r.stderr);
  return { ...(JSON.parse(r.stdout) as { questions: Question[] }), r };
};

const evidence = (f: Fixture, doc: string) => {
  const r = f.cliRun(
    [doc, "--wf-dir", f.wf, "--none", "--reason", "docs only"],
    evidenceCli,
  );
  assert.equal(r.status, 0, r.stderr);
};

const approvedDocs = (f: Fixture) =>
  f
    .readIf("approvals.log")
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { doc: string }).doc)
    .sort();

/** spec.md with a Scope and plan-N.md files, all reviewed and pending. */
const scoped = (f: Fixture, scope: string[], plans: string[][]) => {
  const spec = buildSpecWithScope(pending, scope);
  writeFileSync(join(f.wf, "spec.md"), spec);
  plans.forEach((files, i) =>
    writeFileSync(
      join(f.wf, `plan-${i + 1}.md`),
      buildPlanNContent(pending, files, computeWorkflowRepoPlanHash(spec)),
    ),
  );
};

it("contract DW-4: an answer to a question built from an older basis is not recorded", () => {
  const f = fixture();
  try {
    evidence(f, "plan.md");
    const old = ask(f).questions;
    // The same evidence again: the document and its text are unchanged, but
    // the question the recorder rebuilds now names the newer record.
    evidence(f, "plan.md");
    const key = old[0]!.question;
    f.answer(old, { [key]: "plan.md" });
    assert.deepEqual(approvedDocs(f), []);
    assert.match(f.write(), /"deny"/);
    const fresh = ask(f).questions;
    f.answer(fresh, { [fresh[0]!.question]: "plan.md" });
    assert.deepEqual(approvedDocs(f), ["plan.md"]);
    assert.match(f.read("plan.md"), /Approval Status: approved/);
    assert.doesNotMatch(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});

it("contract DW-6: a prompt naming several documents records all of them or none", () => {
  const f = fixture(true);
  try {
    const spec = f.read("spec.md");
    writeFileSync(
      join(f.wf, "plan-2.md"),
      buildPlanNContent(
        { planStatus: "drafting", approvalStatus: "pending" },
        [],
        computeWorkflowRepoPlanHash(spec),
      ),
    );
    f.approve("承認 spec.md plan-2.md");
    assert.deepEqual(approvedDocs(f), []);
    assert.match(f.read("spec.md"), /Approval Status: pending/);
    f.approve("承認 spec.md plan-1.md");
    assert.deepEqual(approvedDocs(f), ["plan-1.md", "spec.md"]);
    assert.doesNotMatch(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});

it("contract DW-7: ask-approval asks about at most 3 documents and fails when none waits", () => {
  const f = fixture(true);
  try {
    scoped(f, ["src/"], [["src/a.ts"], ["src/b.ts"], ["src/c.ts"]]);
    for (const doc of ["plan-1.md", "plan-2.md", "plan-3.md"]) evidence(f, doc);
    const { questions, r } = ask(f);
    assert.deepEqual(
      questions[0]!.options.map((o) => o.label),
      ["spec.md", "plan-1.md", "plan-2.md", "承認しない"],
    );
    assert.match(r.stderr, /残り 1 件/);
    f.approve("承認 spec.md plan-1.md plan-2.md");
    assert.deepEqual(
      ask(f).questions[0]!.options.map((o) => o.label),
      ["plan-3.md", "承認しない"],
    );
    f.approve("承認 plan-3.md");
    const none = f.cliRun(["ask-approval", "--wf-dir", f.wf]);
    assert.notEqual(none.status, 0);
    assert.match(none.stderr, /no documents are waiting for approval/);
  } finally {
    f.cleanup();
  }
});

it("contract DW-14: delegating at the spec approval lets a plan-N.md in the Scope through, but not a protected path", () => {
  const f = fixture(true);
  try {
    scoped(
      f,
      ["src/", "home/"],
      [["src/a.ts"], ["home/dot_claude/hooks/a.ts"]],
    );
    const { questions } = ask(f);
    assert.equal(questions.length, 2);
    const yes = questions[1]!.options.find((o) => o.label === "委任する");
    assert.ok(yes, JSON.stringify(questions[1]));
    f.answer(questions, {
      [questions[0]!.question]: "spec.md",
      [questions[1]!.question]: "委任する",
    });
    assert.match(f.read("approvals.log"), /"delegate":"plans-in-scope"/);
    assert.doesNotMatch(f.write("src/a.ts"), /"deny"/);
    assert.match(f.write("home/dot_claude/hooks/a.ts"), /"deny"/);
    const status = f.status();
    assert.match(status, /plan-1\.md ✓ \(delegated\)/);
    assert.match(status, /plan-2\.md ✗ .*delegation: protected/);
  } finally {
    f.cleanup();
  }
});

it("contract DW-14: a Scope with one bad entry offers no delegation", () => {
  const f = fixture(true);
  try {
    scoped(f, ["src/", "/etc/"], [["src/a.ts"]]);
    const { questions } = ask(f);
    assert.equal(questions.length, 1);
    f.answer(questions, { [questions[0]!.question]: "spec.md" });
    assert.deepEqual(approvedDocs(f), ["spec.md"]);
    assert.match(f.write("src/a.ts"), /"deny"/);
  } finally {
    f.cleanup();
  }
});

it("contract DW-15: a scheduled approval prompt and a pre-answered approval question are denied", () => {
  const f = fixture();
  try {
    evidence(f, "plan.md");
    for (const [tool, input] of [
      ["ScheduleWakeup", { delaySeconds: 60, prompt: "承認" }],
      ["CronCreate", { cron: "0 9 * * *", prompt: "approve plan.md" }],
    ] as const) {
      const out = f.guard(tool, input);
      assert.match(out, /"deny"/);
      assert.match(out, /ask-approval/);
    }
    assert.doesNotMatch(
      f.guard("ScheduleWakeup", { delaySeconds: 60, prompt: "続きを進める" }),
      /"deny"/,
    );
    const { questions } = ask(f);
    assert.doesNotMatch(f.guard("AskUserQuestion", { questions }), /"deny"/);
    const prefilled = f.guard("AskUserQuestion", {
      questions,
      answers: { [questions[0]!.question]: "plan.md" },
    });
    assert.match(prefilled, /"deny"/);
    assert.match(prefilled, /answers/);
  } finally {
    f.cleanup();
  }
});
