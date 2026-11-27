// Broken variant of plan-order: the approved plan's ledger line is for an
// older version of it, as if the gate let any approval line stand for the
// current text. Then no plan listing the target clears, the gate denies, and
// the property must turn red.
import {
  STALE,
  appendApproval,
  gateOutcome,
  hashOf,
  makeCheckout,
  variantLedger,
  variantText,
  writeDoc,
} from "./lib.mjs";
import { domain as baseDomain } from "./plan-order.mjs";

export const domain = baseDomain;

export function property(s) {
  const c = makeCheckout();
  try {
    writeDoc(c.wf, "research.md", "r\n");
    const spec = variantText({ title: "S", scope: ["src/"] }, "ok");
    writeDoc(c.wf, "spec.md", spec);
    appendApproval(c.wf, variantLedger("spec.md", spec, "ok"));
    for (const name of s.plans) {
      const parent = name === s.approvedOne ? hashOf(spec) : STALE;
      const plan = variantText(
        { title: name, files: ["src/a.ts"] },
        "ok",
        parent,
      );
      writeDoc(c.wf, name, plan);
      appendApproval(
        c.wf,
        variantLedger(name, plan, "ledger-stale", false, hashOf(spec)),
      );
    }
    return gateOutcome(c.wf, c.root, "src/a.ts") === "allow-approved";
  } finally {
    c.cleanup();
  }
}
