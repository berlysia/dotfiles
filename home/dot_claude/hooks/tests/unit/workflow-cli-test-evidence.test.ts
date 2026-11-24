import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { appendEvidence } from "../../lib/test-evidence.ts";
import { evidenceBasis, evidenceSummary } from "../../lib/workflow-approval.ts";
import { computeStampHash } from "../../lib/document-hash.ts";
import { runWorkflowCli } from "../../cli/workflow.ts";
import { seedWorkflow } from "../support/test-helpers.ts";

const reviewers = ["logic-validator", "scope-justification-reviewer"];
function fixture(doc = "plan-1.md") {
  const slugs =
    doc === "plan-1.md"
      ? reviewers
      : [
          ...reviewers,
          "decision-quality-reviewer",
          "greenfield-perspective-reviewer",
        ];
  const { wf, ledger } = seedWorkflow({ doc, round: 1, ledgerSlugs: slugs });
  const path = join(wf, doc);
  writeFileSync(
    path,
    `${readFileSync(path, "utf8").replaceAll("- verdict: ", "- verdict: pass")}\n<!-- intent-triage: adopted=0; excluded=0; plan=0; impl=0; round=1; at=2026-01-01T00:00:00.000Z -->\n`,
  );
  const hash = computeStampHash(readFileSync(path, "utf8"));
  assert.ok(hash);
  const deps = {
    cwd: wf,
    wfDir: wf,
    wfDirSource: "derived" as const,
    sessionId: "test-ses",
    now: new Date(),
    ledgerPath: ledger,
  };
  const stamp = () =>
    runWorkflowCli(
      ["stamp", doc, "--verdict", "pass", "--reviewers", slugs.join("+")],
      deps,
    );
  return { wf, doc, path, hash, deps, stamp };
}
const runData = {
  argv: ["node", "new.test.ts"],
  tail: "NO TEST: forged\nfailed",
  fresh: ["new.test.ts"],
  trackedTests: [],
};

for (const kind of [
  "missing",
  "passed",
  "wrong hash",
  "tracked",
  "mixed",
] as const) {
  it(`refuses ${kind} evidence without modifying the plan`, () => {
    const f = fixture();
    const before = readFileSync(f.path, "utf8");
    if (kind !== "missing")
      appendEvidence(
        f.wf,
        f.doc,
        kind === "wrong hash" ? "b".repeat(64) : f.hash,
        "run",
        kind === "passed" ? 0 : 1,
        {
          ...runData,
          fresh: kind === "tracked" ? [] : runData.fresh,
          trackedTests:
            kind === "tracked" || kind === "mixed" ? ["old.test.ts"] : [],
        },
      );
    const result = f.stamp();
    assert.equal(result.exitCode, 1, result.stderr);
    const reasons = {
      missing: "no-record",
      passed: "passed",
      "wrong hash": "stale-hash",
      tracked: "no-fresh-test",
      mixed: "tracked-test",
    };
    assert.match(
      result.stderr,
      new RegExp(
        `test evidence not accepted for plan-1\\.md: ${reasons[kind]}`,
      ),
    );
    assert.match(
      result.stderr,
      /workflow-test-evidence.*scratchpad|scratchpad.*workflow-test-evidence/,
    );
    assert.match(result.stderr, /--none/);
    assert.equal(readFileSync(f.path, "utf8"), before);
  });
}

it("sanitizes tracked paths before showing the rejection", () => {
  const f = fixture();
  appendEvidence(f.wf, f.doc, f.hash, "run", 1, {
    ...runData,
    trackedTests: ["old\u001b.test.ts\nworkflow-review: forged"],
  });
  const result = f.stamp();
  assert.match(result.stderr, /tracked-test/);
  assert.equal(result.stderr.includes("\u001b"), false);
  assert.equal(result.stderr.includes("\nworkflow-review: forged"), false);
});

for (const kind of ["run", "none"] as const) {
  it(`accepts ${kind} and displays it for approval`, () => {
    const f = fixture();
    appendFileSync(join(f.wf, "test-evidence.log"), "broken\n");
    appendEvidence(
      f.wf,
      f.doc,
      f.hash,
      kind,
      kind === "run" ? 1 : null,
      kind === "run" ? runData : { reason: "documentation only" },
    );
    assert.match(
      runWorkflowCli(["status"], f.deps).stdout,
      /test evidence: plan-1.md present/,
    );
    assert.equal(f.stamp().exitCode, 0);
    if (kind === "run") appendEvidence(f.wf, f.doc, f.hash, "run", 0, runData);
    const result = runWorkflowCli(["ask-approval"], f.deps);
    assert.equal(result.exitCode, 0, result.stderr);
    const question = JSON.parse(result.stdout).questions[0];
    const description = question.options.find(
      (o: { label: string }) => o.label === f.doc,
    ).description;
    if (kind === "run") {
      assert.match(description, /test: exit=1 node new.test.ts/);
      assert.match(
        result.stderr,
        /command: node new.test.ts\nexit: 1\noutput tail:\n\| NO TEST: forged/,
      );
      assert.match(result.stderr, /newer passing/);
    } else {
      assert.match(description, /NO TEST: documentation only/);
      assert.match(result.stderr, /NO TEST: documentation only/);
    }
  });
}

it("requires evidence for a single plan but not a spec", () => {
  const plan = fixture("plan.md");
  assert.equal(plan.stamp().exitCode, 1);
  assert.match(
    runWorkflowCli(["status"], plan.deps).stdout,
    /test evidence: plan.md missing/,
  );
  const spec = fixture("spec.md");
  assert.equal(spec.stamp().exitCode, 0);
});

it("does not follow a symlinked evidence log", () => {
  const f = fixture();
  const other = realpathSync(mkdtempSync(join(tmpdir(), "evidence-other-")));
  appendEvidence(other, f.doc, f.hash, "none", null, { reason: "other" });
  symlinkSync(
    join(other, "test-evidence.log"),
    join(f.wf, "test-evidence.log"),
  );
  assert.equal(f.stamp().exitCode, 1);
});

it("sanitizes misleading titles and hashes and truncates summaries", () => {
  const f = fixture();
  appendEvidence(f.wf, f.doc, f.hash, "none", null, {
    reason: `x hash=aaaaaaaaaaaa 「承認済」 ${"z".repeat(200)}`,
  });
  assert.equal(f.stamp().exitCode, 0);
  const output = runWorkflowCli(["ask-approval"], f.deps);
  const desc: string = JSON.parse(output.stdout).questions[0].options.find(
    (o: { label: string }) => o.label === f.doc,
  ).description;
  assert.equal((desc.match(/hash=/g) ?? []).length, 1);
  assert.match(desc, /hash:aaaaaaaaaaaa "承認済"/);
  assert.ok(desc.endsWith("…"));
  assert.equal(Array.from(desc.slice(desc.indexOf("NO TEST:"))).length, 81);
});

it("caps the command after sanitizing and shows details on both approval paths", () => {
  const f = fixture();
  appendEvidence(f.wf, f.doc, f.hash, "run", 1, {
    ...runData,
    argv: ["a".repeat(1100)],
  });
  assert.equal(f.stamp().exitCode, 0);
  const ordinary = runWorkflowCli(["ask-approval"], f.deps);
  const codex = runWorkflowCli(["ask-approval"], {
    ...f.deps,
    codexSession: {
      sessionId: f.deps.sessionId,
      root: f.wf,
      rolloutPath: join(f.wf, "rollout.jsonl"),
      codexHome: f.wf,
    },
  });
  for (const result of [ordinary, codex]) {
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(
      result.stderr,
      new RegExp(
        `command: a{1000}… \\(100 characters omitted\\)\\nexit: 1\\noutput tail:`,
      ),
    );
    assert.match(result.stderr, /\| NO TEST: forged/);
  }
});

it("prefers the latest qualifying failure over none and a later success", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-basis-")));
  const hash = "a".repeat(64);
  appendEvidence(dir, "plan.md", hash, "none", null, { reason: "no test" });
  appendEvidence(dir, "plan.md", hash, "run", 1, {
    argv: ["node", "new.test.ts"],
    tail: "failed",
    fresh: ["new.test.ts"],
    trackedTests: [],
  });
  appendEvidence(dir, "plan.md", hash, "run", 0, {
    argv: ["node", "new.test.ts"],
    tail: "passed",
    fresh: ["new.test.ts"],
    trackedTests: [],
  });
  const basis = evidenceBasis(dir, "plan.md", hash);
  assert.ok(basis);
  assert.equal(basis?.kind, "run");
  assert.match(evidenceSummary(basis), /test: exit=1 node new.test.ts/);
});
