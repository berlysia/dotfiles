import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runCli } from "../home/dot_local/share/agent-knowledge/cli/commands.ts";
import {
  KnowledgeError,
  type RunGit,
} from "../home/dot_local/share/agent-knowledge/core/types.ts";
import {
  assertSafeLocalRepoDir,
  loadReposConfigFile,
  readTextFileSafeUnderVault,
  resolveSafeVaultRoot,
} from "../home/dot_local/share/agent-knowledge/storage/fs-safe.ts";
import {
  isVaultLockStale,
  withVaultLock,
} from "../home/dot_local/share/agent-knowledge/storage/lock.ts";
import {
  initVault,
  scanVaultNotes,
} from "../home/dot_local/share/agent-knowledge/storage/vault-scan.ts";

function makeFakeGitForInit(vaultPath: string): {
  runGit: RunGit;
  calls: string[][];
} {
  const calls: string[][] = [];
  let hasHead = false;
  const runGit: RunGit = (args) => {
    calls.push([...args]);
    if (args[0] === "init") {
      mkdirSync(join(vaultPath, ".git"), { recursive: true });
      return { ok: true, stdout: "" };
    }
    if (args.includes("rev-parse")) {
      if (!hasHead) return { ok: false, status: 128 };
      return { ok: true, stdout: "a1b2c3d4e5f6789012345678901234567890abcd" };
    }
    if (args.includes("status")) {
      return { ok: true, stdout: hasHead ? "" : "?? AGENTS.md" };
    }
    if (args.includes("add")) {
      return { ok: true, stdout: "" };
    }
    if (args.includes("commit")) {
      hasHead = true;
      return { ok: true, stdout: "" };
    }
    return { ok: false, status: 1 };
  };
  return { runGit, calls };
}

test("contract AK-1: init creates empty pure-markdown vault and rejects symlinks", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-cli-")));
  try {
    const vault = join(root, "knowledge");
    const fakeGit = makeFakeGitForInit(vault);

    const res1 = initVault(vault, fakeGit.runGit);
    assert.equal(res1.initialized, true);
    assert.equal(res1.committed, true);
    assert.equal(existsSync(join(vault, "00_inbox")), false);
    assert.equal(existsSync(join(vault, "AGENTS.md")), true);
    for (const dir of [
      "global/domain",
      "global/architecture",
      "global/runbooks",
      "groups",
      "projects",
      "95_thinking",
      "99_archive",
      ".git",
    ]) {
      assert.equal(existsSync(join(vault, dir)), true, `missing ${dir}`);
    }

    // Idempotent second call commits nothing
    const res2 = initVault(vault, fakeGit.runGit);
    assert.equal(res2.initialized, false);
    assert.equal(res2.committed, false);

    // Symlink root rejected with exitCode 2
    const symVault = join(root, "sym-knowledge");
    symlinkSync(vault, symVault);
    assert.throws(
      () => initVault(symVault, fakeGit.runGit),
      (err) => err instanceof KnowledgeError && err.exitCode === 2,
    );

    // .git regular file (gitdir pointer) or symlink rejected
    const evilGitVault = join(root, "evil-git-file");
    mkdirSync(evilGitVault);
    writeFileSync(join(evilGitVault, ".git"), "gitdir: /etc\n");
    assert.throws(
      () => initVault(evilGitVault, fakeGit.runGit),
      (err) => err instanceof KnowledgeError && err.exitCode === 2,
    );

    const symGitVault = join(root, "sym-git");
    mkdirSync(symGitVault);
    symlinkSync(join(vault, ".git"), join(symGitVault, ".git"));
    assert.throws(
      () => resolveSafeVaultRoot(symGitVault),
      (err) => err instanceof KnowledgeError && err.exitCode === 2,
    );

    // Symlink inside vault directory or leaf note rejected during scan/read
    const outsideFile = join(root, "secret.md");
    writeFileSync(outsideFile, "outside secret");
    symlinkSync(outsideFile, join(vault, "projects", "link-note.md"));
    assert.throws(
      () => scanVaultNotes(vault),
      (err) => err instanceof KnowledgeError && err.code === "symlink-rejected",
    );
    assert.throws(
      () => readTextFileSafeUnderVault(vault, "projects/link-note.md"),
      (err) => err instanceof KnowledgeError && err.code === "symlink-rejected",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vault nested directory symlink and safe local repo checks", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-nested-")));
  try {
    const vault = join(root, "knowledge");
    const fakeGit = makeFakeGitForInit(vault);
    initVault(vault, fakeGit.runGit);

    const outsideDir = join(root, "outside-dir");
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, join(vault, "groups", "linked-group"));

    assert.throws(
      () => scanVaultNotes(vault),
      (err) => err instanceof KnowledgeError && err.code === "symlink-rejected",
    );

    // assertSafeLocalRepoDir distinguishes real repo vs symlinked .git
    const realRepo = join(root, "real-repo");
    mkdirSync(join(realRepo, ".git"), { recursive: true });
    assert.equal(assertSafeLocalRepoDir(realRepo), true);

    const symRepo = join(root, "sym-repo");
    symlinkSync(realRepo, symRepo);
    assert.equal(assertSafeLocalRepoDir(symRepo), false);

    // repos.json loader handles ENOENT vs symlink vs valid JSON
    const missingCfgDir = join(root, "missing-cfg");
    assert.deepEqual(loadReposConfigFile(missingCfgDir), {
      version: 1,
      repos: {},
    });

    const cfgDir = join(root, "cfg");
    mkdirSync(cfgDir);
    symlinkSync(outsideDir, join(cfgDir, "repos.json"));
    assert.throws(
      () => loadReposConfigFile(cfgDir),
      (err) => err instanceof KnowledgeError && err.exitCode === 2,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lock never steals live PID on age alone and safely steals dead PID lock", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-lock-")));
  try {
    const vault = join(root, "knowledge");
    mkdirSync(join(vault, ".git"), { recursive: true });
    const lockPath = join(vault, ".git", "knowledge.lock");

    // Lock held by live current PID even with mtime 15 minutes old MUST NOT be stolen
    const oldTime = Date.now() - 15 * 60_000;
    writeFileSync(lockPath, `${process.pid} ${oldTime} 0123456789abcdef`);
    const oldDate = new Date(oldTime);
    utimesSync(lockPath, oldDate, oldDate);

    assert.equal(
      isVaultLockStale(readFileSync(lockPath, "utf8"), oldTime, Date.now()),
      false,
    );

    await assert.rejects(
      () => withVaultLock(vault, { waitMs: 60 }, () => "never"),
      (err) =>
        err instanceof KnowledgeError && err.code === "vault-lock-timeout",
    );
    assert.ok(readFileSync(lockPath, "utf8").startsWith(`${process.pid} `));

    // Dead PID lock SHOULD be safely stolen and then released after fn()
    writeFileSync(lockPath, `999999 ${oldTime} fedcba9876543210`);
    const val = await withVaultLock(
      vault,
      {
        waitMs: 100,
        isPidAlive: () => false,
      },
      () => "acquired",
    );
    assert.equal(val, "acquired");
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cli parses --help safely vs value-position --help and returns proper exit codes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ak-cli-cmd-")));
  try {
    const vault = join(root, "knowledge");
    const cfgDir = join(root, "cfg");
    const { runGit } = makeFakeGitForInit(vault);

    const capture = async (
      argv: string[],
      extra?: Partial<Parameters<typeof runCli>[1]>,
    ) => {
      let stdout = "";
      let stderr = "";
      const code = await runCli(argv, {
        env: {
          HOME: root,
          AGENT_KNOWLEDGE_VAULT: vault,
          AGENT_KNOWLEDGE_CONFIG_DIR: cfgDir,
        },
        cwd: root,
        stdout: { write: (s) => (stdout += s) },
        stderr: { write: (s) => (stderr += s) },
        runGit,
        callerOverrides: {
          stdinIsTty: false,
          stdoutIsTty: false,
          processChain: {
            ok: true,
            entries: [{ pid: 1, comm: "systemd", ppid: 0 }],
            pid1Comm: "systemd",
          },
          platform: "linux",
        },
        ...extra,
      });
      return { code, stdout, stderr };
    };

    // --help and subcommand --help exit 0 without initializing vault
    const h1 = await capture(["--help"]);
    assert.equal(h1.code, 0);
    assert.match(h1.stdout, /agent-knowledge/);
    assert.equal(existsSync(vault), false);

    const h2 = await capture(["write", "--help"]);
    assert.equal(h2.code, 0);
    assert.match(h2.stdout, /Usage:/);
    assert.equal(existsSync(vault), false);

    // init exits 0 and creates vault
    const initRes = await capture(["init", "--json"]);
    assert.equal(initRes.code, 0);
    assert.equal(existsSync(join(vault, "AGENTS.md")), true);

    // Value position --help is treated as literal title, NOT help trigger
    const writeTitleHelp = await capture(
      [
        "write",
        "--id",
        "title-help-note",
        "--title",
        "--help",
        "--scope",
        "group:core",
        "--category",
        "runbook",
        "--body",
        "Literal help title.\n",
        "--json",
      ],
      {
        indexSync: async () => ({ ok: false, error: "index offline" }),
      },
    );
    assert.equal(writeTitleHelp.code, 0, writeTitleHelp.stderr);
    assert.doesNotMatch(writeTitleHelp.stdout, /Usage:/);
    assert.match(writeTitleHelp.stdout, /"indexUpdated":false/);
    assert.match(writeTitleHelp.stderr, /agent-knowledge reindex/);

    // lint exits 0 on valid vault
    const lintOk = await capture(["lint", "--json"]);
    assert.equal(lintOk.code, 0);
    assert.match(lintOk.stdout, /"ok":true/);

    // check-freshness returns exit 2 if FreshnessStorePort fails
    const freshFail = await capture(["check-freshness", "--json"], {
      freshnessStore: async () => ({ ok: false, error: "sqlite readonly" }),
    });
    assert.equal(freshFail.code, 2);
    assert.match(freshFail.stderr, /sqlite readonly/);

    // Validation error returns exit 1; global scope without TTY returns exit 2
    const badArg = await capture(["write", "--mode", "invalid"]);
    assert.equal(badArg.code, 1);

    const deniedGlobal = await capture([
      "write",
      "--id",
      "global-denied",
      "--title",
      "Denied",
      "--scope",
      "global",
      "--category",
      "domain",
      "--body",
      "Denied.\n",
    ]);
    assert.equal(deniedGlobal.code, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
