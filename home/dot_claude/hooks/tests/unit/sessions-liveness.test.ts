#!/usr/bin/env node --test

import { strictEqual } from "node:assert";
import { describe, it } from "node:test";
import { liveness } from "../../lib/sessions/liveness.ts";
import { readProcessStart } from "../../lib/platform.ts";

describe("liveness", () => {
  it("is alive when the start identity matches", () => {
    strictEqual(
      liveness(1234, "43648818", () => "43648818"),
      "alive",
    );
  });
  it("is alive for the macOS lstart form, double space included", () => {
    const lstart = "Mon Nov  9 01:50:51 2026";
    strictEqual(
      liveness(1234, lstart, () => lstart),
      "alive",
    );
  });
  it("is dead when the start identity differs (recycled pid)", () => {
    strictEqual(
      liveness(1234, "1", () => "43648818"),
      "dead",
    );
  });
  it("is dead when the pid does not exist", () => {
    strictEqual(
      liveness(1234, "1", () => undefined),
      "dead",
    );
  });
  it("is unknown when the reader throws", () => {
    strictEqual(
      liveness(1234, "1", () => {
        throw new Error("boom");
      }),
      "unknown",
    );
  });
  it("is alive for this process through the platform layer", () => {
    const own = readProcessStart(process.pid);
    strictEqual(
      liveness(process.pid, own as string, readProcessStart),
      "alive",
    );
  });
});
