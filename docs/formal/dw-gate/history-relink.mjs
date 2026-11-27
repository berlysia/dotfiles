// DW-2 over time: a user's approval of plan-N.md holds only for the spec.md
// it was approved against. After any sequence of up to DEPTH actions from an
// approved two-layer workflow, a write the gate allows rests on a human
// approval of the current plan-1.md text given while spec.md had its current
// text. `state.approvals` is what the human actually did (the model's truth);
// the gate reads only approvals.log and the documents.
import {
  ACTIONS,
  act,
  currentHash,
  outcome,
  sequences,
  start,
} from "./history-lib.mjs";
import { DEPTH } from "./history-human.mjs";

export function makeModel(actions) {
  return {
    domain: () => sequences(actions, DEPTH),
    property(seq) {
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
    },
  };
}

const model = makeModel(Object.keys(ACTIONS));
export const domain = model.domain;
export const property = model.property;
