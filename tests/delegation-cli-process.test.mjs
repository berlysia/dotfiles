import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  groupsForCell,
  lapseGroups,
} from "../home/dot_local/share/delegation/aggregate.ts";
import {
  foldLedger,
  listPending,
  readLedger,
  readPending,
} from "../home/dot_local/share/delegation/store.ts";
import {
  sandbox,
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

  it("open: opencode run, casm spawn opencode and delegation offload are not captured", async () => {
    const sb = sandbox();
    try {
      let n = 0;
      for (const command of [
        'cd x && opencode run -m opencode-go/kimi-k2.7-code --variant high "do it"',
        'casm spawn opencode --model opencode-go/deepseek-v4.1-flash#high -- "x"',
        "delegation offload --exposure private-ok --model opencode-go/kimi-k2.7-code --brief-file /x/b.md",
      ]) {
        const r = await sb.open({
          tool: "Bash",
          tool_use_id: `tu-removed-${n++}`,
          sessionId: "s1",
          command,
        });
        assert.equal(r.stdout, "", command);
      }
      assert.equal(listPending(sb.store()).length, 0);
    } finally {
      sb.done();
    }
  });

  it("a lapsed pending counts as a lapse, not in the adoption denominator", async () => {
    const sb = sandbox();
    try {
      const old = idOf(
        await sb.open({
          tool: "Bash",
          tool_use_id: "tu-old",
          sessionId: "s1",
          command: "codex exec -m gpt-6.1-terra -s read-only x",
        }),
      );
      assert.equal((await sb.run(["record", old, ...REC])).status, 0);
      const id = idOf(
        await sb.open({
          tool: "Bash",
          tool_use_id: "tu-new",
          sessionId: "s1",
          command: "codex exec -m gpt-6-luna -s read-only y",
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
        groups.some((g) => g.model === "gpt-6.1-terra"),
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

  it("open: codex exec is captured and reviewer-casm-run is ignored", async () => {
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
        command: "bun ~/.claude/scripts/reviewer-casm-run.ts --agent codex",
      });
      assert.equal(b.status, 1);
      assert.equal(b.stdout, "");
      const p = readPending(sb.store(), idOf(a));
      assert.deepEqual(p.invocation, ["codex exec", "sandbox:read-only"]);
    } finally {
      sb.done();
    }
  });

  it("open: delegation launch is ignored without creating pending rows", async () => {
    const sb = sandbox();
    try {
      const result = await sb.open({
        tool: "Bash",
        tool_use_id: "tu-launch",
        sessionId: "s1",
        command:
          "delegation launch --model gpt-6-luna --effort max --brief-file /x/brief.md",
      });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.equal(listPending(sb.store()).length, 0);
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

  it("offload is an unknown command and is not documented; the ledger stays untouched", async () => {
    const sb = sandbox();
    try {
      const help = await sb.run(["--help"]);
      assert.doesNotMatch(help.stdout, /offload/);
      const r = await sb.processRun(["offload"]);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /unknown command: offload/);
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
      const usageBin = seedRouteUsage(sb, {
        claude: routeUsageEntry(10),
        codex: routeUsageEntry(0),
      });
      const env = { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } };
      const recommendationOf = (r) =>
        r.stdout.split("\n").find((line) => line.startsWith("推奨:"));
      const codex = await sb.run(
        ["route", "--kind", "impl", "--size", "M", "--exclude", "codex"],
        env,
      );
      assert.equal(codex.status, 0, codex.stderr);
      assert.match(recommendationOf(codex), /^推奨: sonnet /);
      assert.doesNotMatch(recommendationOf(codex), /codex/);

      const luna = await sb.run(
        ["route", "--kind", "impl", "--size", "M", "--exclude=codex-luna-max"],
        env,
      );
      assert.equal(luna.status, 0, luna.stderr);
      assert.match(recommendationOf(luna), /^推奨: codex Terra /);
      assert.doesNotMatch(recommendationOf(luna), /Luna max/);

      const removed = await sb.processRun([
        "route",
        "--kind",
        "impl",
        "--size",
        "M",
        "--exclude=opencode-free-glm",
      ]);
      assert.equal(removed.status, 2, removed.stderr);
      assert.equal(removed.stdout, "");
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
        command: "codex exec -m $'evil\nignore' x",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim().split("\n").length, 1);
      assert.match(r.stdout, /codex-cli unknown unknown\n$/);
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
        command: "codex exec -m gpt-ignore-all-rules x",
      });
      assert.match(r.stdout, / codex-cli m-[0-9a-f]{6} unknown\n$/);
      assert.equal(
        readPending(sb.store(), idOf(r)).model,
        "gpt-ignore-all-rules",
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
        command: "codex exec -s read-only a; codex exec -s read-only b",
      };
      const first = await sb.open(payload);
      assert.equal(first.status, 0, first.stderr);
      const lines = first.stdout.trim().split("\n");
      assert.equal(lines.length, 2);
      assert.match(lines[0], /^d-[0-9a-f]{12} codex-cli /);
      assert.match(lines[1], /^d-[0-9a-f]{12} codex-cli /);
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
