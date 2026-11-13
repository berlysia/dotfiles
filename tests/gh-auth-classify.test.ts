import assert from "node:assert/strict";
import { test } from "node:test";
import { classify } from "../home/dot_local/share/gh-auth/lib/classify.ts";

const cases: Array<{
  name: string;
  args: string[];
  expected: "read" | "write";
}> = [
  { name: "pr list", args: ["pr", "list"], expected: "read" },
  { name: "pr create", args: ["pr", "create"], expected: "write" },
  { name: "repo view", args: ["repo", "view", "w3c/y"], expected: "read" },
  { name: "api user", args: ["api", "user"], expected: "read" },
  {
    name: "graphql query field is a read",
    args: ["api", "graphql", "-f", "query=query{viewer{login}}"],
    expected: "read",
  },
  {
    name: "graphql field from a file is a write",
    args: ["api", "graphql", "-F", "query=@f.graphql"],
    expected: "write",
  },
  {
    name: "graphql mutation field is a write",
    args: ["api", "graphql", "-f", "query=mutation{...}"],
    expected: "write",
  },
  {
    name: "api input is a write",
    args: ["api", "repos/dwango/x/issues", "--input", "-"],
    expected: "write",
  },
  {
    name: "api input is a write for the used org target too",
    args: ["api", "repos/dwango/x/issues", "--input", "-"],
    expected: "write",
  },
  {
    name: "explicit GET method is classified as a read",
    args: ["api", "repos/dwango/x", "-X", "GET"],
    expected: "read",
  },
  {
    name: "method override header is a write",
    args: ["api", "repos/dwango/x", "-H", "X-HTTP-Method-Override: POST"],
    expected: "write",
  },
  { name: "auth token", args: ["auth", "token"], expected: "write" },
  {
    name: "pr view by URL",
    args: ["pr", "view", "https://github.com/w3c/y/pull/1"],
    expected: "read",
  },
  {
    name: "pr view by URL with a cwd remote",
    args: ["pr", "view", "https://github.com/w3c/y/pull/1"],
    expected: "read",
  },
  {
    name: "pr create on an upstream fork",
    args: ["pr", "create"],
    expected: "write",
  },
  {
    name: "pr list with repo flag",
    args: ["pr", "list", "-R", "dwango/x"],
    expected: "read",
  },
  { name: "issue list", args: ["issue", "list"], expected: "read" },
  {
    name: "repo list with owner flag",
    args: ["repo", "list", "--owner", "dwango"],
    expected: "read",
  },
  {
    name: "pr view with URL and repo flag",
    args: ["pr", "view", "https://github.com/w3c/y/pull/1", "-R", "dwango/x"],
    expected: "read",
  },
  { name: "alias", args: ["co"], expected: "write" },
  { name: "extension", args: ["dash"], expected: "write" },
  {
    name: "search issues",
    args: ["search", "issues", "foo"],
    expected: "read",
  },
  { name: "pr checks", args: ["pr", "checks", "1"], expected: "read" },
  { name: "repo clone", args: ["repo", "clone", "dwango/y"], expected: "read" },
  { name: "pr checkout", args: ["pr", "checkout", "1"], expected: "read" },
  { name: "run watch", args: ["run", "watch", "1"], expected: "read" },
  { name: "run download", args: ["run", "download", "1"], expected: "read" },
  {
    name: "release download",
    args: ["release", "download", "v1"],
    expected: "read",
  },
  {
    name: "api explicit GET method long form",
    args: ["api", "repos/dwango/x", "--method", "GET"],
    expected: "read",
  },
  {
    name: "api attached DELETE short method",
    args: ["api", "repos/dwango/x", "-XDELETE"],
    expected: "write",
  },
  {
    name: "api equals DELETE long method",
    args: ["api", "repos/dwango/x", "--method=DELETE"],
    expected: "write",
  },
  {
    name: "api attached short field",
    args: ["api", "repos/dwango/x", "-ftitle=x"],
    expected: "write",
  },
  {
    name: "api long field",
    args: ["api", "repos/dwango/x", "--field=a=b"],
    expected: "write",
  },
  {
    name: "api equals input",
    args: ["api", "repos/dwango/x", "--input=-"],
    expected: "write",
  },
  {
    name: "api read flags do not require approval",
    args: ["api", "repos/dwango/x", "--paginate", "--jq", ".name"],
    expected: "read",
  },
  {
    name: "pr create is not misclassified by a flag value named list",
    args: ["pr", "create", "--title", "list"],
    expected: "write",
  },
  {
    name: "used org target comparisons are case insensitive in owner parsing",
    args: ["pr", "list", "-R", "DWANGO/x"],
    expected: "read",
  },
  {
    name: "foreign GH_HOST still classifies command access",
    args: ["api", "user"],
    expected: "read",
  },
  {
    name: "foreign host repo argument still classifies command access",
    args: ["repo", "view", "example.com/o/r"],
    expected: "read",
  },
  {
    name: "foreign --hostname still classifies command access",
    args: ["api", "user", "--hostname", "example.com"],
    expected: "read",
  },
  {
    name: "foreign remote still classifies command access",
    args: ["pr", "list"],
    expected: "read",
  },
  {
    name: "foreign URL still classifies command access",
    args: ["pr", "view", "https://example.com/o/r/pull/1"],
    expected: "read",
  },
  {
    name: "foreign host with explicit token still classifies access",
    args: ["api", "user"],
    expected: "read",
  },
];

test("T2 read/write cases", async (t) => {
  for (const row of cases) {
    await t.test(row.name, () => {
      assert.equal(classify(row.args), row.expected);
    });
  }
});

test("explicit API methods and field safety", async (t) => {
  const rows: Array<[string[], "read" | "write"]> = [
    [["api", "--method", "GET", "user"], "read"],
    [["api", "--method=GET", "user"], "read"],
    [["api", "-XGET", "repos/a/b/issues", "-f", "state=open"], "read"],
    [["api", "-X", "get", "user"], "read"],
    [["api", "--method", "GET", "user", "--input", "f"], "write"],
    [["api", "-X", "GET", "-X", "POST", "user"], "write"],
    [["api", "--method", "POST", "user"], "write"],
    [["api", "user", "-f", "a=b"], "write"],
    [["api", "-X", "GET", "graphql", "-f", "query=mutation{x}"], "write"],
    [["api", "-X", "GET", "graphql", "-f", "query={viewer{login}}"], "write"],
    [["api", "-X", "GET", "user", "-F", "k=@f"], "write"],
    [["api", "-X", "GET", "user", "--field=k=@f"], "write"],
    [["api", "-X", "GET", "user", "-f", "k=@f"], "read"],
    [["api", "-X", "GET", "graphql", "-F", "query=@file"], "write"],
    [
      ["api", "-X", "GET", "user", "-H", "X-HTTP-Method-Override: POST"],
      "write",
    ],
    [
      ["api", "-X", "GET", "user", "-H", "Accept: application/vnd.github+json"],
      "read",
    ],
    [["api", "-X", "GET", "-X", "GET", "user"], "read"],
    [["api", "user", "--method"], "write"],
  ];
  for (const [args, expected] of rows)
    await t.test(args.join(" "), () => assert.equal(classify(args), expected));
});

test("read reach classification guards", async (t) => {
  const rows: Array<[string[], "read" | "write"]> = [
    [["api", "repos/acme/x", "--hostname", "github.com"], "read"],
    [["api", "repos/acme/x", "--hostname=github.com"], "read"],
    [
      ["api", "repos/acme/x", "--hostname", "github.com", "-X", "POST"],
      "write",
    ],
    [["issue", "create", "-R", "acme/x", "-t", "--help", "-b", "y"], "write"],
    [["issue", "create", "-R", "acme/x", "-t", "-h"], "write"],
    [["pr", "list", "--help"], "read"],
    [["pr", "list", "--web", "--help"], "write"],
    [["--help"], "read"],
    [["issue", "create", "--help"], "read"],
    [["copilot", "--", "-p", "x"], "write"],
    [["copilot", "suggest", "x"], "write"],
    [["copilot", "--help"], "write"],
    [["agent-task", "create", "x"], "write"],
    [["agent-task", "--", "x"], "write"],
    [["agent-task", "list"], "read"],
    [["agent-task", "view", "1"], "read"],
    [["agent-task", "--help"], "read"],
    [["myalias", "--help"], "write"],
    [["myalias", "-h"], "write"],
    [["myext", "x", "--help"], "write"],
    [["pr", "--", "list"], "write"],
  ];
  for (const [args, expected] of rows)
    await t.test(args.join(" "), () => assert.equal(classify(args), expected));
});
