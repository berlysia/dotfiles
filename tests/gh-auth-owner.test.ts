import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseRemoteUrl,
  resolveOwner,
  type OwnerResult,
  type Remote,
} from "../home/dot_local/share/gh-auth/lib/owner.ts";

const USED_ORGS = ["dwango"];

type OwnerCase = {
  name: string;
  args: string[];
  remote: Remote | null;
  env?: NodeJS.ProcessEnv;
  expected: OwnerResult["kind"];
  owner?: string;
  host?: string;
  cause?: "no-target" | "split" | "unreadable";
  remoteIsSelf?: boolean;
};

const cases: OwnerCase[] = [
  {
    name: "self from the cwd remote",
    args: ["pr", "list"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "self",
    owner: "berlysia",
  },
  {
    name: "used org from the cwd remote",
    args: ["pr", "create"],
    remote: { host: "github.com", owner: "dwango" },
    expected: "used-org",
    owner: "dwango",
  },
  {
    name: "repo target that conflicts with the cwd remote",
    args: ["repo", "view", "w3c/y"],
    remote: { host: "github.com", owner: "dwango" },
    expected: "undetermined",
    cause: "split",
    remoteIsSelf: false,
  },
  {
    name: "api user outside a repository",
    args: ["api", "user"],
    remote: null,
    expected: "undetermined",
    cause: "no-target",
    remoteIsSelf: false,
  },
  {
    name: "graphql query has no readable owner",
    args: ["api", "graphql", "-f", "query=query{viewer{login}}"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "undetermined",
    cause: "no-target",
    remoteIsSelf: true,
  },
  {
    name: "graphql field from a file has no readable owner",
    args: ["api", "graphql", "-F", "query=@f.graphql"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "undetermined",
    cause: "no-target",
    remoteIsSelf: true,
  },
  {
    name: "graphql mutation has no readable owner",
    args: ["api", "graphql", "-f", "query=mutation{...}"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "undetermined",
    cause: "no-target",
    remoteIsSelf: true,
  },
  {
    name: "api target conflicts with the cwd remote",
    args: ["api", "repos/dwango/x/issues", "--input", "-"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "undetermined",
    cause: "split",
    remoteIsSelf: true,
  },
  {
    name: "api user on a used org remote has no target and is not self",
    args: ["api", "user"],
    remote: { host: "github.com", owner: "dwango" },
    expected: "undetermined",
    cause: "no-target",
    remoteIsSelf: false,
  },
  {
    name: "api target matches the used org remote",
    args: ["api", "repos/dwango/x/issues", "--input", "-"],
    remote: { host: "github.com", owner: "dwango" },
    expected: "used-org",
    owner: "dwango",
  },
  {
    name: "explicit GET keeps the used org owner",
    args: ["api", "repos/dwango/x", "-X", "GET"],
    remote: { host: "github.com", owner: "dwango" },
    expected: "used-org",
    owner: "dwango",
  },
  {
    name: "method override header keeps the used org owner",
    args: ["api", "repos/dwango/x", "-H", "X-HTTP-Method-Override: POST"],
    remote: { host: "github.com", owner: "dwango" },
    expected: "used-org",
    owner: "dwango",
  },
  ...[
    ["api", "repos/dwango/x", "-XDELETE"],
    ["api", "repos/dwango/x", "--method=DELETE"],
    ["api", "repos/dwango/x", "-ftitle=x"],
    ["api", "repos/dwango/x", "--field=a=b"],
    ["api", "repos/dwango/x", "--input=-"],
    ["api", "repos/dwango/x", "--paginate", "--jq", ".name"],
  ].map((args) => ({
    name: `${args.join(" ")} keeps its used org API target`,
    args,
    remote: { host: "github.com", owner: "dwango" },
    expected: "used-org" as const,
    owner: "dwango",
  })),
  {
    name: "auth token has no repository owner",
    args: ["auth", "token"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "undetermined",
    cause: "no-target",
    remoteIsSelf: true,
  },
  {
    name: "an explicit URL outside a repository selects its owner",
    args: ["pr", "view", "https://github.com/w3c/y/pull/1"],
    remote: null,
    expected: "other",
    owner: "w3c",
  },
  {
    name: "an explicit URL that conflicts with the cwd remote is undetermined",
    args: ["pr", "view", "https://github.com/w3c/y/pull/1"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "undetermined",
    cause: "split",
    remoteIsSelf: true,
  },
  {
    name: "a fork uses its upstream owner",
    args: ["pr", "create"],
    remote: { host: "github.com", owner: "w3c" },
    expected: "other",
    owner: "w3c",
  },
  {
    name: "repo flag that conflicts with the cwd remote is undetermined",
    args: ["pr", "list", "-R", "dwango/x"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "undetermined",
    cause: "split",
    remoteIsSelf: true,
  },
  {
    name: "GH_REPO supplies a used org target outside a repository",
    args: ["issue", "list"],
    remote: null,
    env: { GH_REPO: "dwango/x" },
    expected: "used-org",
    owner: "dwango",
  },
  {
    name: "--owner supplies a used org target outside a repository",
    args: ["repo", "list", "--owner", "dwango"],
    remote: null,
    expected: "used-org",
    owner: "dwango",
  },
  {
    name: "URL and repo flag naming different owners is undetermined",
    args: ["pr", "view", "https://github.com/w3c/y/pull/1", "-R", "dwango/x"],
    remote: null,
    expected: "undetermined",
    cause: "split",
    remoteIsSelf: false,
  },
  {
    name: "an alias has no readable owner",
    args: ["co", "1"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "undetermined",
    cause: "unreadable",
    remoteIsSelf: true,
  },
  {
    name: "an extension has no readable owner",
    args: ["dash"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "undetermined",
    cause: "unreadable",
    remoteIsSelf: true,
  },
  {
    name: "search has no repository owner",
    args: ["search", "issues", "foo"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "undetermined",
    cause: "no-target",
    remoteIsSelf: true,
  },
  {
    name: "pr checks uses the used org remote",
    args: ["pr", "checks", "1"],
    remote: { host: "github.com", owner: "dwango" },
    expected: "used-org",
    owner: "dwango",
  },
  ...[
    ["repo", "clone", "dwango/y"],
    ["pr", "checkout", "1"],
    ["run", "watch", "1"],
    ["run", "download", "1"],
    ["release", "download", "v1"],
  ].map((args) => ({
    name: `${args.join(" ")} uses the used org owner`,
    args,
    remote: { host: "github.com", owner: "dwango" },
    expected: "used-org" as const,
    owner: "dwango",
  })),
  {
    name: "explicit URL encoded with host, owner and repo is accepted",
    args: ["api", "repos/dwango/x", "--method", "GET"],
    remote: { host: "github.com", owner: "dwango" },
    expected: "used-org",
    owner: "dwango",
  },
  {
    name: "repo flag compares owners case insensitively",
    args: ["pr", "list", "-R", "DWANGO/x"],
    remote: { host: "github.com", owner: "dwango" },
    expected: "used-org",
    owner: "dwango",
  },
  {
    name: "GH_HOST selects a foreign host",
    args: ["api", "user"],
    remote: null,
    env: { GH_HOST: "example.com" },
    expected: "other-host",
    host: "example.com",
  },
  {
    name: "host in a repo argument selects a foreign host",
    args: ["repo", "view", "example.com/o/r"],
    remote: null,
    expected: "other-host",
    host: "example.com",
  },
  {
    name: "--hostname selects a foreign host",
    args: ["api", "user", "--hostname", "example.com"],
    remote: null,
    expected: "other-host",
    host: "example.com",
  },
  {
    name: "a foreign-host remote selects a foreign host",
    args: ["pr", "list"],
    remote: { host: "example.com", owner: "o" },
    expected: "other-host",
    host: "example.com",
  },
  {
    name: "foreign URL host wins before a remote owner conflict",
    args: ["pr", "view", "https://example.com/o/r/pull/1"],
    remote: { host: "github.com", owner: "berlysia" },
    expected: "other-host",
    host: "example.com",
  },
  {
    name: "explicit token does not change foreign-host classification",
    args: ["api", "user"],
    remote: null,
    env: { GH_HOST: "example.com", GH_TOKEN: "fake-explicit-token" },
    expected: "other-host",
    host: "example.com",
  },
];

test("T1 owner cases", async (t) => {
  for (const row of cases) {
    await t.test(row.name, () => {
      const result = resolveOwner({
        args: row.args,
        env: row.env ?? {},
        remote: row.remote,
        usedOrgs: USED_ORGS,
      });
      assert.equal(result.kind, row.expected);
      if (result.kind === "undetermined") {
        if (row.cause !== undefined) assert.equal(result.cause, row.cause);
        if (row.remoteIsSelf !== undefined)
          assert.equal(result.remoteIsSelf, row.remoteIsSelf);
      }
      if (row.owner !== undefined && "owner" in result) {
        assert.equal(result.owner, row.owner);
      }
      if (row.host !== undefined && result.kind === "other-host") {
        assert.equal(result.host, row.host);
      }
    });
  }
});

test("parseRemoteUrl accepts scp, ssh and https URLs and normalizes case", () => {
  assert.deepEqual(parseRemoteUrl("git@github.com:Dwango/Dotfiles.git"), {
    host: "github.com",
    owner: "dwango",
  });
  assert.deepEqual(parseRemoteUrl("ssh://Git@GitHub.com/DwAnGo/X.git"), {
    host: "github.com",
    owner: "dwango",
  });
  assert.deepEqual(parseRemoteUrl("https://GITHUB.COM/DWANGO/x.git"), {
    host: "github.com",
    owner: "dwango",
  });
  assert.deepEqual(parseRemoteUrl("ssh://git@example.COM:2222/Org/repo.git"), {
    host: "example.com",
    owner: "org",
  });
  assert.equal(parseRemoteUrl("not a remote"), null);
});

test("split reports used org involvement", async (t) => {
  const rows: Array<[string[], string | null, boolean | null]> = [
    [["repo", "view", "cli/cli"], "dwango", true],
    [["repo", "view", "cli/cli"], "berlysia", false],
    [["pr", "view", "1", "-R", "dwango/x"], "berlysia", true],
    [["pr", "view", "1", "-R", "dwango/x"], "dwango", null],
    [["api", "repos/a/b", "--repo", "c/d"], null, false],
    [["pr", "list", "--repo", "dwango/x", "--repo", "c/d"], null, true],
  ];
  for (const [args, owner, usedOrg] of rows)
    await t.test(`${args.join(" ")} / ${owner}`, () => {
      const result = resolveOwner({
        args,
        env: {},
        remote: owner ? { host: "github.com", owner } : null,
        usedOrgs: USED_ORGS,
      });
      if (usedOrg === null) assert.equal(result.kind, "used-org");
      else {
        assert.equal(result.kind, "undetermined");
        if (result.kind === "undetermined") {
          assert.equal(result.cause, "split");
          assert.equal(result.usedOrgInvolved, usedOrg);
        }
      }
    });
});
