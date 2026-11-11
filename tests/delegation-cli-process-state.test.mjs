import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { spawnSync } from "node:child_process";

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

import { join } from "node:path";
import {
  appendLedger,
  createPending,
  foldLedger,
  listPending,
  readLedger,
  readPending,
} from "../home/dot_local/share/delegation/store.ts";
import {
  main,
  sandbox,
  addHostExecutable,
  seedRouteUsage,
  agent,
  ID_RE,
  idOf,
  REC,
  recordedRow,
} from "./lib/delegation-cli-support.mjs";

// Each test owns its sandbox, so process-launching tests can overlap.
describe("delegation cli (process)", { concurrency: 8 }, () => {
  it("discard: removes all open pendings for a tool_use_id without ledger rows", async () => {
    const sb = sandbox();
    try {
      const opened = await sb.open({
        tool: "Bash",
        tool_use_id: "discard-many",
        sessionId: "s1",
        command: "codex exec x; codex exec y",
      });
      assert.equal(opened.status, 0, opened.stderr);
      const beforeRows = readLedger(sb.store()).rows.length;
      const discarded = await sb.run([
        "discard",
        "--tool-use-id",
        "discard-many",
      ]);
      assert.equal(discarded.status, 0, discarded.stderr);
      assert.equal(
        listPending(sb.store()).some((p) => p.toolUseId === "discard-many"),
        false,
      );
      assert.equal(readLedger(sb.store()).rows.length, beforeRows);
    } finally {
      sb.done();
    }
  });

  it("discard: removes one pending by tool_use_id", async () => {
    const sb = sandbox();
    try {
      const opened = await sb.open(agent({ tool_use_id: "discard-one" }));
      assert.equal(opened.status, 0, opened.stderr);
      const r = await sb.run(["discard", "--tool-use-id", "discard-one"]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(listPending(sb.store()).length, 0);
      assert.equal(readLedger(sb.store()).rows.length, 0);
    } finally {
      sb.done();
    }
  });

  it("discard: refuses missing, invalid, closed and bound pendings", async () => {
    const sb = sandbox();
    try {
      assert.equal(
        (await sb.run(["discard", "--tool-use-id", "missing"])).status,
        1,
      );
      assert.equal(
        (await sb.run(["discard", "--tool-use-id", "../x"])).status,
        1,
      );

      const closed = await sb.open(agent({ tool_use_id: "closed" }));
      const closedId = idOf(closed);
      await sb.run(["close", closedId, "--reason", "answer"]);
      const closedDiscard = await sb.run([
        "discard",
        "--tool-use-id",
        "closed",
      ]);
      assert.equal(closedDiscard.status, 1);
      assert.equal(
        readPending(sb.store(), closedId).closedAt,
        "2026-10-29T00:00:00.000Z",
      );

      const bound = await sb.open(agent({ tool_use_id: "bound" }));
      const boundId = idOf(bound);
      await sb.run(["bind", boundId, "--agent-id", "agent-1"]);
      const boundDiscard = await sb.run(["discard", "--tool-use-id", "bound"]);
      assert.equal(boundDiscard.status, 1);
      assert.equal(readPending(sb.store(), boundId).agentId, "agent-1");
      assert.equal(readLedger(sb.store()).rows.length, 0);
    } finally {
      sb.done();
    }
  });

  it("open: reads a 200 KB command in full", async () => {
    const sb = sandbox();
    try {
      const prefix = "echo ";
      const suffix = "; codex exec x";
      const command =
        prefix + "x".repeat(200_000 - prefix.length - suffix.length) + suffix;
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "large",
        sessionId: "s1",
        command,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(listPending(sb.store()).length, 1);
    } finally {
      sb.done();
    }
  });

  it("open: accepts JSON-expanded commands above 16 KB", async () => {
    const sb = sandbox();
    try {
      const command = `${'"\n'.repeat(125_000)}codex exec x`;
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "escaped",
        sessionId: "s1",
        command,
      });
      assert.ok(r.status === 0 || r.status === 1, r.stderr);
      assert.notEqual(r.status, 2, r.stderr);
    } finally {
      sb.done();
    }
  });

  it("open: malformed, incomplete and over-limit input exits 2", async () => {
    const sb = sandbox();
    try {
      const before = listPending(sb.store()).length;
      assert.equal(
        (await sb.processRun(["open"], { input: "not json" })).status,
        2,
      );
      assert.equal(
        (
          await sb.processRun(["open"], {
            input: JSON.stringify({
              v: 1,
              tool: "Bash",
              sessionId: "s1",
              command: "codex exec x",
            }),
          })
        ).status,
        2,
      );
      assert.equal(
        (
          await sb.processRun(["open"], {
            input: "x".repeat(2 * 1024 * 1024 + 1),
          })
        ).status,
        2,
      );
      assert.equal(listPending(sb.store()).length, before);
    } finally {
      sb.done();
    }
  });

  it("open: frees enough capacity for all launches before creating them", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      for (let i = 0; i < 199; i++) {
        createPending(store, {
          v: 1,
          id: `d-${i.toString(16).padStart(12, "0")}`,
          openedAt: new Date(Date.UTC(2026, 9, 28, 0, 0, i)).toISOString(),
          sessionId: "s1",
          toolUseId: `seed-${i}`,
          harness: "claude-code-agent",
          invocation: [],
          model: "sonnet",
          effort: "high",
          agentId: null,
          closedAt: null,
          endReason: null,
          durationMs: null,
        });
      }
      const r = await sb.open({
        tool: "Bash",
        tool_use_id: "capacity",
        sessionId: "s1",
        command: "codex exec a; codex exec b; codex exec c",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(listPending(store).length, 200);
      assert.equal(foldLedger(readLedger(store).rows).lapses.length, 2);
      assert.equal(
        listPending(store).filter((p) => p.toolUseId === "capacity").length,
        3,
      );
    } finally {
      sb.done();
    }
  });

  it("open: old pending files without launchIndex can be reused", async () => {
    const sb = sandbox();
    try {
      const payload = {
        tool: "Bash",
        tool_use_id: "legacy",
        sessionId: "s1",
        command: "codex exec x",
      };
      const first = await sb.open(payload);
      const id = idOf(first);
      const path = join(
        sb.env.XDG_DATA_HOME,
        "delegation-ledger",
        "pending",
        `${id}.json`,
      );
      const raw = JSON.parse(readFileSync(path, "utf8"));
      delete raw.launchIndex;
      writeFileSync(path, `${JSON.stringify(raw)}\n`);
      const again = await sb.open(payload);
      assert.equal(again.status, 0, again.stderr);
      assert.equal(again.stdout, first.stdout);
      assert.equal(listPending(sb.store()).length, 1);
    } finally {
      sb.done();
    }
  });

  it("open: only allowed keys reach the pending file", async () => {
    const sb = sandbox();
    try {
      const r = await sb.open(
        agent({
          prompt: "PROMPT-SENTINEL",
          description: "DESC-SENTINEL",
          foo: "FOO-SENTINEL",
        }),
      );
      assert.equal(r.status, 0, r.stderr);
      const dir = join(sb.env.XDG_DATA_HOME, "delegation-ledger/pending");
      const text = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
      for (const s of ["PROMPT-SENTINEL", "DESC-SENTINEL", "FOO-SENTINEL"]) {
        assert.equal(text.includes(s), false, s);
      }
      const b = await sb.open({
        tool: "Bash",
        tool_use_id: "tu8",
        sessionId: "s1",
        command: "opencode run -m opencode-go/kimi-k2.7-code CMD-SENTINEL",
      });
      const t2 = readFileSync(join(dir, `${idOf(b)}.json`), "utf8");
      assert.equal(t2.includes("CMD-SENTINEL"), false);
      assert.equal(t2.includes("opencode run -m"), false);
    } finally {
      sb.done();
    }
  });

  it("bind: first agent id wins; bad input and missing pending exit 1", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal((await sb.run(["bind", id, "--agent-id", "ag1"])).status, 0);
      assert.equal((await sb.run(["bind", id, "--agent-id", "ag2"])).status, 0);
      assert.equal(readPending(sb.store(), id).agentId, "ag1");
      assert.equal(
        (await sb.run(["bind", "d-000000000000", "--agent-id", "a"])).status,
        1,
      );
      assert.equal(
        (await sb.run(["bind", id, "--agent-id", "../x"])).status,
        1,
      );
    } finally {
      sb.done();
    }
  });

  it("close: first close wins; unknown values degrade to null", async () => {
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
            "1000",
          ])
        ).status,
        0,
      );
      await sb.run(["close", id, "--reason", "error", "--duration-ms", "5"], {
        now: "2026-10-29T05:00:00.000Z",
      });
      const p = readPending(sb.store(), id);
      assert.equal(p.endReason, "answer");
      assert.equal(p.durationMs, 1000);
      assert.equal(p.closedAt, "2026-10-29T00:00:00.000Z");

      const id2 = idOf(await sb.open(agent({ tool_use_id: "tu-b" })));
      const r = await sb.run([
        "close",
        id2,
        "--reason",
        "weird",
        "--duration-ms",
        "86400001",
      ]);
      assert.equal(r.status, 0);
      const p2 = readPending(sb.store(), id2);
      assert.equal(p2.endReason, null);
      assert.equal(p2.durationMs, null);
      assert.notEqual(p2.closedAt, null);
    } finally {
      sb.done();
    }
  });

  it("close --agent-id: no match is a quiet success", async () => {
    const sb = sandbox();
    try {
      const a = idOf(await sb.open(agent({ tool_use_id: "ta" })));
      await sb.run(["bind", a, "--agent-id", "one"]);
      const before = JSON.stringify(listPending(sb.store()));
      assert.equal(
        (await sb.run(["close", "--agent-id", "nomatch", "--reason", "answer"]))
          .status,
        0,
      );
      assert.equal(JSON.stringify(listPending(sb.store())), before);
    } finally {
      sb.done();
    }
  });

  it("close --agent-id: two matches fail without changes", async () => {
    const sb = sandbox();
    try {
      const a = idOf(await sb.open(agent({ tool_use_id: "ta" })));
      const b = idOf(await sb.open(agent({ tool_use_id: "tb" })));
      await sb.run(["bind", a, "--agent-id", "same"]);
      await sb.run(["bind", b, "--agent-id", "same"]);
      const before = JSON.stringify(listPending(sb.store()));
      assert.equal(
        (await sb.run(["close", "--agent-id", "same", "--reason", "answer"]))
          .status,
        1,
      );
      assert.equal(JSON.stringify(listPending(sb.store())), before);
    } finally {
      sb.done();
    }
  });

  it("record: twice is idempotent and prints the stored verdict", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal((await sb.run(["record", id, ...REC])).status, 0);
      const again = await sb.run([
        "record",
        id,
        "--kind",
        "impl",
        "--size",
        "M",
        "--verdict",
        "discarded",
      ]);
      assert.equal(again.status, 0);
      assert.match(again.stdout, /adopted/);
      assert.equal(readLedger(sb.store()).rows.length, 1);
      assert.equal(listPending(sb.store()).length, 0);
    } finally {
      sb.done();
    }
  });

  it("record: durationMs, endReason and at come from the pending", async () => {
    const sb = sandbox();
    try {
      const id = idOf(
        await sb.open(agent(), { now: "2026-10-29T00:00:00.000Z" }),
      );
      await sb.run(
        ["close", id, "--duration-ms", "3600000", "--reason", "answer"],
        {
          now: "2026-10-29T01:00:00.000Z",
        },
      );
      await sb.run(["record", id, ...REC], { now: "2026-10-29T02:00:00.000Z" });
      const row = readLedger(sb.store()).rows[0];
      assert.equal(row.durationMs, 3600000);
      assert.equal(row.endReason, "answer");
      assert.equal(row.at, "2026-10-29T00:00:00.000Z");

      const id2 = idOf(await sb.open(agent({ tool_use_id: "tu-c" })));
      await sb.run(["record", id2, ...REC]);
      const row2 = readLedger(sb.store()).rows[1];
      assert.equal(row2.durationMs, null);
      assert.equal(row2.endReason, null);
    } finally {
      sb.done();
    }
  });

  it("record: bad enums, bad id and missing ids exit 1 without touching files", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal(
        (
          await sb.run([
            "record",
            id,
            "--kind",
            "nope",
            "--size",
            "M",
            "--verdict",
            "adopted",
          ])
        ).status,
        1,
      );
      assert.equal((await sb.run(["record", "../x", ...REC])).status, 1);
      assert.equal(
        (await sb.run(["record", "d-000000000000", ...REC])).status,
        1,
      );
      assert.equal(readLedger(sb.store()).rows.length, 0);
      assert.notEqual(readPending(sb.store(), id), null);
    } finally {
      sb.done();
    }
  });

  it("lapse then record writes a delegation row and clears the lapse", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal((await sb.run(["lapse", id])).status, 0);
      assert.equal(foldLedger(readLedger(sb.store()).rows).lapses.length, 1);
      assert.equal((await sb.run(["record", id, ...REC])).status, 0);
      const folded = foldLedger(readLedger(sb.store()).rows);
      assert.equal(folded.lapses.length, 0);
      assert.equal(folded.delegations.length, 1);
      assert.equal(folded.delegations[0].model, "sonnet");
    } finally {
      sb.done();
    }
  });

  it("lapse and close on a missing pending", async () => {
    const sb = sandbox();
    try {
      assert.equal((await sb.run(["lapse", "d-000000000000"])).status, 1);
      assert.equal((await sb.run(["close", "d-000000000000"])).status, 0);
    } finally {
      sb.done();
    }
  });

  it("record after a crash between append and delete only removes the pending", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["record", id, ...REC]);
      createPending(sb.store(), {
        v: 1,
        id,
        openedAt: "2026-10-29T00:00:00.000Z",
        sessionId: "s1",
        toolUseId: "tu1",
        harness: "claude-code-agent",
        invocation: [],
        model: "sonnet",
        effort: "high",
        agentId: null,
        closedAt: null,
        endReason: null,
        durationMs: null,
      });
      assert.equal((await sb.run(["record", id, ...REC])).status, 0);
      assert.equal(readLedger(sb.store()).rows.length, 1);
      assert.equal(readPending(sb.store(), id), null);
    } finally {
      sb.done();
    }
  });

  it("record --manual", async () => {
    const sb = sandbox();
    try {
      const r = await sb.run([
        "record",
        "--manual",
        "--harness",
        "cursor",
        "--model",
        "composer-2",
        "--effort",
        "unknown",
        ...REC,
      ]);
      assert.equal(r.status, 0, r.stderr);
      const row = readLedger(sb.store()).rows[0];
      assert.match(row.id, ID_RE);
      assert.equal(row.manual, true);
      assert.equal(row.sessionId, null);
      assert.equal(row.harness, "cursor");
      assert.deepEqual(row.invocation, ["manual"]);
      const bad = await sb.run([
        "record",
        "--manual",
        "--harness",
        "cursor",
        "--size",
        "M",
        "--verdict",
        "adopted",
      ]);
      assert.equal(bad.status, 1);
    } finally {
      sb.done();
    }
  });

  it("amend", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["record", id, ...REC]);
      assert.equal(
        (await sb.run(["amend", "d-000000000000", "--rework"])).status,
        1,
      );
      assert.equal((await sb.run(["amend", id])).status, 1);
      assert.equal(
        (await sb.run(["amend", id, "--rework", "--later-defect", "ci"]))
          .status,
        1,
      );
      assert.equal(
        (await sb.run(["amend", id, "--later-defect", "bogus"])).status,
        1,
      );
      assert.equal(
        (await sb.run(["amend", id, "--later-defect", "ci"])).status,
        0,
      );
      assert.equal((await sb.run(["amend", id, "--rework"])).status, 0);
      const d = foldLedger(readLedger(sb.store()).rows).delegations[0];
      assert.equal(d.reworks, 1);
      assert.deepEqual(d.laterDefects, ["ci"]);
    } finally {
      sb.done();
    }
  });

  it("amend --exclude records the reason and review lists the id", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["record", id, ...REC]);
      const amended = await sb.run(["amend", id, "--exclude", "comparison"]);
      assert.equal(amended.status, 0, amended.stderr);
      assert.equal(amended.stdout, `amended ${id}\n`);
      const amendRows = readLedger(sb.store()).rows.filter(
        (row) => row.type === "amend" && row.excluded !== undefined,
      );
      assert.equal(amendRows.length, 1);
      assert.equal(amendRows[0].excluded.reason, "comparison");

      const review = await sb.run(["review"]);
      assert.equal(review.status, 0, review.stderr);
      assert.match(review.stdout, /集計から外した: 1 件/);
      assert.match(review.stdout, new RegExp(`${id}: comparison`));
    } finally {
      sb.done();
    }
  });

  it("amend --exclude accepts a lapse-only id", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      assert.equal((await sb.run(["lapse", id])).status, 0);
      const amended = await sb.run(["amend", id, "--exclude", "comparison"]);
      assert.equal(amended.status, 0, amended.stderr);
      assert.equal(amended.stdout, `amended ${id}\n`);
      assert.equal(foldLedger(readLedger(sb.store()).rows).excluded, 1);
    } finally {
      sb.done();
    }
  });

  it("amend --exclude reports an already excluded id without appending", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["record", id, ...REC]);
      await sb.run(["amend", id, "--exclude", "comparison"]);
      const rowCount = readLedger(sb.store()).rows.length;
      const repeated = await sb.run(["amend", id, "--exclude", "comparison"]);
      assert.equal(repeated.status, 0, repeated.stderr);
      assert.equal(repeated.stdout, `already-excluded ${id}\n`);
      assert.equal(readLedger(sb.store()).rows.length, rowCount);
    } finally {
      sb.done();
    }
  });

  it("amend --exclude rejects an unknown id without appending", async () => {
    const sb = sandbox();
    try {
      const id = "d-000000000000";
      const before = readLedger(sb.store()).rows.length;
      const result = await sb.run(["amend", id, "--exclude", "comparison"]);
      assert.equal(result.status, 1);
      assert.equal(readLedger(sb.store()).rows.length, before);
    } finally {
      sb.done();
    }
  });

  it("amend exclusion validates its reason and accepts exactly one action", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["record", id, ...REC]);
      const before = readLedger(sb.store()).rows.length;
      for (const args of [
        ["--exclude", "Bad Reason"],
        ["--exclude", "comparison\n"],
        ["--exclude", "comparison", "--rework"],
        ["--exclude", "comparison", "--later-defect", "main"],
        ["--exclude", "comparison", "--exclude", "other"],
      ]) {
        assert.equal((await sb.run(["amend", id, ...args])).status, 1);
        assert.equal(readLedger(sb.store()).rows.length, before);
      }
    } finally {
      sb.done();
    }
  });

  it("route reports lower counts after excluding one of two same-cell rows", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      const excludedId = "d-aaaaaaaaaaaa";
      const adoptedId = "d-bbbbbbbbbbbb";
      appendLedger(store, recordedRow(excludedId, "discarded"));
      appendLedger(store, recordedRow(adoptedId, "adopted"));
      const usageBin = seedRouteUsage(sb, {});
      const opts = { extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin } };
      const before = await sb.run(
        ["route", "--kind", "impl", "--size", "M"],
        opts,
      );
      assert.equal(before.status, 0, before.stderr);
      assert.match(before.stdout, /claude-code-agent\/sonnet\/high: n=2/);
      assert.doesNotMatch(before.stdout, /集計から外した/);

      const amended = await sb.run([
        "amend",
        excludedId,
        "--exclude",
        "comparison",
      ]);
      assert.equal(amended.status, 0, amended.stderr);
      const after = await sb.run(
        ["route", "--kind", "impl", "--size", "M"],
        opts,
      );
      assert.equal(after.status, 0, after.stderr);
      assert.match(after.stdout, /claude-code-agent\/sonnet\/high: n=1/);
      assert.match(after.stdout, /集計から外した: 1 件/);
    } finally {
      sb.done();
    }
  });

  it("amend --unexclude restores route counts and removes the review listing", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      const excludedId = "d-aaaaaaaaaaaa";
      const adoptedId = "d-bbbbbbbbbbbb";
      appendLedger(store, recordedRow(excludedId, "discarded"));
      appendLedger(store, recordedRow(adoptedId, "adopted"));
      await sb.run(["amend", excludedId, "--exclude", "comparison"]);

      const amended = await sb.run(["amend", excludedId, "--unexclude"]);
      assert.equal(amended.status, 0, amended.stderr);
      assert.equal(amended.stdout, `amended ${excludedId}\n`);
      const usageBin = seedRouteUsage(sb, {});
      const route = await sb.run(["route", "--kind", "impl", "--size", "M"], {
        extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin },
      });
      assert.equal(route.status, 0, route.stderr);
      assert.match(route.stdout, /claude-code-agent\/sonnet\/high: n=2/);
      assert.doesNotMatch(route.stdout, /集計から外した/);
      const review = await sb.run(["review"]);
      assert.equal(review.status, 0, review.stderr);
      assert.doesNotMatch(
        review.stdout,
        new RegExp(`${excludedId}: comparison`),
      );
    } finally {
      sb.done();
    }
  });

  it("amend --unexclude reports a non-excluded id without appending", async () => {
    const sb = sandbox();
    try {
      const id = "d-aaaaaaaaaaaa";
      appendLedger(sb.store(), recordedRow(id, "adopted"));
      const rowCount = readLedger(sb.store()).rows.length;
      const result = await sb.run(["amend", id, "--unexclude"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `not-excluded ${id}\n`);
      assert.equal(readLedger(sb.store()).rows.length, rowCount);
    } finally {
      sb.done();
    }
  });

  it("amend --unexclude restores a lapse-only id", async () => {
    const sb = sandbox();
    try {
      const id = idOf(await sb.open(agent()));
      await sb.run(["lapse", id]);
      await sb.run(["amend", id, "--exclude", "comparison"]);
      const restored = await sb.run(["amend", id, "--unexclude"]);
      assert.equal(restored.status, 0, restored.stderr);
      assert.equal(restored.stdout, `amended ${id}\n`);
      assert.deepEqual(
        foldLedger(readLedger(sb.store()).rows).lapses.map((l) => l.id),
        [id],
      );
      const review = await sb.run(["review"]);
      assert.doesNotMatch(review.stdout, /集計から外した/);
    } finally {
      sb.done();
    }
  });

  it("review reports malformed exclusion amends", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      const id = "d-aaaaaaaaaaaa";
      appendLedger(store, recordedRow(id, "adopted"));
      appendFileSync(
        store.ledgerPath,
        `${JSON.stringify({
          v: 1,
          type: "amend",
          id,
          at: "2026-10-29T00:00:00.000Z",
          unexcluded: "yes",
        })}\n`,
      );
      const review = await sb.run(["review"]);
      assert.equal(review.status, 0, review.stderr);
      assert.match(review.stdout, /読めない amend: 1 件/);
    } finally {
      sb.done();
    }
  });

  it("review and route list the remaining exclusion after unexcluding one id", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      const first = "d-aaaaaaaaaaaa";
      const second = "d-bbbbbbbbbbbb";
      appendLedger(store, recordedRow(first, "discarded"));
      appendLedger(store, recordedRow(second, "adopted"));
      await sb.run(["amend", first, "--exclude", "comparison"]);
      await sb.run(["amend", second, "--exclude", "duplicate"]);
      await sb.run(["amend", first, "--unexclude"]);

      const review = await sb.run(["review"]);
      assert.equal(review.status, 0, review.stderr);
      assert.match(review.stdout, /集計から外した: 1 件/);
      assert.match(review.stdout, new RegExp(`${second}: duplicate`));
      assert.doesNotMatch(review.stdout, new RegExp(`${first}: comparison`));
      const usageBin = seedRouteUsage(sb, {});
      const route = await sb.run(["route", "--kind", "impl", "--size", "M"], {
        extraEnv: { DELEGATION_AI_USAGE_BIN: usageBin },
      });
      assert.equal(route.status, 0, route.stderr);
      assert.match(route.stdout, /集計から外した: 1 件/);
    } finally {
      sb.done();
    }
  });

  it("open at 200 pendings lapses the oldest and stays at 200", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      for (let i = 0; i < 200; i++) {
        const hex = i.toString(16).padStart(12, "0");
        createPending(store, {
          v: 1,
          id: `d-${hex}`,
          openedAt: new Date(Date.UTC(2026, 9, 28, 0, 0, i)).toISOString(),
          sessionId: "s1",
          toolUseId: `seed-${i}`,
          harness: "claude-code-agent",
          invocation: [],
          model: "sonnet",
          effort: "high",
          agentId: null,
          closedAt: null,
          endReason: null,
          durationMs: null,
        });
      }
      const r = await sb.open(agent({ tool_use_id: "fresh" }));
      assert.equal(r.status, 0, r.stderr);
      const ids = listPending(store).map((p) => p.id);
      assert.equal(ids.length, 200);
      assert.equal(ids.includes("d-000000000000"), false);
      const folded = foldLedger(readLedger(store).rows);
      assert.deepEqual(
        folded.lapses.map((l) => l.id),
        ["d-000000000000"],
      );
    } finally {
      sb.done();
    }
  });

  it("a symlinked data dir exits 1", async () => {
    const sb = sandbox();
    try {
      const target = join(sb.root, "elsewhere");
      mkdirSync(target);
      mkdirSync(sb.env.XDG_DATA_HOME);
      symlinkSync(
        target,
        join(sb.env.XDG_DATA_HOME, "delegation-ledger"),
        "dir",
      );
      // An open that fails inside the store exits 2; 1 means "not a delegation".
      assert.equal((await sb.open(agent())).status, 2);
      assert.equal(existsSync(join(target, "pending")), false);
    } finally {
      sb.done();
    }
  });

  it("record prompts for a review at the 10th record since the last one", async () => {
    const sb = sandbox();
    try {
      const store = sb.store();
      for (let i = 0; i < 8; i++) {
        appendLedger(store, {
          v: 1,
          type: "delegation",
          id: `d-${i.toString(16).padStart(12, "0")}`,
          at: "2026-10-28T00:00:00.000Z",
          harness: "claude-code-agent",
          invocation: [],
          model: "sonnet",
          effort: "high",
          kind: "impl",
          size: "M",
          sessionId: "s",
          manual: false,
          durationMs: null,
          endReason: null,
          verdict: "adopted",
        });
      }
      const first = idOf(await sb.open(agent({ tool_use_id: "r1" })));
      const r9 = await sb.run(["record", first, ...REC]);
      assert.doesNotMatch(r9.stdout, /delegation review/);
      const second = idOf(await sb.open(agent({ tool_use_id: "r2" })));
      const r10 = await sb.run(["record", second, ...REC]);
      assert.match(r10.stdout, /delegation review/);
    } finally {
      sb.done();
    }
  });

  it("the bun entrypoint works too", async (t) => {
    const sb = sandbox();
    try {
      if (!addHostExecutable(sb, "bun")) return t.skip("bun not on PATH");
      const r = spawnSync("bun", ["run", "--silent", main, "open"], {
        encoding: "utf8",
        input: JSON.stringify({ v: 1, ...agent() }),
        env: sb.env,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /^d-[0-9a-f]{12} claude-code-agent sonnet high\n$/,
      );
    } finally {
      sb.done();
    }
  });
});

describe("verdict correction and defect attribution", () => {
  it("serializes concurrent same-value corrections and retains original bytes", async () => {
    const sb = sandbox();
    try {
      const id = "d-aaaaaaaaaaaa";
      appendLedger(sb.store(), recordedRow(id, "adopted"));
      const original = readFileSync(sb.store().ledgerPath, "utf8");
      const args = ["amend", id, "--verdict", "patched", "--reason", "fixed"];
      const results = await Promise.all(
        Array.from({ length: 4 }, () => sb.processRun(args)),
      );
      assert.ok(
        results.every((r) => r.status === 0),
        JSON.stringify(results),
      );
      const text = readFileSync(sb.store().ledgerPath, "utf8");
      assert.ok(text.startsWith(original));
      assert.equal(text.trim().split("\n").length, 2);
      for (const verdict of ["redone", "adopted"])
        assert.equal(
          (
            await sb.run([
              "amend",
              id,
              "--verdict",
              verdict,
              "--reason",
              "reconsidered",
            ])
          ).status,
          0,
        );
      const rows = readLedger(sb.store()).rows;
      assert.equal(foldLedger(rows).delegations[0].verdict, "adopted");
      assert.equal(rows.length, 4);
      for (const flags of [
        ["--verdict", "patched", "--reason", " "],
        ["--verdict", "patched", "--reason", "x".repeat(1001)],
        ["--verdict", "patched", "--reason", "界".repeat(334)],
        ["--verdict", "patched", "--reason", "x".repeat(501)],
        ["--verdict", "wrong", "--reason", "x"],
        ["--verdict", "patched", "--reason"],
        ["--verdict", "patched", "--verdict", "redone", "--reason", "x"],
        ["--reason", "x"],
        ["--verdict", "--reason", "x"],
        ["--verdict", "patched", "--reason", "x", "--reason", "y"],
        ["--later-defect", "main", "--attribution", "invalid"],
        ["--later-defect", "main", "--attribution"],
        [
          "--later-defect",
          "main",
          "--attribution",
          "main",
          "--attribution",
          "delegate",
        ],
        ["--attribution", "main"],
        ["--verdict", "patched", "--reason", "x", "--rework"],
      ]) {
        assert.equal(
          (await sb.run(["amend", id, ...flags])).status,
          1,
          flags.join(" "),
        );
        assert.equal(readLedger(sb.store()).rows.length, 4);
      }
      for (const [found, attribution] of [
        ["main", "delegate"],
        ["reviewer", "main"],
        ["ci", "unknown"],
      ]) {
        assert.equal(
          (
            await sb.run([
              "amend",
              id,
              "--later-defect",
              found,
              "--attribution",
              attribution,
            ])
          ).status,
          0,
        );
      }
      assert.deepEqual(
        foldLedger(readLedger(sb.store()).rows).delegations[0]
          .defectAttributions,
        ["delegate", "main", "unknown"],
      );
    } finally {
      sb.done();
    }
  });
  it("preserves competing corrections in ledger order and rejects non-delegation IDs", async () => {
    const sb = sandbox();
    try {
      const id = "d-aaaaaaaaaaaa";
      appendLedger(sb.store(), recordedRow(id, "adopted"));
      const original = readFileSync(sb.store().ledgerPath, "utf8");
      const results = await Promise.all(
        ["patched", "redone"].map((verdict) =>
          sb.processRun([
            "amend",
            id,
            "--verdict",
            verdict,
            "--reason",
            "checked",
          ]),
        ),
      );
      assert.ok(
        results.every((r) => r.status === 0),
        JSON.stringify(results),
      );
      const rows = readLedger(sb.store()).rows;
      assert.equal(rows.length, 3);
      assert.equal(
        foldLedger(rows).delegations[0].verdict,
        rows.at(-1).verdictCorrection.verdict,
      );
      assert.ok(
        readFileSync(sb.store().ledgerPath, "utf8").startsWith(original),
      );
      const lapseId = "d-bbbbbbbbbbbb";
      appendLedger(sb.store(), {
        ...recordedRow(lapseId, "adopted"),
        type: "lapse",
        openedAt: null,
      });
      const before = readFileSync(sb.store().ledgerPath, "utf8");
      for (const target of [lapseId, "d-cccccccccccc"]) {
        const result = await sb.run([
          "amend",
          target,
          "--verdict",
          "patched",
          "--reason",
          "checked",
        ]);
        assert.equal(result.status, 1);
        assert.equal(readFileSync(sb.store().ledgerPath, "utf8"), before);
      }
    } finally {
      sb.done();
    }
  });
});
