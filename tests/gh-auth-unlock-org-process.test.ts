import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import {
  setup,
  hasTools,
  unlock,
  getToken,
  loadToken,
  opCalls,
  FAKE_ACCOUNTS,
  itemCalls,
  events,
  handedOver,
  startAgentDirectly,
  ACCESS_OLD,
  ACCESS_NEW,
  held,
  MIN,
  shareSrc,
  bunPath,
  terminal,
  startUnlock,
  processGroup,
  assertNoSecrets,
  type Ctx,
  type Result,
} from "./gh-auth-unlock-org-fixture.ts";
for (const failure of ["none"]) {
  describe(
    `darwin org ${failure}: verifies the loaded job`,
    { skip: !hasTools },
    () => {
      let ctx: Ctx;
      const cleanups: (() => void)[] = [];
      before(async () => {
        ctx = await setup(
          { after: (fn) => cleanups.push(fn) },
          {
            servicePlatform: "darwin",
            launchdFailure: failure,
          },
        );
        writeFakeBin(
          path.join(ctx.root, "bin/op"),
          `#!/bin/sh
case "$1" in
  --version|whoami) exit 0 ;;
  account) printf '%s' '${FAKE_ACCOUNTS}' ;;
  item) [ "$2" = get ] && cat "$FAKE_STATE/items/$3.json" ;;
  *) exit 64 ;;
esac
`,
        );
      });
      after(() => {
        for (const cleanup of cleanups.reverse()) cleanup();
      });
      it("hands over tokens only after a successful cap check", async () => {
        const result = await unlock(
          ctx,
          failure === "none" ? { PROCESS_TEST: "1" } : {},
        );
        assert.equal(
          result.status,
          failure === "none" ? 0 : failure === "restart" ? 13 : 3,
          result.out,
        );
        assert.equal(
          fs.existsSync(path.join(ctx.state, "agent.pid")),
          failure === "none",
        );
        if (failure === "none") {
          const held = await getToken("org", ctx.sock);
          assert.equal(held.kind === "token" && held.token, ACCESS_OLD);
        } else if (failure !== "restart")
          assert.match(result.out, /launchctl print/);
        assert.match(
          fs.readFileSync(path.join(ctx.state, "launchctl.log"), "utf8"),
          /kickstart -k gui\/\d+\/com\.berlysia\.gh-auth\.org-agent/,
        );
      });
    },
  );
}

it("restarts the agent before loading it", async (t) => {
  // The stale agent has taken its one load (with an expired org token), so
  // loading it instead of a restarted one would be refused.
  const ctx = await setup(t, { accessMs: 461 * MIN });
  const stalePid = await startAgentDirectly(ctx);
  const past = "2000-01-01T00:00:00.000Z";
  const loaded = await loadToken(
    "org",
    { token: "stale", expiresAt: past },
    ctx.sock,
  );
  assert.deepEqual(loaded, { ok: true });
  const r = await unlock(ctx, { PROCESS_TEST: "1" });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(events(ctx), ["restart gh-org-agent.service"]);
  assert.throws(() => process.kill(stalePid, 0), "the stale agent is gone");
  const { org } = await handedOver(ctx);
  assert.equal(org.kind === "token" && org.token, ACCESS_OLD);
});

it("renews an agent that still holds a valid token", async (t) => {
  const ctx = await setup(t, { accessMs: 459 * MIN });
  const oldPid = await startAgentDirectly(ctx);
  assert.deepEqual(await loadToken("org", held(ACCESS_OLD), ctx.sock), {
    ok: true,
  });
  const r = await unlock(ctx, { PROCESS_TEST: "1" });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(events(ctx), ["restart gh-org-agent.service"]);
  assert.throws(() => process.kill(oldPid, 0), "the old agent is gone");
  const { org } = await handedOver(ctx);
  assert.equal(org.kind === "token" && org.token, ACCESS_NEW);
});

it("SIGTERM after the refresh and before the read-back keeps the marker", async (t) => {
  const ctx = await setup(t, { accessMs: 459 * MIN });
  const { done } = startUnlock(ctx, { FAKE_OP_EDIT_SLEEP_MS: "30000" });
  const flag = path.join(ctx.state, "edit-started");
  for (const deadline = Date.now() + 10_000; !fs.existsSync(flag);) {
    assert.ok(Date.now() < deadline, "op item edit never started");
    await new Promise((r) => setTimeout(r, 20));
  }
  // The stalled op's parent is the unlock process; signal its whole
  // process group, as ^C or a closing terminal would.
  const unlockPid = Number(fs.readFileSync(flag, "utf8"));
  const pgid = processGroup(unlockPid);
  assert.ok(
    pgid > 1 && pgid !== processGroup(process.pid),
    "not our own group",
  );
  process.kill(-pgid, "SIGTERM");
  const r = await done;
  assertNoSecrets(ctx, r.out);
  assert.notEqual(r.status, 0, r.out);
  assert.equal(ctx.gh.hits(), 1);
  assert.ok(fs.existsSync(ctx.marker), "the marker must survive the kill");
  assert.equal((await handedOver(ctx)).org.kind, "stopped");
  assert.deepEqual(events(ctx), []);
});

it("two at once: the second waits for the lock, then renews", async (t) => {
  const ctx = await setup(t, { accessMs: 461 * MIN });
  const waitFor = async (ready: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!ready()) {
      assert.ok(Date.now() < deadline, "lock barrier was not reached");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  };
  const first = startUnlock(ctx, { FAKE_OP_GET_HOLD: "1" }).done;
  let second: Promise<Result> | undefined;
  try {
    await waitFor(() => fs.existsSync(path.join(ctx.state, "get-started")));
    second = startUnlock(ctx).done;
    await waitFor(
      () =>
        fs
          .readFileSync(path.join(ctx.state, "flock-enter"), "utf8")
          .trim()
          .split("\n").length === 2,
    );
  } finally {
    fs.writeFileSync(path.join(ctx.state, "get-release"), "");
  }
  assert.ok(second, "the second unlock was started");
  const results = await Promise.all([first, second]);
  for (const r of results) assertNoSecrets(ctx, r.out);
  assert.deepEqual(
    results.map((r) => r.status),
    [0, 0],
    results.map((r) => r.out).join("\n---\n"),
  );
  assert.deepEqual(events(ctx), [
    "restart gh-org-agent.service",
    "restart gh-org-agent.service",
  ]);
  assert.equal(itemCalls(ctx, "get", "oauthItem").length, 2);
});

it("started without the wrapper's ulimit it refuses with 8", async (t) => {
  const hard = spawnSync("bash", ["-c", "ulimit -Hc"], {
    encoding: "utf8",
  }).stdout.trim();
  if (hard === "0") return t.skip("the hard core limit is already 0");
  const ctx = await setup(t, { accessMs: 459 * MIN });
  const r = spawnSync(
    ...terminal(
      `ulimit -c unlimited 2>/dev/null || ulimit -c 1; exec ${bunPath} run ${path.join(shareSrc, "unlock-org.ts")}`,
    ),
    { env: ctx.env, encoding: "utf8", timeout: 20_000 },
  );
  assert.equal(r.status, 8, `${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /core dumps are not disabled/);
  assert.deepEqual(opCalls(ctx), []);
  assert.equal(ctx.gh.hits(), 0);
});
