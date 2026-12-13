#!/usr/bin/env node --test

import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DEADLINE_MS } from "../../lib/claude-worktree-git.ts";
import { SUB_HOOKS } from "../../lib/pretool-advisory.ts";

const TMPL = fileURLToPath(
  new URL("../../../.settings.hooks.json.tmpl", import.meta.url),
);
const hasChezmoi = spawnSync("chezmoi", ["--version"]).status === 0;

type Flag = true | false | "missing";
const setOrUnset = (key: string, value: string, flag: Flag): string =>
  flag === "missing"
    ? `{{ $_ := unset . "${key}" }}`
    : `{{ $_ := set . "${key}" ${value} }}`;

// execute-template has no data override, so the data is rewritten in the template itself.
function render(
  autoApproval: Flag,
  onlyPrivate: boolean,
): Record<string, { matcher?: string; hooks: { command: string }[] }[]> {
  const prefix =
    setOrUnset(
      "claude_hooks",
      `(dict "auto_approval" ${autoApproval})`,
      autoApproval,
    ) +
    setOrUnset("is_private_machine", "true", onlyPrivate ? true : "missing");
  const result = spawnSync("chezmoi", ["execute-template", "--with-stdin"], {
    input: prefix + readFileSync(TMPL, "utf8"),
    encoding: "utf8",
  });
  strictEqual(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const names = (
  groups: { hooks: { command: string }[] }[] | undefined,
): string[] =>
  (groups ?? [])
    .flatMap((group) => group.hooks.map((hook) => hook.command))
    .flatMap((command) =>
      [...command.matchAll(/implementations\/([a-z-]+)\.ts/g)].map(
        (m) => m[1] as string,
      ),
    );

describe(
  "settings hooks template",
  { skip: !hasChezmoi && "chezmoi is not on PATH" },
  () => {
    for (const autoApproval of [true, false, "missing"] as const) {
      for (const onlyPrivate of [true, false]) {
        it(`auto_approval=${autoApproval} is_private_machine=${onlyPrivate}`, () => {
          const hooks = render(autoApproval, onlyPrivate);
          const pre = names(hooks["PreToolUse"]);
          const perm = names(hooks["PermissionRequest"]);
          const on = autoApproval !== false;

          strictEqual(pre.includes("auto-approve"), on);
          strictEqual(pre.includes("home-destruction-guard"), !on);
          deepStrictEqual(
            perm,
            on ? ["permission-auto-approve", "permission-llm-evaluator"] : [],
          );
          strictEqual("PermissionRequest" in hooks, on);

          const timeGroup = hooks["PreToolUse"]?.find((g) =>
            g.hooks[0]?.command.startsWith("echo "),
          );
          ok(timeGroup, "the Current time hook stays registered");
          strictEqual(timeGroup.hooks.length, on ? 2 : 1);

          // 常に登録する（is_private_machine / auto_approval の条件の外）。終了を待たせない
          const sessionEnd = hooks["SessionEnd"] ?? [];
          deepStrictEqual(names(sessionEnd), ["learnings-session-end"]);
          strictEqual(
            (sessionEnd[0]?.hooks[0] as { async?: boolean }).async,
            true,
          );

          // compaction-testament は同期で compact を待たせ、learnings は待たせない
          const preCompact = hooks["PreCompact"] ?? [];
          deepStrictEqual(names(preCompact), [
            "compaction-testament",
            "learnings-session-end",
          ]);
          strictEqual(
            (preCompact[0]?.hooks[1] as { async?: boolean }).async,
            true,
          );
          // ほかのイベント（PostToolUse など毎回走るもの）には登録しない
          deepStrictEqual(
            Object.keys(hooks).filter((event) =>
              names(hooks[event] ?? []).includes("learnings-session-end"),
            ),
            ["SessionEnd", "PreCompact"],
          );

          // The fail-closed guards share one run-guard process
          // (pretool-guards); home-destruction-guard joins only while
          // auto-approve is off.
          const guardGroups = (hooks["PreToolUse"] ?? []).filter((g) =>
            names([g]).includes("pretool-guards"),
          );
          strictEqual(guardGroups.length, 1);
          const guardHook = guardGroups[0]?.hooks[0];
          ok(guardHook);
          strictEqual(guardGroups[0]?.hooks.length, 1);
          ok(guardHook.command.includes("/run-guard.sh "), guardHook.command);
          ok(guardHook.command.endsWith("|| exit 2"));
          deepStrictEqual(
            names(guardGroups),
            on
              ? [
                  "pretool-guards",
                  "document-workflow-guard",
                  "deny-node-modules",
                ]
              : [
                  "pretool-guards",
                  "document-workflow-guard",
                  "deny-node-modules",
                  "home-destruction-guard",
                ],
          );
          for (const guard of [
            "document-workflow-guard",
            "deny-node-modules",
            "home-destruction-guard",
          ]) {
            strictEqual(
              pre.filter((n) => n === guard).length,
              guard === "home-destruction-guard" && on ? 0 : 1,
              `${guard} is registered once`,
            );
          }

          // pretool-advisory（block-mise-direct-exec などをまとめた fail-open の
          // hook）は auto_approval / is_private_machine に関係なく常に有効
          const advisoryGroups = (hooks["PreToolUse"] ?? []).filter((g) =>
            names([g]).includes("pretool-advisory"),
          );
          strictEqual(advisoryGroups.length, 1);
          strictEqual(advisoryGroups[0]?.matcher, "");
          strictEqual(advisoryGroups[0]?.hooks.length, 1);
          const advisoryHook = advisoryGroups[0]?.hooks[0] as
            | { command: string; timeout?: number }
            | undefined;
          ok(advisoryHook);
          ok(
            /\/\.claude\/hooks\/implementations\/pretool-advisory\.ts$/.test(
              advisoryHook.command,
            ),
            advisoryHook.command,
          );
          ok(!advisoryHook.command.includes("run-guard.sh"));
          ok(!advisoryHook.command.includes("|| exit 2"));
          strictEqual(advisoryHook.timeout, 10);
          // まとめた hook は PreToolUse に個別に登録しない（二重に動くため）
          for (const sub of SUB_HOOKS) {
            ok(!pre.includes(sub.name), `${sub.name} is registered directly`);
          }
        });
      }
    }
  },
);

describe(
  "settings hooks template: registered events match hook triggers",
  { skip: !hasChezmoi && "chezmoi is not on PATH" },
  () => {
    it("registers a cc-hooks-ts hook only for events its trigger declares", async () => {
      // cc-hooks-ts rejects the input of an undeclared event before run()
      // starts, so such a registration fails on every call.
      const registered = [true, false].flatMap((autoApproval) =>
        Object.entries(render(autoApproval, true)).flatMap(([event, groups]) =>
          names(groups).map((name) => ({ event, name })),
        ),
      );
      const mismatches = new Set<string>();
      let checked = 0;
      for (const { event, name } of registered) {
        const module: { default?: { trigger?: Record<string, unknown> } } =
          await import(`../../implementations/${name}.ts`);
        // Entries without a default export parse stdin themselves.
        const trigger = module.default?.trigger;
        if (!trigger) continue;
        checked += 1;
        if (!(event in trigger)) mismatches.add(`${event} ${name}`);
      }
      ok(checked > 0, "at least one hook exposes its trigger");
      deepStrictEqual([...mismatches], []);
    });
  },
);

describe(
  "settings hooks template: worktree hooks",
  { skip: !hasChezmoi && "chezmoi is not on PATH" },
  () => {
    it("E04: worktree events map to their entries with timeout 240 and the canonical command", () => {
      const hooks = render(true, false) as unknown as Record<
        string,
        { hooks: { command: string; timeout?: number }[] }[]
      >;
      const expected: Record<string, string> = {
        WorktreeCreate: "worktree-create",
        WorktreeRemove: "worktree-cleanup",
        SubagentStop: "worktree-cleanup",
      };
      for (const [event, entry] of Object.entries(expected)) {
        const registered = (hooks[event] ?? []).flatMap((g) => g.hooks);
        strictEqual(registered.length, 1, event);
        const hook = registered[0];
        ok(hook, event);
        ok(
          new RegExp(`/\\.claude/hooks/implementations/${entry}\\.ts$`).test(
            hook.command,
          ),
          `${event}: ${hook.command}`,
        );
        strictEqual(hook.timeout, 240, event);
      }
      // The lib's own deadline must leave room inside the hook timeout.
      ok(DEADLINE_MS < 240 * 1000, `DEADLINE_MS=${DEADLINE_MS}`);
    });
  },
);

describe(
  "settings hooks template: SubagentStart dependency notice",
  { skip: !hasChezmoi && "chezmoi is not on PATH" },
  () => {
    it("registers the dependency notice with a five-second timeout", () => {
      const hooks = render(true, false) as unknown as Record<
        string,
        { hooks: { command: string; timeout?: number }[] }[]
      >;
      const registered = (hooks["SubagentStart"] ?? []).flatMap(
        (group) => group.hooks,
      );
      strictEqual(registered.length, 1);
      const hook = registered[0];
      ok(hook);
      ok(
        /\/\.claude\/hooks\/implementations\/subagent-deps-notice\.ts$/.test(
          hook.command,
        ),
        hook.command,
      );
      strictEqual(hook.timeout, 5);
    });
  },
);

describe(
  "settings hooks template: StopFailure",
  { skip: !hasChezmoi && "chezmoi is not on PATH" },
  () => {
    for (const onlyPrivate of [true, false]) {
      it(`StopFailure notifies through speak-notification only (is_private_machine=${onlyPrivate})`, () => {
        const hooks = render(true, onlyPrivate) as unknown as Record<
          string,
          { matcher?: string; hooks: { command: string; async?: boolean }[] }[]
        >;
        const groups = hooks["StopFailure"] ?? [];
        strictEqual(groups.length, 1);
        strictEqual(groups[0]?.matcher, "");
        strictEqual(groups[0]?.hooks.length, 1);
        const entry = groups[0]?.hooks[0];
        ok(
          /\/\.claude\/hooks\/implementations\/speak-notification\.ts StopFailure$/.test(
            entry?.command ?? "",
          ),
          entry?.command,
        );
        strictEqual(entry?.async, true);
      });
    }
  },
);

describe(
  "settings hooks template: ask-preflight",
  { skip: !hasChezmoi && "chezmoi is not on PATH" },
  () => {
    for (const autoApproval of [true, false] as const) {
      it(`PreToolUse(AskUserQuestion) and UserPromptSubmit run the same fail-open command (auto_approval=${autoApproval})`, () => {
        const hooks = render(autoApproval, false) as unknown as Record<
          string,
          {
            matcher?: string;
            hooks: { command: string; timeout?: number }[];
          }[]
        >;
        const pre = (hooks["PreToolUse"] ?? []).filter((g) =>
          g.hooks.some((h) => h.command.includes("ask-preflight")),
        );
        strictEqual(pre.length, 1);
        strictEqual(pre[0]?.matcher, "AskUserQuestion");
        const prompt = (hooks["UserPromptSubmit"] ?? []).flatMap((g) =>
          g.hooks.filter((h) => h.command.includes("ask-preflight")),
        );
        strictEqual(prompt.length, 1);
        const preHook = pre[0]?.hooks[0];
        ok(preHook);
        strictEqual(pre[0]?.hooks.length, 1);
        strictEqual(preHook.command, prompt[0]?.command);
        ok(
          /\/\.claude\/hooks\/implementations\/ask-preflight\.ts$/.test(
            preHook.command,
          ),
          preHook.command,
        );
        ok(!preHook.command.includes("run-guard.sh"));
        ok(!preHook.command.includes("|| exit 2"));
        ok(
          typeof preHook.timeout === "number" && preHook.timeout <= 10,
          String(preHook.timeout),
        );
        strictEqual(prompt[0]?.timeout, preHook.timeout);
      });
    }

    it("leaves the guard and the approval recorder wired as before", () => {
      const hooks = render(true, false);
      ok(names(hooks["PreToolUse"]).includes("document-workflow-guard"));
      const guard = hooks["PreToolUse"]?.find((g) =>
        g.hooks.some((h) => h.command.includes("document-workflow-guard")),
      );
      ok(guard?.matcher?.includes("AskUserQuestion"));
      ok(guard?.hooks[0]?.command.includes("|| exit 2"));
      ok(names(hooks["UserPromptSubmit"]).includes("approval-recorder"));
    });
  },
);

// These hooks return early for every tool outside their own list. Running
// them for other tools only costs a bun start, so their matcher is narrowed
// to the list; this keeps the two in step without needing chezmoi.
describe("matchers narrowed to the tools a hook handles", () => {
  const lines = readFileSync(TMPL, "utf8").split("\n");
  const matcherOf = (event: string, hook: string): string | undefined => {
    let inEvent = false;
    let matcher: string | undefined;
    for (const line of lines) {
      const eventMatch = line.match(/^ {2}"([A-Za-z]+)": \[/);
      if (eventMatch) inEvent = eventMatch[1] === event;
      if (!inEvent) continue;
      const m = line.match(/"matcher": "([^"]*)"/);
      if (m) matcher = m[1];
      if (line.includes(`implementations/${hook}.ts`)) return matcher;
    }
    return undefined;
  };
  const cases: [string, string, string[]][] = [
    ["PreToolUse", "web-fetch-guardian", ["WebFetch"]],
    ["PreToolUse", "block-package-json-tsx", ["Write", "Edit", "MultiEdit"]],
    ["PostToolUse", "command-logger", ["Bash", "Edit", "MultiEdit", "Write"]],
  ];
  for (const [event, hook, tools] of cases) {
    it(`${event} ${hook} matches ${tools.join("|")}`, () => {
      const matcher = matcherOf(event, hook);
      ok(matcher !== undefined, `${hook} is registered under ${event}`);
      deepStrictEqual(matcher.split("|").sort(), [...tools].sort());
    });
  }
});
