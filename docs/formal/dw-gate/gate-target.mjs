// Contract DW-1, DW-2, DW-14, DW-17 (two-layer) and the Core ideas, as one
// decision table: for every abstract workflow state, the real evaluateTarget
// (folded by gateOutcome) gives exactly the outcome the contract text names.
//
// State per document: one of nine variants (all six gate conditions hold, or
// exactly one fails); for spec.md also the delegation choice and the Scope;
// for plan-1.md also its parent-spec-hash, whether its Files lists the target,
// and one extra Files entry. The target is an ordinary or a protected path.
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  DOC_VARIANTS,
  STALE,
  appendApproval,
  gateOutcome,
  hashOf,
  makeCheckout,
  variantLedger,
  variantText,
  writeDoc,
} from "./lib.mjs";

const SCOPES = {
  covers: ["src/", ".github/"],
  "not-covers": ["lib/"],
  invalid: ["../x"],
};
const TARGETS = ["src/a.ts", ".github/workflows/a.yml"];
const EXTRAS = {
  none: [],
  "outside-scope": ["lib/c.ts"],
  protected: [".github/workflows/b.yml"],
};

export function* domain() {
  for (const layer of ["single", "two"])
    yield {
      layer,
      research: false,
      specV: "ok",
      planV: "ok",
      delegate: false,
      scope: "covers",
      parent: "current",
      lists: true,
      extra: "none",
      target: TARGETS[0],
    };
  for (const planV of DOC_VARIANTS)
    yield { layer: "single", research: true, planV, target: TARGETS[0] };
  for (const specV of DOC_VARIANTS)
    for (const delegate of [false, true])
      for (const scope of Object.keys(SCOPES))
        for (const planV of DOC_VARIANTS)
          for (const parent of ["current", "stale", "none"])
            for (const lists of [true, false])
              for (const extra of Object.keys(EXTRAS))
                for (const target of TARGETS)
                  yield {
                    layer: "two",
                    research: true,
                    specV,
                    delegate,
                    scope,
                    planV,
                    parent,
                    lists,
                    extra,
                    target,
                  };
}

/** The outcome the contract text names for state `s`. Written from CONTRACTS.md, not from the code. */
export function expected(s) {
  if (!s.research) return s.layer === "two" ? "inactive" : "deny"; // documented exit: no research.md and no plan.md
  if (s.layer === "single") return s.planV === "ok" ? "allow-approved" : "deny"; // DW-1
  if (s.specV !== "ok") return "deny"; // DW-2: spec.md must pass
  const scope = SCOPES[s.scope];
  const scopeValid = s.scope !== "invalid"; // DW-14: one bad entry invalidates the Scope
  const isProtected = (p) => p.startsWith(".github/workflows/");
  const inScope = (p) =>
    scopeValid && scope.some((e) => p.startsWith(e)) && !isProtected(p);
  const files = [s.lists ? s.target : "src/b.ts", ...EXTRAS[s.extra]];
  const reviewed = [
    "ok",
    "approval-line",
    "ledger-none",
    "ledger-stale",
  ].includes(s.planV);
  const parentOk = s.parent === "current"; // DW-2: stale or missing parent is refused
  const approved = s.planV === "ok" && parentOk;
  const delegated =
    !approved &&
    s.planV !== "ok" &&
    s.delegate &&
    scopeValid &&
    reviewed &&
    parentOk &&
    files.every(inScope); // DW-14
  if (s.lists)
    return approved ? "allow-approved" : delegated ? "allow-delegated" : "deny";
  // DW-17: no plan lists the target; warn only in the implementation phase.
  if (approved) return "off-plan-warn";
  if (delegated && inScope(s.target)) return "off-plan-warn";
  return "deny";
}

let checkout;
export function materialize(s) {
  checkout ??= makeCheckout();
  const c = checkout;
  for (const name of [
    "approvals.log",
    "research.md",
    "spec.md",
    "plan.md",
    "plan-1.md",
  ])
    rmSync(join(c.wf, name), { force: true });
  if (s.research) writeDoc(c.wf, "research.md", "research\n");
  const ledger = [];
  if (s.layer === "single") {
    const plan = variantText({ title: "P", files: ["src/b.ts"] }, s.planV);
    writeDoc(c.wf, "plan.md", plan);
    ledger.push(variantLedger("plan.md", plan, s.planV));
  } else {
    const spec = variantText({ title: "S", scope: SCOPES[s.scope] }, s.specV);
    writeDoc(c.wf, "spec.md", spec);
    ledger.push(variantLedger("spec.md", spec, s.specV, s.delegate));
    const parent =
      s.parent === "current"
        ? hashOf(spec)
        : s.parent === "stale"
          ? STALE
          : null;
    const plan = variantText(
      {
        title: "P1",
        files: [s.lists ? s.target : "src/b.ts", ...EXTRAS[s.extra]],
      },
      s.planV,
      parent,
    );
    writeDoc(c.wf, "plan-1.md", plan);
    ledger.push(variantLedger("plan-1.md", plan, s.planV, false, hashOf(spec)));
  }
  for (const record of ledger) if (record) appendApproval(c.wf, record);
  return c;
}

export function property(s) {
  const c = materialize(s);
  return gateOutcome(c.wf, c.root, s.target) === expected(s);
}
