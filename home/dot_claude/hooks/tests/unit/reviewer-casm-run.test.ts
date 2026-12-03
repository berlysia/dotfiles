import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import * as reviewerModule from "../../../scripts/reviewer-casm-run.ts";
import { REVIEWER_SLUGS } from "../../lib/workflow-review-core.ts";
import { sharedTmpPaths } from "../../lib/shared-tmp.ts";
import { captureBashAll } from "../../../../dot_local/share/delegation/capture.ts";
import {
  AGENT_MODEL_PATTERNS,
  CASM_ENV_DROP_PREFIXES,
  PROMPT_MAX_BYTES,
  reviewerInstructions,
  runCasmReviewer,
} from "../../../scripts/reviewer-casm-run.ts";

function setupFixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "rev-casm-")));
  const root = join(base, "repo");
  const wfDir = join(root, ".tmp", "sessions", "01234567");
  const agentsDir = join(base, "agents");
  mkdirSync(wfDir, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(join(wfDir, "plan-3.md"), "# Plan 3\n\nBody\n", "utf8");
  writeFileSync(
    join(agentsDir, "logic-validator.md"),
    [
      "---",
      "name: logic-validator",
      "model: sonnet",
      "---",
      "",
      "Check invariants carefully.",
    ].join("\n"),
    "utf8",
  );
  return {
    base,
    root,
    wfDir,
    agentsDir,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function baseArgs(
  fx: ReturnType<typeof setupFixture>,
  overrides: Record<string, string> = {},
): string[] {
  const map: Record<string, string> = {
    "--agent": "claude",
    "--model": "sonnet",
    "--effort": "high",
    "--reviewer": "logic-validator",
    "--doc": "plan-3.md",
    "--wf-dir": fx.wfDir,
    "--root": fx.root,
    ...overrides,
  };
  return Object.entries(map).flat();
}

describe("reviewer-casm-run", () => {
  it("defines fixed explanations for every argument error label", () => {
    const expected = {
      "casm-worker": "an invocation outside a casm worker",
      shape: "known flags with values and all required arguments",
      agent: "claude, codex, or agy",
      model: "a valid model name for the selected agent",
      effort: "low, medium, high, xhigh, or max",
      reviewer:
        "an existing reviewer name using lowercase letters, digits, and hyphens",
      doc: "a file name inside --wf-dir, such as plan.md or spec.md, not a path",
      timeout: "an integer number of seconds from 1 to 3600",
      root: "an absolute project root containing --wf-dir",
      "wf-dir": "an absolute path to an existing workflow directory",
      "agents-dir": "an absolute path to an existing agents directory",
      brief: "an absolute path to an existing non-symlink file",
      "prompt-too-large": "a review prompt within the size limit",
    };
    assert.deepEqual(
      (reviewerModule as Record<string, unknown>).BAD_ARGUMENT_EXPECTATIONS,
      expected,
    );
  });

  it("explains invalid values without echoing them", async () => {
    const fx = setupFixture();
    try {
      for (const [flag, value, explanation] of [
        [
          "--doc",
          "/abs/path/plan.md",
          "a file name inside --wf-dir, such as plan.md or spec.md, not a path",
        ],
        ["--model", "x;y", "a valid model name for the selected agent"],
        ["--effort", "turbo", "low, medium, high, xhigh, or max"],
      ]) {
        const result = await runCasmReviewer(
          baseArgs(fx, { [flag]: value }),
          { REVIEWER_CASM_AGENTS_DIR: fx.agentsDir },
          { isGitWorkTree: async () => true },
        );
        assert.ok(
          result.stdout.includes(
            `reason: bad-arguments: ${flag.slice(2)} (expected ${explanation})`,
          ),
        );
        assert.ok(!result.stdout.includes(value));
      }
      writeFileSync(
        join(fx.wfDir, "big.md"),
        "ZZMARKER" + "a".repeat(PROMPT_MAX_BYTES),
      );
      const result = await runCasmReviewer(
        baseArgs(fx, { "--doc": "big.md" }),
        { REVIEWER_CASM_AGENTS_DIR: fx.agentsDir },
        { isGitWorkTree: async () => true },
      );
      assert.ok(
        result.stdout.includes(
          "reason: bad-arguments: prompt-too-large (expected a review prompt within the size limit)",
        ),
      );
      assert.ok(!result.stdout.includes("ZZMARKER"));
    } finally {
      fx.cleanup();
    }
  });

  it("strips BOM/CRLF and YAML frontmatter while retaining every role paragraph", () => {
    const body =
      "Check invariants carefully.\n\nKeep all subsequent paragraphs.\n\nFinal role instruction.";
    for (const prefix of ["", "\uFEFF"]) {
      const definition = `${prefix}---\nname: logic-validator\nmodel: sonnet\n---\n\n${body}\n`;
      assert.equal(
        reviewerInstructions(definition.replace(/\n/g, "\r\n")),
        body,
      );
    }
    assert.equal(reviewerInstructions(`\uFEFF${body}\n`), body);
    assert.equal(reviewerInstructions(`\n${body}\n`), body);
  });

  it("all real reviewer definitions exist and no agent contains retired relay instructions", () => {
    const agentsDir = new URL("../../../agents/", import.meta.url);
    const files = readdirSync(agentsDir).filter((file) => file.endsWith(".md"));
    for (const slug of REVIEWER_SLUGS) {
      assert.ok(files.includes(`${slug}.md`), `missing definition: ${slug}`);
    }
    for (const file of files) {
      const definition = readFileSync(new URL(file, agentsDir), "utf8");
      for (const retired of [
        "executor: codex",
        "reviewer-codex-run.ts",
        "reviewer-run.ts",
        "reviewer-codex-answer.ts",
        "reviewed-by: codex",
      ]) {
        assert.ok(!definition.includes(retired), `${file}: ${retired}`);
      }
    }
  });

  it("contract DW-26: resolves ANTIGRAVITY_CONVERSATION_ID as 3rd session fallback and continues on invalid session id", async () => {
    const fx = setupFixture();
    try {
      for (const [env, expected, diagnostic] of [
        [
          {
            ANTIGRAVITY_CONVERSATION_ID: "11554e71-ffaa-481f-802e-cd9b789b47b2",
            ANTIGRAVITY_AGENT: "a",
            ANTIGRAVITY_TRAJECTORY_ID: "t",
          },
          "11554e71-ffaa-481f-802e-cd9b789b47b2",
          "",
        ],
        [
          {
            CODEX_THREAD_ID: "   ",
            CLAUDE_CODE_SESSION_ID: " claude-s ",
            ANTIGRAVITY_CONVERSATION_ID: "agy-s",
          },
          "claude-s",
          "",
        ],
        [
          {
            CODEX_THREAD_ID: "bad id with space",
            ANTIGRAVITY_CONVERSATION_ID: "agy-s",
          },
          "",
          "invalid session id",
        ],
        [
          { ANTIGRAVITY_CONVERSATION_ID: "bad/slash" },
          "",
          "invalid session id",
        ],
        [{}, "", "no session id"],
      ] as Array<[Record<string, string>, string, string]>) {
        const nonce = "a".repeat(32);
        const header = `workflow-review: ${JSON.stringify({ doc: join(fx.wfDir, "plan-3.md"), round: 1, reviewer: "logic-validator", nonce })}`;
        const calls: Array<{ args: string[]; stdin?: string }> = [];
        let stderr = "";
        const result = await runCasmReviewer(
          baseArgs(fx),
          { ...env, REVIEWER_CASM_AGENTS_DIR: fx.agentsDir },
          {
            isGitWorkTree: async () => true,
            stderr: (text) => {
              stderr += text;
            },
            runWorkflowCli: async (_bin, args) => ({
              code: 0,
              stderr: "",
              stdout: JSON.stringify(
                args.includes("--seal-nonce")
                  ? { via: "casm", sealed: true }
                  : { via: "casm", nonce, message_prefix: header },
              ),
            }),
            runDelegation: async (args, _env, _stderr, stdin) => {
              calls.push(stdin === undefined ? { args } : { args, stdin });
              return args[0] === "open"
                ? "d-0123456789ab claude-cli sonnet high\n"
                : "";
            },
            execCasm: async (opts) => {
              for (const key of [
                "ANTIGRAVITY_AGENT",
                "ANTIGRAVITY_CONVERSATION_ID",
                "ANTIGRAVITY_TRAJECTORY_ID",
              ])
                assert.equal(opts.env[key], undefined);
              return {
                code: 0,
                signal: null,
                stderr: "",
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "claude:11111111-1111-4111-8111-111111111111",
                  cwd: fx.root,
                  status: "done",
                  mode: "read-only",
                  board: { access: "none" },
                  turns: [
                    {
                      status: "done",
                      startedAt: "2026-11-30T08:00:00.000Z",
                      promptFirstLine: header,
                      promptSha256: createHash("sha256")
                        .update(opts.prompt)
                        .digest("hex"),
                    },
                  ],
                  result: "verdict: pass",
                }),
              };
            },
          },
        );
        assert.equal(result.code, 0, result.stdout);
        if (expected) {
          assert.equal(JSON.parse(calls[0]?.stdin ?? "{}").sessionId, expected);
          assert.equal(calls[1]?.args[0], "close");
          assert.match(result.stdout, /delegation: d-/);
        } else {
          assert.equal(calls.length, 0);
          assert.ok(stderr.includes(diagnostic));
        }
      }
    } finally {
      fx.cleanup();
    }
  });

  it("contract DW-26: reviewer-casm-run executes sealed casm review with size guard, delegation ledger, and capture skips double-counting", async () => {
    const fx = setupFixture();
    try {
      const wfCalls: Array<{ args: string[]; cwd: string }> = [];
      const delegationCalls: Array<{ args: string[]; stdin?: string }> = [];
      const casmCalls: Array<{
        bin: string;
        args: string[];
        env: NodeJS.ProcessEnv;
        prompt: string;
      }> = [];
      const nonce = "a".repeat(32);
      const header = `workflow-review: ${JSON.stringify({
        doc: join(fx.wfDir, "plan-3.md"),
        round: 1,
        reviewer: "logic-validator",
        nonce,
      })}`;
      let sealedSha = "";

      const res = await runCasmReviewer(
        baseArgs(fx),
        {
          CLAUDE_CODE_SESSION_ID: "claude-sess-1",
          CODEX_THREAD_ID: "codex-sess-1",
          CLAUDE_PROJECT_DIR: fx.root,
          REVIEWER_CASM_AGENTS_DIR: fx.agentsDir,
          CASM_SRC: "/tmp/override-casm",
          XDG_STATE_HOME: "/tmp/custom-state",
          DOCUMENT_WORKFLOW_DIR: fx.wfDir,
        },
        {
          isGitWorkTree: async () => true,
          passwdHome: "/home/passwd-user",
          runWorkflowCli: async (_bin, args, cwd) => {
            wfCalls.push({ args, cwd });
            if (args.includes("--seal-nonce")) {
              const idx = args.indexOf("--prompt-sha256");
              sealedSha = args[idx + 1] ?? "";
              return {
                code: 0,
                stderr: "",
                stdout: JSON.stringify({ via: "casm", sealed: true }),
              };
            }
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                via: "casm",
                nonce,
                message_prefix: header,
              }),
            };
          },
          runDelegation: async (args, _env, _stderr, stdin) => {
            delegationCalls.push(
              stdin !== undefined ? { args, stdin } : { args },
            );
            return args[0] === "open"
              ? "d-0123456789ab claude-cli sonnet high\n"
              : "";
          },
          execCasm: async (opts) => {
            casmCalls.push({
              bin: opts.bin,
              args: opts.args,
              env: opts.env,
              prompt: opts.prompt,
            });
            const sha = createHash("sha256")
              .update(Buffer.from(opts.prompt, "utf8"))
              .digest("hex");
            return {
              code: 0,
              signal: null,
              stderr: "",
              stdout: JSON.stringify({
                schemaVersion: 1,
                handle: "claude:11111111-1111-4111-8111-111111111111",
                cwd: fx.root,
                status: "done",
                mode: "read-only",
                board: { access: "none" },
                turns: [
                  {
                    status: "done",
                    startedAt: "2026-11-30T08:00:00.000Z",
                    promptFirstLine: header,
                    promptSha256: sha,
                  },
                ],
                result: "All checks look solid.\nverdict: pass",
              }),
            };
          },
        },
      );

      assert.equal(res.code, 0, res.stdout);
      assert.match(res.stdout, /^reviewed-by: casm$/m);
      assert.match(res.stdout, /^delegation: d-0123456789ab$/m);
      assert.match(res.stdout, /verdict: pass\n$/);

      assert.equal(wfCalls.length, 2);
      assert.equal(wfCalls[0]?.cwd, fx.root);
      assert.equal(wfCalls[1]?.cwd, fx.root);
      assert.equal(casmCalls.length, 1);
      const casmCall = casmCalls[0];
      assert.ok(casmCall);
      assert.equal(casmCall.bin, "/home/passwd-user/.local/bin/casm");
      assert.equal(casmCall.env.HOME, "/home/passwd-user");
      assert.equal(casmCall.env.CASM_SRC, undefined);
      assert.equal(casmCall.env.XDG_STATE_HOME, undefined);
      assert.equal(casmCall.env.DOCUMENT_WORKFLOW_DIR, undefined);
      assert.equal(casmCall.env.CLAUDE_CODE_SESSION_ID, undefined);
      assert.equal(casmCall.env.CODEX_THREAD_ID, undefined);
      assert.equal(casmCall.env.REVIEWER_CASM_AGENTS_DIR, undefined);
      assert.deepEqual(casmCall.args, [
        "spawn",
        "claude",
        "--model",
        "sonnet",
        "--effort",
        "high",
        "--read-only",
        "--board",
        "none",
        "--cwd",
        fx.root,
        "--",
        "-",
      ]);
      assert.equal(casmCall.prompt.split("\n")[0], header);
      assert.ok(casmCall.prompt.includes("# Plan 3"));
      const actualSha = createHash("sha256")
        .update(Buffer.from(casmCall.prompt, "utf8"))
        .digest("hex");
      assert.equal(sealedSha, actualSha);

      assert.equal(delegationCalls.length, 2);
      const openedPayload = JSON.parse(delegationCalls[0]?.stdin ?? "{}") as {
        runner: string;
        harness: string;
        sessionId: string;
      };
      assert.equal(openedPayload.runner, "reviewer-casm-run");
      assert.equal(openedPayload.harness, "claude-cli");
      assert.equal(openedPayload.sessionId, "codex-sess-1");
      assert.equal(delegationCalls[1]?.args[0], "close");
      assert.ok(delegationCalls[1]?.args.includes("answer"));

      // Size guard stops oversized documents BEFORE review-request or casm.
      writeFileSync(
        join(fx.wfDir, "big.md"),
        "a".repeat(PROMPT_MAX_BYTES + 1),
        "utf8",
      );
      let preRequestCalls = 0;
      const bigRes = await runCasmReviewer(
        baseArgs(fx, { "--doc": "big.md" }),
        { REVIEWER_CASM_AGENTS_DIR: fx.agentsDir },
        {
          isGitWorkTree: async () => true,
          runWorkflowCli: async () => {
            preRequestCalls += 1;
            return { code: 0, stdout: "{}", stderr: "" };
          },
        },
      );
      assert.equal(bigRes.code, 1);
      assert.match(bigRes.stdout, /reason: bad-arguments: prompt-too-large/);
      assert.equal(preRequestCalls, 0);

      // Bash capture excludes reviewer-casm-run.ts so runner rows never double-count.
      assert.deepEqual(
        captureBashAll(
          `bun ~/.claude/scripts/reviewer-casm-run.ts --agent claude --model sonnet --effort high --reviewer logic-validator --doc plan-3.md --wf-dir ${fx.wfDir} --root ${fx.root}`,
        ),
        [],
      );
    } finally {
      fx.cleanup();
    }
  });

  it("rejects pre-launch invalid inputs (CASM_SELF, cross-harness model, root mismatch, symlink) without spawning", async () => {
    const fx = setupFixture();
    try {
      const subDir = join(fx.root, "sub");
      mkdirSync(subDir, { recursive: true });
      writeFileSync(join(fx.root, "outside.md"), "secret", "utf8");
      symlinkSync(join(fx.root, "outside.md"), join(fx.wfDir, "link.md"));

      const cases: Array<{
        label: string;
        args: string[];
        env?: Record<string, string>;
        isGit?: boolean;
        expectReason: RegExp;
      }> = [
        {
          label: "CASM_SELF",
          args: baseArgs(fx),
          env: { CASM_SELF: "1" },
          expectReason: /bad-arguments: casm-worker/,
        },
        {
          label: "wrong agent",
          args: baseArgs(fx, { "--agent": "opencode" }),
          expectReason: /bad-arguments: agent/,
        },
        {
          label: "cross harness model",
          args: baseArgs(fx, { "--agent": "codex", "--model": "sonnet" }),
          expectReason: /bad-arguments: model/,
        },
        {
          label: "invalid effort",
          args: baseArgs(fx, { "--effort": "turbo" }),
          expectReason: /bad-arguments: effort/,
        },
        {
          label: "symlink doc",
          args: baseArgs(fx, { "--doc": "link.md" }),
          expectReason: /bad-arguments: doc/,
        },
        {
          label: "root subdir mismatch",
          args: baseArgs(fx, { "--root": subDir }),
          expectReason: /bad-arguments: root/,
        },
        {
          label: "non-git root",
          args: baseArgs(fx),
          isGit: false,
          expectReason: /bad-arguments: root-not-git/,
        },
        {
          label: "CLAUDE_PROJECT_DIR mismatch",
          args: baseArgs(fx),
          env: { CLAUDE_PROJECT_DIR: subDir },
          expectReason: /bad-arguments: root/,
        },
      ];

      for (const c of cases) {
        let called = false;
        const out = await runCasmReviewer(
          c.args,
          { REVIEWER_CASM_AGENTS_DIR: fx.agentsDir, ...c.env },
          {
            isGitWorkTree: async () => c.isGit ?? true,
            runWorkflowCli: async () => {
              called = true;
              return { code: 0, stdout: "{}", stderr: "" };
            },
            execCasm: async () => {
              called = true;
              return { code: 0, signal: null, stdout: "{}", stderr: "" };
            },
          },
        );
        assert.equal(out.code, 1, c.label);
        assert.match(out.stdout, c.expectReason, c.label);
        assert.equal(called, false, `${c.label} must not call external CLIs`);
      }
    } finally {
      fx.cleanup();
    }
  });

  it("skips delegation in sessionless callers (Antigravity) while completing review", async () => {
    const fx = setupFixture();
    try {
      const nonce = "b".repeat(32);
      const header = `workflow-review: ${JSON.stringify({
        doc: join(fx.wfDir, "plan-3.md"),
        round: 1,
        reviewer: "logic-validator",
        nonce,
      })}`;
      const stderrLines: string[] = [];
      let delegationCalled = false;

      const out = await runCasmReviewer(
        baseArgs(fx),
        { REVIEWER_CASM_AGENTS_DIR: fx.agentsDir },
        {
          isGitWorkTree: async () => true,
          stderr: (t) => stderrLines.push(t),
          runWorkflowCli: async (_bin, args) => {
            if (args.includes("--seal-nonce")) {
              return { code: 0, stdout: "{}", stderr: "" };
            }
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                via: "casm",
                nonce,
                message_prefix: header,
              }),
            };
          },
          runDelegation: async () => {
            delegationCalled = true;
            return null;
          },
          execCasm: async (opts) => {
            const sha = createHash("sha256")
              .update(Buffer.from(opts.prompt, "utf8"))
              .digest("hex");
            return {
              code: 0,
              signal: null,
              stderr: "",
              stdout: JSON.stringify({
                schemaVersion: 1,
                handle: "claude:22222222-2222-4222-8222-222222222222",
                cwd: fx.root,
                status: "done",
                mode: "read-only",
                board: { access: "none" },
                turns: [
                  {
                    status: "done",
                    startedAt: "2026-11-30T08:00:00.000Z",
                    promptFirstLine: header,
                    promptSha256: sha,
                  },
                ],
                result: "verdict: pass",
              }),
            };
          },
        },
      );

      assert.equal(out.code, 0, out.stdout);
      assert.equal(delegationCalled, false);
      assert.ok(
        stderrLines.some((l) => l.includes("delegation: no session id")),
      );
      assert.doesNotMatch(out.stdout, /^delegation:/m);
    } finally {
      fx.cleanup();
    }
  });

  it("detects outdated casm, mismatched casm output fields, and conflicting verdicts", async () => {
    const fx = setupFixture();
    try {
      const nonce = "c".repeat(32);
      const header = `workflow-review: ${JSON.stringify({
        doc: join(fx.wfDir, "plan-3.md"),
        round: 1,
        reviewer: "logic-validator",
        nonce,
      })}`;

      const variants: Array<{
        label: string;
        casmResult: (prompt: string) => {
          code: number;
          stdout: string;
        };
        expectReason: RegExp;
      }> = [
        {
          label: "outdated exit 2 non-json",
          casmResult: () => ({ code: 2, stdout: "not json" }),
          expectReason: /chezmoi apply --refresh-externals/,
        },
        {
          label: "missing schemaVersion",
          casmResult: () => ({
            code: 0,
            stdout: JSON.stringify({ status: "done", result: "verdict: pass" }),
          }),
          expectReason: /chezmoi apply --refresh-externals/,
        },
        {
          label: "mismatched cwd",
          casmResult: (prompt) => ({
            code: 0,
            stdout: JSON.stringify({
              schemaVersion: 1,
              handle: "claude:1",
              cwd: "/tmp",
              status: "done",
              mode: "read-only",
              board: { access: "none" },
              turns: [
                {
                  promptFirstLine: header,
                  promptSha256: createHash("sha256")
                    .update(Buffer.from(prompt, "utf8"))
                    .digest("hex"),
                },
              ],
              result: "verdict: pass",
            }),
          }),
          expectReason: /casm-output-mismatch: cwd/,
        },
        {
          label: "mismatched promptSha256",
          casmResult: () => ({
            code: 0,
            stdout: JSON.stringify({
              schemaVersion: 1,
              handle: "claude:1",
              cwd: fx.root,
              status: "done",
              mode: "read-only",
              board: { access: "none" },
              turns: [
                {
                  promptFirstLine: header,
                  promptSha256: "f".repeat(64),
                },
              ],
              result: "verdict: pass",
            }),
          }),
          expectReason: /casm-output-mismatch: promptSha256/,
        },
        {
          label: "multiple conflicting verdicts",
          casmResult: (prompt) => ({
            code: 0,
            stdout: JSON.stringify({
              schemaVersion: 1,
              handle: "claude:1",
              cwd: fx.root,
              status: "done",
              mode: "read-only",
              board: { access: "none" },
              turns: [
                {
                  promptFirstLine: header,
                  promptSha256: createHash("sha256")
                    .update(Buffer.from(prompt, "utf8"))
                    .digest("hex"),
                },
              ],
              result: "verdict: needs-work\nverdict: pass",
            }),
          }),
          expectReason: /reason: multiple-verdicts/,
        },
      ];

      for (const v of variants) {
        const closedReasons: string[] = [];
        const out = await runCasmReviewer(
          baseArgs(fx),
          {
            CLAUDE_CODE_SESSION_ID: "sess-v",
            REVIEWER_CASM_AGENTS_DIR: fx.agentsDir,
          },
          {
            isGitWorkTree: async () => true,
            runWorkflowCli: async (_bin, args) => {
              if (args.includes("--seal-nonce")) {
                return { code: 0, stdout: "{}", stderr: "" };
              }
              return {
                code: 0,
                stderr: "",
                stdout: JSON.stringify({
                  via: "casm",
                  nonce,
                  message_prefix: header,
                }),
              };
            },
            runDelegation: async (args) => {
              if (args[0] === "open")
                return "d-aaaaaaaaaaaa claude-cli sonnet high\n";
              const idx = args.indexOf("--reason");
              closedReasons.push(args[idx + 1] ?? "");
              return "";
            },
            execCasm: async (opts) => {
              const r = v.casmResult(opts.prompt);
              return {
                code: r.code,
                signal: null,
                stdout: r.stdout,
                stderr: "",
              };
            },
          },
        );
        assert.equal(out.code, 1, v.label);
        assert.match(out.stdout, v.expectReason, v.label);
        assert.deepEqual(closedReasons, ["error"], v.label);
      }
    } finally {
      fx.cleanup();
    }
  });

  it("accepts ADR-0092 shared-tmp symlinks while rejecting arbitrary redirects, sessions root itself, and sessions-evil prefix", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "rev-casm-shared-")));
    const prevXdgState = process.env.XDG_STATE_HOME;
    try {
      const stateHome = join(base, "xdg-state");
      mkdirSync(stateHome, { recursive: true, mode: 0o700 });
      process.env.XDG_STATE_HOME = stateHome;

      const repo = join(base, "repo");
      mkdirSync(join(repo, ".git"), { recursive: true });
      const paths = sharedTmpPaths(repo);
      assert.ok(paths);
      mkdirSync(dirname(paths.store), { recursive: true, mode: 0o700 });
      chmodSync(dirname(paths.store), 0o700);
      mkdirSync(paths.store, { recursive: true, mode: 0o700 });
      chmodSync(paths.store, 0o700);
      symlinkSync(paths.store, join(repo, ".tmp"));

      const wfDir = join(repo, ".tmp", "sessions", "01234567");
      mkdirSync(wfDir, { recursive: true });
      writeFileSync(join(wfDir, "plan-4.md"), "# Plan 4\n", "utf8");

      const agentsDir = join(base, "agents");
      mkdirSync(agentsDir, { recursive: true });
      writeFileSync(
        join(agentsDir, "logic-validator.md"),
        "---\nname: logic-validator\n---\n\nReview carefully.\n",
        "utf8",
      );

      const nonce = "c".repeat(32);
      const header = `workflow-review: ${JSON.stringify({
        doc: join(wfDir, "plan-4.md"),
        round: 1,
        reviewer: "logic-validator",
        nonce,
      })}`;
      const okRes = await runCasmReviewer(
        [
          "--agent",
          "claude",
          "--model",
          "sonnet",
          "--effort",
          "high",
          "--reviewer",
          "logic-validator",
          "--doc",
          "plan-4.md",
          "--wf-dir",
          wfDir,
          "--root",
          repo,
        ],
        { REVIEWER_CASM_AGENTS_DIR: agentsDir },
        {
          isGitWorkTree: async () => true,
          runWorkflowCli: async (_bin, args) => {
            if (args.includes("--seal-nonce")) {
              return { code: 0, stdout: "{}", stderr: "" };
            }
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify({
                via: "casm",
                nonce,
                message_prefix: header,
              }),
            };
          },
          execCasm: async (opts) => {
            const sha = createHash("sha256")
              .update(Buffer.from(opts.prompt, "utf8"))
              .digest("hex");
            return {
              code: 0,
              signal: null,
              stderr: "",
              stdout: JSON.stringify({
                schemaVersion: 1,
                handle: "claude:33333333-3333-4333-8333-333333333333",
                cwd: repo,
                status: "done",
                mode: "read-only",
                board: { access: "none" },
                turns: [
                  {
                    status: "done",
                    startedAt: "2026-11-30T14:00:00.000Z",
                    promptFirstLine: header,
                    promptSha256: sha,
                  },
                ],
                result: "verdict: pass",
              }),
            };
          },
        },
      );
      assert.equal(okRes.code, 0, okRes.stdout);

      // 1. Bare .tmp/sessions root itself is refused.
      // 2. .tmp/sessions-evil prefix dir is refused.
      // 3. Arbitrary outside .tmp symlink is refused.
      const evilRepo = join(base, "evil-repo");
      const evilTarget = join(base, "arbitrary-outside");
      mkdirSync(join(evilRepo, ".git"), { recursive: true });
      mkdirSync(join(evilTarget, "sessions", "01234567"), { recursive: true });
      writeFileSync(
        join(evilTarget, "sessions", "01234567", "plan-4.md"),
        "# Plan 4\n",
        "utf8",
      );
      symlinkSync(evilTarget, join(evilRepo, ".tmp"));

      const sessionsEvilWf = join(repo, ".tmp", "sessions-evil", "01234567");
      mkdirSync(sessionsEvilWf, { recursive: true });
      writeFileSync(join(sessionsEvilWf, "plan-4.md"), "# Plan 4\n", "utf8");
      writeFileSync(
        join(repo, ".tmp", "sessions", "plan-4.md"),
        "# Plan 4\n",
        "utf8",
      );

      for (const [label, targetRoot, targetWf] of [
        ["sessions root", repo, join(repo, ".tmp", "sessions")],
        ["sessions-evil", repo, sessionsEvilWf],
        [
          "arbitrary tmp symlink",
          evilRepo,
          join(evilRepo, ".tmp", "sessions", "01234567"),
        ],
      ]) {
        const denied = await runCasmReviewer(
          [
            "--agent",
            "claude",
            "--model",
            "sonnet",
            "--effort",
            "high",
            "--reviewer",
            "logic-validator",
            "--doc",
            "plan-4.md",
            "--wf-dir",
            targetWf,
            "--root",
            targetRoot,
          ],
          { REVIEWER_CASM_AGENTS_DIR: agentsDir },
          {
            isGitWorkTree: async () => true,
            runWorkflowCli: async () => {
              throw new Error(`must not run workflow-cli for ${label}`);
            },
            execCasm: async () => {
              throw new Error(`must not run casm for ${label}`);
            },
          },
        );
        assert.equal(denied.code, 1, label);
        assert.match(denied.stdout, /bad-arguments: root/, label);
      }
    } finally {
      if (prevXdgState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prevXdgState;
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("reviewer-casm-run: agy agent", () => {
  const agyEnvNames = [
    "ANTIGRAVITY_AGENT",
    "ANTIGRAVITY_CONVERSATION_ID",
    "ANTIGRAVITY_TRAJECTORY_ID",
    "ANTIGRAVITY_APP_DATA_DIR",
    "ANTIGRAVITY_PROJECT_ID",
    "ANTIGRAVITY_SOURCE_METADATA",
    "ANTIGRAVITY_LS_ADDRESS",
    "ANTIGRAVITY_LS_CSRF_TOKEN",
    "ANTIGRAVITY_CLI_VERSION",
    "ANTIGRAVITY_EXTRA",
  ];

  async function runAgy(
    fx: ReturnType<typeof setupFixture>,
    overrides: Record<string, string>,
    casm: { code: number; stdout?: string },
  ) {
    const nonce = "a".repeat(32);
    const header = `workflow-review: ${JSON.stringify({ doc: join(fx.wfDir, "plan-3.md"), round: 1, reviewer: "logic-validator", nonce })}`;
    const delegation: string[][] = [];
    const spawned: string[][] = [];
    const env: Record<string, string> = {
      CODEX_THREAD_ID: "sess-agy",
      REVIEWER_CASM_AGENTS_DIR: fx.agentsDir,
    };
    for (const name of agyEnvNames) env[name] = "v";
    delete env.ANTIGRAVITY_CONVERSATION_ID; // keep CODEX_THREAD_ID as the session
    const result = await runCasmReviewer(
      baseArgs(fx, {
        "--agent": "agy",
        "--model": "gemini-4-carbon-low",
        ...overrides,
      }),
      env,
      {
        isGitWorkTree: async () => true,
        runWorkflowCli: async (_bin, args) => ({
          code: 0,
          stderr: "",
          stdout: JSON.stringify(
            args.includes("--seal-nonce")
              ? { via: "casm", sealed: true }
              : { via: "casm", nonce, message_prefix: header },
          ),
        }),
        runDelegation: async (args) => {
          delegation.push(args);
          return args[0] === "open"
            ? "d-0123456789ab agy-cli gemini-4-carbon-low high\n"
            : "";
        },
        execCasm: async (opts) => {
          spawned.push(opts.args);
          for (const name of agyEnvNames)
            assert.equal(opts.env[name], undefined, name);
          return {
            code: casm.code,
            signal: null,
            stderr: "agy failed\n",
            stdout:
              casm.stdout ??
              JSON.stringify({
                schemaVersion: 1,
                handle: "agy:1",
                cwd: fx.root,
                status: "done",
                mode: "read-only",
                board: { access: "none" },
                turns: [
                  {
                    status: "done",
                    startedAt: "2026-11-30T08:00:00.000Z",
                    promptFirstLine: header,
                    promptSha256: createHash("sha256")
                      .update(opts.prompt)
                      .digest("hex"),
                  },
                ],
                result: "verdict: pass",
              }),
          };
        },
      },
    );
    return { result, delegation, spawned };
  }

  it("runs casm spawn agy, opens the ledger as agy-cli, and drops every ANTIGRAVITY_* variable", async () => {
    const fx = setupFixture();
    try {
      const { result, delegation, spawned } = await runAgy(fx, {}, { code: 0 });
      assert.equal(result.code, 0, result.stdout);
      assert.equal(spawned[0]?.[1], "agy");
      assert.equal(delegation[0]?.[0], "open");
      assert.equal(delegation[1]?.[0], "close");
    } finally {
      fx.cleanup();
    }
  });

  it("opens with harness agy-cli", async () => {
    const fx = setupFixture();
    try {
      const stdins: string[] = [];
      const nonce = "b".repeat(32);
      const header = `workflow-review: ${JSON.stringify({ doc: join(fx.wfDir, "plan-3.md"), round: 1, reviewer: "logic-validator", nonce })}`;
      await runCasmReviewer(
        baseArgs(fx, { "--agent": "agy", "--model": "claude-opus-5-5-low" }),
        { CODEX_THREAD_ID: "s", REVIEWER_CASM_AGENTS_DIR: fx.agentsDir },
        {
          isGitWorkTree: async () => true,
          runWorkflowCli: async (_b, args) => ({
            code: 0,
            stderr: "",
            stdout: JSON.stringify(
              args.includes("--seal-nonce")
                ? { via: "casm", sealed: true }
                : { via: "casm", nonce, message_prefix: header },
            ),
          }),
          runDelegation: async (_args, _e, _s, stdin) => {
            if (stdin !== undefined) stdins.push(stdin);
            return "d-0123456789ab agy-cli claude-opus-5-5-low high\n";
          },
          execCasm: async () => ({
            code: 1,
            signal: null,
            stdout: "",
            stderr: "",
          }),
        },
      );
      const opened = JSON.parse(stdins[0] ?? "{}");
      assert.equal(opened.harness, "agy-cli");
      assert.equal(opened.model, "claude-opus-5-5-low");
      assert.equal(opened.effort, "high");
    } finally {
      fx.cleanup();
    }
  });

  it("rejects models outside the agy shape and still requires --effort", async () => {
    const fx = setupFixture();
    try {
      for (const model of ["gpt-6-luna", "sonnet", "Gemini-4"]) {
        const { result, spawned } = await runAgy(
          fx,
          { "--model": model },
          { code: 0 },
        );
        assert.equal(result.code, 1, model);
        assert.match(result.stdout, /bad-arguments: model/);
        assert.equal(spawned.length, 0);
      }
      const args = baseArgs(fx, {
        "--agent": "agy",
        "--model": "gemini-4-carbon-low",
      });
      const i = args.indexOf("--effort");
      args.splice(i, 2);
      let spawnedCount = 0;
      const r = await runCasmReviewer(
        args,
        { REVIEWER_CASM_AGENTS_DIR: fx.agentsDir },
        {
          isGitWorkTree: async () => true,
          execCasm: async () => {
            spawnedCount += 1;
            return { code: 0, signal: null, stdout: "", stderr: "" };
          },
        },
      );
      assert.notEqual(r.code, 0);
      assert.equal(spawnedCount, 0);
    } finally {
      fx.cleanup();
    }
  });

  it("closes the ledger with --reason error when casm exits non-zero", async () => {
    const fx = setupFixture();
    try {
      const { result, delegation } = await runAgy(
        fx,
        {},
        { code: 1, stdout: "" },
      );
      assert.equal(result.code, 1, result.stdout);
      const close = delegation.find((a) => a[0] === "close");
      assert.ok(close);
      assert.equal(close[close.indexOf("--reason") + 1], "error");
    } finally {
      fx.cleanup();
    }
  });

  it("exports the ANTIGRAVITY_ drop prefix and an agy pattern", () => {
    assert.deepEqual(
      [...CASM_ENV_DROP_PREFIXES],
      ["REVIEWER_", "ANTIGRAVITY_"],
    );
    assert.ok(AGENT_MODEL_PATTERNS.agy.test("gemini-4-carbon-low"));
  });
});
