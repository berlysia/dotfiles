import { strict as assert } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  collectCodexReviewRuns,
  findCodexApproval,
  findCodexUserMessages,
  resolveCodexSession,
  type CodexReviewRequest,
} from "../../lib/workflow-codex.ts";

const PARENT = "01a1a56b-fc9e-77d3-86c3-51453de75951";
const CHILD = "01a1a56d-ee68-7082-95f6-165b3fdb921e";
const ROOT = "/repo";
const DOC = "/repo/.tmp/sessions/01a1a56b/plan.md";
const BASELINE = "2026-11-04T07:20:00.000Z";
const LAUNCH = "2026-11-04T07:20:01.000Z";
const FINISH = "2026-11-04T07:20:05.000Z";
const REVIEWER = "logic-validator";
type Row = {
  timestamp: string;
  type: string;
  payload: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};
const row = (
  type: string,
  payload: Record<string, unknown>,
  timestamp = LAUNCH,
): Row => ({ type, payload, timestamp });
const meta = (id: string, source: unknown = "vscode") =>
  row("session_meta", { id, cwd: ROOT, source });
const childMeta = (parent = PARENT) =>
  meta(CHILD, {
    subagent: {
      thread_spawn: {
        parent_thread_id: parent,
        agent_path: `/root/${REVIEWER}`,
        depth: 1,
      },
    },
  });
const request = (doc = DOC, round = 1) =>
  `workflow-review: ${JSON.stringify({ doc, round, reviewer: REVIEWER })}\nReview independently. End with verdict: pass|needs-work|blocker.`;
const launch = (callId = "call-1", message = request(), timestamp = LAUNCH) =>
  row(
    "response_item",
    {
      type: "function_call",
      name: "spawn_agent",
      arguments: JSON.stringify({ task_name: REVIEWER, message }),
      call_id: callId,
    },
    timestamp,
  );
const output = (
  callId = "call-1",
  outputText = JSON.stringify({ task_name: `/root/${REVIEWER}` }),
  timestamp = LAUNCH,
) =>
  row(
    "response_item",
    { type: "function_call_output", call_id: callId, output: outputText },
    timestamp,
  );
const final = (
  text = "No findings.\nverdict: pass",
  timestamp = FINISH,
  turn = "turn-1",
) =>
  row(
    "response_item",
    {
      type: "message",
      role: "assistant",
      status: "completed",
      phase: "final_answer",
      content: [{ type: "output_text", text }],
      internal_chat_message_metadata_passthrough: { turn_id: turn },
    },
    timestamp,
  );
const start = (timestamp = LAUNCH, turn = "turn-1") =>
  row(
    "event_msg",
    {
      type: "task_started",
      turn_id: turn,
      turn_attribution: { initiating_agent_path: "/root" },
    },
    timestamp,
  );
const complete = (
  text = "No findings.\nverdict: pass",
  timestamp = FINISH,
  turn = "turn-1",
) =>
  row(
    "event_msg",
    {
      type: "task_complete",
      turn_id: turn,
      last_agent_message: text,
      started_at: Date.parse(LAUNCH) / 1000,
    },
    timestamp,
  );
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function fixture(
  parentRows: Row[] = [launch(), output()],
  childRows: Row[] = [final(), complete()],
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "workflow-codex-")));
  dirs.push(home);
  const folder = join(home, "sessions", "2026", "11", "04");
  mkdirSync(folder, { recursive: true });
  const parentPath = join(
    folder,
    `rollout-2026-11-04T16-18-00-${PARENT}.jsonl`,
  );
  const childPath = join(folder, `rollout-2026-11-04T16-20-07-${CHILD}.jsonl`);
  const put = (path: string, rows: Row[]) =>
    writeFileSync(path, `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`, {
      mode: 0o600,
    });
  put(parentPath, [meta(PARENT), ...parentRows]);
  put(childPath, [childMeta(), start(), ...childRows]);
  return {
    home,
    parentPath,
    childPath,
    put,
    session: resolveCodexSession({ threadId: PARENT, codexHome: home }),
  };
}
const collect = (f: ReturnType<typeof fixture>, round = 1) =>
  collectCodexReviewRuns({
    session: f.session,
    doc: DOC,
    round,
    baseline: BASELINE,
  });
const registeredRequest = (
  overrides: Partial<CodexReviewRequest> = {},
): CodexReviewRequest => ({
  session: PARENT,
  doc: DOC,
  round: 1,
  reviewer: REVIEWER,
  baseline: BASELINE,
  at: BASELINE,
  nonce: "0123456789abcdef0123456789abcdef",
  taskName: "wf_0123456789abcdef0123456789abcdef_logic_validator",
  ...overrides,
});
function registeredFixture() {
  const request = registeredRequest();
  const call = launch();
  call.payload.arguments = JSON.stringify({
    task_name: request.taskName,
    message: "gAAAAA-encrypted-by-harness",
  });
  const f = fixture([
    call,
    output(
      "call-1",
      JSON.stringify({ task_name: `/root/${request.taskName}` }),
    ),
  ]);
  const metadata = childMeta();
  metadata.payload.source = {
    subagent: {
      thread_spawn: {
        parent_thread_id: PARENT,
        agent_path: `/root/${request.taskName}`,
        depth: 1,
      },
    },
  };
  f.put(f.childPath, [metadata, start(), final(), complete()]);
  return { ...f, request };
}

describe("Codex workflow session and review evidence", () => {
  it("requires a registered launch whenever requests are supplied, including an empty ledger", () => {
    const f = fixture();
    const options = {
      session: f.session,
      doc: DOC,
      round: 1,
      baseline: BASELINE,
    };
    assert.equal(collectCodexReviewRuns(options).length, 1);
    for (const requests of [[], [registeredRequest()]]) {
      assert.deepEqual(collectCodexReviewRuns({ ...options, requests }), []);
    }
  });
  it("uses plain metadata only to corroborate the registered scope", () => {
    for (const change of [
      {},
      { doc: "/other/plan.md" },
      { round: 2 },
      { reviewer: "scope-justification-reviewer" },
    ]) {
      const f = registeredFixture();
      const metadata = { doc: DOC, round: 1, reviewer: REVIEWER, ...change };
      const call = launch(
        "call-1",
        `workflow-review: ${JSON.stringify(metadata)}`,
      );
      call.payload.arguments = JSON.stringify({
        task_name: f.request.taskName,
        message: `workflow-review: ${JSON.stringify(metadata)}`,
      });
      f.put(f.parentPath, [
        meta(PARENT),
        call,
        output(
          "call-1",
          JSON.stringify({ task_name: `/root/${f.request.taskName}` }),
        ),
      ]);
      assert.equal(
        collectCodexReviewRuns({
          session: f.session,
          doc: DOC,
          round: 1,
          baseline: BASELINE,
          requests: [f.request],
        }).length,
        Object.keys(change).length === 0 ? 1 : 0,
      );
    }
  });
  it("accepts a separate execution using the same model and rejects conflicting child identities", () => {
    const f = registeredFixture();
    const options = {
      session: f.session,
      doc: DOC,
      round: 1,
      baseline: BASELINE,
      requests: [f.request],
    };
    const metadata = childMeta();
    metadata.payload.source = {
      subagent: {
        thread_spawn: {
          parent_thread_id: PARENT,
          agent_path: `/root/${f.request.taskName}`,
        },
      },
    };
    const parentMeta = meta(PARENT);
    parentMeta.payload.model = "same-model";
    metadata.payload.model = "same-model";
    const call = launch();
    call.payload.arguments = JSON.stringify({
      task_name: f.request.taskName,
      message: "encrypted",
    });
    f.put(f.parentPath, [
      parentMeta,
      call,
      output(
        "call-1",
        JSON.stringify({ task_name: `/root/${f.request.taskName}` }),
      ),
    ]);
    f.put(f.childPath, [metadata, start(), final(), complete()]);
    assert.equal(collectCodexReviewRuns(options)[0]?.childSessionId, CHILD);
    metadata.payload.session_id = PARENT;
    f.put(f.childPath, [metadata, start(), final(), complete()]);
    assert.deepEqual(collectCodexReviewRuns(options), []);
    metadata.payload.id = PARENT;
    const sameIdPath = join(f.childPath, "..", `rollout-copy-${PARENT}.jsonl`);
    rmSync(f.childPath);
    f.put(sameIdPath, [metadata, start(), final(), complete()]);
    assert.throws(() => collectCodexReviewRuns(options), /ambiguous/);
  });
  it("links encrypted spawn prompts through a CLI-registered nonce task name", () => {
    const f = registeredFixture();
    const options = {
      session: f.session,
      doc: DOC,
      round: 1,
      baseline: BASELINE,
    };
    assert.equal(collectCodexReviewRuns(options).length, 0);
    assert.equal(
      collectCodexReviewRuns({ ...options, requests: [f.request] })[0]
        ?.reviewer,
      REVIEWER,
    );
    for (const change of [
      { session: CHILD },
      { doc: "/other/plan.md" },
      { round: 2 },
      { nonce: "different" },
      { taskName: "wrong" },
      { baseline: "2026-11-04T07:19:00.000Z" },
      { at: "2026-11-04T07:20:02.000Z" },
    ]) {
      assert.equal(
        collectCodexReviewRuns({
          ...options,
          requests: [registeredRequest(change)],
        }).length,
        0,
      );
    }
  });
  it("uses the latest registered followup for a canonical target without reusing another round", () => {
    const f = registeredFixture();
    const at = "2026-11-04T07:21:00.000Z",
      called = "2026-11-04T07:21:01.000Z",
      done = "2026-11-04T07:21:05.000Z";
    const target = `/root/${f.request.taskName}`;
    const first = launch();
    first.payload.arguments = JSON.stringify({
      task_name: f.request.taskName,
      message: "gAAAAA-encrypted",
    });
    const followup = row(
      "response_item",
      {
        type: "function_call",
        name: "followup_task",
        arguments: JSON.stringify({
          target: f.request.taskName,
          message: "gAAAAA-encrypted",
        }),
        call_id: "call-2",
      },
      called,
    );
    f.put(f.parentPath, [
      meta(PARENT),
      first,
      output("call-1", JSON.stringify({ task_name: target })),
      followup,
      output("call-2", "", called),
    ]);
    f.put(f.childPath, [
      meta(CHILD, {
        subagent: {
          thread_spawn: {
            parent_thread_id: PARENT,
            agent_path: target,
            depth: 1,
          },
        },
      }),
      start(),
      final(),
      complete(),
      start(called, "turn-2"),
      final("Fixed.\nverdict: pass", done, "turn-2"),
      {
        ...complete("Fixed.\nverdict: pass", done, "turn-2"),
        payload: {
          ...complete("Fixed.\nverdict: pass", done, "turn-2").payload,
          started_at: Date.parse(called) / 1000,
        },
      },
    ]);
    const second = registeredRequest({
      target,
      taskName: f.request.taskName,
      round: 2,
      at,
      baseline: at,
      nonce: "abcdef0123456789abcdef0123456789",
    });
    const options = { session: f.session, doc: DOC, round: 2, baseline: at };
    assert.equal(
      collectCodexReviewRuns({ ...options, requests: [f.request] }).length,
      0,
    );
    assert.equal(
      collectCodexReviewRuns({ ...options, requests: [f.request, second] })[0]
        ?.callId,
      "call-2",
    );
    assert.equal(
      collectCodexReviewRuns({
        ...options,
        requests: [
          f.request,
          second,
          {
            ...second,
            nonce: "11111111111111111111111111111111",
            doc: "/other/plan.md",
            at: "2026-11-04T07:21:00.500Z",
          },
        ],
      }).length,
      0,
    );
    assert.equal(
      collectCodexReviewRuns({
        ...options,
        requests: [{ ...second, target: "/root/another_logic_validator" }],
      }).length,
      0,
    );
  });
  it("resolves the session's original root from owned rollout metadata", () => {
    const f = fixture();
    assert.equal(f.session.root, ROOT);
    assert.equal(f.session.sessionId, PARENT);
    assert.equal(f.session.rolloutPath, f.parentPath);
  });
  it("rejects invalid IDs, mismatched metadata, symlink rollouts and subagent roots", () => {
    const f = fixture();
    assert.throws(() =>
      resolveCodexSession({ threadId: "../outside", codexHome: f.home }),
    );
    f.put(f.parentPath, [meta(CHILD)]);
    assert.throws(
      () => resolveCodexSession({ threadId: PARENT, codexHome: f.home }),
      /metadata|identity/i,
    );
    rmSync(f.parentPath);
    symlinkSync(f.childPath, f.parentPath);
    assert.throws(
      () => resolveCodexSession({ threadId: PARENT, codexHome: f.home }),
      /symbolic|symlink|regular/i,
    );
    rmSync(f.parentPath);
    f.put(f.parentPath, [childMeta()]);
    assert.throws(() =>
      resolveCodexSession({ threadId: PARENT, codexHome: f.home }),
    );
  });
  it("contract DW-11: collects only completed, scoped reviewer evidence and is read-only/idempotent", () => {
    const f = fixture();
    const runs = collect(f);
    assert.equal(runs.length, 1);
    assert.deepEqual(collect(f), runs);
    assert.equal(runs[0]?.reviewer, REVIEWER);
    assert.equal(runs[0]?.doc, DOC);
    assert.equal(runs[0]?.round, 1);
    assert.equal(runs[0]?.session, PARENT);
    assert.equal(runs[0]?.callId, "call-1");
    assert.equal(runs[0]?.launchAt, LAUNCH);
    assert.equal(runs[0]?.at, FINISH);
    assert.equal(runs[0]?.verdict, "pass");
    assert.equal(collect(f, 2).length, 0);
  });
  it("matches underscore task names to the canonical reviewer slug", () => {
    const name = "review_logic_validator";
    const call = launch();
    call.payload.arguments = JSON.stringify({
      task_name: name,
      message: request(),
    });
    const f = fixture([
      call,
      output("call-1", JSON.stringify({ task_name: `/root/${name}` })),
    ]);
    const metadata = childMeta();
    metadata.payload.source = {
      subagent: {
        thread_spawn: {
          parent_thread_id: PARENT,
          agent_path: `/root/${name}`,
          depth: 1,
        },
      },
    };
    f.put(f.childPath, [metadata, start(), final(), complete()]);
    assert.equal(collect(f)[0]?.reviewer, REVIEWER);
  });
  for (const [title, parent, child] of [
    ["missing call output", [launch()], [final(), complete()]],
    [
      "failed launch",
      [launch(), output("call-1", "aborted")],
      [final(), complete()],
    ],
    [
      "different document",
      [launch("call-1", request("/other/plan.md")), output()],
      [final(), complete()],
    ],
    [
      "unstructured request",
      [launch("call-1", `Quoted ${request()}`), output()],
      [final(), complete()],
    ],
    ["not complete", [launch(), output()], [final()]],
    ["no final response", [launch(), output()], [complete()]],
    [
      "different final text",
      [launch(), output()],
      [final("Other\nverdict: pass"), complete()],
    ],
    [
      "no final verdict",
      [launch(), output()],
      [final("Reviewing"), complete("Reviewing")],
    ],
    [
      "before baseline",
      [launch("call-1", request(), "2026-11-04T07:19:00.000Z"), output()],
      [final(), complete()],
    ],
  ] as const) {
    it(`does not credit ${title}`, () => {
      const f = fixture([...parent], [...child]);
      assert.equal(collect(f).length, 0);
    });
  }
  it("rejects another parent, a malformed JSONL, and a symlinked sessions directory", () => {
    const f = fixture();
    f.put(f.childPath, [childMeta(CHILD), start(), final(), complete()]);
    assert.equal(collect(f).length, 0);
    writeFileSync(f.parentPath, "{bad-json}\n");
    assert.throws(() => collect(f), /JSON|metadata/i);
    const home = realpathSync(
      mkdtempSync(join(tmpdir(), "workflow-codex-link-")),
    );
    dirs.push(home);
    symlinkSync(join(f.home, "sessions"), join(home, "sessions"));
    assert.throws(
      () => resolveCodexSession({ threadId: PARENT, codexHome: home }),
      /symbolic|symlink/i,
    );
  });
  it("credits followup_task only with its own completion after the current launch", () => {
    const second = "2026-11-04T07:21:01.000Z",
      done = "2026-11-04T07:21:05.000Z";
    const followup = row(
      "response_item",
      {
        type: "function_call",
        name: "followup_task",
        arguments: JSON.stringify({
          target: `/root/${REVIEWER}`,
          message: request(DOC, 2),
        }),
        call_id: "call-2",
      },
      second,
    );
    const f = fixture(
      [launch(), output(), followup, output("call-2", "", second)],
      [final(), complete()],
    );
    assert.equal(collect(f, 2).length, 0);
    f.put(f.childPath, [
      childMeta(),
      start(),
      final(),
      complete(),
      start(second, "turn-2"),
      final("Fixed.\nverdict: pass", done, "turn-2"),
      {
        ...complete("Fixed.\nverdict: pass", done, "turn-2"),
        payload: {
          ...complete().payload,
          type: "task_complete",
          turn_id: "turn-2",
          last_agent_message: "Fixed.\nverdict: pass",
          started_at: Date.parse(second) / 1000,
        },
      },
    ]);
    assert.equal(collect(f, 2)[0]?.callId, "call-2");
    assert.deepEqual(
      collectCodexReviewRuns({
        session: f.session,
        doc: DOC,
        round: 2,
        baseline: BASELINE,
        requests: [],
      }),
      [],
    );
  });
  it("does not reuse a turn already running when a same-second followup arrived", () => {
    const second = "2026-11-04T07:20:01.500Z";
    const followup = row(
      "response_item",
      {
        type: "function_call",
        name: "followup_task",
        arguments: JSON.stringify({
          target: `/root/${REVIEWER}`,
          message: request(DOC, 2),
        }),
        call_id: "call-2",
      },
      second,
    );
    const f = fixture([
      launch(),
      output(),
      followup,
      output("call-2", "", second),
    ]);
    assert.equal(collect(f, 2).length, 0);
  });
  it("does not assign a later unrelated followup's final answer to an earlier review", () => {
    const f = fixture([
      launch(),
      output(),
      row(
        "response_item",
        {
          type: "function_call",
          name: "followup_task",
          arguments: JSON.stringify({
            target: `/root/${REVIEWER}`,
            message: "Implement unrelated work",
          }),
          call_id: "call-2",
        },
        "2026-11-04T07:20:02.000Z",
      ),
      output("call-2", "", "2026-11-04T07:20:02.000Z"),
    ]);
    assert.equal(collect(f).length, 0);
  });
});

describe("Codex explicit approval evidence", () => {
  const user = (text: string, at = FINISH, role = "user", id = "user-1") =>
    row(
      "response_item",
      {
        type: "message",
        role,
        id,
        content: [{ type: "input_text", text }],
      },
      at,
    );
  const approval = (f: ReturnType<typeof fixture>, docs = ["plan.md"]) =>
    findCodexApproval({ session: f.session, after: BASELINE, docs });
  it("exposes only fresh single-fragment input from real parent user messages", () => {
    const f = fixture([
      user("eligible", FINISH, "user", "user-2"),
      user("too early", "2026-11-04T07:19:00.000Z", "user", "user-3"),
      user("assistant text", FINISH, "assistant", "assistant-1"),
      {
        ...user("inherited", FINISH, "user", "inherited-1"),
        metadata: { inherited_user_message: true },
      },
      row(
        "response_item",
        {
          type: "message",
          role: "user",
          id: "multi-1",
          content: [
            { type: "input_text", text: "first" },
            { type: "input_text", text: "second" },
          ],
        },
        FINISH,
      ),
    ]);
    assert.deepEqual(
      findCodexUserMessages({ session: f.session, after: BASELINE }),
      [{ at: FINISH, text: "eligible", eventId: "user-2" }],
    );
  });
  it("reads a user's exact approval after the presentation", () => {
    const f = fixture([user("approve plan.md")]);
    assert.deepEqual(approval(f), {
      at: FINISH,
      docs: ["plan.md"],
      eventId: "user-1",
    });
    f.put(f.parentPath, [meta(PARENT), user("approve")]);
    assert.equal(approval(f)?.docs[0], "plan.md");
    assert.equal(approval(f, ["plan.md", "spec.md"]), null);
  });
  for (const text of [
    "approve plan.md, but revise first",
    "Quote: approve plan.md",
    "> approve plan.md",
    "approve other.md",
    "approve plan-2.md",
  ])
    it(`rejects ${text}`, () => {
      assert.equal(approval(fixture([user(text)])), null);
    });
  it("rejects assistant approvals, earlier users, inherited messages and multiple content fragments", () => {
    for (const r of [
      user("approve plan.md", FINISH, "assistant"),
      user("approve plan.md", "2026-11-04T07:19:00.000Z"),
      {
        ...user("approve plan.md"),
        metadata: { inherited_user_message: true },
      },
      row(
        "response_item",
        {
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "approve plan.md" },
            { type: "input_text", text: "Only a quote" },
          ],
        },
        FINISH,
      ),
    ])
      assert.equal(approval(fixture([r])), null);
  });

  it("contract DW-5: rejects exec worker rollout and CASM_SELF in Codex parent verification", () => {
    const fExec = fixture();
    fExec.put(fExec.parentPath, [meta(PARENT, "exec")]);
    assert.throws(
      () =>
        resolveCodexSession({
          threadId: PARENT,
          codexHome: fExec.home,
          env: {},
        }),
      /codex exec/,
    );

    const fOrig = fixture();
    fOrig.put(fOrig.parentPath, [
      row("session_meta", {
        id: PARENT,
        cwd: ROOT,
        source: "cli",
        originator: "codex_exec",
      }),
    ]);
    assert.throws(
      () =>
        resolveCodexSession({
          threadId: PARENT,
          codexHome: fOrig.home,
          env: {},
        }),
      /codex exec/,
    );

    const fWorker = fixture();
    assert.throws(
      () =>
        resolveCodexSession({
          threadId: PARENT,
          codexHome: fWorker.home,
          env: { CASM_SELF: "codex:casm-1" },
        }),
      /CASM_SELF/,
    );
  });
});
