// Real-process scenarios for the Codex contracts (CONTRACTS.md DW-5, 11):
// workflow-cli runs as its own process with CODEX_THREAD_ID and CODEX_HOME,
// and finds the session from rollout files laid out as Codex writes them.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { cli, pending } from "../support/dw-contract-fixture.ts";
import { buildPlanContent } from "../support/test-helpers.ts";

const PARENT = "01a1a56b-fc9e-77d3-86c3-51453de75951";
const CHILD = "01a1a56d-ee68-7082-95f6-165b3fdb921e";
const REVIEWER = "logic-validator";

type Row = { timestamp: string; type: string; payload: object };
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

function codexFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dw-contract-codex-")));
  const wf = join(root, ".tmp/sessions", PARENT.slice(0, 8));
  const codexHome = join(root, "codex");
  const folder = join(codexHome, "sessions/2026/11/27");
  mkdirSync(wf, { recursive: true });
  mkdirSync(folder, { recursive: true });
  const rollout = join(folder, `rollout-2026-11-27T00-00-00-${PARENT}.jsonl`);
  const meta: Row = {
    type: "session_meta",
    timestamp: iso(-120_000),
    payload: { id: PARENT, source: "cli", cwd: root },
  };
  const put = (path: string, rows: Row[]) =>
    writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, {
      mode: 0o600,
    });
  put(rollout, [meta]);
  const baseline = iso(-90_000);
  writeFileSync(
    join(wf, "plan.md"),
    `${buildPlanContent(pending)}\n## Reviewer Outputs (Round 1)\n`,
  );
  writeFileSync(join(wf, ".round-baseline"), `1\t${baseline}\tplan.md\n`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    CODEX_THREAD_ID: PARENT,
    CODEX_HOME: codexHome,
  };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.DOCUMENT_WORKFLOW_DIR;
  const run = (...args: string[]) =>
    spawnSync("bun", [cli, ...args], { cwd: root, env, encoding: "utf8" });
  const read = (name: string) =>
    existsSync(join(wf, name)) ? readFileSync(join(wf, name), "utf8") : "";
  return {
    root,
    wf,
    folder,
    rollout,
    meta,
    put,
    run,
    read,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const userMessage = (text: string, timestamp: string): Row => ({
  type: "response_item",
  timestamp,
  payload: {
    type: "message",
    id: "user-1",
    role: "user",
    content: [{ type: "input_text", text }],
  },
});

it("contract DW-5: a Codex user's approve after the request is recorded at the presented hash, once", () => {
  const f = codexFixture();
  try {
    // Said before the request: not an answer to it.
    f.put(f.rollout, [f.meta, userMessage("approve plan.md", iso(-30_000))]);
    const ask = f.run("ask-approval");
    assert.equal(ask.status, 0, ask.stderr);
    const presented = (
      JSON.parse(ask.stdout) as { documents: { name: string; hash: string }[] }
    ).documents;
    assert.deepEqual(
      presented.map((d) => d.name),
      ["plan.md"],
    );
    assert.equal(f.run("sync", "plan.md").status, 0);
    assert.equal(f.read("approvals.log"), "");
    f.put(f.rollout, [
      f.meta,
      userMessage("approve plan.md", iso(-30_000)),
      userMessage("approve plan.md", iso(1_000)),
    ]);
    const sync = f.run("sync", "plan.md");
    assert.equal(sync.status, 0, sync.stderr);
    assert.match(sync.stdout, /approved: plan.md/);
    const ledger = f.read("approvals.log");
    assert.equal(
      (JSON.parse(ledger) as { hash: string }).hash,
      presented[0]!.hash,
    );
    assert.match(f.read("plan.md"), /Approval Status: approved/);
    assert.equal(f.run("sync", "plan.md").status, 0);
    assert.equal(f.read("approvals.log"), ledger);
  } finally {
    f.cleanup();
  }
});

it("contract DW-11: a review request is not evidence; the completed reviewer session is", () => {
  const f = codexFixture();
  try {
    const registered = f.run(
      "review-request",
      "plan.md",
      "--reviewer",
      REVIEWER,
    );
    assert.equal(registered.status, 0, registered.stderr);
    const assignment = JSON.parse(registered.stdout) as {
      task_name: string;
      message_prefix: string;
    };
    assert.equal(f.run("sync", "plan.md").status, 0);
    assert.equal(f.read("reviewer-runs.codex.jsonl"), "");

    // The real CLI just registered this reviewer. Its simulated launch must
    // follow registration, and completion must be strictly after launch.
    const launchAt = iso(0);
    const finishAt = new Date(Date.parse(launchAt) + 1).toISOString();
    f.put(f.rollout, [
      f.meta,
      {
        type: "response_item",
        timestamp: launchAt,
        payload: {
          type: "function_call",
          name: "spawn_agent",
          arguments: JSON.stringify({
            task_name: assignment.task_name,
            message: `${assignment.message_prefix}\nReview independently.`,
          }),
          call_id: "call-1",
        },
      },
      {
        type: "response_item",
        timestamp: launchAt,
        payload: {
          type: "function_call_output",
          call_id: "call-1",
          output: JSON.stringify({
            task_name: `/root/${assignment.task_name}`,
          }),
        },
      },
    ]);
    const text = "No findings.\nverdict: pass";
    const child = (rows: Row[]) =>
      f.put(join(f.folder, `rollout-2026-11-27T00-01-00-${CHILD}.jsonl`), [
        {
          type: "session_meta",
          timestamp: launchAt,
          payload: {
            id: CHILD,
            cwd: f.root,
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: PARENT,
                  agent_path: `/root/${assignment.task_name}`,
                  depth: 1,
                },
              },
            },
          },
        },
        {
          type: "event_msg",
          timestamp: launchAt,
          payload: {
            type: "task_started",
            turn_id: "turn-1",
            turn_attribution: { initiating_agent_path: "/root" },
          },
        },
        ...rows,
      ]);
    const final: Row = {
      type: "response_item",
      timestamp: finishAt,
      payload: {
        type: "message",
        role: "assistant",
        status: "completed",
        phase: "final_answer",
        content: [{ type: "output_text", text }],
        internal_chat_message_metadata_passthrough: { turn_id: "turn-1" },
      },
    };
    // Launched but not finished: still no evidence.
    child([final]);
    assert.equal(f.run("sync", "plan.md").status, 0);
    assert.equal(f.read("reviewer-runs.codex.jsonl"), "");
    child([
      final,
      {
        type: "event_msg",
        timestamp: finishAt,
        payload: {
          type: "task_complete",
          turn_id: "turn-1",
          last_agent_message: text,
          started_at: Math.floor(Date.parse(launchAt) / 1000),
        },
      },
    ]);
    const sync = f.run("sync", "plan.md");
    assert.equal(sync.status, 0, sync.stderr);
    const runs = f
      .read("reviewer-runs.codex.jsonl")
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            reviewer: string;
            doc: string;
            round: number;
            callId: string;
          },
      );
    assert.deepEqual(
      runs.map((r) => [r.reviewer, r.doc, r.round, r.callId]),
      [[REVIEWER, join(f.wf, "plan.md"), 1, "call-1"]],
    );
    assert.equal(f.run("sync", "plan.md").status, 0);
    assert.equal(
      f.read("reviewer-runs.codex.jsonl").split("\n").filter(Boolean).length,
      1,
    );
  } finally {
    f.cleanup();
  }
});
