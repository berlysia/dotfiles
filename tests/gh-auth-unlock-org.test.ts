import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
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
  storedOAuth,
  handedOver,
  startAgentDirectly,
  writeMarker,
  held,
  MARKER_EVENT,
  ACCESS_OLD,
  ACCESS_NEW,
  REFRESH_OLD,
  REFRESH_NEW,
  MIN,
  waitForAgent,
  type Ctx,
} from "./gh-auth-unlock-org-fixture.ts";
for (const failure of [
  "restart",
  "print",
  "kind",
  "bun",
  "supervisor",
  "short",
  "missing",
  "truncated",
]) {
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

describe(
  "keys gh unlock org",
  {
    concurrency: 1,
    skip: !hasTools && "needs script and perl",
  },
  () => {
    // 460 min = agentLifetimeMinutes 450 + the 10-minute margin.
    it("access with 7h41m left is not refreshed and is handed over", async (t) => {
      const ctx = await setup(t, { accessMs: 461 * MIN });
      const r = await unlock(ctx);
      assert.equal(r.status, 0, r.out);
      assert.equal(ctx.gh.hits(), 0);
      assert.equal(itemCalls(ctx, "edit", "oauthItem").length, 0);
      assert.equal(storedOAuth(ctx).access_token, ACCESS_OLD);
      assert.ok(!fs.existsSync(ctx.marker));
      assert.match(r.out, /the org agent holds the tokens/);
      const { org, pat } = await handedOver(ctx);
      assert.equal(org.kind === "token" && org.token, ACCESS_OLD);
      assert.equal(pat.kind, "stopped");
      assert.equal(itemCalls(ctx, "get", "patItem").length, 0);
      assert.deepEqual(events(ctx), ["restart gh-org-agent.service"]);
    });

    // The check runs after bun, op and the fake systemctl have started, so the
    // remaining time is a little less than what was set. 20 s over the line
    // absorbs that on a loaded machine and keeps the case on the no-refresh
    // side; the case below, 1 min under the line, can only move further under.
    it("reports the unit start time plus its 450-minute lifetime in local time", async (t) => {
      const ctx = await setup(t, { accessMs: 461 * MIN });
      const r = await unlock(ctx, { TZ: "Asia/Tokyo" });
      assert.equal(r.status, 0, r.out);
      assert.match(
        r.out,
        /the org agent holds the tokens until it stops \(450 min, until 2026-11-07 06:00 JST\)/,
      );
    });

    it("omits the stop time when systemctl cannot read it and still exits 0", async (t) => {
      const ctx = await setup(t, {
        accessMs: 461 * MIN,
        stopTimeFailure: true,
      });
      const r = await unlock(ctx, { TZ: "Asia/Tokyo" });
      assert.equal(r.status, 0, r.out);
      assert.match(
        r.out,
        /the org agent holds the tokens until it stops \(450 min\)/,
      );
      assert.doesNotMatch(
        r.out,
        /the org agent holds the tokens until it stops \(450 min, until /,
      );
    });

    it("access at the 7h40m line (plus 20 s of slack) is not refreshed", async (t) => {
      const ctx = await setup(t, { accessMs: 460 * MIN + 20_000 });
      const r = await unlock(ctx);
      assert.equal(r.status, 0, r.out);
      assert.equal(ctx.gh.hits(), 0);
      assert.equal(itemCalls(ctx, "edit", "oauthItem").length, 0);
      assert.equal((await handedOver(ctx)).org.kind, "token");
    });

    it("access with 7h39m left is refreshed, stored, read back and handed over", async (t) => {
      const ctx = await setup(t, { accessMs: 459 * MIN });
      const r = await unlock(ctx);
      assert.equal(r.status, 0, r.out);
      assert.equal(ctx.gh.hits(), 1);
      const sent = new URLSearchParams(ctx.gh.bodies[0]);
      assert.equal(sent.get("grant_type"), "refresh_token");
      assert.equal(sent.get("refresh_token"), REFRESH_OLD);
      // get (read), get (update's own read), edit, get (read-back), in this order.
      const oauth = opCalls(ctx)
        .filter((a) => a[2] === "oauthItem")
        .map((a) => a[1]);
      assert.deepEqual(oauth, ["get", "get", "edit", "get"]);
      const stored = storedOAuth(ctx);
      assert.equal(stored.access_token, ACCESS_NEW);
      assert.equal(stored.refresh_token, REFRESH_NEW);
      assert.ok(
        !fs.existsSync(ctx.marker),
        "the marker is removed after the read-back",
      );
      const { org } = await handedOver(ctx);
      assert.equal(org.kind === "token" && org.token, ACCESS_NEW);
    });

    it("does not require a configured PAT item or read a PAT", async (t) => {
      const ctx = await setup(t);
      const configFile = path.join(ctx.env.HOME, ".config/gh-auth/config.json");
      const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
      config.onePassword.defaultPatItem = "";
      fs.writeFileSync(configFile, JSON.stringify(config));
      const r = await unlock(ctx);
      assert.equal(r.status, 0, r.out);
      assert.equal(itemCalls(ctx, "get", "patItem").length, 0);
      const { org, pat } = await handedOver(ctx);
      assert.equal(org.kind, "token");
      assert.equal(pat.kind, "stopped");
      assert.deepEqual(events(ctx), ["restart gh-org-agent.service"]);
    });

    describe("the lifetime cap check", () => {
      for (const [label, init] of [
        ["NeedDaemonReload=yes", { reload: "yes" }],
        ["RuntimeMaxUSec=infinity", { cap: "infinity" }],
        ["a different finite cap", { cap: "2h" }],
      ] as const) {
        it(`${label} exits 3 and hands nothing over`, async (t) => {
          const ctx = await setup(t, init);
          const r = await unlock(ctx);
          assert.equal(r.status, 3, r.out);
          assert.match(r.out, /not handing over the tokens/);
          // The cap check fails right after the restart, possibly before the new
          // agent listens; once it does, it is up and empty.
          await waitForAgent(ctx);
          const { org, pat } = await handedOver(ctx);
          assert.deepEqual([org.kind, pat.kind], ["closed", "stopped"]);
        });
      }
    });

    it("1Password failing leaves an agent that holds a token open", async (t) => {
      const ctx = await setup(t, { accessMs: 459 * MIN });
      await startAgentDirectly(ctx);
      await loadToken("org", held(ACCESS_OLD), ctx.sock);
      const r = await unlock(ctx, { FAKE_OP_FAIL: "get" });
      assert.equal(r.status, 10, r.out);
      assert.equal((await getToken("org", ctx.sock)).kind, "token");
      assert.deepEqual(events(ctx), []);
    });

    describe("a refresh-pending marker", () => {
      it("with an agent already holding the token exits 6 and leaves it open", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        await startAgentDirectly(ctx);
        assert.deepEqual(await loadToken("org", held(ACCESS_OLD), ctx.sock), {
          ok: true,
        });
        writeMarker(MARKER_EVENT, "gh-auth-login-org", ctx.marker);
        const r = await unlock(ctx);
        assert.equal(r.status, 6, r.out);
        assert.equal((await getToken("org", ctx.sock)).kind, "token");
        assert.match(r.out, /the org token in 1Password may be stale/);
        // The marker was written under the old command name; it is shown renamed.
        assert.match(r.out, /run: keys gh login-org$/m);
        assert.equal(ctx.gh.hits(), 0);
        assert.deepEqual(opCalls(ctx), []);
        assert.deepEqual(events(ctx), []);
        assert.ok(fs.existsSync(ctx.marker));
      });

      for (const agent of ["stopped", "empty"] as const) {
        it(`with the agent ${agent} exits 6 and never refreshes`, async (t) => {
          const ctx = await setup(t, { accessMs: 459 * MIN });
          if (agent === "empty") await startAgentDirectly(ctx);
          writeMarker(MARKER_EVENT, "keys gh login-org", ctx.marker);
          const r = await unlock(ctx);
          assert.equal(r.status, 6, r.out);
          assert.match(r.out, /may be stale/);
          assert.equal(ctx.gh.hits(), 0);
          assert.deepEqual(opCalls(ctx), []);
          assert.ok(fs.existsSync(ctx.marker), "the marker stays");
        });
      }

      it("that cannot be written (a file in its place) stops before refreshing", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        fs.mkdirSync(path.dirname(path.dirname(ctx.marker)), {
          recursive: true,
        });
        fs.writeFileSync(path.dirname(ctx.marker), "not a directory");
        const r = await unlock(ctx);
        assert.equal(r.status, 11, r.out);
        assert.match(r.out, /cannot write the refresh-pending marker/);
        assert.equal(ctx.gh.hits(), 0);
        assert.equal(itemCalls(ctx, "edit", "oauthItem").length, 0);
        assert.deepEqual(events(ctx), []);
      });

      it("that cannot be written (read-only state home) stops before refreshing", async (t) => {
        if (process.getuid?.() === 0)
          return t.skip("root ignores directory modes");
        const ctx = await setup(t, { accessMs: 459 * MIN });
        const stateHome = path.dirname(path.dirname(ctx.marker));
        fs.mkdirSync(stateHome, { mode: 0o500 });
        fs.chmodSync(stateHome, 0o500);
        t.after(() => {
          // May already be gone with the temp root; the point is rm can enter it.
          if (fs.existsSync(stateHome)) fs.chmodSync(stateHome, 0o700);
        });
        const r = await unlock(ctx);
        assert.equal(r.status, 11, r.out);
        assert.equal(ctx.gh.hits(), 0);
        assert.deepEqual(events(ctx), []);
      });

      it("whose directory is read-only is made writable again and the run goes on", async (t) => {
        if (process.getuid?.() === 0)
          return t.skip("root ignores directory modes");
        const ctx = await setup(t, { accessMs: 459 * MIN });
        fs.mkdirSync(path.dirname(ctx.marker), {
          recursive: true,
          mode: 0o700,
        });
        fs.chmodSync(path.dirname(ctx.marker), 0o500);
        const r = await unlock(ctx);
        assert.equal(r.status, 0, r.out);
        assert.equal(fs.statSync(path.dirname(ctx.marker)).mode & 0o777, 0o700);
      });
    });

    describe("when the refresh fails", () => {
      it("a refused connection (nothing was sent) removes the marker and exits 12", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN, gh: "refused" });
        const r = await unlock(ctx);
        assert.equal(r.status, 12, r.out);
        assert.match(r.out, /could not be reached/);
        assert.ok(!fs.existsSync(ctx.marker));
        assert.equal(storedOAuth(ctx).refresh_token, REFRESH_OLD);
        assert.deepEqual(events(ctx), []);
      });

      for (const mode of ["5xx", "drop"] as const) {
        it(`${mode} (it may have reached GitHub) keeps the marker and exits 12`, async (t) => {
          const ctx = await setup(t, { accessMs: 459 * MIN, gh: mode });
          const r = await unlock(ctx);
          assert.equal(r.status, 12, r.out);
          assert.equal(ctx.gh.hits(), 1);
          assert.match(r.out, /may have happened at GitHub/);
          const marker = JSON.parse(fs.readFileSync(ctx.marker, "utf8"));
          assert.equal(marker.retryCommand, "keys gh login-org");
          assert.deepEqual(events(ctx), []);
          // The next run stops at the marker without spending the token again.
          const again = await unlock(ctx);
          assert.equal(again.status, 6, again.out);
          assert.equal(ctx.gh.hits(), 1);
        });
      }

      for (const gh of ["invalid_grant", "bad_refresh_token"] as const) {
        it(`${gh} exits 4 and points at keys gh login-org`, async (t) => {
          const ctx = await setup(t, { accessMs: 459 * MIN, gh });
          const r = await unlock(ctx);
          assert.equal(r.status, 4, r.out);
          assert.match(r.out, /keys gh login-org/);
          assert.match(r.out, /rejected/);
          assert.ok(!fs.existsSync(ctx.marker));
          assert.deepEqual(events(ctx), []);
        });
      }

      it("a new token that would expire before the agent stops exits 7", async (t) => {
        const ctx = await setup(t, {
          accessMs: 459 * MIN,
          expiresIn: 7 * 3600 + 20 * 60,
        });
        const r = await unlock(ctx);
        assert.equal(r.status, 7, r.out);
        assert.equal(ctx.gh.hits(), 1);
        // The new pair is safely stored, so the marker is gone, and the agent
        // was never restarted or loaded.
        assert.equal(storedOAuth(ctx).access_token, ACCESS_NEW);
        assert.ok(!fs.existsSync(ctx.marker));
        assert.equal((await handedOver(ctx)).org.kind, "stopped");
        assert.deepEqual(events(ctx), []);
      });

      it("op failing on item edit keeps the marker, exits 11, hands nothing over", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        const r = await unlock(ctx, { FAKE_OP_FAIL: "edit" });
        assert.equal(r.status, 11, r.out);
        assert.equal(ctx.gh.hits(), 1);
        assert.match(r.out, /keys gh login-org/);
        assert.ok(fs.existsSync(ctx.marker));
        assert.equal(storedOAuth(ctx).refresh_token, REFRESH_OLD);
        assert.equal((await handedOver(ctx)).org.kind, "stopped");
        assert.deepEqual(events(ctx), []);
      });
    });

    describe("when 1Password cannot be opened", () => {
      it("item get failing exits 10 with a message unlike the rejected-token one", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        const r = await unlock(ctx, { FAKE_OP_FAIL: "get" });
        assert.equal(r.status, 10, r.out);
        assert.match(r.out, /op item get failed/);
        assert.match(r.out, /op signin/);
        assert.doesNotMatch(r.out, /rejected|keys gh login-org/);
        assert.equal(ctx.gh.hits(), 0);
        assert.ok(!fs.existsSync(ctx.marker));
      });

      it("without SSH and with op.exe the guidance is the Windows prompt", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN, opExe: true });
        const r = await unlock(ctx, { FAKE_OP_FAIL: "get" });
        assert.equal(r.status, 10, r.out);
        assert.match(r.out, /op\.exe item get failed/);
        assert.match(r.out, /approve the 1Password prompt on Windows/);
        assert.doesNotMatch(r.out, /op signin/);
      });

      it("with SSH_CONNECTION set the guidance is op signin even if op.exe exists", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN, opExe: true });
        const r = await unlock(ctx, {
          FAKE_OP_FAIL: "get",
          SSH_CONNECTION: "1 2 3 4",
        });
        assert.equal(r.status, 10, r.out);
        assert.match(r.out, /op signin/);
        assert.doesNotMatch(r.out, /Windows/);
      });

      it("an unreadable PAT item does not prevent an org refresh", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        fs.rmSync(path.join(ctx.items, "patItem.json"));
        const r = await unlock(ctx);
        assert.equal(r.status, 0, r.out);
        assert.equal(ctx.gh.hits(), 1);
        assert.equal(itemCalls(ctx, "get", "patItem").length, 0);
        assert.ok(!fs.existsSync(ctx.marker));
      });
    });

    it("an AI caller is refused with 5 before anything is touched", async (t) => {
      const ctx = await setup(t, { accessMs: 459 * MIN });
      const r = await unlock(ctx, { CLAUDECODE: "1" });
      assert.equal(r.status, 5, r.out);
      assert.deepEqual(opCalls(ctx), []);
      assert.equal(ctx.gh.hits(), 0);
      assert.deepEqual(events(ctx), []);
    });
  },
);
