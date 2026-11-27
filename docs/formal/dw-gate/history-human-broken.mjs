// Broken variant of history-human: the agent can also append to approvals.log,
// which DW-13 refuses in the real guard.
import { ACTIONS } from "./history-lib.mjs";
import { makeModel } from "./history-human.mjs";

const model = makeModel([...Object.keys(ACTIONS), "forgeLedger"]);
export const domain = model.domain;
export const property = model.property;
