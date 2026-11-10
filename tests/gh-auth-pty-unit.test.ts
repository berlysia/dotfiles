import assert from "node:assert/strict";
import { test } from "node:test";
import { ptyUnlock } from "../home/dot_local/share/gh-auth/lib/pty-unlock.ts";

test("unsafe executable paths are rejected before starting a process", async () => {
  for (const ghtknPath of [
    "/tmp/gh tkn",
    "/tmp/ghtkn;false",
    "/tmp/$(false)",
    "/tmp/ghtkn'",
  ]) {
    assert.deepEqual(await ptyUnlock({ ghtknPath, passphrase: "unused" }), {
      kind: "cannot-start",
    });
  }
});
