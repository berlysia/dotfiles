#!/usr/bin/env node --test

import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { existsSync, mkdtempSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bareSlug,
  buildRecommendation,
  buildReviewBrief,
  canSkip,
  type CacheState,
  computeDocumentHash,
  formatExtensionLogLine,
  formatRoundBudgetGuidance,
  formatRoundBudgetHeadline,
  getRoundBudgetPhase,
  getRoundsInCycle,
  isCompleteAndChanged,
  isRecordedAgentSlug,
  PLAN_REVIEWERS,
  planRoundReviewers,
  readDocCache,
  REVIEWER_CATALOG,
  type RoundBudgetPhase,
  sanitizeExtensionReason,
  scanPlaceholders,
  selectReviewers,
  SPEC_NORMALIZERS,
  SPEC_REVIEWERS,
  writeDocCache,
} from "../../lib/workflow-review-core.ts";
import type { AutoReviewMarker } from "../../lib/workflow-marker.ts";
import { parseMetadata } from "../../lib/workflow-review-meta.ts";
import { seedCache } from "../support/test-helpers.ts";

describe("workflow-review-core: reviewer roster slugs", () => {
  it("SPEC_REVIEWERS carries the 4 design-layer slugs in order", () => {
    deepStrictEqual(
      SPEC_REVIEWERS.map((r) => r.slug as string),
      [
        "logic-validator",
        "scope-justification-reviewer",
        "decision-quality-reviewer",
        "greenfield-perspective-reviewer",
      ],
    );
  });

  it("PLAN_REVIEWERS carries the 2 execution-layer slugs in order", () => {
    deepStrictEqual(
      PLAN_REVIEWERS.map((r) => r.slug as string),
      ["logic-validator", "scope-justification-reviewer"],
    );
  });
});

describe("workflow-review-core: canSkip", () => {
  const marker = (verdict: string, hash: string): AutoReviewMarker => ({
    verdict,
    hash,
    designHash: null,
    parentSpecHash: null,
  });
  const cache = (planHash: string): CacheState => ({
    planHash,
    recommendedAt: "2026-01-01T00:00:00.000Z",
  });

  it("returns true when marker hash matches and verdict is non-empty", () => {
    strictEqual(canSkip(null, "abc", marker("pass", "abc")), true);
  });

  it("returns true when cache planHash matches, regardless of marker", () => {
    strictEqual(canSkip(cache("abc"), "abc", null), true);
  });

  it("returns false when neither marker nor cache matches", () => {
    strictEqual(canSkip(cache("zzz"), "abc", marker("pass", "yyy")), false);
  });

  it("returns false when marker hash matches but verdict is empty", () => {
    strictEqual(canSkip(null, "abc", marker("", "abc")), false);
  });

  it("returns false when both cache and marker are absent", () => {
    strictEqual(canSkip(null, "abc", null), false);
  });
});

describe("workflow-review-core: per-doc cache", () => {
  it("keeps spec and plan entries separate", () => {
    const wf = realpathSync(mkdtempSync(join(tmpdir(), "cache-")));
    writeDocCache(wf, "spec.md", {
      planHash: "aaa",
      recommendedAt: "t1",
    });
    writeDocCache(wf, "plan-1.md", {
      planHash: "bbb",
      recommendedAt: "t2",
    });
    strictEqual(readDocCache(wf, "spec.md")?.planHash, "aaa");
    strictEqual(readDocCache(wf, "plan-1.md")?.planHash, "bbb");
  });

  it("returns null for a doc with no entry", () => {
    const wf = realpathSync(mkdtempSync(join(tmpdir(), "cache-")));
    writeDocCache(wf, "spec.md", { planHash: "aaa", recommendedAt: "t1" });
    strictEqual(readDocCache(wf, "plan-1.md"), null);
  });

  it("reads a legacy top-level cache shape as empty", () => {
    const wf = realpathSync(mkdtempSync(join(tmpdir(), "cache-")));
    writeFileSync(
      join(wf, "plan-review.cache.json"),
      JSON.stringify({ planHash: "old", recommendedAt: "t" }),
    );
    strictEqual(readDocCache(wf, "spec.md"), null);
  });

  it("a write after a legacy file discards the legacy entry and starts fresh", () => {
    const wf = realpathSync(mkdtempSync(join(tmpdir(), "cache-")));
    writeFileSync(
      join(wf, "plan-review.cache.json"),
      JSON.stringify({ planHash: "old", recommendedAt: "t" }),
    );
    writeDocCache(wf, "plan.md", { planHash: "new", recommendedAt: "t2" });
    strictEqual(readDocCache(wf, "plan.md")?.planHash, "new");
  });
});

describe("workflow-review-core: selectReviewers", () => {
  it("selects security-vulnerability-analyzer for security keywords", () => {
    const content = "## Plan\nAdd authentication and authorization logic";
    const result = selectReviewers(content);
    ok(
      result.some((r) => r.subagentType === "security-vulnerability-analyzer"),
    );
  });
});

describe("workflow-review-core: scanPlaceholders", () => {
  it("finds a line containing TBD with 1-indexed line number", () => {
    const content = "# Goal\nTBD\n## K1\n通常記述";
    const findings = scanPlaceholders(content);
    ok(findings.some((f) => f.line === 2 && f.name === "TBD"));
  });

  it("skips content inside an ignore block", () => {
    const content = [
      "# Goal",
      "<!-- placeholder-scan: ignore -->",
      "TBD",
      "<!-- /placeholder-scan: ignore -->",
      "通常記述",
    ].join("\n");
    const findings = scanPlaceholders(content);
    strictEqual(findings.length, 0);
  });
});

describe("workflow-review-core: buildRecommendation parity", () => {
  it("spec.md draft: includes full 4-reviewer roster and the intent-triage trailer", () => {
    const result = buildRecommendation(
      "/tmp/wf/spec.md",
      null,
      "## Goal\nDesign a new module",
    );
    ok(result.includes("spec.md was updated"));
    ok(result.includes("1. subagent_type: logic-validator"));
    ok(result.includes("2. subagent_type: scope-justification-reviewer"));
    ok(result.includes("3. subagent_type: decision-quality-reviewer"));
    ok(result.includes("4. subagent_type: greenfield-perspective-reviewer"));
    ok(result.includes("/intent-alignment-triage"));
    ok(!result.includes("<spec>...</spec>"));
    ok(result.includes("workflow-cli review-brief"));
  });

  it("plan-N.md: includes the 2-reviewer roster, parent-spec-hash, and the intent-triage trailer", () => {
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
    ok(result.includes("1. subagent_type: logic-validator"));
    ok(result.includes("2. subagent_type: scope-justification-reviewer"));
    ok(result.includes("parent-spec-hash=abcdef1234"));
    ok(result.includes("/intent-alignment-triage"));
    ok(!result.includes("<plan>...</plan>"));
    ok(result.includes("workflow-cli review-brief"));
    ok(!result.includes("1. subagent_type: decision-quality-reviewer"));
  });
});

function specWithRounds(n: number): string {
  const parts = ["## Goal", "Design a new module", ""];
  for (let round = 1; round <= n; round++) {
    parts.push(
      `## Reviewer Outputs (Round ${round})`,
      "",
      "### logic-validator",
      "- verdict: pass",
      "",
    );
  }
  parts.push(
    "## Approval",
    "- Plan Status: complete",
    "- Review Status: pending",
    "- Approval Status: pending",
  );
  return parts.join("\n");
}

describe("workflow-review-core: buildRecommendation pointer-ization (K6)", () => {
  it("emits full text on the first recommendation for a round", () => {
    const doc = specWithRounds(1);
    const first = buildRecommendation("/tmp/wf/spec.md", null, doc, {
      fullTextEmittedForRound: 0,
    });
    ok(first.length > 400);
    ok(first.includes("1. subagent_type: logic-validator"));
  });

  it("emits a short pointer for a second change within the same round", () => {
    const doc = specWithRounds(1);
    const second = buildRecommendation("/tmp/wf/spec.md", null, doc, {
      fullTextEmittedForRound: 1,
    });
    ok(Buffer.byteLength(second, "utf-8") <= 160);
    ok(/workflow-cli/.test(second));
  });

  it("emits full text again once the round count advances", () => {
    const doc = specWithRounds(2);
    const result = buildRecommendation("/tmp/wf/spec.md", null, doc, {
      fullTextEmittedForRound: 1,
    });
    ok(result.length > 400);
  });

  it("no cache entry (undefined fullTextEmittedForRound) always emits full text", () => {
    const doc = specWithRounds(1);
    const result = buildRecommendation("/tmp/wf/spec.md", null, doc);
    ok(result.length > 400);
  });
});

function docWithRound(round: number, verdicts: Record<string, string>): string {
  const lines = ["## Key Decisions", "- K1", "", "## Tasks", "- T1", ""];
  lines.push(`## Reviewer Outputs (Round ${round})`, "");
  for (const [slug, verdict] of Object.entries(verdicts)) {
    lines.push(`### ${slug}`, `- verdict: ${verdict}`, "- 主指摘: x", "");
  }
  lines.push(
    "<!-- auto-review: verdict=needs-work; hash=h; at=2026-01-01T00:00:00.000Z; reviewers=x -->",
    "",
    "## Approval",
    "- Plan Status: complete",
    "- Review Status: needs-work",
    "- Approval Status: pending",
  );
  return lines.join("\n");
}

const ALL_SPEC_PASS_BUT_SCOPE = {
  "logic-validator": "pass",
  "scope-justification-reviewer": "needs-work",
  "decision-quality-reviewer": "pass",
  "greenfield-perspective-reviewer": "pass（軽微あり）",
};

describe("workflow-review-core: planRoundReviewers (K6 delta re-review)", () => {
  it("is full when there is no prior round", () => {
    deepStrictEqual(planRoundReviewers(docWithRound(1, {}), "spec", 0), {
      kind: "full",
    });
  });

  it("re-runs non-pass reviewers plus logic-validator and carries the rest", () => {
    const plan = planRoundReviewers(
      docWithRound(1, ALL_SPEC_PASS_BUT_SCOPE),
      "spec",
      1,
    );
    deepStrictEqual(plan, {
      kind: "delta",
      rerun: ["logic-validator", "scope-justification-reviewer"],
      carried: ["decision-quality-reviewer", "greenfield-perspective-reviewer"],
    });
  });

  it("requires a content-selected reviewer that returned needs-work", () => {
    const plan = planRoundReviewers(
      docWithRound(1, {
        "logic-validator": "pass",
        "scope-justification-reviewer": "pass",
        "security-vulnerability-analyzer": "needs-work",
      }),
      "plan-numbered",
      1,
    );
    deepStrictEqual(plan, {
      kind: "delta",
      rerun: ["logic-validator", "security-vulnerability-analyzer"],
      carried: ["scope-justification-reviewer"],
    });
  });

  it("re-runs a mandatory reviewer missing from the prior round", () => {
    const plan = planRoundReviewers(
      docWithRound(1, {
        "logic-validator": "pass",
        "scope-justification-reviewer": "pass",
        "decision-quality-reviewer": "pass",
      }),
      "spec",
      1,
    );
    deepStrictEqual(plan, {
      kind: "delta",
      rerun: ["logic-validator", "greenfield-perspective-reviewer"],
      carried: ["scope-justification-reviewer", "decision-quality-reviewer"],
    });
  });

  it("treats carried lines as pass so the chain does not oscillate", () => {
    const plan = planRoundReviewers(
      docWithRound(2, {
        "logic-validator": "pass",
        "scope-justification-reviewer": "pass",
        "decision-quality-reviewer": "pass (carried from Round 1)",
        "greenfield-perspective-reviewer": "pass (carried from Round 1)",
      }),
      "spec",
      2,
    );
    strictEqual(plan.kind, "delta");
    deepStrictEqual(plan.kind === "delta" ? plan.rerun : [], [
      "logic-validator",
    ]);
  });

  it("falls back to full when any verdict in the prior round is unfilled", () => {
    const plan = planRoundReviewers(
      docWithRound(1, { ...ALL_SPEC_PASS_BUT_SCOPE, "logic-validator": "" }),
      "spec",
      1,
    );
    deepStrictEqual(plan, { kind: "full" });
  });

  it("falls back to full when any reviewer returned blocker", () => {
    const plan = planRoundReviewers(
      docWithRound(1, {
        ...ALL_SPEC_PASS_BUT_SCOPE,
        "decision-quality-reviewer": "blocker",
      }),
      "spec",
      1,
    );
    deepStrictEqual(plan, { kind: "full" });
  });

  it("falls back to full when the requested prior round section is absent", () => {
    deepStrictEqual(
      planRoundReviewers(docWithRound(1, ALL_SPEC_PASS_BUT_SCOPE), "spec", 2),
      { kind: "full" },
    );
  });
});

describe("workflow-review-core: buildRecommendation delta (K6)", () => {
  it("lists the full roster and requires human authorization for another review", () => {
    const result = buildRecommendation(
      "/tmp/wf/spec.md",
      null,
      docWithRound(1, ALL_SPEC_PASS_BUT_SCOPE),
    );
    ok(result.includes("subagent_type: logic-validator"));
    ok(result.includes("subagent_type: scope-justification-reviewer"));
    ok(result.includes("subagent_type: decision-quality-reviewer"));
    ok(result.includes("subagent_type: greenfield-perspective-reviewer"));
    ok(!result.includes("Carried from Round 1"));
    ok(result.includes("--extend"));
  });
});

describe("workflow-review-core: review focus line", () => {
  const FOCUS =
    "Reviewer briefs: report irreversible decisions and security issues";

  function countOccurrences(text: string, needle: string): number {
    return text.split(needle).length - 1;
  }

  it("appears once after the recommended list and before 'After reviews' on a first change", () => {
    const result = buildRecommendation(
      "/tmp/wf/spec.md",
      null,
      "## Goal\nDesign a new module",
    );
    strictEqual(countOccurrences(result, FOCUS), 1);
    const listEnd = result.indexOf(
      "4. subagent_type: greenfield-perspective-reviewer",
    );
    const focus = result.indexOf(FOCUS);
    const afterReviews = result.indexOf("After reviews, update");
    ok(listEnd >= 0 && listEnd < focus);
    ok(focus < afterReviews);
  });

  it("appears once in the full text of a delta round", () => {
    const result = buildRecommendation(
      "/tmp/wf/spec.md",
      null,
      docWithRound(1, ALL_SPEC_PASS_BUT_SCOPE),
    );
    ok(!result.includes("Carried from Round 1"));
    strictEqual(countOccurrences(result, FOCUS), 1);
  });

  it("is absent from the pointer output for a second change in the same round", () => {
    const result = buildRecommendation(
      "/tmp/wf/spec.md",
      null,
      specWithRounds(1),
      { fullTextEmittedForRound: 1 },
    );
    ok(!result.includes(FOCUS));
    ok(!result.includes("Reviewer briefs"));
  });
});

describe("workflow-review-core: isCompleteAndChanged (K10)", () => {
  it("fires only when the post-write doc is complete and hash changed", () => {
    const wf = seedCache("spec.md", "oldhash");
    strictEqual(
      isCompleteAndChanged(wf, "spec.md", "- Plan Status: complete\nbody-v2"),
      true,
    );
    strictEqual(
      isCompleteAndChanged(wf, "spec.md", "- Plan Status: draft\nbody-v2"),
      false,
    );
  });

  it("returns false when the hash is unchanged from the cached entry", () => {
    const content = "- Plan Status: complete\nbody";
    const wf = realpathSync(mkdtempSync(join(tmpdir(), "cache-")));
    writeDocCache(wf, "spec.md", {
      planHash: computeDocumentHash(content, SPEC_NORMALIZERS),
      recommendedAt: "t1",
    });
    strictEqual(isCompleteAndChanged(wf, "spec.md", content), false);
  });
});

describe("workflow-review-core: every reviewer roster points at local agents", () => {
  const agentsDir = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../../agents",
  );
  const slugs = [
    ...SPEC_REVIEWERS.map((r) => r.slug as string),
    ...PLAN_REVIEWERS.map((r) => r.slug as string),
    ...REVIEWER_CATALOG.map((r) => r.subagentType),
  ];
  it("every slug is bare and has a definition under home/dot_claude/agents", () => {
    for (const slug of slugs) {
      ok(!slug.includes(":"), `${slug} must not be a plugin agent`);
      ok(
        existsSync(join(agentsDir, `${slug}.md`)),
        `missing agents/${slug}.md`,
      );
    }
  });
});

const proseFiles =
  "## Files\n\n```\n.skills/pr-description/SKILL.md\n```\n\n## Tasks\npermission timeout モジュール\n";
const codeFiles =
  "## Files\n\n```\nhome/dot_claude/hooks/lib/x.ts\n```\n\n## Tasks\npermission timeout モジュール\n";

describe("workflow-review-core: prose-only change", () => {
  it("recommends no catalog reviewers and says why", () => {
    const result = buildRecommendation("/tmp/wf/plan.md", null, proseFiles);
    ok(!result.includes("security-vulnerability-analyzer"));
    ok(!result.includes("resilience-analyzer"));
    ok(
      result.includes(
        "Additional reviewers: skipped (all ## Files entries are prose)",
      ),
    );
    ok(result.includes("1. subagent_type: logic-validator"));
  });
  it("keeps keyword selection when Files lists code", () => {
    const result = buildRecommendation("/tmp/wf/plan.md", null, codeFiles);
    ok(result.includes("security-vulnerability-analyzer"));
    ok(!result.includes("Additional reviewers: skipped"));
  });
});

describe("workflow-review-core: round budget line", () => {
  const rounds = (n: number) =>
    Array.from(
      { length: n },
      (_, i) => `## Reviewer Outputs (Round ${i + 1})\n`,
    ).join("\n");
  it("mentions --extend once the cycle reaches 3 rounds", () => {
    const content = `## Goal\nx\n${rounds(3)}\n<!-- auto-review: verdict=needs-work; hash=1; round=3 -->\n`;
    ok(
      buildRecommendation("/tmp/wf/spec.md", null, content).includes(
        "--extend --reason",
      ),
    );
  });
  it("is silent when the cycle restarted after a pass at round 3", () => {
    const content = `## Goal\nx\n${rounds(4)}\n<!-- auto-review: verdict=pass; hash=1; round=3 -->\n<!-- auto-review: verdict=needs-work; hash=2; round=4 -->\n`;
    ok(
      !buildRecommendation("/tmp/wf/spec.md", null, content).includes(
        "Round budget reached",
      ),
    );
  });
});

const roundsN = (n: number) =>
  Array.from(
    { length: n },
    (_, i) => `## Reviewer Outputs (Round ${i + 1})\n`,
  ).join("\n");

describe("workflow-review-core: getRoundBudgetPhase", () => {
  const table: Array<[number, RoundBudgetPhase]> = [
    [0, "open"],
    [1, "human-only"],
    [9, "human-only"],
  ];
  for (const [rounds, phase] of table) {
    it(`${rounds} rounds in cycle -> ${phase}`, () => {
      strictEqual(getRoundBudgetPhase(rounds), phase);
    });
  }
});

describe("workflow-review-core: getRoundsInCycle", () => {
  it("counts every round when there is no pass marker", () => {
    strictEqual(getRoundsInCycle(roundsN(4)), 4);
  });
  it("counts all headings after a pass marker", () => {
    const content = `${roundsN(9)}\n<!-- auto-review: verdict=pass; hash=1; round=3 -->\n`;
    strictEqual(getRoundsInCycle(content), 9);
  });
  it("treats a pass marker without round= as cycle start 0", () => {
    const content = `${roundsN(3)}\n<!-- auto-review: verdict=pass; hash=1 -->\n`;
    strictEqual(getRoundsInCycle(content), 3);
  });
  it("keeps the count after a pass at the current round", () => {
    const content = `${roundsN(3)}\n<!-- auto-review: verdict=pass; hash=1; round=3 -->\n`;
    strictEqual(getRoundsInCycle(content), 3);
  });
  it("ignores a marker round above the heading count", () => {
    const content = `${roundsN(2)}\n<!-- auto-review: verdict=pass; hash=1; round=5 -->\n`;
    strictEqual(getRoundsInCycle(content), 2);
  });
});

describe("workflow-review-core: bareSlug / isRecordedAgentSlug", () => {
  it("bareSlug keeps the last colon-separated segment", () => {
    strictEqual(bareSlug("a:b:review-reframer"), "review-reframer");
    strictEqual(bareSlug("logic-validator"), "logic-validator");
  });
  it("records reviewers, with or without a namespace", () => {
    ok(isRecordedAgentSlug("logic-validator"));
    ok(isRecordedAgentSlug("x:logic-validator"));
  });
  it("does not record other agents", () => {
    ok(!isRecordedAgentSlug("general-purpose"));
    ok(!isRecordedAgentSlug("review-reframer"));
    ok(!isRecordedAgentSlug("x:review-reframer"));
    ok(!isRecordedAgentSlug("review-reframer-x"));
    ok(!isRecordedAgentSlug(""));
  });
});

describe("workflow-review-core: round budget wording", () => {
  it("directs another review to the human", () => {
    strictEqual(
      formatRoundBudgetHeadline("human-only"),
      "One review round completed",
    );
    const text = formatRoundBudgetGuidance("human-only", "plan.md");
    ok(text.includes("stamp"));
    ok(text.includes("--extend --reason"));
    ok(!text.includes("--self-extend"));
  });
});

describe("workflow-review-core: extension log helpers", () => {
  it("sanitizeExtensionReason flattens control and line-separator characters", () => {
    strictEqual(sanitizeExtensionReason("a\tb\nc"), "a b c");
    strictEqual(sanitizeExtensionReason("a b"), "a b");
    strictEqual(sanitizeExtensionReason("a\u007fb"), "a b");
    strictEqual(sanitizeExtensionReason("  x  "), "x");
    strictEqual(sanitizeExtensionReason("x".repeat(600)).length, 500);
    strictEqual(sanitizeExtensionReason("\n"), "");
  });

  it("formatExtensionLogLine puts the approver before the reason", () => {
    const at = new Date("2026-10-01T00:00:00.000Z");
    strictEqual(
      formatExtensionLogLine({
        at,
        doc: "plan.md",
        round: 4,
        approver: "self",
        reason: "a\tb\nc",
        cause: "landing",
      }),
      `${at.toISOString()}\tplan.md\t4\tself\ta b c\tlanding`,
    );
  });

  it("formatExtensionLogLine writes - as the cause of a non-self approver", () => {
    const at = new Date("2026-10-01T00:00:00.000Z");
    for (const approver of ["human", "reframer"] as const) {
      strictEqual(
        formatExtensionLogLine({
          at,
          doc: "plan.md",
          round: 4,
          approver,
          reason: "r",
        }),
        `${at.toISOString()}\tplan.md\t4\t${approver}\tr\t-`,
      );
    }
  });
});

describe("workflow-review-core: staged round budget notice", () => {
  const notice = (content: string) =>
    buildRecommendation("/tmp/wf/spec.md", null, content);
  const nw = (round: number | string) =>
    `<!-- auto-review: verdict=needs-work; hash=1; round=${round} -->\n`;
  const pass = (round: number) =>
    `<!-- auto-review: verdict=pass; hash=0; round=${round} -->\n`;
  const headlines = ["One review round completed"];

  it("requires human extension after two rounds", () => {
    const text = notice(`## Goal\nx\n${roundsN(2)}\n${nw(2)}`);
    ok(text.includes("--extend --reason"));
  });
  for (const n of [3, 5]) {
    it(`rounds(${n}) requires human extension`, () => {
      const text = notice(`## Goal\nx\n${roundsN(n)}\n${nw(n)}`);
      ok(text.includes("--extend --reason"));
      ok(!text.includes("--self-extend"));
    });
  }
  for (const n of [6, 8]) {
    it(`rounds(${n}) requires human extension`, () => {
      const text = notice(`## Goal\nx\n${roundsN(n)}\n${nw(n)}`);
      ok(text.includes("--extend --reason"));
      ok(!text.includes("--self-extend"));
    });
  }
  for (const n of [9, 10]) {
    it(`rounds(${n}) is human-only`, () => {
      const text = notice(`## Goal\nx\n${roundsN(n)}\n${nw(n)}`);
      ok(text.includes("One review round completed"));
      ok(text.includes("--extend --reason"));
      ok(!text.includes("--reframer-extend"));
    });
  }
  it("requires human extension after a pass (nine headings)", () => {
    const text = notice(`${roundsN(9)}\n${pass(3)}${nw(9)}`);
    ok(text.includes("--extend --reason"));
  });
  it("requires human extension after a pass (six headings)", () => {
    const text = notice(`${roundsN(6)}\n${pass(3)}${nw(6)}`);
    ok(text.includes("--extend --reason"));
  });

  it("stays silent while the newest round is only a skeleton", () => {
    const text = notice(`${roundsN(6)}\n${nw(5)}`);
    for (const h of headlines) ok(!text.includes(h));
  });
  it("speaks once the newest round is stamped", () => {
    ok(notice(`${roundsN(6)}\n${nw(6)}`).includes("--extend --reason"));
  });
  it("treats a marker without round= as stamped", () => {
    const text = notice(
      `${roundsN(6)}\n<!-- auto-review: verdict=needs-work; hash=1 -->\n`,
    );
    ok(text.includes("--extend --reason"));
  });
});

describe("workflow-review-core: buildReviewBrief", () => {
  const wf = "/work/.tmp/sessions/abcd1234";

  it("builds a spec brief whose line 1 parses and which carries the role and data rule", () => {
    const brief = buildReviewBrief({
      docPath: `${wf}/spec.md`,
      round: 1,
      reviewer: "logic-validator",
      documentType: "spec",
      researchPath: `${wf}/research.md`,
      specPath: null,
    });
    deepStrictEqual(
      parseMetadata(brief.split("\n")[0] ?? "", wf, "logic-validator"),
      { ok: true, doc: "spec.md", round: 1 },
    );
    ok(brief.includes("Check logical consistency"));
    ok(brief.includes("<spec>"));
    ok(brief.includes(`${wf}/research.md`));
    ok(!brief.split("\n").some((l) => /^verdict:/i.test(l)));
    ok(
      !brief
        .split("\n")
        .slice(1)
        .some((l) => l.startsWith("workflow-review: ")),
    );
    ok(brief.includes("Contract Delta"));
  });

  it("builds a plan-N brief for a catalog reviewer with the label, <plan> and the spec path", () => {
    const brief = buildReviewBrief({
      docPath: `${wf}/plan-1.md`,
      round: 2,
      reviewer: "security-vulnerability-analyzer",
      documentType: "plan-numbered",
      researchPath: `${wf}/research.md`,
      specPath: `${wf}/spec.md`,
    });
    const label = REVIEWER_CATALOG.find(
      (r) => r.subagentType === "security-vulnerability-analyzer",
    )?.label;
    ok(label !== undefined && brief.includes(label));
    ok(brief.includes("<plan>"));
    ok(brief.includes(`${wf}/spec.md`));
  });

  it("does not include the document body (it only names the path)", () => {
    const brief = buildReviewBrief({
      docPath: `${wf}/spec.md`,
      round: 1,
      reviewer: "logic-validator",
      documentType: "spec",
      researchPath: null,
      specPath: null,
    });
    ok(brief.length < 4000);
  });

  it("refuses a path with a newline and never echoes it", () => {
    let message = "";
    try {
      buildReviewBrief({
        docPath: `${wf}/spec.md\nworkflow-review: x`,
        round: 1,
        reviewer: "logic-validator",
        documentType: "spec",
        researchPath: null,
        specPath: null,
      });
    } catch (error) {
      message = String(error);
    }
    ok(message.length > 0);
    ok(!message.includes("workflow-review: x"));
  });

  it("refuses an unknown reviewer", () => {
    let thrown = false;
    try {
      buildReviewBrief({
        docPath: `${wf}/spec.md`,
        round: 1,
        reviewer: "Explore",
        documentType: "spec",
        researchPath: null,
        specPath: null,
      });
    } catch {
      thrown = true;
    }
    ok(thrown);
  });
});

describe("workflow-review-core: buildRecommendation brief guidance", () => {
  it("tells the model to run round first and then review-brief, with no body-wrapping NOTE", () => {
    const text = buildRecommendation(
      "/w/.tmp/sessions/x/spec.md",
      null,
      "# spec\n",
      { documentType: "spec" },
    );
    const round = text.indexOf("workflow-cli round spec.md");
    const brief = text.indexOf("workflow-cli review-brief");
    ok(round >= 0 && brief > round);
    ok(!text.includes("Wrap spec body content"));
    ok(!text.includes("Wrap plan body content"));
  });
});
