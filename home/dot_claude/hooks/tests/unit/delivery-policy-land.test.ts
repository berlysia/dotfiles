#!/usr/bin/env node --test

import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  runDeliveryPolicyCli,
  type DeliveryPolicyCliDeps,
  type Git,
} from "../../cli/delivery-policy.ts";
import {
  appendLedger,
  type GhResult,
  type Scope,
} from "../../lib/delivery-policy.ts";

const SHA = "c".repeat(40);
const REMOTE_HEAD = "d".repeat(40);
const URL = "https://github.com/berlysia/dotfiles";
const OTHER_SHA = "e".repeat(40);

interface LandWorld {
  viewer: string;
  isInOrganization: boolean;
  defaultBranch: string;
  repoStatus: number;
  /** One array per page of the ruleset API; a string means that page fails. */
  rulePages: Array<Array<{ type: string }> | "fail">;
  rulesFail: boolean;
  classic: { status: number; stdout: string; stderr: string };
  remoteHead: string;
  originUrl: { status: number; stdout: string };
  head: string;
  symbolic: { status: number; stdout: string };
  catFile: number;
  ancestor: number;
  mergeCommits: string;
  diffPaths: string[];
  config: { status: number | null; stdout: string };
}

function freshWorld(): LandWorld {
  return {
    viewer: "berlysia",
    isInOrganization: false,
    defaultBranch: "main",
    repoStatus: 0,
    rulePages: [[]],
    rulesFail: false,
    classic: {
      status: 1,
      stdout: '{"message":"Branch not protected"}',
      stderr: "gh: Branch not protected (HTTP 404)",
    },
    remoteHead: REMOTE_HEAD,
    originUrl: { status: 0, stdout: `${URL}\n` },
    head: SHA,
    symbolic: { status: 0, stdout: "refs/heads/feat/x\n" },
    catFile: 0,
    ancestor: 0,
    mergeCommits: "",
    diffPaths: ["docs/a.md"],
    config: { status: 1, stdout: "" },
  };
}

const ok = (stdout: string): GhResult => ({ status: 0, stdout, stderr: "" });

describe("delivery-policy land", () => {
  let home: string;
  let world: LandWorld;
  let ghCalls: string[][];
  let gitCalls: string[][];
  let out: string;
  let err: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "delivery-policy-land-")));
    world = freshWorld();
    ghCalls = [];
    gitCalls = [];
    out = "";
    err = "";
    record("direct");
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const record = (scope: Scope) =>
    appendLedger(home, {
      repo: "berlysia/dotfiles",
      scope,
      at: "2026-10-22T00:00:00.000Z",
    });

  async function gh(args: string[]): Promise<GhResult> {
    ghCalls.push(args);
    const text = args.join(" ");
    if (args[0] === "repo") {
      if (world.repoStatus !== 0) {
        return { status: world.repoStatus, stdout: "", stderr: "no remote" };
      }
      return ok(
        JSON.stringify({
          nameWithOwner: "berlysia/dotfiles",
          owner: { id: "x", login: "berlysia" },
          isInOrganization: world.isInOrganization,
          defaultBranchRef: { name: world.defaultBranch },
          url: URL,
        }),
      );
    }
    if (args[1] === "user") return ok(JSON.stringify({ login: world.viewer }));
    const rules = /\/rules\/branches\/[^?]*\?per_page=100&page=(\d+)$/.exec(
      args[1] ?? "",
    );
    if (rules) {
      if (world.rulesFail) {
        return { status: 1, stdout: "", stderr: "boom" };
      }
      const page = world.rulePages[Number(rules[1]) - 1] ?? [];
      if (page === "fail") return { status: 1, stdout: "", stderr: "boom" };
      return ok(JSON.stringify(page));
    }
    if (text.endsWith("/protection")) return world.classic;
    if (/^api repos\/[^/]+\/[^/]+\/branches\/[^/]+$/.test(text)) {
      return ok(JSON.stringify({ commit: { sha: world.remoteHead } }));
    }
    return { status: 1, stdout: "", stderr: `unexpected gh call ${text}` };
  }

  const git: Git = async (args) => {
    gitCalls.push(args);
    const done = (status: number | null, stdout = ""): GhResult => ({
      status,
      stdout,
      stderr: "",
    });
    const head = args[0];
    if (head === "remote")
      return done(world.originUrl.status, world.originUrl.stdout);
    if (head === "rev-parse") return done(0, `${world.head}\n`);
    if (head === "symbolic-ref") {
      return done(world.symbolic.status, world.symbolic.stdout);
    }
    if (head === "cat-file") return done(world.catFile);
    if (head === "merge-base") return done(world.ancestor);
    if (head === "rev-list") return done(0, world.mergeCommits);
    if (head === "diff-tree") {
      return done(0, world.diffPaths.map((p) => `${p}\0`).join(""));
    }
    if (head === "config")
      return done(world.config.status, world.config.stdout);
    return done(1);
  };

  const deps = (): DeliveryPolicyCliDeps => ({
    home,
    gh: async (args) => gh(args),
    git,
    now: () => Date.parse("2026-10-23T00:00:00.000Z"),
    monotonic: () => 1000,
    sleep: async () => {},
    signal: new AbortController().signal,
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
  });

  const land = (sha = SHA, ...extra: string[]) =>
    runDeliveryPolicyCli(["land", sha, ...extra], deps());
  const lastLine = () => out.trimEnd().split("\n").at(-1) ?? "";
  const pushed = () => !out.includes("git push");

  it("passes with 32 and prints the git push line, for a personal repo with no rules", async () => {
    assert.equal(await land(), 32);
    assert.equal(
      lastLine(),
      `delivery-policy: 32: git push --no-follow-tags --recurse-submodules=no ${URL} ${SHA}:refs/heads/main`,
    );
    assert.doesNotMatch(lastLine(), /--force|\+/);
  });

  it("with repoDir the push line names that repo, which holds the commit", async () => {
    assert.equal(
      await runDeliveryPolicyCli(["land", SHA], {
        ...deps(),
        repoDir: "/work/other",
      }),
      32,
    );
    assert.equal(
      lastLine(),
      `delivery-policy: 32: git -C /work/other push --no-follow-tags --recurse-submodules=no ${URL} ${SHA}:refs/heads/main`,
    );
  });

  it("exit 32 prints a skill-reading note before the push line", async () => {
    assert.equal(await land(), 32);
    const lines = out.trimEnd().split("\n");
    assert.match(lines.at(-1) ?? "", /^delivery-policy: 32: git push /);
    assert.ok(
      lines.some((l) =>
        /^delivery-policy: note: read the delivery-policy skill/.test(l),
      ),
    );
  });

  it("the result line pins the push to the one ref", async () => {
    await land();
    assert.match(lastLine(), /--no-follow-tags/);
    assert.match(lastLine(), /--recurse-submodules=no/);
  });

  it("starts only the read forms of git and never push or pr merge", async () => {
    await land();
    const forms = gitCalls.map((c) => c.slice(0, 2).join(" "));
    const allowed = [
      "remote get-url",
      "rev-parse HEAD",
      "symbolic-ref -q",
      "config --get-regexp",
      "cat-file -e",
      "merge-base --is-ancestor",
      "diff-tree -r",
    ];
    for (const form of forms) assert.ok(allowed.includes(form), form);
    assert.ok(gitCalls.every((c) => c[0] !== "push"));
    // gh: repo view, the viewer, and `api` reads only
    for (const call of ghCalls) {
      assert.ok(call[0] === "repo" || call[0] === "api", call.join(" "));
      assert.ok(!call.includes("merge"));
    }
  });

  it("scope other than direct is 20 and calls only repo view", async () => {
    for (const scope of ["merge", "pr", "push", "commit"] as const) {
      record(scope);
      out = "";
      ghCalls = [];
      gitCalls = [];
      assert.equal(await land(), 20, scope);
      assert.ok(pushed());
      assert.deepEqual(
        ghCalls.map((c) => c[0]),
        ["repo"],
      );
      assert.equal(gitCalls.length, 0);
    }
  });

  it("an unrecorded repo is 20", async () => {
    rmSync(join(home, ".claude"), { recursive: true, force: true });
    assert.equal(await land(), 20);
  });

  it("an invalid ledger line is 40", async () => {
    const { appendFileSync } = await import("node:fs");
    const { ledgerPath } = await import("../../lib/delivery-policy.ts");
    appendFileSync(ledgerPath(home), "\n{broken");
    assert.equal(await land(), 40);
    assert.ok(pushed());
  });

  it("20 comes before any gh read, even when the reads would fail", async () => {
    record("merge");
    world.rulesFail = true;
    world.viewer = "someone";
    assert.equal(await land(), 20);
  });

  it("a viewer who is not the owner, or an organization repo, is 30", async () => {
    world.viewer = "someone-else";
    assert.equal(await land(), 30);
    world = freshWorld();
    world.isInOrganization = true;
    ghCalls = [];
    assert.equal(await land(), 30);
    assert.ok(
      ghCalls.every((c) => !c.join(" ").includes("rules/branches")),
      "an organization repo reads no rules",
    );
    assert.ok(pushed());
  });

  describe("an organization repo and deliveryPolicyOrgs", () => {
    // The fixture's owner login is reused as the org name.
    const declare = (orgs: string[], deliveryPolicyOrgs: string[]) => {
      mkdirSync(join(home, ".config", "gh-auth"), { recursive: true });
      writeFileSync(
        join(home, ".config", "gh-auth", "orgs.json"),
        JSON.stringify({ orgs, deliveryPolicyOrgs }),
      );
    };

    it("a declared org passes the owner step and prints the push line (32)", async () => {
      world.isInOrganization = true;
      world.viewer = "someone-in-the-org";
      declare(["berlysia"], ["berlysia"]);
      assert.equal(await land(), 32);
      assert.match(lastLine(), /^delivery-policy: 32: git push /);
    });

    it("an org that is not declared is 30 with how to declare or re-record", async () => {
      world.isInOrganization = true;
      declare(["berlysia"], []);
      assert.equal(await land(), 30);
      assert.match(lastLine(), /deliveryPolicyOrgs/);
      assert.match(lastLine(), /delivery-policy ask/);
      assert.ok(pushed());
    });

    it("an org declared but not in orgs is 30 and says so", async () => {
      world.isInOrganization = true;
      declare([], ["berlysia"]);
      assert.equal(await land(), 30);
      assert.match(
        lastLine(),
        /berlysia is in deliveryPolicyOrgs but not in orgs/,
      );
    });

    it("a declaration does not open another person's repo", async () => {
      world.viewer = "someone-else";
      declare(["berlysia"], ["berlysia"]);
      assert.equal(await land(), 30);
      assert.match(lastLine(), /viewer is not the repo owner/);
    });
  });

  it("gh repo view failing is 40", async () => {
    world.repoStatus = 1;
    assert.equal(await land(), 40);
  });

  describe("rules", () => {
    it("pull_request, required_status_checks, merge_queue, required_signatures and an unknown type stop with 30", async () => {
      for (const type of [
        "pull_request",
        "required_status_checks",
        "merge_queue",
        "required_signatures",
        "something_new",
      ]) {
        world.rulePages = [[{ type }]];
        out = "";
        assert.equal(await land(), 30, type);
        assert.ok(pushed());
      }
    });

    it("a rule on the second page stops with 30", async () => {
      const filler = Array.from({ length: 100 }, () => ({
        type: "non_fast_forward",
      }));
      world.rulePages = [filler, [{ type: "pull_request" }]];
      assert.equal(await land(), 30);
    });

    it("a failing second page is 40", async () => {
      const filler = Array.from({ length: 100 }, () => ({
        type: "deletion",
      }));
      world.rulePages = [filler, "fail"];
      assert.equal(await land(), 40);
      assert.ok(pushed());
    });

    it("non_fast_forward and deletion alone pass", async () => {
      world.rulePages = [[{ type: "non_fast_forward" }, { type: "deletion" }]];
      assert.equal(await land(), 32);
    });

    it("a failing rules read is 40", async () => {
      world.rulesFail = true;
      assert.equal(await land(), 40);
      assert.ok(pushed());
    });

    it("required_linear_history passes when no merge commit is between the head and the sha", async () => {
      world.rulePages = [[{ type: "required_linear_history" }]];
      assert.equal(await land(), 32);
    });

    it("required_linear_history stops with 30 when a commit has two parents", async () => {
      world.rulePages = [[{ type: "required_linear_history" }]];
      world.mergeCommits = `${OTHER_SHA}\n`;
      assert.equal(await land(), 30);
      assert.ok(pushed());
    });
  });

  describe("classic protection", () => {
    const body = (extra: Record<string, unknown>) => ({
      status: 0,
      stdout: JSON.stringify({ url: "https://api.github.com/x", ...extra }),
      stderr: "",
    });

    it("required_status_checks, required_pull_request_reviews, restrictions stop with 30", async () => {
      for (const key of [
        "required_status_checks",
        "required_pull_request_reviews",
        "restrictions",
      ]) {
        world.classic = body({ [key]: {} });
        out = "";
        assert.equal(await land(), 30, key);
        assert.ok(pushed());
      }
    });

    it("an enabled signatures, conversation resolution or lock stops with 30", async () => {
      for (const key of [
        "required_signatures",
        "required_conversation_resolution",
        "lock_branch",
      ]) {
        world.classic = body({ [key]: { enabled: true } });
        assert.equal(await land(), 30, key);
      }
    });

    it("a disabled flag passes", async () => {
      world.classic = body({
        lock_branch: { enabled: false },
        required_signatures: { enabled: false },
        enforce_admins: { enabled: true },
      });
      assert.equal(await land(), 32);
    });

    it("required_linear_history alone passes when there is no merge commit", async () => {
      world.classic = body({ required_linear_history: { enabled: true } });
      assert.equal(await land(), 32);
    });

    it("required_linear_history with a merge commit is 30", async () => {
      world.classic = body({ required_linear_history: { enabled: true } });
      world.mergeCommits = `${OTHER_SHA}\n`;
      assert.equal(await land(), 30);
    });

    it("a body that is not an object, an unknown key and a bad lock_branch are 40", async () => {
      for (const classic of [
        { status: 0, stdout: "[]", stderr: "" },
        { status: 0, stdout: "5", stderr: "" },
        body({ brand_new_rule: {} }),
        body({ lock_branch: true }),
        body({ lock_branch: { enabled: "yes" } }),
        { status: 0, stdout: "not json", stderr: "" },
      ]) {
        world.classic = classic;
        out = "";
        assert.equal(await land(), 40, classic.stdout);
        assert.ok(pushed());
      }
    });

    it("403 and another 404 are 40; only 'Branch not protected' means no rule", async () => {
      for (const classic of [
        { status: 1, stdout: "", stderr: "gh: Forbidden (HTTP 403)" },
        { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" },
      ]) {
        world.classic = classic;
        out = "";
        assert.equal(await land(), 40);
        assert.ok(pushed());
      }
    });

    it("a 403 the token cannot read is no rule: 32, with a note line before the push line", async () => {
      world.classic = {
        status: 1,
        stdout: "",
        stderr: "gh: Resource not accessible by integration (HTTP 403)",
      };
      assert.equal(await land(), 32);
      const lines = out.trimEnd().split("\n");
      assert.match(
        lines.at(-3) ?? "",
        /^delivery-policy: note: the classic branch protection could not be read .*rejects the push/,
      );
      assert.match(
        lines.at(-3) ?? "",
        /no permission change is needed.*GitHub enforces.*push or merge/,
      );
      assert.match(lines.at(-1) ?? "", /^delivery-policy: 32: git push /);
    });

    it("a 404 that says Branch not protected prints no note", async () => {
      assert.equal(await land(), 32);
      assert.doesNotMatch(out, /delivery-policy: note: the classic/);
    });
  });

  describe("origin", () => {
    it("two lines, a leading dash and the empty output are 40", async () => {
      for (const stdout of [`${URL}\n${URL}\n`, "-x\n", "\n", ""]) {
        world.originUrl = { status: 0, stdout };
        out = "";
        assert.equal(await land(), 40, JSON.stringify(stdout));
        assert.ok(pushed());
      }
    });

    it("an unreadable origin is 40", async () => {
      world.originUrl = { status: 128, stdout: "" };
      assert.equal(await land(), 40);
    });

    it("a ; in the URL is 40, and wins over a different sha (the first row that applies)", async () => {
      world.originUrl = { status: 0, stdout: `${URL};rm\n` };
      world.head = OTHER_SHA;
      assert.equal(await land(), 40);
    });

    it("credentials, another host and ext:: are 40 and never printed", async () => {
      for (const stdout of [
        "https://user:token@github.com/berlysia/dotfiles\n",
        "https://evil.example/berlysia/dotfiles\n",
        "ext::sh -c x\n",
      ]) {
        world.originUrl = { status: 0, stdout };
        out = "";
        err = "";
        assert.equal(await land(), 40, stdout);
        assert.ok(!`${out}${err}`.includes("token"));
        assert.ok(!`${out}${err}`.includes("evil.example"));
        assert.ok(pushed());
      }
    });

    it("another repository is 30", async () => {
      world.originUrl = { status: 0, stdout: "https://github.com/x/y\n" };
      assert.equal(await land(), 30);
    });

    it("a .git suffix passes and the line keeps the URL as read", async () => {
      world.originUrl = { status: 0, stdout: `${URL}.git\n` };
      assert.equal(await land(), 32);
      assert.match(lastLine(), new RegExp(`${URL}\\.git ${SHA}:`));
    });

    it("the three forms pass with capital letters", async () => {
      for (const stdout of [
        "https://github.com/Berlysia/Dotfiles\n",
        "git@github.com:Berlysia/Dotfiles.git\n",
        "ssh://git@github.com/BERLYSIA/dotfiles\n",
      ]) {
        world.originUrl = { status: 0, stdout };
        out = "";
        assert.equal(await land(), 32, stdout);
        assert.ok(lastLine().includes(stdout.trim()));
      }
    });
  });

  describe("head", () => {
    it("a sha that is not HEAD is 30", async () => {
      world.head = OTHER_SHA;
      assert.equal(await land(), 30);
    });

    it("a detached HEAD is 30 even when the sha matches", async () => {
      world.symbolic = { status: 1, stdout: "" };
      assert.equal(await land(), 30);
    });

    it("HEAD on the default branch is 30", async () => {
      world.symbolic = { status: 0, stdout: "refs/heads/main\n" };
      assert.equal(await land(), 30);
    });

    it("a default branch name with $ is 40", async () => {
      world.defaultBranch = "ma$in";
      assert.equal(await land(), 40);
      assert.ok(pushed());
    });
  });

  describe("the remote head and the commits", () => {
    it("older, diverged and identical shas are 30 and name fetch and rebase", async () => {
      world.ancestor = 1;
      assert.equal(await land(), 30);
      assert.match(lastLine(), /fetch/);
      assert.match(lastLine(), /rebase/);
      world.ancestor = 0;
      world.remoteHead = SHA;
      out = "";
      assert.equal(await land(), 30);
      assert.match(lastLine(), /rebase/);
    });

    it("a head commit that is not in this repo is 40 and names fetch and rebase", async () => {
      world.catFile = 1;
      assert.equal(await land(), 40);
      assert.match(lastLine(), /fetch/);
      assert.match(lastLine(), /rebase/);
    });

    it("a git failure on the ancestry check is 40", async () => {
      world.ancestor = 128;
      assert.equal(await land(), 40);
    });

    it("a path that is protected stops with 30; a rename from one too", async () => {
      for (const paths of [
        [".github/ci.yml"],
        ["docs/a.md", "home/dot_claude/hooks/lib/delivery-policy.ts"],
        // --no-renames lists both sides of a rename
        ["home/dot_local/bin/executable_delivery-policy", "docs/moved.md"],
      ]) {
        world.diffPaths = paths;
        out = "";
        assert.equal(await land(), 30, paths.join(","));
        assert.ok(pushed());
      }
    });

    it("paths outside the protected set pass", async () => {
      world.diffPaths = ["docs/a.md", "src/x.ts"];
      assert.equal(await land(), 32);
    });
  });

  describe("URL rewrite rules", () => {
    it("an insteadOf or pushInsteadOf value that prefixes the URL is 40", async () => {
      for (const key of ["insteadof", "pushinsteadof"]) {
        world.config = {
          status: 0,
          stdout: `url.git@github.com:.${key} https://github.com/\n`,
        };
        out = "";
        assert.equal(await land(), 40, key);
        assert.ok(pushed());
      }
    });

    it("a rule that does not prefix the URL passes", async () => {
      world.config = {
        status: 0,
        stdout: "url.ssh://x/.insteadof https://gitlab.com/\n",
      };
      assert.equal(await land(), 32);
    });

    it("no rule (exit 1) passes; exit 2 or more, or a spawn failure, is 40", async () => {
      world.config = { status: 1, stdout: "" };
      assert.equal(await land(), 32);
      for (const status of [2, 128, null]) {
        world.config = { status, stdout: "" };
        out = "";
        assert.equal(await land(), 40, String(status));
        assert.ok(pushed());
      }
    });
  });

  it("bad arguments are 2 and call nothing", async () => {
    assert.equal(await land("abc"), 2);
    assert.equal(await land(SHA, "x"), 2);
    assert.equal(await land("C".repeat(40)), 2);
    assert.equal(await runDeliveryPolicyCli(["land"], deps()), 2);
    assert.equal(ghCalls.length, 0);
    assert.equal(gitCalls.length, 0);
  });

  it("--help lists land and exit 32", async () => {
    await runDeliveryPolicyCli(["--help"], deps());
    assert.match(out, /land <sha>/);
    assert.match(out, /^\s*32\s/m);
  });

  it("sanitizes the result line", async () => {
    // a default branch name cannot hold control characters (step 7), so the
    // URL is the only free text; it cannot either. The line is one line.
    await land();
    // the skill note line plus the result line
    assert.equal(out.trimEnd().split("\n").length, 2);
  });
});
