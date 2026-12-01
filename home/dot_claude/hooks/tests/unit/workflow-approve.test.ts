import { strict as assert } from "node:assert";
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
import { afterEach, describe, it } from "node:test";
import {
  APPROVAL_BLOCKED_AI_ENV_VARS,
  inspectCallerProcess,
  runWorkflowApprove,
  type ProcEntry,
} from "../../cli/workflow-approve.ts";
import {
  APPROVALS_LOG,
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

const APPROVE_CLI = join(import.meta.dirname, "../../cli/workflow-approve.ts");
const NOW = new Date("2026-12-01T00:00:00.000Z");

describe("workflow-approve process inspection", () => {
  const procTableReader =
    (table: Record<number, ProcEntry>) =>
    (pid: number): ProcEntry | null =>
      table[pid] ?? null;

  it("allows clean human terminal lineage ending at systemd PID 1", () => {
    const res = inspectCallerProcess({
      pid: 300,
      platform: "linux",
      readProc: procTableReader({
        300: { comm: "bun", ppid: 200 },
        200: { comm: "zsh", ppid: 100 },
        100: { comm: "tmux: server", ppid: 1 },
        1: { comm: "systemd", ppid: 0 },
      }),
    });
    assert.deepEqual(res, { ok: true });
  });

  it("rejects sandbox PID 1 names even when parent hits ppid=0 earlier in a PID namespace", () => {
    for (const initName of ["exe", "bwrap", "sandbox"]) {
      const res = inspectCallerProcess({
        pid: 50,
        platform: "linux",
        readProc: procTableReader({
          50: { comm: "bun", ppid: 40 },
          40: { comm: "bash", ppid: 0 },
          1: { comm: initName, ppid: 0 },
        }),
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.reason, "sandbox-pid1");
      }
    }
  });

  it("rejects agent ancestor process names including antigravity prefixed binaries", () => {
    for (const comm of [
      "agy",
      "antigravity",
      "antigravity-language-server",
      "claude",
      "codex",
      "casm",
      "opencode",
    ]) {
      const res = inspectCallerProcess({
        pid: 300,
        platform: "linux",
        readProc: procTableReader({
          300: { comm: "bun", ppid: 200 },
          200: { comm: "bash", ppid: 150 },
          150: { comm, ppid: 1 },
          1: { comm: "systemd", ppid: 0 },
        }),
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.reason, "agent-ancestor");
      }
    }
  });

  it("fails closed on unreadable /proc entries or pid cycles", () => {
    const unreadable = inspectCallerProcess({
      pid: 300,
      platform: "linux",
      readProc: procTableReader({ 300: { comm: "bun", ppid: 200 } }),
    });
    assert.equal(unreadable.ok, false);
    if (!unreadable.ok) {
      assert.equal(unreadable.reason, "process-inspect-failed");
    }

    const cycle = inspectCallerProcess({
      pid: 300,
      platform: "linux",
      readProc: procTableReader({
        300: { comm: "bun", ppid: 200 },
        200: { comm: "zsh", ppid: 300 },
      }),
    });
    assert.equal(cycle.ok, false);
    if (!cycle.ok) {
      assert.equal(cycle.reason, "process-inspect-failed");
    }
  });
});

describe("workflow-approve CLI", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const d = dirs.pop();
      if (d) rmSync(d, { recursive: true, force: true });
    }
  });

  function setupRepo(options?: {
    withSpec?: boolean;
    twoCandidates?: boolean;
  }) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-approve-")));
    dirs.push(root);
    const wfRel = ".tmp/sessions/abcd1234";
    const wf = join(root, wfRel);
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
    return { root, wf, wfRel };
  }

  function cleanHumanDeps(
    root: string,
    overrides?: Partial<Parameters<typeof runWorkflowApprove>[1]>,
  ) {
    return {
      cwd: root,
      env: { HOME: root, PATH: process.env.PATH },
      now: NOW,
      isTty: true,
      inspectCallerProcess: () => ({ ok: true as const }),
      confirmOnTty: (_summary: string, token: string) => ({
        confirmed: token.length === 4,
      }),
      ...overrides,
    };
  }

  it("contract DW-27: workflow-approve records via=terminal approval with hash confirmation and spec.md delegation", () => {
    const { root, wf, wfRel } = setupRepo({ withSpec: true });
    let capturedSummary = "";
    let capturedToken = "";

    const r = runWorkflowApprove(
      ["spec.md", "--wf-dir", wfRel, "--delegate"],
      cleanHumanDeps(root, {
        confirmOnTty: (summary, token) => {
          capturedSummary = summary;
          capturedToken = token;
          return { confirmed: true };
        },
      }),
    );
    assert.equal(r.exitCode, 0, r.stderr);
    assert.match(capturedSummary, /spec\.md/);
    assert.match(capturedSummary, /Delegation: plans-in-scope/);
    assert.equal(capturedToken.length, 4);
    assert.match(r.stdout, /approval via: spec\.md via=terminal/);
    assert.match(
      readFileSync(join(wf, "spec.md"), "utf8"),
      /Approval Status: approved/,
    );

    const latest = readLatestApprovals(wf).latest.get("spec.md");
    assert.ok(latest);
    assert.equal(latest.via, "terminal");
    assert.equal(latest.delegate, "plans-in-scope");
    assert.ok(latest.hash.startsWith(capturedToken));

    // --hash prefix match passes on plan.md; mismatch is refused cleanly
    const single = setupRepo({ withSpec: false });
    const firstAsk = runWorkflowApprove(
      ["plan.md", "--wf-dir", single.wfRel, "--hash", "000000000000"],
      cleanHumanDeps(single.root),
    );
    assert.equal(firstAsk.exitCode, 1);
    assert.match(firstAsk.stderr, /hash mismatch/);
    const currentHash = firstAsk.stderr.match(/current=([0-9a-f]{12})/)?.[1];
    assert.ok(currentHash);

    const exact = runWorkflowApprove(
      ["plan.md", "--wf-dir", single.wfRel, "--hash", currentHash],
      cleanHumanDeps(single.root),
    );
    assert.equal(exact.exitCode, 0, exact.stderr);
    assert.equal(
      readLatestApprovals(single.wf).latest.get("plan.md")?.via,
      "terminal",
    );
  });

  it("contract DW-27: workflow-approve refuses CASM_SELF, AI env vars, sandbox PID 1, agent ancestors, non-TTY, and unsafe flags", () => {
    const { root, wf, wfRel } = setupRepo({
      withSpec: true,
      twoCandidates: true,
    });

    for (const envKey of APPROVAL_BLOCKED_AI_ENV_VARS) {
      const blocked = runWorkflowApprove(
        ["spec.md", "--wf-dir", wfRel],
        cleanHumanDeps(root, { env: { [envKey]: "1" } }),
      );
      assert.equal(blocked.exitCode, 1, envKey);
      assert.match(blocked.stderr, /refused/);
    }

    const sandboxed = runWorkflowApprove(
      ["spec.md", "--wf-dir", wfRel],
      cleanHumanDeps(root, {
        inspectCallerProcess: () => ({
          ok: false,
          reason: "sandbox-pid1",
          detail: "exe",
        }),
      }),
    );
    assert.equal(sandboxed.exitCode, 1);
    assert.match(sandboxed.stderr, /sandbox-pid1/);

    const agentParent = runWorkflowApprove(
      ["spec.md", "--wf-dir", wfRel],
      cleanHumanDeps(root, {
        inspectCallerProcess: () => ({
          ok: false,
          reason: "agent-ancestor",
          detail: "claude",
        }),
      }),
    );
    assert.equal(agentParent.exitCode, 1);
    assert.match(agentParent.stderr, /agent-ancestor/);

    const nonTty = runWorkflowApprove(
      ["spec.md", "--wf-dir", wfRel],
      cleanHumanDeps(root, { isTty: false }),
    );
    assert.equal(nonTty.exitCode, 1);
    assert.match(nonTty.stderr, /TTY is required/);

    for (const badFlag of ["--yes", "--force", "-y"]) {
      const flagRes = runWorkflowApprove(
        ["spec.md", "--wf-dir", wfRel, badFlag],
        cleanHumanDeps(root),
      );
      assert.equal(flagRes.exitCode, 1, badFlag);
      assert.match(flagRes.stderr, /unknown or disallowed flag/);
    }

    const ambiguous = runWorkflowApprove(
      ["--wf-dir", wfRel],
      cleanHumanDeps(root),
    );
    assert.equal(ambiguous.exitCode, 1);
    assert.match(ambiguous.stderr, /multiple documents are waiting/);

    assert.equal(
      readFileSync(join(wf, "spec.md"), "utf8").includes(
        "Approval Status: approved",
      ),
      false,
    );
  });

  it("contract DW-27: workflow-approve aborts TOCTOU modifications and cancellations without recording", () => {
    const cancelRepo = setupRepo({ withSpec: false });
    const cancelled = runWorkflowApprove(
      ["plan.md", "--wf-dir", cancelRepo.wfRel],
      cleanHumanDeps(cancelRepo.root, {
        confirmOnTty: () => ({ confirmed: false }),
      }),
    );
    assert.equal(cancelled.exitCode, 1);
    assert.match(cancelled.stderr, /cancelled/);
    assert.equal(readLatestApprovals(cancelRepo.wf).latest.size, 0);

    // Mutate document while interactive prompt is open -> TOCTOU aborts before writing approvals.log
    const toctouDocRepo = setupRepo({ withSpec: false });
    const docBefore = readFileSync(join(toctouDocRepo.wf, "plan.md"), "utf8");
    const docMutated = runWorkflowApprove(
      ["plan.md", "--wf-dir", toctouDocRepo.wfRel],
      cleanHumanDeps(toctouDocRepo.root, {
        confirmOnTty: () => {
          writeFileSync(
            join(toctouDocRepo.wf, "plan.md"),
            `${docBefore}\n## Tampered During Prompt\n`,
          );
          return { confirmed: true };
        },
      }),
    );
    assert.equal(docMutated.exitCode, 1);
    assert.match(docMutated.stderr, /aborted: plan\.md changed/);
    assert.equal(readLatestApprovals(toctouDocRepo.wf).latest.size, 0);

    // Mutate ## Scope while --delegate confirmation is open
    const toctouScopeRepo = setupRepo({ withSpec: true });
    const scopeBefore = readFileSync(
      join(toctouScopeRepo.wf, "spec.md"),
      "utf8",
    );
    const scopeMutated = runWorkflowApprove(
      ["spec.md", "--wf-dir", toctouScopeRepo.wfRel, "--delegate"],
      cleanHumanDeps(toctouScopeRepo.root, {
        confirmOnTty: () => {
          writeFileSync(
            join(toctouScopeRepo.wf, "spec.md"),
            scopeBefore.replace("home/a.ts", "home/b.ts"),
          );
          return { confirmed: true };
        },
      }),
    );
    assert.equal(scopeMutated.exitCode, 1);
    assert.match(scopeMutated.stderr, /aborted/);
    assert.equal(
      readLatestApprovals(toctouScopeRepo.wf).latest.has("spec.md"),
      false,
    );
  });

  it("spawns the CLI entrypoint for --help and real-process CASM_SELF / ANTIGRAVITY_AGENT refusal", () => {
    const help = spawnSync("bun", ["run", APPROVE_CLI, "--help"], {
      encoding: "utf8",
      env: { ...process.env, HOME: tmpdir() },
    });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /usage: workflow-approve/);
    assert.match(help.stdout, /via=terminal/);

    const { root, wfRel } = setupRepo({ withSpec: false });
    const casmRefused = spawnSync(
      "bun",
      ["run", APPROVE_CLI, "plan.md", "--wf-dir", wfRel],
      {
        cwd: root,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: root, CASM_SELF: "worker-1" },
      },
    );
    assert.equal(casmRefused.status, 1);
    assert.match(casmRefused.stderr, /CASM_SELF/);

    const agyRefused = spawnSync(
      "bun",
      ["run", APPROVE_CLI, "plan.md", "--wf-dir", wfRel],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: root,
          ANTIGRAVITY_AGENT: "1",
        },
      },
    );
    assert.equal(agyRefused.status, 1);
    assert.match(agyRefused.stderr, /ANTIGRAVITY_AGENT/);
    assert.equal(readLatestApprovals(join(root, wfRel)).latest.size, 0);
    assert.equal(APPROVALS_LOG, "approvals.log");
  });
});
