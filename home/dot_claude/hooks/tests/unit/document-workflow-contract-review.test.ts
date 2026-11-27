// Real-process scenarios for the review contracts (CONTRACTS.md DW-9, 18,
// 20): workflow-cli runs as its own process against a mkdtemp workspace.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { fixture } from "../support/dw-contract-fixture.ts";

const markers = (text: string) =>
  (text.match(/<!-- auto-review: verdict=pass;/g) ?? []).length;

it("contract DW-9: stamp writes pass only once the triage and every required reviewer run are recorded", () => {
  for (const [options, reason] of [
    [{ triage: false }, /triage/],
    [{ ran: ["logic-validator"] }, /missing reviewer.*scope-justification/],
  ] as const) {
    const f = fixture(true);
    try {
      f.review("plan-1.md", options);
      const before = f.read("plan-1.md");
      const refused = f.stamp("plan-1.md");
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, reason);
      assert.equal(f.read("plan-1.md"), before);
    } finally {
      f.cleanup();
    }
  }
  const f = fixture(true);
  try {
    f.review("plan-1.md");
    const before = markers(f.read("plan-1.md"));
    const ok = f.stamp("plan-1.md");
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(markers(f.read("plan-1.md")), before + 1);
    // The gate reads the new marker: plan-1.md now waits only for approval.
    assert.match(f.status(), /^plan: plan-1\.md ✗ Approval Status$/m);
  } finally {
    f.cleanup();
  }
});

it("contract DW-18: a second round after the stamp needs a human --extend with a reason", () => {
  const f = fixture(true);
  try {
    f.review("plan-1.md");
    const stamped = f.stamp("plan-1.md");
    assert.equal(stamped.status, 0, stamped.stderr);
    // A later edit: the stamp no longer matches, and round 1 is spent.
    writeFileSync(
      join(f.wf, "plan-1.md"),
      `${f.read("plan-1.md")}\n## Risks\nA later change.\n`,
    );
    const before = f.read("plan-1.md");
    const plain = f.cliRun(["round", "plan-1.md", "--wf-dir", f.wf]);
    assert.notEqual(plain.status, 0);
    assert.match(plain.stderr, /--extend/);
    const noReason = f.cliRun([
      "round",
      "plan-1.md",
      "--wf-dir",
      f.wf,
      "--extend",
    ]);
    assert.equal(noReason.status, 1);
    assert.match(noReason.stderr, /--reason/);
    assert.equal(f.read("plan-1.md"), before);
    const extended = f.cliRun([
      "round",
      "plan-1.md",
      "--wf-dir",
      f.wf,
      "--extend",
      "--reason",
      "user asked for another look",
    ]);
    assert.equal(extended.status, 0, extended.stderr);
    assert.match(f.read("plan-1.md"), /## Reviewer Outputs \(Round 2\)/);
    assert.match(f.read("round-extensions.log"), /\thuman\t/);
  } finally {
    f.cleanup();
  }
});

it("contract DW-20: a --wf-dir outside .tmp/sessions is refused, not replaced by the default dir", () => {
  const f = fixture(true);
  try {
    const before = f.read("plan-1.md");
    for (const dir of [".tmp/elsewhere", join(f.root, "outside")]) {
      const r = f.cliRun(["round", "plan-1.md", "--wf-dir", dir]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /is not a strict descendant of \.tmp\/sessions/);
    }
    assert.equal(readFileSync(join(f.wf, "plan-1.md"), "utf8"), before);
    assert.equal(f.readIf("round-extensions.log"), "");
  } finally {
    f.cleanup();
  }
});
