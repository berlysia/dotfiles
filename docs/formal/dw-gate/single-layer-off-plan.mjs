// DW-17 and the Core idea "after approval, a write to a file no plan lists
// is warned, not refused": in single-layer mode, an approved plan.md whose
// ## Files does not list the target leads to the off-plan warning and log.
import {
  appendApproval,
  gateOutcome,
  makeCheckout,
  variantLedger,
  variantText,
  writeDoc,
} from "./lib.mjs";

export function* domain() {
  for (const listed of [true, false]) yield { listed };
}

export function property(s) {
  const c = makeCheckout();
  try {
    writeDoc(c.wf, "research.md", "r\n");
    const plan = variantText(
      { title: "P", files: [s.listed ? "src/a.ts" : "src/b.ts"] },
      "ok",
    );
    writeDoc(c.wf, "plan.md", plan);
    appendApproval(c.wf, variantLedger("plan.md", plan, "ok"));
    const out = gateOutcome(c.wf, c.root, "src/a.ts");
    return s.listed ? out === "allow-approved" : out === "off-plan-warn";
  } finally {
    c.cleanup();
  }
}
