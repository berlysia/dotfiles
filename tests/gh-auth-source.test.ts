import assert from "node:assert/strict";
import { test } from "node:test";
import { classify } from "../home/dot_local/share/gh-auth/lib/classify.ts";
import { resolveOwner } from "../home/dot_local/share/gh-auth/lib/owner.ts";
import { selectSource } from "../home/dot_local/share/gh-auth/lib/source.ts";
import {
  DELIVERY_POLICY_QUERIES,
  isDeliveryPolicyQuery,
} from "../home/dot_local/share/gh-auth/lib/delivery-policy-queries.ts";

test("source selection follows the routing table", async (t) => {
  const rows: Array<{
    args: string[];
    remote: string | null;
    expected: string;
    human?: boolean;
    issued?: boolean;
    humanAsked?: boolean;
    merge?: boolean;
  }> = [
    { args: ["api", "user"], remote: "dwango", expected: "ghtkn" },
    {
      args: ["api", "graphql", "-f", "query={viewer{login}}"],
      remote: "dwango",
      expected: "ghtkn",
    },
    { args: ["search", "issues", "x"], remote: null, expected: "ghtkn" },
    { args: ["api", "user/orgs"], remote: null, expected: "ghtkn" },
    {
      args: ["repo", "view", "cli/cli"],
      remote: "berlysia",
      expected: "ghtkn",
    },
    {
      args: ["repo", "view", "cli/cli"],
      remote: "dwango",
      expected: "ghtkn",
    },
    { args: ["pr", "view", "1"], remote: "dwango", expected: "org" },
    {
      args: ["pr", "view", "1", "-R", "cli/cli"],
      remote: null,
      expected: "ghtkn",
    },
    // A named target that differs from the cwd remote is a split, not
    // "other": an AI's unapproved write there still needs approval.
    {
      args: ["issue", "create", "-R", "cli/cli", "-t", "x"],
      remote: "berlysia",
      expected: "approval",
    },
    {
      args: ["issue", "create", "-R", "cli/cli", "-t", "x"],
      remote: null,
      expected: "pat",
    },
    {
      args: ["api", "repos/cli/cli"],
      remote: "berlysia",
      issued: true,
      expected: "org",
    },
    {
      args: ["api", "repos/cli/cli"],
      remote: null,
      issued: true,
      expected: "org",
    },
    ...(
      [
        ["dwango", "org"],
        [null, "org"],
        ["berlysia", "org"],
      ] as const
    ).map(([remote, expected]) => ({
      args: ["pr", "view", "1", "-R", "dwango/x"],
      remote,
      expected,
    })),
    {
      args: ["api", "--method", "GET", "user"],
      remote: null,
      expected: "ghtkn",
    },
    { args: ["api", "user", "-X", "POST"], remote: null, expected: "approval" },
    { args: ["co", "1"], remote: null, human: true, expected: "pat" },
    { args: ["api", "user"], remote: "berlysia", expected: "ghtkn" },
    {
      args: ["pr", "view", "1", "-R", "bad repo"],
      remote: null,
      human: true,
      expected: "pat",
    },
    {
      args: ["repo", "view", "cli/cli"],
      remote: "berlysia",
      human: true,
      humanAsked: true,
      expected: "confirm-human",
    },
    {
      args: ["api", "repos/cli/cli"],
      remote: null,
      human: true,
      humanAsked: true,
      expected: "confirm-human",
    },
    { args: ["pr", "merge", "1"], remote: "dwango", expected: "approval" },
    {
      args: ["pr", "merge", "1"],
      remote: "dwango",
      merge: true,
      expected: "org",
    },
    {
      args: ["api", "user", "-X", "POST"],
      remote: "dwango",
      expected: "approval",
    },
  ];
  for (const row of rows)
    await t.test(
      `${row.args.join(" ")} / ${row.remote} / ${row.expected}`,
      () => {
        const owner = resolveOwner({
          args: row.args,
          access: classify(row.args),
          env: {},
          remote: row.remote ? { host: "github.com", owner: row.remote } : null,
          usedOrgs: ["dwango"],
        });
        if (owner.kind === "other-host") throw new Error("unexpected host");
        const decision = selectSource({
          owner,
          access: classify(row.args),
          human: row.human ?? false,
          approved: row.issued ?? false,
          humanAsked: row.humanAsked ?? false,
          deliveryPolicyMerge: row.merge ?? false,
        });
        assert.equal(
          "source" in decision ? decision.source : decision.stop,
          row.expected,
        );
      },
    );
});

test("private reach warnings are part of the source decision", async (t) => {
  const rows: Array<{
    args: string[];
    source: string;
    warning?: RegExp;
    usedOrgs?: string[];
    remote?: "unreadable";
    requested?: "mine";
  }> = [
    {
      args: ["search", "code", "foo", "--owner", "acme", "--owner", "other"],
      source: "pat",
      warning: /PAT.*acme.*other/,
    },
    {
      args: ["search", "issues", "x"],
      source: "ghtkn",
      warning: /App token.*search/,
    },
    {
      args: ["api", "search/issues?q=x"],
      source: "ghtkn",
      warning: /App token.*search/,
    },
    {
      args: ["api", "-X", "GET", "search/issues", "-f", "q=x"],
      source: "ghtkn",
      warning: /App token.*search/,
    },
    { args: ["search", "issues", "x"], source: "ghtkn", usedOrgs: [] },
    { args: ["search", "issues", "x", "--owner", "other"], source: "ghtkn" },
    { args: ["search", "repos", "org:acme"], source: "org" },
    {
      args: [
        "api",
        "graphql",
        "-f",
        'query={repository(owner:"acme",name:"x"){name}}',
      ],
      source: "ghtkn",
      warning: /App token.*acme.*GraphQL/,
    },
    {
      args: [
        "api",
        "graphql",
        "-f",
        "query=query($o:String!){organization(login:$o){name}}",
        "-F",
        "o=acme",
      ],
      source: "ghtkn",
      warning: /App token.*acme.*GraphQL/,
    },
    {
      args: ["pr", "list"],
      source: "ghtkn",
      remote: "unreadable",
      warning: /remote.*could not be read/,
    },
    { args: ["pr", "list"], source: "ghtkn" },
    { args: ["api", "user"], source: "ghtkn", remote: "unreadable" },
    {
      args: ["api", "graphql", "-f", "query={viewer{login}}"],
      source: "ghtkn",
    },
    { args: ["api", "user"], source: "ghtkn" },
    { args: ["search", "issues", "x"], source: "ghtkn", requested: "mine" },
    {
      args: ["pr", "list", "-R", "acme/x"],
      source: "org",
      remote: "unreadable",
    },
  ];
  for (const row of rows)
    await t.test(
      `${row.args.join(" ")} / ${row.remote ?? "none"} / ${row.requested ?? "auto"}`,
      () => {
        const access = classify(row.args);
        const owner = resolveOwner({
          args: row.args,
          access,
          env: {},
          remote: row.remote ? { kind: row.remote } : null,
          usedOrgs: row.usedOrgs ?? ["acme"],
        });
        if (owner.kind === "other-host") throw new Error("unexpected host");
        const decision = selectSource({
          owner,
          access,
          human: false,
          approved: false,
          humanAsked: false,
          deliveryPolicyMerge: false,
          requested: row.requested,
        });
        assert.equal("source" in decision && decision.source, row.source);
        assert.equal(decision.warnings.length, row.warning ? 1 : 0);
        if (row.warning) {
          assert.match(decision.warnings[0] ?? "", row.warning);
          assert.match(decision.warnings[0] ?? "", /^gh-auth: /);
          assert.doesNotMatch(decision.warnings[0] ?? "", /[\r\n]/);
          assert.match(decision.warnings[0] ?? "", /GH_AUTH_SOURCE=org/);
        }
      },
    );
});

test("split reads and explicit source requests", async (t) => {
  const rows: Array<{
    args: string[];
    expected: string;
    requested?: "mine" | "pat" | "org";
    approved?: boolean;
    human?: boolean;
    humanAsked?: boolean;
    warning?: RegExp;
  }> = [
    {
      args: ["search", "code", "foo", "--owner", "acme", "--owner", "berlysia"],
      expected: "org",
    },
    {
      args: ["search", "code", "foo", "--owner", "acme", "--owner", "other"],
      expected: "pat",
    },
    {
      args: [
        "search",
        "code",
        "foo",
        "--owner",
        "berlysia",
        "--owner",
        "other",
      ],
      expected: "ghtkn",
    },
    {
      args: ["issue", "create", "--repo", "acme/x", "--repo", "berlysia/y"],
      expected: "approval",
    },
    ...(["mine", "pat", "org"] as const).map((requested) => ({
      args: ["issue", "create", "-R", "acme/x", "-t", "x"],
      expected: "approval",
      requested,
      warning: /GH_AUTH_SOURCE.*writes/,
    })),
    {
      args: ["issue", "create", "-R", "other/y", "-t", "x"],
      expected: "pat",
      requested: "org",
      warning: /GH_AUTH_SOURCE.*writes/,
    },
    {
      args: ["myalias", "--help"],
      expected: "approval",
      requested: "org",
      warning: /aliases.*extensions/,
    },
    {
      args: ["api", "graphql", "-f", "query={viewer{login}}"],
      expected: "approval",
      requested: "org",
    },
    {
      args: ["api", "graphql", "-f", "query={viewer{login}}"],
      expected: "org",
      requested: "org",
      approved: true,
    },
    {
      args: ["api", "graphql", "-f", "query={viewer{login}}"],
      expected: "org",
      requested: "org",
      human: true,
      humanAsked: true,
    },
    { args: ["api", "repos/acme/x"], expected: "org", requested: "org" },
    { args: ["api", "user"], expected: "pat", requested: "pat" },
    {
      args: ["pr", "list", "-R", "acme/x"],
      expected: "ghtkn",
      requested: "mine",
    },
  ];
  for (const row of rows)
    await t.test(`${row.requested ?? "auto"} ${row.args.join(" ")}`, () => {
      const access = classify(row.args);
      const owner = resolveOwner({
        args: row.args,
        access,
        env: {},
        remote: null,
        usedOrgs: ["acme"],
      });
      if (owner.kind === "other-host") throw new Error("unexpected host");
      const decision = selectSource({
        owner,
        access,
        human: row.human ?? false,
        approved: row.approved ?? false,
        humanAsked: row.humanAsked ?? false,
        deliveryPolicyMerge: false,
        requested: row.requested,
      });
      assert.equal(
        "source" in decision ? decision.source : decision.stop,
        row.expected,
      );
      if (row.warning) assert.match(decision.warnings.join("\n"), row.warning);
    });
});

test("delivery-policy's marked GraphQL reads of a used org use the org token", async (t) => {
  const [first] = [...DELIVERY_POLICY_QUERIES];
  const fixed = [
    "api",
    "graphql",
    "-f",
    `query=${first}`,
    "-f",
    "owner=acme",
    "-f",
    "name=app",
    "-F",
    "number=5",
  ];
  const rows: Array<{
    name: string;
    args: string[];
    marked: boolean;
    usedOrgs?: string[];
    expected: string;
  }> = [
    { name: "fixed query, marked", args: fixed, marked: true, expected: "org" },
    {
      name: "fixed query, unmarked",
      args: fixed,
      marked: false,
      expected: "ghtkn",
    },
    {
      name: "fixed query, marked, owner not a used org",
      args: fixed,
      marked: true,
      usedOrgs: ["other"],
      expected: "ghtkn",
    },
    {
      name: "any other read query, marked",
      args: [
        "api",
        "graphql",
        "-f",
        'query={repository(owner:"acme",name:"app"){object(expression:"HEAD:README"){id}}}',
      ],
      marked: true,
      expected: "ghtkn",
    },
    {
      name: "a mutation, marked",
      args: [
        "api",
        "graphql",
        "-f",
        'query=mutation{addStar(input:{starrableId:"acme"}){clientMutationId}}',
      ],
      marked: true,
      expected: "approval",
    },
    {
      name: "fixed query with an extra flag, marked",
      args: [...fixed, "--jq", ".data"],
      marked: true,
      expected: "ghtkn",
    },
  ];
  for (const row of rows)
    await t.test(row.name, () => {
      const access = classify(row.args);
      const owner = resolveOwner({
        args: row.args,
        access,
        env: {},
        remote: null,
        usedOrgs: row.usedOrgs ?? ["acme"],
      });
      if (owner.kind === "other-host") throw new Error("unexpected host");
      // As route.ts computes it.
      const deliveryPolicyRead =
        row.marked && access === "read" && isDeliveryPolicyQuery(row.args);
      const decision = selectSource({
        owner,
        access,
        human: false,
        approved: false,
        humanAsked: false,
        deliveryPolicyMerge: false,
        deliveryPolicyRead,
      });
      assert.equal(
        "source" in decision ? decision.source : decision.stop,
        row.expected,
      );
      if (row.expected === "org") assert.deepEqual(decision.warnings, []);
    });
});

test("isDeliveryPolicyQuery takes only fields, one fixed query and its variables", () => {
  const [first] = [...DELIVERY_POLICY_QUERIES];
  assert.equal(
    isDeliveryPolicyQuery(["api", "graphql", "-f", `query=${first}`]),
    true,
  );
  assert.equal(
    isDeliveryPolicyQuery([
      "api",
      "graphql",
      "-f",
      `query=${first}`,
      "-f",
      `query=${first}`,
    ]),
    false,
  );
  assert.equal(
    isDeliveryPolicyQuery([
      "api",
      "graphql",
      "-f",
      `query=${first}`,
      "-F",
      "owner=@file",
    ]),
    false,
  );
  assert.equal(
    isDeliveryPolicyQuery([
      "api",
      "graphql",
      "-f",
      `query=${first}`,
      "-f",
      "after=x",
    ]),
    false,
  );
  assert.equal(
    isDeliveryPolicyQuery(["api", "graphql", "--input", "body.json"]),
    false,
  );
  assert.equal(isDeliveryPolicyQuery(["api", "user"]), false);
});
