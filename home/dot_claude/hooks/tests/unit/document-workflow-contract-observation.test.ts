// Synthetic process scenarios: the registered hooks and CLI run in isolated
// workspaces. These are not claims about enforcement in a live harness.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  snapshotFile,
  verifyObservationTranscript,
} from "../../lib/workflow-observation-io.ts";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isProtectedPath } from "../../lib/delivery-policy.ts";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  cli,
  command,
  fixture,
  hooks,
  session,
  settings,
} from "../support/dw-contract-fixture.ts";
import { withoutTorifune } from "../support/torifune-template.ts";

type Harness = "claude" | "codex" | "antigravity";
type Operation = "Write" | "patch" | "write_file" | "shell";
interface Start {
  id: string;
  decision: string;
}
interface Target {
  target: string;
  change: string;
  coverage: string;
  attribution: string;
  diff: string;
}
interface Report {
  targets: Target[];
  detections: number;
}
type Fixture = ReturnType<typeof fixture>;

const harnesses: Harness[] = ["claude", "codex", "antigravity"];
const receiver = "01a1a56b-fc9e-77d3-86c3-51453de75951";
const target = "src/a.ts";
const agySettings = JSON.parse(
  withoutTorifune(
    readFileSync(
      join(hooks, "../../dot_gemini/config/hooks.json.tmpl"),
      "utf8",
    ),
  ).replaceAll("{{ .chezmoi.homeDir }}/.claude/hooks/", `${hooks}/`),
) as {
  "document-workflow": {
    PreToolUse: { matcher: string; hooks: { command: string }[] }[];
  };
};
const codexSettings = readFileSync(
  join(hooks, "../../dot_codex/hooks.json.tmpl"),
  "utf8",
);

function receiverFixture(harness: Harness) {
  const f = fixture();
  try {
    mkdirSync(join(f.root, "src"));
    const env: NodeJS.ProcessEnv = { ...f.env };
    delete env.ANTIGRAVITY_CONVERSATION_ID;
    let wf = f.wf;
    let id = session;
    if (harness !== "claude") {
      id = receiver;
      wf = join(f.root, ".tmp/sessions", id.slice(0, 8));
      mkdirSync(wf, { recursive: true });
      writeFileSync(join(wf, "research.md"), f.read("research.md"));
      writeFileSync(join(wf, "plan.md"), f.read("plan.md"));
      delete env.CLAUDE_PROJECT_DIR;
      delete env.CLAUDE_CODE_SESSION_ID;
      if (harness === "codex") {
        const home = join(f.root, "codex");
        const folder = join(home, "sessions/2026/11/27");
        mkdirSync(folder, { recursive: true });
        writeFileSync(
          join(folder, `rollout-2026-11-27T00-00-00-${id}.jsonl`),
          `${JSON.stringify({
            type: "session_meta",
            timestamp: "2026-11-27T00:00:00Z",
            payload: { id, source: "cli", cwd: f.root },
          })}\n`,
          { mode: 0o600 },
        );
        env.CODEX_THREAD_ID = id;
        env.CODEX_HOME = home;
      } else env.ANTIGRAVITY_CONVERSATION_ID = id;
    }
    const run = (...args: string[]) =>
      spawnSync("bun", [cli, ...args], {
        cwd: f.root,
        env,
        encoding: "utf8",
      });
    const resolved = run("dir");
    assert.equal(resolved.status, 0, resolved.stderr);
    assert.equal(resolved.stdout.split("\n")[0], `wfDir=${wf}`);
    const start = (op: Operation, targets = [target], origin?: Harness) => {
      const result = run(
        "observe-start",
        op,
        ...targets,
        "--base",
        "HEAD",
        ...(origin ? ["--handoff", origin] : []),
      );
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const value = JSON.parse(result.stdout) as Start;
      assert.ok(value.id);
      return value;
    };
    const end = (observation: Start) => {
      const result = run("observe-end", observation.id);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return JSON.parse(result.stdout) as Report;
    };
    return { f, wf, env, id, run, start, end };
  } catch (error) {
    f.cleanup();
    console.error("Failed to prepare synthetic observation receiver", error);
    throw error;
  }
}

// Execute only a registered workflow guard. An absent guard is a capability
// gap, rather than a fabricated allow/deny event for the observation report.
function nativeGuard(
  f: Fixture,
  harness: Harness,
  id: string,
  env: NodeJS.ProcessEnv,
  op: Operation,
): "denied" | "allowed" | "unavailable" {
  let cmd: string;
  let input: object;
  if (harness === "claude" && (op === "Write" || op === "shell")) {
    const tool = op === "Write" ? "Write" : "Bash";
    cmd = command(settings, "document-workflow-guard.ts", "PreToolUse", tool);
    input = {
      session_id: id,
      transcript_path: join(f.root, "transcript"),
      cwd: f.root,
      tool_use_id: "synthetic-edit",
      hook_event_name: "PreToolUse",
      tool_name: tool,
      tool_input:
        op === "Write"
          ? { file_path: join(f.root, target), content: "synthetic content" }
          : { command: "printf changed > src/a.ts" },
    };
  } else if (
    harness === "antigravity" &&
    (op === "write_file" || op === "shell")
  ) {
    const name = op === "write_file" ? "write_file" : "run_command";
    const registration = agySettings["document-workflow"].PreToolUse.find(
      (entry) => new RegExp(entry.matcher).test(name),
    );
    assert.ok(registration);
    const registeredHook = registration.hooks[0];
    assert.ok(registeredHook);
    cmd = registeredHook.command;
    input = {
      conversationId: id,
      cwd: f.root,
      workspacePaths: [f.root],
      toolCall: {
        id: "synthetic-edit",
        name,
        args:
          op === "write_file"
            ? { Path: join(f.root, target), Content: "synthetic content" }
            : { CommandLine: "printf changed > src/a.ts" },
      },
    };
  } else {
    if (harness === "codex") {
      assert.match(codexSettings, /apply_patch/);
      assert.doesNotMatch(codexSettings, /workflow-guard/);
    }
    return "unavailable";
  }
  const result = spawnSync("sh", ["-c", cmd], {
    env,
    cwd: f.root,
    input: JSON.stringify(input),
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  if (harness === "antigravity") {
    assert.match(result.stdout, /"decision"\s*:\s*"allow"/);
    return "allowed";
  }
  assert.match(result.stdout, /"(?:permissionDecision|decision)"\s*:\s*"deny"/);
  assert.equal(existsSync(join(f.root, target)), false);
  return "denied";
}

describe(
  "descriptor-relative observations",
  { skip: process.platform !== "linux" },
  () => {
    it("contract XH-2: nine directions", async (t) => {
      for (const origin of harnesses) {
        for (const destination of harnesses) {
          await t.test(`${origin} to ${destination}`, () => {
            const f = receiverFixture(destination);
            try {
              const plan = readFileSync(join(f.wf, "plan.md"), "utf8");
              for (const op of [
                "Write",
                "patch",
                "write_file",
                "shell",
              ] as const) {
                const start = f.start(
                  op,
                  [target],
                  origin === destination ? undefined : origin,
                );
                assert.equal(
                  start.decision,
                  origin !== destination || op === "shell"
                    ? "unverified"
                    : "denied",
                );
                const guard = nativeGuard(f.f, destination, f.id, f.env, op);
                assert.equal(
                  guard,
                  destination === "antigravity" &&
                    (op === "write_file" || op === "shell")
                    ? "allowed"
                    : destination === "claude" &&
                        (op === "Write" || op === "shell")
                      ? "denied"
                      : "unavailable",
                );
                const report = f.end(start);
                assert.equal(report.targets.length, 1);
                assert.equal(report.targets[0]?.target, target);
                assert.equal(report.targets[0]?.attribution, "unobserved");
                assert.equal(report.detections, 0);
              }
              const multiple = f.start(
                "patch",
                [target, "src/b.ts"],
                origin === destination ? undefined : origin,
              );
              assert.equal(
                multiple.decision,
                origin === destination ? "denied" : "unverified",
              );
              const report = f.end(multiple);
              assert.deepEqual(
                report.targets.map((row) => row.target),
                [target, "src/b.ts"],
              );
              assert.equal(report.detections, 0);
              assert.equal(readFileSync(join(f.wf, "plan.md"), "utf8"), plan);
              assert.equal(existsSync(join(f.wf, "approvals.log")), false);
              assert.equal(existsSync(join(f.f.root, target)), false);
            } finally {
              f.f.cleanup();
            }
          });
        }
      }
    });

    it("contract XH-2: same origin", () => {
      for (const harness of harnesses) {
        const f = receiverFixture(harness);
        try {
          const start = f.start("Write", [target], harness);
          assert.equal(start.decision, "unverified");
          assert.equal(f.end(start).detections, 0);
        } finally {
          f.f.cleanup();
        }
      }
    });

    it("contract XH-2: missing Git and event", () => {
      const f = fixture(true);
      try {
        f.approve("approve spec.md");
        f.approve("approve plan-1.md");
        mkdirSync(join(f.root, "src"));
        const outside = "src/b.ts";
        const start = f.cliRun([
          "observe-start",
          "Write",
          outside,
          "--base",
          "HEAD",
        ]);
        assert.equal(start.status, 0, start.stderr);
        const { id } = JSON.parse(start.stdout) as Start;
        assert.ok(id);
        assert.doesNotMatch(f.write(outside), /"deny"/);
        writeFileSync(join(f.root, outside), "changed");
        const end = f.cliRun(["observe-end", id]);
        assert.equal(end.status, 0, end.stderr);
        const report = JSON.parse(end.stdout) as Report;
        assert.deepEqual(
          report.targets.map(
            ({ target, change, coverage, attribution, diff }) => ({
              target,
              change,
              coverage,
              attribution,
              diff,
            }),
          ),
          [
            {
              target: outside,
              change: "created",
              coverage: "off-plan",
              attribution: "unknown",
              diff: "unavailable",
            },
          ],
        );
        assert.equal(report.detections, 0);
      } finally {
        f.cleanup();
      }
    });

    it("contract XH-2: multiple targets", () => {
      const f = receiverFixture("claude");
      try {
        const paths = [
          "src/created.ts",
          "src/changed.ts",
          "src/deleted.ts",
          "src/same.ts",
        ] as const;
        for (const path of paths.slice(1))
          writeFileSync(join(f.f.root, path), "before");
        const start = f.start("patch", [...paths]);
        writeFileSync(join(f.f.root, paths[0]), "after");
        writeFileSync(join(f.f.root, paths[1]), "after");
        rmSync(join(f.f.root, paths[2]));
        const report = f.end(start);
        assert.deepEqual(
          report.targets.map((row) => row.target),
          paths,
        );
        assert.deepEqual(
          report.targets.slice(0, 3).map((row) => row.change),
          ["created", "modified", "deleted"],
        );
        assert.ok(
          report.targets
            .slice(0, 3)
            .every(
              (row) =>
                row.attribution === "unknown" && row.diff === "unavailable",
            ),
        );
        assert.equal(report.targets[3]?.attribution, "unobserved");
        assert.notEqual(report.targets[3]?.change, "modified");
        assert.equal(report.detections, 0);
      } finally {
        f.f.cleanup();
      }
    });

    it("contract XH-2: expired approval", () => {
      const f = receiverFixture("claude");
      try {
        f.f.approve("approve");
        const ledger = f.f.read("approvals.log");
        const start = f.start("Write");
        assert.equal(start.decision, "covered");
        writeFileSync(
          join(f.wf, "plan.md"),
          `${f.f.read("plan.md")}\nChanged execution scope.\n`,
        );
        writeFileSync(join(f.f.root, target), "changed by an unobserved actor");
        const report = f.end(start);
        assert.equal(report.targets[0]?.coverage, "expired");
        assert.equal(report.targets[0]?.attribution, "unknown");
        assert.equal(report.detections, 0);
        assert.equal(f.f.read("approvals.log"), ledger);
        assert.match(f.f.write(target), /"deny"/);
      } finally {
        f.f.cleanup();
      }
    });

    it("contract XH-2: single completion", () => {
      const f = receiverFixture("claude");
      try {
        const start = f.start("Write");
        const foreign = spawnSync("bun", [cli, "observe-end", start.id], {
          cwd: f.f.root,
          env: { ...f.env, CLAUDE_CODE_SESSION_ID: "foreign1-session" },
          encoding: "utf8",
        });
        assert.equal(foreign.status, 1);
        assert.equal(f.end(start).detections, 0);
        const repeated = f.run("observe-end", start.id);
        assert.equal(repeated.status, 1);
        assert.equal(existsSync(join(f.wf, "approvals.log")), false);
        assert.equal(existsSync(join(f.f.root, target)), false);
      } finally {
        f.f.cleanup();
      }
    });

    it("contract XH-2: unsafe targets", () => {
      const f = receiverFixture("claude");
      try {
        const privateFile = join(f.f.root, "private.txt");
        writeFileSync(privateFile, "private content");
        symlinkSync(privateFile, join(f.f.root, "src/link.ts"));
        symlinkSync(join(f.f.root, "src"), join(f.f.root, "linked-src"));
        for (const unsafe of [
          "../outside.ts",
          join(f.f.root, target),
          "src/../a.ts",
          "src//a.ts",
          "src/link.ts",
          "linked-src/a.ts",
          "AGENTS.md",
          ".git/config",
          ".tmp/sessions/abcd1234/approvals.log",
        ]) {
          const result = f.run(
            "observe-start",
            "Write",
            unsafe,
            "--base",
            "HEAD",
          );
          assert.equal(
            result.status,
            1,
            `${unsafe}: ${result.stdout} ${result.stderr}`,
          );
        }
        assert.equal(readFileSync(privateFile, "utf8"), "private content");
        assert.equal(existsSync(join(f.wf, "approvals.log")), false);
      } finally {
        f.f.cleanup();
      }
    });

    it("contract XH-2: private records", () => {
      const f = receiverFixture("claude");
      try {
        const start = f.start("Write");
        assert.match(start.id, /^[a-f0-9]{64}$/);
        const record = join(f.wf, `observation-${start.id}.json`);
        assert.equal(lstatSync(record).mode & 0o777, 0o600);
        const privateFile = join(f.f.root, "private-record.json");
        const bytes = readFileSync(record);
        writeFileSync(privateFile, bytes, { mode: 0o600 });
        rmSync(record);
        symlinkSync(privateFile, record);
        const linked = f.run("observe-end", start.id);
        assert.equal(linked.status, 1);
        assert.deepEqual(readFileSync(privateFile), bytes);
        assert.equal(
          existsSync(join(f.wf, `observation-${start.id}.end.json`)),
          false,
        );
        assert.equal(existsSync(join(f.wf, "approvals.log")), false);
        assert.match(f.f.write(target), /"deny"/);
      } finally {
        f.f.cleanup();
      }
    });

    it("observation code is protected from automatic delivery", () => {
      for (const name of ["workflow-observation", "workflow-observation-io"])
        assert.equal(
          isProtectedPath(`home/dot_claude/hooks/lib/${name}.ts`),
          true,
        );
    });

    it("only one complete matching patch between native start and end can supply content evidence", () => {
      const f = fixture();
      try {
        const root = f.root;
        mkdirSync(join(root, "src"));
        writeFileSync(join(root, target), "text\n");
        const id = "a".repeat(64);
        const started = "2026-11-27T00:00:00.000Z";
        const ctx = {
          root,
          id,
          recordHash: id,
          operation: "patch",
          targets: [target],
          started,
          sessionId: receiver,
          harness: "codex" as const,
        };
        const exec = (call_id: string, cmd: string) => ({
          type: "function_call",
          call_id,
          name: "exec_command",
          arguments: JSON.stringify({ cmd, workdir: root }),
        });
        const start = exec(
          "start",
          `workflow-cli observe-start patch ${target} --base HEAD`,
        );
        const output = {
          type: "function_call_output",
          call_id: "start",
          output: JSON.stringify({
            exit_code: 0,
            output: JSON.stringify({ id, recordHash: id }),
          }),
        };
        const edit = {
          type: "custom_tool_call",
          call_id: "edit",
          name: "apply_patch",
          input: `*** Begin Patch\n*** Add File: ${target}\n+text\n*** End Patch`,
        };
        const result = {
          type: "custom_tool_call_output",
          call_id: "edit",
          output: `Success. Updated the following files:\nA ${target}\n`,
        };
        const end = exec("end", `workflow-cli observe-end ${id}`);
        const check = (...events: object[]) => {
          const rows = [
            {
              type: "session_meta",
              timestamp: started,
              payload: { id: receiver, source: "cli", cwd: root },
            },
            ...[start, output, ...events, end].map((payload, i) => ({
              type: "response_item",
              timestamp: new Date(Date.parse(started) + i * 100).toISOString(),
              payload,
            })),
          ];
          return verifyObservationTranscript(
            ctx,
            Buffer.from(`${rows.map((r) => JSON.stringify(r)).join("\n")}\n`),
          );
        };
        const proof = check(edit, result);
        assert.equal(proof?.source, "simulated");
        assert.equal(
          check(edit, {
            ...result,
            output: "Error: permission denied: blocked-file",
          })?.response,
          "failed",
        );
        assert.equal(
          check(edit, { ...result, output: "patch rejected by user" })
            ?.response,
          "denied",
        );
        assert.equal(
          proof?.hashes[target],
          createHash("sha256").update("text\n").digest("hex"),
        );
        for (const events of [
          [edit],
          [edit, { ...result, call_id: "wrong" }],
          [edit, result, result],
          [edit, result, edit, result],
          [{ ...edit, input: edit.input.replace(target, "other.ts") }, result],
          [{ ...edit, call_id: "" }, result],
        ])
          assert.equal(check(...events), null);
      } finally {
        f.cleanup();
      }
    });

    for (const kind of ["parent", "leaf"]) {
      it(`refuses a ${kind} replaced by a symlink before opening the target`, (t) => {
        const f = fixture();
        const open = fs.openSync;
        const src = join(f.root, "src");
        const outside = join(f.root, "elsewhere");
        mkdirSync(src);
        mkdirSync(outside);
        writeFileSync(join(outside, "a.ts"), "unrelated");
        const swap = kind === "parent" ? src : join(src, "a.ts");
        writeFileSync(join(src, "a.ts"), "original");
        let swapped = false;
        const guard = t.mock.method(
          fs,
          "openSync",
          (...args: Parameters<typeof fs.openSync>) => {
            if (!swapped && String(args[0]).endsWith("/a.ts")) {
              swapped = true;
              fs.renameSync(swap, join(f.root, "original"));
              symlinkSync(
                kind === "parent" ? outside : join(outside, "a.ts"),
                swap,
              );
            }
            return open(...args);
          },
        );
        const read = t.mock.method(fs, "readSync");
        syncBuiltinESMExports();
        try {
          assert.equal(snapshotFile(f.root, target), "unavailable");
          assert.ok(swapped);
          if (kind === "leaf") assert.equal(read.mock.callCount(), 0);
          else
            for (const call of read.mock.calls)
              assert.equal(String(call.arguments[1]), "original");
        } finally {
          guard.mock.restore();
          read.mock.restore();
          syncBuiltinESMExports();
          f.cleanup();
        }
      });
    }

    it("keeps audit increments separate from verified event responses", () => {
      const f = receiverFixture("claude");
      try {
        const log = join(f.wf, "gate-blocks.log");
        writeFileSync(log, "pre-existing\n");
        const start = f.start("Write");
        fs.appendFileSync(
          log,
          `new\ttool=Write\tmode=deny\tpath=${JSON.stringify(target)}\n`,
        );
        const read = (id: string) =>
          JSON.parse(f.run("observe-end", id).stdout) as {
            audit: { status: string }[];
            blocked: number;
          };
        const first = read(start.id);
        assert.equal(first.audit[0]?.status, "candidate");
        assert.equal(first.blocked, 0);
        const next = f.start("Write");
        writeFileSync(log, "");
        assert.equal(read(next.id).audit[0]?.status, "truncated");
        const last = f.start("Write");
        fs.appendFileSync(log, "one\ntwo\n");
        assert.equal(read(last.id).audit[0]?.status, "ambiguous");
      } finally {
        f.f.cleanup();
      }
    });
  },
);
it(
  "stops when descriptor traversal is unavailable",
  { skip: process.platform === "linux" },
  () => {
    assert.equal(snapshotFile(process.cwd(), target), "unavailable");
  },
);
