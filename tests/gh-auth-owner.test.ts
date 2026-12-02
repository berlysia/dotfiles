import assert from "node:assert/strict";
import { test } from "node:test";
import { classify } from "../home/dot_local/share/gh-auth/lib/classify.ts";
import {
  parseRemoteUrl,
  readRemote,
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
    expected: "other",
    owner: "w3c",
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
    expected: "other",
    owner: "w3c",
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
    expected: "used-org",
    owner: "dwango",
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
    name: "repo create with a bare name targets the authenticated user",
    args: ["repo", "create", "foo", "--private"],
    remote: null,
    expected: "self",
    owner: "berlysia",
  },
  {
    name: "repo create skips its own value flags before the name",
    args: ["repo", "create", "-d", "desc", "-p", "acme/tmpl", "foo"],
    remote: null,
    expected: "self",
    owner: "berlysia",
  },
  {
    name: "repo create names the source dir only through --source",
    args: ["repo", "create", "--source", ".", "--private"],
    remote: null,
    expected: "undetermined",
    cause: "no-target",
  },
  {
    name: "repo create with OWNER/NAME targets that owner",
    args: ["repo", "create", "dwango/foo"],
    remote: null,
    expected: "used-org",
    owner: "dwango",
  },
  {
    name: "repo create without a name stays undetermined (interactive owner)",
    args: ["repo", "create"],
    remote: null,
    expected: "undetermined",
    cause: "no-target",
  },
  {
    name: "repo create with a bare name keeps the write split against another remote",
    args: ["repo", "create", "foo"],
    remote: { host: "github.com", owner: "dwango" },
    expected: "undetermined",
    cause: "split",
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
        access: classify(row.args),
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
    [["repo", "view", "cli/cli"], "dwango", null],
    [["repo", "view", "cli/cli"], "berlysia", null],
    [["pr", "view", "1", "-R", "dwango/x"], "berlysia", null],
    [["pr", "view", "1", "-R", "dwango/x"], "dwango", null],
    [["api", "repos/a/b", "--repo", "c/d"], null, false],
    [["pr", "list", "--repo", "dwango/x", "--repo", "c/d"], null, true],
  ];
  for (const [args, owner, usedOrg] of rows)
    await t.test(`${args.join(" ")} / ${owner}`, () => {
      const result = resolveOwner({
        args,
        access: classify(args),
        env: {},
        remote: owner ? { host: "github.com", owner } : null,
        usedOrgs: USED_ORGS,
      });
      if (usedOrg === null)
        assert.equal(result.kind, args[0] === "repo" ? "other" : "used-org");
      else {
        assert.equal(result.kind, "undetermined");
        if (result.kind === "undetermined") {
          assert.equal(result.cause, "split");
          assert.equal(result.usedOrgInvolved, usedOrg);
        }
      }
    });
});

test("read reach owners and search qualifiers", async (t) => {
  const rows: Array<[string[], string, (string | null)?, NodeJS.ProcessEnv?]> =
    [
      [
        ["search", "code", "foo", "--owner", "acme", "--owner", "berlysia"],
        "split",
      ],
      [
        ["search", "code", "foo", "--owner", "ACME", "--owner", "berlysia"],
        "split",
      ],
      [["search", "code", "foo", "--owner", "acme"], "used-org", "other"],
      [["pr", "list", "-R", "acme/x"], "used-org", "berlysia"],
      [["repo", "list", "acme"], "used-org", "other"],
      [["api", "repos/acme/x"], "used-org", "other"],
      [["issue", "create", "-R", "cli/cli", "-t", "x"], "split", "berlysia"],
      [["issue", "create", "-R", "acme/x", "-t", "x"], "split", "other"],
      [["pr", "list"], "used-org", "acme"],
      [["pr", "list"], "used-org", "other", { GH_REPO: "acme/x" }],
      [
        ["search", "code", "foo", "--owner", "acme", "--owner", "berlysia"],
        "split",
        "other",
      ],
      ...[
        "org:acme OR foo",
        "org:acme OR org:other",
        "(org:acme foo)",
        "org:acme OR org:berlysia",
      ].map((q): [string[], string] => [["search", "code", q], "no-target"]),
      [
        ["api", "-X", "GET", "search/code", "-f", "q=org:acme OR foo"],
        "no-target",
      ],
      [["search", "code", "https://github.com/acme/x"], "no-target"],
      [["pr", "view", "https://github.com/acme/x/pull/1"], "used-org"],
      [
        ["issue", "list", "--search", "https://github.com/acme/x"],
        "other",
        "other",
      ],
      [["repo", "list", "--topic", "acme"], "no-target"],
      ...[
        "org:acme%20OR%20repo:other/x",
        "org:acme+OR+foo",
        "%28org:acme%20foo%29",
        "org:acme%ZZ",
      ].map((q): [string[], string] => [
        ["api", `search/code?q=${q}`],
        "no-target",
      ]),
      [["api", "search/code?q=org%3Aacme+foo"], "used-org"],
      [
        ["search", "code", "foo", "--owner", "acme", "--owner", "other"],
        "split",
      ],
      [["search", "repos", "org:acme"], "used-org"],
      [["search", "code", "org:other foo", "--owner", "acme"], "split"],
      [["api", "search/code?q=org:acme+foo"], "used-org"],
      [["api", "search/code", "-f", "q=org:acme+foo"], "used-org"],
      [["api", "search/code", "-F", "q=org:acme+foo"], "used-org"],
      [["api", "search/code", "--raw-field=q=org:acme"], "used-org"],
      [["api", "search/code", "-f", "q=org:other", "-f", "q2=x"], "other"],
      [["search", "issues", "bug -org:acme"], "no-target"],
      [["api", "search/issues?q=bug+-org:acme"], "no-target"],
      [["api", "search/issues", "-f", "q=-org:acme"], "no-target"],
      [["search", "issues", "org:berlysia -org:acme"], "self"],
      [["search", "issues", "NOT org:acme"], "no-target"],
      [["search", "issues", "x"], "no-target"],
      [["repo", "list", "acme"], "used-org"],
      [["repo", "list", "acme", "-L", "5"], "used-org"],
      [["repo", "list", "-L", "5", "acme"], "used-org"],
      [["repo", "list", "--language", "go"], "no-target"],
      [["repo", "list"], "no-target"],
      [["repo", "list", "acme/x"], "no-target"],
      [["repo", "list", "https://github.com/acme/x"], "no-target"],
      [["repo", "list", "--archived", "acme"], "used-org"],
      [["search", "issues", "x", "--commenter", "org:acme"], "no-target"],
      [["search", "commits", "x", "--author-name", "org:acme"], "no-target"],
      [["search", "repos", "--archived", "org:acme"], "used-org"],
      [["search", "prs", "--merged", "org:acme"], "used-org"],
      [["search", "issues", "nothing org:acme"], "used-org"],
      [["search", "code", '"foo org:acme bar"'], "no-target"],
      [["issue", "list", "-S", "https://github.com/acme/x"], "other", "other"],
      [
        ["api", "repos/acme/x", "--hostname", "github.com.evil.com"],
        "other-host",
      ],
      [["api", "repos/acme/x", "--hostname", "GitHub.com"], "used-org"],
    ];
  for (const [args, expected, remoteOwner, env] of rows)
    await t.test(`${args.join(" ")} / ${remoteOwner ?? "none"}`, () => {
      const result = resolveOwner({
        args,
        access: classify(args),
        env: env ?? {},
        remote: remoteOwner ? { host: "github.com", owner: remoteOwner } : null,
        usedOrgs: ["acme"],
      });
      assert.equal(
        result.kind === "undetermined" ? result.cause : result.kind,
        expected,
      );
      if (result.kind === "undetermined" && result.cause === "split") {
        const explicit = args[0] === "search";
        assert.deepEqual(
          result.owners,
          explicit
            ? ["acme", args.includes("berlysia") ? "berlysia" : "other"]
            : args.includes("acme/x")
              ? ["acme", "other"]
              : ["cli", "berlysia"],
        );
        assert.equal(
          result.allTrusted,
          result.owners.every((o) => ["acme", "berlysia"].includes(o)),
        );
        assert.deepEqual(
          result.usedOrgOwners,
          result.owners.filter((o) => o === "acme"),
        );
        assert.deepEqual(
          result.selfOwners,
          result.owners.filter((o) => o === "berlysia"),
        );
        assert.deepEqual(
          result.otherOwners,
          result.owners.filter((o) => !["acme", "berlysia"].includes(o)),
        );
      }
    });
});

test("repo list skips every value flag shown by gh help", async (t) => {
  for (const flag of [
    "-L",
    "--limit",
    "-l",
    "--language",
    "--topic",
    "--visibility",
    "--json",
    "-q",
    "--jq",
    "-t",
    "--template",
  ])
    for (const args of [
      ["repo", "list", flag, "acme"],
      ["repo", "list", `${flag}acme`].filter(() => flag.length === 2),
      ["repo", "list", `${flag}=acme`].filter(() => flag.startsWith("--")),
    ]) {
      if (args.length === 0) continue;
      await t.test(args.join(" "), () => {
        const result = resolveOwner({
          args,
          access: "read",
          env: {},
          remote: null,
          usedOrgs: ["acme"],
        });
        assert.equal(result.kind, "undetermined");
        if (result.kind === "undetermined")
          assert.equal(result.cause, "no-target");
      });
    }
});

test("remote states distinguish absence, timeout and partial config failure", async (t) => {
  const list =
    "origin\tgit@github.com:other/x.git (fetch)\ngithub\tgit@github.com:berlysia/x.git (fetch)\nupstream\tgit@github.com:acme/x.git (fetch)\n";
  const rows = [
    {
      name: "outside repo",
      listStatus: 128,
      stderr: "fatal: not a git repository",
      expected: "none",
    },
    { name: "empty repo remotes", list: "", expected: "none" },
    { name: "remote timeout", listStatus: null, expected: "unreadable" },
    { name: "remote error", listStatus: 2, expected: "unreadable" },
    { name: "no gh-resolved match", configStatus: 1, expected: "present" },
    { name: "config error", configStatus: 2, expected: "unreadable" },
    { name: "config timeout", configStatus: null, expected: "unreadable" },
    {
      name: "resolved base",
      config: "remote.origin.gh-resolved base\n",
      expected: "present",
    },
  ];
  for (const row of rows)
    await t.test(row.name, () => {
      const state = readRemote("/unused", (args) => ({
        status:
          args[0] === "remote"
            ? "listStatus" in row
              ? row.listStatus
              : 0
            : "configStatus" in row
              ? row.configStatus
              : 0,
        stdout: args[0] === "remote" ? (row.list ?? list) : (row.config ?? ""),
        stderr: row.stderr ?? "",
      }));
      assert.equal(state.kind, row.expected);
      if (state.kind === "present")
        assert.equal(state.remote.owner, row.config ? "other" : "acme");
      const result = resolveOwner({
        args: ["pr", "list"],
        access: "read",
        env: {},
        remote: state,
        usedOrgs: ["acme"],
      });
      assert.equal(result.remoteState, row.expected);
      assert.equal(result.repoScoped, true);
      if (row.expected !== "present") {
        assert.equal(result.kind, "undetermined");
        if (result.kind === "undetermined")
          assert.equal(result.cause, "no-target");
      }
      const api = resolveOwner({
        args: ["api", "user"],
        access: "read",
        env: {},
        remote: state,
        usedOrgs: ["acme"],
      });
      assert.equal(api.repoScoped, false);
    });
  for (const names of [["github", "origin"], ["origin"]]) {
    const state = readRemote("/unused", (args) => ({
      status: args[0] === "remote" ? 0 : 1,
      stdout:
        args[0] === "remote"
          ? list
              .split("\n")
              .filter((line) =>
                names.some((name) => line.startsWith(`${name}\t`)),
              )
              .join("\n")
          : "",
      stderr: "",
    }));
    assert.equal(state.kind, "present");
    if (state.kind === "present")
      assert.equal(
        state.remote.owner,
        names[0] === "github" ? "berlysia" : "other",
      );
  }
});

test("warning context contains search kind and GraphQL variable orgs", () => {
  for (const [args, callKind, orgs] of [
    [["search", "issues", "x"], "search", []],
    [["api", "search/code?q=x"], "search", []],
    [
      [
        "api",
        "graphql",
        "-f",
        'query={repository(owner:"ACME",name:"x"){name}}',
      ],
      "graphql",
      ["acme"],
    ],
    [
      [
        "api",
        "graphql",
        "-f",
        "query=query($o:String!){organization(login:$o){name}}",
        "-F",
        "o=acme",
      ],
      "graphql",
      ["acme"],
    ],
    [
      ["api", "graphql", "-f", "query={viewer{login}}", "-f", "x=acme-other"],
      "graphql",
      [],
    ],
    [["api", "user"], "other", []],
  ] as const) {
    const result = resolveOwner({
      args,
      access: "read",
      env: {},
      remote: null,
      usedOrgs: ["acme"],
    });
    assert.equal(result.callKind, callKind);
    assert.equal(result.hasUsedOrgs, true);
    assert.deepEqual(result.graphqlOrgs, orgs);
  }
});
