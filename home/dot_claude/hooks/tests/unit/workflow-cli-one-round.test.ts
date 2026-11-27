import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runWorkflowCli as runWorkflowCliOriginal } from "../../cli/workflow.ts";
import { existsSync } from "node:fs";
import { appendEvidence } from "../../lib/test-evidence.ts";
import { getRoundBudgetPhase } from "../../lib/workflow-review-core.ts";
import {
  computeDocumentHash,
  computeStampHash,
} from "../../lib/document-hash.ts";
import { evaluateTarget } from "../../lib/workflow-gate.ts";
import { parseLatestAutoReviewMarker } from "../../lib/workflow-marker.ts";
import { mkdirSync } from "node:fs";
import {
  seedWorkflow,
  approvedWorkflowRepo,
  buildPlanContent,
  buildPlanNContent,
  computeWorkflowRepoPlanHash,
  recordApprovalsForTest,
} from "../support/test-helpers.ts";

const now = new Date("2026-11-14T15:00:00.000Z");
function runWorkflowCli(
  ...args: Parameters<typeof runWorkflowCliOriginal>
): ReturnType<typeof runWorkflowCliOriginal> {
  const [argv, deps] = args;
  const doc = argv[1];
  if (
    argv[0] === "stamp" &&
    doc &&
    /^plan(?:-\d+)?\.md$/.test(doc) &&
    existsSync(join(deps.wfDir, doc))
  ) {
    const verdict = argv[argv.indexOf("--verdict") + 1] ?? "pass";
    const hash = computeStampHash(
      readFileSync(join(deps.wfDir, doc), "utf8"),
      verdict,
    );
    if (hash)
      appendEvidence(deps.wfDir, doc, hash, "none", null, {
        reason: "existing test fixture",
      });
  }
  return runWorkflowCliOriginal(...args);
}
const stamped = [
  "## Reviewer Outputs (Round 1)",
  "",
  "### logic-validator",
  "",
  "- verdict: needs-work",
  "",
  `<!-- intent-triage: adopted=1; excluded=0; plan=1; impl=0; round=1; at=${now.toISOString()} -->`,
  `<!-- auto-review: verdict=needs-work; hash=fixture; round=1; at=${now.toISOString()} -->`,
].join("\n");

function seed(tail: string, doc = "plan-1.md") {
  const wf = realpathSync(mkdtempSync(join(tmpdir(), "one-round-")));
  const path = join(wf, doc);
  writeFileSync(
    path,
    `# Plan\n\n## Approval\n\n- Plan Status: complete\n- Review Status: needs-work\n- Approval Status: pending\n\n${tail}\n`,
  );
  return {
    wf,
    path,
    deps: {
      cwd: wf,
      wfDir: wf,
      sessionId: "test-ses",
      wfDirSource: "derived" as const,
      now,
      ledgerPath: join(wf, "reviewer-runs.log"),
    },
  };
}

describe("one review round", () => {
  it("uses the human-only phase after the first round", () => {
    assert.equal(getRoundBudgetPhase(0), "open");
    assert.equal(getRoundBudgetPhase(1), "human-only");
    assert.equal(getRoundBudgetPhase(9), "human-only");
  });

  it("starts round one", () => {
    const { path, deps } = seed("");
    assert.equal(runWorkflowCli(["round", "plan-1.md"], deps).exitCode, 0);
    assert.match(readFileSync(path, "utf8"), /## Reviewer Outputs \(Round 1\)/);
  });

  it("uses the same first-round roster with or without --full", () => {
    const ordinary = seed("");
    const full = seed("");
    assert.equal(
      runWorkflowCli(["round", "plan-1.md"], ordinary.deps).exitCode,
      0,
    );
    assert.equal(
      runWorkflowCli(["round", "plan-1.md", "--full"], full.deps).exitCode,
      0,
    );
    assert.equal(
      readFileSync(ordinary.path, "utf8"),
      readFileSync(full.path, "utf8"),
    );
  });

  it("contract DW-18: records human extension after round one", () => {
    const { wf, path, deps } = seed(stamped);
    const result = runWorkflowCli(
      ["round", "plan-1.md", "--extend", "--reason", "user requested review"],
      deps,
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(readFileSync(path, "utf8"), /## Reviewer Outputs \(Round 2\)/);
    assert.match(
      readFileSync(join(wf, "round-extensions.log"), "utf8"),
      /\thuman\t/,
    );
  });

  it("keeps the round budget after a pass and subsequent edit", () => {
    const { path, deps } = seed(stamped, "spec.md");
    let content = readFileSync(path, "utf8").replace(
      "verdict=needs-work; hash=fixture",
      "verdict=pass; hash=PLACEHOLDER",
    );
    content = content.replace("PLACEHOLDER", computeDocumentHash(content));
    writeFileSync(path, `${content}\n## Risks\nA later change.\n`);
    const result = runWorkflowCli(["round", "spec.md"], deps);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /--extend/);
  });

  it("requires a reason for human extension", () => {
    const { path, deps } = seed(stamped);
    const before = readFileSync(path, "utf8");
    const result = runWorkflowCli(["round", "plan-1.md", "--extend"], deps);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /--reason/);
    assert.equal(readFileSync(path, "utf8"), before);
  });

  it("rejects reframer extension", () => {
    const { path, deps } = seed(stamped);
    const before = readFileSync(path, "utf8");
    const result = runWorkflowCli(
      ["round", "plan-1.md", "--reframer-extend", "--reason", "x"],
      deps,
    );
    assert.equal(result.exitCode, 1);
    assert.equal(readFileSync(path, "utf8"), before);
  });

  it("contract DW-18: refuses a second plain round after a stamped round", () => {
    const { path, deps } = seed(stamped);
    const before = readFileSync(path, "utf8");
    const result = runWorkflowCli(["round", "plan-1.md"], deps);
    assert.notEqual(result.exitCode, 0);
    assert.match(result.stderr, /--extend/);
    assert.match(result.stderr, /stamp/);
    assert.equal(readFileSync(path, "utf8"), before);
  });

  it("rejects self extension", () => {
    const { path, deps } = seed(stamped);
    const before = readFileSync(path, "utf8");
    const result = runWorkflowCli(
      [
        "round",
        "plan-1.md",
        "--self-extend",
        "--cause",
        "landing",
        "--reason",
        "x",
      ],
      deps,
    );
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /--extend/);
    assert.equal(readFileSync(path, "utf8"), before);
  });
});

describe("legacy compatibility", () => {
  it("counts old self and reframer rows in status", () => {
    const { wf, deps } = seed(stamped, "spec.md");
    writeFileSync(
      join(wf, "round-extensions.log"),
      [
        `${now.toISOString()}\tspec.md\t2\tself\told\tlanding`,
        `${now.toISOString()}\tspec.md\t3\treframer\told\t-`,
        "",
      ].join("\n"),
    );
    const status = runWorkflowCli(["status"], deps);
    assert.equal(status.exitCode, 0, status.stderr);
    assert.match(status.stdout, /self 1.*reframer 1/);
  });

  it("ignores an unreadable legacy baseline when starting round one", () => {
    const { wf, path, deps } = seed("", "spec.md");
    mkdirSync(join(wf, ".design-baseline"));
    const result = runWorkflowCli(["round", "spec.md"], deps);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(readFileSync(path, "utf8"), /Reviewer Outputs \(Round 1\)/);
    assert.ok(!result.stderr.includes(".design-baseline"));
  });

  it("describes only human extensions in both help forms", () => {
    const { deps } = seed("");
    for (const args of [["--help"], ["round", "--help"]]) {
      const result = runWorkflowCli(args, deps);
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /--extend.*--reason/);
      assert.match(result.stdout, /one review round/);
      assert.doesNotMatch(
        result.stdout,
        /--self-extend|--reframer-extend|--cause/,
      );
    }
  });

  it("allows an approved plan with a round five marker", () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "round-five-gate-")));
    const wf = join(repo, ".tmp", "sessions", "test");
    mkdirSync(wf, { recursive: true });
    writeFileSync(join(wf, "research.md"), "research\n");
    const spec = buildPlanContent(approvedWorkflowRepo());
    writeFileSync(join(wf, "spec.md"), spec);
    const plan = buildPlanNContent(
      approvedWorkflowRepo(),
      ["src/a.ts"],
      computeWorkflowRepoPlanHash(spec),
    ).replace("round=1", "round=5");
    writeFileSync(join(wf, "plan-1.md"), plan);
    recordApprovalsForTest(wf);
    assert.equal(
      evaluateTarget({
        wfDir: wf,
        projectRoot: repo,
        target: join(repo, "src/a.ts"),
      }).kind,
      "allow",
    );
  });
});

describe("stamp requires triage", () => {
  it("contract DW-9: refuses stamp without triage, then accepts it after triage", () => {
    const reviewers = ["logic-validator", "scope-justification-reviewer"];
    const { wf, ledger } = seedWorkflow({
      doc: "plan-1.md",
      round: 1,
      ledgerSlugs: reviewers,
    });
    const docPath = join(wf, "plan-1.md");
    writeFileSync(
      docPath,
      readFileSync(docPath, "utf8").replaceAll(
        "- verdict: ",
        "- verdict: pass",
      ),
    );
    const deps = {
      cwd: wf,
      wfDir: wf,
      sessionId: "test-ses",
      wfDirSource: "derived" as const,
      now,
      ledgerPath: ledger,
    };
    const stamp = () =>
      runWorkflowCli(
        [
          "stamp",
          "plan-1.md",
          "--verdict",
          "pass",
          "--reviewers",
          reviewers.join("+"),
        ],
        deps,
      );
    const before = readFileSync(join(wf, "plan-1.md"), "utf8");
    const refused = stamp();
    assert.equal(refused.exitCode, 1);
    assert.match(refused.stderr, /triage/);
    assert.equal(readFileSync(join(wf, "plan-1.md"), "utf8"), before);
    const triage = runWorkflowCli(
      [
        "triage",
        "plan-1.md",
        "--adopted",
        "1",
        "--excluded",
        "0",
        "--plan",
        "1",
        "--impl",
        "0",
      ],
      deps,
    );
    assert.equal(triage.exitCode, 0, triage.stderr);
    assert.match(triage.stdout, /next:.*--verdict pass/);
    assert.doesNotMatch(
      triage.stdout.split("\n").find((line) => line.startsWith("next:")) ?? "",
      /needs-work/,
    );
    const accepted = stamp();
    assert.equal(accepted.exitCode, 0, accepted.stderr);
    assert.match(
      readFileSync(join(wf, "plan-1.md"), "utf8"),
      /Review Status: pass/,
    );
  });
});

describe("re-stamping review sections", () => {
  function fixture(doc: "spec.md" | "plan-1.md" = "spec.md") {
    const reviewers =
      doc === "spec.md"
        ? [
            "logic-validator",
            "scope-justification-reviewer",
            "decision-quality-reviewer",
            "greenfield-perspective-reviewer",
          ]
        : ["logic-validator", "scope-justification-reviewer"];
    const { wf, ledger } = seedWorkflow({
      doc,
      round: 1,
      ledgerSlugs: reviewers,
    });
    const path = join(wf, doc);
    writeFileSync(
      path,
      `${readFileSync(path, "utf8")}\n## Key Decisions\noriginal\n\n## Alternative Approaches (Greenfield View)\noriginal\n\n## Tasks\noriginal\n\n## Risks\noriginal\n\n<!-- intent-triage: adopted=0; excluded=0; plan=0; impl=0; round=1; at=${now.toISOString()} -->\n`,
    );
    const deps = {
      cwd: wf,
      wfDir: wf,
      sessionId: "test-ses",
      wfDirSource: "derived" as const,
      now,
      ledgerPath: ledger,
    };
    const stamp = () =>
      runWorkflowCli(
        ["stamp", doc, "--verdict", "pass", "--reviewers", reviewers.join("+")],
        deps,
      );
    const edit = (section: string) =>
      writeFileSync(
        path,
        readFileSync(path, "utf8").replace(
          `## ${section}\n`,
          `## ${section}\nchanged\n`,
        ),
      );
    return { path, stamp, edit };
  }

  for (const [doc, section] of [
    ["spec.md", "Key Decisions"],
    ["spec.md", "Alternative Approaches (Greenfield View)"],
    ["plan-1.md", "Tasks"],
  ] as const) {
    it(`rejects a changed ${section} in ${doc}`, () => {
      const f = fixture(doc);
      assert.equal(f.stamp().exitCode, 0);
      f.edit(section);
      const before = readFileSync(f.path, "utf8");
      const result = f.stamp();
      assert.equal(result.exitCode, 1);
      assert.match(result.stderr, /--extend/);
      assert.equal(readFileSync(f.path, "utf8"), before);
    });
  }

  it("contract DW-10: rejects changed Key Decisions in the same round", () => {
    const f = fixture("spec.md");
    assert.equal(f.stamp().exitCode, 0);
    f.edit("Key Decisions");
    const before = readFileSync(f.path, "utf8");
    const result = f.stamp();
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /--extend/);
    assert.equal(readFileSync(f.path, "utf8"), before);
  });

  it("rejects a changed Contract Delta in the same round", () => {
    const f = fixture("spec.md");
    assert.equal(f.stamp().exitCode, 0);
    writeFileSync(
      f.path,
      readFileSync(f.path, "utf8").replace(
        "- なし: fixture",
        "- なし: fixture\n- 消す: DW-99",
      ),
    );
    const result = f.stamp();
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /--extend/);
  });

  it("contract DW-10: allows a risk edit after the first stamp", () => {
    const f = fixture();
    assert.equal(f.stamp().exitCode, 0);
    const content = readFileSync(f.path, "utf8");
    const markers = [...content.matchAll(/<!-- auto-review:.*?-->/g)];
    assert.match(
      markers.at(-1)?.[0] ?? "",
      new RegExp(`(?:^|; )hash=${computeDocumentHash(content)};`),
    );
    f.edit("Risks");
    assert.equal(f.stamp().exitCode, 0);
  });

  it("contract DW-9: a stamp of a document without design sections writes a marker the gate reads", () => {
    const f = fixture("spec.md");
    writeFileSync(
      f.path,
      readFileSync(f.path, "utf8")
        .replace(/## Files\n```\nsrc\/a.ts\n```\n/, "")
        .replace(/## (Key Decisions|Tasks)\n(original|- T1: implement)\n/g, ""),
    );
    assert.doesNotMatch(
      readFileSync(f.path, "utf8"),
      /^## (Files|Key Decisions|Scope|Tasks)$/m,
    );
    assert.equal(f.stamp().exitCode, 0);
    const content = readFileSync(f.path, "utf8");
    const marker = parseLatestAutoReviewMarker(content);
    assert.equal(marker?.verdict, "pass");
    assert.equal(marker?.hash, computeDocumentHash(content));
  });

  it("accepts an approved plan marker containing a review hash at the gate", () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "one-round-gate-")));
    const wf = join(repo, ".tmp", "sessions", "test");
    mkdirSync(wf, { recursive: true });
    writeFileSync(join(wf, "research.md"), "research\n");
    const spec = buildPlanContent(approvedWorkflowRepo());
    writeFileSync(join(wf, "spec.md"), spec);
    const plan = buildPlanNContent(
      approvedWorkflowRepo(),
      ["src/a.ts"],
      computeWorkflowRepoPlanHash(spec),
    ).replace("; at=", "; review-hash=abc; at=");
    writeFileSync(join(wf, "plan-1.md"), plan);
    recordApprovalsForTest(wf);
    assert.equal(
      evaluateTarget({
        wfDir: wf,
        projectRoot: repo,
        target: join(repo, "src/a.ts"),
      }).kind,
      "allow",
    );
  });

  it("allows design edits before the first stamp", () => {
    const f = fixture();
    f.edit("Key Decisions");
    assert.equal(f.stamp().exitCode, 0);
  });

  it("rejects a legacy marker with no review hash", () => {
    const f = fixture("plan-1.md");
    assert.equal(f.stamp().exitCode, 0);
    writeFileSync(
      f.path,
      readFileSync(f.path, "utf8").replace(/; review-hash=[^;]+/, ""),
    );
    const result = f.stamp();
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /--extend/);
  });
});
