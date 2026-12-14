#!/usr/bin/env node --test

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { createRecorderHook } from "../../implementations/delivery-policy-recorder.ts";
import {
  buildDeliveryPolicyQuestion,
  type Gh,
  ledgerPath,
  readLedger,
} from "../../lib/delivery-policy.ts";
import {
  createPostToolUseContext,
  invokeRun,
} from "../support/test-helpers.ts";

interface Output {
  systemMessage: string;
  hookSpecificOutput: { hookEventName: string; additionalContext: string };
}

const VIEW = JSON.stringify({
  nameWithOwner: "berlysia/dotfiles",
  owner: { id: "x", login: "berlysia" },
  isInOrganization: false,
  defaultBranchRef: { name: "main" },
  url: "https://github.com/berlysia/dotfiles",
});

describe("delivery-policy-recorder", () => {
  let home: string;
  let ghCalls: Array<{ cwd: string; args: string[] }>;
  let ghStatus: number;
  let repoView: string;

  beforeEach(() => {
    home = realpathSync(
      mkdtempSync(join(tmpdir(), "delivery-policy-recorder-")),
    );
    ghCalls = [];
    ghStatus = 0;
    repoView = VIEW;
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const hook = () =>
    createRecorderHook({
      home,
      ghFor:
        (cwd): Gh =>
        async (args) => {
          ghCalls.push({ cwd, args });
          return { status: ghStatus, stdout: repoView, stderr: "boom" };
        },
      now: () => new Date("2026-10-23T01:02:03.000Z"),
    });

  const questions = (repo = "berlysia/dotfiles") =>
    buildDeliveryPolicyQuestion(repo, "https://github.com/berlysia/dotfiles");
  const keyOf = (index: number, repo = "berlysia/dotfiles") =>
    (questions(repo)[index] as { question: string }).question;

  async function fire(response: unknown, extra: Record<string, unknown> = {}) {
    const ctx = createPostToolUseContext(
      "AskUserQuestion",
      {} as never,
      response as never,
    );
    Object.assign(ctx.input, extra);
    await invokeRun(hook(), ctx);
    const output = ctx.jsonCalls[0] as unknown as Output | undefined;
    return { ctx, output };
  }

  const answered = (reach: unknown, method: unknown = "via-pr") => ({
    questions: questions(),
    answers: { [keyOf(0)]: reach, [keyOf(1)]: method },
  });

  const ledgerLines = () =>
    existsSync(ledgerPath(home))
      ? readFileSync(ledgerPath(home), "utf-8").split("\n").filter(Boolean)
      : [];

  describe("an organization repo and deliveryPolicyOrgs", () => {
    const ORG_VIEW = JSON.stringify({
      nameWithOwner: "acme-corp/app",
      owner: { id: "x", login: "acme-corp" },
      isInOrganization: true,
      defaultBranchRef: { name: "main" },
      url: "https://github.com/acme-corp/app",
    });
    const declare = (deliveryPolicyOrgs: string[]) => {
      mkdirSync(join(home, ".config", "gh-auth"), { recursive: true });
      writeFileSync(
        join(home, ".config", "gh-auth", "orgs.json"),
        JSON.stringify({ orgs: ["acme-corp"], deliveryPolicyOrgs }),
      );
    };
    const orgQuestions = (mergeAllowed: boolean) =>
      buildDeliveryPolicyQuestion(
        "acme-corp/app",
        "https://github.com/acme-corp/app",
        mergeAllowed,
      );
    const orgAnswer = (
      mergeAllowed: boolean,
      reach: string,
      method: string,
    ) => {
      const qs = orgQuestions(mergeAllowed);
      return {
        questions: qs,
        answers: {
          [(qs[0] as { question: string }).question]: reach,
          [(qs[1] as { question: string }).question]: method,
        },
      };
    };

    it("an org that is not declared records local", async () => {
      repoView = ORG_VIEW;
      declare([]);
      const { output } = await fire(orgAnswer(false, "merge", "local"));
      assert.match(
        output?.systemMessage ?? "",
        /acme-corp\/app を local と記録した/,
      );
      assert.equal(ledgerLines().length, 1);
    });

    it("an org that is not declared does not record merge typed in as Other", async () => {
      repoView = ORG_VIEW;
      declare([]);
      for (const method of ["via-pr", "via-pr-checks-optional", "no-pr"]) {
        const { output } = await fire(orgAnswer(false, "merge", method));
        assert.match(output?.systemMessage ?? "", /記録していない/);
        assert.match(output?.systemMessage ?? "", /deliveryPolicyOrgs/);
      }
      assert.equal(ledgerLines().length, 0);
    });

    it("a declared org records merge from the same question as a personal repo", async () => {
      repoView = ORG_VIEW;
      declare(["acme-corp"]);
      const { output } = await fire(orgAnswer(true, "merge", "via-pr"));
      assert.match(
        output?.systemMessage ?? "",
        /acme-corp\/app を merge と記録した/,
      );
    });

    it("a declaration removed between ask and the answer is not recorded and says why", async () => {
      repoView = ORG_VIEW;
      declare([]);
      const { output } = await fire(orgAnswer(true, "merge", "via-pr"));
      assert.match(output?.systemMessage ?? "", /記録していない/);
      assert.match(output?.systemMessage ?? "", /ask の後で/);
      assert.equal(ledgerLines().length, 0);
    });
  });

  it("maps the two answers to one scope, one ledger line each", async () => {
    const pairs: Array<[string, string, string]> = [
      ["commit", "no-pr", "commit"],
      ["push", "via-pr", "push"],
      ["pr", "no-pr", "pr"],
      ["merge", "no-pr", "direct"],
      ["merge", "via-pr", "merge"],
      ["merge", "via-pr-checks-optional", "merge-checks-optional"],
      ["merge", "local", "local"],
    ];
    for (const [reach, method, scope] of pairs) {
      const { output } = await fire(answered(reach, method));
      assert.ok(output);
      assert.match(output.systemMessage, /^\[delivery-policy-recorder\] /);
      assert.match(
        output.systemMessage,
        new RegExp(`berlysia/dotfiles を ${scope} と記録した`),
      );
      assert.equal(output.hookSpecificOutput.hookEventName, "PostToolUse");
      assert.match(
        output.hookSpecificOutput.additionalContext,
        /^\[delivery-policy-recorder\] /,
      );
    }
    const lines = ledgerLines().map((l) => JSON.parse(l));
    assert.deepEqual(
      lines.map((l) => l.scope),
      [
        "commit",
        "push",
        "pr",
        "direct",
        "merge",
        "merge-checks-optional",
        "local",
      ],
    );
    assert.deepEqual(lines[4], {
      v: 1,
      repo: "berlysia/dotfiles",
      scope: "merge",
      at: "2026-10-23T01:02:03.000Z",
    });
    assert.equal(
      readLedger(home).latest.get("berlysia/dotfiles")?.scope,
      "local",
    );
  });

  it("resolves the repo in the hook's cwd", async () => {
    await fire(answered("pr"), { cwd: "/some/checkout" });
    assert.equal(ghCalls[0]?.cwd, "/some/checkout");
  });

  it("does not record inside a subagent, and says nothing", async () => {
    const { ctx } = await fire(answered("merge"), { agent_id: "sub" });
    assert.equal(ctx.jsonCalls.length, 0);
    assert.deepEqual(ledgerLines(), []);
  });

  it("does not record when the passwd home is unknown", async () => {
    const noHome = createRecorderHook({
      home: null,
      ghFor: () => async () => ({ status: 0, stdout: VIEW, stderr: "" }),
      now: () => new Date(),
    });
    const ctx = createPostToolUseContext(
      "AskUserQuestion",
      {} as never,
      answered("merge") as never,
    );
    await invokeRun(noHome, ctx);
    const output = ctx.jsonCalls[0] as unknown as Output | undefined;
    assert.match(output?.systemMessage ?? "", /passwd の home/);
    assert.deepEqual(ledgerLines(), []);
  });

  it("each case that must not record says a different reason", async () => {
    const cases: Array<[string, unknown, RegExp]> = [
      ["afk", { ...answered("merge"), afkTimeoutMs: 1000 }, /afk/],
      ["free text", { ...answered("merge"), response: "やめて" }, /自由記述/],
      [
        "annotations",
        { ...answered("merge"), annotations: { x: { notes: "n" } } },
        /annotations/,
      ],
      ["unknown key", { ...answered("merge"), extra: 1 }, /未知のキー/],
      ["outside choice", answered("all"), /選択肢.*外/],
      ["array answer", answered(["merge"]), /選択肢.*外/],
      ["method outside choice", answered("merge", "direct"), /選択肢.*外/],
      [
        "reach given a method label",
        answered("via-pr", "via-pr"),
        /選択肢.*外/,
      ],
      ["method given a reach label", answered("merge", "merge"), /選択肢.*外/],
      [
        "one answer key",
        { questions: questions(), answers: { [keyOf(0)]: "merge" } },
        /answers のキー/,
      ],
      [
        "extra answer key",
        {
          questions: questions(),
          answers: { ...answered("merge").answers, x: "y" },
        },
        /answers のキー/,
      ],
      [
        "old single question",
        { questions: [questions()[0]], answers: { [keyOf(0)]: "merge" } },
        /質問が 2 つでなかった/,
      ],
    ];
    const reasons = new Set<string>();
    for (const [name, response, pattern] of cases) {
      const { output } = await fire(response);
      assert.ok(output, name);
      assert.match(output.systemMessage, /記録していない/, name);
      assert.match(output.systemMessage, pattern, name);
      reasons.add(output.systemMessage);
    }
    assert.equal(reasons.size, 7);
    assert.deepEqual(ledgerLines(), []);
  });

  it("records when annotations carry no notes (the client sends annotations on plain answers)", async () => {
    for (const annotations of [{}, { q: { preview: "p" } }]) {
      await fire({ ...answered("merge"), annotations });
    }
    assert.deepEqual(
      ledgerLines().map((l) => JSON.parse(l).scope),
      ["merge", "merge"],
    );
  });

  it("does not record when the question names another repo than the cwd's", async () => {
    const other = questions("someone/else");
    const { output } = await fire({
      questions: other,
      answers: {
        [keyOf(0, "someone/else")]: "merge",
        [keyOf(1, "someone/else")]: "via-pr",
      },
    });
    assert.match(output?.systemMessage ?? "", /一致しない/);
    assert.deepEqual(ledgerLines(), []);
  });

  it("does not record when only one of the two questions differs from the rebuilt text", async () => {
    const qs = questions().map((q) => ({ ...q }));
    qs[1] = { ...qs[1], question: `${qs[1]?.question}（改）` } as never;
    const { output } = await fire({
      questions: qs,
      answers: {
        [keyOf(0)]: "merge",
        [(qs[1] as { question: string }).question]: "via-pr",
      },
    });
    assert.match(output?.systemMessage ?? "", /一致しない/);
    assert.deepEqual(ledgerLines(), []);
  });

  it("does not record when gh fails", async () => {
    ghStatus = 1;
    const { output } = await fire(answered("merge"));
    assert.match(output?.systemMessage ?? "", /repo を決められなかった/);
    assert.deepEqual(ledgerLines(), []);
  });

  it("says nothing for an ordinary question and never calls gh", async () => {
    const { ctx } = await fire({
      questions: [{ question: "進めてよいか", options: [] }],
      answers: { 進めてよいか: "はい" },
    });
    assert.equal(ctx.jsonCalls.length, 0);
    assert.equal(ghCalls.length, 0);
  });

  it("ignores a tool whose name only resembles AskUserQuestion", async () => {
    const { ctx } = await fire(answered("merge"), {
      tool_name: "mcp__x__AskUserQuestion",
    });
    assert.equal(ctx.jsonCalls.length, 0);
    assert.deepEqual(ledgerLines(), []);
  });
});
