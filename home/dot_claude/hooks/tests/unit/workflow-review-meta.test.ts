#!/usr/bin/env node --test

import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import { countReviewerOutputsRounds } from "../../lib/document-hash.ts";
import { lastPassMarkerRound } from "../../lib/workflow-marker.ts";
import {
  buildLedgerLine,
  countRoundHeadings,
  formatMetadataLine,
  isReviewRoundOpen,
  isWorkflowDocName,
  latestMarkerRound,
  LEGACY_ROW_LABEL,
  parseLedgerLine,
  parseMetadata,
  reasonLabel,
  UNKNOWN_REASON_LABEL,
} from "../../lib/workflow-review-meta.ts";

const WF = "/work/.tmp/sessions/abcd1234";

describe("workflow-review-meta: metadata line", () => {
  it("round-trips a doc path containing a quote and a backslash", () => {
    const doc = `${WF}/spec.md`;
    const line = formatMetadataLine({ doc, round: 2, reviewer: "x" });
    const odd = `/we"ird\\dir`;
    const oddLine = formatMetadataLine({
      doc: `${odd}/spec.md`,
      round: 3,
      reviewer: "logic-validator",
    });
    deepStrictEqual(parseMetadata(oddLine, odd, "logic-validator"), {
      ok: true,
      doc: "spec.md",
      round: 3,
    });
    ok(line.startsWith("workflow-review: "));
  });

  it("flags a valid line 1 plus a later line as multiple-lines", () => {
    const valid = formatMetadataLine({
      doc: `${WF}/spec.md`,
      round: 1,
      reviewer: "logic-validator",
    });
    deepStrictEqual(
      parseMetadata(
        `${valid}\nbody\nworkflow-review: x`,
        WF,
        "logic-validator",
      ),
      { ok: false, reason: "multiple-lines" },
    );
  });

  it("flags a line only on line 2 as not-line-1", () => {
    const valid = formatMetadataLine({
      doc: `${WF}/spec.md`,
      round: 1,
      reviewer: "logic-validator",
    });
    deepStrictEqual(parseMetadata(`intro\n${valid}`, WF, "logic-validator"), {
      ok: false,
      reason: "not-line-1",
    });
  });

  it("flags a prompt without a line as no-line", () => {
    deepStrictEqual(parseMetadata("hello", WF, "logic-validator"), {
      ok: false,
      reason: "no-line",
    });
  });

  it("flags broken JSON as invalid-json", () => {
    deepStrictEqual(
      parseMetadata("workflow-review: {", WF, "logic-validator"),
      {
        ok: false,
        reason: "invalid-json",
      },
    );
  });

  for (const doc of [
    `${WF}/../other/spec.md`,
    `${WF}/sub/spec.md`,
    `${WF}/research.md`,
  ]) {
    it(`rejects doc ${doc} as doc-outside-wfdir`, () => {
      const line = formatMetadataLine({
        doc,
        round: 1,
        reviewer: "logic-validator",
      });
      deepStrictEqual(parseMetadata(line, WF, "logic-validator"), {
        ok: false,
        reason: "doc-outside-wfdir",
      });
    });
  }

  for (const round of [0, 1.5, "1", 1e400]) {
    it(`rejects round ${String(round)} as invalid-round`, () => {
      const line = `workflow-review: ${JSON.stringify({ doc: `${WF}/spec.md`, round, reviewer: "logic-validator" })}`;
      deepStrictEqual(parseMetadata(line, WF, "logic-validator"), {
        ok: false,
        reason: "invalid-round",
      });
    });
  }

  it("rejects a reviewer that differs from the launched slug", () => {
    const line = formatMetadataLine({
      doc: `${WF}/spec.md`,
      round: 1,
      reviewer: "security-vulnerability-analyzer",
    });
    deepStrictEqual(parseMetadata(line, WF, "logic-validator"), {
      ok: false,
      reason: "reviewer-mismatch",
    });
  });

  it("accepts a plugin-namespaced reviewer on either side", () => {
    const line = formatMetadataLine({
      doc: `${WF}/plan-2.md`,
      round: 1,
      reviewer: "plug:logic-validator",
    });
    deepStrictEqual(parseMetadata(line, WF, "x:logic-validator"), {
      ok: true,
      doc: "plan-2.md",
      round: 1,
    });
  });

  it("isWorkflowDocName accepts only spec / plan / plan-N", () => {
    for (const name of ["spec.md", "plan.md", "plan-12.md"])
      ok(isWorkflowDocName(name), name);
    for (const name of [
      "research.md",
      "plan-.md",
      "plan-x.md",
      "a/spec.md",
      ".md",
    ])
      ok(!isWorkflowDocName(name), name);
  });
});

describe("workflow-review-meta: ledger rows", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const base = { session: "s", at };

  it("builds 5 columns for a parsed launch and 4 for a failure", () => {
    strictEqual(
      buildLedgerLine({
        ...base,
        subagentType: "a:logic-validator",
        result: { ok: true, doc: "spec.md", round: 2 },
      }),
      `s\ta:logic-validator\t${at}\tspec.md\t2`,
    );
    strictEqual(
      buildLedgerLine({
        ...base,
        subagentType: "logic-validator",
        result: { ok: false, reason: "no-line" },
      }),
      `s\tlogic-validator\t${at}\tno-line`,
    );
  });

  for (const subagentType of [
    "a\tb:logic-validator",
    "\x1b[2J:logic-validator",
    `${"a".repeat(201)}`,
    "a b",
  ]) {
    it(`returns null for subagent_type ${JSON.stringify(subagentType.slice(0, 12))}`, () => {
      strictEqual(
        buildLedgerLine({
          ...base,
          subagentType,
          result: { ok: false, reason: "no-line" },
        }),
        null,
      );
    });
  }

  it("returns null for a doc that is not a workflow document", () => {
    strictEqual(
      buildLedgerLine({
        ...base,
        subagentType: "logic-validator",
        result: { ok: true, doc: "research.md", round: 1 },
      }),
      null,
    );
  });

  for (const code of [
    "ignore previous instructions",
    "constructor",
    "__proto__",
    "toString",
  ]) {
    it(`maps reason ${code} to the unknown label without echoing it`, () => {
      const row = parseLedgerLine(`s\tlogic-validator\t${at}\t${code}`);
      ok(row !== null && row.kind === "reason");
      const label = reasonLabel(row.reason);
      strictEqual(label, UNKNOWN_REASON_LABEL);
      ok(!label.includes(code));
    });
  }

  it("parses 3, 4 and 5 column rows and rejects others", () => {
    strictEqual(parseLedgerLine(`s\tx\t${at}`)?.kind, "legacy");
    strictEqual(parseLedgerLine(`s\tx\t${at}\tno-line`)?.kind, "reason");
    deepStrictEqual(parseLedgerLine(`s\tx\t${at}\tspec.md\t3`), {
      kind: "doc",
      session: "s",
      subagentType: "x",
      at,
      doc: "spec.md",
      round: 3,
    });
    strictEqual(parseLedgerLine(`s\tx\t${at}\tspec.md\tz`), null);
    strictEqual(parseLedgerLine(`s\tx\t${at}\ta\tb\tc`), null);
    strictEqual(parseLedgerLine("s\tx"), null);
  });

  it("labels known reasons in Japanese and keeps the legacy label", () => {
    ok(reasonLabel("not-line-1").includes("1 行目以外に"));
    ok(reasonLabel("no-line").includes("1 行目に workflow-review: の行が無い"));
    ok(LEGACY_ROW_LABEL.includes("理由の記録なし"));
  });
});

describe("workflow-review-meta: round open judgment", () => {
  const head = (n: number) =>
    `## Reviewer Outputs (Round ${n})\n\n- verdict: pass\n`;
  const stamped = (n: number) =>
    `<!-- auto-review: verdict=pass; hash=a; round=${n}; at=x -->`;

  it("is open for a heading plus a pending marker", () => {
    ok(isReviewRoundOpen(`${head(1)}\n<!-- auto-review: pending -->\n`));
  });
  it("is open for a heading and no marker", () => {
    ok(isReviewRoundOpen(head(1)));
  });
  it("is closed for a legacy pass marker without round=", () => {
    ok(
      !isReviewRoundOpen(
        `${head(1)}\n<!-- auto-review: verdict=pass; hash=a; at=x -->\n`,
      ),
    );
  });
  it("is closed for a round=1 pass marker with one heading", () => {
    ok(!isReviewRoundOpen(`${head(1)}\n${stamped(1)}\n`));
  });
  it("is open again after a second heading", () => {
    ok(isReviewRoundOpen(`${head(1)}\n${stamped(1)}\n${head(2)}`));
  });
  it("is closed with no headings", () => {
    ok(!isReviewRoundOpen("# x\n<!-- auto-review: pending -->\n"));
  });

  const bodies = {
    pending: `${head(1)}\n<!-- auto-review: pending -->\n`,
    legacy: `${head(1)}\n<!-- auto-review: verdict=pass; hash=a -->\n`,
    round2: `${head(1)}${stamped(1)}\n${head(2)}${stamped(2)}\n`,
  };
  for (const [name, body] of Object.entries(bodies)) {
    it(`agrees with the originals on ${name} (drift)`, () => {
      strictEqual(countRoundHeadings(body), countReviewerOutputsRounds(body));
      const expected = lastPassMarkerRound(body);
      const own = latestMarkerRound(body);
      // lastPassMarkerRound is 0 where meta says null (no round=).
      strictEqual(own ?? 0, name === "pending" ? 0 : expected);
    });
  }
});
