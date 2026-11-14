import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFakeBin } from "../../home/dot_claude/hooks/tests/support/fake-bin.ts";
import { setup, assertGhRan } from "../gh-auth-wrapper-fixture.mjs";

let ctx;
const invoke = (args, options) => ctx.invoke(args, options);

before(async () => {
  ctx = await setup();
});

after(async () => {
  if (ctx) await ctx.dispose();
});

describe("private reach warning output", () => {
  const rows = [
    {
      args: ["search", "code", "foo", "--owner", "acme", "--owner", "other"],
      kind: "pat",
      warning: /PAT.*acme.*other/,
    },
    {
      args: ["search", "issues", "x"],
      kind: "ghtkn",
      warning: /App token.*search/,
    },
    {
      args: ["api", "search/issues?q=x"],
      kind: "ghtkn",
      warning: /App token.*search/,
    },
    {
      args: ["api", "-X", "GET", "search/issues", "-f", "q=x"],
      kind: "ghtkn",
      warning: /App token.*search/,
    },
    { args: ["search", "issues", "x"], kind: "ghtkn", orgs: [] },
    { args: ["search", "issues", "x", "--owner", "other"], kind: "ghtkn" },
    { args: ["search", "repos", "org:acme"], kind: "org" },
    {
      args: [
        "api",
        "graphql",
        "-f",
        'query={repository(owner:"acme",name:"x"){name}}',
      ],
      kind: "ghtkn",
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
      kind: "ghtkn",
      warning: /App token.*acme.*GraphQL/,
    },
    {
      args: ["pr", "list"],
      kind: "ghtkn",
      brokenRemote: true,
      warning: /remote.*could not be read/,
    },
    { args: ["pr", "list"], kind: "ghtkn" },
    { args: ["api", "graphql", "-f", "query={viewer{login}}"], kind: "ghtkn" },
    { args: ["api", "user"], kind: "ghtkn" },
    { args: ["api", "user"], kind: "ghtkn", brokenRemote: true },
    {
      args: ["search", "issues", "x"],
      kind: "ghtkn",
      env: { GH_AUTH_SOURCE: "mine" },
    },
  ];
  for (const [i, row] of rows.entries())
    it(`${i}: ${row.args.join(" ")}`, async () => {
      const orgs = readFileSync(ctx.orgsFile, "utf8");
      writeFileSync(
        ctx.orgsFile,
        JSON.stringify({ orgs: row.orgs ?? ["acme"] }),
      );
      const env = { ...row.env };
      const brokenBin = join(ctx.root, "broken-remote");
      if (row.brokenRemote) {
        mkdirSync(brokenBin, { recursive: true });
        writeFakeBin(
          join(brokenBin, "git"),
          "#!/bin/sh\nprintf 'remote failed\\n' >&2\nexit 2\n",
        );
        env.PATH = `${brokenBin}:${ctx.env.PATH}`;
      }
      try {
        const result = await invoke(row.args, { env });
        assertGhRan(result, row.kind);
        const lines = result.stderr.trim().split("\n").filter(Boolean);
        assert.equal(lines.length, row.warning ? 1 : 0, result.stderr);
        if (row.warning) {
          assert.match(lines[0], /^gh-auth: /);
          assert.match(lines[0], row.warning);
          assert.match(lines[0], /GH_AUTH_SOURCE=org/);
        }
      } finally {
        writeFileSync(ctx.orgsFile, orgs);
      }
    });

  it("preserves gh stdout and exit status when warning", async () => {
    const args = ["search", "issues", "x"];
    const normal = await invoke(args, {
      env: { GH_AUTH_SOURCE: "mine", FAKE_GH_EXIT: "23" },
    });
    const warning = await invoke(args, { env: { FAKE_GH_EXIT: "23" } });
    assert.equal(normal.status, 23);
    assert.equal(warning.status, normal.status);
    assert.equal(warning.stdout, normal.stdout);
    assert.equal(normal.stderr, "");
    assert.match(warning.stderr, /^gh-auth: /);
  });
});
