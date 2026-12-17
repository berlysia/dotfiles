import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import {
  FETCH_INTERVAL_MS,
  ruleImports,
  run,
  shouldInject,
} from "../plugins/projects-instructions/hooks/refresh.mjs";

describe("ruleImports", () => {
  it("lists each rule an `@` line loads, once, mapped to the chezmoi source", () => {
    const rules = ruleImports(
      "- `@~/.claude/rules/workflow.md` — a\n- `@~/.claude/rules/code-quality.md`\n" +
        "see `@~/.claude/rules/workflow.md` again; `~/.claude/rules/adr.md` has no @",
    );
    assert.deepEqual(
      rules.map((rule) => rule.name),
      ["~/.claude/rules/workflow.md", "~/.claude/rules/code-quality.md"],
    );
    assert.match(
      rules[0].url,
      /\/master\/home\/dot_claude\/rules\/workflow\.md$/,
    );
  });
});

describe("shouldInject", () => {
  it("always adds the text on startup, clear and compact", () => {
    for (const source of ["startup", "clear", "compact"])
      assert.equal(
        shouldInject({
          event: "SessionStart",
          source,
          current: "a",
          delivered: "a",
        }),
        true,
      );
  });
  it("adds on resume or a prompt only when the text changed", () => {
    assert.equal(
      shouldInject({
        event: "SessionStart",
        source: "resume",
        current: "a",
        delivered: "a",
      }),
      false,
    );
    assert.equal(
      shouldInject({
        event: "SessionStart",
        source: "resume",
        current: "b",
        delivered: "a",
      }),
      true,
    );
    assert.equal(
      shouldInject({ event: "UserPromptSubmit", current: "a", delivered: "a" }),
      false,
    );
    assert.equal(
      shouldInject({
        event: "UserPromptSubmit",
        current: "a",
        delivered: null,
      }),
      true,
    );
  });
  it("adds nothing without a text", () => {
    assert.equal(
      shouldInject({
        event: "SessionStart",
        source: "startup",
        current: null,
        delivered: null,
      }),
      false,
    );
  });
});

describe("run", () => {
  let home;
  let texts;
  let calls;
  const env = () => ({ HOME: home, CLAUDE_CODE_PROJECTS_SESSION: "1" });
  const fetcher = async (url) => {
    calls += 1;
    if (texts === null) throw new Error("offline");
    return `${texts}:${url.split("/").pop()}`;
  };
  const context = (result) =>
    result?.hookSpecificOutput.additionalContext ?? null;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "projects-instructions-")));
    texts = "v1";
    calls = 0;
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("writes the global CLAUDE.md and its rules for a cloud thread and names them, and not for the coordinator", async () => {
    const globalFetcher = async (url) => {
      calls += 1;
      if (url.endsWith("/home/dot_claude/CLAUDE.md"))
        return "global\n- `@~/.claude/rules/workflow.md`";
      return `${texts}:${url.split("/").pop()}`;
    };
    const thread = await run(
      { hook_event_name: "SessionStart", source: "startup", session_id: "t" },
      {
        env: {
          ...env(),
          CLAUDE_CODE_CHILD_SESSION: "1",
          CLAUDE_CODE_REMOTE: "true",
        },
        now: 0,
        fetcher: globalFetcher,
      },
    );
    assert.equal(calls, 4);
    const dir = join(home, ".claude", "projects-instructions", "global");
    const claudeMd = join(dir, "CLAUDE.md");
    const workflow = join(dir, "rules", "workflow.md");
    assert.equal(
      readFileSync(claudeMd, "utf8"),
      "global\n- `@~/.claude/rules/workflow.md`",
    );
    assert.equal(readFileSync(workflow, "utf8"), "v1:workflow.md");
    assert.ok(context(thread).includes(`~/.claude/CLAUDE.md: ${claudeMd}`));
    assert.ok(
      context(thread).includes(`~/.claude/rules/workflow.md: ${workflow}`),
    );
    assert.doesNotMatch(context(thread), /<document name="~/);

    const coordinator = await run(
      { hook_event_name: "SessionStart", source: "startup", session_id: "c" },
      { env: env(), now: 1, fetcher: globalFetcher },
    );
    assert.doesNotMatch(context(coordinator), /Read ツール/);
  });

  it("does nothing outside a Claude Projects session", async () => {
    const result = await run(
      { hook_event_name: "SessionStart", source: "startup", session_id: "s" },
      { env: { HOME: home }, fetcher },
    );
    assert.equal(result, null);
    assert.equal(calls, 0);
  });

  it("delivers on startup, skips an unchanged prompt and resume, and redelivers after a change", async () => {
    const start = await run(
      { hook_event_name: "SessionStart", source: "startup", session_id: "s" },
      { env: env(), now: 0, fetcher },
    );
    assert.match(context(start), /v1:claude-projects\.md/);
    assert.match(context(start), /v1:projects-common\.md/);

    const prompt = await run(
      { hook_event_name: "UserPromptSubmit", session_id: "s" },
      { env: env(), now: 1, fetcher },
    );
    assert.equal(prompt, null);
    assert.equal(calls, 2, "a prompt within the interval reuses the cache");

    const resume = await run(
      { hook_event_name: "SessionStart", source: "resume", session_id: "s" },
      { env: env(), now: 2, fetcher },
    );
    assert.equal(resume, null);

    texts = "v2";
    const changed = await run(
      { hook_event_name: "UserPromptSubmit", session_id: "s" },
      { env: env(), now: 2 + FETCH_INTERVAL_MS, fetcher },
    );
    assert.match(context(changed), /v2:claude-projects\.md/);
  });

  it("redelivers after compact even when unchanged", async () => {
    await run(
      { hook_event_name: "SessionStart", source: "startup", session_id: "s" },
      { env: env(), now: 0, fetcher },
    );
    const compact = await run(
      { hook_event_name: "SessionStart", source: "compact", session_id: "s" },
      { env: env(), now: 1, fetcher },
    );
    assert.match(context(compact), /v1:projects-common\.md/);
  });

  it("falls back to the last good copy when offline, and says so when there is none", async () => {
    texts = null;
    const none = await run(
      { hook_event_name: "SessionStart", source: "startup", session_id: "s" },
      { env: env(), now: 0, fetcher },
    );
    assert.match(context(none), /取得できなかった/);

    texts = "v1";
    await run(
      { hook_event_name: "SessionStart", source: "startup", session_id: "t" },
      { env: env(), now: 1, fetcher },
    );
    texts = null;
    const cached = await run(
      { hook_event_name: "SessionStart", source: "compact", session_id: "t" },
      { env: env(), now: 2, fetcher },
    );
    assert.match(context(cached), /v1:claude-projects\.md/);
  });
});
