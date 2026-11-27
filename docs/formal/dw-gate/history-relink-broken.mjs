// Broken variant of history-relink: the agent can also rebind plan-1.md's
// ledger line to the current spec.md. The result is what a gate that ignores
// the line's `spec` would allow, so the q1 witness reappears.
import { ACTIONS } from "./history-lib.mjs";
import { makeModel } from "./history-relink.mjs";

const model = makeModel([...Object.keys(ACTIONS), "rebindLedgerSpec"]);
export const domain = model.domain;
export const property = model.property;
