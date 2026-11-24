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
  return {
    root,
    wf,
    approve,
    guard,
    write,
    status,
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
