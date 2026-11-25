import assert from "node:assert/strict";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import { spawnSync } from "node:child_process";

import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { join } from "node:path";
import {
  listPending,
  readLedger,
} from "../home/dot_local/share/delegation/store.ts";
import { describe, it } from "node:test";
import { NON_DELEGATION_SUBCOMMANDS } from "../mods/delegation-budget/hooks/track.ts";
import {
  sandbox,
  addHostExecutable,
  seedVerifiedOpencode,
  seedRouteUsage,
  routeUsageEntry,
} from "./lib/delegation-cli-support.mjs";

// Agent definitions decide the model when the call carries none. Only the
// entrypoint wiring is exercised here; the parsing boundaries are in
// delegation-capture.test.mjs.
describe(
  "delegation cli: model from the agent definition",
  { concurrency: 4 },
  () => {
    const noModel = (extra = {}) => ({
      tool: "Agent",
      tool_use_id: "tu1",
      sessionId: "s1",
      subagent_type: "logic-validator",
      ...extra,
    });
    const withDefs = (files = { "logic-validator": "model: sonnet" }) => {
      const sb = sandbox();
      const dir = join(sb.root, "agents");
      mkdirSync(dir);
      for (const [name, line] of Object.entries(files)) {
        writeFileSync(join(dir, `${name}.md`), `---\n${line}\n---\nbody\n`);
      }
      const open = (payload, extraEnv = { DELEGATION_AGENTS_DIR: dir }) =>
        sb.open(payload, { extraEnv });
      return { sb, dir, open };
    };
    const refused = (r) => {
      assert.equal(r.status, 1);
      assert.equal(r.stderr, "");
    };

    it("sonnet from the definition; same id twice is one pending; a removed definition then exits 1", async () => {
      const { sb, dir, open } = withDefs();
      try {
        const r = await open(noModel({ effort: "high" }));
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stderr, "");
        const [p] = listPending(sb.store());
        assert.equal(p.model, "sonnet");
        assert.equal(p.effort, "high");
        assert.deepEqual(p.invocation, ["subagent:logic-validator"]);
        assert.equal((await open(noModel({ effort: "high" }))).status, 0);
        assert.equal(listPending(sb.store()).length, 1);
        rmSync(join(dir, "logic-validator.md"));
        refused(await open(noModel({ effort: "high" })));
        assert.equal(listPending(sb.store()).length, 1);
      } finally {
        sb.done();
      }
    });

    it("without DELEGATION_AGENTS_DIR it reads HOME/.claude/agents", async () => {
      const sb = sandbox();
      try {
        const dir = join(sb.env.HOME, ".claude", "agents");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "x.md"), "---\nmodel: haiku\n---\n");
        const r = await sb.open(noModel({ subagent_type: "x" }));
        assert.equal(r.status, 0, r.stderr);
        const [p] = listPending(sb.store());
        assert.equal(p.model, "haiku");
        assert.equal(p.effort, "unknown");
      } finally {
        sb.done();
      }
    });

    it("no model and no subagent_type exits 1 silently", async () => {
      const { sb, open } = withDefs();
      try {
        refused(
          await open({ tool: "Agent", tool_use_id: "tu1", sessionId: "s1" }),
        );
        assert.equal(listPending(sb.store()).length, 0);
      } finally {
        sb.done();
      }
    });

    it("a malformed DELEGATION_AGENTS_DIR does not fall back to HOME", async () => {
      const sb = sandbox();
      try {
        const dir = join(sb.env.HOME, ".claude", "agents");
        mkdirSync(dir, { recursive: true });
        writeFileSync(
          join(dir, "logic-validator.md"),
          "---\nmodel: sonnet\n---\n",
        );
        refused(
          await sb.open(noModel(), {
            extraEnv: { DELEGATION_AGENTS_DIR: "rel" },
          }),
        );
        assert.equal(listPending(sb.store()).length, 0);
      } finally {
        sb.done();
      }
    });

    it("a FIFO definition exits 1 silently without hanging", async () => {
      const { sb, dir, open } = withDefs({});
      try {
        assert.equal(addHostExecutable(sb, "mkfifo"), true);
        assert.equal(
          spawnSync("mkfifo", [join(dir, "fifo.md")], { env: sb.env }).status,
          0,
        );
        const t0 = Date.now();
        refused(await open(noModel({ subagent_type: "fifo" })));
        assert.ok(Date.now() - t0 < 3000);
        assert.equal(listPending(sb.store()).length, 0);
      } finally {
        sb.done();
      }
    });

    it("a model on the call means the definition is not read", async () => {
      const { sb, open } = withDefs();
      try {
        const r = await open(
          noModel({ model: "sonnet", subagent_type: "../x" }),
        );
        assert.equal(r.status, 0, r.stderr);
        const [p] = listPending(sb.store());
        assert.equal(p.model, "sonnet");
        assert.deepEqual(p.invocation, []);
      } finally {
        sb.done();
      }
    });

    it("a non-string model counts as absent, so the definition answers", async () => {
      const { sb, open } = withDefs();
      try {
        const r = await open(noModel({ model: 3 }));
        assert.equal(r.status, 0, r.stderr);
        assert.equal(listPending(sb.store())[0].model, "sonnet");
      } finally {
        sb.done();
      }
    });

    describe("argument refusals", () => {
      const ROUTE = ["route", "--kind", "impl", "--size", "M"];
      const refused = async (args, ...needles) => {
        const sb = sandbox();
        try {
          const r = await sb.run(args);
          assert.equal(r.status, 1, r.stderr);
          for (const n of needles) assert.match(r.stderr, new RegExp(n));
        } finally {
          sb.done();
        }
      };

      it("--exposure without a value", () =>
        refused([...ROUTE, "--exposure"], "exposure"));
      it("--exposure with an unknown value", async () => {
        await refused(
          [...ROUTE, "--exposure", "public"],
          "closed",
          "external-ok",
        );
        await refused(
          [...ROUTE, "--exposure", "Closed"],
          "closed",
          "external-ok",
        );
        await refused(
          [...ROUTE, "--exposure", "Private-ok"],
          "closed, private-ok, external-ok",
        );
      });
      it("--exposure twice", () =>
        refused(
          [...ROUTE, "--exposure", "closed", "--exposure", "external-ok"],
          "exposure",
          "duplicate|重複",
        ));
      it("--exposure with an empty value", async () => {
        await refused([...ROUTE, "--exposure="], "exposure");
        await refused([...ROUTE, "--exposure", ""], "exposure");
      });
      it("offload flags: missing and duplicate", async () => {
        await refused(["offload", "--brief-file"], "brief-file");
        await refused(["offload", "--dir", "a", "--dir", "b"], "dir");
        await refused(["offload", "--plan", "x", "--plan", "y"], "plan");
      });
      it("refusal comes before the unknown-command exit", () =>
        refused(["foo", "--dir", "a", "--dir", "b"], "dir"));
      it("--kind twice keeps last-wins and is refused as an unknown kind", () =>
        refused([
          ...ROUTE.slice(0, 1),
          "--kind",
          "a",
          "--kind",
          "b",
          "--size",
          "M",
        ]));
      it("external-ok without opencode reports the failed verification", async () => {
        const sb = sandbox();
        try {
          const r = await sb.run([
            "route",
            "--kind",
            "impl",
            "--size",
            "M",
            "--exposure=external-ok",
          ]);
          assert.equal(r.status, 0, r.stderr);
          const lines = r.stdout.split("\n");
          assert.ok(
            lines.some((line) =>
              line.startsWith(
                "区分: external-ok (確認済みでない model の委譲先を除いた:",
              ),
            ),
            r.stdout,
          );
          assert.ok(
            lines.some((line) =>
              line.includes("理由: PATH に opencode がない"),
            ),
          );
          assert.ok(lines.some((line) => line.includes("recovery:")));
          assert.equal(
            lines.some((line) => line.includes("delegation offload")),
            false,
          );
        } finally {
          sb.done();
        }
      });
      it("verified external-ok route exposes only the recorded model", async () => {
        const sb = sandbox();
        try {
          seedVerifiedOpencode(sb, [
            "opencode-go/deepseek-v4.1-flash",
            "opencode-go/glm-5.3-flash",
          ]);
          const usageBin = join(sb.root, "ai-usage");
          const usage = {
            fetchedAt: "2026-10-29T00:00:00.000Z",
            providers: {
              claude: {
                ok: true,
                fiveHour: {
                  usedPercent: 10,
                  resetsAt: "2026-10-29T05:00:00.000Z",
                },
                weekly: {
                  usedPercent: 80,
                  resetsAt: "2026-11-05T00:00:00.000Z",
                },
                exhausted: false,
              },
              "opencode-go": {
                ok: true,
                fiveHour: {
                  usedPercent: 10,
                  resetsAt: "2026-10-29T05:00:00.000Z",
                },
                weekly: {
                  usedPercent: 5,
                  resetsAt: "2026-11-05T00:00:00.000Z",
                },
                exhausted: false,
              },
            },
          };
          writeFileSync(`${usageBin}.data`, `${JSON.stringify(usage)}\n`);
          writeFakeBin(
            usageBin,
            '#!/bin/sh\nwhile IFS= read -r line; do printf "%s\\n" "$line"; done < "$0.data"\n',
          );

          const r = await sb.run(
            [
              "route",
              "--kind",
              "mechanical",
              "--size",
              "M",
              "--exposure",
              "external-ok",
            ],
            { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } },
          );
          assert.equal(r.status, 0, r.stderr);
          assert.match(r.stdout, /claude 5h=under week=ahead/);
          assert.match(r.stdout, /opencode-go 5h=under week=under/);
          const lines = r.stdout.split("\n");
          const classification = lines.find((line) =>
            line.startsWith(
              "区分: external-ok (確認済みでない model の委譲先を除いた:",
            ),
          );
          assert.ok(classification, r.stdout);
          assert.match(classification, /sarashina/);
          assert.match(classification, /opencode free deepseek/);
          assert.match(classification, /opencode free glm/);
          assert.ok(
            lines.some((line) =>
              line.includes(
                "--model opencode-go/deepseek-v4.1-flash --variant high",
              ),
            ),
            r.stdout,
          );
          assert.doesNotMatch(
            r.stdout,
            /opencode-go flash \(delegation offload/,
          );
        } finally {
          sb.done();
        }
      });
      it("verified opencode-go model: route shows the Go row; --exclude opencode-go removes it", async () => {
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
          const env = { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } };
          const args = [
            "route",
            "--kind",
            "impl",
            "--size",
            "M",
            "--exposure",
            "external-ok",
          ];
          const shown = await sb.run(args, env);
          assert.equal(shown.status, 0, shown.stderr);
          const recommendation = shown.stdout
            .split("\n")
            .find((line) => line.startsWith("推奨:"));
          assert.match(
            recommendation,
            /^推奨: opencode-go deepseek .*--model opencode-go\/deepseek-v4\.1-flash --variant high --brief-file/,
          );
          assert.match(shown.stdout, /opencode-go 5h=under week=under/);
          const excluded = await sb.run(
            [...args, "--exclude", "opencode-go"],
            env,
          );
          assert.equal(excluded.status, 0, excluded.stderr);
          assert.doesNotMatch(excluded.stdout, /--model opencode-go\//);
          assert.match(excluded.stdout, /^推奨: sonnet /m);
          const excludedDeepSeek = await sb.run(
            [...args, "--exclude", "opencode-go-deepseek"],
            env,
          );
          assert.equal(excludedDeepSeek.status, 0, excludedDeepSeek.stderr);
          assert.doesNotMatch(
            excludedDeepSeek.stdout,
            /^(推奨|失敗時|試す候補): opencode-go flash /m,
          );
        } finally {
          sb.done();
        }
      });
      it("offload refuses an opencode-go model that is not in the destination table", async () => {
        const sb = sandbox();
        try {
          const r = await sb.run([
            "offload",
            "--exposure",
            "external-ok",
            "--model",
            "opencode-go/grok-4.7",
            "--brief-file",
            "/x/b.md",
          ]);
          assert.equal(r.status, 1);
          assert.match(r.stderr, /拒否（args）/);
          assert.equal(readLedger(sb.store()).rows.length, 0);
        } finally {
          sb.done();
        }
      });
      it("omitted exposure and closed have identical route output", async () => {
        const sb = sandbox();
        try {
          const omitted = await sb.run(ROUTE);
          const closed = await sb.run([...ROUTE, "--exposure", "closed"]);
          assert.equal(omitted.status, 0, omitted.stderr);
          assert.equal(closed.status, 0, closed.stderr);
          assert.equal(omitted.stdout, closed.stdout);
          assert.ok(
            omitted.stdout
              .split("\n")
              .some((line) =>
                line.startsWith("区分: closed (外部へ送る委譲先を除いた:"),
              ),
            omitted.stdout,
          );
        } finally {
          sb.done();
        }
      });
      it("review remains closed with external-ok", async () => {
        const sb = sandbox();
        try {
          const r = await sb.run([
            "route",
            "--kind",
            "review",
            "--size",
            "S",
            "--exposure",
            "external-ok",
          ]);
          assert.equal(r.status, 0, r.stderr);
          assert.ok(
            r.stdout
              .split("\n")
              .some(
                (line) => line === "区分: closed (review は外部へ送らない)",
              ),
            r.stdout,
          );
        } finally {
          sb.done();
        }
      });
      it("review --since --help is still refused without usage", async () => {
        const sb = sandbox();
        try {
          const r = await sb.run(["review", "--since", "--help"]);
          assert.equal(r.status, 1);
          assert.doesNotMatch(r.stdout, /Usage/);
        } finally {
          sb.done();
        }
      });
      it("--exposure --help takes --help as the value", async () => {
        const sb = sandbox();
        try {
          const r = await sb.run([...ROUTE, "--exposure", "--help"]);
          assert.equal(r.status, 1);
          assert.doesNotMatch(r.stdout, /Usage/);
          assert.match(r.stderr, /closed/);
          assert.match(r.stderr, /external-ok/);
        } finally {
          sb.done();
        }
      });
    });
  },
);

describe("delegation cli: pending", { concurrency: 4 }, () => {
  const SID_A = "0f9f1c3a-1111-4222-8333-444455556666";
  const SID_B = "7b2e9d40-aaaa-4bbb-8ccc-ddddeeeeffff";
  const row = (n, extra = {}) => ({
    v: 1,
    id: `d-${String(n).padStart(12, "a")}`,
    openedAt: `2026-11-12T00:0${n}:00.000Z`,
    sessionId: SID_A,
    toolUseId: `toolu_${n}`,
    harness: "claude-code-agent",
    invocation: ["subagent:x"],
    model: "sonnet",
    effort: "high",
    agentId: null,
    closedAt: null,
    endReason: null,
    durationMs: null,
    ...extra,
  });
  const seed = (sb, rows) => {
    const dir = sb.store().pendingDir;
    for (const r of rows) {
      writeFileSync(join(dir, `${r.id}.json`), `${JSON.stringify(r)}\n`, {
        mode: 0o600,
      });
    }
    return dir;
  };
  const snapshot = (dir) =>
    readdirSync(dir)
      .sort()
      .map((n) => [n, readFileSync(join(dir, n), "utf8")]);

  it("prints open, bound and closed rows oldest first, without writing", async () => {
    const sb = sandbox();
    try {
      // closed row has agentId null (offload): closedAt wins over agentId.
      const dir = seed(sb, [
        row(3, { closedAt: "2026-11-12T00:09:00.000Z", endReason: "answer" }),
        row(1),
        row(2, { agentId: "agent_1", invocation: ["a", "b"] }),
      ]);
      const before = snapshot(dir);
      const r = await sb.run(["pending"]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(
        r.stdout,
        [
          "d-aaaaaaaaaaa1 2026-11-12T00:01:00.000Z open subagent:x toolu_1 0f9f1c3a",
          "d-aaaaaaaaaaa2 2026-11-12T00:02:00.000Z bound a,b toolu_2 0f9f1c3a",
          "d-aaaaaaaaaaa3 2026-11-12T00:03:00.000Z closed subagent:x toolu_3 0f9f1c3a",
        ].join("\n") + "\n",
      );
      assert.deepEqual(snapshot(dir), before);
    } finally {
      sb.done();
    }
  });

  it("a field that fails its check prints ? and never adds a line", async () => {
    const sb = sandbox();
    try {
      seed(sb, [
        row(1, { invocation: ["x\nd-aaaaaaaaaaaa y"] }),
        row(2, { toolUseId: "bad id\n", openedAt: "yesterday" }),
        row(3, { invocation: [], sessionId: "s\nx" }),
      ]);
      const r = await sb.run(["pending"]);
      assert.equal(r.status, 0, r.stderr);
      const lines = r.stdout.trimEnd().split("\n");
      assert.equal(lines.length, 3);
      for (const l of lines) assert.equal(l.split(" ").length, 6);
      assert.match(r.stdout, /d-aaaaaaaaaaa1 \S+ open \? toolu_1/);
      assert.match(r.stdout, /d-aaaaaaaaaaa2 \? open \S+ \? 0f9f1c3a/);
      assert.match(r.stdout, /d-aaaaaaaaaaa3 \S+ open - toolu_3 \?/);
    } finally {
      sb.done();
    }
  });

  it("--session filters by prefix; bad values exit 2", async () => {
    const sb = sandbox();
    try {
      seed(sb, [row(1), row(2, { sessionId: SID_B })]);
      const r = await sb.run(["pending", "--session", "0f9f1c3a"]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trimEnd().split("\n").length, 1);
      assert.match(r.stdout, /^d-aaaaaaaaaaa1 /);
      assert.equal(
        (await sb.run(["pending", "--session=7b"])).stdout.length > 0,
        true,
      );
      for (const args of [
        ["--session", "../x"],
        ["--session", ""],
        ["--session"],
        ["--session", "-"],
        ["--session", "--help"],
        ["--session", "0f", "--session", "7b"],
        ["--session=zz"],
        ["--bogus"],
        ["extra"],
      ]) {
        const bad = await sb.run(["pending", ...args]);
        assert.equal(bad.status, 2, JSON.stringify(args));
        assert.equal(bad.stdout, "");
      }
    } finally {
      sb.done();
    }
  });

  // The Mod's candidate check (mods/delegation-budget/hooks/track.ts) drops
  // `delegation <word>` for these words. A subcommand added to the CLI without
  // being placed there would be spawned for as a delegation on every call.
  // Lives here, not in the Mod's tests: its sandbox cannot read files.
  it("the Mod's exclusion list plus offload covers every subcommand --help lists", async () => {
    const sb = sandbox();
    try {
      const help = (await sb.run(["--help"])).stdout;
      const block = help.split("Commands:\n")[1].split("\n\n")[0];
      const listed = new Set(
        [...block.matchAll(/^ {2}([a-z]+)/gm)].map((m) => m[1]),
      );
      assert.ok(listed.has("pending") && listed.has("offload"));
      const unplaced = [...listed].filter(
        (name) => name !== "offload" && !NON_DELEGATION_SUBCOMMANDS.has(name),
      );
      assert.deepEqual(unplaced, []);
    } finally {
      sb.done();
    }
  });

  it("no pendings prints nothing and exits 0; --help lists pending", async () => {
    const sb = sandbox();
    try {
      const r = await sb.run(["pending"]);
      assert.equal(r.status, 0);
      assert.equal(r.stdout, "");
      assert.match((await sb.run(["--help"])).stdout, /\n {2}pending /);
    } finally {
      sb.done();
    }
  });
});
