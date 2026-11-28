// 上限だけを見る。件数の正しさは unit/agent-board-cli.test.ts にある
import { ok, strictEqual } from "node:assert";
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runBoardCli } from "../../cli/agent-board.ts";
import { boardPath, RECORD_MARKER } from "../../lib/agent-board/store.ts";

const NOW = new Date("2026-11-28T12:00:00Z");

describe("agent-board show", () => {
  it("shows 200 entries within a second", async () => {
    const data = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-perf-")));
    try {
      const deps = {
        env: { XDG_DATA_HOME: data, CLAUDE_CODE_SESSION_ID: "s1" },
        cwd: data,
        now: NOW,
      };
      await runBoardCli(["id"], deps);
      const rows = Array.from({ length: 200 }, (_, i) =>
        JSON.stringify({
          _: RECORD_MARKER,
          v: 1,
          id: `e${i}`,
          ts: NOW.toISOString(),
          session: "s9",
          harness: "claude",
          agent: null,
          cwd: "/",
          kind: "finding",
          tier: 1,
          body: "あ".repeat(400),
          basis: null,
        }),
      );
      appendFileSync(
        boardPath(join(data, "agent-board"), "s1"),
        `${rows.join("\n")}\n`,
      );
      const started = performance.now();
      const r = await runBoardCli(["show"], deps);
      const ms = performance.now() - started;
      strictEqual(r.stdout.split("\n").filter(Boolean).length, 203);
      ok(ms < 1000, `${ms}ms`);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});
