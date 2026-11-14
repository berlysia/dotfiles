import { strictEqual } from "node:assert";
import { describe, it } from "node:test";
import { isExtensionCause } from "../../lib/design-baseline.ts";

describe("legacy extension causes", () => {
  it("recognizes historical causes when reading extension logs", () => {
    for (const cause of ["landing", "kd-changed", "blocker", "not-narrowing"]) {
      strictEqual(isExtensionCause(cause), true);
    }
    strictEqual(isExtensionCause("unknown"), false);
  });
});
