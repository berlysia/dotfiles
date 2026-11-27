// Broken variant of gate-target: a gate that never looks at parent-spec-hash
// (DW-2). It is the real gate run on a copy of the state whose plan-1.md
// always carries the current spec hash, judged against the true state.
import { gateOutcome } from "./lib.mjs";
import { domain as baseDomain, expected, materialize } from "./gate-target.mjs";

export const domain = baseDomain;

export function property(s) {
  const c = materialize({ ...s, parent: "current" });
  return gateOutcome(c.wf, c.root, s.target) === expected(s);
}
