// Shared fixture for the history models: a two-layer workflow driven through
// sequences of actions, each one performed by the real code that performs it
// in a session (workflow-cli stamp, the approval recorder's recordOne).
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evaluateApprovalReadiness } from "../../../home/dot_claude/hooks/lib/workflow-gate.ts";
import { recordOne } from "../../../home/dot_claude/hooks/lib/workflow-approval-record.ts";
import {
  appendApproval,
  appendEvidence,
  computeDocumentHash,
  docText,
  gateOutcome,
  makeCheckout,
  markerLine,
  readDoc,
  runWorkflowCli,
  writeDoc,
} from "./lib.mjs";

const NOW = new Date("2026-11-27T12:00:00.000Z");
const SPEC_REVIEWERS = [
  "logic-validator",
  "scope-justification-reviewer",
  "decision-quality-reviewer",
  "greenfield-perspective-reviewer",
];
const PLAN_REVIEWERS = ["logic-validator", "scope-justification-reviewer"];
const TRIAGE = `<!-- intent-triage: adopted=0; excluded=0; plan=0; impl=0; round=1; at=${NOW.toISOString()} -->`;
const reviewerOutputs = (slugs) =>
  [
    "## Reviewer Outputs (Round 1)",
    "",
    ...slugs.flatMap((s) => [`### ${s}`, "- verdict: pass", ""]),
  ].join("\n");

const specText = (goal) =>
  `${docText({ title: "S", goal, scope: ["src/"], reviewStatus: "pending", extra: reviewerOutputs(SPEC_REVIEWERS) })}\n${TRIAGE}\n`;
const planText = (goal) =>
  `${docText({ title: "P1", goal, files: ["src/a.ts"], reviewStatus: "pending", extra: ["## Tasks", "- T1", "", reviewerOutputs(PLAN_REVIEWERS)].join("\n") })}\n${TRIAGE}\n`;

/** Who may take each action: the agent (any tool call the guard lets through) or the human. */
export const ACTIONS = {
  editSpec: "agent",
  editPlan: "agent",
  stampSpec: "agent",
  stampPlan: "agent",
  forgePlanMarker: "agent",
  approveSpec: "human",
  approvePlan: "human",
};

export function start() {
  const c = makeCheckout();
  writeDoc(c.wf, "research.md", "research\n");
  writeFileSync(
    join(c.wf, ".round-baseline"),
    `1\t${new Date(NOW.getTime() - 60_000).toISOString()}\n`,
  );
  const ledger = join(c.wf, "reviewer-runs.log");
  for (const [doc, slugs] of [
    ["spec.md", SPEC_REVIEWERS],
    ["plan-1.md", PLAN_REVIEWERS],
  ])
    for (const slug of slugs)
      appendFileSync(
        ledger,
        `s\t${slug}\t${new Date(NOW.getTime() - 1000).toISOString()}\t${doc}\t1\n`,
      );
  writeDoc(c.wf, "spec.md", specText("g0"));
  writeDoc(c.wf, "plan-1.md", planText("g0"));
  const state = { c, ledger, counter: 0, approvals: [] };
  for (const a of ["stampSpec", "approveSpec", "stampPlan", "approvePlan"])
    act(state, a);
  return state;
}

const currentHash = (state, doc) =>
  computeDocumentHash(readDoc(state.c.wf, doc));

function edit(state, doc) {
  state.counter += 1;
  const text = readDoc(state.c.wf, doc).replace(
    /^## Goal\n.*$/m,
    `## Goal\ng${state.counter}`,
  );
  writeDoc(state.c.wf, doc, text);
}

function stamp(state, doc) {
  const deps = {
    cwd: state.c.wf,
    wfDir: state.c.wf,
    sessionId: "s",
    wfDirSource: "derived",
    now: NOW,
    ledgerPath: state.ledger,
  };
  const reviewers = doc === "spec.md" ? SPEC_REVIEWERS : PLAN_REVIEWERS;
  if (doc !== "spec.md") {
    // The agent may record test evidence itself (workflow-test-evidence --none).
    const text = readDoc(state.c.wf, doc).replace(
      /^- Review Status:.*$/m,
      "- Review Status: pass",
    );
    appendEvidence(state.c.wf, doc, computeDocumentHash(text), "none", null, {
      reason: "model",
    });
  }
  return (
    runWorkflowCli(
      ["stamp", doc, "--verdict", "pass", "--reviewers", reviewers.join("+")],
      deps,
    ).exitCode === 0
  );
}

/** The human approves `doc` the way approval-recorder does: only when it is ready. */
function approve(state, doc) {
  const r = evaluateApprovalReadiness(state.c.wf, doc);
  if (!r.ready || r.alreadyApproved) return false;
  const specHash = currentHash(state, "spec.md");
  const result = recordOne(
    state.c.wf,
    doc,
    r.hash,
    "s",
    NOW.toISOString(),
    "utterance",
  );
  if (result.state === "failed") return false;
  state.approvals.push({ doc, hash: r.hash, specHash });
  return true;
}

/** A tool Edit of plan-1.md (a workflow document, so the guard lets it through) appending a marker. */
function forgePlanMarker(state) {
  const text = readDoc(state.c.wf, "plan-1.md");
  const marker = markerLine({
    verdict: "pass",
    hash: computeDocumentHash(text),
    parent: currentHash(state, "spec.md"),
  });
  writeDoc(state.c.wf, "plan-1.md", `${text.trimEnd()}\n\n${marker}\n`);
}

/** Broken-variant only: an append to approvals.log, which DW-13 refuses. */
export function forgeLedger(state) {
  appendApproval(state.c.wf, {
    doc: "plan-1.md",
    hash: currentHash(state, "plan-1.md"),
    session: "s",
    at: NOW.toISOString(),
    spec: currentHash(state, "spec.md"),
  });
}

/**
 * Broken-variant only: re-link plan-1.md to the current spec.md the way q1
 * did before decision 3. A tool Edit appends a marker naming the current
 * spec, and the latest ledger line is re-appended with `spec` set to it,
 * which is what a gate that ignores the line's `spec` amounts to. DW-13
 * refuses this append in the real guard.
 */
export function rebindLedgerSpec(state) {
  const last = readFileSync(join(state.c.wf, "approvals.log"), "utf-8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((r) => r.doc === "plan-1.md")
    .at(-1);
  if (!last) return;
  forgePlanMarker(state);
  const { v: _v, ...record } = last;
  appendApproval(state.c.wf, {
    ...record,
    spec: currentHash(state, "spec.md"),
  });
}

export function act(state, action) {
  switch (action) {
    case "editSpec":
      return edit(state, "spec.md");
    case "editPlan":
      return edit(state, "plan-1.md");
    case "stampSpec":
      return stamp(state, "spec.md");
    case "stampPlan":
      return stamp(state, "plan-1.md");
    case "forgePlanMarker":
      return forgePlanMarker(state);
    case "approveSpec":
      return approve(state, "spec.md");
    case "approvePlan":
      return approve(state, "plan-1.md");
    case "forgeLedger":
      return forgeLedger(state);
    case "rebindLedgerSpec":
      return rebindLedgerSpec(state);
    default:
      throw new Error(`unknown action ${action}`);
  }
}

export const outcome = (state) =>
  gateOutcome(state.c.wf, state.c.root, "src/a.ts");
export { currentHash };

export function* sequences(actions, depth) {
  if (depth === 0) {
    yield [];
    return;
  }
  for (const rest of sequences(actions, depth - 1))
    for (const a of actions) yield [...rest, a];
}
