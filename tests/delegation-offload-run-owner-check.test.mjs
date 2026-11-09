import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import {
  REASON_LINE,
  withOffloadWorld,
} from "./lib/delegation-offload-world.mjs";

test("runOffload: private-ok with the owner's own repository launches and asks gh in the launch directory", async () => {
  await withOffloadWorld(async (w) => {
    const model = "opencode-go/kimi-k2.7-code";
    w.writeRecord([model]);
    const result = await w.run({ exposure: "private-ok", model });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(REASON_LINE.test(result.stderr), false);
    assert.deepEqual(
      w.ghCalls().map((c) => c.split(" ")[0]),
      ["api", "repo"],
    );
  });
});

test("runOffload: private-ok refuses an organization, a failing gh and a missing origin as unverifiable", async () => {
  const cases = [
    (w) =>
      w.writeGh({
        view: '{"owner":{"login":"berlysia"},"isInOrganization":true}',
      }),
    (w) => w.writeGh({ view: null }),
    (w) => w.writeGh({ view: '{"owner":{"login":"berlysia"}}' }),
    (w) => {
      w.origin = null;
    },
  ];
  for (const setup of cases) {
    await withOffloadWorld(async (w) => {
      const model = "opencode-go/kimi-k2.7-code";
      w.writeRecord([model]);
      setup(w);
      const result = await w.run({ exposure: "private-ok", model });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /^reason=owner-unverifiable$/m);
      assert.equal(w.logResults().at(-1).result, "owner");
      assert.equal(existsSync(w.marker), false);
    });
  }
});
