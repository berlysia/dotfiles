import assert from "node:assert/strict";
import { test } from "node:test";
import { classify } from "../home/dot_local/share/gh-auth/lib/classify.ts";
import { resolveOwner } from "../home/dot_local/share/gh-auth/lib/owner.ts";
import { selectSource } from "../home/dot_local/share/gh-auth/lib/source.ts";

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
      expected: "default",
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
      expected: "default",
    },
    {
      args: ["api", "repos/cli/cli"],
      remote: "berlysia",
      issued: true,
      // split read with no company: the approval value only gates writes.
      expected: "ghtkn",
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
        ["berlysia", "default"],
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
    { args: ["co", "1"], remote: null, human: true, expected: "default" },
    { args: ["api", "user"], remote: "berlysia", expected: "ghtkn" },
    {
      args: ["pr", "view", "1", "-R", "bad repo"],
      remote: null,
      human: true,
      expected: "default",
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
          env: {},
          remote: row.remote ? { host: "github.com", owner: row.remote } : null,
          companyOrgs: ["dwango"],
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
