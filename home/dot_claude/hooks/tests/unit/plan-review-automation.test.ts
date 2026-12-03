#!/usr/bin/env node --test

import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { APPROVAL_SUMMARY_RULE_LINES } from "../../lib/workflow-review-core.ts";
import {
  ALWAYS_ON_REVIEWERS,
  PLAN_NORMALIZERS,
  PLAN_REVIEWERS,
  SPEC_NORMALIZERS,
  SPEC_REVIEWERS,
  buildRecommendation,
  buildSummaryReminder,
  computeDocumentHash,
  computePlanHash,
  extractLatestReviewMarker,
  extractTargetPath,
  getWorkflowDocumentType,
  isPlanFile,
  isReviewCompletePendingApproval,
  isWorkflowDocument,
  normalizeForHash,
  normalizersForDocumentType,
  REVIEWER_CATALOG,
  reviewersForDocumentType,
  selectReviewers,
  stripReviewMarkers,
} from "../../implementations/plan-review-automation.ts";

describe("plan-review-automation.ts helpers", () => {
  it("isPlanFile detects plan.md in any directory", () => {
    strictEqual(isPlanFile("/tmp/plan.md"), true);
    strictEqual(isPlanFile("/project/.tmp/sessions/abcd1234/plan.md"), true);
    strictEqual(isPlanFile("/tmp/plan.mdx"), false);
    strictEqual(isPlanFile("/project/src/app.ts"), false);
  });

  it("extractTargetPath reads file_path for write-like tools", () => {
    strictEqual(
      extractTargetPath("Write", { file_path: ".tmp/plan.md" }),
      ".tmp/plan.md",
    );
    strictEqual(
      extractTargetPath("Edit", { file_path: ".tmp/plan.md" }),
      ".tmp/plan.md",
    );
    strictEqual(
      extractTargetPath("MultiEdit", { file_path: ".tmp/plan.md" }),
      ".tmp/plan.md",
    );
  });

  it("extractTargetPath reads notebook_path for NotebookEdit", () => {
    strictEqual(
      extractTargetPath("NotebookEdit", { notebook_path: ".tmp/plan.md" }),
      ".tmp/plan.md",
    );
  });

  it("extractTargetPath returns null for unsupported payload", () => {
    strictEqual(extractTargetPath("Write", { path: ".tmp/plan.md" }), null);
    strictEqual(extractTargetPath("Write", null), null);
    strictEqual(extractTargetPath("Bash", { command: "echo hi" }), null);
  });

  it("stripReviewMarkers removes auto-review markers", () => {
    const content = [
      "# Plan",
      "",
      "- task",
      "",
      "<!-- auto-review: verdict=pass; hash=abc -->",
    ].join("\n");

    strictEqual(stripReviewMarkers(content), "# Plan\n\n- task");
  });

  it("extractLatestReviewMarker parses verdict and hash from latest marker", () => {
    const content = [
      "# Plan",
      "",
      "<!-- auto-review: verdict=needs-work; hash=111 -->",
      "",
      "<!-- auto-review: verdict=pass; hash=222; at=2026-02-19T00:00:00.000Z -->",
    ].join("\n");

    deepStrictEqual(extractLatestReviewMarker(content), {
      verdict: "pass",
      hash: "222",
      designHash: null,
      parentSpecHash: null,
    });
  });

  it("extractLatestReviewMarker parses design-hash without hash key collision", () => {
    const content = [
      "# Plan",
      "",
      "<!-- auto-review: verdict=pass; hash=AAA; design-hash=DDD; parent-spec-hash=PPP; at=2026-05-20T00:00:00Z -->",
    ].join("\n");

    deepStrictEqual(extractLatestReviewMarker(content), {
      verdict: "pass",
      hash: "AAA",
      designHash: "DDD",
      parentSpecHash: "PPP",
    });
  });

  it("computePlanHash is stable regardless of marker presence", () => {
    const base = "# Plan\n\n- task";
    const withMarker = `${base}\n\n<!-- auto-review: verdict=pass; hash=abc -->\n`;

    strictEqual(computePlanHash(base), computePlanHash(withMarker));
  });

  it("computePlanHash is stable across Approval Status changes", () => {
    const pending = [
      "## Approval",
      "- Plan Status: complete",
      "- Review Status: pass",
      "- Approval Status: pending",
    ].join("\n");
    const approved = [
      "## Approval",
      "- Plan Status: complete",
      "- Review Status: pass",
      "- Approval Status: approved",
    ].join("\n");

    strictEqual(computePlanHash(pending), computePlanHash(approved));
  });

  it("computePlanHash is stable across checkbox state changes", () => {
    const unchecked = [
      "## Success Criteria",
      "- [ ] Tests pass",
      "- [ ] No regressions",
    ].join("\n");
    const checked = [
      "## Success Criteria",
      "- [x] Tests pass",
      "- [ ] No regressions",
    ].join("\n");

    strictEqual(computePlanHash(unchecked), computePlanHash(checked));
  });

  it("computePlanHash changes when substantive plan content changes", () => {
    const original = [
      "## Plan",
      "- Refactor module A",
      "## Approval",
      "- Approval Status: pending",
    ].join("\n");
    const modified = [
      "## Plan",
      "- Refactor module A and B",
      "## Approval",
      "- Approval Status: pending",
    ].join("\n");

    ok(computePlanHash(original) !== computePlanHash(modified));
  });

  it("normalizeForHash strips markers, approval value, and checkbox state", () => {
    const content = [
      "## Plan",
      "- [ ] task one",
      "- [x] task two",
      "## Approval",
      "- Approval Status: approved",
      "",
      "<!-- auto-review: verdict=pass; hash=abc -->",
    ].join("\n");

    const expected = [
      "## Plan",
      "- [ ] task one",
      "- [ ] task two",
      "## Approval",
      "- Approval Status:",
    ].join("\n");

    strictEqual(normalizeForHash(content), expected);
  });
});

describe("selectReviewers", () => {
  it("selects architecture-boundary-analyzer for English architecture keywords", () => {
    const content =
      "## Plan\nRefactor the module boundary and dependency graph";
    const result = selectReviewers(content);
    ok(result.some((r) => r.subagentType === "architecture-boundary-analyzer"));
  });

  it("selects architecture-boundary-analyzer for Japanese keywords", () => {
    const content = "## Plan\nアーキテクチャの変更と依存関係の整理";
    const result = selectReviewers(content);
    ok(result.some((r) => r.subagentType === "architecture-boundary-analyzer"));
  });

  it("selects security-vulnerability-analyzer for security keywords", () => {
    const content = "## Plan\nAdd authentication and authorization logic";
    const result = selectReviewers(content);
    ok(
      result.some((r) => r.subagentType === "security-vulnerability-analyzer"),
    );
  });

  it("returns empty array when no keywords match", () => {
    const content = "## Plan\nUpdate README with new instructions";
    const result = selectReviewers(content);
    strictEqual(result.length, 0);
  });

  it("limits to maximum 3 additional reviewers", () => {
    const content = [
      "## Plan",
      "Refactor architecture with security auth",
      "Optimize database migration performance cache",
      "Add resilience retry and deploy rollback",
      "Test coverage regression tdd strategy",
    ].join("\n");
    const result = selectReviewers(content);
    ok(result.length <= 3);
  });

  it("sorts by priority (lower number first)", () => {
    const content = [
      "## Plan",
      "Deploy rollback pipeline",
      "Architecture module boundary",
    ].join("\n");
    const result = selectReviewers(content);
    for (let i = 1; i < result.length; i++) {
      ok(result[i]!.priority >= result[i - 1]!.priority);
    }
  });

  it("ignores keywords inside Approval section", () => {
    const content = [
      "## Plan",
      "Update README",
      "## Approval",
      "- Plan Status: complete",
      "Architecture security database performance",
    ].join("\n");
    const result = selectReviewers(content);
    strictEqual(result.length, 0);
  });

  it("handles plan without Approval section", () => {
    const content = "## Plan\nAdd security token validation";
    const result = selectReviewers(content);
    ok(
      result.some((r) => r.subagentType === "security-vulnerability-analyzer"),
    );
  });
});

describe("buildRecommendation with dynamic reviewers", () => {
  it("uses one-round guidance after a plan update", () => {
    const text = buildRecommendation(
      "/tmp/plan-1.md",
      null,
      "## Reviewer Outputs (Round 1)\n\n### logic-validator\n- verdict: pass\n",
    );
    ok(!text.includes("Carried from"));
    ok(!text.includes("--full"));
    ok(text.includes("--extend"));
    ok(!text.includes("Review Status: pass|needs-work|blocker"));
    const pointer = buildRecommendation(
      "/tmp/plan-1.md",
      null,
      "## Reviewer Outputs (Round 1)\n",
      { fullTextEmittedForRound: 1 },
    );
    ok(pointer.includes("--extend"));
    ok(!pointer.includes("--full"));
  });

  it("includes all four standing reviewers on a first spec update", () => {
    const text = buildRecommendation("/tmp/spec.md", null, "# Spec\n");
    for (const name of [
      "logic-validator",
      "scope-justification-reviewer",
      "decision-quality-reviewer",
      "greenfield-perspective-reviewer",
    ])
      ok(text.includes(name), name);
    ok(text.includes("Reviewer briefs:"));
  });

  it("asks the human for another review after the first stamped round", () => {
    const text = buildRecommendation(
      "/tmp/plan.md",
      null,
      "## Reviewer Outputs (Round 1)\n\n<!-- auto-review: verdict=needs-work; hash=1; round=1 -->\n",
    );
    ok(text.includes("One review round completed"));
    ok(text.includes("--extend --reason"));
    ok(!text.includes("--self-extend"));
    ok(!text.includes("--reframer-extend"));
  });

  it("always includes logic-validator, scope-justification-reviewer, decision-quality-reviewer, and greenfield-perspective-reviewer", () => {
    const result = buildRecommendation(
      "/tmp/plan.md",
      null,
      "## Plan\nUpdate README",
    );
    ok(result.includes("logic-validator"));
    ok(result.includes("scope-justification-reviewer"));
    ok(result.includes("decision-quality-reviewer"));
    ok(result.includes("greenfield-perspective-reviewer"));
  });

  it("includes dynamic reviewers in recommendation text", () => {
    const result = buildRecommendation(
      "/tmp/plan.md",
      null,
      "## Plan\nRefactor the architecture boundary",
    );
    ok(result.includes("architecture-boundary-analyzer"));
    ok(result.includes("run ALL in parallel"));
  });

  it("includes reviewers= field with always-on and selected reviewer names", () => {
    const result = buildRecommendation(
      "/tmp/plan.md",
      null,
      "## Plan\nAdd security authentication",
    );
    ok(
      result.includes(
        "reviewers=logic-validator+scope-justification-reviewer+decision-quality-reviewer+greenfield-perspective-reviewer+security-vulnerability-analyzer",
      ),
    );
  });

  it("always uses parallel form even when no additional reviewers matched", () => {
    const result = buildRecommendation(
      "/tmp/plan.md",
      null,
      "## Plan\nUpdate README",
    );
    ok(result.includes("Recommended reviewers (run ALL in parallel):"));
    ok(
      result.includes(
        "reviewers=logic-validator+scope-justification-reviewer+decision-quality-reviewer+greenfield-perspective-reviewer",
      ),
    );
  });

  it("numbers catalog reviewers starting at 5 after always-on reviewers", () => {
    const result = buildRecommendation(
      "/tmp/plan.md",
      null,
      "## Plan\nRefactor the architecture boundary",
    );
    ok(result.includes("1. subagent_type: logic-validator"));
    ok(result.includes("2. subagent_type: scope-justification-reviewer"));
    ok(result.includes("3. subagent_type: decision-quality-reviewer"));
    ok(result.includes("4. subagent_type: greenfield-perspective-reviewer"));
    ok(result.includes("5. subagent_type:"));
  });

  it("warns explicitly that all reviewers are Agent subagent_types, not Skills", () => {
    const result = buildRecommendation(
      "/tmp/plan.md",
      null,
      "## Plan\nUpdate README",
    );
    ok(
      result.includes("Reviewers are not Skills"),
      "should explicitly state reviewers are Agent subagent_types",
    );
    ok(
      result.includes("Skill tool"),
      "should warn about reviewers sharing names with Skills",
    );
  });
});

describe("isReviewCompletePendingApproval", () => {
  function makePlan(opts: {
    planStatus?: string;
    reviewStatus?: string;
    approvalStatus?: string;
    markerVerdict?: string;
  }): {
    content: string;
    hash: string;
    marker: { verdict: string; hash: string } | null;
  } {
    const lines = [
      "## Plan",
      "Refactor module A",
      "",
      "## Approval",
      `- Plan Status: ${opts.planStatus ?? "complete"}`,
      `- Review Status: ${opts.reviewStatus ?? "pass"}`,
      `- Approval Status: ${opts.approvalStatus ?? "pending"}`,
    ];
    const content = lines.join("\n");
    const hash = computePlanHash(content);
    const marker =
      opts.markerVerdict != null ? { verdict: opts.markerVerdict, hash } : null;
    return { content, hash, marker };
  }

  it("returns true when plan is complete, review passed, and not yet approved", () => {
    const { content, hash, marker } = makePlan({ markerVerdict: "pass" });
    strictEqual(isReviewCompletePendingApproval(content, hash, marker), true);
  });

  it("returns false when plan is not complete", () => {
    const { content, hash, marker } = makePlan({
      planStatus: "draft",
      markerVerdict: "pass",
    });
    strictEqual(isReviewCompletePendingApproval(content, hash, marker), false);
  });

  it("returns false when already approved", () => {
    const { content, hash, marker } = makePlan({
      approvalStatus: "approved",
      markerVerdict: "pass",
    });
    strictEqual(isReviewCompletePendingApproval(content, hash, marker), false);
  });

  it("returns false when marker verdict is not pass", () => {
    const { content, hash, marker } = makePlan({ markerVerdict: "needs-work" });
    strictEqual(isReviewCompletePendingApproval(content, hash, marker), false);
  });

  it("returns false when marker hash does not match", () => {
    const { content, hash } = makePlan({ markerVerdict: "pass" });
    const staleMarker = { verdict: "pass", hash: "stale-hash" };
    strictEqual(
      isReviewCompletePendingApproval(content, hash, staleMarker),
      false,
    );
  });

  it("returns false when marker is null", () => {
    const { content, hash } = makePlan({});
    strictEqual(isReviewCompletePendingApproval(content, hash, null), false);
  });
});

describe("buildSummaryReminder", () => {
  const EXPECTED_LABELS = [
    "前提",
    "目指す状態",
    "今の状態",
    "やり方",
    "確かめ方",
    "Scope",
    "Key Decisions",
    "Risks / Unknowns",
    "Review Status",
    "Reviewer の verdict",
    "Open Questions",
    "Next Action",
  ];

  // Repo root = five levels up from this test file's directory.
  const workflowMdPath = fileURLToPath(
    new URL(
      "../../../../../home/dot_claude/rules/workflow.md",
      import.meta.url,
    ),
  );
  const workflowSummarySection = (): string => {
    const md = readFileSync(workflowMdPath, "utf-8");
    const start = md.indexOf("## Executive Summary");
    const end = md.indexOf("\n## ", start + 1);
    return md.slice(start, end === -1 ? undefined : end);
  };
  const lineStartingWith = (text: string, label: string): string => {
    const line = text.split("\n").find((l) => l.includes(`**${label}**`));
    ok(line !== undefined, `line for ${label} not found`);
    return line;
  };

  it("includes MANDATORY instruction and Executive Summary template", () => {
    const result = buildSummaryReminder("/tmp/sessions/abc/plan.md");
    ok(result.includes("MANDATORY"));
    ok(result.includes("Executive Summary"));
    ok(result.includes("/tmp/sessions/abc/plan.md"));
  });

  it("lists the 11 labels in the narrative order", () => {
    const result = buildSummaryReminder("/tmp/plan.md");
    const indices = EXPECTED_LABELS.map((label) =>
      result.indexOf(`**${label}**`),
    );
    for (const [i, index] of indices.entries()) {
      ok(index >= 0, `missing label: ${EXPECTED_LABELS[i]}`);
      if (i > 0) {
        ok(index > indices[i - 1]!, `out of order: ${EXPECTED_LABELS[i]}`);
      }
    }
  });

  it("tells every layer's reviewers that the approval centers on the Contract Delta", () => {
    for (const path of ["/tmp/spec.md", "/tmp/plan-1.md", "/tmp/plan.md"]) {
      const text = buildRecommendation(path, null, "# Doc\n");
      ok(
        text.includes("Contract Delta") &&
          text.includes("the approval centers on it"),
        path,
      );
    }
  });

  it("does not contain the retired Goal / Proposed Approach / Experience Delta labels", () => {
    const result = buildSummaryReminder("/tmp/plan.md");
    ok(!result.includes("**Goal**"));
    ok(!result.includes("**Proposed Approach**"));
    ok(!result.includes("**Experience Delta**"));
  });

  it("carries the per-layer source words in both the hook output and workflow.md", () => {
    const sources: Record<string, string[]> = {
      前提: ["親 spec", "オーダー"],
      目指す状態: ["Goal", "Contract Delta", "K"],
      確かめ方: ["入力 → 期待", "品質特性"],
    };
    const hook = buildSummaryReminder("/tmp/plan.md");
    const md = workflowSummarySection();
    for (const [label, words] of Object.entries(sources)) {
      for (const [name, text] of [
        ["hook", hook],
        ["workflow.md", md],
      ] as const) {
        const line = lineStartingWith(text, label);
        for (const word of words) {
          ok(line.includes(word), `${name} ${label} line lacks ${word}`);
        }
      }
    }
  });

  it("prints the shared rule lines in order, and N/A", () => {
    const result = buildSummaryReminder("/tmp/plan.md");
    let from = 0;
    for (const line of APPROVAL_SUMMARY_RULE_LINES) {
      const at = result.indexOf(line, from);
      ok(at >= 0, `missing or out of order: ${line.slice(0, 20)}`);
      from = at + line.length;
    }
    ok(result.includes("N/A"));
  });

  it("keeps each rule line short and free of repo-internal references", () => {
    const banned = [
      /ADR-\d{4}/,
      /docs\/decisions\//,
      /home\/dot_claude\//,
      /home\/\.chezmoi/,
      /\.skills\//,
    ];
    for (const line of APPROVAL_SUMMARY_RULE_LINES) {
      ok(line.length <= 150, `${line.length} chars: ${line}`);
      ok(line.split("。").length - 1 <= 2, `too many sentences: ${line}`);
      for (const re of banned) ok(!re.test(line), `${re} in: ${line}`);
    }
    strictEqual(APPROVAL_SUMMARY_RULE_LINES.length, 5);
  });

  it("asks for the work, the post-order remarks and decision reasons in the template", () => {
    const result = buildSummaryReminder("/tmp/plan.md");
    const premise = lineStartingWith(result, "前提");
    ok(
      premise.includes("どの作業か") && premise.includes("オーダー以降の発言"),
    );
    ok(premise.includes("親 spec") && premise.includes("オーダー"));
    const decisions = lineStartingWith(result, "Key Decisions");
    ok(decisions.includes("決定ごとに") && decisions.includes("除外"));
  });

  // Each marker word must be in workflow.md's summary section and, unless it is
  // workflow.md only, in the shared rule line named by `line` (0-based).
  const MARKERS: { word: string; line: number | null }[] = [
    { word: "直前の発言さえ", line: 0 },
    { word: "どの作業か", line: 1 },
    { word: "中身", line: 3 },
    { word: "除外した指摘", line: 4 },
    { word: "決定ごとに", line: 4 },
    { word: "注記を読み", line: null },
  ];
  it("keeps workflow.md and the shared rule lines in step through marker words", () => {
    const md = workflowSummarySection();
    for (const { word, line } of MARKERS) {
      ok(md.includes(word), `workflow.md lacks ${word}`);
      if (line !== null) {
        ok(
          (APPROVAL_SUMMARY_RULE_LINES[line] as string).includes(word),
          `rule line ${line + 1} lacks ${word}`,
        );
      }
    }
  });

  it("keeps repo-internal references out of the workflow.md summary section", () => {
    const md = workflowSummarySection();
    for (const re of [
      /ADR-\d{4}/,
      /docs\/decisions\//,
      /home\/dot_claude\//,
      /\.skills\//,
    ]) {
      ok(!re.test(md), `${re} in workflow.md summary section`);
    }
  });

  it("keeps the Review Status and Next Action lines unchanged", () => {
    const result = buildSummaryReminder("/tmp/plan.md");
    strictEqual(
      lineStartingWith(result, "Review Status"),
      "- **Review Status**: verdict / reviewers / hash from auto-review marker",
    );
    strictEqual(
      lineStartingWith(result, "Next Action"),
      "- **Next Action**: 続けて出す承認の質問で文書を選択 / 議論したい場合は Esc でキャンセルしてチャットし、合意後に `approve` / 追加修正を依頼",
    );
  });

  it("does not use wording that reads as already approved", () => {
    ok(!buildSummaryReminder("/tmp/plan.md").includes("approved"));
  });

  it("matches the label sequence of the workflow.md Executive Summary section", () => {
    // Every bold span in the section is an item label, so an extra or a
    // leftover label (e.g. a retired **Goal**) breaks the equality.
    const labels = [
      ...workflowSummarySection().matchAll(/\*\*([^*]+)\*\*/g),
    ].map((m) => m[1]);
    deepStrictEqual(labels, EXPECTED_LABELS);
  });
});

describe("SPEC_REVIEWERS / PLAN_REVIEWERS derivation", () => {
  it("ALWAYS_ON_REVIEWERS is an alias of SPEC_REVIEWERS (backward compat)", () => {
    strictEqual(ALWAYS_ON_REVIEWERS, SPEC_REVIEWERS);
  });

  it("SPEC_REVIEWERS contains the 4 design-layer slugs in order", () => {
    const expected = [
      "logic-validator",
      "scope-justification-reviewer",
      "decision-quality-reviewer",
      "greenfield-perspective-reviewer",
    ];
    deepStrictEqual(
      SPEC_REVIEWERS.map((r) => r.slug as string),
      expected,
    );
  });

  it("PLAN_REVIEWERS contains the 2 execution-layer slugs in order", () => {
    const expected = ["logic-validator", "scope-justification-reviewer"];
    deepStrictEqual(
      PLAN_REVIEWERS.map((r) => r.slug as string),
      expected,
    );
  });

  it("logic-validator and scope-justification-reviewer appear in both layers (intentional duplication)", () => {
    const specSlugs = new Set(SPEC_REVIEWERS.map((r) => r.slug as string));
    const planSlugs = new Set(PLAN_REVIEWERS.map((r) => r.slug as string));
    ok(specSlugs.has("logic-validator"));
    ok(planSlugs.has("logic-validator"));
    ok(specSlugs.has("scope-justification-reviewer"));
    ok(planSlugs.has("scope-justification-reviewer"));
  });

  it("decision-quality-reviewer and greenfield-perspective-reviewer are spec-only", () => {
    const planSlugs = new Set(PLAN_REVIEWERS.map((r) => r.slug as string));
    ok(!planSlugs.has("decision-quality-reviewer"));
    ok(!planSlugs.has("greenfield-perspective-reviewer"));
  });

  it("derives spec alwaysOnLines with exact format including em-dash separator", () => {
    const expected = [
      "1. subagent_type: logic-validator — Check logical consistency, assumptions, and contradictions",
      "2. subagent_type: scope-justification-reviewer — Verify change justification, scope coherence, and near-term necessity",
      "3. subagent_type: decision-quality-reviewer — Detect dominant-axis misalignment in design decisions (Decision Quality framework)",
      "4. subagent_type: greenfield-perspective-reviewer — Reconstruct the order from a clean slate and surface ambition gaps the incremental plan dropped",
    ];
    deepStrictEqual(
      SPEC_REVIEWERS.map(
        (r, i) => `${i + 1}. subagent_type: ${r.slug} — ${r.responsibility}`,
      ),
      expected,
    );
  });
});

describe("computeDocumentHash with normalizers", () => {
  it("computeDocumentHash equals computePlanHash when SPEC_NORMALIZERS is passed", () => {
    const content = "## Plan\n- task\n";
    strictEqual(
      computeDocumentHash(content, SPEC_NORMALIZERS),
      computePlanHash(content),
    );
  });

  it("computeDocumentHash with PLAN_NORMALIZERS is currently equivalent to SPEC_NORMALIZERS", () => {
    const content =
      "## Plan\n- [x] task\n## Approval\n- Approval Status: pending\n";
    strictEqual(
      computeDocumentHash(content, SPEC_NORMALIZERS),
      computeDocumentHash(content, PLAN_NORMALIZERS),
    );
  });

  it("normalizersForDocumentType picks plan normalizers for plan-numbered, spec normalizers otherwise", () => {
    strictEqual(normalizersForDocumentType("plan-numbered"), PLAN_NORMALIZERS);
    strictEqual(normalizersForDocumentType("spec"), SPEC_NORMALIZERS);
    strictEqual(normalizersForDocumentType("plan"), SPEC_NORMALIZERS);
  });

  it("reviewersForDocumentType picks plan reviewers for plan-numbered, spec reviewers otherwise", () => {
    strictEqual(reviewersForDocumentType("plan-numbered"), PLAN_REVIEWERS);
    strictEqual(reviewersForDocumentType("spec"), SPEC_REVIEWERS);
    strictEqual(reviewersForDocumentType("plan"), SPEC_REVIEWERS);
  });
});

describe("getWorkflowDocumentType / isWorkflowDocument", () => {
  it("detects spec.md / plan.md / plan-numbered.md", () => {
    strictEqual(getWorkflowDocumentType("/tmp/spec.md"), "spec");
    strictEqual(getWorkflowDocumentType("/tmp/plan.md"), "plan");
    strictEqual(getWorkflowDocumentType("/tmp/plan-1.md"), "plan-numbered");
    strictEqual(getWorkflowDocumentType("/tmp/plan-99.md"), "plan-numbered");
  });

  it("rejects suffixed / dotted / non-numeric variants (false-allow防止)", () => {
    strictEqual(getWorkflowDocumentType("/tmp/plan-draft.md"), null);
    strictEqual(getWorkflowDocumentType("/tmp/plan-rejected.md"), null);
    strictEqual(getWorkflowDocumentType("/tmp/plan-template.md"), null);
    strictEqual(getWorkflowDocumentType("/tmp/plan-1.md.bak"), null);
    strictEqual(getWorkflowDocumentType("/tmp/plan-1.md.swp"), null);
    strictEqual(getWorkflowDocumentType("/tmp/.plan-1.md"), null);
    strictEqual(getWorkflowDocumentType("/tmp/plan-.md"), null);
    strictEqual(getWorkflowDocumentType("/tmp/plan-1a.md"), null);
    strictEqual(getWorkflowDocumentType("/tmp/plan-2-draft.md"), null);
    strictEqual(getWorkflowDocumentType("/tmp/plan-2-wip.md"), null);
  });

  it("isWorkflowDocument returns true for spec/plan/plan-N.md and false otherwise", () => {
    strictEqual(isWorkflowDocument("/tmp/spec.md"), true);
    strictEqual(isWorkflowDocument("/tmp/plan.md"), true);
    strictEqual(isWorkflowDocument("/tmp/plan-7.md"), true);
    strictEqual(isWorkflowDocument("/tmp/plan-2-draft.md"), false);
    strictEqual(isWorkflowDocument("/tmp/research.md"), false);
    strictEqual(isWorkflowDocument("/tmp/code.ts"), false);
  });
});

describe("buildRecommendation document-type branching", () => {
  it("for spec.md uses spec reviewers (4 names) and points to review-brief instead of a <spec> wrap note", () => {
    const result = buildRecommendation(
      "/tmp/wf/spec.md",
      null,
      "## Goal\nDesign a new module",
    );
    ok(result.includes("spec.md was updated"));
    ok(result.includes("logic-validator"));
    ok(result.includes("decision-quality-reviewer"));
    ok(result.includes("greenfield-perspective-reviewer"));
    ok(!result.includes("<spec>...</spec>"));
    ok(result.includes("workflow-cli review-brief"));
  });

  it("for plan-N.md uses plan reviewers (2 names) and includes parent-spec-hash field", () => {
    const result = buildRecommendation(
      "/tmp/wf/plan-1.md",
      null,
      "## Tasks\n- T1: implement",
      {
        documentType: "plan-numbered",
        specPath: "/tmp/wf/spec.md",
        parentSpecHash: "abcdef1234",
      },
    );
    ok(result.includes("plan-1.md was updated"));
    ok(result.includes("logic-validator"));
    ok(result.includes("scope-justification-reviewer"));
    ok(result.includes("parent-spec-hash=abcdef1234"));
    ok(!result.includes("<plan>...</plan>"));
    ok(result.includes("workflow-cli review-brief"));
    // Plan layer does not include design-layer reviewers as always-on.
    ok(!result.includes("1. subagent_type: decision-quality-reviewer"));
    ok(!result.includes("1. subagent_type: greenfield-perspective-reviewer"));
  });

  it("for plan.md (single-layer) uses spec reviewers and no parent-spec-hash field", () => {
    const result = buildRecommendation(
      "/tmp/wf/plan.md",
      null,
      "## Plan\n- task",
    );
    ok(result.includes("plan.md was updated"));
    ok(result.includes("decision-quality-reviewer"));
    ok(!result.includes("parent-spec-hash"));
  });

  it("plan-N.md without computed parent-spec-hash falls back to placeholder", () => {
    const result = buildRecommendation(
      "/tmp/wf/plan-1.md",
      null,
      "## Tasks\n- T1: implement",
      { documentType: "plan-numbered", specPath: "/tmp/wf/spec.md" },
    );
    ok(result.includes("parent-spec-hash=<spec.md hash here>"));
  });
});

describe("doc drift detection (integration boundary)", () => {
  const RULES_DIR = fileURLToPath(new URL("../../../rules/", import.meta.url));
  const DOC_BASENAMES = ["workflow.md", "external-review.md"];

  // Slugs in the SSoT regions appear inside backticks (`logic-validator`) or
  // after the bold marker `**logic-validator**`. We extract slugs only from
  // these specific contexts to avoid picking up marker words like
  // "spec-reviewer" / "plan-reviewer" embedded in marker comments themselves.
  const INLINE_CODE_SLUG_REGEX =
    /`([a-z][a-z-]*-(?:reviewer|validator|evaluator))`/g;
  const BOLD_SLUG_REGEX =
    /\*\*([a-z][a-z-]*-(?:reviewer|validator|evaluator))\*\*/g;

  function readDoc(basename: string): string {
    return readFileSync(join(RULES_DIR, basename), "utf-8");
  }

  function extractSsotRegion(
    content: string,
    layer: "spec-reviewers" | "plan-reviewers",
  ): string {
    const startMarker = `<!-- ssot:${layer}:start -->`;
    const endMarker = `<!-- ssot:${layer}:end -->`;
    const startIdx = content.indexOf(startMarker);
    const endIdx = content.indexOf(endMarker);
    return content.slice(startIdx + startMarker.length, endIdx);
  }

  function extractSlugSet(region: string): Set<string> {
    const slugs = new Set<string>();
    let match: RegExpExecArray | null;
    INLINE_CODE_SLUG_REGEX.lastIndex = 0;
    while ((match = INLINE_CODE_SLUG_REGEX.exec(region)) !== null) {
      if (match[1]) slugs.add(match[1]);
    }
    BOLD_SLUG_REGEX.lastIndex = 0;
    while ((match = BOLD_SLUG_REGEX.exec(region)) !== null) {
      if (match[1]) slugs.add(match[1]);
    }
    return slugs;
  }

  for (const basename of DOC_BASENAMES) {
    for (const layer of ["spec-reviewers", "plan-reviewers"] as const) {
      const startMarker = `<!-- ssot:${layer}:start -->`;
      const endMarker = `<!-- ssot:${layer}:end -->`;

      it(`${basename} contains both ${layer} SSoT markers`, () => {
        const content = readDoc(basename);
        ok(
          content.includes(startMarker),
          `${basename} is missing ${startMarker}`,
        );
        ok(content.includes(endMarker), `${basename} is missing ${endMarker}`);
      });

      it(`${basename} ${layer} markers appear in start-then-end order`, () => {
        const content = readDoc(basename);
        const startIdx = content.indexOf(startMarker);
        const endIdx = content.indexOf(endMarker);
        ok(
          startIdx !== -1 && endIdx !== -1 && startIdx < endIdx,
          `${basename} ${layer} markers out of order: start=${startIdx}, end=${endIdx}`,
        );
      });
    }

    it(`${basename} spec-reviewers SSoT region slug set equals SPEC_REVIEWERS slug set`, () => {
      const content = readDoc(basename);
      const region = extractSsotRegion(content, "spec-reviewers");
      const docSlugs = extractSlugSet(region);
      const constantSlugs = new Set(
        SPEC_REVIEWERS.map((r) => r.slug as string),
      );
      deepStrictEqual(docSlugs, constantSlugs);
    });

    it(`${basename} plan-reviewers SSoT region slug set equals PLAN_REVIEWERS slug set`, () => {
      const content = readDoc(basename);
      const region = extractSsotRegion(content, "plan-reviewers");
      const docSlugs = extractSlugSet(region);
      const constantSlugs = new Set(
        PLAN_REVIEWERS.map((r) => r.slug as string),
      );
      deepStrictEqual(docSlugs, constantSlugs);
    });
  }
});

describe("review launch guidance", () => {
  it("routes each round and quotes populated paths", () => {
    const result = buildRecommendation(
      "/tmp/a b/x; touch y/spec.md",
      null,
      "## Spec",
      { documentType: "spec", projectRoot: "/abs/repo" },
    );
    ok(result.includes("delegation route --kind review --size <S|M|L>"));
    ok(
      result.includes(
        "--doc spec.md --wf-dir '/tmp/a b/x; touch y' --root /abs/repo",
      ),
    );
    ok(
      result.includes(
        "workflow-cli review-brief spec.md <reviewer> > <brief ファイル>",
      ),
    );
    ok(result.includes("--brief <brief ファイル>"));
    ok(result.includes("Skill tool"));
    ok(!result.includes("always use Agent tool"));
    ok(
      buildRecommendation("/abs/wf/spec.md", null, "## Spec", {
        documentType: "spec",
      }).includes("--root <projectRoot>"),
    );
  });
});
