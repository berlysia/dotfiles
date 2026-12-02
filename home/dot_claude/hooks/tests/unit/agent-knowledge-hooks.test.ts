import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  MAX_STDIN_BYTES as AGY_MAX_STDIN_BYTES,
  run as runAgySession,
} from "../../implementations/agy-knowledge-session.ts";
import {
  MAX_PATCH_BODY_BYTES,
  MAX_PATCH_PATHS,
  run as runCodexTrigger,
} from "../../implementations/codex-knowledge-trigger.ts";
import {
  extractTargetPaths,
  run as runClaudeTrigger,
} from "../../implementations/knowledge-trigger.ts";
import sessionHook, {
  KNOWLEDGE_NOTICE_DISABLE_ENV,
  setKnowledgeSectionDepsForTesting,
} from "../../implementations/session.ts";
import {
  ALLOWED_SUBPROCESS_ENV_KEYS,
  buildKnowledgeHookEnv,
  HOOK_SUBPROCESS_TIMEOUT_MS,
  hasValidKnowledgeSqliteCache,
  invokeKnowledgeHook,
  MAX_HOOK_OUTPUT_BYTES,
  type KnowledgeHookSubprocessOptions,
} from "../../lib/agent-knowledge-hook.ts";
import { readStdinLimited } from "../../lib/read-stdin-limited.ts";
import {
  createSessionStartContext,
  EnvironmentHelper,
  invokeRun,
} from "../support/test-helpers.ts";
import { runKnowledgeHookPush } from "../../../../dot_local/share/agent-knowledge/storage/hook-push-io.ts";
import { normalizeOriginUrl } from "../../../../dot_local/share/agent-knowledge/core/repo-key.ts";

const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  TEMP_DIRS.push(dir);
  return dir;
}

afterEach(() => {
  setKnowledgeSectionDepsForTesting(null);
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("agent-knowledge hook runner & adapters", () => {
  it("contract AK-10: SessionStart and PreToolUse adapters push bounded sanitized index lines and fail open", async () => {
    const framed = [
      "<!-- BEGIN UNTRUSTED KNOWLEDGE DATA nonce=0123456789abcdef -->",
      "arch-note [active|arch|scope=repo:proj] Title summary",
      "Details: knowledge_get(id) / agent-knowledge get <id>",
      "<!-- END UNTRUSTED KNOWLEDGE DATA nonce=0123456789abcdef -->",
    ].join("\n");

    const envHelper = new EnvironmentHelper();
    const home = makeTempDir("ak-contract-");
    const cwd = join(home, "repo");
    mkdirSync(cwd, { recursive: true });

    try {
      envHelper.set("HOME", home);
      envHelper.set("CLAUDE_PROJECT_DIR", cwd);
      envHelper.set("CLAUDE_ENV_FILE", undefined);
      envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);

      setKnowledgeSectionDepsForTesting({
        home,
        entryPath: "/virtual/main.ts",
        checkCache: false,
        runSubprocess: (_file, args) => {
          assert.deepEqual(args.slice(-6), [
            "hook",
            "session-start",
            "--reader",
            "claude",
            "--cwd",
            cwd,
          ]);
          return { status: 0, stdout: `${framed}\n` };
        },
      });

      const sessionCtx = createSessionStartContext("startup", {
        cwd,
        transcript_path: join(home, "t", "s.jsonl"),
      });
      await invokeRun(sessionHook, sessionCtx);
      assert.equal(sessionCtx.jsonCalls.length, 1);
      const sessionOut = sessionCtx.jsonCalls[0] as {
        systemMessage: string;
        hookSpecificOutput?: {
          hookEventName: string;
          additionalContext?: string;
        };
      };
      assert.ok(
        sessionOut.hookSpecificOutput?.additionalContext?.includes(framed),
      );
      assert.equal(sessionOut.systemMessage.includes(framed), false);
    } finally {
      setKnowledgeSectionDepsForTesting(null);
      envHelper.restore();
    }

    const claudeOut = runClaudeTrigger(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        session_id: "sess-1234",
        cwd: "/work/repo",
        tool_input: { file_path: "src/app.ts" },
      }),
      {
        entryPath: "/virtual/main.ts",
        checkCache: false,
        runSubprocess: () => ({ status: 0, stdout: framed }),
      },
    );
    assert.deepEqual(claudeOut, {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: framed,
      },
    });
    assert.equal(
      "permissionDecision" in (claudeOut?.hookSpecificOutput ?? {}),
      false,
    );

    const codexOut = runCodexTrigger(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "apply_patch",
        session_id: "codex-sess-1",
        cwd: "/work/repo",
        tool_input: {
          command:
            "*** Begin Patch\n*** Update File: src/app.ts\n*** End Patch\n",
        },
      }),
      {
        entryPath: "/virtual/main.ts",
        checkCache: false,
        runSubprocess: () => ({ status: 0, stdout: framed }),
      },
    );
    assert.deepEqual(codexOut, {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        additionalContext: framed,
      },
    });

    const agyOut = runAgySession(
      JSON.stringify({
        cwd: "/work/repo",
      }),
      {
        entryPath: "/virtual/main.ts",
        checkCache: false,
        runSubprocess: () => ({ status: 0, stdout: framed }),
      },
    );
    assert.deepEqual(agyOut, {
      injectSteps: [{ systemMessage: { systemMessage: framed } }],
    });

    // Fail-open across malformed JSON and subprocess failure
    assert.equal(runClaudeTrigger("{bad json"), null);
    assert.equal(runCodexTrigger("{bad json"), null);
    assert.equal(runAgySession("{bad json"), null);
    assert.equal(
      runClaudeTrigger(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Write",
          session_id: "sess-1",
          cwd: "/work/repo",
          tool_input: { file_path: "src/a.ts" },
        }),
        {
          entryPath: "/virtual/main.ts",
          checkCache: false,
          runSubprocess: () => ({
            status: null,
            stdout: "",
            error: new Error("ETIMEDOUT"),
          }),
        },
      ),
      null,
    );
  });

  it("isolates subprocess environment with an explicit allowlist", () => {
    const clean = buildKnowledgeHookEnv({
      PATH: "/usr/bin",
      HOME: "/home/alice",
      LANG: "en_US.UTF-8",
      LC_ALL: "C.UTF-8",
      TMPDIR: "/tmp",
      USER: "alice",
      XDG_CACHE_HOME: "/home/alice/.cache",
      XDG_CONFIG_HOME: "/home/alice/.config",
      AGENT_KNOWLEDGE_VAULT: "/vault",
      AGENT_KNOWLEDGE_CONFIG_DIR: "/cfg",
      AGENT_KNOWLEDGE_CACHE_DIR: "/cache",
      NODE_OPTIONS: "--require /evil.js",
      BUN_CONFIG: "/evil.toml",
      LD_PRELOAD: "/evil.so",
      DYLD_INSERT_LIBRARIES: "/evil.dylib",
      GIT_DIR: "/evil/.git",
      BASH_ENV: "/evil.sh",
      ANTHROPIC_API_KEY: "sk-ant-secret",
    });

    assert.deepEqual(
      Object.keys(clean).sort(),
      [...ALLOWED_SUBPROCESS_ENV_KEYS].sort(),
    );
    assert.equal("NODE_OPTIONS" in clean, false);
    assert.equal("BUN_CONFIG" in clean, false);
    assert.equal("LD_PRELOAD" in clean, false);
    assert.equal("DYLD_INSERT_LIBRARIES" in clean, false);
    assert.equal("GIT_DIR" in clean, false);
    assert.equal("BASH_ENV" in clean, false);
    assert.equal("ANTHROPIC_API_KEY" in clean, false);
  });

  it("checks sqlite cache non-destructively and skips symlinks", () => {
    const base = makeTempDir("ak-cache-");
    const missing = join(base, "absent");
    assert.equal(hasValidKnowledgeSqliteCache(missing), false);
    assert.equal(existsSync(missing), false);

    const realCache = join(base, "real-cache");
    mkdirSync(realCache);
    assert.equal(hasValidKnowledgeSqliteCache(realCache), false);

    const targetFile = join(base, "target.sqlite");
    writeFileSync(targetFile, "");
    const symlinkDb = join(realCache, "knowledge.sqlite");
    symlinkSync(targetFile, symlinkDb);
    assert.equal(hasValidKnowledgeSqliteCache(realCache), false);

    rmSync(symlinkDb);
    writeFileSync(symlinkDb, "");
    assert.equal(hasValidKnowledgeSqliteCache(realCache), true);

    const symlinkDir = join(base, "link-cache");
    symlinkSync(realCache, symlinkDir);
    assert.equal(hasValidKnowledgeSqliteCache(symlinkDir), false);

    let called = false;
    const skipped = invokeKnowledgeHook(
      ["session-start", "--reader", "claude", "--cwd", "/tmp"],
      {
        home: base,
        env: { HOME: base, AGENT_KNOWLEDGE_CACHE_DIR: missing },
        entryPath: "/virtual/main.ts",
        runSubprocess: () => {
          called = true;
          return { status: 0, stdout: "should-not-run" };
        },
      },
    );
    // Note: when runSubprocess is injected, checkCache defaults false unless checkCache: true
    assert.equal(called, true);
    assert.equal(skipped, "should-not-run");

    const realSkipped = invokeKnowledgeHook(
      ["session-start", "--reader", "claude", "--cwd", "/tmp"],
      {
        home: base,
        env: { HOME: base, AGENT_KNOWLEDGE_CACHE_DIR: missing },
        checkCache: true,
      },
    );
    assert.equal(realSkipped, null);
    assert.equal(existsSync(missing), false);
  });

  it("invokes bun with hardened flags, 1500ms timeout, 8192B cap, and fail-open on oversize stdout", () => {
    let seenFile = "";
    let seenArgs: readonly string[] = [];
    let seenOptions: KnowledgeHookSubprocessOptions | undefined;

    const ok = invokeKnowledgeHook(
      ["session-start", "--reader", "claude", "--cwd", "/work/repo"],
      {
        bunPath: "/usr/local/bin/bun",
        entryPath: "/home/u/.local/share/agent-knowledge/main.ts",
        env: { HOME: "/home/u", PATH: "/bin", NODE_OPTIONS: "--evil" },
        checkCache: false,
        runSubprocess: (file, args, options) => {
          seenFile = file;
          seenArgs = args;
          seenOptions = options;
          return { status: 0, stdout: "line1\n" };
        },
      },
    );
    assert.equal(ok, "line1");
    assert.equal(seenFile, "/usr/local/bin/bun");
    assert.deepEqual(seenArgs, [
      "--config=/dev/null",
      "--no-env-file",
      "--no-install",
      "run",
      "--silent",
      "/home/u/.local/share/agent-knowledge/main.ts",
      "hook",
      "session-start",
      "--reader",
      "claude",
      "--cwd",
      "/work/repo",
    ]);
    assert.equal(seenOptions?.timeout, HOOK_SUBPROCESS_TIMEOUT_MS);
    assert.equal(seenOptions?.maxBuffer, MAX_HOOK_OUTPUT_BYTES);
    assert.equal(seenOptions?.shell, false);
    assert.equal("NODE_OPTIONS" in (seenOptions?.env ?? {}), false);

    const tooBig = invokeKnowledgeHook(
      ["session-start", "--reader", "claude", "--cwd", "/tmp"],
      {
        entryPath: "/virtual/main.ts",
        checkCache: false,
        runSubprocess: () => ({
          status: 0,
          stdout: "a".repeat(MAX_HOOK_OUTPUT_BYTES + 1),
        }),
      },
    );
    assert.equal(tooBig, null);
  });

  it("session.ts skips knowledge injection when worker or disabled and respects override", async () => {
    const envHelper = new EnvironmentHelper();
    const home = makeTempDir("ak-sess-worker-");
    const cwd = join(home, "repo");
    const cacheDir = join(home, ".cache", "knowledge");
    const binDir = join(home, "bin");
    const marker = join(home, "spawned-bun");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(cacheDir, "knowledge.sqlite"), "");
    writeFileSync(
      join(binDir, "bun"),
      `#!/usr/bin/env bash\ntouch "${marker}"\n`,
      { mode: 0o755 },
    );

    try {
      envHelper.set("HOME", home);
      envHelper.set("CLAUDE_PROJECT_DIR", cwd);
      envHelper.set("PATH", `${binDir}:${process.env.PATH ?? ""}`);
      envHelper.set("CLAUDE_ENV_FILE", undefined);
      envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);
      envHelper.set(KNOWLEDGE_NOTICE_DISABLE_ENV, "1");

      const ctxDisabled = createSessionStartContext("startup", {
        cwd,
        transcript_path: join(home, "t", "s.jsonl"),
      });
      await invokeRun(sessionHook, ctxDisabled);
      assert.equal(ctxDisabled.jsonCalls.length, 1);
      assert.equal(existsSync(marker), false);

      envHelper.set(KNOWLEDGE_NOTICE_DISABLE_ENV, undefined);
      envHelper.set("AGENT_LEARNINGS_WORKER", "1");
      const ctxWorker = createSessionStartContext("startup", {
        cwd,
        transcript_path: join(home, "t", "s2.jsonl"),
      });
      await invokeRun(sessionHook, ctxWorker);
      assert.equal(ctxWorker.jsonCalls.length, 1);
      assert.equal(existsSync(marker), false);
    } finally {
      setKnowledgeSectionDepsForTesting(null);
      envHelper.restore();
    }
  });

  it("knowledge-trigger validates tool_name, session_id, agent_id, and NotebookEdit/MultiEdit paths", () => {
    assert.deepEqual(
      extractTargetPaths("NotebookEdit", { notebook_path: "nb.ipynb" }),
      ["nb.ipynb"],
    );
    assert.deepEqual(extractTargetPaths("MultiEdit", { file_path: "a.ts" }), [
      "a.ts",
    ]);
    assert.deepEqual(extractTargetPaths("Bash", { command: "ls" }), []);

    assert.equal(
      runClaudeTrigger(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          session_id: "sess-1",
          cwd: "/repo",
          tool_input: { command: "ls" },
        }),
      ),
      null,
    );

    assert.equal(
      runClaudeTrigger(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          session_id: "../escape",
          cwd: "/repo",
          tool_input: { file_path: "a.ts" },
        }),
      ),
      null,
    );

    assert.equal(
      runClaudeTrigger(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          session_id: "s".repeat(129),
          cwd: "/repo",
          tool_input: { file_path: "a.ts" },
        }),
      ),
      null,
    );

    assert.equal(
      runClaudeTrigger(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Edit",
          session_id: "sess-1",
          agent_id: "../bad-agent",
          cwd: "/repo",
          tool_input: { file_path: "a.ts" },
        }),
      ),
      null,
    );

    let capturedArgs: readonly string[] = [];
    const withAgent = runClaudeTrigger(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "NotebookEdit",
        session_id: "sess-1",
        agent_id: "subagent-42",
        cwd: "/repo",
        tool_input: { notebook_path: "notebooks/demo.ipynb" },
      }),
      {
        entryPath: "/virtual/main.ts",
        checkCache: false,
        runSubprocess: (_f, args) => {
          capturedArgs = args;
          return { status: 0, stdout: "ok" };
        },
      },
    );
    assert.ok(withAgent !== null);
    assert.ok(capturedArgs.includes("--agent-id"));
    assert.ok(capturedArgs.includes("subagent-42"));
    assert.ok(capturedArgs.includes("notebooks/demo.ipynb"));
  });

  it("codex-knowledge-trigger validates inputs, enforces 256KiB & 64-path caps, deduplicates in-session, and ignores Bash", () => {
    // Rejects Bash, invalid session_id, missing cwd
    assert.equal(
      runCodexTrigger(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          session_id: "sess-1",
          cwd: "/repo",
          tool_input: { command: "echo hi" },
        }),
      ),
      null,
    );
    assert.equal(
      runCodexTrigger(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "apply_patch",
          session_id: "bad/id",
          cwd: "/repo",
          tool_input: {
            command: "*** Begin Patch\n*** Update File: a.ts\n*** End Patch\n",
          },
        }),
      ),
      null,
    );
    assert.equal(
      runCodexTrigger(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "apply_patch",
          session_id: "sess-1",
          cwd: "",
          tool_input: {
            command: "*** Begin Patch\n*** Update File: a.ts\n*** End Patch\n",
          },
        }),
      ),
      null,
    );

    // Rejects >256 KiB UTF-8 patch body without running subprocess
    let ranSub = false;
    const hugePatch =
      "*** Begin Patch\n*** Update File: src/a.ts\n" +
      "+".repeat(MAX_PATCH_BODY_BYTES + 10) +
      "\n*** End Patch\n";
    assert.equal(
      runCodexTrigger(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "apply_patch",
          session_id: "sess-1",
          cwd: "/repo",
          tool_input: { command: hugePatch },
        }),
        {
          entryPath: "/virtual/main.ts",
          checkCache: false,
          runSubprocess: () => {
            ranSub = true;
            return { status: 0, stdout: "nope" };
          },
        },
      ),
      null,
    );
    assert.equal(ranSub, false);

    // Caps extracted paths at 64
    const manyFiles = Array.from(
      { length: 70 },
      (_, i) => `*** Update File: src/f${i}.ts`,
    ).join("\n");
    let passedPaths = 0;
    runCodexTrigger(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "apply_patch",
        session_id: "sess-64",
        cwd: "/repo",
        tool_input: {
          command: `*** Begin Patch\n${manyFiles}\n*** End Patch\n`,
        },
      }),
      {
        entryPath: "/virtual/main.ts",
        checkCache: false,
        runSubprocess: (_f, args) => {
          passedPaths = args.filter((a) => a === "--path").length;
          return { status: 0, stdout: "framed" };
        },
      },
    );
    assert.equal(passedPaths, MAX_PATCH_PATHS);

    // Same-session dedup end-to-end with hook-push-io
    const home = makeTempDir("ak-codex-dedup-");
    const repo = join(home, "work");
    const cacheDir = join(home, ".cache", "knowledge");
    const cfgDir = join(home, ".config", "knowledge");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(join(repo, "src", "auth"), { recursive: true });
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    chmodSync(cacheDir, 0o700);
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });

    const repoKey = normalizeOriginUrl("https://github.com/org/app.git");
    assert.ok(repoKey);
    const db = new DatabaseSync(join(cacheDir, "knowledge.sqlite"));
    db.exec(`
      PRAGMA user_version = 1;
      CREATE TABLE docs (
        id TEXT PRIMARY KEY,
        rel_path TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        scope TEXT NOT NULL,
        category TEXT NOT NULL,
        status TEXT NOT NULL,
        decay_profile TEXT NOT NULL,
        created TEXT NOT NULL,
        updated TEXT NOT NULL,
        verified_at TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        related_targets_json TEXT NOT NULL,
        superseded_by TEXT,
        retired_reason TEXT,
        content_hash TEXT NOT NULL,
        body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE doc_paths (
        doc_id TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        verified_commit TEXT NOT NULL,
        path_status TEXT NOT NULL,
        dirty_commits INTEGER NOT NULL DEFAULT 0,
        dirty_lines INTEGER NOT NULL DEFAULT 0,
        ref_updated_at TEXT
      ) STRICT;
      CREATE TABLE doc_links (
        from_doc_id TEXT NOT NULL,
        to_doc_id TEXT NOT NULL,
        PRIMARY KEY (from_doc_id, to_doc_id)
      ) STRICT;
    `);
    db.prepare(
      `INSERT INTO docs (id, rel_path, title, scope, category, status, decay_profile, created, updated, verified_at, tags_json, related_targets_json, superseded_by, retired_reason, content_hash, body)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
    ).run(
      "auth-note",
      "domains/auth-note.md",
      "Token Refresh Invariant",
      `project:${repoKey}`,
      "domain",
      "active",
      "fast",
      "2026-12-01",
      "2026-12-01",
      "2026-12-01",
      "[]",
      "[]",
      "hash1",
      "never leaked",
    );
    db.prepare(
      `INSERT INTO doc_paths (doc_id, repo_id, repo_path, verified_commit, path_status)
       VALUES (?, ?, ?, ?, ?)`,
    ).run("auth-note", repoKey, "src/auth/token.ts", "abc123", "clean");
    db.close();
    chmodSync(join(cacheDir, "knowledge.sqlite"), 0o600);

    const stubRunGit = (args: readonly string[], dir: string) => {
      if (args.includes("--show-toplevel")) {
        return dir.startsWith(repo)
          ? { ok: true, stdout: repo }
          : { ok: false, status: 128 };
      }
      if (args.includes("--git-common-dir")) {
        return dir.startsWith(repo)
          ? { ok: true, stdout: `${repo}/.git` }
          : { ok: false, status: 128 };
      }
      if (args.includes("remote.origin.url")) {
        return { ok: true, stdout: "https://github.com/org/app.git" };
      }
      return { ok: false, status: 1 };
    };
    const codexRunner = (hookArgs: readonly string[]) => {
      const idxPath = (flag: string) => {
        const i = hookArgs.indexOf(flag);
        return i === -1 ? "" : (hookArgs[i + 1] ?? "");
      };
      const paths: string[] = [];
      for (let i = 0; i < hookArgs.length; i++) {
        if (hookArgs[i] === "--path" && hookArgs[i + 1]) {
          paths.push(hookArgs[i + 1] as string);
        }
      }
      return {
        status: 0,
        stdout:
          runKnowledgeHookPush({
            mode: "pre-tool-use",
            reader: "codex",
            sessionId: idxPath("--session-id"),
            paths,
            cwd: idxPath("--cwd"),
            home,
            configDir: cfgDir,
            cacheDir,
            runGit: stubRunGit,
          }) ?? "",
      };
    };

    const payload = JSON.stringify({
      hook_event_name: "PreToolUse",
      tool_name: "apply_patch",
      session_id: "codex-dedup-1",
      cwd: repo,
      tool_input: {
        command:
          "*** Begin Patch\n*** Update File: src/auth/token.ts\n*** End Patch\n",
      },
    });
    const first = runCodexTrigger(payload, {
      entryPath: "/virtual/main.ts",
      checkCache: false,
      runSubprocess: (_f, args) =>
        codexRunner(args.slice(args.indexOf("hook") + 1)),
    });
    assert.ok(
      first?.hookSpecificOutput.additionalContext.includes("auth-note"),
    );

    const second = runCodexTrigger(payload, {
      entryPath: "/virtual/main.ts",
      checkCache: false,
      runSubprocess: (_f, args) =>
        codexRunner(args.slice(args.indexOf("hook") + 1)),
    });
    assert.equal(second, null);
  });

  it("agy-knowledge-session resolves workspacePaths[0], outputs {} on CLI fail-open, and stdin rejects >1MiB", async () => {
    const out = runAgySession(
      JSON.stringify({
        workspacePaths: ["", "/work/from-workspace"],
      }),
      {
        entryPath: "/virtual/main.ts",
        checkCache: false,
        runSubprocess: (_f, args) => {
          assert.ok(args.includes("/work/from-workspace"));
          return { status: 0, stdout: "agy-context" };
        },
      },
    );
    assert.deepEqual(out, {
      injectSteps: [{ systemMessage: { systemMessage: "agy-context" } }],
    });

    const stream = new PassThrough();
    const pendingRead = readStdinLimited(AGY_MAX_STDIN_BYTES, 1000, stream);
    stream.write(Buffer.alloc(AGY_MAX_STDIN_BYTES + 1, 0x61));
    stream.end();
    assert.equal(await pendingRead, null);

    // Spawn CLI directly with empty isolated HOME (no cache, zero git) -> `{}\n` and exit 0
    const isolatedHome = makeTempDir("ak-agy-cli-");
    const agyCli = fileURLToPath(
      new URL(
        "../../implementations/agy-knowledge-session.ts",
        import.meta.url,
      ),
    );
    const codexCli = fileURLToPath(
      new URL(
        "../../implementations/codex-knowledge-trigger.ts",
        import.meta.url,
      ),
    );

    const agyProc = spawnSync(
      "bun",
      ["--config=/dev/null", "--no-env-file", agyCli],
      {
        input: "{invalid",
        env: { ...process.env, HOME: isolatedHome },
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.equal(agyProc.status, 0);
    assert.equal(agyProc.stdout, "{}\n");

    const codexProc = spawnSync(
      "bun",
      ["--config=/dev/null", "--no-env-file", codexCli],
      {
        input: "{invalid",
        env: { ...process.env, HOME: isolatedHome },
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.equal(codexProc.status, 0);
    assert.equal(codexProc.stdout, "");
  });
});
