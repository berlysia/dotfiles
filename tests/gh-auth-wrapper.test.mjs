import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { issueApproval } from "../home/dot_claude/hooks/implementations/gh-approval-mark.ts";
import { approvalsDir } from "../home/dot_local/share/gh-auth/lib/approval.ts";
import { agentServiceHint } from "../home/dot_local/share/gh-auth/lib/platform.ts";
import { DELIVERY_POLICY_QUERIES } from "../home/dot_local/share/gh-auth/lib/delivery-policy-queries.ts";
import {
  setup,
  assertGhRan,
  HAS_SCRIPT,
  SOURCE_DIR,
  SOURCE_WRAPPER,
  TOKEN_EXPLICIT,
  invokeWithWrapper,
} from "./gh-auth-wrapper-fixture.mjs";

let ctx;
const invoke = (args, options) => ctx.invoke(args, options);

before(async () => {
  ctx = await setup();
});

after(async () => {
  if (ctx) await ctx.dispose();
});

describe("gh-auth wrapper process", () => {
  it("uses the local org list and fails closed when it is absent or unset", async () => {
    try {
      writeFileSync(ctx.orgsFile, JSON.stringify({ orgs: [] }));
      const noOrg = await invoke(["pr", "checks", "1"], {
        cwd: ctx.usedOrgRepo,
      });
      assertGhRan(noOrg, "ghtkn");
      writeFileSync(ctx.orgsFile, JSON.stringify({ orgs: null }));
      const unset = await invoke(["pr", "checks", "1"], {
        cwd: ctx.usedOrgRepo,
      });
      assert.equal(unset.status, 113);
      assert.match(unset.stderr, /orgs.json.*"orgs"/);
      assert.equal(unset.ghCalls.length, 0);
      rmSync(ctx.orgsFile);
      for (const env of [{}, { GH_TOKEN: "" }]) {
        const missing = await invoke(["pr", "checks", "1"], { env });
        assert.equal(missing.status, 113);
        assert.equal(missing.ghCalls.length, 0);
      }
      for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"]) {
        const explicit = await invoke(["api", "user"], {
          env: { [key]: TOKEN_EXPLICIT },
        });
        assert.equal(explicit.status, 0);
        assert.equal(explicit.ghCalls.length, 1);
      }
    } finally {
      writeFileSync(ctx.orgsFile, JSON.stringify({ orgs: ["dwango"] }));
    }
  });

  it("returns 112 for unapproved AI writes and fails closed with 113", async () => {
    const unapprovedUsedOrg = await invoke(["pr", "create"], {
      cwd: ctx.usedOrgRepo,
      env: { GH_AUTH_CALLER: "delivery-policy-merge" },
    });
    assert.equal(unapprovedUsedOrg.status, 112);
    assert.match(unapprovedUsedOrg.stderr, /gh-auth: approval-required/);
    assert.equal(unapprovedUsedOrg.ghCalls.length, 0);

    const invalidValue = await invoke(["pr", "create"], {
      cwd: ctx.usedOrgRepo,
      env: { GH_APPROVED: "1" },
    });
    assert.equal(invalidValue.status, 112);
    assert.match(invalidValue.stderr, /GH_APPROVED=1 gh 'pr' 'create'/);
    assert.equal(invalidValue.ghCalls.length, 0);

    const unapprovedUnknown = await invoke(
      ["api", "graphql", "-f", "query=mutation{x}"],
      { cwd: ctx.selfRepo },
    );
    assert.equal(unapprovedUnknown.status, 112);
    assert.match(unapprovedUnknown.stderr, /gh-auth: approval-required/);
    assert.equal(unapprovedUnknown.ghCalls.length, 0);

    for (const args of [
      ["api", "-X", "GET", "graphql", "-f", "query=mutation{x}"],
      ["api", "-X", "GET", "user", "-F", "k=@~/.ssh/id_ed25519"],
    ]) {
      const result = await invoke(args);
      assert.equal(result.status, 112);
      assert.equal(result.ghCalls.length, 0);
    }

    writeFileSync(ctx.configFile, "{broken json");
    const badConfig = await invoke(["api", "user"]);
    assert.equal(badConfig.status, 113);
    assert.match(badConfig.stderr, /config/i);
    assert.equal(badConfig.ghCalls.length, 0);
    writeFileSync(
      ctx.configFile,
      JSON.stringify({
        agentLifetimeMinutes: 420,
        onePassword: {
          vault: "test-vault",
          orgOauthItem: "test-org-item",
          defaultPatItem: "test-default-item",
          ghtknPassphraseItem: "test-passphrase-item",
        },
        promptOnShellStart: true,
      }),
    );

    const noBunPath = join(ctx.root, "no-bun-path");
    mkdirSync(noBunPath);
    symlinkSync("/usr/bin/dirname", join(noBunPath, "dirname"));
    const missingBun = await invoke(["api", "user"], { path: noBunPath });
    assert.equal(missingBun.status, 113);
    assert.match(missingBun.stderr, /bun is not on PATH/);
    assert.equal(missingBun.ghCalls.length, 0);

    const throwDir = join(ctx.root, "throw-route");
    mkdirSync(join(throwDir, "share/gh-auth/bin"), { recursive: true });
    mkdirSync(join(throwDir, "fake-bin"), { recursive: true });
    symlinkSync(
      join(SOURCE_DIR, "lib"),
      join(throwDir, "share/gh-auth/lib"),
      "dir",
    );
    writeFileSync(
      join(throwDir, "share/gh-auth/route.ts"),
      'throw new Error("fixture route failure");\n',
    );
    copyFileSync(
      SOURCE_WRAPPER,
      join(throwDir, "share/gh-auth/bin/executable_gh"),
    );
    chmodSync(join(throwDir, "share/gh-auth/bin/executable_gh"), 0o755);
    writeFileSync(
      join(throwDir, "fake-bin/gh"),
      '#!/bin/sh\nprintf started > "$FAKE_GH_LOG"\n',
      { mode: 0o755 },
    );
    const throwResult = await invokeWithWrapper(
      join(throwDir, "share/gh-auth/bin/executable_gh"),
      ["api", "user"],
      {
        ...ctx.env,
        PATH: `${join(throwDir, "fake-bin")}:${ctx.env.PATH}`,
        FAKE_GH_LOG: join(throwDir, "fake-gh.log"),
      },
      ctx.root,
    );
    assert.equal(throwResult.status, 113);
    assert.match(throwResult.stderr, /route step failed/);
    assert.equal(existsSync(join(throwDir, "fake-gh.log")), false);
    rmSync(throwDir, { recursive: true, force: true });
  });

  it("does not send managed tokens to foreign hosts", async () => {
    const cases = [
      { args: ["api", "user"], env: { GH_HOST: "example.com" } },
      { args: ["repo", "view", "example.com/o/r"] },
      { args: ["api", "user", "--hostname", "example.com"] },
      { args: ["pr", "list"], cwd: ctx.foreignRepo },
    ];
    for (const row of cases) {
      const result = await invoke(row.args, {
        cwd: row.cwd,
        env: row.env,
      });
      assertGhRan(result, "none");
      assert.equal(result.agentRequests.length, 0);
      assert.equal(result.ghtknCalls.length, 0);
    }

    const explicit = await invoke(["api", "user"], {
      env: { GH_HOST: "example.com", GH_TOKEN: TOKEN_EXPLICIT },
    });
    assertGhRan(explicit, "explicit");
    assert.equal(explicit.agentRequests.length, 0);
    assert.equal(explicit.ghtknCalls.length, 0);
  });

  it("uses the one-time value, the narrowest owner token, and the PAT", async () => {
    const org = await invoke(["pr", "merge", "1", "-R", "dwango/private"], {
      cwd: ctx.usedOrgRepo,
      env: { GH_AUTH_CALLER: "delivery-policy-merge" },
    });
    assertGhRan(org, "org");
    assert.deepEqual(org.agentRequests, [{ op: "get", kind: "org" }]);

    // delivery-policy's own GraphQL read of a used org's PR, with its mark;
    // the same mark on any other query text changes nothing.
    const [dpQuery] = [...DELIVERY_POLICY_QUERIES];
    const dpArgs = [
      "api",
      "graphql",
      "-f",
      `query=${dpQuery}`,
      "-f",
      "owner=dwango",
      "-f",
      "name=private",
      "-F",
      "number=1",
    ];
    const dpRead = await invoke(dpArgs, {
      cwd: ctx.selfRepo,
      env: { GH_AUTH_CALLER: "delivery-policy-read" },
    });
    assertGhRan(dpRead, "org");
    assert.doesNotMatch(dpRead.stderr, /GH_AUTH_SOURCE=org/);
    const dpUnmarked = await invoke(dpArgs, { cwd: ctx.selfRepo });
    assertGhRan(dpUnmarked, "ghtkn");
    const dpOtherQuery = await invoke(
      [
        "api",
        "graphql",
        "-f",
        'query={repository(owner:"dwango",name:"private"){id}}',
      ],
      {
        cwd: ctx.selfRepo,
        env: { GH_AUTH_CALLER: "delivery-policy-read" },
      },
    );
    assertGhRan(dpOtherQuery, "ghtkn");

    const self = await invoke(["api", "user"], { cwd: ctx.selfRepo });
    assertGhRan(self, "ghtkn");
    assert.deepEqual(self.ghtknCalls, ["get"]);
    assert.equal(self.agentRequests.length, 0);

    const selfPrList = await invoke(["pr", "list"], { cwd: ctx.selfRepo });
    assertGhRan(selfPrList, "ghtkn");
    assert.deepEqual(selfPrList.ghtknCalls, ["get"]);

    const selfGraphqlRead = await invoke(
      ["api", "graphql", "-f", "query=query{viewer{login}}"],
      { cwd: ctx.selfRepo },
    );
    assertGhRan(selfGraphqlRead, "ghtkn");
    assert.deepEqual(selfGraphqlRead.ghtknCalls, ["get"]);
    assert.equal(selfGraphqlRead.agentRequests.length, 0);

    const usedOrgRead = await invoke(["pr", "checks", "1"], {
      cwd: ctx.usedOrgRepo,
    });
    assertGhRan(usedOrgRead, "org");
    assert.deepEqual(usedOrgRead.agentRequests, [{ op: "get", kind: "org" }]);

    const usedOrgApiUser = await invoke(["api", "user"], {
      cwd: ctx.usedOrgRepo,
    });
    assertGhRan(usedOrgApiUser, "ghtkn");
    assert.deepEqual(usedOrgApiUser.ghtknCalls, ["get"]);

    const splitSelfTarget = await invoke(["pr", "list", "-R", "dwango/x"], {
      cwd: ctx.selfRepo,
    });
    assertGhRan(splitSelfTarget, "org");
    assert.deepEqual(splitSelfTarget.agentRequests, [
      { op: "get", kind: "org" },
    ]);

    const otherOwnerRead = await invoke([
      "pr",
      "view",
      "https://github.com/w3c/y/pull/1",
    ]);
    assertGhRan(otherOwnerRead, "ghtkn");
    assert.deepEqual(otherOwnerRead.ghtknCalls, ["get"]);

    const otherRead = await invoke(["api", "user"]);
    assertGhRan(otherRead, "ghtkn");
    assert.deepEqual(otherRead.ghtknCalls, ["get"]);

    const orgValue = issueApproval(ctx.env, new Date());
    assert.ok(orgValue);
    const approvedUsedOrgWrite = await invoke(["pr", "create"], {
      cwd: ctx.usedOrgRepo,
      env: { GH_APPROVED: orgValue },
    });
    assertGhRan(approvedUsedOrgWrite, "org");
    assert.deepEqual(approvedUsedOrgWrite.agentRequests, [
      { op: "get", kind: "org" },
    ]);

    const otherValue = issueApproval(ctx.env, new Date());
    assert.ok(otherValue);
    const otherApproved = await invoke(
      ["pr", "view", "https://github.com/w3c/y/pull/1"],
      { env: { GH_APPROVED: otherValue } },
    );
    assertGhRan(otherApproved, "org");
    assert.deepEqual(otherApproved.agentRequests, [{ op: "get", kind: "org" }]);
    assert.equal(existsSync(join(approvalsDir(ctx.env), otherValue)), false);

    const undeterminedValue = issueApproval(ctx.env, new Date());
    assert.ok(undeterminedValue);
    const undeterminedWrite = await invoke(
      ["api", "graphql", "-F", "query=@mutation.graphql"],
      { env: { GH_APPROVED: undeterminedValue } },
    );
    assertGhRan(undeterminedWrite, "pat");
    assert.deepEqual(undeterminedWrite.agentRequests, [
      { op: "get", kind: "pat" },
    ]);

    const explicit = await invoke(["api", "user"], {
      env: { GH_TOKEN: TOKEN_EXPLICIT },
    });
    assertGhRan(explicit, "explicit");
    assert.equal(explicit.agentRequests.length, 0);
    assert.equal(explicit.ghtknCalls.length, 0);

    const approvedExplicitValue = issueApproval(ctx.env, new Date());
    assert.ok(approvedExplicitValue);
    const approvedExplicit = await invoke(["api", "user"], {
      env: {
        GH_TOKEN: TOKEN_EXPLICIT,
        GH_APPROVED: approvedExplicitValue,
      },
    });
    assertGhRan(approvedExplicit, "explicit");
    assert.equal(approvedExplicit.agentRequests.length, 0);

    const githubToken = await invoke(["api", "user"], {
      env: { GITHUB_TOKEN: "fake-github-token" },
    });
    assertGhRan(githubToken, "github-explicit");
    const enterpriseToken = await invoke(["api", "user"], {
      env: { GH_ENTERPRISE_TOKEN: "fake-enterprise-token" },
    });
    assertGhRan(enterpriseToken, "enterprise-explicit");
  });

  it("ignores other used org merge callers and keeps self merges on App", async () => {
    const otherCaller = await invoke(["pr", "merge", "1"], {
      cwd: ctx.usedOrgRepo,
      env: { GH_AUTH_CALLER: "other" },
    });
    assert.equal(otherCaller.status, 112);
    assert.match(otherCaller.stderr, /gh-auth: approval-required/);
    assert.equal(otherCaller.ghCalls.length, 0);

    const selfMerge = await invoke(["pr", "merge", "1"], {
      cwd: ctx.selfRepo,
      env: { GH_AUTH_CALLER: "delivery-policy-merge" },
    });
    assertGhRan(selfMerge, "ghtkn");
    assert.deepEqual(selfMerge.ghtknCalls, ["get"]);
  });

  it("reports closed or stopped token providers quickly", async () => {
    const started = Date.now();
    const locked = await invoke(["api", "user"], {
      cwd: ctx.selfRepo,
      env: { FAKE_GHTKN_MODE: "locked" },
    });
    assert.equal(locked.status, 111);
    assert.match(
      locked.stderr,
      /^gh-auth: the ghtkn agent is locked; run keys gh unlock mine in a terminal outside Claude Code \(a \x60!\x60 command is refused\); .*keys gh wait mine.*background$/m,
    );
    assert.ok(Date.now() - started < 1_000);
    assert.equal(locked.ghCalls.length, 0);

    const stoppedGhtkn = await invoke(["pr", "list"], {
      cwd: ctx.selfRepo,
      env: { FAKE_GHTKN_MODE: "stopped" },
    });
    assert.equal(stoppedGhtkn.status, 111);
    assert.match(stoppedGhtkn.stderr, /ghtkn-agent/);
    assert.match(stoppedGhtkn.stderr, /keys gh wait mine.*background/);
    assert.ok(stoppedGhtkn.ms < 1_000, `took ${stoppedGhtkn.ms} ms`);
    assert.equal(stoppedGhtkn.ghCalls.length, 0);

    ctx.agentMode = "closed";
    // A read: an AI's used org write is refused for approval (112) first.
    const closed = await invoke(["pr", "list"], {
      cwd: ctx.usedOrgRepo,
    });
    assert.equal(closed.status, 111);
    assert.match(
      closed.stderr,
      /^gh-auth: the org agent is locked; run keys gh unlock org in a terminal outside Claude Code \(a \x60!\x60 command is refused\); .*keys gh wait org.*background$/m,
    );
    assert.ok(closed.ms < 1_000, `took ${closed.ms} ms`);
    assert.equal(closed.ghCalls.length, 0);

    ctx.agentMode = "token";
    await ctx.close();
    rmSync(ctx.socketPath, { force: true });
    const stopped = await invoke(["pr", "list"], {
      cwd: ctx.usedOrgRepo,
    });
    assert.equal(stopped.status, 111);
    assert.ok(stopped.stderr.includes(agentServiceHint("org", "start")));
    assert.match(stopped.stderr, /keys gh wait org.*background/);
    assert.ok(stopped.ms < 1_000, `took ${stopped.ms} ms`);
    assert.equal(stopped.ghCalls.length, 0);

    const restrictedPath = join(ctx.root, "no-ghtkn-path");
    mkdirSync(restrictedPath);
    const bun = (ctx.env.PATH ?? "")
      .split(":")
      .map((directory) => join(directory, "bun"))
      .find((candidate) => existsSync(candidate));
    assert.ok(bun, "bun must be available to test the missing-ghtkn path");
    symlinkSync(realpathSync(bun), join(restrictedPath, "bun"));
    symlinkSync(join(ctx.fakeBin, "gh"), join(restrictedPath, "gh"));
    symlinkSync("/usr/bin/dirname", join(restrictedPath, "dirname"));
    const missingGhtkn = await invoke(
      ["pr", "list", "-R", "berlysia/dotfiles"],
      { path: restrictedPath },
    );
    assert.equal(missingGhtkn.status, 127);
    assert.match(missingGhtkn.stderr, /ghtkn is not installed/);
    assert.equal(missingGhtkn.ghCalls.length, 0);
    await ctx.restart();
  });

  it("uses only the pat socket for unapproved other writes and gives mine recovery", async () => {
    const args = ["issue", "create", "-R", "cli/cli", "-t", "x"];
    try {
      ctx.patAgent.mode = "closed";
      const closed = await invoke(args);
      assert.equal(closed.status, 111);
      assert.match(
        closed.stderr,
        /^gh-auth: the pat agent is locked; run keys gh unlock mine /m,
      );
      assert.equal(closed.ghCalls.length, 0);
      assert.match(closed.stderr, /keys gh wait pat.*background/);
      assert.doesNotMatch(closed.stderr, /keys gh wait mine/);
      assert.deepEqual(closed.agentRequests, [{ op: "get", kind: "pat" }]);
      ctx.patAgent.mode = "token";
      assertGhRan(await invoke(args), "pat");
      await ctx.patAgent.close();
      rmSync(ctx.patAgent.socketPath, { force: true });
      const stopped = await invoke(args);
      assert.equal(stopped.status, 111);
      assert.ok(
        stopped.stderr.includes(
          `${agentServiceHint("pat", "start")}, then keys gh unlock mine`,
        ),
      );
      assert.equal(stopped.ghCalls.length, 0);
      assert.match(stopped.stderr, /keys gh wait pat.*background/);
      await ctx.patAgent.restart();
      ctx.patAgent.mode = "silent";
      const silent = await invoke(args);
      assert.equal(silent.status, 111);
      assert.ok(
        silent.stderr.includes(
          `${agentServiceHint("pat", "restart")}, then keys gh unlock mine`,
        ),
      );
      assert.equal(silent.ghCalls.length, 0);
      assert.match(silent.stderr, /keys gh wait pat.*background/);
    } finally {
      ctx.patAgent.mode = "token";
      await ctx.patAgent.restart();
    }
  });

  it("does not fall back when the selected provider is closed", async () => {
    const locked = await invoke(["api", "user"], {
      env: { FAKE_GHTKN_MODE: "locked" },
    });
    assert.equal(locked.status, 111);
    assert.match(locked.stderr, /keys gh unlock mine/);
    assert.equal(locked.ghCalls.length, 0);
    assert.equal(locked.agentRequests.length, 0);

    ctx.agentMode = "closed";
    try {
      const api = await invoke(["api", "user"], { cwd: ctx.usedOrgRepo });
      assertGhRan(api, "ghtkn");
      const split = await invoke(["repo", "view", "cli/cli"], {
        cwd: ctx.selfRepo,
      });
      assertGhRan(split, "ghtkn");
      const usedOrg = await invoke(["pr", "view", "1"], {
        cwd: ctx.usedOrgRepo,
      });
      assert.equal(usedOrg.status, 111);
      assert.match(usedOrg.stderr, /keys gh unlock org/);
      assert.equal(usedOrg.ghCalls.length, 0);
      assert.equal(usedOrg.ghtknCalls.length, 0);
    } finally {
      ctx.agentMode = "token";
    }
  });

  it("does not suggest waiting when ghtkn has no App token", async () => {
    const result = await invoke(["api", "user"], {
      cwd: ctx.selfRepo,
      env: { FAKE_GHTKN_MODE: "no-app" },
    });
    assert.equal(result.status, 111);
    assert.match(result.stderr, /ghtkn holds no GitHub App token yet/);
    assert.doesNotMatch(result.stderr, /keys gh wait/);
    assert.equal(result.ghCalls.length, 0);
  });

  it("human used org and self paths that need no y/N work through a terminal", async (t) => {
    if (!HAS_SCRIPT) {
      t.skip("needs script to provide /dev/tty");
      return;
    }
    const usedOrg = await invoke(["pr", "create"], {
      cwd: ctx.usedOrgRepo,
      ai: false,
      tty: true,
    });
    assertGhRan(usedOrg, "org");

    const usedOrgApproved = await invoke(["pr", "create"], {
      cwd: ctx.usedOrgRepo,
      ai: false,
      tty: true,
      env: { GH_APPROVED: "1" },
    });
    assertGhRan(usedOrgApproved, "org");

    const selfApproved = await invoke(["pr", "list"], {
      cwd: ctx.selfRepo,
      ai: false,
      tty: true,
      env: { GH_APPROVED: "1" },
    });
    assertGhRan(selfApproved, "ghtkn");
  });

  it("prints refresh-pending before continuing with the ordinary token choice", async () => {
    const marker = join(ctx.stateHome, "gh-auth/refresh-pending");
    writeFileSync(
      marker,
      JSON.stringify({
        at: "2026-11-06T03:04:05.000Z",
        event: "test refresh",
        retryCommand: "gh-auth refresh",
      }),
    );
    const result = await invoke([
      "pr",
      "view",
      "https://github.com/w3c/y/pull/1",
    ]);
    assertGhRan(result, "ghtkn");
    assert.match(result.stderr, /^gh-auth: the org token .*test refresh/);
    assert.deepEqual(result.ghtknCalls, ["get"]);
  });

  it(
    "asks for y/N before using OAuth for a human other-owner call",
    {
      skip: !HAS_SCRIPT && "needs script to provide /dev/tty",
    },
    async () => {
      const result = await invoke(
        ["pr", "view", "https://github.com/w3c/y/pull/1"],
        { ai: false, tty: true, env: { GH_APPROVED: "1" }, answer: "y" },
      );
      assertGhRan(result, "org");
      assert.match(
        `${result.stdout}${result.stderr}`,
        /use the broad OAuth token.*\[y\/N\]/,
      );
    },
  );
});
