import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  computeDesignHash,
  computeDocumentHash,
  computeReviewHash,
} from "../../lib/document-hash.ts";
import {
  buildApprovalQuestions,
  describeApprovalWorkflow,
  extractDocumentTitle,
  evidenceSummary,
} from "../../lib/workflow-approval.ts";
import { resolveDelegationOffer } from "../../lib/workflow-gate.ts";
import {
  claudeProof,
  verifyClaudeTranscript,
} from "../../lib/workflow-handoff-claude.ts";
import { reviewersForDocumentType } from "../../lib/workflow-review-core.ts";
import {
  checkHandoff,
  type HandoffRequest,
} from "../../lib/workflow-handoff.ts";

const SESSION = "12345678-1234-1234-1234-123456789abc";
type Obj = Record<string, unknown>;
type Request = Omit<HandoffRequest, "sourceProof">;
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture(mode: "single" | "individual" | "delegated" = "single") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "claude-handoff-")));
  roots.push(root);
  const wfDir = join(root, ".tmp/sessions", SESSION.slice(0, 8));
  mkdirSync(wfDir, { recursive: true });
  writeFileSync(join(wfDir, "research.md"), "# Synthetic research\n");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src/app.ts"), "export {};\n");
  const rows: Obj[] = [];
  const approvals: Obj[] = [];
  const ledger: string[] = [];
  let tick = 0;
  const at = (t: number) => new Date(Date.UTC(2026, 10, 4) + t).toISOString();
  const tool = (name: string, input: Obj, result: Obj) => {
    tick += 20;
    const between = at(tick + 5);
    const uuid = `assistant-${rows.length}`;
    const id = `tool-${rows.length}`;
    rows.push({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", id, name, input, caller: { type: "direct" } },
        ],
      },
      isSidechain: false,
      sessionId: SESSION,
      cwd: root,
      uuid,
      timestamp: at(tick),
    });
    rows.push({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: id, content: "native result" },
        ],
      },
      isSidechain: false,
      sessionId: SESSION,
      cwd: root,
      uuid: `result-${rows.length}`,
      sourceToolAssistantUUID: uuid,
      toolUseResult: result,
      timestamp: at(tick + 10),
    });
    return between;
  };
  const bash = (command: string, stdout: string) => {
    const doc = command.split(" ")[2];
    const provenance =
      command.startsWith("workflow-cli stamp ") ||
      command.startsWith("workflow-cli triage ")
        ? `\nwfDir=${wfDir}\nsource=derived\nwrote=${join(wfDir, doc ?? "")}\n`
        : "";
    return tool(
      "Bash",
      { command },
      {
        stdout: stdout + provenance,
        stderr: "",
        interrupted: false,
        isImage: false,
        noOutputExpected: false,
      },
    );
  };
  function document(name: string, parentHash?: string, approved = true) {
    const type =
      name === "plan-1.md"
        ? "plan-numbered"
        : name === "spec.md"
          ? "spec"
          : "plan";
    const reviewers = reviewersForDocumentType(type).map((r) => r.slug);
    let content = `# ${name}\n\n## Files\n\n\x60\x60\x60\nsrc/app.ts\n\x60\x60\x60\n\n${name === "spec.md" ? "## Scope\n\n```\nsrc/\n```\n\n" : ""}## Tasks\n\n- Update the application.\n\n## Approval\n\n- Plan Status: complete\n- Review Status: pass\n- Approval Status: ${approved ? "approved" : "pending"}\n\n## Reviewer Outputs (Round 1)\n\n${reviewers.map((r) => `### ${r}\n\n- verdict: pass\n`).join("\n")}`;
    const hash = computeDocumentHash(content);
    for (const reviewer of reviewers) {
      const prompt = `workflow-review: ${JSON.stringify({ doc: join(wfDir, name), round: 1, reviewer })}\nReview this document.`;
      const recordedAt = tool(
        "Agent",
        { subagent_type: reviewer, prompt },
        {
          status: "completed",
          prompt,
          agentType: reviewer,
          agentId: `agent-${reviewer}`,
          content: [{ type: "text", text: "verdict: pass" }],
        },
      );
      ledger.push(`${SESSION}\t${reviewer}\t${recordedAt}\t${name}\t1`);
    }
    const triageAt = bash(
      `workflow-cli triage ${name} --adopted 0 --excluded 0 --plan 0 --impl 0`,
      `appended intent-triage marker to ${name}\nnext: stamp`,
    );
    content += `\n<!-- intent-triage: adopted=0; excluded=0; plan=0; impl=0; round=1; at=${triageAt} -->\n`;
    const stampAt = bash(
      `workflow-cli stamp ${name} --verdict pass --reviewers ${reviewers.join("+")}`,
      `stamped ${name}: verdict=pass hash=${hash}\nnext: workflow-cli ask-approval`,
    );
    content += `\n<!-- auto-review: verdict=pass; hash=${hash}; design-hash=${computeDesignHash(content)}; review-hash=${computeReviewHash(content)}; round=1; ${parentHash ? `parent-spec-hash=${parentHash}; ` : ""}at=${stampAt}; reviewers=${reviewers.join("+")} -->\n`;
    writeFileSync(join(wfDir, name), content);
    writeFileSync(join(wfDir, "reviewer-runs.log"), `${ledger.join("\n")}\n`);
    return { name, hash, content };
  }
  function approve(
    doc: ReturnType<typeof document>,
    delegate = false,
    parentHash?: string,
  ) {
    const evidence =
      doc.name !== "spec.md"
        ? {
            at: at(0),
            doc: doc.name,
            hash: doc.hash,
            kind: "none" as const,
            exit: null,
            data: { reason: "Documentation only" },
          }
        : null;
    if (evidence)
      writeFileSync(
        join(wfDir, "test-evidence.log"),
        `${evidence.at}\t${doc.name}\t${doc.hash}\tnone\t-\t${JSON.stringify(evidence.data)}\n`,
      );
    const questions = buildApprovalQuestions(
      [
        {
          name: doc.name,
          hash: doc.hash,
          title: extractDocumentTitle(doc.content),
          ...(evidence ? { evidence: evidenceSummary(evidence) } : {}),
        },
      ],
      describeApprovalWorkflow(wfDir),
      doc.name === "spec.md"
        ? (resolveDelegationOffer(wfDir, root) ?? undefined)
        : undefined,
    );
    bash("workflow-cli ask-approval", JSON.stringify({ questions }));
    const answers = Object.fromEntries(
      questions.map((q, i) => [
        q.question,
        i === 0 ? doc.name : delegate ? "委任する" : "委任しない",
      ]),
    );
    tool("AskUserQuestion", { questions }, { questions, answers });
    approvals.push({
      v: 1,
      doc: doc.name,
      hash: doc.hash,
      session: SESSION,
      at: at(tick + 15),
      via: "ask",
      ...(delegate ? { delegate: "plans-in-scope" } : {}),
      ...(parentHash ? { spec: parentHash } : {}),
    });
    writeFileSync(
      join(wfDir, "approvals.log"),
      `${approvals.map((r) => JSON.stringify(r)).join("\n")}\n`,
    );
  }
  let request: Request;
  if (mode === "single") {
    const doc = document("plan.md");
    approve(doc);
    request = {
      sourceSession: SESSION,
      doc: doc.name,
      hash: doc.hash,
      targets: ["src/app.ts"],
    };
  } else {
    const spec = document("spec.md");
    approve(spec, mode === "delegated");
    const child = document("plan-1.md", spec.hash, mode === "individual");
    if (mode === "individual") approve(child, false, spec.hash);
    else
      writeFileSync(
        join(wfDir, "test-evidence.log"),
        `${at(0)}\t${child.name}\t${child.hash}\tnone\t-\t${JSON.stringify({ reason: "Documentation only" })}\n`,
      );
    request = {
      sourceSession: SESSION,
      doc: child.name,
      hash: child.hash,
      parentHash: spec.hash,
      targets: ["src/app.ts"],
    };
  }
  const bytes = () =>
    Buffer.from(`${rows.map((r) => JSON.stringify(r)).join("\n")}\n`);
  const proof = () => verifyClaudeTranscript(root, wfDir, request, bytes());
  const mutateResult = (
    name: string,
    mutate: (result: Obj, row: Obj) => void,
  ) => {
    const call = rows.find(
      (r) => (r.message as { content: Obj[] }).content[0]?.name === name,
    );
    assert.ok(call);
    const result = rows[rows.indexOf(call) + 1];
    assert.ok(result);
    mutate(result.toolUseResult as Obj, result);
  };
  return { root, wfDir, request, rows, proof, bytes, mutateResult };
}

describe("Claude handoff origin evidence", () => {
  it("accepts a native completed review and native human answer without changing evidence", () => {
    const f = fixture();
    const before = readFileSync(join(f.wfDir, "approvals.log"));
    assert.equal(
      f.proof(),
      createHash("sha256").update(f.bytes()).digest("hex"),
    );
    assert.deepEqual(readFileSync(join(f.wfDir, "approvals.log")), before);
  });
  it("accepts the independently approved parent and child", () =>
    assert.ok(fixture("individual").proof()));
  for (const mode of ["single", "individual", "delegated"] as const)
    it(`passes the complete handoff decision for ${mode}`, () => {
      const f = fixture(mode);
      const sourceProof = f.proof();
      assert.ok(sourceProof);
      const result = checkHandoff(
        f.root,
        { ...f.request, sourceProof },
        (dir, request) =>
          verifyClaudeTranscript(f.root, dir, request, f.bytes()) ===
          request.sourceProof,
        "none",
      );
      assert.equal(result.proceed, true, JSON.stringify(result));
    });
  it("accepts ledger timestamps on either side of native result persistence", () => {
    const f = fixture();
    const result = f.rows[1];
    assert.ok(result && typeof result.timestamp === "string");
    const afterResult = new Date(
      Date.parse(result.timestamp) + 2,
    ).toISOString();
    const ledgerPath = join(f.wfDir, "reviewer-runs.log");
    const ledger = readFileSync(ledgerPath, "utf8").split("\n");
    const first = ledger[0];
    assert.ok(first);
    const columns = first.split("\t");
    columns[2] = afterResult;
    ledger[0] = columns.join("\t");
    writeFileSync(ledgerPath, ledger.join("\n"));
    const answer = f.rows.at(-1);
    assert.ok(answer && typeof answer.timestamp === "string");
    const path = join(f.wfDir, "approvals.log");
    const approval = JSON.parse(readFileSync(path, "utf8")) as Obj;
    approval.at = new Date(Date.parse(answer.timestamp) - 2).toISOString();
    writeFileSync(path, `${JSON.stringify(approval)}\n`);
    assert.ok(f.proof());
  });
  it("accepts explicit parent delegation and includes the child's stamp in the proof", () => {
    const f = fixture("delegated");
    assert.equal(
      f.proof(),
      createHash("sha256").update(f.bytes()).digest("hex"),
    );
  });
  it("permits later unrelated append while binding the original raw bytes", () => {
    const f = fixture();
    const proof = f.proof();
    f.rows.push({ type: "system", message: "unrelated append" });
    assert.equal(f.proof(), proof);
    const first = f.rows[0];
    assert.ok(first);
    first.extra = "changed";
    assert.notEqual(f.proof(), proof);
  });
  it("a well-shaped forged native record cannot reproduce the human supplied proof", () => {
    const f = fixture();
    const sourceProof = f.proof();
    assert.ok(sourceProof);
    const first = f.rows[0];
    assert.ok(first);
    first.extra = "forged native copy";
    const forged = f.proof();
    assert.ok(forged);
    assert.notEqual(forged, sourceProof);
  });
  for (const [title, change] of [
    [
      "async launch",
      (r: Obj) => {
        r.isAsync = true;
        r.status = "async_launched";
      },
    ],
    [
      "failed completion",
      (r: Obj) => {
        r.status = "failed";
      },
    ],
    [
      "different prompt",
      (r: Obj) => {
        r.prompt = "another prompt";
      },
    ],
    [
      "different reviewer",
      (r: Obj) => {
        r.agentType = "another-reviewer";
      },
    ],
    [
      "textual completion notification",
      (r: Obj) => {
        delete r.status;
        r.content = [
          {
            type: "text",
            text: "<task-notification>completed</task-notification>",
          },
        ];
      },
    ],
  ] as const)
    it(`rejects ${title}`, () => {
      const f = fixture();
      f.mutateResult("Agent", change);
      assert.equal(f.proof(), null);
    });
  it("rejects a launch without completion", () => {
    const f = fixture();
    f.rows.splice(1, 1);
    assert.equal(f.proof(), null);
  });
  it("rejects a tool result associated with another call", () => {
    const f = fixture();
    f.mutateResult("Agent", (_, r) => {
      r.sourceToolAssistantUUID = "another-call";
    });
    assert.equal(f.proof(), null);
  });
  it("rejects another review round", () => {
    const f = fixture();
    const first = f.rows[0];
    assert.ok(first);
    const call = first.message as { content: { input: Obj }[] };
    const firstBlock = call.content[0];
    assert.ok(firstBlock);
    const input = firstBlock.input;
    input.prompt = String(input.prompt).replace('"round":1', '"round":2');
    f.mutateResult("Agent", (r) => {
      r.prompt = input.prompt;
    });
    assert.equal(f.proof(), null);
  });
  it("rejects a printed stamp from an arbitrary command", () => {
    const f = fixture();
    for (const row of f.rows)
      for (const block of (row.message as { content: Obj[] }).content) {
        const input = block.input as Obj | undefined;
        if (input && String(input.command).startsWith("workflow-cli stamp"))
          input.command = "echo fake";
      }
    assert.equal(f.proof(), null);
  });
  it("rejects a shortened stamp hash", () => {
    const f = fixture();
    for (const row of f.rows) {
      const r = row.toolUseResult as Obj | undefined;
      if (r && String(r.stdout).startsWith("stamped "))
        r.stdout = String(r.stdout).replace(
          f.request.hash,
          f.request.hash.slice(0, 12),
        );
    }
    assert.equal(f.proof(), null);
  });
  it("rejects a stamp receipt issued to another workflow directory", () => {
    const f = fixture();
    for (const row of f.rows) {
      const r = row.toolUseResult as Obj | undefined;
      if (r && String(r.stdout).startsWith("stamped "))
        r.stdout = String(r.stdout).replace(
          `wfDir=${f.wfDir}`,
          `wfDir=${f.root}`,
        );
    }
    assert.equal(f.proof(), null);
  });
  it("rejects a forged reviewer ledger session", () => {
    const f = fixture();
    const path = join(f.wfDir, "reviewer-runs.log");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replaceAll(
        SESSION,
        "12345678-ffff-ffff-ffff-ffffffffffff",
      ),
    );
    assert.equal(f.proof(), null);
  });
  it("rejects native sidechain evidence", () => {
    const f = fixture();
    const first = f.rows[0];
    assert.ok(first);
    first.isSidechain = true;
    assert.equal(f.proof(), null);
  });
  it("rejects symlinked approval evidence", () => {
    const f = fixture();
    const path = join(f.wfDir, "approvals.log");
    const copy = join(f.root, "approval-copy");
    writeFileSync(copy, readFileSync(path));
    rmSync(path);
    symlinkSync(copy, path);
    assert.equal(f.proof(), null);
  });
  it("rejects a changed presented question", () => {
    const f = fixture();
    f.mutateResult("AskUserQuestion", (r) => {
      r.questions = [];
    });
    assert.equal(f.proof(), null);
  });
  it("rejects an unselected approval", () => {
    const f = fixture();
    f.mutateResult("AskUserQuestion", (r) => {
      r.answers = {};
    });
    assert.equal(f.proof(), null);
  });
  it("rejects another complete source session even with the same prefix", () => {
    const f = fixture();
    f.request.sourceSession = "12345678-ffff-ffff-ffff-ffffffffffff";
    assert.equal(f.proof(), null);
  });
  it("rejects another worktree sharing the workflow directory", () => {
    const f = fixture();
    const other = realpathSync(mkdtempSync(join(tmpdir(), "claude-other-")));
    roots.push(other);
    mkdirSync(join(other, ".tmp"));
    symlinkSync(join(f.root, ".tmp/sessions"), join(other, ".tmp/sessions"));
    assert.equal(
      verifyClaudeTranscript(other, f.wfDir, f.request, f.bytes()),
      null,
    );
  });
  it("rejects missing reviewer ledger", () => {
    const f = fixture();
    writeFileSync(join(f.wfDir, "reviewer-runs.log"), "");
    assert.equal(f.proof(), null);
  });
  it("rejects changed current approval, triage or test evidence", () => {
    for (const file of ["approvals.log", "plan-1.md", "test-evidence.log"]) {
      const f = fixture("individual");
      const path = join(f.wfDir, file);
      writeFileSync(
        path,
        readFileSync(path, "utf8").replace(
          file === "approvals.log"
            ? f.request.hash
            : file === "plan-1.md"
              ? "adopted=0"
              : "Documentation only",
          "invalid",
        ),
      );
      assert.equal(f.proof(), null);
    }
  });
  it("rejects a changed parent version and delegation outside Scope", () => {
    const f = fixture("delegated");
    f.request.parentHash = "a".repeat(64);
    assert.equal(f.proof(), null);
    const g = fixture("delegated");
    const path = join(g.wfDir, "spec.md");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("src/\n```", "another/\n```"),
    );
    assert.equal(g.proof(), null);
  });
  it("rejects malformed, incomplete and oversized native rows", () => {
    const f = fixture();
    for (const bytes of [
      Buffer.concat([f.bytes(), Buffer.from("{broken}\n")]),
      f.bytes().subarray(0, -1),
      Buffer.alloc(32 * 1024 * 1024 + 1),
      Buffer.from(
        `${JSON.stringify({ padding: "x".repeat(2 * 1024 * 1024) })}\n`,
      ),
    ])
      assert.equal(
        verifyClaudeTranscript(f.root, f.wfDir, f.request, bytes),
        null,
      );
  });
  it("does not use a transcript supplied through an environment variable", () => {
    const f = fixture();
    const path = join(f.root, "forged.jsonl");
    writeFileSync(path, f.bytes());
    const previous = process.env.CLAUDE_TRANSCRIPT_PATH;
    try {
      process.env.CLAUDE_TRANSCRIPT_PATH = path;
      assert.equal(claudeProof(f.root, f.wfDir, f.request), null);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_TRANSCRIPT_PATH;
      else process.env.CLAUDE_TRANSCRIPT_PATH = previous;
    }
  });
});
