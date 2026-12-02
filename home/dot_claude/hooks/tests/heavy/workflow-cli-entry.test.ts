import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { verifyAndRecordApprovalAnswer } from "../../lib/workflow-approval-record.ts";
import { APPROVAL_SUMMARY_RULE_LINES } from "../../lib/workflow-review-core.ts";
import { hasBun } from "../support/claude-worktree-entry-fixture.ts";
import {
  buildPlanContent,
  computeWorkflowRepoPlanHash,
} from "../support/test-helpers.ts";

// Starts the CLI as a process, so a broken entrypoint wiring fails here even
// when the exported functions pass their unit tests.

const ENTRY = join(import.meta.dirname, "..", "..", "cli", "workflow.ts");
const RECORDER = join(
  import.meta.dirname,
  "..",
  "..",
  "implementations",
  "reviewer-run-recorder.ts",
);
const SPEC_REVIEWER_SLUGS = [
  "logic-validator",
  "scope-justification-reviewer",
  "decision-quality-reviewer",
  "greenfield-perspective-reviewer",
];
const LEDGER_NAME = "reviewer-runs.log";
const roots: string[] = [];

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

describe(
  "workflow-cli entry",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    it("ask-approval prints the question JSON and the rule lines when started as a process", () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-cli-entry-")));
      roots.push(root);
      const wf = join(root, ".tmp", "sessions", "abcd1234");
      mkdirSync(wf, { recursive: true });
      writeFileSync(
        join(wf, "spec.md"),
        buildPlanContent({
          planStatus: "complete",
          approvalStatus: "pending",
          review: { verdict: "pass" },
        }),
      );
      const r = spawnSync("bun", [ENTRY, "ask-approval", "--wf-dir", wf], {
        cwd: root,
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout) as { questions?: unknown };
      assert.ok(Array.isArray(out.questions));
      assert.ok(r.stderr.includes(APPROVAL_SUMMARY_RULE_LINES[0] as string));
    });
    it("the recorder accepts the question the CLI process printed, for the same wfDir", () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-cli-entry-")));
      roots.push(root);
      const wf = join(root, ".tmp", "sessions", "abcd1234");
      mkdirSync(wf, { recursive: true });
      const options = {
        planStatus: "complete",
        approvalStatus: "pending",
        review: { verdict: "pass" },
      } as const;
      // The H1 sits inside the hashed text, so the marker hash covers it.
      const withoutMarker = buildPlanContent(options).replace(
        /\n\n<!-- auto-review:.*-->$/,
        "",
      );
      const body = `# Spec: 題 「x」\n\n${withoutMarker}`;
      const hash = computeWorkflowRepoPlanHash(body);
      writeFileSync(
        join(wf, "spec.md"),
        `${body}\n\n<!-- auto-review: verdict=pass; hash=${hash}; at=2026-02-19T00:00:00.000Z; reviewers=logic-validator -->`,
      );
      const r = spawnSync("bun", [ENTRY, "ask-approval", "--wf-dir", wf], {
        cwd: root,
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      const printed = JSON.parse(r.stdout) as {
        questions: { question: string }[];
      };
      const key = printed.questions[0]?.question as string;
      assert.ok(key.includes("abcd1234"));
      const result = verifyAndRecordApprovalAnswer(
        wf,
        { questions: printed.questions, answers: { [key]: "spec.md" } },
        "sess",
        new Date(),
        root,
      );
      assert.equal(result.kind, "recorded");
    });

    describe("review-brief to recorder to stamp", () => {
      const SESSION = "abcd1234-0000-4000-8000-000000000000";

      function start() {
        const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-cli-entry-")));
        roots.push(root);
        const wf = join(root, ".tmp", "sessions", "abcd1234");
        mkdirSync(wf, { recursive: true });
        writeFileSync(
          join(wf, "spec.md"),
          [
            "## Contract Delta",
            "- なし: fixture",
            "",
            "## Approval",
            "- Plan Status: complete",
            "- Review Status: pending",
            "- Approval Status: pending",
            "",
          ].join("\n"),
        );
        const env = {
          PATH: process.env.PATH ?? "",
          CLAUDE_PROJECT_DIR: root,
          CLAUDE_CODE_SESSION_ID: SESSION,
        };
        const cli = (...args: string[]) =>
          spawnSync("bun", [ENTRY, ...args], {
            cwd: root,
            env,
            encoding: "utf8",
          });
        const record = (slug: string, prompt: string) =>
          spawnSync("bun", [RECORDER], {
            cwd: root,
            env: { ...env, CLAUDE_TEST_CWD: root },
            encoding: "utf8",
            input: JSON.stringify({
              hook_event_name: "PostToolUse",
              session_id: SESSION,
              transcript_path: join(root, "t.jsonl"),
              cwd: root,
              tool_name: "Agent",
              tool_use_id: `toolu-${slug}`,
              tool_input: { subagent_type: slug, prompt, description: "d" },
              tool_response: {},
            }),
          });
        const rows = () =>
          readFileSync(join(wf, LEDGER_NAME), "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => l.split("\t"));
        return { wf, cli, record, rows };
      }

      function finishRound(wf: string, cli: ReturnType<typeof start>["cli"]) {
        const path = join(wf, "spec.md");
        writeFileSync(
          path,
          readFileSync(path, "utf8").replace(
            /^- verdict:[ \t]*$/gm,
            "- verdict: pass",
          ),
        );
        writeFileSync(
          path,
          `${readFileSync(path, "utf8")}\n<!-- intent-triage: adopted=0; excluded=0; plan=0; impl=0; round=1; at=${new Date().toISOString()} -->\n`,
        );
        return cli(
          "stamp",
          "spec.md",
          "--verdict",
          "pass",
          "--reviewers",
          SPEC_REVIEWER_SLUGS.join("+"),
        );
      }

      for (const trailer of ["", "\nsee also /x/plan-1.md"]) {
        it(`stamps when each brief is passed to the recorder${trailer ? " with a trailing path" : ""}`, () => {
          const { wf, cli, record, rows } = start();
          const round = cli("round", "spec.md");
          assert.equal(round.status, 0, round.stderr);
          for (const slug of SPEC_REVIEWER_SLUGS) {
            const brief = cli("review-brief", "spec.md", slug);
            assert.equal(brief.status, 0, brief.stderr);
            const recorded = record(slug, `${brief.stdout}${trailer}`);
            assert.equal(recorded.status, 0, recorded.stderr);
          }
          assert.ok(rows().every((r) => r.length === 5));
          const stamped = finishRound(wf, cli);
          assert.equal(stamped.status, 0, stamped.stderr);
        });
      }

      it("refuses the stamp when line 1 of a brief is removed", () => {
        const { wf, cli, record, rows } = start();
        assert.equal(cli("round", "spec.md").status, 0);
        for (const slug of SPEC_REVIEWER_SLUGS) {
          const brief = cli("review-brief", "spec.md", slug).stdout;
          record(slug, brief.split("\n").slice(1).join("\n"));
        }
        assert.ok(rows().every((r) => r.length === 4 && r[3] === "no-line"));
        const stamped = finishRound(wf, cli);
        assert.equal(stamped.status, 1);
        assert.match(stamped.stderr, /workflow-cli review-brief spec\.md/);
      });
    });
  },
);
