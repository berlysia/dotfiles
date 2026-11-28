#!/usr/bin/env node --test
import { ok, strictEqual } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  computeDesignHash,
  computeDocumentHash,
  extractSectionBody,
  PLAN_NORMALIZERS,
  SPEC_NORMALIZERS,
  stripReviewerOutputsSections,
} from "../../lib/document-hash.ts";

describe("document-hash shared module — base normalizers", () => {
  it("contract DW-24: strips auto-review marker, blanks Approval value, resets checkbox, trimEnd", () => {
    const content = [
      "## Plan",
      "- [x] done",
      "## Approval",
      "- Approval Status: approved",
      "",
      "<!-- auto-review: verdict=pass; hash=abc -->",
      "",
    ].join("\n");
    const expectedSource = [
      "## Plan",
      "- [ ] done",
      "## Approval",
      "- Approval Status:",
    ].join("\n");
    strictEqual(
      computeDocumentHash(content, SPEC_NORMALIZERS),
      computeDocumentHash(expectedSource, SPEC_NORMALIZERS),
    );
  });

  it("PLAN_NORMALIZERS yields identical hash to SPEC_NORMALIZERS for marker/approval/checkbox-only diffs", () => {
    const a = "## Tasks\n- [ ] t\n## Approval\n- Approval Status: pending";
    const b = "## Tasks\n- [x] t\n## Approval\n- Approval Status: approved";
    strictEqual(
      computeDocumentHash(a, PLAN_NORMALIZERS),
      computeDocumentHash(b, PLAN_NORMALIZERS),
    );
  });

  it("hash changes when substantive body content changes", () => {
    ok(
      computeDocumentHash("## Plan\n- A", SPEC_NORMALIZERS) !==
        computeDocumentHash("## Plan\n- A and B", SPEC_NORMALIZERS),
    );
  });
});

describe("R3: Reviewer Outputs section boundary (anchored ^## Reviewer Outputs \\(Round \\d+\\)$)", () => {
  it("(iii) removes ALL numbered Round sections up to next H2", () => {
    const src = [
      "## Key Decisions",
      "- K1",
      "## Reviewer Outputs (Round 1)",
      "### logic-validator",
      "- verdict: pass",
      "## Reviewer Outputs (Round 2)",
      "### logic-validator",
      "- verdict: needs-work",
      "## Approval",
      "- Plan Status: complete",
    ].join("\n");
    strictEqual(
      stripReviewerOutputsSections(src),
      [
        "## Key Decisions",
        "- K1",
        "## Approval",
        "- Plan Status: complete",
      ].join("\n"),
    );
  });

  it("(i) does NOT remove a heading without (Round N)", () => {
    const src = ["## Reviewer Outputs", "- kept", "## Approval"].join("\n");
    strictEqual(stripReviewerOutputsSections(src), src);
  });

  it("contract DW-24: a Reviewer Outputs section stops at the next ## heading even if its body contains ### subheads", () => {
    const src = [
      "## Reviewer Outputs (Round 1)",
      "### nested",
      "body",
      "## NextSection",
      "preserved",
    ].join("\n");
    strictEqual(
      stripReviewerOutputsSections(src),
      ["## NextSection", "preserved"].join("\n"),
    );
  });

  it("(iv) preserves content after the terminating H2 when Round section is last", () => {
    const src = [
      "## Tasks",
      "- T1",
      "## Reviewer Outputs (Round 3)",
      "### scope-justification-reviewer",
      "- verdict: pass",
    ].join("\n");
    strictEqual(
      stripReviewerOutputsSections(src),
      ["## Tasks", "- T1"].join("\n"),
    );
  });
});

describe("bookkeeping hash-neutralization (摩擦B/C 解消)", () => {
  it("contract DW-24: appending Reviewer Outputs section + intent-triage marker does NOT change hash", () => {
    const before = [
      "## Key Decisions",
      "- K1: ceremony proxy",
      "## Approval",
      "- Plan Status: complete",
      "- Review Status: pass",
      "- Approval Status: pending",
    ].join("\n");
    const after = [
      "## Key Decisions",
      "- K1: ceremony proxy",
      "## Reviewer Outputs (Round 1)",
      "### logic-validator",
      "- verdict: needs-work",
      "- 主指摘: baseline 未定義",
      "## Approval",
      "- Plan Status: complete",
      "- Review Status: pass",
      "- Approval Status: pending",
      "",
      "<!-- intent-triage: adopted=3; excluded=0; at=2026-05-20T00:00:00Z -->",
    ].join("\n");
    strictEqual(
      computeDocumentHash(after, SPEC_NORMALIZERS),
      computeDocumentHash(before, SPEC_NORMALIZERS),
    );
  });
});

describe("computeDesignHash — section-scoped (K7 c)", () => {
  const base = [
    "## Key Decisions",
    "- K1: proxy = design-in-motion",
    "## Files",
    "```",
    "src/a.ts",
    "```",
    "## Tasks",
    "- T1",
    "## Risks",
    "- R1: prose that must NOT affect design-hash",
    "## Reviewer Outputs (Round 1)",
    "### logic-validator",
    "- verdict: needs-work",
  ].join("\n");

  it("ignores changes outside design sections (Risks prose, Reviewer Outputs)", () => {
    const proseEdited = base.replace(
      "- R1: prose that must NOT affect design-hash",
      "- R1: COMPLETELY DIFFERENT PROSE",
    );
    strictEqual(computeDesignHash(proseEdited), computeDesignHash(base));
  });

  it("changes when a design section (Key Decisions) is edited by even 1 char", () => {
    const k1Edited = base.replace("K1: proxy", "K1: Proxy");
    ok(computeDesignHash(k1Edited) !== computeDesignHash(base));
  });

  it("changes when Tasks section is edited", () => {
    ok(
      computeDesignHash(base.replace("- T1", "- T1 modified")) !==
        computeDesignHash(base),
    );
  });

  it("returns null when NO design section present (anti fail-open: empty must NOT be a stable hash)", () => {
    strictEqual(
      computeDesignHash(
        "## Risks\n- prose only\n## Reviewer Outputs (Round 1)\n- x",
      ),
      null,
    );
  });
});

describe("parity & design-hash drift (保守性 ISO)", () => {
  // legacy 4-step normalizer = S3 deploy 前の guard inline computePlanHash の正確な再現
  // (document-workflow-guard.ts:721-728 の旧アルゴリズム)。test 内で固定し旧↔新の関係を pin する。
  const legacy4 = (c: string): string =>
    createHash("sha256")
      .update(
        c
          .replace(/<!--\s*auto-review:[^>]*-->/g, "")
          .replace(/^(- Approval Status:)\s*.*$/m, "$1")
          .replace(/^(\s*- )\[x\]/gm, "$1[ ]")
          .trimEnd(),
        "utf-8",
      )
      .digest("hex");

  it("6-step shared hash == legacy 4-step on docs WITHOUT bookkeeping (superset relation)", () => {
    const noBookkeeping =
      "## Key Decisions\n- K1\n## Approval\n- Approval Status: pending";
    strictEqual(
      computeDocumentHash(noBookkeeping, SPEC_NORMALIZERS),
      legacy4(noBookkeeping),
    );
  });

  it("6-step shared hash != legacy 4-step WITH Reviewer Outputs/intent-triage (INTENTIONAL R4 migration boundary)", () => {
    const withBookkeeping = [
      "## Key Decisions",
      "- K1",
      "## Reviewer Outputs (Round 1)",
      "### logic-validator",
      "- verdict: pass",
      "## Approval",
      "- Approval Status: pending",
      "",
      "<!-- intent-triage: adopted=1; excluded=0; at=2026-05-20T00:00:00Z -->",
    ].join("\n");
    ok(
      computeDocumentHash(withBookkeeping, SPEC_NORMALIZERS) !==
        legacy4(withBookkeeping),
    );
  });

  it("design-hash is independent from full-content hash (different functions, different domains)", () => {
    const c = ["## Key Decisions", "- K1", "## Risks", "- R prose only"].join(
      "\n",
    );
    const proseChanged = c.replace("- R prose only", "- R totally changed");
    ok(computeDocumentHash(c) !== computeDocumentHash(proseChanged));
    strictEqual(computeDesignHash(c), computeDesignHash(proseChanged));
  });
});

describe("S3 migration runbook presence", () => {
  // The S3 migration runbook is only read when the hash normalizer changes,
  // so it lives in the skill's references/ next to SKILL.md.
  const s3MigrationDoc = () =>
    readFileSync(
      fileURLToPath(
        new URL(
          "../../../../../.skills/document-workflow-reference/references/s3-migration.md",
          import.meta.url,
        ),
      ),
      "utf-8",
    );

  it("reference skill's S3 migration doc includes review-cache invalidation and parity verify", () => {
    const wf = s3MigrationDoc();
    ok(wf.includes("plan-review.cache.json"));
    ok(wf.includes("hash parity") || wf.includes("hash 一致を即検証"));
    ok(wf.includes("実装再開前"));
  });
});

describe("approval hashes are pinned (the design-baseline work must not move them)", () => {
  const fixture = [
    "## Files",
    "- a.ts",
    "",
    "## Key Decisions",
    "- K1: x",
    "",
    "## Alternative Approaches (Greenfield View)",
    "- y",
    "",
    "## Scope",
    "- s",
    "",
    "## Tasks",
    "- [x] T1",
    "",
    "## Reviewer Outputs (Round 1)",
    "### a",
    "",
    "## Approval",
    "- Approval Status: approved",
    "",
    "<!-- auto-review: verdict=pass; hash=abc -->",
    "",
  ].join("\n");

  it("computeDesignHash keeps its pre-change value", () => {
    strictEqual(
      computeDesignHash(fixture),
      "a40589111146ba33c6f098b51411c6288369df16c3442010851ef535edaac395",
    );
  });

  it("computeDocumentHash keeps its pre-change value", () => {
    strictEqual(
      computeDocumentHash(fixture, SPEC_NORMALIZERS),
      "2ba67fa9397005898d165661e69cd4664459bb8e436c24116f86fbeba195bc01",
    );
    strictEqual(
      computeDocumentHash(fixture, PLAN_NORMALIZERS),
      "2ba67fa9397005898d165661e69cd4664459bb8e436c24116f86fbeba195bc01",
    );
  });

  it("exports extractSectionBody", () => {
    strictEqual(extractSectionBody(fixture, "Scope"), "- s");
    strictEqual(extractSectionBody(fixture, "Nope"), null);
  });
});
