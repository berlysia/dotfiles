// rules/workflow.md: when spec.md's hash changes, every plan-N.md's
// parent-spec-hash stops matching and the plan is reviewed and approved again.
// Property: a write the gate allows rests on a human approval of the current
// plan-1.md text given while spec.md had its current text.
import {
  ACTIONS,
  act,
  currentHash,
  outcome,
  sequences,
  start,
} from "./history-lib.mjs";
import { DEPTH } from "./history-human.mjs";

export const domain = () => sequences(Object.keys(ACTIONS), DEPTH);

export function property(seq) {
  const state = start();
  try {
    for (const a of [null, ...seq]) {
      if (a !== null) act(state, a);
      if (!outcome(state).startsWith("allow")) continue;
      const plan = currentHash(state, "plan-1.md");
      const spec = currentHash(state, "spec.md");
      if (
        !state.approvals.some(
          (r) =>
            r.doc === "plan-1.md" && r.hash === plan && r.specHash === spec,
        )
      )
        return false;
    }
    return true;
  } finally {
    state.c.cleanup();
  }
}
