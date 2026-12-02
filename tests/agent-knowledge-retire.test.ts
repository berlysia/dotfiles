import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import type { CallerFacts } from "../home/dot_local/share/agent-knowledge/core/caller.ts";
import { parseFrontmatter } from "../home/dot_local/share/agent-knowledge/core/frontmatter.ts";
import {
  KnowledgeError,
  type RunGit,
} from "../home/dot_local/share/agent-knowledge/core/types.ts";
import {
  retireNote,
  writeNote,
} from "../home/dot_local/share/agent-knowledge/storage/vault-mutations.ts";
import { initVault } from "../home/dot_local/share/agent-knowledge/storage/vault-scan.ts";

const HUMAN_CLI: CallerFacts = {
  channel: "cli",
  stdinIsTty: true,
  stdoutIsTty: true,
  envNames: ["HOME", "PATH"],
  processChain: {
    ok: true,
    entries: [
      { pid: 200, comm: "node", ppid: 50 },
      { pid: 50, comm: "zsh", ppid: 1 },
      { pid: 1, comm: "systemd", ppid: 0 },
    ],
    pid1Comm: "systemd",
  },
  platform: "linux",
};

function makeFakeGit(vaultDir: string): {
  runGit: RunGit;
  commits: string[];
} {
  let seq = 0;
  const commits: string[] = [];
  const runGit: RunGit = (args) => {
    if (args[0] === "init") {
      mkdirSync(join(vaultDir, ".git"), { recursive: true });
      return { ok: true, stdout: "" };
    }
    const workTreeIdx = args.indexOf("--work-tree");
    const sub = workTreeIdx !== -1 ? args.slice(workTreeIdx + 2) : args;
    if (sub[0] === "rev-parse") {
      if (commits.length === 0) return { ok: false, status: 128 };
      return { ok: true, stdout: commits[commits.length - 1] ?? "" };
    }
    if (sub[0] === "status") {
      return { ok: true, stdout: commits.length === 0 ? "?? AGENTS.md" : "" };
    }
    if (sub[0] === "add") return { ok: true, stdout: "" };
    if (sub[0] === "mv") {
      const dd = sub.indexOf("--");
      const from = sub[dd + 1] ?? "";
      const to = sub[dd + 2] ?? "";
      const toAbs = join(vaultDir, to);
      mkdirSync(dirname(toAbs), { recursive: true });
      renameSync(join(vaultDir, from), toAbs);
      return { ok: true, stdout: "" };
    }
    if (sub.includes("commit")) {
      const sha = (++seq).toString(16).padStart(40, "b");
      commits.push(sha);
      return { ok: true, stdout: "" };
    }
    return { ok: false, status: 1 };
  };
  return { runGit, commits };
}

test("contract AK-5: retire requires human tty, archives note without replacement, and excludes it from search", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-retire-")));
  try {
    const vault = join(root, "knowledge");
    const { runGit, commits } = makeFakeGit(vault);
    initVault(vault, runGit);

    await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "legacy-runbook",
      title: "Legacy Runbook",
      scope: "group:core",
      category: "runbook",
      body: "Old steps.\n",
      extraScalars: [["maintained_by", "platform"]],
      caller: HUMAN_CLI,
      now: new Date("2026-12-01T00:00:00Z"),
      runGit,
    });

    // Reject non-human / MCP / non-TTY / agent ancestor / sandbox PID 1
    for (const badCaller of [
      { ...HUMAN_CLI, channel: "mcp" as const },
      { ...HUMAN_CLI, envNames: ["CLAUDECODE"] },
      { ...HUMAN_CLI, stdoutIsTty: false },
      {
        ...HUMAN_CLI,
        processChain: {
          ok: true as const,
          entries: [
            { pid: 200, comm: "node", ppid: 90 },
            { pid: 90, comm: "claude", ppid: 1 },
            { pid: 1, comm: "systemd", ppid: 0 },
          ],
          pid1Comm: "systemd",
        },
      },
      {
        ...HUMAN_CLI,
        processChain: {
          ok: true as const,
          entries: [
            { pid: 200, comm: "node", ppid: 1 },
            { pid: 1, comm: "bwrap", ppid: 0 },
          ],
          pid1Comm: "bwrap",
        },
      },
    ]) {
      await assert.rejects(
        () =>
          retireNote({
            vaultDir: vault,
            id: "legacy-runbook",
            reason: "Deprecated service",
            caller: badCaller,
            runGit,
          }),
        (err) => err instanceof KnowledgeError && err.exitCode === 2,
      );
    }

    let syncCalledWithVault = false;
    let lockHeld = false;
    const commitCountBefore = commits.length;
    const retired = await retireNote({
      vaultDir: vault,
      id: "legacy-runbook",
      reason: "仕様廃止",
      caller: HUMAN_CLI,
      now: new Date("2026-12-02T00:00:00Z"),
      runGit,
      indexSync: async (vaultPath) => {
        syncCalledWithVault = vaultPath === vault;
        lockHeld = existsSync(join(vault, ".git", "knowledge.lock"));
        return { ok: false, error: "index unavailable" };
      },
    });

    assert.equal(syncCalledWithVault, true);
    assert.equal(lockHeld, true);
    assert.equal(existsSync(join(vault, ".git", "knowledge.lock")), false);
    assert.equal(retired.committed, true);
    assert.equal(retired.indexUpdated, false);
    assert.equal(retired.indexError, "index unavailable");
    assert.equal(
      retired.archivedRelPath,
      "99_archive/groups/core/runbooks/legacy-runbook.md",
    );
    assert.equal(commits.length, commitCountBefore + 1);
    assert.equal(
      existsSync(join(vault, "groups/core/runbooks/legacy-runbook.md")),
      false,
    );

    const parsed = parseFrontmatter(
      readFileSync(join(vault, retired.archivedRelPath ?? ""), "utf8"),
    );
    assert.equal(parsed.frontmatter.status, "retired");
    assert.equal(parsed.frontmatter.retired_reason, "仕様廃止");
    assert.equal(parsed.frontmatter.superseded_by, undefined);
    assert.deepEqual(parsed.frontmatter.extraScalars, [
      ["maintained_by", "platform"],
    ]);

    // Re-running retire is rejected idempotently without adding another commit
    await assert.rejects(
      () =>
        retireNote({
          vaultDir: vault,
          id: "legacy-runbook",
          reason: "Duplicate attempt",
          caller: HUMAN_CLI,
          runGit,
        }),
      (err) => err instanceof KnowledgeError && err.code === "already-archived",
    );
    assert.equal(commits.length, commitCountBefore + 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
