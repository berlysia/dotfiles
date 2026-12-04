import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import {
  changeSpec,
  command,
  evidenceCli,
  fixture,
  pending,
  session,
  settings,
  specHashOf,
  withDelta,
} from "../support/dw-contract-fixture.ts";
import {
  buildPlanNContent,
  computeWorkflowRepoPlanHash,
} from "../support/test-helpers.ts";

it("contract DW-1: approval allows writes until the plan changes", () => {
  const f = fixture();
  try {
    f.approve("approve");
    assert.doesNotMatch(f.write(), /"deny"/);
    writeFileSync(
      join(f.wf, "plan.md"),
      readFileSync(join(f.wf, "plan.md"), "utf8") + "\nchanged\n",
    );
    assert.match(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-3: a user approval records the document and its status", () => {
  const f = fixture();
  try {
    f.approve("approve");
    assert.equal(
      readFileSync(join(f.wf, "approvals.log"), "utf8").trim().split("\n")
        .length,
      1,
    );
    assert.match(
      readFileSync(join(f.wf, "approvals.log"), "utf8"),
      /"doc":"plan.md"/,
    );
    assert.match(
      readFileSync(join(f.wf, "plan.md"), "utf8"),
      /Approval Status: approved/,
    );
  } finally {
    f.cleanup();
  }
});
it("contract DW-3: a subagent approval is ignored", () => {
  const f = fixture();
  try {
    f.approve("approve", { agent_id: "a1" });
    assert.ok(
      !existsSync(join(f.wf, "approvals.log")) ||
        !readFileSync(join(f.wf, "approvals.log"), "utf8").trim(),
    );
    assert.match(
      readFileSync(join(f.wf, "plan.md"), "utf8"),
      /Approval Status: pending/,
    );
    assert.match(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-3: a longer utterance is not approval", () => {
  const f = fixture();
  try {
    f.approve("approve してください");
    assert.ok(
      !existsSync(join(f.wf, "approvals.log")) ||
        !readFileSync(join(f.wf, "approvals.log"), "utf8").trim(),
    );
    assert.match(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-2: a newly approved spec invalidates its unchanged plan", () => {
  const f = fixture(true);
  try {
    f.approve("approve spec.md");
    f.approve("approve plan-1.md");
    assert.doesNotMatch(f.write(), /"deny"/);
    const path = join(f.wf, "spec.md");
    const changed = readFileSync(path, "utf8") + "\nchanged\n";
    writeFileSync(
      path,
      changed.replace(
        /hash=[a-f0-9]{64}/,
        `hash=${computeWorkflowRepoPlanHash(changed)}`,
      ),
    );
    f.approve("approve spec.md");
    const status = f.status();
    assert.match(status, /plan-1.md.*parent-spec-hash/);
    assert.match(status, /spec.md[\s\S]*✓/);
    assert.match(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-2: an approval of a plan-N.md holds only for the spec it was approved against", () => {
  const f = fixture(true);
  try {
    f.approve("approve spec.md");
    f.approve("approve plan-1.md");
    assert.match(
      readFileSync(join(f.wf, "approvals.log"), "utf8"),
      new RegExp(`"doc":"plan-1.md".*"spec":"${specHashOf(f.wf)}"`),
    );
    changeSpec(f.wf);
    f.approve("approve spec.md");
    // Re-link the unchanged plan to the new spec, as a tool Edit of its
    // marker (or a re-stamp) would.
    const planPath = join(f.wf, "plan-1.md");
    writeFileSync(
      planPath,
      readFileSync(planPath, "utf8").replace(
        /parent-spec-hash=[a-f0-9]{64}/,
        `parent-spec-hash=${specHashOf(f.wf)}`,
      ),
    );
    assert.match(f.write(), /"deny"/);
    assert.match(f.status(), /plan-1.md ✗ approval/);
    f.approve("approve plan-1.md");
    assert.doesNotMatch(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-2: one approved plan-N.md listing the target is enough, whatever the others and their numbers", () => {
  const f = fixture(true);
  try {
    // plan-10.md sorts before plan-2.md by name; neither order nor number
    // decides, since plan numbers do not follow the order work starts in.
    for (const name of ["plan-2.md", "plan-10.md"])
      writeFileSync(
        join(f.wf, name),
        buildPlanNContent(pending, ["src/a.ts"], specHashOf(f.wf)),
      );
    f.approve("approve spec.md");
    assert.match(f.write(), /"deny"/);
    f.approve("approve plan-2.md");
    assert.doesNotMatch(f.write(), /"deny"/);
    assert.match(f.status(), /plan: plan-10\.md ✗/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-10: a re-stamp in the same round is refused once the spec has changed", () => {
  const f = fixture(true);
  try {
    f.review("plan-1.md");
    const first = f.stamp("plan-1.md");
    assert.equal(first.status, 0, first.stderr);
    changeSpec(f.wf);
    const before = readFileSync(join(f.wf, "plan-1.md"), "utf8");
    const again = f.stamp("plan-1.md");
    assert.equal(again.status, 1);
    assert.match(again.stderr, /parent-spec-hash changed/);
    assert.match(again.stderr, /--extend/);
    assert.equal(readFileSync(join(f.wf, "plan-1.md"), "utf8"), before);
    // The extension the refusal asks for must start, even though the plan's
    // own text still matches its pass stamp.
    const extend = f.cliRun([
      "round",
      "plan-1.md",
      "--wf-dir",
      f.wf,
      "--extend",
      "--reason",
      "spec.md changed",
    ]);
    assert.equal(extend.status, 0, extend.stderr);
    assert.match(
      readFileSync(join(f.wf, "plan-1.md"), "utf8"),
      /## Reviewer Outputs \(Round 2\)/,
    );
  } finally {
    f.cleanup();
  }
});
it("contract DW-21: a pass stamp of a design document needs a Contract Delta row", () => {
  const f = fixture(true);
  try {
    f.review("spec.md");
    const path = join(f.wf, "spec.md");
    const before = readFileSync(path, "utf8");
    const missing = f.stamp("spec.md");
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /no `## Contract Delta` section/);
    assert.match(missing.stderr, /- なし: <理由>/);
    assert.equal(readFileSync(path, "utf8"), before);
    withDelta(path, "- なし: ");
    assert.match(f.stamp("spec.md").stderr, /なし needs a reason/);
    writeFileSync(path, before);
    withDelta(path, "- 足す: DW-9 — x（守るもの: ）");
    assert.match(f.stamp("spec.md").stderr, /needs a non-empty/);
    writeFileSync(path, before);
    withDelta(path, "- なし: 文書だけの変更");
    const ok = f.stamp("spec.md");
    assert.equal(ok.status, 0, ok.stderr);
  } finally {
    f.cleanup();
  }
});
it("contract DW-22: --none is refused for a plan whose spec adds or changes a contract", () => {
  const f = fixture(true);
  try {
    const spec = join(f.wf, "spec.md");
    const original = readFileSync(spec, "utf8");
    const none = () =>
      f.cliRun(
        ["plan-1.md", "--wf-dir", f.wf, "--none", "--reason", "docs only"],
        evidenceCli,
      );
    withDelta(spec, "- 変える: DW-1 — x（守るもの: t）");
    const refused = none();
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /--none refused/);
    assert.equal(existsSync(join(f.wf, "test-evidence.log")), false);
    writeFileSync(spec, original);
    withDelta(spec, "- 消す: DW-99");
    const accepted = none();
    assert.equal(accepted.status, 0, accepted.stderr);
  } finally {
    f.cleanup();
  }
});
it("contract DW-22: --none is accepted for a single-layer plan that changes no contract", () => {
  const f = fixture();
  try {
    withDelta(join(f.wf, "plan.md"), "- なし: 文書だけの変更");
    const r = f.cliRun(
      ["plan.md", "--wf-dir", f.wf, "--none", "--reason", "docs only"],
      evidenceCli,
    );
    assert.equal(r.status, 0, r.stderr);
  } finally {
    f.cleanup();
  }
});
it("contract DW-8: status and the guard report the same first failed condition", () => {
  const f = fixture();
  try {
    f.approve("approve");
    const path = join(f.wf, "plan.md");
    writeFileSync(path, readFileSync(path, "utf8") + "\nchanged\n");
    const status = f.status();
    const deny = f.write();
    const first = (s: string) => /✗\s*([^\n\\]+)/.exec(s)?.[1]?.trim();
    assert.ok(first(status));
    assert.equal(first(deny), first(status));
  } finally {
    f.cleanup();
  }
});
it("contract DW-13: tools cannot alter an approval line", () => {
  const f = fixture();
  try {
    assert.match(
      f.guard("Edit", {
        file_path: join(f.wf, "plan.md"),
        old_string: "Approval Status: pending",
        new_string: "Approval Status: approved",
      }),
      /"deny"/,
    );
  } finally {
    f.cleanup();
  }
});
it("contract DW-13: tools cannot write the approval ledger", () => {
  const f = fixture();
  try {
    assert.match(
      f.guard("Write", {
        file_path: join(f.wf, "approvals.log"),
        content: "x",
      }),
      /"deny"/,
    );
  } finally {
    f.cleanup();
  }
});
it("contract DW-16: a Bash write is denied before approval and passes after it", () => {
  const f = fixture();
  try {
    const bash = () => f.guard("Bash", { command: "echo hi > src/a.ts" });
    assert.match(bash(), /"deny"/);
    assert.doesNotMatch(f.guard("Bash", { command: "cat src/a.ts" }), /"deny"/);
    assert.match(f.guard("Bash", { command: 'codex exec "x"' }), /"deny"/);
    assert.doesNotMatch(f.guard("Bash", { command: "codex --help" }), /"deny"/);
    f.approve("approve");
    assert.doesNotMatch(
      f.guard("Bash", { command: 'codex exec "x"' }),
      /"deny"/,
    );
    assert.doesNotMatch(bash(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-17: after approval a write outside every plan-N.md is warned and logged, not denied", () => {
  const f = fixture(true);
  try {
    f.approve("approve spec.md");
    f.approve("approve plan-1.md");
    const out = f.writeResult("src/b.ts");
    assert.doesNotMatch(out.stdout, /"deny"/);
    assert.match(out.stderr, /\[off-plan\].*src\/b\.ts/);
    assert.match(
      readFileSync(join(f.wf, "off-plan-writes.log"), "utf8"),
      /tool=Write\tpath="[^"]*\/src\/b\.ts"/,
    );
    assert.doesNotMatch(f.write("src/a.ts"), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("requires exactly one matching hook registration", () => {
  assert.throws(
    () =>
      command(
        settings.replace("approval-recorder.ts", "renamed.ts"),
        "approval-recorder.ts",
      ),
    /expected one/,
  );
});
it("contract DW-23: reset archives only with the dry-run token, and the next flow starts unapproved", () => {
  const f = fixture();
  try {
    f.approve("approve");
    assert.doesNotMatch(f.write(), /"deny"/);
    const approved = f.read("plan.md");
    // reset acts only on the dir of the session that runs it.
    f.env.CLAUDE_CODE_SESSION_ID = session;
    const reset = (...args: string[]) => f.cliRun(["reset", ...args]);
    const dry = reset();
    assert.equal(dry.status, 0, dry.stderr);
    const token = /^confirm token: ([0-9a-f]{12})$/m.exec(dry.stdout)?.[1];
    assert.ok(token, dry.stdout);
    assert.equal(reset("--confirm", "000000000000").status, 1);
    assert.doesNotMatch(f.write(), /"deny"/);
    const done = reset("--confirm", token);
    assert.equal(done.status, 0, done.stderr);
    writeFileSync(join(f.wf, "research.md"), "research\n");
    writeFileSync(join(f.wf, "plan.md"), approved);
    assert.match(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-24: bookkeeping edits keep the approval, and any other edit, even after Reviewer Outputs, voids it", () => {
  const f = fixture();
  try {
    const path = join(f.wf, "plan.md");
    const base = [
      "## Tasks",
      "- [ ] t1",
      "## Approval",
      "- Plan Status: complete",
      "- Review Status: pass",
      "- Approval Status: pending",
    ].join("\n");
    writeFileSync(
      path,
      `${base}\n\n<!-- auto-review: verdict=pass; hash=${computeWorkflowRepoPlanHash(base)}; at=2026-02-19T00:00:00.000Z; reviewers=logic-validator -->`,
    );
    f.approve("approve");
    assert.doesNotMatch(f.write(), /"deny"/);
    const booked = f
      .read("plan.md")
      .replace("- [ ] t1", "- [x] t1")
      .replace(
        "## Approval",
        "## Reviewer Outputs (Round 1)\n\n### logic-validator\n\n- verdict: pass\n## Approval",
      );
    writeFileSync(
      path,
      `${booked}\n<!-- intent-triage: adopted=0; excluded=0; plan=0; impl=0; round=1; at=2026-02-19T00:00:00.000Z -->\n`,
    );
    assert.doesNotMatch(f.write(), /"deny"/);
    writeFileSync(
      path,
      f.read("plan.md").replace("## Approval", "## Notes\nadded\n## Approval"),
    );
    assert.match(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
