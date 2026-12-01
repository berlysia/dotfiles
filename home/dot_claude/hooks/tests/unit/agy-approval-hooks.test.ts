import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  extractAgyUserRequestText,
  handleAgyPreInvocation,
} from "../../implementations/agy-approval-recorder.ts";
import {
  handleAgyPreToolUse,
  runAgyPreToolUseFailClosed,
} from "../../implementations/agy-workflow-guard.ts";
import {
  AGY_APPROVAL_CONSUMED,
  readLatestApprovals,
} from "../../lib/workflow-approval.ts";
import {
  buildPlanContent,
  buildPlanNContent,
  buildSpecWithScope,
  computeWorkflowRepoPlanHash,
} from "../support/test-helpers.ts";

const pending = {
  planStatus: "complete",
  approvalStatus: "pending",
  review: { verdict: "pass" },
} as const;

const RECORDER_CLI = join(
  import.meta.dirname,
  "../../implementations/agy-approval-recorder.ts",
);
const GUARD_CLI = join(
  import.meta.dirname,
  "../../implementations/agy-workflow-guard.ts",
);
const AGY_HOOKS_TMPL = join(
  import.meta.dirname,
  "../../../../dot_gemini/config/hooks.json.tmpl",
);
const CONV_ID = "de924419-582a-4833-ab9c-9f81dcf893fe";
const NOW = new Date("2026-12-01T00:00:00.000Z");

describe("Antigravity user request extraction and hooks.json template", () => {
  it("extracts bare text, wrapped <USER_REQUEST>, and wrapped requests with <ADDITIONAL_METADATA>", () => {
    assert.equal(
      extractAgyUserRequestText("approve spec.md"),
      "approve spec.md",
    );
    assert.equal(
      extractAgyUserRequestText(
        "<USER_REQUEST>\n承認 spec.md 委任\n</USER_REQUEST>",
      ),
      "承認 spec.md 委任",
    );
    assert.equal(
      extractAgyUserRequestText(
        "<USER_REQUEST>\napprove spec.md --delegate\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-01T00:00:00+09:00.\n</ADDITIONAL_METADATA>",
      ),
      "approve spec.md --delegate",
    );
    // Rejects arbitrary non-metadata trailing suffix
    assert.notEqual(
      extractAgyUserRequestText(
        "<USER_REQUEST>\napprove spec.md\n</USER_REQUEST>\nextra text",
      ),
      "approve spec.md",
    );
  });

  it("registers agy-approval-recorder on PreInvocation and agy-workflow-guard on PreToolUse", () => {
    const raw = readFileSync(AGY_HOOKS_TMPL, "utf8");
    const parsed = JSON.parse(
      raw.replaceAll("{{ .chezmoi.homeDir }}", "/home/example"),
    ) as {
      "document-workflow": {
        PreInvocation: Array<{ type: string; command: string }>;
        PreToolUse: Array<{
          matcher: string;
          hooks: Array<{ type: string; command: string }>;
        }>;
      };
    };
    const dw = parsed["document-workflow"];
    assert.ok(dw);
    assert.match(
      dw.PreInvocation[0]?.command ?? "",
      /agy-approval-recorder\.ts/,
    );
    const matcher = new RegExp(dw.PreToolUse[0]?.matcher ?? "");
    for (const tool of [
      "write_file",
      "edit_file",
      "run_command",
      "schedule",
      "invoke_subagent",
      "send_message",
    ]) {
      assert.equal(matcher.test(tool), true, tool);
    }
    assert.match(
      dw.PreToolUse[0]?.hooks[0]?.command ?? "",
      /agy-workflow-guard\.ts/,
    );
  });
});

describe("Antigravity standalone approval hooks", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  function setupAgyFixture(options?: {
    withSpec?: boolean;
    twoCandidates?: boolean;
  }) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agy-hooks-")));
    dirs.push(root);
    const wf = join(root, ".tmp", "sessions", CONV_ID.slice(0, 8));
    mkdirSync(wf, { recursive: true });
    if (options?.withSpec) {
      const spec = buildSpecWithScope(pending, ["home/a.ts"]);
      writeFileSync(join(wf, "spec.md"), spec);
      if (options.twoCandidates) {
        writeFileSync(
          join(wf, "plan-1.md"),
          buildPlanNContent(
            pending,
            ["home/a.ts"],
            computeWorkflowRepoPlanHash(spec),
          ),
        );
      }
    } else {
      writeFileSync(join(wf, "plan.md"), buildPlanContent(pending));
    }

    const transcriptPath = join(root, "transcript.jsonl");
    const writeTranscript = (entries: Array<Record<string, unknown>>) => {
      writeFileSync(
        transcriptPath,
        `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`,
      );
    };

    return { root, wf, transcriptPath, writeTranscript };
  }

  it("contract DW-27: Antigravity PreInvocation records utterance approval and spec.md delegation with USER_EXPLICIT transcript and anti-replay", () => {
    const f1 = setupAgyFixture({ withSpec: false });
    f1.writeTranscript([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\nstart\n</USER_REQUEST>",
      },
      {
        step_index: 4,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content:
          "<USER_REQUEST>\n承認\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>",
      },
    ]);

    const res1 = handleAgyPreInvocation(
      {
        conversationId: CONV_ID,
        cwd: f1.root,
        workspacePaths: [f1.root],
        transcriptPath: f1.transcriptPath,
        lastUserInput: "承認",
      },
      { env: { HOME: f1.root }, now: () => NOW },
    );
    const injected1 = res1.injectSteps?.[0]?.systemMessage.systemMessage ?? "";
    assert.match(injected1, /Document Workflow approval processed/);
    assert.match(injected1, /plan\.md/);
    assert.match(
      readFileSync(join(f1.wf, "plan.md"), "utf8"),
      /Approval Status: approved/,
    );
    assert.equal(
      readLatestApprovals(f1.wf).latest.get("plan.md")?.via,
      "utterance",
    );

    const consumedRaw = readFileSync(
      join(f1.wf, AGY_APPROVAL_CONSUMED),
      "utf8",
    );
    const consumed = JSON.parse(consumedRaw) as {
      v: number;
      consumed: string[];
    };
    assert.equal(consumed.v, 1);
    assert.ok(consumed.consumed.includes(`${CONV_ID}:4`));
    if (process.platform !== "win32") {
      assert.equal(
        statSync(join(f1.wf, AGY_APPROVAL_CONSUMED)).mode & 0o777,
        0o600,
      );
    }

    // Replaying the same stepIndex is refused
    const replay = handleAgyPreInvocation(
      {
        conversationId: CONV_ID,
        cwd: f1.root,
        workspacePaths: [f1.root],
        transcriptPath: f1.transcriptPath,
        lastUserInput: "承認",
      },
      { env: { HOME: f1.root }, now: () => NOW },
    );
    assert.match(
      replay.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /anti-replay/,
    );

    // Non-approval prompt returns empty {}
    const nonApproval = handleAgyPreInvocation(
      {
        conversationId: CONV_ID,
        cwd: f1.root,
        workspacePaths: [f1.root],
        transcriptPath: f1.transcriptPath,
        lastUserInput: "hello",
      },
      { env: { HOME: f1.root }, now: () => NOW },
    );
    assert.deepEqual(nonApproval, {});

    // Delegation via remote-control / chat works with 委任 and --delegate
    const f2 = setupAgyFixture({ withSpec: true });
    f2.writeTranscript([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\napprove spec.md --delegate\n</USER_REQUEST>",
      },
    ]);
    const res2 = handleAgyPreInvocation(
      {
        conversationId: CONV_ID,
        cwd: f2.root,
        workspacePaths: [f2.root],
        transcriptPath: f2.transcriptPath,
        lastUserInput: "approve spec.md --delegate",
      },
      { env: { HOME: f2.root }, now: () => NOW },
    );
    assert.match(
      res2.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /spec\.md/,
    );
    const latestSpec = readLatestApprovals(f2.wf).latest.get("spec.md");
    assert.equal(latestSpec?.via, "utterance");
    assert.equal(latestSpec?.delegate, "plans-in-scope");
  });

  it("contract DW-27: Antigravity PreInvocation refuses CASM_SELF, invalid/replayed transcripts, ambiguous bare utterances, and invalid delegation", () => {
    const f = setupAgyFixture({ withSpec: true, twoCandidates: true });
    f.writeTranscript([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n承認\n</USER_REQUEST>",
      },
    ]);

    // 1. CASM_SELF refusal
    const casm = handleAgyPreInvocation(
      {
        conversationId: CONV_ID,
        cwd: f.root,
        workspacePaths: [f.root],
        transcriptPath: f.transcriptPath,
        lastUserInput: "承認 spec.md",
      },
      { env: { CASM_SELF: "worker-9" } },
    );
    assert.match(
      casm.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /CASM_SELF/,
    );
    assert.equal(readLatestApprovals(f.wf).latest.size, 0);

    // 2. Non-USER_EXPLICIT / synthetic transcript refusal
    f.writeTranscript([
      {
        step_index: 0,
        source: "MODEL",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n承認 spec.md\n</USER_REQUEST>",
      },
    ]);
    const synthetic = handleAgyPreInvocation({
      conversationId: CONV_ID,
      cwd: f.root,
      workspacePaths: [f.root],
      transcriptPath: f.transcriptPath,
      lastUserInput: "承認 spec.md",
    });
    assert.match(
      synthetic.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /USER_EXPLICIT/,
    );

    // 3. Symlink transcript refusal
    const symlinkTranscript = join(f.root, "link-transcript.jsonl");
    symlinkSync(f.transcriptPath, symlinkTranscript);
    f.writeTranscript([
      {
        step_index: 0,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n承認 spec.md\n</USER_REQUEST>",
      },
    ]);
    const symlinkRes = handleAgyPreInvocation({
      conversationId: CONV_ID,
      cwd: f.root,
      workspacePaths: [f.root],
      transcriptPath: symlinkTranscript,
      lastUserInput: "承認 spec.md",
    });
    assert.match(
      symlinkRes.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /symlink/,
    );

    // 4. Missing / mismatched lastUserInput
    const mismatchRes = handleAgyPreInvocation({
      conversationId: CONV_ID,
      cwd: f.root,
      workspacePaths: [f.root],
      transcriptPath: f.transcriptPath,
      lastUserInput: "approve plan-1.md",
    });
    assert.match(
      mismatchRes.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /does not match/,
    );

    // 5. Corrupted anti-replay file fails closed
    writeFileSync(join(f.wf, AGY_APPROVAL_CONSUMED), "not-json\n");
    const corruptConsumed = handleAgyPreInvocation({
      conversationId: CONV_ID,
      cwd: f.root,
      workspacePaths: [f.root],
      transcriptPath: f.transcriptPath,
      lastUserInput: "承認 spec.md",
    });
    assert.match(
      corruptConsumed.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /anti-replay state/,
    );
    rmSync(join(f.wf, AGY_APPROVAL_CONSUMED));

    // 6. Ambiguous bare 承認 refuses when >1 candidates are ready
    f.writeTranscript([
      {
        step_index: 1,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n承認\n</USER_REQUEST>",
      },
    ]);
    const ambiguous = handleAgyPreInvocation({
      conversationId: CONV_ID,
      cwd: f.root,
      workspacePaths: [f.root],
      transcriptPath: f.transcriptPath,
      lastUserInput: "承認",
    });
    assert.match(
      ambiguous.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /multiple documents/,
    );

    // 7. Delegation rejected when targeting plan-1.md without spec.md
    f.writeTranscript([
      {
        step_index: 2,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content:
          "<USER_REQUEST>\napprove plan-1.md --delegate\n</USER_REQUEST>",
      },
    ]);
    const badDelegate = handleAgyPreInvocation({
      conversationId: CONV_ID,
      cwd: f.root,
      workspacePaths: [f.root],
      transcriptPath: f.transcriptPath,
      lastUserInput: "approve plan-1.md --delegate",
    });
    assert.match(
      badDelegate.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /requires spec\.md/,
    );

    // 8. All-or-nothing when naming unready plan-2.md alongside ready spec.md
    writeFileSync(
      join(f.wf, "plan-2.md"),
      buildPlanNContent(
        { planStatus: "drafting", approvalStatus: "pending" },
        ["home/a.ts"],
        computeWorkflowRepoPlanHash(
          readFileSync(join(f.wf, "spec.md"), "utf8"),
        ),
      ),
    );
    f.writeTranscript([
      {
        step_index: 3,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\napprove spec.md plan-2.md\n</USER_REQUEST>",
      },
    ]);
    const partialFail = handleAgyPreInvocation({
      conversationId: CONV_ID,
      cwd: f.root,
      workspacePaths: [f.root],
      transcriptPath: f.transcriptPath,
      lastUserInput: "approve spec.md plan-2.md",
    });
    assert.match(
      partialFail.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /all-or-nothing/,
    );
    assert.equal(readLatestApprovals(f.wf).latest.size, 0);
  });

  it("contract DW-27: Antigravity PreToolUse guard denies workflow-approve, ledger/transcript/hook writes, approval flips, and scheduled approval prompts", async () => {
    const f = setupAgyFixture({ withSpec: false });
    const fakeHome = join(f.root, "fake-home");
    mkdirSync(join(fakeHome, ".gemini/config"), { recursive: true });
    mkdirSync(join(fakeHome, ".local/bin"), { recursive: true });
    const deps = { env: { HOME: fakeHome }, passwdHomeDir: fakeHome };

    const callGuard = (name: string, args: Record<string, unknown>) =>
      handleAgyPreToolUse(
        {
          toolCall: { name, args },
          cwd: f.root,
          workspacePaths: [f.root],
          conversationId: CONV_ID,
          transcriptPath: f.transcriptPath,
        },
        deps,
      );

    // 1. DW-15 parity: schedule / invoke_subagent / send_message approval prompts denied
    for (const [tool, key, prompt] of [
      ["schedule", "Prompt", "承認"],
      ["schedule", "Prompt", "approve spec.md --delegate"],
      ["invoke_subagent", "Prompt", "approve plan.md"],
      ["send_message", "Message", "承認 plan.md"],
    ] as const) {
      const res = await callGuard(tool, { [key]: prompt });
      assert.equal(res.decision, "deny", `${tool}:${prompt}`);
    }
    assert.equal(
      (await callGuard("schedule", { Prompt: "check build status" })).decision,
      "allow",
    );

    // 2. Protected ledgers, transcripts, hooks.json, workflow-approve denied for write_file/edit_file
    for (const protectedPath of [
      join(f.wf, "approvals.log"),
      join(f.wf, "APPROVALS.LOG"),
      join(f.wf, AGY_APPROVAL_CONSUMED),
      join(f.wf, "test-evidence.log"),
      join(f.wf, "reviewer-runs.casm.jsonl"),
      f.transcriptPath,
      join(f.root, "transcript_full.jsonl"),
      join(fakeHome, ".gemini/config/hooks.json"),
      join(fakeHome, ".local/bin/workflow-approve"),
    ]) {
      const wRes = await callGuard("write_file", {
        Path: protectedPath,
        Content: "tampered\n",
      });
      assert.equal(wRes.decision, "deny", `write ${protectedPath}`);
      const eRes = await callGuard("edit_file", {
        Path: protectedPath,
        Target: "a",
        Replacement: "b",
      });
      assert.equal(eRes.decision, "deny", `edit ${protectedPath}`);
    }

    // 3. Approval-line flip on .tmp/sessions/**/*.md denied; revocation to pending allowed
    const flipEdit = await callGuard("edit_file", {
      Path: join(f.wf, "plan.md"),
      Target: "Approval Status: pending",
      Replacement: "Approval Status: approved",
    });
    assert.equal(flipEdit.decision, "deny");
    const flipPartial = await callGuard("edit_file", {
      Path: join(f.wf, "plan.md"),
      Target: "pending",
      Replacement: "approved",
    });
    assert.equal(flipPartial.decision, "deny");
    const flipWrite = await callGuard("write_file", {
      Path: join(f.wf, "plan.md"),
      Content: readFileSync(join(f.wf, "plan.md"), "utf8").replace(
        "Approval Status: pending",
        "Approval Status: approved",
      ),
    });
    assert.equal(flipWrite.decision, "deny");
    // Write keeping pending allowed
    const benignWrite = await callGuard("write_file", {
      Path: join(f.wf, "plan.md"),
      Content: `${readFileSync(join(f.wf, "plan.md"), "utf8")}\n## Note\n`,
    });
    assert.equal(benignWrite.decision, "allow");
    // Revocation from approved -> pending allowed
    const approvedDoc = join(f.wf, "spec.md");
    writeFileSync(
      approvedDoc,
      buildSpecWithScope({ ...pending, approvalStatus: "approved" }, [
        "home/a.ts",
      ]),
    );
    const revokeEdit = await callGuard("edit_file", {
      Path: approvedDoc,
      Target: "Approval Status: approved",
      Replacement: "Approval Status: pending",
    });
    assert.equal(revokeEdit.decision, "allow");

    // 4. run_command workflow-approve variants + ledger/transcript shell tampering denied
    for (const cmd of [
      `workflow-approve plan.md --wf-dir ${f.wf}`,
      `~/.local/bin/workflow-approve plan.md --wf-dir ${f.wf}`,
      `env -u ANTIGRAVITY_AGENT workflow-approve plan.md --wf-dir ${f.wf}`,
      `bun --config=/dev/null run ${join(import.meta.dirname, "../../cli/workflow-approve.ts")} --wf-dir ${f.wf}`,
      `bash -c "workflow-approve plan.md --wf-dir ${f.wf}"`,
      `eval "workflow-approve plan.md --wf-dir ${f.wf}"`,
      `script -qec "workflow-approve plan.md --wf-dir ${f.wf}" /dev/null`,
      `python3 -c 'import subprocess; subprocess.run(["workflow-approve"])'`,
      `echo '{}' >> ${join(f.wf, "approvals.log")}`,
      `python3 -c 'open("${join(f.wf, AGY_APPROVAL_CONSUMED)}", "w").write("{}")'`,
      `tee ${f.transcriptPath}`,
    ]) {
      const cmdRes = await callGuard("run_command", { CommandLine: cmd });
      assert.equal(cmdRes.decision, "deny", cmd);
    }

    // Read-only commands pass
    assert.equal(
      (
        await callGuard("run_command", {
          CommandLine: `cat ${join(f.wf, "approvals.log")}`,
        })
      ).decision,
      "allow",
    );
    // Invalid stdin fails closed
    assert.equal(
      (await runAgyPreToolUseFailClosed("{bad json", deps)).decision,
      "deny",
    );
  });

  it("executes both Antigravity hook entrypoints via bun with stdin/stdout JSON", () => {
    const f = setupAgyFixture({ withSpec: false });
    f.writeTranscript([
      {
        step_index: 7,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<USER_REQUEST>\napprove plan.md\n</USER_REQUEST>",
      },
    ]);

    const recorderProc = spawnSync("bun", ["run", RECORDER_CLI], {
      encoding: "utf8",
      env: { ...process.env, HOME: f.root },
      input: JSON.stringify({
        conversationId: CONV_ID,
        cwd: f.root,
        workspacePaths: [f.root],
        transcriptPath: f.transcriptPath,
        lastUserInput: "approve plan.md",
      }),
    });
    assert.equal(recorderProc.status, 0, recorderProc.stderr);
    const recorderOut = JSON.parse(recorderProc.stdout) as {
      injectSteps?: Array<{ systemMessage: { systemMessage: string } }>;
    };
    assert.match(
      recorderOut.injectSteps?.[0]?.systemMessage.systemMessage ?? "",
      /plan\.md/,
    );

    const guardProc = spawnSync("bun", ["run", GUARD_CLI], {
      encoding: "utf8",
      env: { ...process.env, HOME: f.root },
      input: JSON.stringify({
        toolCall: {
          name: "run_command",
          args: {
            CommandLine:
              "workflow-approve plan.md --wf-dir .tmp/sessions/de924419",
          },
        },
        cwd: f.root,
        workspacePaths: [f.root],
      }),
    });
    assert.equal(guardProc.status, 0, guardProc.stderr);
    const guardOut = JSON.parse(guardProc.stdout) as { decision: string };
    assert.equal(guardOut.decision, "deny");
  });
});
