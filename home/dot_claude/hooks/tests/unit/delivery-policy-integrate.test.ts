import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decideIntegrateLedger,
  judgeDeliveryPolicyBash,
  judgeIntegrateTarget,
  judgeIntegrateRefs,
  judgeIntegrateHead,
  judgeIntegrateWorktree,
  decideLandLedger,
  parseLedger,
} from "../../lib/delivery-policy.ts";

const repo = "berlysia/x";
const ledger = (scope: string) =>
  parseLedger(
    JSON.stringify({ v: 1, repo, scope, at: "2026-01-01T00:00:00Z" }),
  );
const code = (verdict: { kind: string; code?: number }) =>
  verdict.kind === "stop" ? verdict.code : 0;

describe("local integration decisions", () => {
  it("fails closed for unreadable or invalid ledgers and requires local", () => {
    assert.equal(
      code(
        decideIntegrateLedger({ ...ledger("local"), readError: "error" }, repo),
      ),
      40,
    );
    assert.equal(code(decideIntegrateLedger(parseLedger("broken"), repo)), 40);
    assert.equal(code(decideIntegrateLedger(ledger("direct"), repo)), 20);
    assert.equal(code(decideIntegrateLedger(ledger("local"), repo)), 0);
    assert.equal(
      code(decideLandLedger(ledger("local"), { nameWithOwner: repo })),
      20,
    );
  });
  it("selects an explicit target before local configuration", () => {
    assert.deepEqual(judgeIntegrateTarget("feature-login", "other", true), {
      kind: "ok",
      target: "feature-login",
    });
    assert.deepEqual(judgeIntegrateTarget(undefined, "main", true), {
      kind: "ok",
      target: "main",
    });
    assert.equal(code(judgeIntegrateTarget(undefined, undefined, true)), 20);
    assert.equal(code(judgeIntegrateTarget("--force", undefined, false)), 40);
    assert.equal(
      code(judgeIntegrateTarget("release..candidate", undefined, false)),
      40,
    );
  });
  it("requires a descendant and recognizes integration already completed", () => {
    assert.equal(code(judgeIntegrateRefs(false, false, false, false)), 30);
    assert.equal(code(judgeIntegrateRefs(true, false, false, false)), 30);
    assert.deepEqual(judgeIntegrateRefs(true, true, false, true), {
      kind: "already",
    });
    assert.equal(code(judgeIntegrateRefs(true, false, true, false)), 0);
  });
  it("requires the requested HEAD and a clean worktree", () => {
    assert.equal(code(judgeIntegrateHead("a", "b", "task", "main")), 30);
    assert.equal(code(judgeIntegrateHead("a", "a", "main", "main")), 30);
    assert.equal(code(judgeIntegrateHead("a", "a", "task", "main")), 0);
    assert.equal(code(judgeIntegrateWorktree(false)), 30);
    assert.equal(code(judgeIntegrateWorktree(true)), 0);
  });
});

describe("integrate command shape", () => {
  it("guards the exact command shape", () => {
    const cmd = `~/.local/bin/delivery-policy integrate ${"a".repeat(40)}`;
    assert.equal(
      judgeDeliveryPolicyBash(`${cmd} main`, "/home/test", false),
      null,
    );
    assert.ok(
      judgeDeliveryPolicyBash(`${cmd} main; rm x`, "/home/test", false),
    );
    assert.ok(judgeDeliveryPolicyBash(`${cmd} +main`, "/home/test", false));
  });
});
