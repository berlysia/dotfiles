import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { computeDocumentHash, SPEC_NORMALIZERS } from "./document-hash.ts";
import { isProtectedPath, listsTarget } from "./workflow-files.ts";
import {
  classifyExemption,
  classifyPlan,
  evaluateDocument,
  evaluateTarget,
  isDocumentApproved,
  isWorkflowActive,
  readWorkflowState,
  resolveSpecContext,
} from "./workflow-gate.ts";
import { isValidSessionId, resolveWorkflowPaths } from "./workflow-paths.ts";
import { resolveWorkflowDir } from "./workflow-resolve.ts";

export interface HandoffRequest {
  sourceSession: string;
  sourceProof: string;
  doc: string;
  hash: string;
  parentHash?: string;
  targets: string[];
}

type Hook = "same" | "different" | "unknown" | "none";
interface Version {
  hash: string | null;
  parentHash: string | null;
}
interface TargetResult {
  target: string;
  proceed: boolean;
  reason: string;
  owner: string | null;
  basis: "approved" | "delegated" | null;
  expected: Version;
  observed: Version;
  warning: boolean;
  requiresOffPlanRecord: boolean;
}
export interface HandoffResult {
  v: 1;
  proceed: boolean;
  enforced: false;
  reason: string;
  hook: Hook;
  expected: Version;
  observed: Version;
  targets: TargetResult[];
  capabilities: {
    preEnforcement: false;
    postDetection: false;
    instructionDependent: true;
    unavailable: string[];
  };
}

const HASH = /^[a-f0-9]{64}$/;
const KEYS = new Set([
  "sourceSession",
  "sourceProof",
  "doc",
  "hash",
  "parentHash",
  "targets",
]);
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

function relativeFile(path: unknown): path is string {
  return (
    typeof path === "string" &&
    path.length > 0 &&
    !CONTROL.test(path) &&
    !isAbsolute(path) &&
    !path.includes("\\") &&
    !/^[A-Za-z]:/.test(path) &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/** Only the complete, single explicit user line is accepted. */
export function parseHandoff(text: string): HandoffRequest | null {
  if (text.length > 65536 || !text.startsWith("handoff ") || CONTROL.test(text))
    return null;
  const json = text.slice(8);
  try {
    const value: unknown = JSON.parse(json);
    if (value === null || typeof value !== "object" || Array.isArray(value))
      return null;
    // JSON.parse discards duplicate keys. Inspect its already-valid lexical
    // tokens as well, decoding escaped keys before comparing them.
    const keys = new Set<string>();
    let depth = 0;
    const tokens = /"(?:\\.|[^"\\])*"|[{}[\]]/g;
    for (const token of json.matchAll(tokens)) {
      const raw = token[0];
      if (raw === "{" || raw === "[") depth++;
      else if (raw === "}" || raw === "]") depth--;
      else if (
        depth === 1 &&
        /^\s*:/.test(json.slice(token.index + raw.length))
      ) {
        const key = JSON.parse(raw) as string;
        if (keys.has(key) || !KEYS.has(key)) return null;
        keys.add(key);
      }
    }
    const r = value as Record<string, unknown>;
    if (
      typeof r.sourceSession !== "string" ||
      r.sourceSession.length <= 8 ||
      !isValidSessionId(r.sourceSession) ||
      typeof r.sourceProof !== "string" ||
      !HASH.test(r.sourceProof) ||
      typeof r.doc !== "string" ||
      !/^(?:plan|plan-[0-9]+)\.md$/.test(r.doc) ||
      typeof r.hash !== "string" ||
      !HASH.test(r.hash) ||
      (r.parentHash !== undefined &&
        (typeof r.parentHash !== "string" || !HASH.test(r.parentHash))) ||
      (r.doc.startsWith("plan-") && r.parentHash === undefined) ||
      (r.doc === "plan.md" && r.parentHash !== undefined) ||
      !Array.isArray(r.targets) ||
      r.targets.length === 0 ||
      r.targets.length > 256 ||
      !r.targets.every(relativeFile) ||
      new Set(r.targets).size !== r.targets.length
    )
      return null;
    return value as HandoffRequest;
  } catch {
    return null;
  }
}

export function stopped(reason: string): HandoffResult {
  return {
    v: 1,
    proceed: false,
    enforced: false,
    reason,
    hook: "unknown",
    expected: { hash: null, parentHash: null },
    observed: { hash: null, parentHash: null },
    targets: [],
    capabilities: {
      preEnforcement: false,
      postDetection: false,
      instructionDependent: true,
      unavailable: ["pre-enforcement", "post-detection", "off-plan-recording"],
    },
  };
}

function targetProblem(
  root: string,
  path: string,
  wfDir: string,
): string | null {
  if (!relativeFile(path)) return "invalid-target";
  const absolute = resolve(root, path);
  const exemption = classifyExemption(absolute, root, wfDir);
  if (exemption !== null) return `exempt-${exemption}`;
  if (isProtectedPath(absolute, root, "file") !== false)
    return "protected-target";
  const parts = path.split("/");
  let current = root;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i] ?? "");
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return "symlink-target";
      if (stat.isFile() && stat.nlink > 1) return "hardlink-target";
      if (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory())
        return "non-file-target";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      return "target-unverifiable";
    }
  }
  return null;
}

/** The snapshot includes all plans because the existing gate scans all owners. */
function snapshot(wfDir: string): string {
  const names = readdirSync(wfDir)
    .filter((name) =>
      /^(?:research\.md|spec\.md|plan(?:-[0-9]+)?\.md|approvals\.log|reviewer-runs\.log|test-evidence\.log|workflow-state\.json)$/.test(
        name,
      ),
    )
    .sort();
  if (names.length > 256) throw new Error("source-limit");
  let size = 0;
  return JSON.stringify(
    names.map((name) => {
      const path = join(wfDir, name);
      const before = lstatSync(path);
      size += before.size;
      if (!before.isFile() || before.nlink !== 1 || size > 8 * 1024 * 1024)
        throw new Error("source-unreadable");
      const text = readFileSync(path, "utf8");
      const after = lstatSync(path);
      const identity = (s: typeof before) => [
        s.dev,
        s.ino,
        s.size,
        s.mtimeMs,
        s.ctimeMs,
      ];
      if (JSON.stringify(identity(before)) !== JSON.stringify(identity(after)))
        throw new Error("source-changed");
      return [name, identity(after), text];
    }),
  );
}

/** Read-only: proof authenticates the source; this function checks local state. */
export function checkHandoff(
  root: string,
  request: HandoffRequest,
  proof: (wfDir: string, request: HandoffRequest) => boolean,
  hook: Hook,
): HandoffResult {
  const result = stopped("source-unverified");
  result.hook = hook;
  if (parseHandoff(`handoff ${JSON.stringify(request)}`) === null) {
    result.reason = "invalid-request";
    return result;
  }
  result.expected = {
    hash: request.hash,
    parentHash: request.parentHash ?? null,
  };
  result.targets = request.targets.map((target) => ({
    target,
    proceed: false,
    reason: "source-unverified",
    owner: null,
    basis: null,
    expected: result.expected,
    observed: result.observed,
    warning: false,
    requiresOffPlanRecord: false,
  }));
  const fail = (reason: string): HandoffResult => ({
    ...result,
    proceed: false,
    reason,
    targets: result.targets.map((target) => ({
      ...target,
      observed: result.observed,
      proceed: false,
      reason,
    })),
  });
  try {
    if (!isAbsolute(root)) return fail("root-unverifiable");
    const realRoot = realpathSync(root);
    const resolution = resolveWorkflowDir({
      cwd: realRoot,
      sessionId: request.sourceSession,
      env: {},
    });
    if (resolution.source !== "derived") return fail("source-unverified");
    const wfDir = resolution.dir;
    if (!lstatSync(wfDir).isDirectory()) return fail("source-unverified");
    const before = snapshot(wfDir);
    const paths = resolveWorkflowPaths(wfDir);
    if (!isWorkflowActive(paths, readWorkflowState(paths.state)))
      return fail("inactive");
    const path = join(wfDir, request.doc);
    const content = readFileSync(path, "utf8");
    const hash = computeDocumentHash(content, SPEC_NORMALIZERS);
    const ctx = resolveSpecContext(wfDir, realRoot);
    result.observed = { hash, parentHash: ctx.specHash };
    if (hash !== request.hash) return fail("version-mismatch");
    if (ctx.specHash !== (request.parentHash ?? null))
      return fail("parent-version-mismatch");
    if (!proof(wfDir, request)) return fail("source-unverified");
    let sourceProblem: string | null = null;
    let basis: TargetResult["basis"] = null;
    if (request.doc === "plan.md") {
      if (!isDocumentApproved(evaluateDocument(path)))
        sourceProblem = "source-not-approved";
      else basis = "approved";
    } else if (!isDocumentApproved(evaluateDocument(paths.spec)))
      sourceProblem = "parent-not-approved";
    else {
      const plan = classifyPlan(path, ctx);
      if (plan.kind === "blocked") sourceProblem = "source-not-approved";
      else basis = plan.kind;
    }
    result.targets = request.targets.map((target): TargetResult => {
      const targetResult: TargetResult = {
        target,
        proceed: false,
        reason: "source-unverified",
        owner: null,
        basis,
        expected: result.expected,
        observed: result.observed,
        warning: false,
        requiresOffPlanRecord: false,
      };
      const problem = targetProblem(realRoot, target, wfDir);
      if (problem) return { ...targetResult, reason: problem };
      const evaluation = evaluateTarget({
        wfDir,
        target: resolve(realRoot, target),
        projectRoot: realRoot,
      });
      if (evaluation.kind === "inactive")
        return { ...targetResult, reason: "inactive" };
      if (sourceProblem) return { ...targetResult, reason: sourceProblem };
      if (evaluation.kind === "no-plan-owner") {
        return {
          ...targetResult,
          reason: evaluation.relaxable
            ? "off-plan-record-required"
            : "outside-scope",
          warning: evaluation.relaxable,
          requiresOffPlanRecord: evaluation.relaxable,
        };
      }
      if (evaluation.kind === "deny")
        return { ...targetResult, reason: "gate-denied" };
      if (
        request.doc !== "plan.md" &&
        !listsTarget(content, resolve(realRoot, target), realRoot)
      )
        return { ...targetResult, reason: "outside-plan" };
      return {
        ...targetResult,
        proceed: true,
        reason: "approved",
        owner: request.doc,
      };
    });
    // A callback or another process may replace the ledger or document while
    // verification is in progress. Never turn an earlier snapshot into a permit.
    if (
      realpathSync(root) !== realRoot ||
      resolveWorkflowDir({
        cwd: realRoot,
        sessionId: request.sourceSession,
        env: {},
      }).dir !== wfDir ||
      snapshot(wfDir) !== before
    )
      return fail("source-changed");
    for (const target of result.targets) {
      const problem = targetProblem(realRoot, target.target, wfDir);
      if (problem) {
        target.proceed = false;
        target.reason = problem;
      }
    }
    result.proceed = result.targets.every((target) => target.proceed);
    result.reason = result.proceed
      ? "approved"
      : (result.targets.find((target) => !target.proceed)?.reason ??
        "target-unverifiable");
    return result;
  } catch {
    return fail("source-unverified");
  }
}
