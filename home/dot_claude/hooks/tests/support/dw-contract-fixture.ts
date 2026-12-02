// Real-process fixture for the DW contract scenarios (CONTRACTS.md).
// Hooks start from the command line registered in .settings.hooks.json.tmpl,
// CLIs start as `bun <cli>`, and the workspace is a mkdtemp root that is both
// HOME and CLAUDE_PROJECT_DIR. A scenario here fails when the wiring between
// the entry point and the library breaks, which a test that calls the
// library directly does not notice.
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
import { computeStampHash } from "../../lib/document-hash.ts";
import { appendEvidence } from "../../lib/test-evidence.ts";
import {
  buildPlanContent,
  buildPlanNContent,
  computeWorkflowRepoPlanHash,
} from "./test-helpers.ts";

export const hooks = join(import.meta.dirname, "../..");
export const settings = readFileSync(
  join(hooks, "../.settings.hooks.json.tmpl"),
  "utf8",
);
export const cli = join(hooks, "cli/workflow.ts");
export const evidenceCli = join(hooks, "cli/workflow-test-evidence.ts");
export const session = "abcd1234-test";
export const pending = {
  planStatus: "complete",
  approvalStatus: "pending",
  review: { verdict: "pass" },
} as const;

export interface Registration {
  command: string;
  event: string;
  matcher: string;
}

/**
 * The one registration of the hook file `name`: its command line with the
 * chezmoi paths resolved to this checkout, the event it is listed under, and
 * its matcher.
 */
export function registration(text: string, name: string): Registration {
  const matches = [...text.matchAll(/"command": "([^"]+)"/g)].filter((m) =>
    (m[1] ?? "").includes(name),
  );
  assert.equal(matches.length, 1, `expected one registration for ${name}`);
  const match = matches[0]!;
  const before = text.slice(0, match.index);
  const event = [...before.matchAll(/^ {2}"(\w+)": \[/gm)].at(-1)?.[1] ?? "";
  const matcher = [...before.matchAll(/"matcher": "([^"]*)"/g)].at(-1)?.[1];
  assert.ok(matcher !== undefined, `no matcher before ${name}`);
  let line = match[1]!
    .replaceAll("{{ .chezmoi.homeDir }}/.claude/hooks/", `${hooks}/`)
    .replace("run-guard.sh", "executable_run-guard.sh")
    .replace(/ \|\| exit 2$/, "");
  // The guards share one pretool-guards process; keep only the guard asked
  // for, so a scenario runs that guard alone through the same dispatcher.
  if (line.includes("implementations/pretool-guards.ts"))
    line = line
      .replace(/\{\{[^}]*\}\}/g, "")
      .split(" ")
      .filter(
        (word) =>
          (word !== "" && !/implementations\/[a-z-]+\.ts$/.test(word)) ||
          word.endsWith("/pretool-guards.ts") ||
          word.includes(name),
      )
      .join(" ");
  return { command: line, event, matcher };
}

/** The command line of `name`, checked to receive `event` (and `tool`). */
export function command(
  text: string,
  name: string,
  event?: string,
  tool?: string,
): string {
  const r = registration(text, name);
  if (event !== undefined)
    assert.equal(r.event, event, `${name} is not registered for ${event}`);
  if (tool !== undefined)
    assert.ok(
      r.matcher === "" || new RegExp(`^(?:${r.matcher})$`).test(tool),
      `the matcher of ${name} (${r.matcher}) does not select ${tool}`,
    );
  return r.command;
}

const reviewersOf = (doc: string) =>
  doc === "spec.md" || doc === "plan.md"
    ? [
        "logic-validator",
        "scope-justification-reviewer",
        "decision-quality-reviewer",
        "greenfield-perspective-reviewer",
      ]
    : ["logic-validator", "scope-justification-reviewer"];

export interface ReviewOptions {
  /** Leave the intent-triage marker out. */
  triage?: boolean;
  /** Reviewer slugs that get a ledger row (default: all required ones). */
  ran?: string[];
}

export function fixture(two = false) {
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
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    CLAUDE_PROJECT_DIR: root,
    CLAUDE_CODE_SESSION_ID: session,
  };
  delete env.DOCUMENT_WORKFLOW_DIR;
  delete env.CODEX_THREAD_ID;
  delete env.CODEX_HOME;
  const base = {
    session_id: session,
    transcript_path: join(root, "transcript"),
    cwd: root,
  };
  const spawnHook = (cmd: string, input: object) => {
    const result = spawnSync("sh", ["-c", cmd], {
      cwd: root,
      env,
      input: JSON.stringify(input),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  const run = (cmd: string, input: object) => spawnHook(cmd, input).stdout;
  const approve = (prompt: string, extra: object = {}) =>
    run(command(settings, "approval-recorder.ts", "UserPromptSubmit"), {
      ...base,
      hook_event_name: "UserPromptSubmit",
      prompt,
      ...extra,
    });
  // The guard's stdout carries the decision, its stderr the warnings.
  const guardResult = (tool_name: string, tool_input: object) =>
    spawnHook(
      command(settings, "document-workflow-guard.ts", "PreToolUse", tool_name),
      {
        ...base,
        hook_event_name: "PreToolUse",
        tool_use_id: "test-id",
        tool_name,
        tool_input,
      },
    );
  const guard = (tool_name: string, tool_input: object) =>
    guardResult(tool_name, tool_input).stdout;
  // The user's answer to an AskUserQuestion, as Claude Code hands it to the
  // PostToolUse hooks: the questions it showed and the answers by question.
  const answer = (questions: unknown, answers: Record<string, string>) =>
    run(
      command(
        settings,
        "approval-answer-recorder.ts",
        "PostToolUse",
        "AskUserQuestion",
      ),
      {
        ...base,
        hook_event_name: "PostToolUse",
        tool_use_id: "test-id",
        tool_name: "AskUserQuestion",
        tool_input: { questions },
        tool_response: { questions, answers },
      },
    );
  const writeResult = (path = "src/a.ts") =>
    guardResult("Write", { file_path: join(root, path), content: "x" });
  const write = (path = "src/a.ts") => writeResult(path).stdout;
  const cliRun = (args: string[], file = cli) =>
    spawnSync("bun", [file, ...args], { cwd: root, env, encoding: "utf8" });
  const status = () => {
    const r = cliRun(["status", "--wf-dir", wf]);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  // Give `doc` one finished review round (Reviewer Outputs, triage marker,
  // reviewer ledger rows, round baseline), as the hooks and the CLI leave it.
  const review = (doc: string, options: ReviewOptions = {}) => {
    const at = new Date(Date.now() - 60_000).toISOString();
    const path = join(wf, doc);
    const slugs = reviewersOf(doc);
    const triage =
      options.triage === false
        ? ""
        : `\n<!-- intent-triage: adopted=0; excluded=0; plan=0; impl=0; round=1; at=${at} -->\n`;
    writeFileSync(
      path,
      `${readFileSync(path, "utf8")}\n## Reviewer Outputs (Round 1)\n\n${slugs.map((r) => `### ${r}\n\n- verdict: pass\n`).join("\n")}${triage}`,
    );
    writeFileSync(join(wf, ".round-baseline"), `1\t${at}\t${doc}\n`, {
      flag: "a",
    });
    writeFileSync(
      join(wf, "reviewer-runs.log"),
      (options.ran ?? slugs).map((r) => `s\t${r}\t${at}\t${doc}\t1\n`).join(""),
      { flag: "a" },
    );
  };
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
  const read = (name: string) => readFileSync(join(wf, name), "utf8");
  const readIf = (name: string) =>
    existsSync(join(wf, name)) ? read(name) : "";
  return {
    root,
    wf,
    env,
    approve,
    guard,
    guardResult,
    answer,
    write,
    writeResult,
    status,
    review,
    stamp,
    cliRun,
    read,
    readIf,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export const specHashOf = (wf: string) =>
  computeWorkflowRepoPlanHash(readFileSync(join(wf, "spec.md"), "utf8"));

/** Edit spec.md and keep its review marker matching, as a re-stamp would. */
export const changeSpec = (wf: string) => {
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

export const withDelta = (path: string, rows: string) =>
  writeFileSync(
    path,
    `## Contract Delta\n\n${rows}\n\n${readFileSync(path, "utf8")}`,
  );
