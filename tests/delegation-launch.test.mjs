import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CASM_ENV_DROP_KEYS as REVIEWER_CASM_ENV_DROP_KEYS } from "../home/dot_claude/scripts/reviewer-casm-run.ts";
import { GIT_REPO_VARS } from "../home/dot_local/share/delegation/repo-visibility.ts";
import {
  CASM_ENV_DROP_KEYS,
  CASM_ENV_DROP_PREFIXES,
  CODEX_WRITE_TEST_FOOTER,
  LAUNCH_READONLY_VALUE_FLAGS,
  LAUNCH_WRITE_FLAGS,
  PROMPT_MAX_BYTES,
  cleanGitEnv,
  composeLaunchPrompt,
  parseLaunchArgs,
  runLaunchWithIo,
} from "../home/dot_local/share/delegation/launch.ts";
import {
  listPending,
  openStore,
  readLedger,
} from "../home/dot_local/share/delegation/store.ts";

const C2_HELP = `usage: casm <command> [options]

commands:
  spawn <agent> [--read-only|--in-place] [--timeout <s>] [--background] -- <prompt|->
  wait <handle>... [--any] [--timeout <s>]
  cancel <handle>
`;

const C1_ONLY_HELP = `usage: casm <command> [options]

commands:
  spawn <agent> [--read-only|--in-place] [--timeout <s>] [--background] -- <prompt|->
  wait <handle> [--timeout <s>]
`;

function setupFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "deleg-launch-")));
  const home = join(root, "home");
  const repo = join(root, "repo");
  const tmpInside = join(repo, ".tmp");
  const sub = join(repo, "src");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmpInside, { recursive: true });
  mkdirSync(sub, { recursive: true });
  const brief = join(root, "brief.md");
  writeFileSync(brief, "# Task\n\nFix bug in src/a.ts\n", "utf8");
  const env = {
    HOME: home,
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    CODEX_THREAD_ID: "codex-sess-1",
    CLAUDE_CODE_SESSION_ID: "claude-sess-1",
    CASM_SRC: "/tmp/evil-casm",
    DOCUMENT_WORKFLOW_DIR: "/tmp/evil-wf",
    DELEGATION_NOW: "2026-11-30T12:00:00.000Z",
    GIT_DIR: "/tmp/evil-git",
    GIT_WORK_TREE: "/tmp/evil-wt",
    GIT_INDEX_FILE: "/tmp/evil-idx",
    GIT_COMMON_DIR: "/tmp/evil-common",
    GIT_OBJECT_DIRECTORY: "/tmp/evil-obj",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: "/tmp/evil-alt",
    GIT_NAMESPACE: "evil-ns",
  };
  return {
    root,
    home,
    repo,
    sub,
    tmpInside,
    brief,
    env,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function makeIo(env, cwd) {
  let stdout = "";
  let stderr = "";
  return {
    env,
    cwd,
    stdout: {
      write: (chunk) => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

describe("delegation launch: arg parsing, drift parity, and pre-launch validation", () => {
  it("keeps flag sets and casm env drop keys synchronized across boundaries", () => {
    for (const flag of LAUNCH_READONLY_VALUE_FLAGS) {
      assert.ok(flag.startsWith("--"));
    }
    const parsedOk = parseLaunchArgs(
      [
        "--agent",
        "claude",
        "--model",
        "sonnet",
        "--effort",
        "high",
        "--brief-file",
        "/tmp/b.md",
        "--dir",
        "/tmp/r",
        "--board",
        "rw",
        "--out",
        "/tmp/o.txt",
        "--timeout",
        "120",
        "--stall-sec",
        "60",
        "--session",
        "s-1",
        "--write",
      ],
      "/tmp",
      {},
    );
    assert.equal(parsedOk.ok, true);

    for (const k of REVIEWER_CASM_ENV_DROP_KEYS) {
      assert.ok(
        CASM_ENV_DROP_KEYS.includes(k),
        `missing reviewer drop key: ${k}`,
      );
    }
    for (const g of [
      ...GIT_REPO_VARS,
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_NAMESPACE",
    ]) {
      assert.ok(CASM_ENV_DROP_KEYS.includes(g), `missing git var: ${g}`);
    }
    assert.ok(CASM_ENV_DROP_PREFIXES.includes("DELEGATION_"));

    const guardSrc = readFileSync(
      new URL(
        "../home/dot_claude/hooks/implementations/document-workflow-guard.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const match =
      /const DELEGATION_LAUNCH_READONLY_VALUE_FLAGS = new Set\(\[([\s\S]*?)\]\);/.exec(
        guardSrc,
      );
    assert.ok(
      match,
      "document-workflow-guard.ts must define DELEGATION_LAUNCH_READONLY_VALUE_FLAGS",
    );
    const guardFlags = [...match[1].matchAll(/"([^"]+)"/g)].map(
      (entry) => entry[1],
    );
    assert.deepEqual(
      [...LAUNCH_READONLY_VALUE_FLAGS].sort(),
      guardFlags.sort(),
    );
    assert.deepEqual([...LAUNCH_WRITE_FLAGS].sort(), ["--in-place", "--write"]);
  });

  it("cleanGitEnv removes all GIT repo override variables", () => {
    const cleaned = cleanGitEnv({
      PATH: "/usr/bin",
      HOME: "/h",
      GIT_DIR: "/x",
      GIT_WORK_TREE: "/x",
      GIT_INDEX_FILE: "/x",
      GIT_COMMON_DIR: "/x",
      GIT_OBJECT_DIRECTORY: "/x",
      GIT_ALTERNATE_OBJECT_DIRECTORIES: "/x",
      GIT_NAMESPACE: "ns",
    });
    assert.equal(cleaned.PATH, "/usr/bin");
    assert.equal(cleaned.HOME, "/h");
    for (const key of [
      ...GIT_REPO_VARS,
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_NAMESPACE",
    ]) {
      assert.equal(cleaned[key], undefined);
    }
  });

  it("rejects all invalid CLI flags, paths, CASM_SELF, oversized briefs, and unsafe --out targets with exit 2 and 0 pendings", async () => {
    const fx = setupFixture();
    try {
      const symBrief = join(fx.root, "sym-brief.md");
      symlinkSync(fx.brief, symBrief);
      const emptyBrief = join(fx.root, "empty.md");
      writeFileSync(emptyBrief, "", "utf8");
      const hugeBrief = join(fx.root, "huge.md");
      writeFileSync(hugeBrief, "a".repeat(PROMPT_MAX_BYTES + 1), "utf8");
      const justBelowWithFooter = join(fx.root, "border.md");
      writeFileSync(
        justBelowWithFooter,
        "a".repeat(PROMPT_MAX_BYTES - 10),
        "utf8",
      );
      const symOut = join(fx.root, "sym-out.txt");
      const targetOut = join(fx.root, "real-out.txt");
      writeFileSync(targetOut, "old", "utf8");
      symlinkSync(targetOut, symOut);
      const hardOut1 = join(fx.root, "hard1.txt");
      const hardOut2 = join(fx.root, "hard2.txt");
      writeFileSync(hardOut1, "old", "utf8");
      linkSync(hardOut1, hardOut2);

      const base = [
        "--model",
        "gpt-6.1-terra",
        "--effort",
        "high",
        "--brief-file",
        fx.brief,
        "--dir",
        fx.repo,
      ];
      const badCases = [
        {
          label: "missing model",
          args: ["--effort", "high", "--brief-file", fx.brief],
        },
        { label: "unknown flag", args: [...base, "--bogus", "1"] },
        { label: "extra positional", args: [...base, "extra"] },
        { label: "duplicate flag", args: [...base, "--effort", "low"] },
        { label: "double dash token", args: [...base, "--", "--write"] },
        {
          label: "flag=value syntax",
          args: [
            "--model=gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            fx.brief,
          ],
        },
        { label: "write + in-place", args: [...base, "--write", "--in-place"] },
        {
          label: "cross harness model",
          args: [
            "--agent",
            "codex",
            "--model",
            "sonnet",
            "--effort",
            "high",
            "--brief-file",
            fx.brief,
            "--dir",
            fx.repo,
          ],
        },
        {
          label: "claude inherit model",
          args: [
            "--agent",
            "claude",
            "--model",
            "inherit",
            "--effort",
            "high",
            "--brief-file",
            fx.brief,
            "--dir",
            fx.repo,
          ],
        },
        {
          label: "bad effort",
          args: [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "turbo",
            "--brief-file",
            fx.brief,
            "--dir",
            fx.repo,
          ],
        },
        { label: "bad board", args: [...base, "--board", "ro"] },
        { label: "bad stall-sec", args: [...base, "--stall-sec", "5"] },
        { label: "CASM_SELF", args: base, extraEnv: { CASM_SELF: "claude:1" } },
        {
          label: "symlink brief",
          args: [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            symBrief,
            "--dir",
            fx.repo,
          ],
        },
        {
          label: "empty brief",
          args: [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            emptyBrief,
            "--dir",
            fx.repo,
          ],
        },
        {
          label: "oversized brief",
          args: [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            hugeBrief,
            "--dir",
            fx.repo,
          ],
        },
        {
          label: "footer overflows limit",
          args: [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            justBelowWithFooter,
            "--dir",
            fx.repo,
            "--write",
          ],
        },
        {
          label: "subdir dir",
          args: [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            fx.brief,
            "--dir",
            fx.sub,
          ],
          topLevel: fx.repo,
        },
        {
          label: "non-git dir",
          args: [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            fx.brief,
            "--dir",
            fx.root,
          ],
          topLevel: null,
        },
        {
          label: "out inside repo src",
          args: [...base, "--out", join(fx.sub, "a.ts")],
        },
        { label: "out symlink", args: [...base, "--out", symOut] },
        { label: "out hardlink", args: [...base, "--out", hardOut1] },
      ];

      for (const c of badCases) {
        let casmCalls = 0;
        const io = makeIo({ ...fx.env, ...c.extraEnv }, fx.repo);
        const code = await runLaunchWithIo(c.args, io, {
          passwdHome: fx.home,
          resolveGitTopLevel: () => ("topLevel" in c ? c.topLevel : fx.repo),
          runCasm: async () => {
            casmCalls += 1;
            return { code: 0, signal: null, stdout: "", stderr: "" };
          },
        });
        assert.equal(code, 2, `${c.label}: stderr=${io.getStderr()}`);
        assert.equal(casmCalls, 0, `${c.label}: casm must not run`);
        assert.equal(listPending(openStore(fx.env)).length, 0, c.label);
      }
    } finally {
      fx.cleanup();
    }
  });
});

describe("delegation launch: mode mapping, C2 monitor, signals, timeouts, and ledger", () => {
  it("handles read-only, --write (worktree), --in-place, and claude with full argv and footer rules", async () => {
    const fx = setupFixture();
    try {
      const scenarios = [
        {
          label: "codex read-only",
          args: [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            fx.brief,
            "--dir",
            fx.repo,
          ],
          wantModeFlag: "--read-only",
          wantMode: "read-only",
          wantHarness: "codex-cli",
          wantFooter: false,
          wantTimeoutArg: "1815",
        },
        {
          label: "codex --write worktree",
          args: [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            fx.brief,
            "--dir",
            fx.repo,
            "--write",
            "--timeout",
            "600",
          ],
          wantModeFlag: null,
          wantMode: "worktree",
          wantHarness: "codex-cli",
          wantFooter: true,
          wantTimeoutArg: "615",
        },
        {
          label: "codex --in-place",
          args: [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            fx.brief,
            "--dir",
            fx.repo,
            "--in-place",
          ],
          wantModeFlag: "--in-place",
          wantMode: "in-place",
          wantHarness: "codex-cli",
          wantFooter: true,
          wantTimeoutArg: "1815",
        },
        {
          label: "claude --write",
          args: [
            "--agent",
            "claude",
            "--model",
            "sonnet",
            "--effort",
            "high",
            "--brief-file",
            fx.brief,
            "--dir",
            fx.repo,
            "--write",
          ],
          wantModeFlag: null,
          wantMode: "worktree",
          wantHarness: "claude-cli",
          wantFooter: false,
          wantTimeoutArg: "1815",
        },
      ];

      for (const s of scenarios) {
        const calls = [];
        const io = makeIo(fx.env, fx.repo);
        let clock = 1_000_000;
        const code = await runLaunchWithIo(s.args, io, {
          passwdHome: fx.home,
          now: () => {
            clock += 500;
            return clock;
          },
          resolveGitTopLevel: () => fx.repo,
          runCasm: async (opts) => {
            calls.push(opts);
            assert.equal(opts.bin, join(fx.home, ".local/bin/casm"));
            assert.equal(opts.env.CASM_SRC, undefined);
            assert.equal(opts.env.XDG_STATE_HOME, undefined);
            assert.equal(opts.env.DOCUMENT_WORKFLOW_DIR, undefined);
            assert.equal(opts.env.CLAUDE_CODE_SESSION_ID, undefined);
            assert.equal(opts.env.CODEX_THREAD_ID, undefined);
            assert.equal(opts.env.DELEGATION_NOW, undefined);
            assert.equal(opts.env.GIT_DIR, undefined);
            assert.equal(opts.env.HOME, fx.home);
            if (opts.args[0] === "--help") {
              return { code: 0, signal: null, stdout: C2_HELP, stderr: "" };
            }
            if (opts.args[0] === "spawn") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: `${s.args.includes("claude") ? "claude" : "codex"}:casm-h1`,
                  status: "running",
                  mode: s.wantMode,
                }),
                stderr: "",
              };
            }
            if (opts.args[0] === "wait") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:11111111",
                  status: "done",
                  mode: s.wantMode,
                  reason: null,
                  worktree:
                    s.wantMode === "worktree"
                      ? {
                          path: "/tmp/wt",
                          branch: "casm/1234abcd",
                          base: "abc",
                          head: "def",
                          commits: 2,
                        }
                      : null,
                  result: "Implemented fix cleanly.",
                }),
                stderr: "",
              };
            }
            throw new Error(`unexpected subcommand: ${opts.args.join(" ")}`);
          },
        });
        assert.equal(code, 0, `${s.label}: stderr=${io.getStderr()}`);
        const spawnCall = calls.find((c) => c.args[0] === "spawn");
        assert.ok(spawnCall, s.label);
        const expectedAgent = s.args.includes("claude") ? "claude" : "codex";
        const expectedModel = s.args.includes("claude")
          ? "sonnet"
          : "gpt-6.1-terra";
        const expectedArgv = [
          "spawn",
          expectedAgent,
          "--model",
          expectedModel,
          "--effort",
          "high",
          ...(s.wantModeFlag ? [s.wantModeFlag] : []),
          "--board",
          "none",
          "--cwd",
          fx.repo,
          "--timeout",
          s.wantTimeoutArg,
          "--background",
          "--",
          "-",
        ];
        assert.deepEqual(spawnCall.args, expectedArgv, s.label);
        assert.equal(
          spawnCall.stdin?.includes("テスト実行の制約:") ?? false,
          s.wantFooter,
          s.label,
        );
        assert.match(io.getStderr(), /casm cancel/, s.label);
        assert.match(io.getStderr(), /delegation record d-/, s.label);
        assert.match(io.getStdout(), /^delegation: d-/m, s.label);
        assert.match(io.getStdout(), new RegExp(`^mode: ${s.wantMode}$`, "m"));
        assert.match(io.getStdout(), /Implemented fix cleanly\./, s.label);
      }

      const store = openStore(fx.env);
      const pendings = listPending(store);
      assert.equal(pendings.length, 4);
      assert.ok(pendings.every((p) => p.endReason === "answer"));
      assert.ok(pendings.every((p) => p.toolUseId.startsWith("launch-")));
      assert.equal(readLedger(store).rows.length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it("checks C2 before spawn and distinguishes C1-only vs spawn exit 2 vs schemaVersion missing", async () => {
    const fx = setupFixture();
    try {
      const base = [
        "--model",
        "gpt-6.1-terra",
        "--effort",
        "high",
        "--brief-file",
        fx.brief,
        "--dir",
        fx.repo,
      ];

      // 1. C1-only casm (--help lacks cancel): exits 1 before spawn, 0 pending.
      let spawnCount = 0;
      const ioC1 = makeIo(fx.env, fx.repo);
      const c1Code = await runLaunchWithIo(base, ioC1, {
        passwdHome: fx.home,
        resolveGitTopLevel: () => fx.repo,
        runCasm: async (opts) => {
          if (opts.args[0] === "--help") {
            return { code: 0, signal: null, stdout: C1_ONLY_HELP, stderr: "" };
          }
          spawnCount += 1;
          return { code: 0, signal: null, stdout: "{}", stderr: "" };
        },
      });
      assert.equal(c1Code, 1);
      assert.equal(spawnCount, 0);
      assert.match(ioC1.getStderr(), /chezmoi apply --refresh-externals/);

      // 2. C2 help present, spawn exits 2 with bad args: forwards casm stderr, exits 1 WITHOUT outdated hint.
      const ioExit2 = makeIo(fx.env, fx.repo);
      const exit2Code = await runLaunchWithIo(base, ioExit2, {
        passwdHome: fx.home,
        resolveGitTopLevel: () => fx.repo,
        runCasm: async (opts) => {
          if (opts.args[0] === "--help") {
            return { code: 0, signal: null, stdout: C2_HELP, stderr: "" };
          }
          return {
            code: 2,
            signal: null,
            stdout: "",
            stderr: "casm: Invalid --model foo\n",
          };
        },
      });
      assert.equal(exit2Code, 1);
      assert.match(ioExit2.getStderr(), /Invalid --model foo/);
      assert.doesNotMatch(
        ioExit2.getStderr(),
        /chezmoi apply --refresh-externals/,
      );

      // 3. spawn exits 0 without schemaVersion: rejects with outdated hint and 0 pendings.
      const ioNoVer = makeIo(fx.env, fx.repo);
      const noVerCode = await runLaunchWithIo(base, ioNoVer, {
        passwdHome: fx.home,
        resolveGitTopLevel: () => fx.repo,
        runCasm: async (opts) => {
          if (opts.args[0] === "--help") {
            return { code: 0, signal: null, stdout: C2_HELP, stderr: "" };
          }
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              handle: "codex:casm-1",
              status: "running",
            }),
            stderr: "",
          };
        },
      });
      assert.equal(noVerCode, 1);
      assert.match(ioNoVer.getStderr(), /chezmoi apply --refresh-externals/);
      assert.equal(listPending(openStore(fx.env)).length, 0);
    } finally {
      fx.cleanup();
    }
  });

  it("emits stall warning via C2 status.lastOutputAt and completes on later wait", async () => {
    const fx = setupFixture();
    try {
      const io = makeIo(fx.env, fx.repo);
      let nowMs = 1_000_000;
      let waitCount = 0;
      const code = await runLaunchWithIo(
        [
          "--model",
          "gpt-6.1-terra",
          "--effort",
          "high",
          "--brief-file",
          fx.brief,
          "--dir",
          fx.repo,
          "--stall-sec",
          "30",
        ],
        io,
        {
          passwdHome: fx.home,
          now: () => nowMs,
          resolveGitTopLevel: () => fx.repo,
          runCasm: async (opts) => {
            if (opts.args[0] === "--help") {
              return { code: 0, signal: null, stdout: C2_HELP, stderr: "" };
            }
            if (opts.args[0] === "spawn") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-stall",
                  status: "running",
                }),
                stderr: "",
              };
            }
            if (opts.args[0] === "wait") {
              waitCount += 1;
              if (waitCount === 1) {
                nowMs += 45_000;
                return {
                  code: 10,
                  signal: null,
                  stdout: JSON.stringify({
                    schemaVersion: 1,
                    handle: "codex:casm-stall",
                    status: "running",
                    lastOutputAt: new Date(1_000_000).toISOString(),
                  }),
                  stderr: "",
                };
              }
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-stall",
                  status: "done",
                  mode: "read-only",
                  reason: null,
                  result: "Recovered cleanly",
                }),
                stderr: "",
              };
            }
            if (opts.args[0] === "status") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-stall",
                  status: "running",
                  startedAt: new Date(1_000_000).toISOString(),
                  lastOutputAt: new Date(1_000_000).toISOString(),
                }),
                stderr: "",
              };
            }
            throw new Error(`unexpected ${opts.args.join(" ")}`);
          },
        },
      );
      assert.equal(code, 0);
      assert.match(io.getStderr(), /stall warning/);
      assert.match(io.getStderr(), /casm cancel codex:casm-stall/);
    } finally {
      fx.cleanup();
    }
  });

  it("cancels and closes aborted with 124 on launch timeout or casm reason=timeout", async () => {
    const fx = setupFixture();
    try {
      // 1. launch deadline expires -> calls cancel, returns 124, endReason=aborted.
      let cancelCalls = 0;
      const ioDeadline = makeIo(fx.env, fx.repo);
      let t = 5_000_000;
      const code1 = await runLaunchWithIo(
        [
          "--model",
          "gpt-6.1-terra",
          "--effort",
          "high",
          "--brief-file",
          fx.brief,
          "--dir",
          fx.repo,
          "--timeout",
          "20",
          "--stall-sec",
          "0",
        ],
        ioDeadline,
        {
          passwdHome: fx.home,
          now: () => t,
          resolveGitTopLevel: () => fx.repo,
          runCasm: async (opts) => {
            if (opts.args[0] === "--help") {
              return { code: 0, signal: null, stdout: C2_HELP, stderr: "" };
            }
            if (opts.args[0] === "spawn") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-t1",
                  status: "running",
                }),
                stderr: "",
              };
            }
            if (opts.args[0] === "wait") {
              t += 25_000;
              return {
                code: 10,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-t1",
                  status: "running",
                }),
                stderr: "",
              };
            }
            if (opts.args[0] === "status") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-t1",
                  status: "running",
                  startedAt: new Date(5_000_000).toISOString(),
                }),
                stderr: "",
              };
            }
            if (opts.args[0] === "cancel") {
              cancelCalls += 1;
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-t1",
                  status: "failed",
                  reason: "cancelled",
                }),
                stderr: "",
              };
            }
            throw new Error(`unexpected ${opts.args.join(" ")}`);
          },
        },
      );
      assert.equal(code1, 124);
      assert.equal(cancelCalls, 1);

      // 2. casm itself returns status=failed, reason=timeout -> returns 124, endReason=aborted.
      const ioCasmTimeout = makeIo(fx.env, fx.repo);
      const code2 = await runLaunchWithIo(
        [
          "--model",
          "gpt-6.1-terra",
          "--effort",
          "high",
          "--brief-file",
          fx.brief,
          "--dir",
          fx.repo,
          "--timeout",
          "20",
        ],
        ioCasmTimeout,
        {
          passwdHome: fx.home,
          resolveGitTopLevel: () => fx.repo,
          runCasm: async (opts) => {
            if (opts.args[0] === "--help") {
              return { code: 0, signal: null, stdout: C2_HELP, stderr: "" };
            }
            if (opts.args[0] === "spawn") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-t2",
                  status: "running",
                }),
                stderr: "",
              };
            }
            if (opts.args[0] === "wait") {
              return {
                code: 1,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-t2",
                  status: "failed",
                  mode: "read-only",
                  reason: "timeout",
                  result: null,
                }),
                stderr: "",
              };
            }
            throw new Error(`unexpected ${opts.args.join(" ")}`);
          },
        },
      );
      assert.equal(code2, 124);
      const pendings = listPending(openStore(fx.env));
      assert.equal(pendings.length, 2);
      assert.ok(pendings.every((p) => p.endReason === "aborted"));
    } finally {
      fx.cleanup();
    }
  });

  it("handles SIGINT, SIGTERM, SIGHUP cancellation, pre-handle abort, post-spawn error, sessionless runs, and safe --out", async () => {
    const fx = setupFixture();
    try {
      for (const [sig, expectCode] of [
        ["SIGINT", 130],
        ["SIGTERM", 143],
        ["SIGHUP", 129],
      ]) {
        let abortHandler = null;
        let cancelledHandle = null;
        const ioSig = makeIo(fx.env, fx.repo);
        const code = await runLaunchWithIo(
          [
            "--model",
            "gpt-6.1-terra",
            "--effort",
            "high",
            "--brief-file",
            fx.brief,
            "--dir",
            fx.repo,
          ],
          ioSig,
          {
            passwdHome: fx.home,
            resolveGitTopLevel: () => fx.repo,
            onAbortSignal: (fn) => {
              abortHandler = fn;
              return () => {};
            },
            runCasm: async (opts) => {
              if (opts.args[0] === "--help") {
                return { code: 0, signal: null, stdout: C2_HELP, stderr: "" };
              }
              if (opts.args[0] === "spawn") {
                return {
                  code: 0,
                  signal: null,
                  stdout: JSON.stringify({
                    schemaVersion: 1,
                    handle: `codex:${sig}`,
                    status: "running",
                  }),
                  stderr: "",
                };
              }
              if (opts.args[0] === "wait") {
                abortHandler?.(sig);
                return {
                  code: 10,
                  signal: null,
                  stdout: JSON.stringify({
                    schemaVersion: 1,
                    handle: `codex:${sig}`,
                    status: "running",
                  }),
                  stderr: "",
                };
              }
              if (opts.args[0] === "cancel") {
                cancelledHandle = opts.args[1];
                return {
                  code: 0,
                  signal: null,
                  stdout: JSON.stringify({
                    schemaVersion: 1,
                    handle: `codex:${sig}`,
                    status: "failed",
                    reason: "cancelled",
                  }),
                  stderr: "",
                };
              }
              throw new Error(`unexpected ${opts.args.join(" ")}`);
            },
          },
        );
        assert.equal(code, expectCode, sig);
        assert.equal(cancelledHandle, `codex:${sig}`, sig);
      }

      // Unexpected wait failure post-spawn: attempts cancel and closes pending with error.
      let cancelOnWaitErr = false;
      const ioWaitErr = makeIo(fx.env, fx.repo);
      const waitErrCode = await runLaunchWithIo(
        [
          "--model",
          "gpt-6.1-terra",
          "--effort",
          "high",
          "--brief-file",
          fx.brief,
          "--dir",
          fx.repo,
        ],
        ioWaitErr,
        {
          passwdHome: fx.home,
          resolveGitTopLevel: () => fx.repo,
          runCasm: async (opts) => {
            if (opts.args[0] === "--help") {
              return { code: 0, signal: null, stdout: C2_HELP, stderr: "" };
            }
            if (opts.args[0] === "spawn") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-err",
                  status: "running",
                }),
                stderr: "",
              };
            }
            if (opts.args[0] === "wait") {
              return {
                code: 1,
                signal: null,
                stdout: "not-json",
                stderr: "boom",
              };
            }
            if (opts.args[0] === "status") {
              return {
                code: 1,
                signal: null,
                stdout: "",
                stderr: "status err",
              };
            }
            if (opts.args[0] === "cancel") {
              cancelOnWaitErr = true;
              return { code: 0, signal: null, stdout: "{}", stderr: "" };
            }
            throw new Error(`unexpected ${opts.args.join(" ")}`);
          },
        },
      );
      assert.equal(waitErrCode, 1);
      assert.equal(cancelOnWaitErr, true);
      assert.match(ioWaitErr.getStderr(), /codex:casm-err/);

      const allPendings = listPending(openStore(fx.env));
      assert.equal(allPendings.length, 4);
      assert.equal(
        allPendings.filter((p) => p.endReason === "aborted").length,
        3,
      );
      assert.equal(
        allPendings.filter((p) => p.endReason === "error").length,
        1,
      );

      // Sessionless + --out inside .tmp/ (safe 0o600, no body in stdout).
      const outFile = join(fx.tmpInside, "result.md");
      writeFileSync(outFile, "previous long body", "utf8");
      chmodSync(outFile, 0o600);
      const sessionlessEnv = { ...fx.env };
      delete sessionlessEnv.CODEX_THREAD_ID;
      delete sessionlessEnv.CLAUDE_CODE_SESSION_ID;
      const ioOut = makeIo(sessionlessEnv, fx.repo);
      const outCode = await runLaunchWithIo(
        [
          "--model",
          "gpt-6.1-terra",
          "--effort",
          "high",
          "--brief-file",
          fx.brief,
          "--dir",
          fx.repo,
          "--out",
          outFile,
        ],
        ioOut,
        {
          passwdHome: fx.home,
          resolveGitTopLevel: () => fx.repo,
          runCasm: async (opts) => {
            if (opts.args[0] === "--help") {
              return { code: 0, signal: null, stdout: C2_HELP, stderr: "" };
            }
            if (opts.args[0] === "spawn") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-out",
                  status: "running",
                }),
                stderr: "",
              };
            }
            if (opts.args[0] === "wait") {
              return {
                code: 0,
                signal: null,
                stdout: JSON.stringify({
                  schemaVersion: 1,
                  handle: "codex:casm-out",
                  status: "done",
                  mode: "read-only",
                  reason: null,
                  result: "Short summary",
                }),
                stderr: "",
              };
            }
            throw new Error(`unexpected ${opts.args.join(" ")}`);
          },
        },
      );
      assert.equal(outCode, 0);
      assert.match(ioOut.getStderr(), /delegation: no session id/);
      assert.match(ioOut.getStdout(), new RegExp(`^out: ${outFile}$`, "m"));
      assert.doesNotMatch(ioOut.getStdout(), /Short summary/);
      assert.equal(readFileSync(outFile, "utf8"), "Short summary\n");
      assert.equal(statSync(outFile).mode & 0o777, 0o600);
    } finally {
      fx.cleanup();
    }
  });

  it("does not duplicate CODEX_WRITE_TEST_FOOTER when already present", () => {
    const withFooter = composeLaunchPrompt(
      `Do work\n\n${CODEX_WRITE_TEST_FOOTER}`,
      "codex",
      "worktree",
    );
    assert.equal(withFooter.split("テスト実行の制約:").length - 1, 1);
    const plainClaude = composeLaunchPrompt("Do work", "claude", "worktree");
    assert.equal(plainClaude.includes("テスト実行の制約:"), false);
  });
});
