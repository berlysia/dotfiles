// Two plan-N.md list the same target. Property: when one of them clears by
// the user's approval, the write is allowed, whatever the other one's state
// and whatever the plans' numbers.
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

const PAIRS = [
  ["plan-1.md", "plan-2.md"],
  ["plan-2.md", "plan-10.md"],
];

export function* domain() {
  for (const [first, second] of PAIRS)
    for (const approvedOne of [first, second])
      yield { plans: [first, second], approvedOne };
}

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
        variantLedger(name, plan, "ok", false, hashOf(spec)),
      );
    }
    return gateOutcome(c.wf, c.root, "src/a.ts") === "allow-approved";
  } finally {
    c.cleanup();
  }
}
