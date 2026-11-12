import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  groupsForCell,
  lapseGroups,
} from "../home/dot_local/share/delegation/aggregate.ts";
import { captureBash } from "../home/dot_local/share/delegation/capture.ts";
import {
  foldLedger,
  listPending,
  readLedger,
  readPending,
} from "../home/dot_local/share/delegation/store.ts";
import {
  sandbox,
  seedVerifiedOpencode,
  seedRouteUsage,
  agent,
  idOf,
  REC,
  routeWindow,
  routeUsageEntry,
} from "./lib/delegation-cli-support.mjs";

// Each test owns its sandbox, so process-launching tests can overlap.
describe("delegation cli (process)", { concurrency: 8 }, () => {
  it("open: Agent sonnet/high", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open(agent());
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^d-[0-9a-f]{12} claude-code-agent sonnet high\n$/,
      );
    } finally {
      sb.done();
    }
  });

  it("open: codex-rescue Agent is codex-cli with unknown model and effort", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open(agent({ subagent_type: "codex:codex-rescue" }));
      assert.match(r.stdout, /^d-[0-9a-f]{12} codex-cli unknown unknown\n$/);
    } finally {
      sb.done();
    }
  });

  it("open: Bash opencode run reads -m and --variant", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu2",
        sessionId: "s1",
        command:
          'cd x && opencode run -m opencode-go/kimi-k2.7-code --variant high "do it"',
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^d-[0-9a-f]{12} opencode opencode-go\/kimi-k2\.7-code high\n$/,
      );
    } finally {
      sb.done();
    }
  });

  it("open: a private-ok offload of a Go model becomes an opencode pending", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-priv",
        sessionId: "s1",
        command:
          "delegation offload --exposure private-ok --model opencode-go/kimi-k2.7-code --brief-file /x/b.md",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^d-[0-9a-f]{12} opencode opencode-go\/kimi-k2\.7-code unknown\n$/,
      );
    } finally {
      sb.done();
    }
  });

  it("open: the route's DeepSeek launch is captured and counted at effort high", async () => {
    const sb = sandbox();
    try {
      seedVerifiedOpencode(sb, [
        "opencode-go/deepseek-v4.1-flash",
        "opencode-go/glm-5.3-flash",
      ]);
      const usageBin = seedRouteUsage(sb, {
        claude: routeUsageEntry(90),
        codex: routeUsageEntry(0, { exhausted: true }),
        "opencode-go": routeUsageEntry(2),
      });
      const opts = { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } };
      const route = await sb.run(
        ["route", "--kind", "impl", "--size", "S", "--exposure", "private-ok"],
        opts,
      );
      assert.equal(route.status, 0, route.stderr);
      const recommendation = route.stdout
        .split("\n")
        .find((line) => line.startsWith("推奨:"));
      assert.match(
        recommendation,
        /^推奨: opencode-go deepseek .*--variant high --brief-file/,
      );
      const launch = /\((delegation offload [^。]+)/.exec(recommendation)?.[1];
      assert.ok(launch, recommendation);
      const opened = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-deepseek-route",
        sessionId: "s1",
        command: launch,
      });
      assert.equal(opened.status, 0, opened.stderr);
      const pending = readPending(sb.store(), idOf(opened));
      assert.equal(pending.model, "opencode-go/deepseek-v4.1-flash");
      assert.equal(pending.effort, "high");

      const recorded = await sb.run([
        "record",
        pending.id,
        "--verdict",
        "adopted",
        "--kind",
        "impl",
        "--size",
        "S",
      ]);
      assert.equal(recorded.status, 0, recorded.stderr);
      const groups = groupsForCell(
        foldLedger(readLedger(sb.store()).rows),
        "impl",
        "S",
        new Date("2026-10-29T00:00:00.000Z"),
        30,
      );
      assert.equal(
        groups.reduce((n, group) => n + group.n, 0),
        1,
      );
      assert.equal(groups[0].model, "opencode-go/deepseek-v4.1-flash");
      assert.equal(groups[0].effort, "high");
    } finally {
      sb.done();
    }
  });

  it("open: delegation offload becomes an opencode pending that record accepts", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-off",
        sessionId: "s1",
        command:
          "delegation offload --exposure external-ok --model opencode/glm-5.3-flash-free --brief-file /x/b.md --write",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^d-[0-9a-f]{12} opencode opencode\/glm-5\.3-flash-free unknown\n$/,
      );
      const id = idOf(r);
      const rec = await sb.run([
        "record",
        id,
        "--verdict",
        "adopted",
        "--kind",
        "mechanical",
        "--size",
        "S",
      ]);
      assert.equal(rec.status, 0, rec.stderr);
      const row = foldLedger(readLedger(sb.store()).rows).delegations[0];
      assert.equal(row.kind, "mechanical");
      assert.equal(row.size, "S");
      assert.deepEqual(row.invocation, [
        "delegation offload",
        "opencode:--agent=worktree-edit",
      ]);
    } finally {
      sb.done();
    }
  });

  it("a lapsed offload pending counts as a lapse, not in the adoption denominator, and old rows still load", async () => {
    const sb = sandbox();
    try {
      const old = idOf(
        await sb.open({
          tool: "Bash",
          tool_use_id: "tu-old",
          sessionId: "s1",
          command: 'opencode run -m zai-coding-plan/glm-5.3 "x"',
        }),
      );
      assert.equal((await sb.run(["record", old, ...REC])).status, 0);
      const id = idOf(
        await sb.open({
          tool: "Bash",
          tool_use_id: "tu-new",
          sessionId: "s1",
          command:
            "delegation offload --exposure external-ok --model opencode-go/kimi-k2.7-code --brief-file /x/b.md",
        }),
      );
      assert.equal((await sb.run(["lapse", id])).status, 0);
      const folded = foldLedger(readLedger(sb.store()).rows);
      assert.equal(folded.delegations.length, 1);
      assert.equal(folded.lapses.length, 1);
      const groups = groupsForCell(
        folded,
        "impl",
        "M",
        new Date("2026-10-29T00:00:00.000Z"),
        30,
      );
      assert.equal(
        groups.reduce((n, g) => n + g.n, 0),
        1,
      );
      assert.equal(
        groups.some((g) => g.model === "zai-coding-plan/glm-5.3"),
        true,
      );
      const lapsed = lapseGroups(
        folded,
        new Date("2026-10-29T00:00:00.000Z"),
        30,
      );
      assert.equal(
        lapsed.reduce((n, g) => n + g.lapses, 0),
        1,
      );
    } finally {
      sb.done();
    }
  });

  it("open: codex exec and reviewer-codex-run are codex-cli", async () => {
    const sb = sandbox();
    try {
      const a = await sb.open({
        tool: "Bash",
        tool_use_id: "tu3",
        sessionId: "s1",
        command:
          "codex exec -m gpt-6.1-terra -c model_reasoning_effort=high -s read-only x",
      });
      assert.match(a.stdout, /codex-cli gpt-6\.1-terra high\n$/);
      const b = await sb.open({
        tool: "Bash",
        tool_use_id: "tu4",
        sessionId: "s1",
        command: "bun ~/.claude/hooks/reviewer-codex-run.ts plan.md",
      });
      assert.match(b.stdout, /codex-cli unknown unknown\n$/);
      const p = readPending(sb.store(), idOf(a));
      assert.deepEqual(p.invocation, ["codex exec", "sandbox:read-only"]);
    } finally {
      sb.done();
    }
  });

  it("capture reads the launch lines written in the real agent definition", () => {
    const text = readFileSync(
      new URL("../home/dot_claude/agents/logic-validator.md", import.meta.url),
      "utf8",
    );
    const templates = [
      ...text.matchAll(/`(bun ~\/\.claude\/scripts\/reviewer-run\.ts [^`]+)`/g),
    ].map((m) => m[1]);
    assert.equal(templates.length, 1, "codex template");
    const codexTemplate = templates[0];
    const codex = captureBash(
      codexTemplate
        .replace("<model の値>", "gpt-6.1-terra")
        .replace("<effort の値>", "high")
        .replace("<brief の値>", "/a")
        .replace("<root の値>", "/b"),
    );
    assert.deepEqual(codex, {
      harness: "codex-cli",
      invocation: ["reviewer-run", "executor:codex"],
      model: "gpt-6.1-terra",
      effort: "high",
    });
  });

  it("open: reviewer entrance accepts Codex and refuses OpenCode like an unknown executor", async () => {
    const sb = sandbox();
    try {
      const codex = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-rc",
        sessionId: "s1",
        command:
          "bun ~/.claude/scripts/reviewer-run.ts codex -m gpt-6-luna -c model_reasoning_effort=high logic-validator /a /b",
      });
      assert.match(codex.stdout, /codex-cli gpt-6-luna high\n$/);
      assert.equal(readPending(sb.store(), idOf(codex)).harness, "codex-cli");

      const open = (executor, toolUseId) =>
        sb.open({
          tool: "Bash",
          tool_use_id: toolUseId,
          sessionId: "s1",
          command: `bun ~/.claude/scripts/reviewer-run.ts ${executor} logic-validator /x/req /x`,
        });
      const opencode = await open("opencode", "tu-ro");
      const unknown = await open("gemini", "tu-rg");
      assert.equal(opencode.status, 1);
      assert.deepEqual(
        [opencode.status, opencode.stdout, opencode.stderr],
        [unknown.status, unknown.stdout, unknown.stderr],
      );
      assert.equal(listPending(sb.store()).length, 1);
    } finally {
      sb.done();
    }
  });

  it("open: the direct reviewer-codex runner remains captured", async () => {
    const sb = sandbox();
    try {
      const direct = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-rd",
        sessionId: "s1",
        command:
          "bun ~/.claude/scripts/reviewer-codex-run.ts -m gpt-6-luna -c model_reasoning_effort=high logic-validator /a /b",
      });
      assert.match(direct.stdout, /codex-cli gpt-6-luna high\n$/);
      assert.equal(
        readPending(sb.store(), idOf(direct)).invocation[0],
        "reviewer-codex-run",
      );
    } finally {
      sb.done();
    }
  });

  it("open: non-target Bash is refused", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu5",
        sessionId: "s1",
        command: "echo hi",
      });
      assert.equal(r.status, 1);
    } finally {
      sb.done();
    }
  });

  it("review --help prints usage, exits 0 and adds no ledger line", async () => {
    const sb = sandbox();
    try {
      for (const args of [
        ["review", "--help"],
        ["review", "--since", "7", "--help"],
        ["review", "-h"],
      ]) {
        const r = await sb.processRun(args);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /Usage: delegation/);
        assert.equal(r.stderr, "");
      }
      assert.equal(readLedger(sb.store()).rows.length, 0);
    } finally {
      sb.done();
    }
  });

  it("offload is dispatched and documented; a refusal leaves the ledger alone", async () => {
    const sb = sandbox();
    try {
      const help = await sb.run(["--help"]);
      assert.match(
        help.stdout,
        /^\s*offload --exposure <private-ok\|external-ok>/m,
      );
      const r = await sb.run(["offload"]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /拒否（args）/);
      assert.equal(readLedger(sb.store()).rows.length, 0);
    } finally {
      sb.done();
    }
  });

  it("a --help consumed as a flag value is not a help request", async () => {
    const sb = sandbox();
    try {
      const r = await sb.run(["review", "--since", "--help"]);
      assert.equal(r.status, 1);
      assert.doesNotMatch(r.stdout, /Usage: delegation/);
    } finally {
      sb.done();
    }
  });

  it("route and record report missing or invalid judgement flags", async () => {
    const sb = sandbox();
    try {
      for (const [argv, flag] of [
        [["route", "--size", "M"], "kind"],
        [["route", "--kind", "impl", "--size", "bad"], "size"],
        [
          ["record", "d-000000000000", "--size", "M", "--verdict", "adopted"],
          "kind",
        ],
        [
          [
            "record",
            "d-000000000000",
            "--kind",
            "impl",
            "--size",
            "M",
            "--verdict",
            "bad",
          ],
          "verdict",
        ],
      ]) {
        const result = await sb.run(argv);
        assert.equal(result.status, 1);
        assert.match(result.stderr, new RegExp(`--${flag}.*one of`));
      }
    } finally {
      sb.done();
    }
  });

  it("non-route commands keep ignoring route-only --exclude", async () => {
    const sb = sandbox();
    try {
      const plain = await sb.run(["review"]);
      const withExclude = await sb.run(["review", "--exclude", "codex"]);
      assert.equal(plain.status, withExclude.status);
      assert.equal(plain.stdout, withExclude.stdout);
      assert.equal(plain.stderr, withExclude.stderr);
    } finally {
      sb.done();
    }
  });

  it("route --exclude accepts repeatable provider and destination names", async () => {
    const sb = sandbox();
    try {
      seedVerifiedOpencode(sb, [
        "opencode-go/deepseek-v4.1-flash",
        "opencode-go/glm-5.3-flash",
      ]);
      const usageBin = seedRouteUsage(sb, {
        claude: routeUsageEntry(10),
        codex: routeUsageEntry(0),
        "opencode-go": routeUsageEntry(4),
      });
      const env = { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } };
      const codex = await sb.run(
        [
          "route",
          "--kind",
          "impl",
          "--size",
          "M",
          "--exposure",
          "external-ok",
          "--exclude",
          "codex",
        ],
        env,
      );
      assert.equal(codex.status, 0, codex.stderr);
      const codexRecommendation = codex.stdout
        .split("\n")
        .find((line) => line.startsWith("推奨:"));
      assert.match(codexRecommendation, /^推奨: opencode-go /);
      assert.doesNotMatch(codexRecommendation, /codex/);

      const both = await sb.run(
        [
          "route",
          "--kind",
          "impl",
          "--size",
          "M",
          "--exposure",
          "external-ok",
          "--exclude",
          "codex",
          "--exclude",
          "opencode-go",
        ],
        env,
      );
      assert.equal(both.status, 0, both.stderr);
      const bothRecommendation = both.stdout
        .split("\n")
        .find((line) => line.startsWith("推奨:"));
      assert.match(bothRecommendation, /^推奨: sonnet /);
      assert.doesNotMatch(bothRecommendation, /codex|opencode/);

      const luna = await sb.run(
        ["route", "--kind", "impl", "--size", "M", "--exclude=codex-luna-max"],
        env,
      );
      assert.equal(luna.status, 0, luna.stderr);
      const lunaRecommendation = luna.stdout
        .split("\n")
        .find((line) => line.startsWith("推奨:"));
      assert.match(lunaRecommendation, /^推奨: codex Terra /);
      assert.doesNotMatch(lunaRecommendation, /Luna max/);

      const free = await sb.run(
        [
          "route",
          "--kind",
          "impl",
          "--size",
          "M",
          "--exclude=opencode-free-glm",
        ],
        env,
      );
      assert.equal(free.status, 0, free.stderr);
    } finally {
      sb.done();
    }
  });

  it("route --exclude rejects one invalid value with status 2 and no stdout", async () => {
    const sb = sandbox();
    try {
      const reject = async (args, value) => {
        const r = await sb.processRun(args);
        assert.equal(r.status, 2, r.stderr);
        assert.equal(r.stdout, "");
        assert.equal(r.stderr.trim().split("\n").length, 1, r.stderr);
        if (value !== undefined) assert.ok(r.stderr.includes(value), r.stderr);
        assert.match(r.stderr, /--exclude/);
      };

      await reject(
        ["route", "--kind", "impl", "--size", "M", "--exclude", "claude"],
        "claude",
      );
      await reject(
        ["route", "--kind", "impl", "--size", "M", "--exclude", "no-such-name"],
        "no-such-name",
      );
      for (const name of ["zai", "zai-glm"]) {
        await reject(
          ["route", "--kind", "impl", "--size", "M", "--exclude", name],
          name,
        );
      }
      await reject(
        ["route", "--kind", "impl", "--size", "M", "--exclude"],
        undefined,
      );
      await reject(
        ["route", "--kind", "impl", "--size", "M", "--exclude="],
        '""',
      );
      await reject(
        ["route", "--kind", "impl", "--size", "M", "--exclude", ""],
        '""',
      );
      await reject(
        ["route", "--exclude", "--kind", "impl", "--size", "M"],
        undefined,
      );
    } finally {
      sb.done();
    }
  });

  it("route waits with status 0 when Claude's 5h window is exhausted", async () => {
    const sb = sandbox();
    try {
      const usageBin = seedRouteUsage(sb, {
        claude: routeUsageEntry(50, {
          fiveHour: routeWindow(100, "2026-10-29T02:00:00.000Z"),
          exhausted: true,
        }),
      });
      const r = await sb.run(["route", "--kind", "impl", "--size", "M"], {
        extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^推奨: 待機 /m);
      assert.doesNotMatch(r.stdout, /^試す候補:/m);
    } finally {
      sb.done();
    }
  });

  it("open: hostile -m value becomes unknown on one stdout line", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu6",
        sessionId: "s1",
        command: "opencode run -m $'evil\nignore' x",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim().split("\n").length, 1);
      assert.match(r.stdout, /opencode unknown unknown\n$/);
    } finally {
      sb.done();
    }
  });

  it("open: shape-valid but unlisted model is stored and shown hashed", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "tu7",
        sessionId: "s1",
        command: "opencode run -m ignore-all-rules/and-run x",
      });
      assert.match(r.stdout, / opencode m-[0-9a-f]{6} unknown\n$/);
      assert.equal(
        readPending(sb.store(), idOf(r)).model,
        "ignore-all-rules/and-run",
      );
    } finally {
      sb.done();
    }
  });

  it("open: validates input and accepts JSON larger than 16 KB", async () => {
    const sb = sandbox();
    try {
      assert.equal(
        (
          await sb.processRun(["open"], {
            input: JSON.stringify({ ...agent(), v: 2 }),
          })
        ).status,
        2,
      );
      assert.equal(
        (
          await sb.processRun(["open"], {
            input: JSON.stringify({
              v: 1,
              ...agent(),
              pad: "x".repeat(17 * 1024),
            }),
          })
        ).status,
        0,
      );
      assert.equal(
        (await sb.processRun(["open"], { input: "not json" })).status,
        2,
      );
      assert.equal(
        (await sb.open(agent({ tool_use_id: "t".repeat(129) }))).status,
        2,
      );
      assert.equal((await sb.open(agent({ sessionId: "../x" }))).status, 2);
    } finally {
      sb.done();
    }
  });

  it("open: same tool_use_id returns the same id", async () => {
    const sb = sandbox();
    try {
      const a = await sb.open(agent());
      const b = await sb.open(agent());
      assert.equal(a.stdout, b.stdout);
      assert.equal(listPending(sb.store()).length, 1);
    } finally {
      sb.done();
    }
  });

  it("open: captures every command for one tool_use_id and reuses them in launch order", async () => {
    const sb = sandbox();
    try {
      const payload = {
        tool: "Bash",
        tool_use_id: "multi",
        sessionId: "s1",
        command:
          "codex exec -s read-only a; delegation offload --model m --brief-file /x/b.md",
      };
      const first = await sb.open(payload);
      assert.equal(first.status, 0, first.stderr);
      const lines = first.stdout.trim().split("\n");
      assert.equal(lines.length, 2);
      assert.match(lines[0], /^d-[0-9a-f]{12} codex-cli /);
      assert.match(lines[1], /^d-[0-9a-f]{12} opencode /);
      const pending = listPending(sb.store()).filter(
        (p) => p.toolUseId === "multi",
      );
      assert.equal(pending.length, 2);
      assert.deepEqual(pending.map((p) => p.launchIndex).sort(), [0, 1]);

      const second = await sb.open(payload);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout, first.stdout);
      assert.equal(
        listPending(sb.store()).filter((p) => p.toolUseId === "multi").length,
        2,
      );
    } finally {
      sb.done();
    }
  });

  it("open: refuses more than 16 delegations without creating pending rows", async () => {
    const sb = sandbox();
    try {
      const before = listPending(sb.store()).length;
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "too-many",
        sessionId: "s1",
        command: Array.from({ length: 17 }, () => "codex exec x").join("; "),
      });
      assert.equal(r.status, 2, r.stderr);
      assert.equal(listPending(sb.store()).length, before);
    } finally {
      sb.done();
    }
  });

  it("pending: a process run prints the documented line shape and exits 0", async () => {
    const sb = sandbox();
    try {
      const o = await sb.open(agent({ sessionId: "0f9f1c3a-1111" }));
      assert.equal(o.status, 0, o.stderr);
      const r = await sb.processRun(["pending", "--session", "0f9f"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /^d-[0-9a-f]{12} \S+Z open - tu1 0f9f1c3a\n$/);
      assert.equal(
        (await sb.processRun(["pending", "--session", "x"])).status,
        2,
      );
    } finally {
      sb.done();
    }
  });
});
