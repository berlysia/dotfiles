#!/usr/bin/env -S bun run --silent

/**
 * Gate diagnosis shared by the guard's deny message and the `workflow-cli status`
 * command (spec K4). This module NEVER makes an allow/deny decision — it only
 * describes, per condition, whether the strict judgment form is satisfied and,
 * when it is not, echoes the nearest lenient status line so the model can see
 * that (e.g.) its `Review Status` line is missing the leading hyphen. That
 * hyphen-less-line-stuck failure (research P5) is invisible in the current fixed
 * deny text; naming the failing condition and the found line is the fix.
 *
 * The strict regexes and hash function used here are the exact ones the guard
 * judges with, so the diagnosis can never disagree with the gate.
 *
 * A document's conditions include the latest approval hash in approvals.log
 * (spec K8). The log is written only by approval-recorder.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  applyNormalizers,
  computeDocumentHash,
  SPEC_NORMALIZERS,
} from "./document-hash.ts";
import { sanitizeForDisplay } from "./sanitize-display.ts";
import {
  SHARED_TMP_NAME,
  sharedTmpTarget,
  spellWorktreeTmp,
  findLinkedWorktree,
} from "./shared-tmp.ts";
import {
  extractDocumentTitle,
  readLatestApprovals,
} from "./workflow-approval.ts";
import {
  listsTarget,
  parseScope,
  planFilesWithinScope,
  scopeRowsForOffer,
  targetWithinScope,
  type ScopeRow,
} from "./workflow-files.ts";
import { resolveWorkflowPaths } from "./workflow-paths.ts";
import {
  LENIENT_STATUS_LINE,
  parseLatestAutoReviewMarker,
  STRICT_APPROVAL_STATUS,
  STRICT_PLAN_STATUS,
  STRICT_REVIEW_STATUS,
} from "./workflow-marker.ts";

export interface GateCondition {
  ok: boolean;
  /** The nearest matching line as written (lenient), for display only. */
  foundLine?: string | undefined;
  /** The exact strict form the guard requires. */
  expected: string;
}

export interface DocumentDiagnosis {
  path: string;
  exists: boolean;
  conditions: {
    planStatus: GateCondition;
    reviewStatus: GateCondition;
    approvalStatus: GateCondition;
    approvalRecord: GateCondition;
    markerVerdict: GateCondition;
    hashMatch: GateCondition;
  };
}

export interface GateDiagnosis {
  active: boolean;
  twoLayer: boolean;
  /** research.md is a workflow-dir condition, not a per-document one (see `researchExists`). */
  research: GateCondition;
  /** Single-layer: plan.md. Two-layer: spec.md (the first gate to clear). */
  primary: DocumentDiagnosis;
  /** Present in two-layer mode once spec.md passes: the plan-N.md requirement. */
  note?: string | undefined;
  nextAction: string;
}

function findStatusLine(
  content: string,
  field: "Plan" | "Review" | "Approval",
): string | undefined {
  const lines = content.match(LENIENT_STATUS_LINE) ?? [];
  const hit = lines.find((line) => line.includes(`${field} Status:`));
  return hit ? sanitizeForDisplay(hit.trim()) : undefined;
}

export function evaluateDocument(path: string): DocumentDiagnosis {
  const exists = existsSync(path);
  const empty: GateCondition = { ok: false, expected: "" };
  if (!exists) {
    return {
      path,
      exists: false,
      conditions: {
        planStatus: { ...empty, expected: "- Plan Status: complete" },
        reviewStatus: { ...empty, expected: "- Review Status: pass" },
        approvalStatus: { ...empty, expected: "- Approval Status: approved" },
        approvalRecord: {
          ...empty,
          expected: "approvals.log records the current hash",
        },
        markerVerdict: {
          ...empty,
          expected: "<!-- auto-review: verdict=pass; ... -->",
        },
        hashMatch: { ...empty, expected: "marker hash == computed hash" },
      },
    };
  }

  let content = "";
  try {
    content = readFileSync(path, "utf-8");
  } catch {
    content = "";
  }

  const marker = parseLatestAutoReviewMarker(content);
  const computedHash = computeDocumentHash(content, SPEC_NORMALIZERS);
  const ledger = readLatestApprovals(dirname(path));
  const latestRecord = ledger.readError
    ? undefined
    : ledger.latest.get(basename(path));
  const recorded = latestRecord?.hash;
  // A plan-N.md approval holds only while spec.md has the hash it was
  // approved against (the ledger line's `spec`). The marker's
  // parent-spec-hash cannot carry this: markers are tool-writable and
  // excluded from the document hash, so rewriting one re-links the plan
  // without touching its ledger line.
  const specBinding = PLAN_NUMBERED_FILENAME_REGEX.test(basename(path))
    ? readSpecBinding(dirname(path), latestRecord?.spec)
    : null;
  const notes = [
    ledger.ignoredLines > 0 ? `; ignored-lines=${ledger.ignoredLines}` : "",
    ledger.readError ? "; ledger-unreadable" : "",
  ].join("");

  return {
    path,
    exists: true,
    conditions: {
      planStatus: {
        ok: STRICT_PLAN_STATUS.test(content),
        foundLine: findStatusLine(content, "Plan"),
        expected: "- Plan Status: complete",
      },
      reviewStatus: {
        ok: STRICT_REVIEW_STATUS.test(content),
        foundLine: findStatusLine(content, "Review"),
        expected: "- Review Status: pass",
      },
      approvalStatus: {
        ok: STRICT_APPROVAL_STATUS.test(content),
        foundLine: findStatusLine(content, "Approval"),
        expected: "- Approval Status: approved",
      },
      approvalRecord: {
        ok: recorded === computedHash && (specBinding?.ok ?? true),
        foundLine: `recorded=${recorded ? recorded.slice(0, 12) : "none"} current=${computedHash.slice(0, 12)}${specBinding ? specBinding.foundLine : ""}${notes}`,
        expected: specBinding
          ? "approvals.log records the current hash, approved against the current spec.md (after spec.md changes, the human approves this plan-N.md again: the question from `workflow-cli ask-approval`, or `approve <plan-N.md>` in the conversation)"
          : "approvals.log records the current hash (the human answers the question from `workflow-cli ask-approval`, or says `approve` in the conversation)",
      },
      markerVerdict: {
        ok: marker?.verdict === "pass",
        foundLine: marker ? `verdict=${marker.verdict}` : undefined,
        expected: "verdict=pass in the latest auto-review marker",
      },
      hashMatch: {
        ok: marker?.hash === computedHash,
        foundLine: marker?.hash
          ? `marker hash=${marker.hash.slice(0, 12)}… vs computed ${computedHash.slice(0, 12)}…`
          : undefined,
        expected: "marker hash == computed document hash",
      },
    },
  };
}

/**
 * Whether a plan-N.md ledger line was given against the current spec.md.
 * A line without `spec` (written before the binding existed) or an
 * unreadable spec.md is a mismatch, as a missing parent-spec-hash is.
 */
function readSpecBinding(
  wfDir: string,
  approvedSpec: string | undefined,
): { ok: boolean; foundLine: string } {
  let current: string | null = null;
  try {
    current = computeDocumentHash(
      readFileSync(resolveWorkflowPaths(wfDir).spec, "utf-8"),
      SPEC_NORMALIZERS,
    );
  } catch {
    current = null;
  }
  return {
    ok:
      approvedSpec !== undefined &&
      current !== null &&
      approvedSpec === current,
    foundLine: `; spec=${approvedSpec ? approvedSpec.slice(0, 12) : "none"} current-spec=${current ? current.slice(0, 12) : "none"}`,
  };
}

/**
 * The single predicate for "research.md exists" so the allow/deny decision,
 * the implementation-phase check and the diagnosis cannot disagree on it.
 */
function researchExists(
  wfPaths: ReturnType<typeof resolveWorkflowPaths>,
): boolean {
  return existsSync(wfPaths.research);
}

/**
 * Diagnose why the gate is closed for `targetPath` under `wfDir`. research.md
 * is evaluated first (the gate checks it before any document), then the first
 * document that must clear (plan.md single-layer, spec.md two-layer) and, in
 * two-layer mode once the spec passes, the owning plan-N.md requirement.
 */
export function diagnoseGate(
  wfDir: string,
  targetPath: string,
  projectRoot?: string,
): GateDiagnosis {
  const wfPaths = resolveWorkflowPaths(wfDir);
  const hasResearch = researchExists(wfPaths);
  const active = hasResearch || existsSync(wfPaths.plan);
  const twoLayer = existsSync(wfPaths.spec);
  const primaryPath = twoLayer ? wfPaths.spec : wfPaths.plan;
  const primary = evaluateDocument(primaryPath);
  const research: GateCondition = {
    ok: hasResearch,
    expected: "research.md in the workflow dir",
  };

  const firstFailure = Object.values(primary.conditions).find((c) => !c.ok);
  const specOk = twoLayer && !firstFailure;
  const delegating =
    specOk && resolveSpecContext(wfDir, projectRoot).delegation !== null;

  let note: string | undefined;
  if (specOk && hasResearch) {
    note = delegating
      ? `spec.md is approved and delegates its plan-N.md. The plan-N.md whose ## Files section lists \`${sanitizeForDisplay(targetPath)}\` clears without its own approval once it is complete + Review Status: pass, its marker's parent-spec-hash equals the current spec.md hash, and every ## Files entry lies within spec.md's ## Scope and touches no protected path. A plan-N.md that does not meet this needs the user's approval.`
      : `spec.md is approved. The plan-N.md whose ## Files section lists \`${sanitizeForDisplay(targetPath)}\` must also be complete + Review Status: pass + approved by the user, either by choosing it in the question from \`workflow-cli ask-approval\` or by saying \`approve plan-N.md\` in the conversation (approvals.log then records its current hash), with an auto-review marker whose parent-spec-hash equals the current spec.md hash.`;
  }

  let nextAction: string;
  if (!hasResearch) {
    nextAction =
      "Write research.md in the workflow dir (`workflow-cli dir` prints the path), as in step 1 of rules/workflow.md.";
  } else if (firstFailure) {
    if (
      firstFailure === primary.conditions.approvalStatus ||
      firstFailure === primary.conditions.approvalRecord
    ) {
      nextAction = `\`workflow-cli ask-approval\` で承認の質問を出すか、会話で \`approve ${basename(primaryPath)}\` と入力する（承認はユーザーの操作のみで記録される）。Run \`workflow-cli status\` to see the full checklist.`;
    } else if (
      firstFailure === primary.conditions.markerVerdict ||
      firstFailure === primary.conditions.reviewStatus
    ) {
      nextAction =
        "Run the reviewers, then `workflow-cli round <doc>` and `workflow-cli stamp <doc> --verdict pass --reviewers ...` to write the strict Review Status line and marker.";
    } else {
      nextAction =
        "Set the missing status line to its exact strict form (see `expected`), or run `workflow-cli status` for the checklist.";
    }
  } else if (specOk) {
    nextAction = delegating
      ? "`workflow-cli status` で各 plan-N.md の状態を確認する。`✓ (delegated)` は委任で通過している。`✗` はその行が示す条件を満たすこと。委任条件から外れる plan-N.md は `workflow-cli ask-approval` でユーザーの承認を得る。"
      : "`workflow-cli ask-approval` で承認の質問を出すか、会話で `approve plan-N.md`（対象を列挙している plan）と入力する。`workflow-cli status <path>` で、どの plan が対象を列挙しているかと不足条件を確認する。";
  } else {
    nextAction = "The gate conditions are satisfied.";
  }

  return { active, twoLayer, research, primary, note, nextAction };
}

const PLAN_NUMBERED_FILENAME_REGEX = /^plan-[0-9]+\.md$/;

/**
 * Enumerate plan-N.md files (N is one or more digits) directly within wfDir,
 * for the gate decision and `isImplementationPhase`. Strict regex match
 * excludes plan-draft.md, plan-1.md.bak, plan-2-draft.md.
 */
function findPlanNumberedFiles(wfDir: string): string[] {
  if (!existsSync(wfDir)) {
    return [];
  }
  try {
    return readdirSync(wfDir)
      .filter((name) => PLAN_NUMBERED_FILENAME_REGEX.test(name))
      .map((name) => resolve(wfDir, name))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Whether a plan-N.md's latest auto-review marker was stamped against the
 * current spec.md. A missing parent-spec-hash is a mismatch: the plan cannot
 * prove which spec it was approved against.
 */
function parentSpecMatches(planContent: string, specHash: string): boolean {
  const parent =
    parseLatestAutoReviewMarker(planContent)?.parentSpecHash ?? null;
  return parent !== null && parent === specHash;
}

export interface SpecContext {
  /** null when spec.md cannot be read. */
  specHash: string | null;
  specContent: string;
  /** Present when the user's approval of the current spec.md delegates its plan-N.md. */
  delegation: { projectRoot: string } | null;
}

/**
 * Read spec.md once for every plan-N.md decision. Delegation holds only while
 * spec.md itself clears the gate, so reverting its Approval line turns it off
 * even though the ledger line stays.
 */
export function resolveSpecContext(
  wfDir: string,
  projectRoot: string | undefined,
): SpecContext {
  const specPath = resolveWorkflowPaths(wfDir).spec;
  let specContent: string;
  try {
    specContent = readFileSync(specPath, "utf-8");
  } catch {
    return { specHash: null, specContent: "", delegation: null };
  }
  const specHash = computeDocumentHash(specContent, SPEC_NORMALIZERS);
  const ledger = readLatestApprovals(wfDir);
  const delegated =
    !ledger.readError &&
    ledger.latest.get(basename(specPath))?.delegate === "plans-in-scope" &&
    isDocumentApproved(evaluateDocument(specPath)) &&
    parseScope(specContent).valid;
  return {
    specHash,
    specContent,
    delegation: delegated && projectRoot !== undefined ? { projectRoot } : null,
  };
}

/**
 * What `workflow-cli ask-approval` offers and the recorder verifies against:
 * both call this, so the question shown and the question expected cannot
 * differ.
 */
export function resolveDelegationOffer(
  wfDir: string,
  projectRoot: string,
): ScopeRow[] | null {
  let specContent: string;
  try {
    specContent = readFileSync(resolveWorkflowPaths(wfDir).spec, "utf-8");
  } catch {
    return null;
  }
  return scopeRowsForOffer(specContent, projectRoot);
}

export type PlanClass =
  | { kind: "approved" }
  | { kind: "delegated"; planHash: string }
  | { kind: "blocked"; blockedBy: string };

const APPROVAL_ROWS = new Set(["Approval Status", "approval"]);

const EXTERNAL_SEND_TERM = "外部送信";
const EXTERNAL_SEND_DELEGATION_REASON =
  "外部送信: 可 の Task があるため委任しない";
const EXTERNAL_SEND_DENY_ROW =
  /^[ \t]{0,3}(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:\*\*外部送信\*\*|外部送信)[ \t]*:[ \t]+不可(?:\(([^()<>&~`可]+)\))?[ \t]*$/u;

function restoreNumericCharacterReferences(text: string): string {
  return text.replace(
    /&#(?:([0-9]+)|[xX]([0-9a-fA-F]+));?/g,
    (
      reference,
      decimal: string | undefined,
      hexadecimal: string | undefined,
    ) => {
      const codePoint = Number.parseInt(
        decimal ?? hexadecimal ?? "",
        decimal === undefined ? 16 : 10,
      );
      if (
        codePoint === 0 ||
        codePoint > 0x10ffff ||
        (codePoint >= 0xd800 && codePoint <= 0xdfff)
      ) {
        return reference;
      }
      return String.fromCodePoint(codePoint);
    },
  );
}

function reduceExternalSendText(text: string): string {
  return restoreNumericCharacterReferences(text)
    .normalize("NFKC")
    .replace(/&[A-Za-z0-9]+;?/g, "")
    .replace(/[^\p{L}\p{N}]|\p{Default_Ignorable_Code_Point}/gu, "");
}

function hasPossibleExternalSend(content: string): boolean {
  const remainingBody = content
    .split(/\r\n|\r|\n/)
    .map((line) => {
      const normalizedLine = line.normalize("NFKC");
      const denyRow = EXTERNAL_SEND_DENY_ROW.exec(normalizedLine);
      if (!denyRow) return normalizedLine;
      const reason = denyRow[1];
      if (
        reason &&
        reduceExternalSendText(reason).includes(EXTERNAL_SEND_TERM)
      ) {
        return normalizedLine;
      }
      return "";
    })
    .join("\n");
  return reduceExternalSendText(remainingBody).includes(EXTERNAL_SEND_TERM);
}

/**
 * The one place that decides whether a plan-N.md clears: approved by the
 * user, cleared by the spec's delegation, or blocked by its first unmet
 * condition. Callers check spec.md's own approval separately.
 */
export function classifyPlan(planPath: string, ctx: SpecContext): PlanClass {
  const diagnosis = evaluateDocument(planPath);
  let content = "";
  try {
    content = readFileSync(planPath, "utf-8");
  } catch {
    content = "";
  }
  const parentOk =
    ctx.specHash !== null && parentSpecMatches(content, ctx.specHash);
  const rows = documentConditionRows(diagnosis);
  const unmet = rows.find(([, condition]) => !condition.ok);
  if (!unmet) {
    return parentOk
      ? { kind: "approved" }
      : { kind: "blocked", blockedBy: "parent-spec-hash" };
  }
  // An approved plan whose marker points at another spec.md also fails its
  // ledger row (a plan-N.md approval is bound to the spec.md it was approved
  // against). Name the stale parent, the cause, rather than that row.
  if (
    diagnosis.exists &&
    !parentOk &&
    diagnosis.conditions.approvalStatus.ok &&
    rows.every(([name, condition]) => APPROVAL_ROWS.has(name) || condition.ok)
  ) {
    return { kind: "blocked", blockedBy: "parent-spec-hash" };
  }
  if (ctx.delegation === null || !diagnosis.exists) {
    return { kind: "blocked", blockedBy: unmet[0] };
  }
  try {
    if (hasPossibleExternalSend(content)) {
      return {
        kind: "blocked",
        blockedBy: `${unmet[0]} (delegation: ${EXTERNAL_SEND_DELEGATION_REASON})`,
      };
    }
  } catch {
    return {
      kind: "blocked",
      blockedBy: `${unmet[0]} (delegation: ${EXTERNAL_SEND_DELEGATION_REASON})`,
    };
  }
  const unmetReview = rows.find(
    ([name, condition]) => !APPROVAL_ROWS.has(name) && !condition.ok,
  );
  if (unmetReview) return { kind: "blocked", blockedBy: unmetReview[0] };
  if (!parentOk) return { kind: "blocked", blockedBy: "parent-spec-hash" };
  const verdict = planFilesWithinScope(
    content,
    ctx.specContent,
    ctx.delegation.projectRoot,
  );
  if (!verdict.ok) {
    return {
      kind: "blocked",
      blockedBy: `${unmet[0]} (delegation: ${verdict.reason})`,
    };
  }
  return {
    kind: "delegated",
    planHash: computeDocumentHash(content, SPEC_NORMALIZERS),
  };
}

/**
 * A document is "approved" when all six gate conditions `evaluateDocument`
 * computes are satisfied. Reusing it (rather than re-deriving the same five
 * checks a second time) keeps this predicate from silently disagreeing with
 * the deny-message diagnosis it shares a module with.
 */
export function isDocumentApproved(d: DocumentDiagnosis): boolean {
  return (
    d.exists &&
    d.conditions.planStatus.ok &&
    d.conditions.reviewStatus.ok &&
    d.conditions.approvalStatus.ok &&
    d.conditions.approvalRecord.ok &&
    d.conditions.markerVerdict.ok &&
    d.conditions.hashMatch.ok
  );
}

/**
 * Detect whether the workflow has crossed into implementation phase:
 * - Single-layer: plan.md fully approved (matching hash, verdict=pass).
 * - Two-layer: spec.md fully approved AND at least one plan-N.md fully
 *   approved with `parent-spec-hash` equal to the current spec.md hash.
 *
 * Both modes also require research.md: `evaluateTarget` denies every write
 * without it, so a gate that is closed for writes must read as closed here too
 * (the guard's interpreter-write check and the Bash tripwire key on this).
 *
 * Moved here from `document-workflow-guard.ts` (spec K1, plan-2 T4) so
 * `workflow-bash-sync.ts`'s tripwire can gate on the same definition the
 * guard's off-plan relaxation uses, without the two hooks drifting apart.
 */
export function isImplementationPhase(
  wfDir: string,
  wfPaths: ReturnType<typeof resolveWorkflowPaths>,
  twoLayer: boolean,
  projectRoot: string,
): boolean {
  return (
    implementationPhaseBasis(wfDir, wfPaths, twoLayer, projectRoot) !== "none"
  );
}

export type PhaseBasis = "none" | "approved" | "delegated-only";

/** What the implementation phase rests on: a plan the user approved, or only delegated ones. */
export function implementationPhaseBasis(
  wfDir: string,
  wfPaths: ReturnType<typeof resolveWorkflowPaths>,
  twoLayer: boolean,
  projectRoot: string,
  /** Pass the context already resolved for this decision so spec.md is read once. */
  ctx: SpecContext = resolveSpecContext(wfDir, projectRoot),
): PhaseBasis {
  if (!researchExists(wfPaths)) return "none";
  if (!twoLayer) {
    return isDocumentApproved(evaluateDocument(wfPaths.plan))
      ? "approved"
      : "none";
  }
  if (!isDocumentApproved(evaluateDocument(wfPaths.spec))) return "none";
  let delegated = false;
  for (const planPath of findPlanNumberedFiles(wfDir)) {
    const { kind } = classifyPlan(planPath, ctx);
    if (kind === "approved") return "approved";
    if (kind === "delegated") delegated = true;
  }
  return delegated ? "delegated-only" : "none";
}

export interface WorkflowState {
  mode?: string;
  approved?: boolean;
}

export function readWorkflowState(statePath: string): WorkflowState | null {
  if (!existsSync(statePath)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(statePath, "utf-8")) as WorkflowState;
  } catch {
    return null;
  }
}

/**
 * A workflow is active once workflow-state.json says so or plan.md /
 * research.md exists. session.ts keeps a local copy for its startup summary
 * (spec K5 of the overhaul); session.test.ts checks the two for drift.
 */
export function isWorkflowActive(
  wfPaths: ReturnType<typeof resolveWorkflowPaths>,
  state: WorkflowState | null,
): boolean {
  if (state?.mode === "document-workflow") {
    return true;
  }
  return existsSync(wfPaths.plan) || researchExists(wfPaths);
}

export type TargetEvaluation =
  | { kind: "inactive" }
  | { kind: "allow"; owner: string; basis: "approved" }
  | {
      kind: "allow";
      owner: string;
      /** Cleared by the spec's delegation, not by the user's approval of this plan. */
      basis: "delegated";
      planName: string;
      planHash: string;
      specHash: string;
    }
  | {
      kind: "no-plan-owner";
      implementationPhase: boolean;
      /** What the implementation phase rests on, so the caller can tell a delegated-only relaxation apart. */
      phaseBasis: PhaseBasis;
      /** The spec.md version this was decided against. */
      specHash: string;
      /** Whether the guard may let the write through with a warning. */
      relaxable: boolean;
      diagnosis: GateDiagnosis;
    }
  | { kind: "deny"; diagnosis: GateDiagnosis };

export interface TargetQuery {
  wfDir: string;
  /** Absolute path of the file being written. */
  target: string;
  /** The session's project root; `## Files` entries resolve against the target's checkout. */
  projectRoot: string;
  /** The target as the caller shows it in a diagnosis (raw tool input); defaults to `target`. */
  label?: string;
}

/**
 * The gate's decision for one write target, shared by the guard and
 * `workflow-cli status <path>` so the two cannot disagree on a gated
 * target (#209-2). The guard's shortcuts for workflow documents and paths
 * outside the project run before this (classifyExemption, T3).
 * - allow: single-layer plan.md approved, or a plan-N.md listing the
 *   target approved (or delegated) with parent-spec-hash equal to the
 *   current spec.md hash. One such plan is enough when several list it.
 * - no-plan-owner: two-layer, spec.md approved, no plan-N.md lists the
 *   target. The guard relaxes it to warn + off-plan log during
 *   implementation phase.
 * - deny: anything else (no research.md, a document not approved, hash
 *   drift, parent-spec-hash missing or stale).
 */
export function evaluateTarget(query: TargetQuery): TargetEvaluation {
  const wfPaths = resolveWorkflowPaths(query.wfDir);
  if (!isWorkflowActive(wfPaths, readWorkflowState(wfPaths.state))) {
    return { kind: "inactive" };
  }
  const deny = (): TargetEvaluation => ({
    kind: "deny",
    diagnosis: diagnoseGate(
      query.wfDir,
      query.label ?? query.target,
      query.projectRoot,
    ),
  });
  if (!researchExists(wfPaths)) {
    return deny();
  }
  if (!existsSync(wfPaths.spec)) {
    return isDocumentApproved(evaluateDocument(wfPaths.plan))
      ? { kind: "allow", owner: wfPaths.plan, basis: "approved" }
      : deny();
  }

  if (!isDocumentApproved(evaluateDocument(wfPaths.spec))) {
    return deny();
  }
  const ctx = resolveSpecContext(query.wfDir, query.projectRoot);
  if (ctx.specHash === null) {
    return deny();
  }

  // Any plan-N.md listing the target can let it through: one the user
  // approved first, else one delegated. A blocked plan does not veto the
  // others, so the result does not depend on the order of the files (q2 of
  // docs/formal/dw-gate/ledger.md).
  let delegatedOwner: { path: string; planHash: string } | undefined;
  let listed = false;
  for (const planPath of findPlanNumberedFiles(query.wfDir)) {
    let planContent: string;
    try {
      planContent = readFileSync(planPath, "utf-8");
    } catch {
      continue;
    }
    if (!listsTarget(planContent, query.target, query.projectRoot)) {
      continue;
    }
    listed = true;
    const planClass = classifyPlan(planPath, ctx);
    if (planClass.kind === "approved") {
      return { kind: "allow", owner: planPath, basis: "approved" };
    }
    if (planClass.kind === "blocked") continue;
    delegatedOwner ??= { path: planPath, planHash: planClass.planHash };
  }
  if (delegatedOwner !== undefined) {
    return {
      kind: "allow",
      owner: delegatedOwner.path,
      basis: "delegated",
      planName: basename(delegatedOwner.path),
      planHash: delegatedOwner.planHash,
      specHash: ctx.specHash,
    };
  }
  if (listed) return deny();

  const basis = implementationPhaseBasis(
    query.wfDir,
    wfPaths,
    true,
    query.projectRoot,
    ctx,
  );
  const relaxable =
    basis === "approved" ||
    (basis === "delegated-only" &&
      targetWithinScope(ctx.specContent, query.target, query.projectRoot));
  const diagnosis = diagnoseGate(
    query.wfDir,
    query.label ?? query.target,
    query.projectRoot,
  );
  if (basis === "delegated-only" && !relaxable) {
    diagnosis.note = `Only delegated plan-N.md files are in effect, and \`${sanitizeForDisplay(query.label ?? query.target)}\` is outside spec.md's ## Scope or under a protected path. List it in a plan-N.md and have the user approve that plan.`;
  }
  return {
    kind: "no-plan-owner",
    implementationPhase: basis !== "none",
    phaseBasis: basis,
    specHash: ctx.specHash,
    relaxable,
    diagnosis,
  };
}

export type Exemption = "workflow-document" | "outside-project";

/**
 * Targets the guard lets through before asking the gate: markdown under the
 * workflow dir is a workflow document, never implementation (it is
 * session-scoped scratch under .tmp/), and paths outside the project are not
 * this workflow's business. `target` is absolute and lexical, compared with
 * the lexical projectRoot / wfDir the hooks resolve.
 *
 * The predicate is stated as a property of the directory rather than as a
 * list of filenames because naming the artifacts individually (plan.md /
 * spec.md / research.md / lessons-learned.md -- including P12's out-of-lifecycle
 * writes per spec K7 / DI4 -- and plan-N.md) sent every other note the
 * workflow legitimately produces (handoff memos such as NEXT-SESSION.md, plan
 * drafts, split research notes) into the implementation gate, where an
 * unapproved plan denied them.
 *
 * Non-markdown inside the directory stays gated on purpose:
 * `plan-review.cache.json` and `off-plan-writes.log` are hook-managed state, and
 * a tool-driven write to them could forge a cached verdict or rewrite the audit
 * trail the off-plan relaxation depends on.
 */
export function classifyExemption(
  rawTarget: string,
  projectRoot: string,
  wfDir: string,
): Exemption | null {
  const normalized = resolve(rawTarget);
  const target = spellThroughSharedTmp(
    spellWorktreeTmp(normalized, projectRoot),
    projectRoot,
  );
  if (target.startsWith(`${wfDir}/`) && target.endsWith(".md")) {
    return "workflow-document";
  }
  if (!target.startsWith(`${projectRoot}/`) && target !== projectRoot) {
    const worktree = findLinkedWorktree(normalized, projectRoot);
    if (worktree.kind === "same-repo" || worktree.kind === "unverifiable")
      return null;
    return "outside-project";
  }
  return null;
}

/**
 * A path under the main worktree's `.tmp`, re-spelled through the linked
 * worktree's shared `.tmp` link (shared-tmp.ts). Without this, hook state in
 * the workflow dir written by its real path would count as outside the
 * project and skip the gate that keeps it from being forged. Any other path
 * is returned unchanged.
 */
function spellThroughSharedTmp(target: string, projectRoot: string): string {
  if (target.startsWith(`${projectRoot}/`) || target === projectRoot) {
    return target;
  }
  const shared = sharedTmpTarget(projectRoot);
  if (shared === null) return target;
  if (target !== shared && !target.startsWith(`${shared}/`)) return target;
  return join(projectRoot, SHARED_TMP_NAME, relative(shared, target));
}

/** One line (or the full diagnosis) for `workflow-cli status <path>`. */
export function formatTargetEvaluation(
  evaluation: TargetEvaluation,
  targetLabel: string,
  docLabel: string,
): string {
  switch (evaluation.kind) {
    case "inactive":
      return `Document workflow: inactive (no research.md or plan.md in the workflow dir); \`${targetLabel}\` is not gated.`;
    case "allow":
      return evaluation.basis === "delegated"
        ? `Document workflow gate: \`${targetLabel}\` is allowed by \`${basename(evaluation.owner)}\` through the spec's delegation (the user has not approved this plan itself).`
        : `Document workflow gate: \`${targetLabel}\` is allowed by \`${basename(evaluation.owner)}\`.`;
    case "no-plan-owner":
      if (evaluation.relaxable) {
        return `Document workflow gate: no plan-N.md lists \`${targetLabel}\`; a write is allowed with a warning and recorded in off-plan-writes.log (implementation phase).`;
      }
      return formatGateDiagnosis(evaluation.diagnosis, targetLabel, docLabel);
    case "deny":
      return formatGateDiagnosis(evaluation.diagnosis, targetLabel, docLabel);
  }
}

/** A document's conditions under the names and in the order a checklist shows them. */
function documentConditionRows(
  d: DocumentDiagnosis,
): [string, GateCondition][] {
  return [
    ["Plan Status", d.conditions.planStatus],
    ["Review Status", d.conditions.reviewStatus],
    ["Approval Status", d.conditions.approvalStatus],
    ["marker verdict", d.conditions.markerVerdict],
    ["hash match", d.conditions.hashMatch],
    ["approval", d.conditions.approvalRecord],
  ];
}

export interface PlanSummary {
  /** `plan-N.md`. */
  name: string;
  /** The first condition the plan does not meet; absent when it clears. */
  blockedBy?: string;
  /** Present when the plan clears by the spec's delegation rather than its own approval. */
  via?: "delegation";
}

/**
 * Each plan-N.md in number order with the first thing that keeps it from
 * allowing a write: one of its own conditions, or a parent-spec-hash that is
 * missing or not the current spec.md hash. spec.md's own conditions are not
 * part of this; `diagnoseGate` reports those.
 */
export function summarizePlans(
  wfDir: string,
  projectRoot?: string,
): PlanSummary[] {
  const ctx = resolveSpecContext(wfDir, projectRoot);
  const planNumber = (path: string) =>
    Number(/([0-9]+)\.md$/.exec(path)?.[1] ?? 0);
  return findPlanNumberedFiles(wfDir)
    .sort((a, b) => planNumber(a) - planNumber(b))
    .map((planPath): PlanSummary => {
      const name = basename(planPath);
      const planClass = classifyPlan(planPath, ctx);
      if (planClass.kind === "blocked") {
        return { name, blockedBy: planClass.blockedBy };
      }
      return planClass.kind === "delegated"
        ? { name, via: "delegation" }
        : { name };
    });
}

/**
 * The condition rows, `note:` and `Next:` lines of a diagnosis, with no verdict
 * on the gate. Callers that know the gate is closed put a blocked header on it
 * (`formatGateDiagnosis`); `status` without a target has no verdict to give and
 * uses a neutral header instead.
 */
export function formatGateChecklist(d: GateDiagnosis): string {
  const lines: string[] = [];
  const order: [string, GateCondition][] = [
    ["research.md", d.research],
    ...documentConditionRows(d.primary),
  ];
  for (const [name, cond] of order) {
    const mark = cond.ok ? "✓" : "✗";
    const detail = cond.ok
      ? ""
      : cond.foundLine
        ? ` (found: ${cond.foundLine}; expected: ${cond.expected})`
        : ` (missing; expected: ${cond.expected})`;
    lines.push(`  ${mark} ${name}${detail}`);
  }
  if (d.note) {
    lines.push(`  note: ${d.note}`);
  }
  lines.push(`Next: ${d.nextAction}`);
  return lines.join("\n");
}

/** Render a diagnosis of a closed gate as the multi-line text used in a deny reason / `status <path>`. */
export function formatGateDiagnosis(
  d: GateDiagnosis,
  targetLabel: string,
  docLabel?: string,
): string {
  const header = `Document workflow gate${d.twoLayer ? " (two-layer)" : ""}: \`${sanitizeForDisplay(targetLabel)}\` is blocked. Conditions on \`${sanitizeForDisplay(docLabel ?? d.primary.path)}\`:`;
  return `${header}\n${formatGateChecklist(d)}`;
}

export interface ApprovalReadiness {
  /** Every gate condition except the approval itself holds. */
  ready: boolean;
  /** Already approved at this exact version (Approval line and ledger agree). */
  alreadyApproved: boolean;
  /** The document's current hash, which an approval would record. */
  hash: string;
  /** The H1 of the same normalized text the hash covers; null when absent or unreadable. */
  title: string | null;
}

/**
 * Whether a human approval of `docName` (spec.md / plan.md / plan-N.md in
 * wfDir) would make it pass the gate: Plan Status, Review Status, marker
 * verdict and marker hash hold, and for plan-N.md the marker was stamped
 * against the current spec.md (spec K7).
 */
export function evaluateApprovalReadiness(
  wfDir: string,
  docName: string,
): ApprovalReadiness {
  const path = resolve(wfDir, docName);
  const d = evaluateDocument(path);
  let hash = "";
  let title: string | null = null;
  let parentOk = true;
  try {
    const content = readFileSync(path, "utf-8");
    hash = computeDocumentHash(content, SPEC_NORMALIZERS);
    title = extractDocumentTitle(applyNormalizers(content, SPEC_NORMALIZERS));
    if (PLAN_NUMBERED_FILENAME_REGEX.test(docName)) {
      const specHash = computeDocumentHash(
        readFileSync(resolve(wfDir, "spec.md"), "utf-8"),
        SPEC_NORMALIZERS,
      );
      parentOk = parentSpecMatches(content, specHash);
    }
  } catch {
    return { ready: false, alreadyApproved: false, hash, title: null };
  }
  const c = d.conditions;
  const ready =
    d.exists &&
    c.planStatus.ok &&
    c.reviewStatus.ok &&
    c.markerVerdict.ok &&
    c.hashMatch.ok &&
    parentOk;
  return {
    ready,
    alreadyApproved: c.approvalStatus.ok && c.approvalRecord.ok,
    hash,
    title,
  };
}

/**
 * The documents a bare `承認` could mean: ready for approval and not already
 * approved at their current version. plan.md is listed in two-layer mode
 * too if it exists; it is then just another document to approve. A document whose ledger entry was
 * written but whose Approval line was not rewritten is still listed, so
 * saying 承認 again completes it (spec K7).
 */
export function listApprovalCandidates(
  wfDir: string,
  projectRoot?: string,
): string[] {
  const names = ["spec.md", "plan.md"].filter((name) =>
    existsSync(resolve(wfDir, name)),
  );
  const planNumbered = findPlanNumberedFiles(wfDir).map((path) =>
    basename(path),
  );
  const ctx = resolveSpecContext(wfDir, projectRoot);
  return [...names, ...planNumbered].filter((name) => {
    const r = evaluateApprovalReadiness(wfDir, name);
    if (!r.ready || r.alreadyApproved) return false;
    return !(
      PLAN_NUMBERED_FILENAME_REGEX.test(name) &&
      classifyPlan(resolve(wfDir, name), ctx).kind === "delegated"
    );
  });
}
