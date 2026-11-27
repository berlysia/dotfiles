// Real-process scenario for DW-12 (CONTRACTS.md). workflow-test-evidence asks
// git whether each file argument is a tracked test, so this starts git and
// lives in heavy (README_TESTING.md (g)). The unit tests of recordRun inject
// the git answer instead.
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { readEvidence } from "../../lib/test-evidence.ts";
import {
  evidenceCli,
  fixture,
  withDelta,
} from "../support/dw-contract-fixture.ts";

it("contract DW-12: workflow-test-evidence runs the command without a shell and records its failure for stamp", () => {
  const f = fixture();
  try {
    const plan = join(f.wf, "plan.md");
    withDelta(plan, "- 足す: DW-99 — x（守るもの: t）");
    f.review("plan.md");
    const test = join(f.root, "new.test.mjs");
    writeFileSync(test, "");
    const marker = join(f.root, "marker");
    const arg = `; touch ${marker}`;
    const r = f.cliRun(
      [
        "plan.md",
        "--wf-dir",
        f.wf,
        "--",
        process.execPath,
        "-e",
        "console.log('hello\\u001b\\u202e'); process.exit(1)",
        test,
        arg,
      ],
      evidenceCli,
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /stamp will accept this record/);
    assert.equal(existsSync(marker), false);
    const record = readEvidence(f.wf).at(-1);
    assert.equal(record?.kind, "run");
    if (record?.kind === "run") {
      assert.equal(record.exit, 1);
      assert.equal(record.data.tail, "hello");
      assert.deepEqual(record.data.fresh, [test]);
      assert.ok(record.data.argv.includes(arg));
    }
    const stamp = f.cliRun([
      "stamp",
      "plan.md",
      "--wf-dir",
      f.wf,
      "--verdict",
      "pass",
      "--reviewers",
      "logic-validator+scope-justification-reviewer+decision-quality-reviewer+greenfield-perspective-reviewer",
    ]);
    assert.equal(stamp.status, 0, stamp.stderr);
  } finally {
    f.cleanup();
  }
});
