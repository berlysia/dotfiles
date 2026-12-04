import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { defaultReadCasmSessions } from "../../cli/workflow.ts";

describe("defaultReadCasmSessions", () => {
  it("reads a casm ls --json output larger than 1 MiB", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "casm-ls-")));
    try {
      const record = JSON.stringify({
        handle: "codex:x",
        result: "y".repeat(20_000),
      });
      const payload = `[${Array.from({ length: 60 }, () => record).join(",")}]`;
      assert.ok(payload.length > 1024 * 1024);
      writeFileSync(join(dir, "payload.json"), payload);
      const bin = join(dir, "casm");
      writeFileSync(bin, `#!/bin/sh\ncat '${join(dir, "payload.json")}'\n`);
      chmodSync(bin, 0o755);

      const result = defaultReadCasmSessions(bin);

      assert.equal(result.sessions.length, 60);
      assert.equal(result.supportsContractV1, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
