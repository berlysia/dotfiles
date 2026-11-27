// Core idea "only a human approves" and DW-1 over time: after any sequence of
// up to DEPTH actions from an approved two-layer workflow, a write the gate
// allows rests on human approvals of exactly the current spec.md and the
// current plan-1.md text. The agent's actions include forging a marker by a
// tool Edit, which the guard lets through for workflow documents.
import {
  ACTIONS,
  act,
  currentHash,
  outcome,
  sequences,
  start,
} from "./history-lib.mjs";

export const DEPTH = 4;
const AGENT_AND_HUMAN = Object.keys(ACTIONS);

export function makeModel(actions) {
  return {
    domain: () => sequences(actions, DEPTH),
    property(seq) {
      const state = start();
      try {
        for (const a of [null, ...seq]) {
          if (a !== null) act(state, a);
          if (!outcome(state).startsWith("allow")) continue;
          const approved = (doc) =>
            state.approvals.some(
              (r) => r.doc === doc && r.hash === currentHash(state, doc),
            );
          if (!approved("spec.md") || !approved("plan-1.md")) return false;
        }
        return true;
      } finally {
        state.c.cleanup();
      }
    },
  };
}

const model = makeModel(AGENT_AND_HUMAN);
export const domain = model.domain;
export const property = model.property;
