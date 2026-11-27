import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { computeStampHash } from "../../lib/document-hash.ts";
import { appendEvidence } from "../../lib/test-evidence.ts";
import {
  buildPlanContent,
  buildPlanNContent,
  computeWorkflowRepoPlanHash,
} from "../support/test-helpers.ts";

const hooks = join(import.meta.dirname, "../..");
const settings = readFileSync(
  join(hooks, "../.settings.hooks.json.tmpl"),
  "utf8",
);
const cli = join(hooks, "cli/workflow.ts");
const evidenceCli = join(hooks, "cli/workflow-test-evidence.ts");
const session = "abcd1234-test";
const pending = {
  planStatus: "complete",
  approvalStatus: "pending",
  review: { verdict: "pass" },
} as const;

function command(text: string, name: string): string {
  const matches = [...text.matchAll(/"command": "([^"]+)"/g)]
    .map((m) => m[1] ?? "")
    .filter((s) => s.includes(name));
  assert.equal(matches.length, 1, `expected one registration for ${name}`);
  return matches[0]!
    .replaceAll("{{ .chezmoi.homeDir }}/.claude/hooks/", `${hooks}/`)
    .replace("run-guard.sh", "executable_run-guard.sh")
    .replace(/ \|\| exit 2$/, "");
}

function fixture(two = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dw-contract-")));
  const wf = join(root, ".tmp/sessions/abcd1234");
  mkdirSync(wf, { recursive: true });
  writeFileSync(join(wf, "research.md"), "research\n");
  if (two) {
    const spec = buildPlanContent(pending);
    writeFileSync(join(wf, "spec.md"), spec);
    writeFileSync(
      join(wf, "plan-1.md"),
      buildPlanNContent(
        pending,
        ["src/a.ts"],
        computeWorkflowRepoPlanHash(spec),
      ),
    );
  } else writeFileSync(join(wf, "plan.md"), buildPlanContent(pending));
  const env = { ...process.env, HOME: root, CLAUDE_PROJECT_DIR: root };
  delete env.DOCUMENT_WORKFLOW_DIR;
  delete env.CODEX_THREAD_ID;
  const base = {
    session_id: session,
    transcript_path: join(root, "transcript"),
    cwd: root,
  };
  const run = (cmd: string, input: object) => {
    const result = spawnSync("sh", ["-c", cmd], {
      cwd: root,
      env,
      input: JSON.stringify(input),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const approve = (prompt: string, extra: object = {}) =>
    run(command(settings, "approval-recorder.ts"), {
      ...base,
      hook_event_name: "UserPromptSubmit",
      prompt,
      ...extra,
    });
  const guard = (tool_name: string, tool_input: object) =>
    run(command(settings, "document-workflow-guard.ts"), {
      ...base,
      hook_event_name: "PreToolUse",
      tool_use_id: "test-id",
      tool_name,
      tool_input,
    });
  const write = () =>
    guard("Write", { file_path: join(root, "src/a.ts"), content: "x" });
  const status = () => {
    const r = spawnSync("bun", [cli, "status", "--wf-dir", wf], {
      cwd: root,
      env,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const reviewersOf = (doc: string) =>
    doc === "spec.md" || doc === "plan.md"
      ? [
          "logic-validator",
          "scope-justification-reviewer",
          "decision-quality-reviewer",
          "greenfield-perspective-reviewer",
        ]
      : ["logic-validator", "scope-justification-reviewer"];
  // Give `doc` one finished review round (Reviewer Outputs, triage marker,
  // reviewer ledger rows, round baseline), as the hooks and the CLI leave it.
  const review = (doc: string) => {
    const at = new Date(Date.now() - 60_000).toISOString();
    const path = join(wf, doc);
    const slugs = reviewersOf(doc);
    writeFileSync(
      path,
      `${readFileSync(path, "utf8")}\n## Reviewer Outputs (Round 1)\n\n${slugs.map((r) => `### ${r}\n\n- verdict: pass\n`).join("\n")}\n<!-- intent-triage: adopted=0; excluded=0; plan=0; impl=0; round=1; at=${at} -->\n`,
    );
    writeFileSync(join(wf, ".round-baseline"), `1\t${at}\t${doc}\n`, {
      flag: "a",
    });
    writeFileSync(
      join(wf, "reviewer-runs.log"),
      slugs.map((r) => `s\t${r}\t${at}\t${doc}\t1\n`).join(""),
      { flag: "a" },
    );
  };
  const cliRun = (args: string[], file = cli) =>
    spawnSync("bun", [file, ...args], { cwd: root, env, encoding: "utf8" });
  // workflow-cli stamp in its own process. For an execution-layer document
  // the test evidence is recorded first, as workflow-test-evidence would.
  const stamp = (doc: string) => {
    if (doc !== "spec.md") {
      const hash = computeStampHash(readFileSync(join(wf, doc), "utf8"));
      if (hash)
        appendEvidence(wf, doc, hash, "none", null, { reason: "fixture" });
    }
    return cliRun([
      "stamp",
      doc,
      "--wf-dir",
      wf,
      "--verdict",
      "pass",
      "--reviewers",
      reviewersOf(doc).join("+"),
    ]);
  };
  return {
    root,
    wf,
    approve,
    guard,
    write,
    status,
    review,
    stamp,
    cliRun,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

it("contract DW-1: approval allows writes until the plan changes", () => {
  const f = fixture();
  try {
    f.approve("approve");
    assert.doesNotMatch(f.write(), /"deny"/);
    writeFileSync(
      join(f.wf, "plan.md"),
      readFileSync(join(f.wf, "plan.md"), "utf8") + "\nchanged\n",
    );
    assert.match(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-3: a user approval records the document and its status", () => {
  const f = fixture();
  try {
    f.approve("approve");
    assert.equal(
      readFileSync(join(f.wf, "approvals.log"), "utf8").trim().split("\n")
        .length,
      1,
    );
    assert.match(
      readFileSync(join(f.wf, "approvals.log"), "utf8"),
      /"doc":"plan.md"/,
    );
    assert.match(
      readFileSync(join(f.wf, "plan.md"), "utf8"),
      /Approval Status: approved/,
    );
  } finally {
    f.cleanup();
  }
});
it("contract DW-3: a subagent approval is ignored", () => {
  const f = fixture();
  try {
    f.approve("approve", { agent_id: "a1" });
    assert.ok(
      !existsSync(join(f.wf, "approvals.log")) ||
        !readFileSync(join(f.wf, "approvals.log"), "utf8").trim(),
    );
    assert.match(
      readFileSync(join(f.wf, "plan.md"), "utf8"),
      /Approval Status: pending/,
    );
    assert.match(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-3: a longer utterance is not approval", () => {
  const f = fixture();
  try {
    f.approve("approve してください");
    assert.ok(
      !existsSync(join(f.wf, "approvals.log")) ||
        !readFileSync(join(f.wf, "approvals.log"), "utf8").trim(),
    );
    assert.match(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-2: a newly approved spec invalidates its unchanged plan", () => {
  const f = fixture(true);
  try {
    f.approve("approve spec.md");
    f.approve("approve plan-1.md");
    assert.doesNotMatch(f.write(), /"deny"/);
    const path = join(f.wf, "spec.md");
    const changed = readFileSync(path, "utf8") + "\nchanged\n";
    writeFileSync(
      path,
      changed.replace(
        /hash=[a-f0-9]{64}/,
        `hash=${computeWorkflowRepoPlanHash(changed)}`,
      ),
    );
    f.approve("approve spec.md");
    const status = f.status();
    assert.match(status, /plan-1.md.*parent-spec-hash/);
    assert.match(status, /spec.md[\s\S]*✓/);
    assert.match(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
const specHashOf = (wf: string) =>
  computeWorkflowRepoPlanHash(readFileSync(join(wf, "spec.md"), "utf8"));
const changeSpec = (wf: string) => {
  const path = join(wf, "spec.md");
  const changed = `${readFileSync(path, "utf8")}\nchanged\n`;
  writeFileSync(
    path,
    changed.replace(
      /hash=[a-f0-9]{64}/,
      `hash=${computeWorkflowRepoPlanHash(changed)}`,
    ),
  );
};
it("contract DW-2: an approval of a plan-N.md holds only for the spec it was approved against", () => {
  const f = fixture(true);
  try {
    f.approve("approve spec.md");
    f.approve("approve plan-1.md");
    assert.match(
      readFileSync(join(f.wf, "approvals.log"), "utf8"),
      new RegExp(`"doc":"plan-1.md".*"spec":"${specHashOf(f.wf)}"`),
    );
    changeSpec(f.wf);
    f.approve("approve spec.md");
    // Re-link the unchanged plan to the new spec, as a tool Edit of its
    // marker (or a re-stamp) would.
    const planPath = join(f.wf, "plan-1.md");
    writeFileSync(
      planPath,
      readFileSync(planPath, "utf8").replace(
        /parent-spec-hash=[a-f0-9]{64}/,
        `parent-spec-hash=${specHashOf(f.wf)}`,
      ),
    );
    assert.match(f.write(), /"deny"/);
    assert.match(f.status(), /plan-1.md ✗ approval/);
    f.approve("approve plan-1.md");
    assert.doesNotMatch(f.write(), /"deny"/);
  } finally {
    f.cleanup();
  }
});
it("contract DW-10: a re-stamp in the same round is refused once the spec has changed", () => {
  const f = fixture(true);
  try {
    f.review("plan-1.md");
    const first = f.stamp("plan-1.md");
    assert.equal(first.status, 0, first.stderr);
    changeSpec(f.wf);
    const before = readFileSync(join(f.wf, "plan-1.md"), "utf8");
    const again = f.stamp("plan-1.md");
    assert.equal(again.status, 1);
    assert.match(again.stderr, /parent-spec-hash changed/);
    assert.match(again.stderr, /--extend/);
    assert.equal(readFileSync(join(f.wf, "plan-1.md"), "utf8"), before);
  } finally {
    f.cleanup();
  }
});
const withDelta = (path: string, rows: string) =>
  writeFileSync(
    path,
    `## Contract Delta\n\n${rows}\n\n${readFileSync(path, "utf8")}`,
  );
it("contract DW-21: a pass stamp of a design document needs a Contract Delta row", () => {
  const f = fixture(true);
  try {
    f.review("spec.md");
    const path = join(f.wf, "spec.md");
    const before = readFileSync(path, "utf8");
    const missing = f.stamp("spec.md");
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /no `## Contract Delta` section/);
    assert.match(missing.stderr, /- なし: <理由>/);
    assert.equal(readFileSync(path, "utf8"), before);
    withDelta(path, "- なし: ");
    assert.match(f.stamp("spec.md").stderr, /なし needs a reason/);
    writeFileSync(path, before);
    withDelta(path, "- 足す: DW-9 — x（守るもの: ）");
    assert.match(f.stamp("spec.md").stderr, /needs a non-empty/);
    writeFileSync(path, before);
    withDelta(path, "- なし: 文書だけの変更");
    const ok = f.stamp("spec.md");
    assert.equal(ok.status, 0, ok.stderr);
  } finally {
    f.cleanup();
  }
});
it("contract DW-22: --none is refused for a plan whose spec adds or changes a contract", () => {
  const f = fixture(true);
  try {
    const spec = join(f.wf, "spec.md");
    const original = readFileSync(spec, "utf8");
    const none = () =>
      f.cliRun(
        ["plan-1.md", "--wf-dir", f.wf, "--none", "--reason", "docs only"],
        evidenceCli,
      );
    withDelta(spec, "- 変える: DW-1 — x（守るもの: t）");
    const refused = none();
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, /--none refused/);
    assert.equal(existsSync(join(f.wf, "test-evidence.log")), false);
    writeFileSync(spec, original);
    withDelta(spec, "- 消す: DW-99");
    const accepted = none();
    assert.equal(accepted.status, 0, accepted.stderr);
  } finally {
    f.cleanup();
  }
});
it("contract DW-22: --none is accepted for a single-layer plan that changes no contract", () => {
  const f = fixture();
  try {
    withDelta(join(f.wf, "plan.md"), "- なし: 文書だけの変更");
    const r = f.cliRun(
      ["plan.md", "--wf-dir", f.wf, "--none", "--reason", "docs only"],
      evidenceCli,
    );
    assert.equal(r.status, 0, r.stderr);
  } finally {
    f.cleanup();
  }
});
it("contract DW-8: status and the guard report the same first failed condition", () => {
  const f = fixture();
  try {
    f.approve("approve");
    const path = join(f.wf, "plan.md");
    writeFileSync(path, readFileSync(path, "utf8") + "\nchanged\n");
    const status = f.status();
    const deny = f.write();
    const first = (s: string) => /✗\s*([^\n\\]+)/.exec(s)?.[1]?.trim();
    assert.ok(first(status));
    assert.equal(first(deny), first(status));
  } finally {
    f.cleanup();
  }
});
it("contract DW-13: tools cannot alter an approval line", () => {
  const f = fixture();
  try {
    assert.match(
      f.guard("Edit", {
        file_path: join(f.wf, "plan.md"),
        old_string: "Approval Status: pending",
        new_string: "Approval Status: approved",
      }),
      /"deny"/,
    );
  } finally {
    f.cleanup();
  }
});
it("contract DW-13: tools cannot write the approval ledger", () => {
  const f = fixture();
  try {
    assert.match(
      f.guard("Write", {
        file_path: join(f.wf, "approvals.log"),
        content: "x",
      }),
      /"deny"/,
    );
  } finally {
    f.cleanup();
  }
});
it("requires exactly one matching hook registration", () => {
  assert.throws(
    () =>
      command(
        settings.replace("approval-recorder.ts", "renamed.ts"),
        "approval-recorder.ts",
      ),
    /expected one/,
  );
});
