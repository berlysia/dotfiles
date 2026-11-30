import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "../../implementations/agent-board-taint.ts";
import { isTainted, readTaint } from "../../lib/agent-board/session.ts";

const HOOK = fileURLToPath(
  new URL("../../implementations/agent-board-taint.ts", import.meta.url),
);
const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const data = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-taint-")));
  temps.push(data);
  const env = { XDG_DATA_HOME: data };
  const root = join(data, "agent-board");
  const call = (input: Record<string, unknown>) =>
    run({ hook_event_name: "PostToolUse", session_id: "s1", ...input }, env);
  return { data, env, root, call };
}

const tainting: [string, Record<string, unknown>][] = [
  ["WebFetch", { tool_name: "WebFetch" }],
  ["an MCP tool", { tool_name: "mcp__github__pull_request_read" }],
  [
    "curl by path after git",
    {
      tool_name: "Bash",
      tool_input: { command: "git status && /usr/bin/curl -s x" },
    },
  ],
  ["WebSearch from a subagent", { tool_name: "WebSearch", agent_id: "a1" }],
];
const clean: [string, Record<string, unknown>][] = [
  ["echo curl", { tool_name: "Bash", tool_input: { command: "echo curl" } }],
  ["ghq list", { tool_name: "Bash", tool_input: { command: "ghq list" } }],
  ["Read", { tool_name: "Read", tool_input: { file_path: "/x" } }],
];

describe("agent-board-taint", () => {
  for (const [name, input] of tainting)
    it(`taints for ${name}`, () => {
      const { call, root } = setup();
      ok(call(input));
      ok(isTainted(root, "s1"));
    });
  it("records the first reason with the tool and at most two command words", () => {
    const { call, root } = setup();
    ok(
      call({
        tool_name: "Bash",
        tool_input: { command: "git fetch && gh pr view 3 --json body" },
      }),
    );
    call({ tool_name: "WebFetch" });
    strictEqual(readTaint(root, "s1")?.reason, "Bash: gh pr");
    const other = setup();
    other.call({
      tool_name: "Bash",
      tool_input: { command: "curl -s https://x/?t=1" },
    });
    strictEqual(readTaint(other.root, "s1")?.reason, "Bash: curl");
    const mcp = setup();
    mcp.call({ tool_name: "mcp__github__pull_request_read" });
    strictEqual(
      readTaint(mcp.root, "s1")?.reason,
      "mcp__github__pull_request_read",
    );
  });
  for (const [name, input] of clean)
    it(`does not taint for ${name}`, () => {
      const { call, root } = setup();
      ok(!call(input));
      ok(!isTainted(root, "s1"));
    });

  // root で走る CI では権限で書けなくできないので、symlink の保存先（使わずに失敗する）で書けない状態を作る
  it("returns quietly when the store cannot be used", () => {
    const { data, call, root } = setup();
    const target = join(data, "elsewhere");
    mkdirSync(target);
    symlinkSync(target, root);
    strictEqual(call({ tool_name: "WebFetch" }), false);
    deepStrictEqual(readdirSync(target), []);
  });

  it("prints nothing and exits 0 on broken stdin", () => {
    const { env } = setup();
    const r = spawnSync(process.execPath, [HOOK], {
      input: "{not json",
      env: { ...process.env, ...env },
      encoding: "utf8",
    });
    strictEqual(r.status, 0);
    strictEqual(r.stdout, "");
  });
});
