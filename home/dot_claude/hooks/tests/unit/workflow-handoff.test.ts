import { deepEqual, equal, ok } from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import {
  checkHandoff,
  parseHandoff,
  stopped,
  type HandoffRequest,
} from "../../lib/workflow-handoff.ts";
import { evaluateTarget } from "../../lib/workflow-gate.ts";
import {
  buildPlanNContent,
  buildPlanContent,
  buildSpecWithScope,
  computeWorkflowRepoPlanHash,
  EnvironmentHelper,
  recordApprovalsForTest,
} from "../support/test-helpers.ts";

const session = "abcd1234-0000-0000-0000-000000000000";
const approved = {
  planStatus: "complete",
  approvalStatus: "approved",
  review: { verdict: "pass" },
} as const;
const roots: string[] = [];
const env = new EnvironmentHelper();
afterEach(() => {
  env.restore();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture(two = false, delegated = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "handoff-")));
  roots.push(root);
  const wf = join(root, ".tmp/sessions/abcd1234");
  mkdirSync(wf, { recursive: true });
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/app.ts"), "original");
  writeFileSync(join(wf, "research.md"), "research");
  const parent = two ? buildSpecWithScope(approved, ["src/"]) : null;
  const parentHash =
    parent === null ? undefined : computeWorkflowRepoPlanHash(parent);
  if (parent !== null) writeFileSync(join(wf, "spec.md"), parent);
  const doc = two ? "plan-1.md" : "plan.md";
  const content = buildPlanNContent(
    delegated ? { ...approved, approvalStatus: "pending" } : approved,
    ["src/app.ts", "src/new/deep.ts"],
    parentHash ?? "a".repeat(64),
  );
  writeFileSync(join(wf, doc), content);
  recordApprovalsForTest(wf, { delegateSpec: delegated });
  const request: HandoffRequest = {
    sourceSession: session,
    sourceProof: "b".repeat(64),
    doc,
    hash: computeWorkflowRepoPlanHash(content),
    targets: ["src/app.ts"],
    ...(parentHash === undefined ? {} : { parentHash }),
  };
  return { root, wf, request };
}
const line = (request: HandoffRequest) => `handoff ${JSON.stringify(request)}`;
const verified = () => true;

test("parses one complete request and rejects ambiguous or partial input", () => {
  const { request } = fixture(true);
  deepEqual(parseHandoff(line(request)), request);
  for (const invalid of [
    ` ${line(request)}`,
    `${line(request)}\n`,
    `${line(request)} explanation`,
    `${line(request)} ${line(request)}`,
    JSON.stringify(request),
    line({ ...request, sourceSession: "abcd1234" }),
    line({ ...request, hash: "A".repeat(64) }),
    line({ ...request, sourceProof: "b".repeat(63) }),
    line({ ...request, parentHash: undefined }),
    line({ ...request, targets: [] }),
    line({ ...request, targets: ["src/app.ts", "src/app.ts"] }),
    line({ ...request, targets: ["src/../app.ts"] }),
    line({ ...request, targets: ["/src/app.ts"] }),
    line({ ...request, targets: ["src/\u0000app.ts"] }),
    line(request).replace("{", '{"extra":true,'),
    line(request).replace("{", `{"hash":"${request.hash}",`),
    line(request).replace("{", `{"h\\u0061sh":"${request.hash}",`),
  ])
    equal(parseHandoff(invalid), null, invalid);
});

test("accepts file names containing JSON-like punctuation without inventing keys", () => {
  const { request } = fixture();
  request.targets = ['src/"hash":"duplicate".ts'];
  deepEqual(parseHandoff(line(request)), request);
});

test("approved source and every listed regular target pass without claiming enforcement", () => {
  const { root, wf, request } = fixture();
  request.targets.push("src/new/deep.ts");
  const before = readFileSync(join(wf, "approvals.log"), "utf8");
  for (const hook of ["same", "different", "unknown", "none"] as const) {
    const result = checkHandoff(root, request, verified, hook);
    equal(result.proceed, true);
    equal(result.v, 1);
    equal(result.enforced, false);
    equal(result.hook, hook);
    deepEqual(
      result.targets.map((target) => target.owner),
      ["plan.md", "plan.md"],
    );
    equal(result.capabilities.instructionDependent, true);
    equal(result.capabilities.preEnforcement, false);
  }
  equal(readFileSync(join(root, "src/app.ts"), "utf8"), "original");
  equal(readFileSync(join(wf, "approvals.log"), "utf8"), before);
});

test("local approval alone never establishes source provenance", () => {
  const { root, request } = fixture();
  equal(
    checkHandoff(root, request, () => false, "none").reason,
    "source-unverified",
  );
  equal(
    checkHandoff(
      root,
      request,
      () => {
        throw new Error("private");
      },
      "none",
    ).reason,
    "source-unverified",
  );
});

test("uses the session-derived directory despite environment overrides", () => {
  const { root, wf, request } = fixture();
  env.set("DOCUMENT_WORKFLOW_DIR", ".tmp/sessions/unrelated");
  let observed = "";
  equal(
    checkHandoff(
      root,
      request,
      (dir) => {
        observed = dir;
        return true;
      },
      "different",
    ).proceed,
    true,
  );
  equal(observed, wf);
});

test("accepts the canonical shared tmp link but preserves the receiving worktree spelling for proof", () => {
  const { root, request } = fixture();
  const wt = join(root, "wt");
  const admin = join(root, ".git/worktrees/wt");
  mkdirSync(admin, { recursive: true });
  mkdirSync(join(wt, "src"), { recursive: true });
  writeFileSync(join(admin, "commondir"), "../..\n");
  writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);
  symlinkSync(join(root, ".tmp"), join(wt, ".tmp"));
  const proof = (wf: string) => wf === join(wt, ".tmp/sessions/abcd1234");
  equal(checkHandoff(wt, request, proof, "different").proceed, true);
  equal(
    checkHandoff(root, request, proof, "different").reason,
    "source-unverified",
  );
});

test("a distinct physical root or full session must be authenticated by proof", () => {
  const a = fixture();
  const b = fixture();
  const proof = (wf: string, r: HandoffRequest) =>
    wf === a.wf && r.sourceSession === session;
  equal(
    checkHandoff(b.root, a.request, proof, "none").reason,
    "source-unverified",
  );
  equal(
    checkHandoff(
      a.root,
      { ...a.request, sourceSession: "abcd1234-other-session" },
      proof,
      "none",
    ).reason,
    "source-unverified",
  );
});

test("single-layer approval retains the existing gate contract without a Files section", () => {
  const { root, wf, request } = fixture();
  const content = buildPlanContent(approved);
  writeFileSync(join(wf, "plan.md"), content);
  recordApprovalsForTest(wf);
  request.hash = computeWorkflowRepoPlanHash(content);
  request.targets = ["src/unlisted.ts"];
  equal(checkHandoff(root, request, verified, "none").proceed, true);
});

test("one target owned only by another plan stops the whole operation", () => {
  const { root, wf, request } = fixture(true);
  writeFileSync(
    join(wf, "plan-2.md"),
    buildPlanNContent(approved, ["src/unlisted.ts"], request.parentHash ?? ""),
  );
  recordApprovalsForTest(wf);
  request.targets.push("src/unlisted.ts");
  equal(
    evaluateTarget({
      wfDir: wf,
      target: join(root, "src/unlisted.ts"),
      projectRoot: root,
    }).kind,
    "allow",
  );
  const result = checkHandoff(root, request, verified, "none");
  equal(result.proceed, false);
  equal(result.reason, "outside-plan");
  equal(result.targets[0]?.proceed, true);
  equal(result.targets[1]?.proceed, false);
});

test("another approved owner cannot rescue the requested plan after its body changes", () => {
  const { root, wf, request } = fixture(true);
  writeFileSync(
    join(wf, "plan-2.md"),
    buildPlanNContent(approved, ["src/app.ts"], request.parentHash ?? ""),
  );
  recordApprovalsForTest(wf);
  appendFileSync(join(wf, request.doc), "\nbody changed\n");
  equal(
    evaluateTarget({
      wfDir: wf,
      target: join(root, "src/app.ts"),
      projectRoot: root,
    }).kind,
    "allow",
  );
  const result = checkHandoff(root, request, verified, "same");
  equal(result.proceed, false);
  equal(result.reason, "version-mismatch");
  equal(result.expected.hash, request.hash);
  ok(result.observed.hash !== request.hash);
});

test("parent version drift invalidates a two-layer reference", () => {
  const { root, wf, request } = fixture(true);
  appendFileSync(join(wf, "spec.md"), "\nchanged\n");
  equal(
    checkHandoff(root, request, verified, "none").reason,
    "parent-version-mismatch",
  );
});

test("requested hash cannot replace the plan's existing approval and review requirements", () => {
  const { root, wf, request } = fixture(true);
  const path = join(wf, request.doc);
  const changed = readFileSync(path, "utf8").replace(
    "- Approval Status: approved",
    "- Approval Status: pending",
  );
  writeFileSync(path, changed);
  equal(
    checkHandoff(root, request, verified, "none").reason,
    "source-not-approved",
  );
});

test("missing research is denied even with a matching approved plan", () => {
  const { root, wf, request } = fixture();
  unlinkSync(join(wf, "research.md"));
  equal(checkHandoff(root, request, verified, "none").reason, "gate-denied");
});

test("delegation passes only the reviewed in-scope plan and reports its distinct basis", () => {
  const { root, request } = fixture(true, true);
  const result = checkHandoff(root, request, verified, "none");
  equal(result.proceed, true);
  equal(result.targets[0]?.basis, "delegated");
  request.targets = ["other/outside.ts"];
  equal(checkHandoff(root, request, verified, "none").reason, "outside-scope");
});

test("off-plan relaxation still needs a recording path and never writes its own log", () => {
  const { root, wf, request } = fixture(true);
  request.targets = ["src/off-plan.ts"];
  const result = checkHandoff(root, request, verified, "none");
  equal(result.proceed, false);
  equal(result.reason, "off-plan-record-required");
  equal(result.targets[0]?.warning, true);
  equal(result.targets[0]?.requiresOffPlanRecord, true);
  equal(existsSync(join(wf, "off-plan-writes.log")), false);
});

test("rejects workflow, protected, linked, and non-file targets", () => {
  const { root, request } = fixture();
  symlinkSync(join(root, "src"), join(root, "linked"));
  symlinkSync(join(root, "src/app.ts"), join(root, "leaf.ts"));
  linkSync(join(root, "src/app.ts"), join(root, "hard.ts"));
  for (const target of [
    ".tmp/sessions/abcd1234/plan.md",
    "AGENTS.md",
    ".git/config",
    "linked/app.ts",
    "leaf.ts",
    "src",
    "hard.ts",
    ".tmp/sessions/abcd1234/approvals.log",
  ]) {
    const result = checkHandoff(
      root,
      { ...request, targets: [target] },
      verified,
      "none",
    );
    equal(result.proceed, false, target);
    ok(result.reason !== "outside-plan", target);
  }
});

test("redirected workflow directories and ledger links cannot supply approval", () => {
  const { root, wf, request } = fixture();
  const other = fixture();
  unlinkSync(join(wf, "approvals.log"));
  symlinkSync(join(other.wf, "approvals.log"), join(wf, "approvals.log"));
  equal(
    checkHandoff(root, request, verified, "none").reason,
    "source-unverified",
  );
  rmSync(wf, { recursive: true });
  symlinkSync(other.wf, wf);
  equal(
    checkHandoff(root, request, verified, "none").reason,
    "source-unverified",
  );
});

test("rechecks documents and targets after source proof returns", () => {
  const { root, wf, request } = fixture();
  const result = checkHandoff(
    root,
    request,
    () => {
      appendFileSync(join(wf, request.doc), "\nmodified during verification\n");
      return true;
    },
    "none",
  );
  equal(result.proceed, false);
  equal(result.reason, "source-changed");
});

test("inactive source is never inherited and stopped results expose no enforcement", () => {
  const { root, wf, request } = fixture();
  rmSync(wf, { recursive: true });
  mkdirSync(wf);
  equal(checkHandoff(root, request, verified, "none").proceed, false);
  deepEqual(stopped("receiver-unverified").targets, []);
  equal(stopped("receiver-unverified").enforced, false);
});
