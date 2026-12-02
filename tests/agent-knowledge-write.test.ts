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
import { writeNote } from "../home/dot_local/share/agent-knowledge/storage/vault-mutations.ts";
import { initVault } from "../home/dot_local/share/agent-knowledge/storage/vault-scan.ts";

const HUMAN_CLI: CallerFacts = {
  channel: "cli",
  stdinIsTty: true,
  stdoutIsTty: true,
  envNames: ["HOME", "PATH"],
  processChain: {
    ok: true,
    entries: [
      { pid: 100, comm: "node", ppid: 50 },
      { pid: 50, comm: "zsh", ppid: 1 },
      { pid: 1, comm: "systemd", ppid: 0 },
    ],
    pid1Comm: "systemd",
  },
  platform: "linux",
};

const MCP_CALLER: CallerFacts = {
  channel: "mcp",
  stdinIsTty: false,
  stdoutIsTty: false,
  envNames: [],
  processChain: { ok: false, reason: "n/a" },
  platform: "linux",
};

function makeFakeVaultGit(vaultDir: string): {
  runGit: RunGit;
  commits: string[];
} {
  let seq = 0;
  const commits: string[] = [];
  const nextSha = () => (++seq).toString(16).padStart(40, "a");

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
    if (sub[0] === "add") {
      return { ok: true, stdout: "" };
    }
    if (sub[0] === "mv") {
      const dd = sub.indexOf("--");
      const from = sub[dd + 1] ?? "";
      const to = sub[dd + 2] ?? "";
      const toAbs = join(vaultDir, to);
      mkdirSync(dirname(toAbs), { recursive: true });
      renameSync(join(vaultDir, from), toAbs);
      return { ok: true, stdout: "" };
    }
    const commitIdx = sub.indexOf("commit");
    if (commitIdx !== -1) {
      const sha = nextSha();
      commits.push(sha);
      return { ok: true, stdout: "" };
    }
    return { ok: false, status: 1 };
  };
  return { runGit, commits };
}

test("contract AK-4: write supports create/update/supersedes with partial index error reporting and blocks global agent writes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-write-")));
  try {
    const vault = join(root, "knowledge");
    const { runGit, commits } = makeFakeVaultGit(vault);
    initVault(vault, runGit);

    // 1. MCP write to global/ blocked unconditionally
    await assert.rejects(
      () =>
        writeNote({
          vaultDir: vault,
          mode: "create",
          id: "global-rule",
          title: "Global Rule",
          scope: "global",
          category: "domain",
          body: "Blocked over MCP.\n",
          caller: MCP_CALLER,
          runGit,
        }),
      (err) => err instanceof KnowledgeError && err.code === "mcp-forbidden",
    );

    // CLI agent triggers (ANTIGRAVITY_AGENT, non-TTY, sandbox pid 1, agent ancestor) blocked for global/
    for (const badFacts of [
      { ...HUMAN_CLI, envNames: ["ANTIGRAVITY_AGENT"] },
      { ...HUMAN_CLI, stdinIsTty: false },
      {
        ...HUMAN_CLI,
        processChain: {
          ok: true as const,
          entries: [
            { pid: 100, comm: "node", ppid: 1 },
            { pid: 1, comm: "exe", ppid: 0 },
          ],
          pid1Comm: "exe",
        },
      },
      {
        ...HUMAN_CLI,
        processChain: {
          ok: true as const,
          entries: [
            { pid: 100, comm: "node", ppid: 20 },
            { pid: 20, comm: "codex", ppid: 1 },
            { pid: 1, comm: "systemd", ppid: 0 },
          ],
          pid1Comm: "systemd",
        },
      },
    ]) {
      await assert.rejects(
        () =>
          writeNote({
            vaultDir: vault,
            mode: "create",
            id: "global-rule",
            title: "Global Rule",
            scope: "global",
            category: "domain",
            body: "Blocked.\n",
            caller: badFacts,
            runGit,
          }),
        (err) => err instanceof KnowledgeError && err.exitCode === 2,
      );
    }

    // 2. MCP create group:product-a runbook with extraScalars
    const commitsBefore = commits.length;
    const createRes = await writeNote({
      vaultDir: vault,
      mode: "create",
      id: "deploy-flow",
      title: "Deploy Flow",
      scope: "group:product-a",
      category: "runbook",
      tags: ["deploy"],
      body: "# Steps\n\nRun checks.\n",
      extraScalars: [["owner_team", "core"]],
      caller: MCP_CALLER,
      now: new Date("2026-12-01T10:00:00Z"),
      runGit,
      indexSync: async () => ({ ok: true }),
    });
    assert.equal(createRes.committed, true);
    assert.equal(createRes.relPath, "groups/product-a/runbooks/deploy-flow.md");
    assert.equal(createRes.indexUpdated, true);
    assert.equal(createRes.indexError, undefined);
    assert.equal(commits.length, commitsBefore + 1);

    // Duplicate create rejected
    await assert.rejects(
      () =>
        writeNote({
          vaultDir: vault,
          mode: "create",
          id: "deploy-flow",
          title: "Dup",
          scope: "group:product-a",
          category: "runbook",
          body: "Dup.\n",
          caller: MCP_CALLER,
          runGit,
        }),
      (err) => err instanceof KnowledgeError && err.code === "duplicate-id",
    );

    // 3. update with expected_hash preserves created & extraScalars and forbids scope change
    const initialRaw = readFileSync(join(vault, createRes.relPath), "utf8");
    const initialParsed = parseFrontmatter(initialRaw);

    await assert.rejects(
      () =>
        writeNote({
          vaultDir: vault,
          mode: "update",
          id: "deploy-flow",
          title: "Deploy Flow",
          scope: "group:product-a",
          category: "runbook",
          body: "New\n",
          expectedHash: "0".repeat(64),
          caller: MCP_CALLER,
          runGit,
        }),
      (err) => err instanceof KnowledgeError && err.code === "hash-conflict",
    );

    await assert.rejects(
      () =>
        writeNote({
          vaultDir: vault,
          mode: "update",
          id: "deploy-flow",
          title: "Deploy Flow",
          scope: "group:other",
          category: "runbook",
          body: "New\n",
          caller: MCP_CALLER,
          runGit,
        }),
      (err) =>
        err instanceof KnowledgeError &&
        err.code === "immutable-scope-category",
    );

    const updateRes = await writeNote({
      vaultDir: vault,
      mode: "update",
      id: "deploy-flow",
      title: "Deploy Flow v2",
      scope: "group:product-a",
      category: "runbook",
      body: "# Updated\n\nSafe deploy.\n",
      expectedHash: initialParsed.contentHash,
      caller: MCP_CALLER,
      now: new Date("2026-12-02T10:00:00Z"),
      runGit,
    });
    assert.equal(updateRes.committed, true);
    assert.equal(updateRes.indexUpdated, false);
    assert.equal(updateRes.indexError, undefined);
    const updatedParsed = parseFrontmatter(
      readFileSync(join(vault, updateRes.relPath), "utf8"),
    );
    assert.equal(updatedParsed.frontmatter.created, "2026-12-01");
    assert.equal(updatedParsed.frontmatter.updated, "2026-12-02");
    assert.deepEqual(updatedParsed.frontmatter.extraScalars, [
      ["owner_team", "core"],
    ]);

    // 4. supersedes archives old note in 99_archive/ and keeps Vault commit even when IndexSyncPort fails (lock held during call)
    let lockHeldDuringSync = false;
    const supRes = await writeNote({
      vaultDir: vault,
      mode: "supersedes",
      id: "deploy-flow-v2",
      supersedesId: "deploy-flow",
      title: "Deploy Flow V2 Architecture",
      scope: "group:product-a",
      category: "architecture",
      body: "Replaces [[deploy-flow]].\n",
      caller: MCP_CALLER,
      now: new Date("2026-12-03T10:00:00Z"),
      runGit,
      indexSync: async () => {
        lockHeldDuringSync = existsSync(join(vault, ".git", "knowledge.lock"));
        return { ok: false, error: "sqlite busy" };
      },
    });
    assert.equal(lockHeldDuringSync, true);
    assert.equal(existsSync(join(vault, ".git", "knowledge.lock")), false);
    assert.equal(supRes.committed, true);
    assert.equal(supRes.indexUpdated, false);
    assert.equal(supRes.indexError, "sqlite busy");
    assert.equal(
      supRes.archivedRelPath,
      "99_archive/groups/product-a/runbooks/deploy-flow.md",
    );
    assert.equal(
      existsSync(join(vault, "groups/product-a/runbooks/deploy-flow.md")),
      false,
    );
    const archivedParsed = parseFrontmatter(
      readFileSync(join(vault, supRes.archivedRelPath ?? ""), "utf8"),
    );
    assert.equal(archivedParsed.frontmatter.status, "superseded");
    assert.equal(archivedParsed.frontmatter.superseded_by, "deploy-flow-v2");
    assert.deepEqual(archivedParsed.frontmatter.extraScalars, [
      ["owner_team", "core"],
    ]);

    // Archived/superseded note cannot be updated
    await assert.rejects(
      () =>
        writeNote({
          vaultDir: vault,
          mode: "update",
          id: "deploy-flow",
          title: "Cannot edit",
          scope: "group:product-a",
          category: "runbook",
          body: "No.\n",
          caller: MCP_CALLER,
          runGit,
        }),
      (err) =>
        err instanceof KnowledgeError && err.code === "archived-note-immutable",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
