import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { writeFileSync } from "node:fs";
import { issueApproval } from "../../home/dot_claude/hooks/implementations/gh-approval-mark.ts";
import {
  setup,
  assertGhRan,
  HAS_SCRIPT,
  TOKEN_EXPLICIT,
} from "../gh-auth-wrapper-fixture.mjs";

let ctx;
const invoke = (args, options) => ctx.invoke(args, options);

before(async () => {
  ctx = await setup();
});

after(async () => {
  if (ctx) await ctx.dispose();
});

describe("explicit read sources", () => {
  before(() => {
    writeFileSync(ctx.orgsFile, JSON.stringify({ orgs: ["dwango", "acme"] }));
  });
  after(() => {
    if (ctx) writeFileSync(ctx.orgsFile, JSON.stringify({ orgs: ["dwango"] }));
  });

  const graphql = ["api", "graphql", "-f", "query={viewer{login}}"];
  const split = [
    "search",
    "code",
    "foo",
    "--owner",
    "acme",
    "--owner",
    "other",
  ];
  const trusted = [
    "search",
    "code",
    "foo",
    "--owner",
    "acme",
    "--owner",
    "berlysia",
  ];
  const rows = [
    { args: graphql, source: "org", human: true, kind: "org" },
    { args: graphql, source: "org", status: 112 },
    { args: graphql, source: "org", issued: true, kind: "org" },
    { args: ["api", "user"], source: "pat", kind: "pat" },
    { args: ["pr", "list", "-R", "acme/x"], source: "mine", kind: "ghtkn" },
    { args: ["api", "repos/other/x"], source: "org", status: 112 },
    { args: ["api", "repos/acme/x"], source: "org", kind: "org" },
    { args: ["api", "repos/acme/x"], source: "org", human: true, kind: "org" },
    {
      args: ["api", "repos/other/x"],
      source: "org",
      issued: true,
      kind: "org",
    },
    { args: split, source: "org", status: 112 },
    { args: split, source: "org", issued: true, kind: "org" },
    { args: split, source: "org", human: true, kind: "org" },
    { args: trusted, kind: "org", noWarning: true },
    { args: trusted, source: "org", kind: "org", noWarning: true },
    { args: ["api", "repos/acme/x", "--hostname", "github.com"], kind: "org" },
    { args: ["repo", "list", "acme"], kind: "org" },
    {
      args: ["issue", "create", "-R", "other/y", "-t", "x"],
      source: "org",
      kind: "pat",
      warning: /GH_AUTH_SOURCE.*writes/,
    },
    ...["org", "mine", "pat"].map((source) => ({
      args: ["issue", "create", "-R", "acme/x", "-t", "x"],
      source,
      status: 112,
      warning: /GH_AUTH_SOURCE.*writes/,
    })),
    {
      args: ["issue", "create", "-R", "acme/x", "-t", "--help"],
      source: "org",
      status: 112,
      warning: /GH_AUTH_SOURCE.*writes/,
    },
    { args: ["issue", "create", "-R", "acme/x", "-t", "-h"], status: 112 },
    { args: ["copilot", "--", "-p", "x"], source: "org", status: 112 },
    ...[["myalias"], ["myalias", "--help"]].map((args) => ({
      args,
      source: "org",
      status: 112,
      warning: /aliases.*extensions/,
    })),
    {
      args: ["api", "user"],
      source: "bogus",
      status: 113,
      warning: /bogus.*mine.*pat.*org/,
    },
    { args: ["api", "user"], source: "MINE", status: 113 },
    {
      args: ["api", "user"],
      source: "bogus",
      env: { GH_TOKEN: TOKEN_EXPLICIT },
      status: 113,
    },
    { args: ["api", "user"], source: "", kind: "ghtkn" },
    ...["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"].map((key) => ({
      args: ["api", "user"],
      source: "org",
      env: { [key]: TOKEN_EXPLICIT },
      kind:
        key === "GH_TOKEN"
          ? "explicit"
          : key === "GITHUB_TOKEN"
            ? "github-explicit"
            : "enterprise-explicit",
    })),
    {
      args: ["api", "user", "--hostname", "example.com"],
      source: "org",
      kind: "none",
    },
    {
      args: ["api", "user"],
      source: "org",
      env: { GH_HOST: "example.com" },
      kind: "none",
    },
    {
      args: ["pr", "list", "-R", "example.com/o/r"],
      source: "org",
      kind: "none",
    },
    {
      args: graphql,
      source: "org",
      human: true,
      env: { GH_APPROVED: "1" },
      kind: "org",
      noConfirm: true,
    },
  ];
  for (const [i, row] of rows.entries()) {
    it(
      `${i}: ${row.source ?? "auto"} ${row.args.join(" ")} ${row.human ? "human" : "AI"} ${row.issued ? "approved" : ""}`,
      { skip: row.human && !HAS_SCRIPT },
      async () => {
        const env = {
          ...row.env,
          ...(row.source === undefined ? {} : { GH_AUTH_SOURCE: row.source }),
        };
        if (row.issued) {
          env.GH_APPROVED = issueApproval(ctx.env, new Date());
          assert.ok(env.GH_APPROVED);
        }
        const result = await invoke(row.args, {
          env,
          ai: !row.human,
          tty: row.human,
        });
        if (row.status) {
          if (row.status === 112 && row.source === "org")
            assert.ok(
              result.stderr.includes("GH_APPROVED=1 GH_AUTH_SOURCE=org gh"),
            );
          assert.equal(result.status, row.status, result.stderr);
          assert.equal(result.ghCalls.length, 0);
          assert.deepEqual(result.agentRequests, []);
          assert.deepEqual(result.ghtknCalls, []);
        } else {
          assertGhRan(result, row.kind);
          if (row.noWarning) assert.equal(result.stderr, "");
          if (row.noConfirm)
            assert.doesNotMatch(result.stdout + result.stderr, /\[y\/N\]/);
        }
        if (row.warning) assert.match(result.stderr, row.warning);
      },
    );
  }

  it("consumes an approval before an org agent failure", async () => {
    const value = issueApproval(ctx.env, new Date());
    assert.ok(value);
    ctx.agentMode = "closed";
    try {
      const first = await invoke(graphql, {
        env: { GH_AUTH_SOURCE: "org", GH_APPROVED: value },
      });
      assert.equal(first.status, 111);
      assert.equal(first.ghCalls.length, 0);
      const second = await invoke(graphql, {
        env: { GH_AUTH_SOURCE: "org", GH_APPROVED: value },
      });
      assert.equal(second.status, 112);
      assert.equal(second.ghCalls.length, 0);
      assert.deepEqual(second.agentRequests, []);
    } finally {
      ctx.agentMode = "token";
    }
  });

  for (const source of ["org", "pat", "mine"]) {
    for (const mode of ["closed", "silent"]) {
      it(`explicit ${source} ${mode} never requests another provider`, async () => {
        const env = { GH_AUTH_SOURCE: source };
        if (source === "org") {
          ctx.agentMode = mode;
          env.GH_APPROVED = issueApproval(ctx.env, new Date());
          assert.ok(env.GH_APPROVED);
        } else if (source === "pat") ctx.patAgent.mode = mode;
        else env.FAKE_GHTKN_MODE = mode === "closed" ? "locked" : "silent";
        try {
          const result = await invoke(graphql, { env });
          assert.equal(result.status, 111, result.stderr);
          assert.equal(result.ghCalls.length, 0);
          assert.match(result.stderr, /keys gh unlock/);
          assert.deepEqual(
            result.agentRequests,
            source === "mine" ? [] : [{ op: "get", kind: source }],
          );
          assert.deepEqual(result.ghtknCalls, source === "mine" ? ["get"] : []);
        } finally {
          ctx.agentMode = "token";
          ctx.patAgent.mode = "token";
        }
      });
    }
  }
});
