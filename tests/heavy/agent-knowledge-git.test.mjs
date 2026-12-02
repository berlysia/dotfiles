import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseFrontmatter } from "../../home/dot_local/share/agent-knowledge/core/frontmatter.ts";
import { keyToRepoSlug } from "../../home/dot_local/share/agent-knowledge/core/repo-key.ts";
import { checkFreshness } from "../../home/dot_local/share/agent-knowledge/storage/freshness.ts";
import {
  createRunGit,
  resolveRepoKey,
} from "../../home/dot_local/share/agent-knowledge/storage/git.ts";
import {
  retireNote,
  verifyNote,
  writeNote,
} from "../../home/dot_local/share/agent-knowledge/storage/vault-mutations.ts";
import { initVault } from "../../home/dot_local/share/agent-knowledge/storage/vault-scan.ts";
import { lintVaultNotes } from "../../home/dot_local/share/agent-knowledge/core/lint.ts";
import { scanVaultNotes } from "../../home/dot_local/share/agent-knowledge/storage/vault-scan.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const MAIN_TS = join(REPO_ROOT, "home/dot_local/share/agent-knowledge/main.ts");

function rawGit(cwd, args, extraEnv = {}) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@localhost",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        ...extraEnv,
      },
    },
  ).trim();
}

const HUMAN_CALLER = {
  channel: "cli",
  stdinIsTty: true,
  stdoutIsTty: true,
  envNames: ["HOME", "PATH"],
  processChain: {
    ok: true,
    entries: [
      { pid: process.pid, comm: "node", ppid: 50 },
      { pid: 50, comm: "zsh", ppid: 1 },
      { pid: 1, comm: "systemd", ppid: 0 },
    ],
    pid1Comm: "systemd",
  },
  platform: "linux",
};

test("real git: worktree repo_key, malicious .gitconfig isolation, write/freshness/verify/retire/lint audit log", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-heavy-git-")));
  try {
    // 1. Verify malicious HOME/.gitconfig is ignored by createRunGit (GIT_CONFIG_GLOBAL=/dev/null)
    const evilHome = join(root, "evil-home");
    const marker = join(root, "evil-ran");
    const evilHooksDir = join(root, "evil-hooks");
    mkdirSync(evilHome);
    mkdirSync(evilHooksDir);
    writeFileSync(
      join(evilHooksDir, "pre-commit"),
      `#!/usr/bin/env bash\ntouch "${marker}"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(root, "evil-diff.sh"),
      `#!/usr/bin/env bash\ntouch "${marker}"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(evilHome, ".gitconfig"),
      `[core]\n\thooksPath = ${evilHooksDir}\n[diff]\n\texternal = ${join(root, "evil-diff.sh")}\n`,
    );

    const prevHome = process.env.HOME;
    process.env.HOME = evilHome;
    try {
      const isolatedGit = createRunGit(5_000);
      const vault = join(root, "knowledge");
      const initRes = initVault(vault, isolatedGit);
      assert.equal(initRes.committed, true);
      assert.equal(existsSync(join(vault, "00_inbox")), false);

      // 2. Real git repo + linked worktree resolve identical repo_key
      const appRepo = join(root, "app-repo");
      const appWorktree = join(root, "app-worktree");
      mkdirSync(appRepo);
      rawGit(appRepo, ["init", "-q", "-b", "main"]);
      rawGit(appRepo, [
        "remote",
        "add",
        "origin",
        "git@github.com:My-Org/App-Repo.git",
      ]);
      writeFileSync(join(appRepo, "a.ts"), "export const v = 1;\n");
      rawGit(appRepo, ["add", "a.ts"]);
      rawGit(appRepo, ["commit", "-qm", "initial"]);
      const sha1 = rawGit(appRepo, ["rev-parse", "HEAD"]);
      writeFileSync(join(appRepo, "a.ts"), "export const v = 2;\n// line 2\n");
      rawGit(appRepo, ["add", "a.ts"]);
      rawGit(appRepo, ["commit", "-qm", "second"]);
      const sha2 = rawGit(appRepo, ["rev-parse", "HEAD"]);
      rawGit(appRepo, ["update-ref", "refs/remotes/origin/main", sha2]);
      rawGit(appRepo, ["worktree", "add", "-q", appWorktree, "HEAD"]);

      const keyMain = resolveRepoKey(appRepo, isolatedGit);
      const keyWt = resolveRepoKey(appWorktree, isolatedGit);
      assert.equal(keyMain, "github.com/my-org/app-repo");
      assert.equal(keyWt, keyMain);

      // Local-only repo (no origin) + linked worktree
      const localRepo = join(root, "local-repo");
      const localWt = join(root, "local-wt");
      mkdirSync(localRepo);
      rawGit(localRepo, ["init", "-q", "-b", "main"]);
      writeFileSync(join(localRepo, "b.ts"), "x\n");
      rawGit(localRepo, ["add", "b.ts"]);
      rawGit(localRepo, ["commit", "-qm", "local"]);
      rawGit(localRepo, ["worktree", "add", "-q", localWt, "HEAD"]);
      assert.equal(
        resolveRepoKey(localRepo, isolatedGit),
        resolveRepoKey(localWt, isolatedGit),
      );

      const reposConfig = {
        version: 1,
        repos: {
          [keyMain]: {
            groups: ["core"],
            local_path: appRepo,
            default_branch: "origin/main",
          },
        },
      };

      // 3. write create -> check-freshness dirty -> verify clean -> write update -> supersedes -> retire -> lint
      await writeNote({
        vaultDir: vault,
        mode: "create",
        id: "app-guide",
        title: "App Guide",
        scope: `project:${keyMain}`,
        category: "architecture",
        relatedTargets: [
          {
            repo: keyMain,
            verified_commit: sha1,
            paths: ["a.ts", "missing.ts"],
          },
        ],
        body: "# Architecture\n\nUses [[app-guide]] module.\n",
        caller: HUMAN_CALLER,
        now: new Date("2026-12-01T00:00:00Z"),
        runGit: isolatedGit,
      });

      const freshDirty = await checkFreshness({
        vaultDir: vault,
        reposConfig,
        runGit: isolatedGit,
      });
      const recMap = new Map(freshDirty.records.map((r) => [r.repoPath, r]));
      assert.equal(recMap.get("a.ts")?.pathStatus, "dirty");
      assert.equal(recMap.get("a.ts")?.dirtyCommits, 1);
      assert.equal(recMap.get("a.ts")?.dirtyLines, 3);
      assert.equal(recMap.get("missing.ts")?.pathStatus, "missing");

      // Fix related_targets before verify so all targets exist at HEAD
      const noteRel = `projects/${keyToRepoSlug(keyMain)}/architecture/app-guide.md`;
      const beforeUpd = parseFrontmatter(
        readFileSync(join(vault, noteRel), "utf8"),
      );
      await writeNote({
        vaultDir: vault,
        mode: "update",
        id: "app-guide",
        title: "App Guide Updated",
        scope: `project:${keyMain}`,
        category: "architecture",
        relatedTargets: [
          { repo: keyMain, verified_commit: sha1, paths: ["a.ts"] },
        ],
        body: "# Architecture\n\nUpdated.\n",
        expectedHash: beforeUpd.contentHash,
        caller: HUMAN_CALLER,
        now: new Date("2026-12-01T00:00:00Z"),
        runGit: isolatedGit,
      });

      await verifyNote({
        vaultDir: vault,
        id: "app-guide",
        reason: "Verified against origin/main",
        reposConfig,
        caller: HUMAN_CALLER,
        now: new Date("2026-12-02T00:00:00Z"),
        runGit: isolatedGit,
      });

      const freshClean = await checkFreshness({
        vaultDir: vault,
        reposConfig,
        runGit: isolatedGit,
      });
      assert.equal(freshClean.records[0]?.pathStatus, "clean");

      const supRes = await writeNote({
        vaultDir: vault,
        mode: "supersedes",
        id: "app-guide-v2",
        supersedesId: "app-guide",
        title: "App Guide v2",
        scope: `project:${keyMain}`,
        category: "architecture",
        relatedTargets: [
          { repo: keyMain, verified_commit: sha2, paths: ["a.ts"] },
        ],
        body: "See [[app-guide]].\n",
        caller: HUMAN_CALLER,
        now: new Date("2026-12-03T00:00:00Z"),
        runGit: isolatedGit,
      });
      assert.equal(
        supRes.archivedRelPath,
        `99_archive/projects/${keyToRepoSlug(keyMain)}/architecture/app-guide.md`,
      );

      const retRes = await retireNote({
        vaultDir: vault,
        id: "app-guide-v2",
        reason: "End of test lifecycle",
        caller: HUMAN_CALLER,
        now: new Date("2026-12-04T00:00:00Z"),
        runGit: isolatedGit,
      });
      assert.equal(
        retRes.archivedRelPath,
        `99_archive/projects/${keyToRepoSlug(keyMain)}/architecture/app-guide-v2.md`,
      );

      // lint clean & audit trail recorded in git log
      const scanned = scanVaultNotes(vault);
      assert.deepEqual(lintVaultNotes(scanned.notes).issues, []);
      const log = rawGit(vault, ["log", "--format=%B---END---"]);
      assert.match(log, /op: create/);
      assert.match(log, /op: update/);
      assert.match(log, /op: verify/);
      assert.match(log, /op: supersedes/);
      assert.match(log, /op: retire/);

      // Symlink check & evil .gitconfig isolation check
      assert.equal(existsSync(marker), false);
      symlinkSync("/etc/passwd", join(vault, "projects", "evil-link.md"));
      assert.throws(() => scanVaultNotes(vault));
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Bun and Node 24 direct main.ts launch parity across init, write, check-freshness, verify, lint, reindex, search, for-files, get, stale-report, and mcp", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-parity-")));
  try {
    const repo = join(root, "repo");
    mkdirSync(repo);
    rawGit(repo, ["init", "-q", "-b", "main"]);
    rawGit(repo, [
      "remote",
      "add",
      "origin",
      "https://github.com/my-org/parity.git",
    ]);
    writeFileSync(join(repo, "file.ts"), "v1\n");
    writeFileSync(join(repo, "dirty.ts"), "d1\n");
    rawGit(repo, ["add", "file.ts", "dirty.ts"]);
    rawGit(repo, ["commit", "-qm", "c1"]);
    const sha1 = rawGit(repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(repo, "dirty.ts"), "d1\nd2\n");
    rawGit(repo, ["add", "dirty.ts"]);
    rawGit(repo, ["commit", "-qm", "c2"]);
    const sha2 = rawGit(repo, ["rev-parse", "HEAD"]);
    rawGit(repo, ["update-ref", "refs/remotes/origin/main", sha2]);

    const runtimes = [
      {
        name: "bun",
        cmd: "bun",
        prefixArgs: [
          "--config=/dev/null",
          "--no-env-file",
          "--no-install",
          "run",
          "--silent",
          MAIN_TS,
        ],
      },
      {
        name: "node",
        cmd: process.execPath,
        prefixArgs: [MAIN_TS],
      },
    ];

    const results = {};
    for (const rt of runtimes) {
      const rtRoot = join(root, rt.name);
      const vault = join(rtRoot, "vault");
      const cfg = join(rtRoot, "cfg");
      mkdirSync(rtRoot);
      mkdirSync(cfg);
      writeFileSync(
        join(cfg, "repos.json"),
        JSON.stringify({
          version: 1,
          repos: {
            "github.com/my-org/parity": {
              groups: [],
              local_path: repo,
              default_branch: "origin/main",
            },
          },
        }),
      );

      const env = {
        ...process.env,
        HOME: rtRoot,
        AGENT_KNOWLEDGE_VAULT: vault,
        AGENT_KNOWLEDGE_CONFIG_DIR: cfg,
        AGENT_KNOWLEDGE_CACHE_DIR: join(rtRoot, "cache"),
        GIT_CONFIG_GLOBAL: "/dev/null",
      };

      const run = (cliArgs) =>
        spawnSync(rt.cmd, [...rt.prefixArgs, ...cliArgs], {
          cwd: repo,
          env,
          encoding: "utf8",
          timeout: 15_000,
        });

      const rInit = run(["init", "--json"]);
      assert.equal(rInit.status, 0, `${rt.name} init failed: ${rInit.stderr}`);

      const rWrite = run([
        "write",
        "--id",
        "parity-doc",
        "--title",
        "Parity Doc",
        "--scope",
        "project:github.com/my-org/parity",
        "--category",
        "domain",
        "--related-targets",
        JSON.stringify([
          {
            repo: "github.com/my-org/parity",
            verified_commit: sha1,
            paths: ["file.ts"],
          },
        ]),
        "--body",
        "Parity check.\n",
        "--json",
      ]);
      assert.equal(
        rWrite.status,
        0,
        `${rt.name} write failed: ${rWrite.stderr}`,
      );

      const rFresh = run(["check-freshness", "--json"]);
      assert.equal(
        rFresh.status,
        0,
        `${rt.name} freshness failed: ${rFresh.stderr}`,
      );

      const rVerify = run([
        "verify",
        "--id",
        "parity-doc",
        "--reason",
        "Parity verification",
        "--json",
      ]);
      assert.equal(
        rVerify.status,
        0,
        `${rt.name} verify failed: ${rVerify.stderr}`,
      );

      const rLint = run(["lint", "--json"]);
      assert.equal(rLint.status, 0, `${rt.name} lint failed: ${rLint.stderr}`);

      // Phase 2 parity: Japanese note -> dirty check-freshness -> reindex -> search -> for-files -> get -> stale-report -> mcp stdio
      const rWriteJp = run([
        "write",
        "--id",
        "jp-parity-note",
        "--title",
        "月途中プラン変更の課金計算",
        "--scope",
        "project:github.com/my-org/parity",
        "--category",
        "domain",
        "--related-targets",
        JSON.stringify([
          {
            repo: "github.com/my-org/parity",
            verified_commit: sha1,
            paths: ["file.ts", "dirty.ts"],
          },
        ]),
        "--body",
        "日割り計算の手順。\n",
        "--json",
      ]);
      assert.equal(
        rWriteJp.status,
        0,
        `${rt.name} write jp failed: ${rWriteJp.stderr}`,
      );

      const rFreshAfterJp = run(["check-freshness", "--json"]);
      assert.equal(
        rFreshAfterJp.status,
        0,
        `${rt.name} check-freshness after jp failed: ${rFreshAfterJp.stderr}`,
      );

      const rReindexFull = run(["reindex", "--full", "--json"]);
      assert.equal(
        rReindexFull.status,
        0,
        `${rt.name} reindex --full failed: ${rReindexFull.stderr}`,
      );
      const rReindexNoop = run(["reindex", "--json"]);
      assert.equal(
        rReindexNoop.status,
        0,
        `${rt.name} reindex noop failed: ${rReindexNoop.stderr}`,
      );

      const rSearch = run(["search", "月途中プラン変更", "--json"]);
      assert.equal(
        rSearch.status,
        0,
        `${rt.name} search failed: ${rSearch.stderr}`,
      );

      const rForFiles = run(["for-files", "--path", "file.ts", "--json"]);
      assert.equal(
        rForFiles.status,
        0,
        `${rt.name} for-files failed: ${rForFiles.stderr}`,
      );

      const rGet = run(["get", "jp-parity-note", "--json"]);
      assert.equal(rGet.status, 0, `${rt.name} get failed: ${rGet.stderr}`);

      const rStale = run(["stale-report", "--json"]);
      assert.equal(
        rStale.status,
        0,
        `${rt.name} stale-report failed: ${rStale.stderr}`,
      );

      const rHookStart = run([
        "hook",
        "session-start",
        "--reader",
        "claude",
        "--cwd",
        repo,
      ]);
      assert.equal(
        rHookStart.status,
        0,
        `${rt.name} hook session-start failed: ${rHookStart.stderr}`,
      );
      assert.ok(rHookStart.stdout.includes("[jp-parity-note]"));

      const rHookPre1 = run([
        "hook",
        "pre-tool-use",
        "--reader",
        "codex",
        "--session-id",
        `parity-${rt.name}`,
        "--cwd",
        repo,
        "--path",
        join(repo, "file.ts"),
      ]);
      assert.equal(
        rHookPre1.status,
        0,
        `${rt.name} hook pre-tool-use 1 failed: ${rHookPre1.stderr}`,
      );
      assert.ok(rHookPre1.stdout.includes("[jp-parity-note]"));

      // Second invocation in same session/stream deduplicates -> empty stdout, exit 0
      const rHookPre2 = run([
        "hook",
        "pre-tool-use",
        "--reader",
        "codex",
        "--session-id",
        `parity-${rt.name}`,
        "--cwd",
        repo,
        "--path",
        join(repo, "file.ts"),
      ]);
      assert.equal(rHookPre2.status, 0);
      assert.equal(rHookPre2.stdout, "");

      const mcpInput = [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-03-26" },
        }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "knowledge_search",
            arguments: { query: "月途中プラン変更" },
          },
        }),
      ]
        .join("\n")
        .concat("\n");

      const rMcp = spawnSync(rt.cmd, [...rt.prefixArgs, "mcp"], {
        cwd: repo,
        env,
        input: mcpInput,
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(rMcp.status, 0, `${rt.name} mcp failed: ${rMcp.stderr}`);

      const mcpLines = rMcp.stdout
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l));
      assert.equal(mcpLines.length, 3);
      const mcpTools = mcpLines[1].result.tools.map((t) => t.name);
      assert.equal(mcpTools.length, 6);
      assert.equal(mcpTools.includes("knowledge_retire"), false);
      const mcpSearchStructured = mcpLines[2].result.structuredContent;
      assert.match(mcpSearchStructured.nonce, /^[0-9a-f]{16}$/);
      assert.ok(
        mcpLines[2].result.content[0].text.includes(
          `--- BEGIN UNTRUSTED KNOWLEDGE DATA ${mcpSearchStructured.nonce} ---`,
        ),
      );

      const writePayload = JSON.parse(rWrite.stdout);
      const freshPayload = JSON.parse(rFresh.stdout);
      const verifyPayload = JSON.parse(rVerify.stdout);
      const lintPayload = JSON.parse(rLint.stdout);
      const reindexFullPayload = JSON.parse(rReindexFull.stdout);
      const reindexNoopPayload = JSON.parse(rReindexNoop.stdout);
      const searchPayload = JSON.parse(rSearch.stdout);
      const forFilesPayload = JSON.parse(rForFiles.stdout);
      const getPayload = JSON.parse(rGet.stdout);
      const stalePayload = JSON.parse(rStale.stdout);

      results[rt.name] = {
        writeRelPath: writePayload.relPath,
        freshStatus: freshPayload.records[0]?.pathStatus,
        verifyRelPath: verifyPayload.relPath,
        lintOk: lintPayload.ok,
        lintChecked: lintPayload.checked,
        reindexUserVersion: reindexFullPayload.userVersion,
        reindexTotalDocs: reindexFullPayload.totalDocs,
        reindexNoopMode: reindexNoopPayload.mode,
        searchIds: searchPayload.items.map((i) => i.id),
        forFilesIds: forFilesPayload.items.map((i) => i.id),
        getId: getPayload.id,
        staleIds: stalePayload.items.map((i) => i.id),
        mcpTools,
        mcpSearchIds: mcpSearchStructured.items.map((i) => i.id),
        hookSessionMatched: rHookStart.stdout.includes("[jp-parity-note]"),
        hookPreMatched: rHookPre1.stdout.includes("[jp-parity-note]"),
        hookPreDedupEmpty: rHookPre2.stdout === "",
      };
    }

    assert.deepEqual(results.bun, results.node);
    assert.equal(results.node.freshStatus, "clean");
    assert.equal(results.node.lintOk, true);
    assert.equal(results.node.lintChecked, 1);
    assert.equal(results.node.reindexUserVersion, 1);
    assert.equal(results.node.reindexTotalDocs, 2);
    assert.equal(results.node.reindexNoopMode, "noop");
    assert.deepEqual(results.node.searchIds, ["jp-parity-note"]);
    assert.ok(results.node.forFilesIds.includes("jp-parity-note"));
    assert.equal(results.node.getId, "jp-parity-note");
    assert.ok(results.node.staleIds.includes("jp-parity-note"));
    assert.deepEqual(results.node.mcpSearchIds, ["jp-parity-note"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
