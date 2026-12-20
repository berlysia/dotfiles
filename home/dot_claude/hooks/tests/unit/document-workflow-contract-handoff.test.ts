import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import {
  fixture,
  hooks,
  cli,
  session,
} from "../support/dw-contract-fixture.ts";
import { isProtectedPath } from "../../lib/delivery-policy.ts";
import { withoutTorifune } from "../support/torifune-template.ts";

const receiver = "01a1a56b-fc9e-77d3-86c3-51453de75951";
const target = "src/app.ts";
function setup() {
  const f = fixture();
  try {
    mkdirSync(join(f.root, "src"));
    const ask = f.cliRun(["ask-approval"]);
    assert.equal(ask.status, 0, ask.stderr);
    const { questions } = JSON.parse(ask.stdout) as {
      questions: [{ question: string }];
    };
    f.answer(questions, { [questions[0].question]: "plan.md" });
    const ledger = f.read("approvals.log");
    const { hash } = JSON.parse(ledger) as { hash: string };
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(f.write(target), /"deny"/);
    const text = `handoff ${JSON.stringify({
      sourceSession: session,
      sourceProof: "a".repeat(64),
      doc: "plan.md",
      hash,
      targets: [target],
    })}`;
    return { f, text, ledger };
  } catch (error) {
    f.cleanup();
    console.error("Failed to prepare isolated approval fixture", error);
    throw error;
  }
}

it("contract XH-1: Codex requires native proof", () => {
  const { f, text, ledger } = setup();
  try {
    const home = join(f.root, "codex");
    const dir = join(home, "sessions/2026/11/27");
    mkdirSync(dir, { recursive: true });
    const rows = [
      {
        type: "session_meta",
        timestamp: "2026-11-27T00:00:00Z",
        payload: { id: receiver, source: "cli", cwd: f.root },
      },
      {
        type: "response_item",
        timestamp: new Date().toISOString(),
        payload: {
          type: "message",
          id: "user-1",
          role: "user",
          content: [{ type: "input_text", text }],
        },
      },
    ];
    writeFileSync(
      join(dir, `rollout-2026-11-27T00-00-00-${receiver}.jsonl`),
      `${rows.map((x) => JSON.stringify(x)).join("\n")}\n`,
      { mode: 0o600 },
    );
    const env = { ...f.env, CODEX_THREAD_ID: receiver, CODEX_HOME: home };
    Reflect.deleteProperty(env, "CLAUDE_PROJECT_DIR");
    Reflect.deleteProperty(env, "CLAUDE_CODE_SESSION_ID");
    const run = (...args: string[]) =>
      spawnSync("bun", [cli, ...args], { cwd: f.root, env, encoding: "utf8" });
    const resolved = run("dir");
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.match(resolved.stdout, /01a1a56b/);
    const result = run("handoff-check", target);
    assert.equal(result.status, 1);
    assert.equal(f.read("approvals.log"), ledger);
    assert.equal(existsSync(join(f.root, target)), false);
    assert.match(result.stdout, /"proceed"\s*:\s*false/, result.stderr);
    assert.match(result.stdout, /source-unverified/);
    assert.match(result.stdout, /"enforced"\s*:\s*false/);
    const original = f.read("plan.md");
    writeFileSync(join(f.wf, "plan.md"), `${original}\nchanged body\n`);
    const changed = run("handoff-check", target);
    assert.equal(changed.status, 1);
    assert.match(changed.stdout, /version-mismatch/);
    assert.match(f.write(target), /"deny"/);
    writeFileSync(join(f.wf, "plan.md"), original);
    for (const args of [
      [target, "src/other.ts"],
      [target, "--wf-dir", f.wf],
      [],
      ["src/other.ts"],
    ]) {
      const invalid = run("handoff-check", ...args);
      assert.equal(invalid.status, 1, invalid.stderr);
      assert.match(invalid.stdout, /"proceed":false/);
      assert.doesNotMatch(invalid.stdout, /source-unverified/);
    }
    for (const [change, metadata] of [
      [
        { content: [{ type: "input_text", text }] },
        { inherited_user_message: true },
      ],
      [
        {
          content: [
            { type: "input_text", text },
            { type: "input_text", text: "extra" },
          ],
        },
        {},
      ],
      [{ content: [{ type: "input_text", text: "cancel" }] }, {}],
    ] as const) {
      const next = {
        metadata,
        type: "response_item",
        timestamp: new Date().toISOString(),
        payload: { type: "message", role: "user", id: "user-2", ...change },
      };
      writeFileSync(
        join(dir, `rollout-2026-11-27T00-00-00-${receiver}.jsonl`),
        `${[...rows, next].map((x) => JSON.stringify(x)).join("\n")}\n`,
      );
      const stale = run("handoff-check", target);
      assert.equal(stale.status, 1);
      assert.match(stale.stdout, /receiver-unverified/);
    }
    assert.equal(f.read("approvals.log"), ledger);
    assert.equal(f.cliRun(["handoff-reference", "plan.md", target]).status, 1);
  } finally {
    f.cleanup();
  }
});

it("contract XH-1: Antigravity requires native proof", () => {
  const { f, text, ledger } = setup();
  try {
    const transcriptPath = join(f.root, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
      })}\n`,
      { mode: 0o600 },
    );
    const tmpl = readFileSync(
      join(hooks, "../../dot_gemini/config/hooks.json.tmpl"),
      "utf8",
    );
    const settings = JSON.parse(
      withoutTorifune(tmpl).replaceAll(
        "{{ .chezmoi.homeDir }}/.claude/hooks/",
        `${hooks}/`,
      ),
    ) as {
      "document-workflow": {
        PreInvocation: [{ command: string }];
        PreToolUse: [{ matcher: string; hooks: [{ command: string }] }];
      };
    };
    const command = settings["document-workflow"].PreInvocation[0].command;
    assert.match(command, /agy-approval-recorder\.ts/);
    const input = {
      conversationId: receiver,
      cwd: f.root,
      workspacePaths: [f.root],
      lastUserInput: text,
      transcriptPath,
    };
    const run = (event: object) => {
      const hook = spawnSync("sh", ["-c", command], {
        env: { HOME: f.root, PATH: process.env.PATH },
        cwd: f.root,
        input: JSON.stringify(event),
        encoding: "utf8",
      });
      assert.equal(hook.status, 0, hook.stderr);
      return JSON.parse(hook.stdout) as {
        injectSteps?: { systemMessage: { systemMessage: string } }[];
      };
    };
    const result = run(input);
    assert.equal(f.read("approvals.log"), ledger);
    assert.equal(existsSync(join(f.root, target)), false);
    const message = result.injectSteps?.[0]?.systemMessage.systemMessage ?? "";
    assert.match(message, /source-unverified/);
    assert.match(message, /"proceed"\s*:\s*false/);
    assert.match(message, /"enforced"\s*:\s*false/);
    const initial = JSON.parse(message) as {
      conversationId: string;
      requestDigest: string;
    };
    assert.equal(initial.conversationId, receiver);
    assert.equal(
      initial.requestDigest,
      createHash("sha256").update(text).digest("hex"),
    );
    for (const invalid of [
      { workspacePaths: [f.root, join(f.root, "src")] },
      { lastUserInput: text.replace(target, "src/else.ts") },
    ]) {
      const notice =
        run({ ...input, ...invalid }).injectSteps?.[0]?.systemMessage
          .systemMessage ?? "";
      assert.match(notice, /receiver-unverified/);
      assert.match(notice, /"proceed":false/);
    }
    const receiverDir = join(f.root, ".tmp/sessions", receiver.slice(0, 8));
    const writeHook = settings["document-workflow"].PreToolUse[0];
    assert.match("write_file", new RegExp(writeHook.matcher));
    const actual = spawnSync("sh", ["-c", writeHook.hooks[0].command], {
      cwd: f.root,
      env: { HOME: f.root, PATH: process.env.PATH },
      input: JSON.stringify({
        ...input,
        toolCall: {
          name: "write_file",
          args: { Path: join(f.root, target), Content: "example" },
        },
      }),
      encoding: "utf8",
    });
    assert.equal(actual.status, 0, actual.stderr);
    assert.equal(
      (JSON.parse(actual.stdout) as { decision: string }).decision,
      "allow",
    );
    assert.equal(
      existsSync(join(receiverDir, ".agy-approval-consumed.json")),
      false,
    );
    assert.equal(existsSync(join(receiverDir, "approvals.log")), false);
    const env: NodeJS.ProcessEnv = {
      ...f.env,
      ANTIGRAVITY_CONVERSATION_ID: receiver,
    };
    delete env.CLAUDE_PROJECT_DIR;
    delete env.CLAUDE_CODE_SESSION_ID;
    const check = spawnSync(
      "bun",
      [cli, "handoff-recheck", text.slice("handoff ".length)],
      { env, cwd: f.root, encoding: "utf8" },
    );
    assert.equal(check.status, 1, check.stderr);
    assert.match(check.stdout, /"sourceValid":false/);
    assert.doesNotMatch(check.stdout, /"proceed":/);
    const rechecked = JSON.parse(check.stdout) as typeof initial;
    assert.equal(rechecked.requestDigest, initial.requestDigest);
    assert.equal(rechecked.conversationId, receiver);
    assert.doesNotMatch(check.stdout, /sourceProof|sourceSession/);
  } finally {
    f.cleanup();
  }
});

it("a new workflow needs its own review and approval after an unverifiable handoff", () => {
  const old = setup();
  const fresh = fixture();
  try {
    const failed = () => old.f.cliRun(["handoff-reference", "plan.md", target]);
    assert.equal(failed().status, 1);
    const reviewed = fresh.read("plan.md");
    const path = join(fresh.wf, "plan.md");
    writeFileSync(
      path,
      reviewed.replace("Review Status: pass", "Review Status: pending"),
    );
    fresh.approve("approve");
    assert.equal(fresh.readIf("approvals.log"), "");
    assert.match(fresh.write(target), /"deny"/);
    writeFileSync(path, reviewed);
    assert.match(fresh.write(target), /"deny"/);
    fresh.approve("approve");
    assert.doesNotMatch(fresh.write(target), /"deny"/);
    assert.equal(failed().status, 1);
    assert.equal(old.f.read("approvals.log"), old.ledger);
  } finally {
    old.f.cleanup();
    fresh.cleanup();
  }
});

it("protects the handoff entry points and verification modules from automatic delivery", () => {
  for (const path of [
    "home/dot_gemini/config/hooks.json.tmpl",
    "home/dot_local/bin/executable_workflow-cli",
    ...[
      "cli/workflow",
      "implementations/agy-approval-recorder",
      "lib/workflow-handoff",
      "lib/workflow-handoff-claude",
      "lib/workflow-handoff-codex",
    ].map((p) => `home/dot_claude/hooks/${p}.ts`),
  ]) {
    assert.equal(isProtectedPath(path), true, path);
  }
});
