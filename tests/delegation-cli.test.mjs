import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { tmpdir } from "node:os";
import { join } from "node:path";
import { roleGroups } from "../home/dot_local/share/delegation/aggregate.ts";
import { displayModel } from "../home/dot_local/share/delegation/schema.ts";
import {
  appendLedger,
  createPending,
  foldLedger,
  listPending,
  readLedger,
} from "../home/dot_local/share/delegation/store.ts";
import { describe, it } from "node:test";
import { NON_DELEGATION_SUBCOMMANDS } from "../mods/delegation-budget/hooks/track.ts";
import {
  sandbox,
  agent,
  runner,
  idOf,
  REC,
  recordedRow,
  addHostExecutable,
  seedRouteUsage,
  routeUsageEntry,
} from "./lib/delegation-cli-support.mjs";

describe("delegation cli: record reworks notice", () => {
  for (const manual of [false, true]) {
    for (const explicit of [false, true]) {
      it(`record ${manual ? "manual" : "pending"} ${explicit ? "with --reworks 0 is silent" : "without --reworks prints one notice"}`, async () => {
        const sb = sandbox();
        try {
          const id = manual ? null : idOf(await sb.open(agent()));
          const args = manual
            ? [
                "record",
                "--manual",
                "--harness",
                "codex-cli",
                "--model",
                "gpt-6-luna",
                "--effort",
                "max",
                "--kind",
                "review",
                "--size",
                "S",
                "--verdict",
                "adopted",
              ]
            : [
                "record",
                id,
                "--kind",
                "impl",
                "--size",
                "S",
                "--verdict",
                "adopted",
              ];
          const r = await sb.run([
            ...args,
            ...(explicit ? ["--reworks", "0"] : []),
          ]);
          assert.equal(r.status, 0, r.stderr);
          const [row] = readLedger(sb.store()).rows;
          assert.equal(r.stdout, `recorded ${row.id}\n`);
          if (explicit) {
            assert.equal(r.stderr, "");
            assert.equal(row.reworks, 0);
          } else {
            assert.equal(
              r.stderr,
              `reworks 未記入: 手直しを頼んだ回数を delegation amend ${row.id} --rework で足せる\n`,
            );
            assert.equal(row.reworks, undefined);
          }
        } finally {
          sb.done();
        }
      });
    }
  }
});

describe("delegation cli: review details", () => {
  const seed = (sb, rows) => {
    const store = sb.store();
    writeFileSync(
      store.ledgerPath,
      `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
    );
  };
  const row = (i, extra = {}) => ({
    ...recordedRow(`d-${i.toString(16).padStart(12, "0")}`, "adopted"),
    kind: "review",
    ...extra,
  });

  it("review combines subagent and reviewer roles and shows an unknown-role subtotal", async () => {
    const sb = sandbox();
    try {
      const legacy = {
        v: 1,
        type: "delegation",
        id: "d-000000000002",
        at: "2026-10-29T00:00:00.000Z",
        harness: "codex-cli",
        invocation: ["reviewer-codex-run", "reviewer:logic-validator"],
        model: "gpt-6-luna",
        effort: "max",
        kind: "review",
        size: "M",
        sessionId: "s1",
        manual: false,
        durationMs: 120000,
        endReason: "answer",
        verdict: "adopted",
        triageExcluded: 0,
      };
      seed(sb, [
        legacy,
        {
          ...legacy,
          id: "d-000000000001",
          invocation: ["subagent:logic-validator"],
          durationMs: 60000,
        },
        {
          ...legacy,
          id: "d-000000000003",
          invocation: ["reviewer-codex-run"],
          durationMs: 30000,
        },
        {
          ...legacy,
          id: "d-000000000004",
          invocation: ["reviewer-casm-run", "reviewer:logic-validator"],
          durationMs: 180000,
        },
      ]);
      const ledger = readLedger(sb.store());
      assert.equal(ledger.rows.length, 4);
      assert.deepEqual(ledger.rows[0], legacy);
      const groups = roleGroups(foldLedger(ledger.rows).delegations);
      assert.deepEqual(
        groups.map(({ role, stats }) => [role, stats.n]),
        [
          ["logic-validator", 3],
          ["役割不明", 1],
        ],
      );
      const r = await sb.run(["review"]);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(
        r.stdout
          .split("\n")
          .filter((line) => /^    (logic-validator|役割不明) n=/.test(line)),
        [
          "    logic-validator n=3 (手 0) 利用率 n<5 無修正採用率 n<5 所要時間 中央値 120000ms (有効 3 / 欠測 0)",
          "    役割不明 n=1 (手 0) 利用率 n<5 無修正採用率 n<5 所要時間 中央値 30000ms (有効 1 / 欠測 0)",
        ],
      );
    } finally {
      sb.done();
    }
  });

  for (const durationBasis of ["notified", "unknown-result", "future-basis"]) {
    it(`review excludes ${durationBasis} duration and counts the estimate`, async () => {
      const sb = sandbox();
      try {
        seed(sb, [
          row(1, { durationMs: 60000 }),
          row(2, { durationMs: 900000, durationBasis }),
        ]);
        const r = await sb.run(["review"]);
        assert.equal(r.status, 0, r.stderr);
        const lines = r.stdout
          .split("\n")
          .filter((line) => line.includes("所要時間 中央値"));
        assert.equal(lines.length, 2);
        for (const line of lines) {
          assert.match(line, /中央値 60000ms .*有効 1 \/ 欠測 0 \/ 推定 1 件/);
          assert.doesNotMatch(line, /900000|480000/);
        }
      } finally {
        sb.done();
      }
    });
  }

  it("review shows lapse counts by reason including legacy and unknown values", async () => {
    const sb = sandbox();
    try {
      const lapse = (i, extra = {}) => ({
        ...row(i),
        type: "lapse",
        openedAt: "2026-10-29T00:00:00.000Z",
        ...extra,
      });
      seed(sb, [
        lapse(1, { reason: "stale" }),
        lapse(2, { reason: "stale" }),
        lapse(3),
      ]);
      const r = await sb.run(["review"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /stale 2 \/ capacity 0 \/ manual 0 \/ 理由不明 1/);
      seed(sb, [
        lapse(1, { reason: "capacity" }),
        lapse(2, { reason: "manual" }),
        lapse(3, { reason: "zzz" }),
        lapse(4, { reason: "stale", openedAt: "2026-01-01T00:00:00.000Z" }),
      ]);
      const second = await sb.run(["review"]);
      assert.equal(second.status, 0, second.stderr);
      assert.match(
        second.stdout,
        /stale 0 \/ capacity 1 \/ manual 1 \/ 理由不明 1/,
      );
    } finally {
      sb.done();
    }
  });

  it("impl cells keep their group line without role subtotals", async () => {
    const sb = sandbox();
    try {
      seed(sb, [
        row(1, { kind: "impl", invocation: ["subagent:logic-validator"] }),
      ]);
      const r = await sb.run(["review"]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /impl×M:/);
      assert.doesNotMatch(r.stdout, /logic-validator|役割不明/);
    } finally {
      sb.done();
    }
  });
});

describe("delegation cli: runner open", () => {
  it("runner open writes its invocation and unique toolUseId through close and record", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open(runner());
      assert.equal(r.status, 0, r.stderr);
      const id = idOf(r);
      assert.equal(r.stdout, `${id} codex-cli gpt-6-luna max\n`);
      assert.equal(r.stderr, "");
      const [p] = listPending(sb.store());
      assert.equal(p.id, id);
      assert.equal(p.harness, "codex-cli");
      assert.equal(p.toolUseId, `runner-${id}`);
      assert.deepEqual(p.invocation, [
        "reviewer-casm-run",
        "reviewer:scope-justification-reviewer",
      ]);
      const close = await sb.run([
        "close",
        id,
        "--reason",
        "answer",
        "--duration-ms",
        "120000",
      ]);
      assert.equal(close.status, 0, close.stderr);
      const record = await sb.run(["record", id, ...REC]);
      assert.equal(record.status, 0, record.stderr);
      const [row] = readLedger(sb.store()).rows;
      assert.deepEqual(row.invocation, p.invocation);
      assert.equal(row.durationMs, 120000);
      assert.equal(row.endReason, "answer");
    } finally {
      sb.done();
    }
  });

  it("identical runner inputs create independent pending ids and close only their own row", async () => {
    const sb = sandbox();
    try {
      const results = await Promise.all([sb.open(runner()), sb.open(runner())]);
      for (const r of results) assert.equal(r.status, 0, r.stderr);
      const [a, b] = results.map(idOf);
      assert.match(a, /^d-[0-9a-f]{12}$/);
      assert.match(b, /^d-[0-9a-f]{12}$/);
      assert.notEqual(a, b);
      assert.equal(listPending(sb.store()).length, 2);
      assert.equal(
        (
          await sb.run([
            "close",
            a,
            "--reason",
            "answer",
            "--duration-ms",
            "10",
          ])
        ).status,
        0,
      );
      const pending = listPending(sb.store());
      assert.notEqual(pending.find((p) => p.id === a).closedAt, null);
      assert.equal(pending.find((p) => p.id === b).closedAt, null);
      const retry = await sb.open(runner());
      assert.equal(retry.status, 0, retry.stderr);
      const retryId = idOf(retry);
      assert.match(retryId, /^d-[0-9a-f]{12}$/);
      assert.ok(retryId !== a && retryId !== b);
      assert.equal(
        listPending(sb.store()).find((p) => p.id === retryId).toolUseId,
        `runner-${retryId}`,
      );
    } finally {
      sb.done();
    }
  });

  for (const [field, value] of [
    ["reviewer", "../x"],
    ["reviewer", "valid\n"],
    ["reviewer", ""],
    ["reviewer", "a".repeat(65)],
    ["runner", "other"],
    ["source", "x"],
    ["model", "sonnet"],
    ["runner", "reviewer-codex-run"],
    ["effort", "unknown"],
    ["sessionId", ""],
  ]) {
    it(`runner rejects invalid ${field}=${JSON.stringify(value)} without writes`, async () => {
      const sb = sandbox();
      try {
        const store = sb.store();
        writeFileSync(store.ledgerPath, "");
        const before = readFileSync(store.ledgerPath);
        const r = await sb.open(runner({ [field]: value }));
        assert.equal(r.status, 2, r.stderr);
        assert.equal(r.stdout, "");
        assert.equal(r.stderr.trimEnd().split("\n").length, 1);
        assert.notEqual(r.stderr, "");
        assert.equal(listPending(store).length, 0);
        assert.deepEqual(readFileSync(store.ledgerPath), before);
      } finally {
        sb.done();
      }
    });
  }

  it("runner rejection preserves existing pending files and ledger bytes", async () => {
    const sb = sandbox();
    try {
      assert.equal((await sb.open(agent())).status, 0);
      const store = sb.store();
      writeFileSync(
        store.ledgerPath,
        `${JSON.stringify(recordedRow("d-aaaaaaaaaaaa", "adopted"))}\n`,
      );
      const before = readFileSync(store.ledgerPath);
      const pendingBefore = readdirSync(store.pendingDir).map((name) => [
        name,
        readFileSync(join(store.pendingDir, name), "utf8"),
      ]);
      for (const payload of [
        { runner: "other" },
        { runner: "reviewer-codex-run" },
        { source: "x" },
        { model: "sonnet" },
        { effort: "unknown" },
        { sessionId: "" },
        { reviewer: "../x" },
      ]) {
        const r = await sb.open(runner(payload));
        assert.equal(r.status, 2, r.stderr);
        assert.match(r.stderr, /invalid runner input/);
        assert.deepEqual(readFileSync(store.ledgerPath), before);
        assert.deepEqual(
          readdirSync(store.pendingDir).map((name) => [
            name,
            readFileSync(join(store.pendingDir, name), "utf8"),
          ]),
          pendingBefore,
        );
      }
    } finally {
      sb.done();
    }
  });

  it("reviewer-casm-run open supports claude-cli and codex-cli through close and record", async () => {
    const sb = sandbox();
    try {
      for (const [harness, model] of [
        ["claude-cli", "sonnet"],
        ["claude-cli", "claude-sonnet-4-6"],
        ["codex-cli", "gpt-6-luna"],
      ]) {
        const r = await sb.open(
          runner({
            runner: "reviewer-casm-run",
            harness,
            reviewer: "logic-validator",
            model,
            effort: "high",
          }),
        );
        assert.equal(r.status, 0, r.stderr);
        const id = idOf(r);
        assert.equal(
          r.stdout,
          `${id} ${harness} ${displayModel(model)} high\n`,
        );
        const pending = listPending(sb.store()).find((p) => p.id === id);
        assert.ok(pending);
        assert.equal(pending.harness, harness);
        assert.equal(pending.model, model);
        assert.deepEqual(pending.invocation, [
          "reviewer-casm-run",
          "reviewer:logic-validator",
        ]);
        const close = await sb.run([
          "close",
          id,
          "--reason",
          "answer",
          "--duration-ms",
          "2500",
        ]);
        assert.equal(close.status, 0, close.stderr);
        const record = await sb.run(["record", id, ...REC]);
        assert.equal(record.status, 0, record.stderr);
      }
      const rows = readLedger(sb.store()).rows;
      assert.equal(rows.length, 3);
      assert.equal(rows[0].harness, "claude-cli");
      assert.equal(rows[0].model, "sonnet");
      assert.equal(rows[1].harness, "claude-cli");
      assert.equal(rows[1].model, "claude-sonnet-4-6");
      assert.equal(rows[2].harness, "codex-cli");
    } finally {
      sb.done();
    }
  });

  for (const payload of [
    {
      runner: "reviewer-casm-run",
      harness: undefined,
      reviewer: "logic-validator",
      model: "sonnet",
      effort: "high",
    },
    {
      runner: "reviewer-casm-run",
      harness: "opencode",
      reviewer: "logic-validator",
      model: "opencode/glm-5.3-flash-free",
      effort: "high",
    },
    {
      runner: "reviewer-casm-run",
      harness: "claude-cli",
      reviewer: "logic-validator",
      model: "gpt-6-luna",
      effort: "high",
    },
    {
      runner: "reviewer-casm-run",
      harness: "claude-cli",
      reviewer: "logic-validator",
      model: "inherit",
      effort: "high",
    },
    {
      runner: "reviewer-casm-run",
      harness: "codex-cli",
      reviewer: "logic-validator",
      model: "sonnet",
      effort: "high",
    },
    {
      runner: "reviewer-casm-run",
      harness: "claude-cli",
      reviewer: "logic-validator",
      model: "sonnet",
      effort: "unknown",
    },
  ]) {
    it(`reviewer-casm-run rejects invalid payload ${JSON.stringify(payload)}`, async () => {
      const sb = sandbox();
      try {
        const r = await sb.open(runner(payload));
        assert.equal(r.status, 2, r.stderr);
        assert.equal(listPending(sb.store()).length, 0);
      } finally {
        sb.done();
      }
    });
  }

  it("Bash open keeps its existing codex exec row", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "bash-1",
        sessionId: "s1",
        command: "codex exec -m gpt-6-luna -c model_reasoning_effort=max brief",
      });
      assert.equal(r.status, 0, r.stderr);
      const [p] = listPending(sb.store());
      assert.equal(p.toolUseId, "bash-1");
      assert.equal(p.harness, "codex-cli");
      assert.equal(p.model, "gpt-6-luna");
      assert.equal(p.effort, "max");
      assert.deepEqual(p.invocation, ["codex exec"]);
    } finally {
      sb.done();
    }
  });
});

describe("delegation cli: lapse reasons", () => {
  it("runner open at capacity uses the same oldest-first eviction", async () => {
    const sb = sandbox();
    try {
      const seed = idOf(await sb.open(agent()));
      const store = sb.store();
      const [p] = listPending(store);
      for (let i = 1; i < 200; i++) {
        createPending(store, {
          ...p,
          id: `d-${i.toString(16).padStart(12, "0")}`,
          toolUseId: `seed-${i}`,
          openedAt: "2026-10-29T00:00:01.000Z",
        });
      }
      const r = await sb.open(runner(), { now: "2026-10-29T00:00:02.000Z" });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(listPending(store).length, 200);
      const [lapse] = readLedger(store).rows;
      assert.equal(lapse.id, seed);
      assert.equal(lapse.reason, "capacity");
    } finally {
      sb.done();
    }
  });

  it("open at capacity lapses the oldest pending with reason capacity", async () => {
    const sb = sandbox();
    try {
      const seed = idOf(await sb.open(agent()));
      const store = sb.store();
      const [p] = listPending(store);
      for (let i = 1; i < 200; i++) {
        const id = `d-${i.toString(16).padStart(12, "0")}`;
        createPending(store, {
          ...p,
          id,
          toolUseId: `seed-${i}`,
          openedAt: "2026-10-29T00:00:01.000Z",
        });
      }
      const r = await sb.open(agent({ tool_use_id: "new" }), {
        now: "2026-10-29T00:00:02.000Z",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(listPending(store).length, 200);
      const lapse = readLedger(store).rows.find((r) => r.type === "lapse");
      assert.equal(lapse.id, seed);
      assert.equal(lapse.reason, "capacity");
    } finally {
      sb.done();
    }
  });

  it("lapse writes reason manual and exits zero", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      const r = await sb.run(["lapse", id]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(listPending(sb.store()).length, 0);
      const [row] = readLedger(sb.store()).rows;
      assert.equal(row.id, id);
      assert.equal(row.reason, "manual");
    } finally {
      sb.done();
    }
  });
});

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

      it("offload is an unknown command, whatever flags follow", async () => {
        for (const args of [
          ["offload", "--model", "x"],
          ["offload", "--exposure", "external-ok", "--model", "x"],
        ]) {
          const sb = sandbox();
          try {
            const r = await sb.run(args);
            assert.equal(r.status, 2, r.stderr);
            assert.match(r.stderr, /unknown command: offload/);
            assert.equal(readLedger(sb.store()).rows.length, 0);
          } finally {
            sb.done();
          }
        }
      });
      it("offload is not listed in --help", async () => {
        const sb = sandbox();
        try {
          const r = await sb.run(["--help"]);
          assert.doesNotMatch(r.stdout, /offload|opencode|exposure/);
        } finally {
          sb.done();
        }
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
      it("--exclude accepts codex and the codex rows; removed names exit 2", async () => {
        const sb = sandbox();
        try {
          for (const name of ["codex", "codex-terra", "codex-luna-max"]) {
            const ok = await sb.run([...ROUTE, "--exclude", name]);
            assert.equal(ok.status, 0, `${name}: ${ok.stderr}`);
          }
          for (const name of [
            "opencode-go",
            "sarashina",
            "opencode-go-kimi",
            "sarashina-mini",
            "opencode-free-glm",
          ]) {
            const refused = await sb.run([...ROUTE, "--exclude", name]);
            assert.equal(refused.status, 2, name);
            assert.equal(refused.stdout, "", name);
          }
        } finally {
          sb.done();
        }
      });
      it("route prints codex rows only and never mentions removed destinations", async () => {
        const sb = sandbox();
        try {
          const usageBin = seedRouteUsage(sb, {
            claude: routeUsageEntry(90),
            codex: routeUsageEntry(2),
          });
          const r = await sb.run(ROUTE, {
            extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin },
          });
          assert.equal(r.status, 0, r.stderr);
          assert.match(r.stdout, /^推奨: codex /m);
          assert.doesNotMatch(
            r.stdout,
            /ルール 0|外部送信|区分:|保留:|sarashina|opencode|offload/i,
          );
        } finally {
          sb.done();
        }
      });
      it("--exposure is skipped like any unknown flag, before or after --kind", async () => {
        const sb = sandbox();
        try {
          const plain = await sb.run(ROUTE);
          assert.equal(plain.status, 0, plain.stderr);
          for (const args of [
            [...ROUTE, "--exposure", "external-ok"],
            ["route", "--exposure", "external-ok", ...ROUTE.slice(1)],
            [...ROUTE, "--exposure=private-ok"],
            [...ROUTE, "--exposure"],
          ]) {
            const r = await sb.run(args);
            assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
            assert.equal(r.stdout, plain.stdout, args.join(" "));
          }
        } finally {
          sb.done();
        }
      });
      it("a ledger row from a removed harness is read, not skipped, and does not move the recommendation", async () => {
        const without = sandbox();
        const withOld = sandbox();
        try {
          const old = {
            v: 1,
            type: "delegation",
            id: "d-0123456789ab",
            at: "2026-10-28T00:00:00.000Z",
            harness: "opencode",
            invocation: ["delegation offload"],
            model: "opencode-go/x",
            effort: "high",
            kind: "impl",
            size: "M",
            sessionId: "s1",
            manual: false,
            durationMs: null,
            endReason: null,
            verdict: "adopted",
          };
          appendLedger(withOld.store(), old);
          const ledger = readLedger(withOld.store());
          assert.equal(ledger.rows.length, 1);
          assert.deepEqual(ledger.skipped, { version: 0, type: 0, broken: 0 });
          assert.equal(ledger.rows[0].harness, "?");
          assert.match(displayModel(ledger.rows[0].model), /^m-/);

          const [a, b] = await Promise.all(
            [without, withOld].map(async (sb) => {
              const usageBin = seedRouteUsage(sb, {
                claude: routeUsageEntry(90),
                codex: routeUsageEntry(2),
              });
              return sb.run(ROUTE, {
                extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin },
              });
            }),
          );
          assert.equal(b.status, 0, b.stderr);
          assert.match(b.stdout, /\?\/m-[0-9a-f]{6}\//);
          assert.doesNotMatch(b.stdout, /読み飛ばし/);
          const recommendation = (r) =>
            r.stdout.split("\n").filter((l) => l.startsWith("推奨:"));
          assert.deepEqual(recommendation(b), recommendation(a));
        } finally {
          without.done();
          withOld.done();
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
  it("the Mod's exclusion list covers every subcommand --help lists", async () => {
    const sb = sandbox();
    try {
      const help = (await sb.run(["--help"])).stdout;
      const block = help.split("Commands:\n")[1].split("\n\n")[0];
      const listed = new Set(
        [...block.matchAll(/^ {2}([a-z][a-z-]*)/gm)].map((m) => m[1]),
      );
      assert.ok(listed.has("pending") && !listed.has("offload"));
      const unplaced = [...listed].filter(
        (name) => !NON_DELEGATION_SUBCOMMANDS.has(name),
      );
      assert.deepEqual(unplaced, []);
    } finally {
      sb.done();
    }
  });

  it("no pendings prints nothing and exits 0; --help lists pending and launch", async () => {
    const sb = sandbox();
    try {
      const r = await sb.run(["pending"]);
      assert.equal(r.status, 0);
      assert.equal(r.stdout, "");
      const help = await sb.run(["--help"]);
      assert.match(help.stdout, /\n {2}pending /);
      assert.match(help.stdout, /\n {2}launch /);
      const launchHelp = await sb.run(["launch", "--help"]);
      assert.equal(launchHelp.status, 0);
      assert.match(launchHelp.stdout, /\n {2}launch /);
    } finally {
      sb.done();
    }
  });
});

describe("delegation cli: close duration basis", () => {
  for (const basis of ["notified", "unknown-result"]) {
    it(`close persists ${basis} through record`, async () => {
      const sb = sandbox();
      try {
        const id = idOf(await sb.open(agent()));
        const result = await sb.run([
          "close",
          id,
          "--reason",
          "answer",
          "--duration-ms",
          "1234",
          "--duration-basis",
          basis,
        ]);
        assert.equal(result.status, 0, result.stderr);
        const pending = listPending(sb.store()).find((p) => p.id === id);
        assert.equal(pending.durationBasis, basis);
        assert.equal(pending.durationMs, 1234);
        assert.equal((await sb.run(["record", id, ...REC])).status, 0);
        assert.equal(readLedger(sb.store()).rows[0].durationBasis, basis);
      } finally {
        sb.done();
      }
    });
  }
  it("close after a 25-hour notification stores null duration and notified basis", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      const result = await sb.run(
        [
          "close",
          id,
          "--reason",
          "answer",
          "--duration-ms",
          String(25 * 3600000),
          "--duration-basis",
          "notified",
        ],
        { now: "2026-10-30T01:00:00.000Z" },
      );
      assert.equal(result.status, 0, result.stderr);
      const pending = listPending(sb.store()).find((p) => p.id === id);
      assert.equal(pending.durationMs, null);
      assert.equal(pending.durationBasis, "notified");
      assert.equal(pending.endReason, "answer");
      assert.equal(pending.closedAt, "2026-10-30T01:00:00.000Z");
    } finally {
      sb.done();
    }
  });
  for (const value of ["bogus", "", "notified\n"]) {
    it(`close refuses invalid duration basis ${JSON.stringify(value)}`, async () => {
      const sb = sandbox();
      try {
        const id = idOf(await sb.open(agent()));
        assert.equal(
          (await sb.run(["close", id, "--duration-basis", value])).status,
          2,
        );
        assert.equal(listPending(sb.store())[0].closedAt, null);
      } finally {
        sb.done();
      }
    });
  }
  it("close without duration basis preserves measured rows", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal(
        (
          await sb.run([
            "close",
            id,
            "--reason",
            "answer",
            "--duration-ms",
            "42",
          ])
        ).status,
        0,
      );
      assert.equal((await sb.run(["record", id, ...REC])).status, 0);
      assert.equal(
        Object.hasOwn(readLedger(sb.store()).rows[0], "durationBasis"),
        false,
      );
      assert.equal(readLedger(sb.store()).rows[0].durationMs, 42);
    } finally {
      sb.done();
    }
  });
});

describe("delegation cli: agy-cli harness", () => {
  it("reviewer-casm-run open accepts agy-cli and records it through close and record", async () => {
    const sb = sandbox();
    try {
      for (const model of ["gemini-4-carbon-low", "claude-opus-5-5-low"]) {
        const r = await sb.open(
          runner({ harness: "agy-cli", reviewer: "logic-validator", model }),
        );
        assert.equal(r.status, 0, r.stderr);
        const id = idOf(r);
        assert.equal(r.stdout, `${id} agy-cli ${model} max\n`);
        const close = await sb.run([
          "close",
          id,
          "--reason",
          "answer",
          "--duration-ms",
          "1000",
        ]);
        assert.equal(close.status, 0, close.stderr);
        const record = await sb.run(["record", id, ...REC]);
        assert.equal(record.status, 0, record.stderr);
      }
      const rows = readLedger(sb.store()).rows;
      assert.deepEqual(
        rows.map((r) => [r.harness, r.model]),
        [
          ["agy-cli", "gemini-4-carbon-low"],
          ["agy-cli", "claude-opus-5-5-low"],
        ],
      );
    } finally {
      sb.done();
    }
  });

  for (const extra of [
    { model: "gpt-6-luna" },
    { model: "sonnet" },
    { model: "inherit" },
    { model: "unknown" },
    { model: "gemini-4-carbon-low", effort: "unknown" },
  ]) {
    it(`reviewer-casm-run rejects agy-cli payload ${JSON.stringify(extra)}`, async () => {
      const sb = sandbox();
      try {
        const r = await sb.open(
          runner({
            harness: "agy-cli",
            reviewer: "logic-validator",
            effort: "high",
            ...extra,
          }),
        );
        assert.equal(r.status, 2, r.stderr);
        assert.equal(listPending(sb.store()).length, 0);
      } finally {
        sb.done();
      }
    });
  }

  it("--help and launch --help mention agy and that --effort is optional for it", async () => {
    const sb = sandbox();
    try {
      for (const args of [["--help"], ["launch", "--help"]]) {
        const r = await sb.run(args);
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, /--agent <codex\|claude\|agy>/);
        assert.match(r.stdout, /\[--effort <e>\]/);
        assert.match(r.stdout, /optional/);
      }
    } finally {
      sb.done();
    }
  });

  it("a pre-change build (HARNESSES without agy-cli) shows agy-cli as ? and records a lapse as other, leaving the input untouched", async () => {
    const sb = sandbox();
    const oldDir = realpathSync(mkdtempSync(join(tmpdir(), "delegation-old-")));
    try {
      const srcDir = new URL(
        "../home/dot_local/share/delegation/",
        import.meta.url,
      ).pathname;
      cpSync(srcDir, oldDir, { recursive: true });
      const schemaPath = join(oldDir, "schema.ts");
      const schemaSrc = readFileSync(schemaPath, "utf8");
      assert.ok(schemaSrc.includes('  "agy-cli",\n'));
      writeFileSync(schemaPath, schemaSrc.replace('  "agy-cli",\n', ""));
      const oldSchema = await import(`${schemaPath}?old`);
      assert.equal(oldSchema.HARNESSES.includes("agy-cli"), false);

      const agyRow = {
        v: 1,
        type: "delegation",
        id: "d-0123456789ab",
        at: "2026-10-29T00:00:00.000Z",
        harness: "agy-cli",
        invocation: ["casm spawn"],
        model: "gemini-4-carbon-low",
        effort: "unknown",
        kind: "impl",
        size: "M",
        sessionId: "s1",
        manual: false,
        durationMs: null,
        endReason: null,
        verdict: "adopted",
      };
      const before = JSON.stringify(agyRow);
      const parsed = oldSchema.parseRow(JSON.stringify(agyRow));
      assert.equal(parsed.ok, true);
      assert.equal(parsed.row.harness, "?");
      assert.equal(JSON.stringify(agyRow), before);

      const lapseId = "d-aaaaaaaaaaaa";
      const lapse = {
        v: 1,
        type: "lapse",
        id: lapseId,
        at: "2026-10-29T00:00:00.000Z",
        openedAt: "2026-10-29T00:00:00.000Z",
        harness: "agy-cli",
        invocation: ["delegation launch"],
        model: "gemini-4-carbon-low",
        effort: "unknown",
        sessionId: "s1",
        durationMs: null,
        reason: "stale",
      };
      appendLedger(sb.store(), lapse);
      const res = spawnSync(
        process.execPath,
        [join(oldDir, "main.ts"), "record", lapseId, ...REC],
        {
          env: { ...sb.env, DELEGATION_NOW: "2026-10-29T00:00:00.000Z" },
          encoding: "utf8",
        },
      );
      assert.equal(res.status, 0, res.stderr);
      const rows = readLedger(sb.store()).rows;
      const recorded = rows.find((r) => r.type === "delegation");
      assert.equal(recorded.id, lapseId);
      assert.equal(recorded.harness, "other");
    } finally {
      rmSync(oldDir, { recursive: true, force: true });
      sb.done();
    }
  });
});
