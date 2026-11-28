import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  lutimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it, mock } from "node:test";
import { gate } from "../../lib/japanese-document-gate/gate.ts";
import type { GateDeps } from "../../lib/japanese-document-gate/gate.ts";
import {
  autoTrackable,
  gitDocumentCandidates,
  inWorkflowDir,
} from "../../lib/japanese-document-gate/discovery.ts";
import type {
  Candidates,
  RunGit,
} from "../../lib/japanese-document-gate/discovery.ts";
import { analyzePublication } from "../../lib/japanese-document-gate/publication.ts";
import { getHomeDir } from "../../lib/path-utils.ts";
import { main } from "../../../../dot_local/share/japanese-check/cli.ts";
import {
  checkerVersion,
  clearCheckerVersionCache,
  recordCheck,
  recordDecision,
  verify,
} from "../../../../dot_local/share/japanese-check/receipts.ts";
import type { DependencyEntry } from "../../../../dot_local/share/japanese-check/deps.ts";
import {
  defaultStateDir,
  digest,
} from "../../../../dot_local/share/japanese-check/state.ts";
import {
  readMark,
  saveSnapshot,
  track,
  tracked,
} from "../../../../dot_local/share/japanese-check/tracking.ts";
import { needsRuntime } from "../support/japanese-check-runtime.ts";
import { shellSingleQuote } from "../../lib/shell-quote.ts";

const itUnlessRoot = { skip: process.getuid?.() === 0 };

describe("Japanese document receipts and completion gate", () => {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "japanese-document-gate-")),
  );
  after(() => rmSync(root, { recursive: true, force: true }));
  let number = 0;
  function fixture() {
    const key = String(++number);
    const file = join(root, `${key}.md`);
    const stateDir = join(root, `state-${key}`);
    const content = "人が読むための説明です。\n";
    writeFileSync(file, content);
    const session = `session-${key}`;
    const deps: GateDeps = {
      stateDir,
      candidates: () => ({ ok: true, paths: [] }),
      now: () => 0,
    };
    const input = (
      event: string,
      tool = "Write",
      args: Record<string, unknown> = { file_path: file },
      extra: Record<string, unknown> = {},
    ) => ({
      hook_event_name: event,
      session_id: session,
      cwd: root,
      tool_name: tool,
      tool_input: args,
      ...extra,
    });
    return { file, stateDir, content, session, deps, input };
  }

  it("gives the steps on the first block and one line when the same documents block again", () => {
    const f = fixture();
    gate(f.input("PostToolUse"), f.deps);
    const first = String(gate(f.input("Stop"), f.deps)?.reason);
    const second = String(gate(f.input("Stop"), f.deps)?.reason);

    assert.ok(first.includes(`japanese-check check --brief '${f.file}'`));
    assert.ok(first.includes("review <文書> --hash <hash> --reason <理由>"));
    // The hash comes from check, and the session id is not needed to act.
    assert.ok(!first.includes("hash="));
    assert.ok(!first.includes(f.session));
    assert.ok(!first.includes("--artifact"));
    assert.ok(first.length - f.file.length * 2 < 260, String(first.length));

    assert.equal(second.split("\n").length, 1);
    assert.ok(second.includes(`japanese-check check --brief '${f.file}'`));
    assert.ok(second.length < first.length / 2);

    // A different pending set is news again.
    writeFileSync(f.file, "書き直した説明です。\n");
    const third = String(gate(f.input("Stop"), f.deps)?.reason);
    assert.ok(third.includes("review <文書>"));
  });

  it("mentions --artifact only when a Word, PDF or slide file is pending", () => {
    const f = fixture();
    const artifact = join(root, "report.pdf");
    writeFileSync(artifact, "抽出前の本体");
    const deps: GateDeps = {
      ...f.deps,
      verify: (file) => ({ status: "missing", hash: "-", receipt: null }),
    };
    track(artifact, f.session, f.stateDir);
    const reason = String(gate(f.input("Stop"), deps)?.reason);
    assert.ok(reason.includes("check --artifact <元ファイル>"));
  });

  it(
    "registers an edited Japanese document and prevents completion until a full check",
    needsRuntime,
    () => {
      const f = fixture();
      assert.equal(gate(f.input("PostToolUse"), f.deps), null);
      assert.equal(gate(f.input("Stop"), f.deps)?.decision, "block");
      recordCheck({
        file: f.file,
        expectedHash: digest(f.content),
        body: f.content,
        candidates: 0,
        stateDir: f.stateDir,
      });
      assert.equal(gate(f.input("Stop"), f.deps), null);
    },
  );

  it("invalidates receipts when the body changes, including after review", () => {
    const f = fixture();
    track(f.file, f.session, f.stateDir);
    recordCheck({
      file: f.file,
      expectedHash: digest(f.content),
      body: f.content,
      candidates: 1,
      stateDir: f.stateDir,
    });
    assert.equal(verify(f.file, f.stateDir).status, "needs-review");
    recordDecision(
      f.file,
      digest(f.content),
      "用語として定義しているため残す",
      "checked",
      f.stateDir,
    );
    assert.equal(verify(f.file, f.stateDir).status, "ready");
    writeFileSync(f.file, "変更した説明です。\n");
    assert.equal(verify(f.file, f.stateDir).status, "stale");
    assert.equal(gate(f.input("Stop"), f.deps)?.decision, "block");
    assert.throws(
      () =>
        recordDecision(
          f.file,
          digest(f.content),
          "以前の理由",
          "checked",
          f.stateDir,
        ),
      /変更/u,
    );
  });

  it("requires current-hash review and never promotes candidates merely because check succeeded", () => {
    const f = fixture();
    assert.throws(
      () =>
        recordDecision(
          f.file,
          digest(f.content),
          "理由",
          "checked",
          f.stateDir,
        ),
      /先に/u,
    );
    recordCheck({
      file: f.file,
      expectedHash: digest(f.content),
      body: f.content,
      candidates: 2,
      stateDir: f.stateDir,
    });
    assert.equal(verify(f.file, f.stateDir).status, "needs-review");
    assert.throws(
      () =>
        recordDecision(f.file, digest(f.content), " ", "checked", f.stateDir),
      /理由/u,
    );
    assert.throws(
      () =>
        recordCheck({
          file: f.file,
          expectedHash: digest("違う内容"),
          body: f.content,
          candidates: 0,
          stateDir: f.stateDir,
        }),
      /変更/u,
    );
  });

  it(
    "preserves an existing decision only for the exact same checked body",
    needsRuntime,
    () => {
      const f = fixture();
      recordCheck({
        file: f.file,
        expectedHash: digest(f.content),
        body: f.content,
        candidates: 1,
        stateDir: f.stateDir,
      });
      recordDecision(
        f.file,
        digest(f.content),
        "字義どおりの用法",
        "checked",
        f.stateDir,
      );
      assert.equal(
        recordCheck({
          file: f.file,
          expectedHash: digest(f.content),
          body: f.content,
          candidates: 1,
          stateDir: f.stateDir,
        }).status,
        "ready",
      );
      assert.equal(
        recordCheck({
          file: f.file,
          expectedHash: digest(f.content),
          body: "別の抽出テキスト",
          candidates: 1,
          stateDir: f.stateDir,
        }).status,
        "needs-review",
      );
      recordDecision(
        f.file,
        digest(f.content),
        "抽出テキストを確認",
        "checked",
        f.stateDir,
      );
      assert.equal(
        recordCheck({
          file: f.file,
          expectedHash: digest(f.content),
          body: "別の抽出テキスト",
          candidates: 1,
          stateDir: f.stateDir,
          comparisonHash: digest("別の原文"),
        }).status,
        "needs-review",
      );
    },
  );

  it("binds extracted text to the artifact bytes and invalidates on artifact changes", () => {
    const f = fixture();
    const artifact = join(root, `artifact-${number}.pdf`);
    writeFileSync(artifact, "binary-version-one");
    recordCheck({
      file: artifact,
      expectedHash: digest("binary-version-one"),
      body: f.content,
      candidates: 0,
      stateDir: f.stateDir,
    });
    assert.equal(verify(artifact, f.stateDir).status, "ready");
    writeFileSync(artifact, "binary-version-two");
    assert.equal(verify(artifact, f.stateDir).status, "stale");
  });

  it("lets unfinished drafts be reported but blocks their publication", () => {
    const f = fixture();
    track(f.file, f.session, f.stateDir);
    recordDecision(
      f.file,
      digest(f.content),
      "依存がなく検査できないため未検証の草稿",
      "draft",
      f.stateDir,
    );
    assert.equal(gate(f.input("Stop"), f.deps), null);
    const denial = gate(
      f.input("PreToolUse", "Bash", { command: "git push" }),
      f.deps,
    );
    assert.ok(JSON.stringify(denial).includes('"permissionDecision":"deny"'));
    assert.ok(JSON.stringify(denial).includes("draft"));
  });

  it("records explicit exclusions but invalidates them if a document later changes", () => {
    const f = fixture();
    track(f.file, f.session, f.stateDir);
    recordDecision(
      f.file,
      digest(f.content),
      "日本語のない成果物として確認",
      "excluded",
      f.stateDir,
    );
    assert.equal(gate(f.input("Stop"), f.deps), null);
    writeFileSync(f.file, "日本語の内容を追加。\n");
    assert.equal(gate(f.input("Stop"), f.deps)?.decision, "block");
  });

  it("attributes shell writes by the difference between this call's Pre and Post", () => {
    const f = fixture();
    const deps: GateDeps = {
      ...f.deps,
      candidates: () => ({ ok: true, paths: [f.file] }),
    };
    const bash = (event: string) =>
      f.input(
        event,
        "Bash",
        { command: "cat draft.md" },
        { tool_use_id: "t1" },
      );
    assert.equal(gate(bash("PreToolUse"), deps), null);
    assert.equal(gate(bash("PostToolUse"), deps), null);
    assert.equal(gate(f.input("Stop"), deps), null);
    const sed = (event: string) =>
      f.input(
        event,
        "Bash",
        { command: "sed draft.md" },
        { tool_use_id: "t2" },
      );
    gate(sed("PreToolUse"), deps);
    writeFileSync(f.file, "シェルで改稿した文書です。\n");
    assert.equal(gate(sed("PostToolUse"), deps), null);
    assert.equal(gate(f.input("Stop"), deps)?.decision, "block");
  });

  it("catches Codex patches and handles sessions independently", () => {
    const f = fixture();
    const patch = `*** Begin Patch\n*** Update File: ${f.file}\n@@\n-a\n+b\n*** End Patch`;
    assert.equal(
      gate(f.input("PostToolUse", "apply_patch", { command: patch }), f.deps),
      null,
    );
    assert.equal(
      gate({ ...f.input("Stop"), session_id: "other-session" }, f.deps),
      null,
    );
    assert.equal(gate(f.input("Stop"), f.deps)?.decision, "block");
  });

  it("ignores English-only files and agent-only instructions", () => {
    const f = fixture();
    writeFileSync(f.file, "Only English instructions.\n");
    assert.equal(gate(f.input("PostToolUse"), f.deps), null);
    const agentFile = join(root, "AGENTS.md");
    writeFileSync(agentFile, f.content);
    assert.equal(
      gate(f.input("PostToolUse", "Write", { file_path: agentFile }), f.deps),
      null,
    );
  });

  it("checks Japanese body files before posting and refuses inline unverified Japanese", () => {
    const f = fixture();
    assert.ok(
      JSON.stringify(
        gate(
          f.input("PreToolUse", "Bash", {
            command: `gh pr create --body-file '${f.file}'`,
          }),
          f.deps,
        ),
      ).includes('"permissionDecision":"deny"'),
    );
    assert.ok(
      JSON.stringify(
        gate(
          f.input("PreToolUse", "Bash", {
            command: 'gh issue create --body "日本語の本文"',
          }),
          f.deps,
        ),
      ).includes('"permissionDecision":"deny"'),
    );
  });

  it("stores hashes and reasons instead of source text, and hashes session ids", () => {
    const f = fixture();
    recordCheck({
      file: f.file,
      expectedHash: digest(f.content),
      body: f.content,
      candidates: 0,
      stateDir: f.stateDir,
    });
    const paths = readdirSync(join(f.stateDir, "receipts"));
    assert.equal(paths.length, 1);
    const saved = readFileSync(
      join(f.stateDir, "receipts", paths[0] ?? ""),
      "utf8",
    );
    assert.ok(!saved.includes(f.content.trim()));
    assert.ok(saved.includes(checkerVersion().hash));
    track(f.file, "../../untrusted-session", f.stateDir);
    assert.equal(readdirSync(join(f.stateDir, "sessions")).length, 1);
  });
});

/**
 * The nearest directory at or above `start` whose `.git` is a file or a
 * directory holding HEAD, or null. Every ancestor up to `/` is checked,
 * whatever filesystem it is on. An empty `.git` directory is skipped: Codex's
 * workspace-write sandbox leaves one under `/tmp` as a mount target, and git
 * ignores it. Asking git instead is not allowed here: unit tests must not
 * start git (README_TESTING.md, rule (g)).
 */
function repositoryAbove(start: string): string | null {
  for (let d = start; ; d = dirname(d)) {
    const dotGit = join(d, ".git");
    if (existsSync(dotGit)) {
      const stat = lstatSync(dotGit);
      if (stat.isFile() || existsSync(join(dotGit, "HEAD"))) return d;
    }
    if (dirname(d) === d) return null;
  }
}

describe("repositoryAbove (the entry tests' guard)", () => {
  const base = realpathSync(
    mkdtempSync(join(tmpdir(), "japanese-document-gate-guard-")),
  );
  after(() => rmSync(base, { recursive: true, force: true }));

  function fixture(
    name: string,
    files: Record<string, string>,
    dirs: string[],
  ) {
    const root = join(base, name);
    for (const d of dirs) mkdirSync(join(root, d), { recursive: true });
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
    return root;
  }

  it("does not stop at an empty `.git` directory", () => {
    const root = fixture("empty", {}, [".git", "sub"]);
    assert.equal(repositoryAbove(join(root, "sub")), null);
  });

  it("does not stop at a `.git` directory without HEAD", () => {
    const root = fixture("config-only", { ".git/config": "[core]\n" }, ["sub"]);
    assert.equal(repositoryAbove(join(root, "sub")), null);
  });

  it("stops at a `.git` file", () => {
    const root = fixture("file", { ".git": "gitdir: /elsewhere\n" }, ["sub"]);
    assert.equal(repositoryAbove(join(root, "sub")), root);
  });

  it("stops at a `.git` directory holding HEAD", () => {
    const root = fixture("head", { ".git/HEAD": "ref: refs/heads/main\n" }, [
      "sub",
    ]);
    assert.equal(repositoryAbove(join(root, "sub")), root);
  });

  it("walks past an empty `.git` to a repository above it", () => {
    const root = fixture("nested", { ".git/HEAD": "ref: refs/heads/main\n" }, [
      "e/.git",
      "e/f",
    ]);
    assert.equal(repositoryAbove(join(root, "e", "f")), root);
  });
});

describe("japanese-document-gate entry", () => {
  const entry = fileURLToPath(
    new URL("../../implementations/japanese-document-gate.ts", import.meta.url),
  );
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), "japanese-document-gate-entry-")),
  );
  after(() => rmSync(dir, { recursive: true, force: true }));

  function launch(stdin: string) {
    // On Bash events the gate runs `git rev-parse` and then `git status` in
    // the cwd; refuse to run where that would reach a real repository. The
    // events sent here (Stop, malformed input) never reach git, so this only
    // guards against a future test that sends a Bash event. Git variables
    // that pick another repository (GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR)
    // are already removed by preload-test-env.mjs.
    const repository = repositoryAbove(dir);
    assert.equal(repository, null, `repository at ${repository} above ${dir}`);
    return spawnSync("bun", [entry], {
      input: stdin,
      encoding: "utf8",
      cwd: dir,
      env: { ...process.env, HOME: dir },
      timeout: 15000,
    });
  }

  it("prints {} for a Stop event with nothing tracked", () => {
    const result = launch(
      JSON.stringify({ hook_event_name: "Stop", session_id: "s", cwd: dir }),
    );
    assert.equal(result.status, 0);
    assert.equal(result.stdout, "{}\n");
  });

  it("reports a systemMessage when the input is not JSON", () => {
    const result = launch("not json");
    assert.equal(result.status, 0);
    const lines = result.stdout.split("\n").filter(Boolean);
    assert.equal(lines.length, 1);
    const output: unknown = JSON.parse(lines[0] ?? "");
    assert.ok(
      output && typeof output === "object" && "systemMessage" in output,
    );
    assert.ok(!("decision" in output));
    assert.ok(!JSON.stringify(output).includes("permissionDecision"));
  });
});

describe("Codex writable roots and japanese-check state setup", () => {
  const scriptTemplate = fileURLToPath(
    new URL(
      "../../../../.chezmoiscripts/run_after_10-create-japanese-check-state.sh.tmpl",
      import.meta.url,
    ),
  );
  const codexConfig = fileURLToPath(
    new URL("../../../../dot_codex/.config.toml", import.meta.url),
  );

  function renderScript(): string {
    return readFileSync(scriptTemplate, "utf8")
      .replace('{{ if ne .chezmoi.os "windows" -}}\n', "")
      .replace(/\{\{ end -\}\}\s*$/u, "");
  }

  function runScript(home: string, xdgStateHome = "") {
    const checker = join(home, ".local/share/japanese-check");
    mkdirSync(checker, { recursive: true });
    writeFileSync(
      join(checker, "state.ts"),
      readFileSync(
        new URL(
          "../../../../dot_local/share/japanese-check/state.ts",
          import.meta.url,
        ),
      ),
    );
    // The script resolves node with `mise -C "$HOME" which node`. With HOME
    // swapped, the real mise sees neither the global config nor its installs
    // (and CI may have no mise), so stand in for it with the node running the
    // test. Only that exact call is answered, so a changed call fails here.
    const stubBin = join(home, "mise-stub-bin");
    mkdirSync(stubBin, { recursive: true });
    writeFileSync(
      join(stubBin, "mise"),
      [
        "#!/bin/sh",
        `if [ "$#" -eq 4 ] && [ "$1" = -C ] && [ "$2" = "$HOME" ] && [ "$3" = which ] && [ "$4" = node ]; then`,
        `  printf '%s\\n' ${JSON.stringify(process.execPath)}`,
        "  exit 0",
        "fi",
        'echo "unexpected mise call: $*" >&2',
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return spawnSync("bash", ["-c", renderScript()], {
      cwd: home,
      encoding: "utf8",
      env: {
        ...process.env,
        HOME: home,
        XDG_STATE_HOME: xdgStateHome,
        PATH: `${stubBin}${delimiter}${process.env.PATH ?? ""}`,
      },
    });
  }

  it("adds the state directory to writable roots and preserves the existing roots", () => {
    const home = process.env.HOME ?? "";
    const rendered = readFileSync(codexConfig, "utf8")
      .replaceAll("__CHEZMOI_HOME__", home)
      .replaceAll(
        "__JAPANESE_CHECK_STATE_DIR__",
        join(home, ".local/state/japanese-check"),
      )
      .replaceAll(
        "__SHARED_TMP_STORE_DIR__",
        join(home, ".local/state/shared-tmp"),
      );
    const rootsBlock = /writable_roots = \[([\s\S]*?)\]/u.exec(rendered)?.[1];
    assert.ok(rootsBlock);
    const roots = [...rootsBlock.matchAll(/^\s*'([^']+)',?\s*$/gmu)].map(
      (match) => match[1],
    );

    assert.deepEqual(roots, [
      join(home, ".cache/mise"),
      join(home, ".local/share/agent-learnings/.state/codex"),
      join(home, ".local/state/japanese-check"),
      join(home, ".local/state/shared-tmp"),
      join(home, ".local/state/yomiyasu"),
    ]);
  });

  it("creates a private state directory and leaves its contents on rerun", () => {
    const home = realpathSync(
      mkdtempSync(join(tmpdir(), "japanese-check-state-home-")),
    );
    try {
      const first = runScript(home);
      assert.equal(first.status, 0, first.stderr);
      const stateDir = join(home, ".local/state/japanese-check");
      assert.equal(lstatSync(stateDir).mode & 0o777, 0o700);
      writeFileSync(join(stateDir, "keep.json"), "keep");

      const second = runScript(home);
      assert.equal(second.status, 0, second.stderr);
      assert.equal(readFileSync(join(stateDir, "keep.json"), "utf8"), "keep");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("moves legacy records into an absolute XDG state directory and is retryable", () => {
    const home = realpathSync(
      mkdtempSync(join(tmpdir(), "japanese-check-state-migrate-")),
    );
    try {
      const previous = join(home, ".claude/state/japanese-check");
      const stateHome = join(home, "custom state");
      const current = join(stateHome, "japanese-check");
      mkdirSync(join(previous, "receipts"), { recursive: true });
      writeFileSync(join(previous, "receipts", "keep.json"), "keep");
      mkdirSync(current, { recursive: true });

      for (let attempt = 0; attempt < 2; attempt++) {
        const result = runScript(home, stateHome);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          readFileSync(join(current, "receipts", "keep.json"), "utf8"),
          "keep",
        );
        assert.equal(lstatSync(current).mode & 0o777, 0o700);
      }
      assert.throws(() => lstatSync(previous), { code: "ENOENT" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("preserves both stores when the destination already contains records", () => {
    const home = realpathSync(
      mkdtempSync(join(tmpdir(), "japanese-check-state-conflict-")),
    );
    try {
      const previous = join(home, ".claude/state/japanese-check");
      const current = join(home, ".local/state/japanese-check");
      mkdirSync(previous, { recursive: true });
      mkdirSync(current, { recursive: true });
      writeFileSync(join(previous, "record.json"), "old");
      writeFileSync(join(current, "record.json"), "new");

      const result = runScript(home, "relative-is-ignored");
      assert.notEqual(result.status, 0, result.stdout);
      assert.equal(readFileSync(join(previous, "record.json"), "utf8"), "old");
      assert.equal(readFileSync(join(current, "record.json"), "utf8"), "new");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("fails on a symlinked state directory without writing through it", () => {
    const home = realpathSync(
      mkdtempSync(join(tmpdir(), "japanese-check-state-symlink-")),
    );
    try {
      const stateParent = join(home, ".claude/state");
      const target = join(home, "target");
      mkdirSync(stateParent, { recursive: true });
      mkdirSync(target);
      symlinkSync(target, join(stateParent, "japanese-check"));

      const result = runScript(home);
      assert.notEqual(result.status, 0, result.stdout);
      assert.deepEqual(readdirSync(target), []);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("fails on a regular file at the state directory path", () => {
    const home = realpathSync(
      mkdtempSync(join(tmpdir(), "japanese-check-state-file-")),
    );
    try {
      const stateParent = join(home, ".claude/state");
      const statePath = join(stateParent, "japanese-check");
      mkdirSync(stateParent, { recursive: true });
      writeFileSync(statePath, "keep");

      const result = runScript(home);
      assert.notEqual(result.status, 0, result.stdout);
      assert.equal(readFileSync(statePath, "utf8"), "keep");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("japanese-document-gate recovery, attribution, exclusion and publication", () => {
  // 追跡は realpath で記録するので、macOS の /var → /private/var をここで揃える。
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "japanese-document-gate-more-")),
  );
  after(() => rmSync(root, { recursive: true, force: true }));
  let number = 0;

  function setup(fixedSession?: string) {
    const key = String(++number);
    const dir = join(root, `case-${key}`);
    mkdirSync(dir);
    const stateDir = join(dir, "state");
    const session = fixedSession ?? `session-${key}`;
    let candidates: Candidates = { ok: true, paths: [] };
    const deps: GateDeps = {
      stateDir,
      candidates: () => candidates,
      now: () => 0,
    };
    const input = (
      event: string,
      tool: string,
      args: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => ({
      hook_event_name: event,
      session_id: session,
      cwd: dir,
      tool_name: tool,
      tool_input: args,
      ...extra,
    });
    const stop = () => input("Stop", "", {});
    const document = (name: string, text = "日本語の文書です。\n") => {
      const path = join(dir, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
      return path;
    };
    const bash = (event: string, id: string | undefined, cmd = "true") =>
      input(
        event,
        "Bash",
        { command: cmd },
        id === undefined ? {} : { tool_use_id: id },
      );
    return {
      dir,
      stateDir,
      session,
      deps,
      input,
      stop,
      document,
      bash,
      setCandidates: (value: Candidates) => {
        candidates = value;
      },
      trackedPaths: () => tracked(session, stateDir).paths,
    };
  }
  const denied = (output: unknown) =>
    JSON.stringify(output).includes('"permissionDecision":"deny"');

  describe("corrupt records", () => {
    it("treats a broken receipt as stale and recoverable by a new check", () => {
      const s = setup();
      const file = s.document("a.md");
      track(file, s.session, s.stateDir);
      recordCheck({
        file,
        expectedHash: digest(readFileSync(file)),
        body: "x",
        candidates: 0,
        stateDir: s.stateDir,
      });
      const [name] = readdirSync(join(s.stateDir, "receipts"));
      writeFileSync(join(s.stateDir, "receipts", name ?? ""), "{");
      const result = verify(file, s.stateDir);
      assert.equal(result.status, "stale");
      assert.equal(result.corrupt, true);
      const stop = gate(s.stop(), s.deps);
      assert.equal(stop?.decision, "block");
      assert.match(
        String(stop?.reason),
        /記録が壊れている（check で作り直せる）/u,
      );
      recordCheck({
        file,
        expectedHash: digest(readFileSync(file)),
        body: "x",
        candidates: 0,
        stateDir: s.stateDir,
      });
      assert.equal(verify(file, s.stateDir).status, "ready");
    });

    it("removes a broken tracking entry and reports it on PostToolUse", () => {
      const s = setup();
      const good = s.document("good.md");
      const bad = s.document("bad.md");
      track(good, s.session, s.stateDir);
      track(bad, s.session, s.stateDir);
      const documents = join(
        s.stateDir,
        "sessions",
        digest(s.session),
        "documents",
      );
      writeFileSync(join(documents, `${digest(bad)}.json`), "{");
      const post = gate(
        s.input("PostToolUse", "Write", { file_path: join(s.dir, "none.txt") }),
        s.deps,
      );
      const text = JSON.stringify(post);
      assert.ok(text.includes("壊れた追跡項目を 1 件消した"));
      assert.deepEqual(readdirSync(documents), [`${digest(good)}.json`]);
      // The entry is gone now, so a second pass only reports the document.
      assert.ok(
        !JSON.stringify(gate(s.stop(), s.deps)).includes("壊れた追跡項目"),
      );
    });

    it("reports a removed broken entry on Stop too", () => {
      const s = setup();
      const good = s.document("good.md");
      track(good, s.session, s.stateDir);
      const documents = join(
        s.stateDir,
        "sessions",
        digest(s.session),
        "documents",
      );
      writeFileSync(join(documents, "broken.json"), "{");
      const stop = gate(s.stop(), s.deps);
      assert.equal(stop?.decision, "block");
      assert.ok(String(stop?.reason).includes("good.md"));
      assert.ok(String(stop?.reason).includes("壊れた追跡項目を 1 件消した"));
    });
  });

  describe("Bash attribution", () => {
    it("claims only what changed between this call's Pre and Post", () => {
      const s = setup();
      const a = s.document("a.md", "第一版です。\n");
      writeFileSync(a, "他のセッションの第二版です。\n");
      s.setCandidates({ ok: true, paths: [a] });
      gate(s.bash("PreToolUse", "t1"), s.deps);
      gate(s.bash("PostToolUse", "t1"), s.deps);
      assert.deepEqual(s.trackedPaths(), []);
    });

    it("tracks a new document, a changed one, and skips a removed one", () => {
      const s = setup();
      const a = s.document("a.md", "第一版です。\n");
      const gone = s.document("gone.md");
      s.setCandidates({ ok: true, paths: [] });
      gate(s.bash("PreToolUse", "t1"), s.deps);
      const b = s.document("b.md");
      s.setCandidates({ ok: true, paths: [b] });
      gate(s.bash("PostToolUse", "t1"), s.deps);
      assert.deepEqual(s.trackedPaths(), [b]);

      s.setCandidates({ ok: true, paths: [a, gone] });
      gate(s.bash("PreToolUse", "t2"), s.deps);
      writeFileSync(a, "第二版です。\n");
      rmSync(gone);
      gate(s.bash("PostToolUse", "t2"), s.deps);
      assert.deepEqual(s.trackedPaths().sort(), [a, b].sort());
    });

    it(
      "skips an unreadable document and keeps the others",
      itUnlessRoot,
      () => {
        const s = setup();
        const a = s.document("a.md", "第一版です。\n");
        const b = s.document("b.md", "第一版です。\n");
        s.setCandidates({ ok: true, paths: [a, b] });
        gate(s.bash("PreToolUse", "t1"), s.deps);
        chmodSync(a, 0o000);
        writeFileSync(b, "第二版です。\n");
        try {
          gate(s.bash("PostToolUse", "t1"), s.deps);
        } finally {
          chmodSync(a, 0o644);
        }
        assert.deepEqual(s.trackedPaths(), [b]);
      },
    );

    it("does not track without a tool_use_id and notifies once per session", () => {
      const s = setup();
      const a = s.document("a.md");
      s.setCandidates({ ok: true, paths: [a] });
      assert.equal(gate(s.bash("PreToolUse", undefined), s.deps), null);
      const first = gate(s.bash("PostToolUse", undefined), s.deps);
      assert.match(JSON.stringify(first), /特定できませんでした/u);
      assert.equal(gate(s.bash("PreToolUse", undefined), s.deps), null);
      assert.equal(gate(s.bash("PostToolUse", undefined), s.deps), null);
      assert.deepEqual(s.trackedPaths(), []);
    });

    it("names this session's ID in the notice, and track with it adds the document to that session only", () => {
      const s = setup("sess-A");
      const a = s.document("a.md");
      s.setCandidates({ ok: true, paths: [a] });
      gate(s.bash("PreToolUse", undefined), s.deps);
      const text = JSON.stringify(
        gate(s.bash("PostToolUse", undefined), s.deps),
      );
      assert.match(text, /--session sess-A/u);
      assert.ok(!text.includes("<session_id>"));
      track(a, "sess-A", s.stateDir);
      assert.deepEqual(tracked("sess-A", s.stateDir).paths, [a]);
      assert.deepEqual(tracked("sess-B", s.stateDir).paths, []);
    });

    it("does not track when the Pre listing failed", () => {
      const s = setup();
      s.setCandidates({ ok: false, reason: "timeout" });
      gate(s.bash("PreToolUse", "t1"), s.deps);
      const c = s.document("c.md");
      s.setCandidates({ ok: true, paths: [c] });
      const post = gate(s.bash("PostToolUse", "t1"), s.deps);
      assert.match(JSON.stringify(post), /特定できませんでした/u);
      assert.deepEqual(s.trackedPaths(), []);
    });

    it("drops the snapshot and notifies when the Post listing failed", () => {
      const s = setup();
      s.setCandidates({ ok: true, paths: [] });
      gate(s.bash("PreToolUse", "t1"), s.deps);
      const snapshots = join(
        s.stateDir,
        "sessions",
        digest(s.session),
        "snapshots",
      );
      assert.equal(readdirSync(snapshots).length, 1);
      s.setCandidates({ ok: false, reason: "git" });
      const post = gate(s.bash("PostToolUse", "t1"), s.deps);
      assert.match(JSON.stringify(post), /特定できませんでした/u);
      assert.equal(readdirSync(snapshots).length, 0);
      assert.deepEqual(s.trackedPaths(), []);
    });

    it("treats a broken snapshot as absent and deletes it", () => {
      const s = setup();
      s.setCandidates({ ok: true, paths: [] });
      gate(s.bash("PreToolUse", "t1"), s.deps);
      const snapshots = join(
        s.stateDir,
        "sessions",
        digest(s.session),
        "snapshots",
      );
      const [name] = readdirSync(snapshots);
      writeFileSync(join(snapshots, name ?? ""), "{");
      s.setCandidates({ ok: true, paths: [s.document("c.md")] });
      const post = gate(s.bash("PostToolUse", "t1"), s.deps);
      assert.match(JSON.stringify(post), /特定できませんでした/u);
      assert.equal(readdirSync(snapshots).length, 0);
      assert.deepEqual(s.trackedPaths(), []);
    });

    it("compares each call with its own snapshot, and a repeated Pre replaces it", () => {
      const s = setup();
      const a = s.document("a.md", "第一版です。\n");
      const b = s.document("b.md", "第一版です。\n");
      s.setCandidates({ ok: true, paths: [a] });
      gate(s.bash("PreToolUse", "t1"), s.deps);
      s.setCandidates({ ok: true, paths: [b] });
      gate(s.bash("PreToolUse", "t2"), s.deps);
      writeFileSync(a, "第二版です。\n");
      s.setCandidates({ ok: true, paths: [a] });
      gate(s.bash("PostToolUse", "t1"), s.deps);
      assert.deepEqual(s.trackedPaths(), [a]);
      writeFileSync(b, "第二版です。\n");
      s.setCandidates({ ok: true, paths: [b] });
      gate(s.bash("PostToolUse", "t2"), s.deps);
      assert.deepEqual(s.trackedPaths().sort(), [a, b].sort());

      const c = s.document("c.md", "第一版です。\n");
      s.setCandidates({ ok: true, paths: [] });
      gate(s.bash("PreToolUse", "t3"), s.deps);
      s.setCandidates({ ok: true, paths: [c] });
      gate(s.bash("PreToolUse", "t3"), s.deps);
      s.setCandidates({ ok: true, paths: [c] });
      gate(s.bash("PostToolUse", "t3"), s.deps);
      assert.ok(!s.trackedPaths().includes(c));
    });

    it("hashes a hostile tool_use_id and writes nothing outside the state directory", () => {
      const s = setup();
      s.setCandidates({ ok: true, paths: [] });
      gate(s.bash("PreToolUse", "../../x"), s.deps);
      const snapshots = join(
        s.stateDir,
        "sessions",
        digest(s.session),
        "snapshots",
      );
      const names = readdirSync(snapshots);
      assert.equal(names.length, 1);
      assert.match(names[0] ?? "", /^[0-9a-f]{64}\.json$/u);
      assert.deepEqual(readdirSync(s.dir), ["state"]);
      assert.equal(existsSync(join(s.stateDir, "sessions", "x")), false);
    });

    it("keeps every state directory 0700 and every file 0600", () => {
      const s = setup();
      const a = s.document("a.md");
      recordCheck({
        file: a,
        expectedHash: digest(readFileSync(a)),
        body: "x",
        candidates: 1,
        stateDir: s.stateDir,
      });
      track(a, s.session, s.stateDir);
      s.setCandidates({ ok: true, paths: [] });
      gate(s.bash("PreToolUse", "t1"), s.deps);
      const walk = (dir: string): string[] =>
        readdirSync(dir).flatMap((name) => {
          const path = join(dir, name);
          return lstatSync(path).isDirectory() ? [path, ...walk(path)] : [path];
        });
      const inspect = () => {
        const all = walk(s.stateDir);
        assert.ok(all.some((path) => path.includes("snapshots")));
        for (const path of all) {
          const mode = lstatSync(path).mode & 0o777;
          assert.equal(
            mode,
            lstatSync(path).isDirectory() ? 0o700 : 0o600,
            path,
          );
        }
      };
      inspect();
      gate(s.bash("PostToolUse", "none"), s.deps);
      gate(s.input("PostToolUse", "Write", { file_path: a }), s.deps);
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      for (const path of walk(s.stateDir)) {
        const mode = lstatSync(path).mode & 0o777;
        assert.equal(mode, lstatSync(path).isDirectory() ? 0o700 : 0o600, path);
      }
    });
  });

  describe("git candidates with an injected runner", () => {
    function runner(replies: Array<Partial<ReturnType<RunGit>>>): {
      run: RunGit;
      calls: string[][];
    } {
      const calls: string[][] = [];
      const run: RunGit = (args) => {
        calls.push(args);
        return {
          status: 0,
          stdout: "",
          stderr: "",
          timedOut: false,
          ...(replies[calls.length - 1] ?? {}),
        };
      };
      return { run, calls };
    }

    it("resolves porcelain paths against the repository root", () => {
      const s = setup();
      s.document("repo/docs/a.md");
      mkdirSync(join(s.dir, "repo", "sub"));
      const repo = join(s.dir, "repo");
      const { run, calls } = runner([
        { stdout: `${repo}\n` },
        { stdout: "?? docs/a.md\0" },
      ]);
      const result = gitDocumentCandidates(join(repo, "sub"), run);
      assert.deepEqual(result, {
        ok: true,
        paths: [join(repo, "docs", "a.md")],
      });
      assert.deepEqual(calls[0]?.slice(0, 5), [
        "--no-optional-locks",
        "-C",
        join(repo, "sub"),
        "-c",
        "core.fsmonitor=",
      ]);
      assert.ok(calls[1]?.includes("--untracked-files=all"));
    });

    it("treats a non-repository as having no candidates", () => {
      const { run } = runner([
        { status: 128, stderr: "fatal: not a git repository (or any parent)" },
      ]);
      assert.deepEqual(gitDocumentCandidates("/nowhere", run), {
        ok: true,
        paths: [],
      });
    });

    it("reports a timeout from either call and an unstartable git", () => {
      assert.deepEqual(
        gitDocumentCandidates(
          "/r",
          runner([{ status: null, timedOut: true }]).run,
        ),
        { ok: false, reason: "timeout" },
      );
      assert.deepEqual(
        gitDocumentCandidates(
          "/r",
          runner([{ stdout: "/r\n" }, { status: null, timedOut: true }]).run,
        ),
        { ok: false, reason: "timeout" },
      );
      assert.deepEqual(
        gitDocumentCandidates(
          "/r",
          runner([{ status: null, timedOut: false }]).run,
        ),
        { ok: false, reason: "git" },
      );
    });

    it("does not start the second call once the first used the whole deadline", () => {
      const { run, calls } = runner([{ stdout: "/r\n" }]);
      let now = 0;
      const result = gitDocumentCandidates("/r", run, 100, () => (now += 100));
      assert.deepEqual(result, { ok: false, reason: "timeout" });
      assert.equal(calls.length, 1);
    });
  });

  describe("workflow directory exclusion", () => {
    it("recognises .tmp/sessions only as adjacent path segments", () => {
      assert.equal(inWorkflowDir("/r/.tmp/sessions/ab/spec.md"), true);
      assert.equal(inWorkflowDir("/r/.tmp/sessionsX/a.md"), false);
      assert.equal(inWorkflowDir("/r/docs/sessions/a.md"), false);
      assert.equal(inWorkflowDir("/r/.tmp/docs/sessions/a.md"), false);
    });

    it("does not track workflow documents but tracks lookalikes", () => {
      const s = setup();
      const workflow = s.document(".tmp/sessions/abcd1234/spec.md");
      const lookalike = s.document(".tmp/sessionsX/a.md");
      const docs = s.document("docs/sessions/a.md");
      for (const file of [workflow, lookalike, docs])
        gate(s.input("PostToolUse", "Write", { file_path: file }), s.deps);
      assert.deepEqual(s.trackedPaths().sort(), [lookalike, docs].sort());
    });

    it("normalises a path with .. before the test", () => {
      const s = setup();
      const real = s.document("docs/a.md");
      s.document(".tmp/sessions/placeholder.md");
      gate(
        s.input("PostToolUse", "Write", {
          file_path: join(s.dir, ".tmp/sessions/../../docs/a.md"),
        }),
        s.deps,
      );
      assert.deepEqual(s.trackedPaths(), [real]);
    });

    it("skips an already tracked workflow document on Stop and publication", () => {
      const s = setup();
      const plan = s.document(".tmp/sessions/abcd1234/plan.md");
      track(plan, s.session, s.stateDir);
      assert.equal(gate(s.stop(), s.deps), null);
      const body = s.document(".tmp/sessions/abcd1234/body.md");
      const push = s.input("PreToolUse", "Bash", {
        command: `gh pr create --body-file ${body}`,
      });
      assert.equal(gate(push, s.deps), null);
    });

    it(
      "still checks a workflow document when the CLI is run by hand",
      needsRuntime,
      async () => {
        const s = setup();
        const spec = s.document(".tmp/sessions/abcd1234/spec.md");
        const output = mock.method(console, "log", () => {});
        try {
          await main(["check", spec], { stateDir: s.stateDir });
        } finally {
          output.mock.restore();
        }
        assert.notEqual(verify(spec, s.stateDir).status, "missing");
      },
    );
  });

  describe("publication commands", () => {
    it("ignores publication words inside other commands", () => {
      assert.equal(
        analyzePublication('echo "git commit -m 日本語"', "/").publishing,
        false,
      );
      const api = analyzePublication("gh api repos/x/y -F body=日本語", "/");
      assert.equal(api.publishing, false);
      assert.equal(api.unverifiedJapaneseBody, false);
    });

    it("denies inline Japanese in every flag spelling", () => {
      const s = setup();
      for (const command of [
        'git commit -am "日本語の本文"',
        'git commit -a -m "日本語"',
        'git commit -m"日本語"',
        "git commit --message=日本語",
        'git -C /repo commit -m "日本語"',
        'gh pr create -b "日本語"',
        'gh issue comment 1 --body "日本語"',
        "gh pr edit 1 --body=日本語",
      ]) {
        assert.ok(
          denied(gate(s.input("PreToolUse", "Bash", { command }), s.deps)),
          command,
        );
      }
    });

    it("does not read words after --", () => {
      const s = setup();
      for (const command of [
        'git commit -m "fix typo" -- 日本語.md',
        "gh issue create --title x -- -b 日本語",
      ])
        assert.equal(
          gate(s.input("PreToolUse", "Bash", { command }), s.deps),
          null,
          command,
        );
    });

    it("denies a heredoc body read from stdin when the command has Japanese", () => {
      const s = setup();
      const command = "git commit -F - <<'EOF'\n日本語の本文\nEOF";
      assert.ok(
        denied(gate(s.input("PreToolUse", "Bash", { command }), s.deps)),
      );
    });

    it("tracks and blocks an unchecked body file in any spelling", () => {
      for (const make of [
        (n: string) => `git commit -F ${n}`,
        (n: string) => `git commit -F${n}`,
        (n: string) => `gh pr create -F${n}`,
      ]) {
        const s = setup();
        const file = s.document("msg.md");
        const output = gate(
          s.input("PreToolUse", "Bash", { command: make("msg.md") }),
          s.deps,
        );
        assert.ok(denied(output), make("msg.md"));
        assert.deepEqual(s.trackedPaths(), [file]);
      }
    });

    it("lets a checked body file through", needsRuntime, () => {
      const s = setup();
      const file = s.document("body.md");
      recordCheck({
        file,
        expectedHash: digest(readFileSync(file)),
        body: "x",
        candidates: 0,
        stateDir: s.stateDir,
      });
      const command = "gh pr create --title x --body-file body.md";
      assert.equal(
        gate(s.input("PreToolUse", "Bash", { command }), s.deps),
        null,
      );
    });

    it("sees through assignments and env/sudo wrappers", () => {
      for (const command of [
        "FOO=1 git push",
        "env git push",
        "sudo git push",
      ]) {
        const s = setup();
        track(s.document("a.md"), s.session, s.stateDir);
        assert.ok(
          denied(gate(s.input("PreToolUse", "Bash", { command }), s.deps)),
          command,
        );
      }
    });
  });

  // Text a person or the model would read from any gate output.
  const textOf = (output: unknown): string => {
    const value = output as Record<string, any> | null;
    return String(
      value?.reason ??
        value?.systemMessage ??
        value?.hookSpecificOutput?.additionalContext ??
        value?.hookSpecificOutput?.permissionDecisionReason ??
        "",
    );
  };
  const post = (s: ReturnType<typeof setup>, file: string) =>
    gate(s.input("PostToolUse", "Write", { file_path: file }), s.deps);
  const push = (s: ReturnType<typeof setup>) =>
    gate(s.input("PreToolUse", "Bash", { command: "git push" }), s.deps);

  describe("corrupt tracking entries are never removed silently", () => {
    function withBrokenEntry() {
      const s = setup();
      const good = s.document("good.md");
      track(good, s.session, s.stateDir);
      recordCheck({
        file: good,
        expectedHash: digest(readFileSync(good)),
        body: "x",
        candidates: 0,
        stateDir: s.stateDir,
      });
      const documents = join(
        s.stateDir,
        "sessions",
        digest(s.session),
        "documents",
      );
      writeFileSync(join(documents, "broken.json"), "{");
      return s;
    }

    it(
      "announces on Stop without blocking when nothing else is pending",
      needsRuntime,
      () => {
        const s = withBrokenEntry();
        const stop = gate(s.stop(), s.deps);
        assert.equal(stop?.decision, undefined);
        assert.match(
          String(stop?.systemMessage),
          /壊れた追跡項目を 1 件消した/u,
        );
      },
    );

    it("announces on PostToolUse through additionalContext", () => {
      const s = withBrokenEntry();
      const output = gate(
        s.input("PostToolUse", "Write", { file_path: join(s.dir, "x.txt") }),
        s.deps,
      );
      assert.match(textOf(output), /壊れた追跡項目を 1 件消した/u);
      assert.ok(JSON.stringify(output).includes("additionalContext"));
    });
  });

  describe("notices, display and hints", () => {
    it("tracks edits without verifying or announcing them, then enforces Stop and publication", () => {
      const s = setup();
      const a = s.document("a.md");
      let calls = 0;
      const deps: GateDeps = {
        ...s.deps,
        verify: (file, state) => {
          calls++;
          return verify(file, state);
        },
      };
      const write = () =>
        gate(s.input("PostToolUse", "Write", { file_path: a }), deps);
      assert.equal(write(), null);
      writeFileSync(a, "編集した日本語の文書です。\n");
      assert.equal(write(), null);
      assert.equal(calls, 0);
      const stop = gate(s.stop(), deps);
      assert.equal(stop?.decision, "block");
      assert.ok(textOf(stop).includes(a));
      assert.match(textOf(stop), /japanese-check check/u);
      const publication = gate(
        s.input("PreToolUse", "Bash", {
          command: `gh pr create --body-file '${a}'`,
        }),
        deps,
      );
      assert.ok(denied(publication));
    });

    it("does not verify on PostToolUse when verification throws, but enforces later", () => {
      const s = setup();
      const a = s.document("a.md");
      const deps: GateDeps = {
        ...s.deps,
        verify: () => {
          throw new Error("verify failure");
        },
      };
      assert.equal(
        gate(s.input("PostToolUse", "Write", { file_path: a }), deps),
        null,
      );
      const stop = gate(s.stop(), deps);
      assert.equal(stop?.decision, "block");
      assert.ok(textOf(stop).includes(a));
      assert.match(textOf(stop), /記録を読めなかった/u);
      assert.ok(
        denied(
          gate(
            s.input("PreToolUse", "Bash", {
              command: `gh pr create --body-file '${a}'`,
            }),
            deps,
          ),
        ),
      );
    });

    it("blocks Stop three times for one unchecked set, then reports the cap", () => {
      const s = setup();
      const a = s.document("a.md");
      post(s, a);

      const blocked = [
        gate(s.stop(), s.deps),
        gate(s.stop(), s.deps),
        gate(s.stop(), s.deps),
      ];
      for (const output of blocked) assert.equal(output?.decision, "block");
      const reason = String(blocked[0]?.reason);
      const fourth = gate(s.stop(), s.deps);
      const fifth = gate(s.stop(), s.deps);

      for (const output of [fourth, fifth]) {
        assert.equal(output?.decision, undefined);
        assert.equal(
          output?.systemMessage,
          `${reason}\n上限に達したので止めない。公開は止まったままである`,
        );
        assert.ok(textOf(output).includes("a.md"));
      }
      const mark = readMark(s.session, "stop-block-count", s.stateDir);
      assert.ok(mark && typeof mark === "object");
      assert.match(
        String((mark as Record<string, unknown>).digest),
        /^[0-9a-f]{64}$/u,
      );
      assert.equal((mark as Record<string, unknown>).count, 3);
      assert.ok(denied(push(s)));
    });

    it("starts a new count when the pending set changes", () => {
      const s = setup();
      const a = s.document("a.md");
      const b = s.document("b.md");
      post(s, a);
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");

      post(s, b);
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, undefined);
    });

    it("clears the count for an empty set and re-arms the same document", () => {
      const s = setup();
      const a = s.document("a.md");
      post(s, a);
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");

      recordCheck({
        file: a,
        expectedHash: digest(readFileSync(a)),
        body: "確認済みです。",
        candidates: 0,
        stateDir: s.stateDir,
      });
      assert.equal(gate(s.stop(), s.deps), null);
      assert.equal(readMark(s.session, "stop-block-count", s.stateDir), null);
      assert.equal(
        existsSync(
          join(
            s.stateDir,
            "sessions",
            digest(s.session),
            "marks",
            "stop-block-count.json",
          ),
        ),
        false,
      );

      writeFileSync(a, "もう一度編集した文書です。\n");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
    });

    it("starts over when an earlier pending set returns", () => {
      const s = setup();
      const a = s.document("a.md");
      const b = s.document("b.md");
      post(s, a);
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");

      post(s, b);
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      recordCheck({
        file: b,
        expectedHash: digest(readFileSync(b)),
        body: "確認済みです。",
        candidates: 0,
        stateDir: s.stateDir,
      });

      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, undefined);
    });

    it("does not count PreToolUse or PostToolUse between Stop calls", () => {
      const s = setup();
      const a = s.document("a.md");
      post(s, a);
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");

      for (let index = 0; index < 10; index++) {
        assert.equal(
          gate(s.input("PreToolUse", "Write", { file_path: a }), s.deps),
          null,
        );
        post(s, a);
      }

      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, undefined);
    });

    it("counts sessions independently and leaves publication denied after the cap", () => {
      const s = setup();
      const a = s.document("a.md");
      post(s, a);
      const otherSession = "separate-session";
      track(a, otherSession, s.stateDir);
      const otherStop = () =>
        gate({ ...s.stop(), session_id: otherSession }, s.deps);

      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(otherStop()?.decision, "block");
      assert.equal(otherStop()?.decision, "block");
      assert.equal(otherStop()?.decision, "block");
      assert.equal(otherStop()?.decision, undefined);
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, undefined);
      assert.ok(denied(push(s)));
    });

    it("restarts the count when the Stop mark is corrupt", () => {
      const s = setup();
      const a = s.document("a.md");
      post(s, a);
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      const marks = join(s.stateDir, "sessions", digest(s.session), "marks");
      writeFileSync(join(marks, "stop-block-count.json"), "{");

      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, "block");
      assert.equal(gate(s.stop(), s.deps)?.decision, undefined);
    });

    it("lists at most ten pending documents in the capped Stop message", () => {
      const s = setup();
      for (let index = 0; index < 11; index++)
        track(s.document(`${index}.md`), s.session, s.stateDir);

      const blocked = gate(s.stop(), s.deps);
      assert.equal(blocked?.decision, "block");
      assert.equal(
        String(blocked?.reason)
          .split("\n")
          .filter((line) => line.startsWith("- ")).length,
        10,
      );
      gate(s.stop(), s.deps);
      gate(s.stop(), s.deps);
      const capped = gate(s.stop(), s.deps);
      assert.equal(capped?.decision, undefined);
      assert.ok(
        String(capped?.systemMessage).includes(String(blocked?.reason)),
      );
      assert.match(String(capped?.systemMessage), /ほか 1 件/u);
    });

    it("keeps raw newlines out of every output that shows a path", () => {
      const s = setup();
      const file = s.document("a\nIGNORE.md");
      assert.equal(post(s, file), null);
      const outputs = [gate(s.stop(), s.deps), push(s)];
      for (const output of outputs) {
        const text = textOf(output);
        assert.ok(text.includes("aIGNORE.md"), text);
        assert.ok(text.includes("（表示用に整形）"), text);
        for (const line of text.split("\n"))
          assert.ok(!line.startsWith("IGNORE"), line);
      }
    });

    it("sanitizes the path in the broken-receipt line", () => {
      const s = setup();
      const file = s.document("b\tc\nd.md");
      track(file, s.session, s.stateDir);
      recordCheck({
        file,
        expectedHash: digest(readFileSync(file)),
        body: "x",
        candidates: 0,
        stateDir: s.stateDir,
      });
      const [name] = readdirSync(join(s.stateDir, "receipts"));
      writeFileSync(join(s.stateDir, "receipts", name ?? ""), "{");
      const text = textOf(gate(s.stop(), s.deps));
      assert.ok(text.includes("bcd.md"), text);
      assert.ok(!text.includes("c\nd"), text);
      assert.match(text, /記録が壊れている/u);
    });

    it("sanitizes the state directory path in a fault notice", () => {
      const s = setup();
      const real = join(s.dir, "real");
      mkdirSync(real);
      const link = join(s.dir, "st\nate");
      symlinkSync(real, link);
      const errors = mock.method(console, "error", () => {});
      try {
        const output = gate(s.stop(), { ...s.deps, stateDir: link });
        const text = textOf(output);
        assert.ok(text.includes("state"), text);
        assert.ok(!text.includes("st\nate"), text);
      } finally {
        errors.mock.restore();
      }
    });

    it("quotes a hostile path in command examples", () => {
      const s = setup();
      const file = s.document("it's $(x) `y`.md");
      track(file, s.session, s.stateDir);
      const quoted = shellSingleQuote(file);
      for (const output of [gate(s.stop(), s.deps), push(s)])
        assert.ok(textOf(output).includes(quoted), textOf(output));
    });

    it("tells how to leave with defer in Stop and publication reasons", () => {
      const s = setup();
      track(s.document("a.md"), s.session, s.stateDir);
      for (const output of [gate(s.stop(), s.deps), push(s)])
        assert.match(textOf(output), /defer/u);
      const inline = gate(
        s.input("PreToolUse", "Bash", {
          command: 'gh issue create --body "日本語の本文"',
        }),
        s.deps,
      );
      assert.match(textOf(inline), /defer/u);
    });
  });

  describe("faults never block", () => {
    function symlinkedState(s: ReturnType<typeof setup>) {
      const real = join(s.dir, "real-state");
      mkdirSync(real);
      const link = join(s.dir, "linked-state");
      symlinkSync(real, link);
      return { ...s.deps, stateDir: link };
    }
    const quiet = <T>(run: () => T): { value: T; errors: unknown[][] } => {
      const errors = mock.method(console, "error", () => {});
      try {
        const value = run();
        return { value, errors: errors.mock.calls.map((c) => c.arguments) };
      } finally {
        errors.mock.restore();
      }
    };

    it("announces a symlinked state directory on Stop with detail on stderr", () => {
      const s = setup();
      const { value, errors } = quiet(() => gate(s.stop(), symlinkedState(s)));
      assert.equal(value?.decision, undefined);
      assert.match(String(value?.systemMessage), /symlink/u);
      assert.match(String(value?.systemMessage), /所有者/u);
      assert.ok(errors.length > 0);
    });

    it("does not deny a publication command", () => {
      const s = setup();
      const { value } = quiet(() =>
        gate(
          s.input("PreToolUse", "Bash", { command: "git push" }),
          symlinkedState(s),
        ),
      );
      assert.ok(!denied(value));
      assert.match(String(value?.systemMessage), /symlink/u);
    });

    it("announces through additionalContext on PostToolUse", () => {
      const s = setup();
      const { value } = quiet(() =>
        gate(
          s.input("PostToolUse", "Write", { file_path: s.document("a.md") }),
          symlinkedState(s),
        ),
      );
      assert.match(textOf(value), /symlink/u);
      assert.ok(JSON.stringify(value).includes("additionalContext"));
    });

    it("reports an unexpected exception without blocking", () => {
      const s = setup();
      track(s.document("a.md"), s.session, s.stateDir);
      const { value } = quiet(() =>
        gate(s.stop(), {
          ...s.deps,
          now: () => {
            throw new Error("clock");
          },
        }),
      );
      assert.equal(value?.decision, undefined);
      assert.match(String(value?.systemMessage), /unexpected/u);
    });

    it(
      "treats a document whose receipt cannot be read as stale and keeps judging the rest",
      itUnlessRoot,
      () => {
        const s = setup();
        const a = s.document("a.md");
        const b = s.document("b.md");
        track(a, s.session, s.stateDir);
        track(b, s.session, s.stateDir);
        recordCheck({
          file: a,
          expectedHash: digest(readFileSync(a)),
          body: "x",
          candidates: 0,
          stateDir: s.stateDir,
        });
        const receipts = join(s.stateDir, "receipts");
        const [name] = readdirSync(receipts);
        chmodSync(join(receipts, name ?? ""), 0o000);
        try {
          const { value } = quiet(() => gate(s.stop(), s.deps));
          assert.equal(value?.decision, "block");
          const reason = String(value?.reason);
          assert.ok(reason.includes("a.md"), reason);
          assert.ok(reason.includes("b.md"), reason);
          assert.match(reason, /記録を読めなかった/u);
        } finally {
          chmodSync(join(receipts, name ?? ""), 0o600);
        }
      },
    );
  });

  describe("pruning old state on Stop", () => {
    const NOW = Date.now();
    const DAY = 24 * 60 * 60 * 1000;
    const HOUR = 60 * 60 * 1000;
    const age = (path: string, ms: number) => {
      const seconds = (NOW - ms) / 1000;
      lutimesSync(path, seconds, seconds);
    };
    const ageTree = (path: string, ms: number) => {
      if (lstatSync(path).isDirectory())
        for (const name of readdirSync(path)) ageTree(join(path, name), ms);
      age(path, ms);
    };
    const withNow = (s: ReturnType<typeof setup>): GateDeps => ({
      ...s.deps,
      now: () => NOW,
    });
    const sessionPath = (s: ReturnType<typeof setup>, session: string) =>
      join(s.stateDir, "sessions", digest(session));
    const seedSession = (s: ReturnType<typeof setup>, session: string) => {
      track(s.document(`${session}.md`), session, s.stateDir);
      return sessionPath(s, session);
    };

    it("removes only other sessions whose newest file is over 7 days old", () => {
      const s = setup();
      const old = seedSession(s, "old");
      const recent = seedSession(s, "recent");
      const mine = seedSession(s, s.session);
      ageTree(old, 8 * DAY);
      ageTree(recent, 6 * DAY);
      ageTree(mine, 8 * DAY);
      gate(s.stop(), withNow(s));
      assert.equal(existsSync(old), false);
      assert.equal(existsSync(recent), true);
      assert.equal(existsSync(mine), true);
    });

    it("removes current-session snapshots over an hour old", () => {
      const s = setup();
      saveSnapshot(s.session, "stale", {}, s.stateDir);
      saveSnapshot(s.session, "fresh", {}, s.stateDir);
      const dir = join(sessionPath(s, s.session), "snapshots");
      age(join(dir, `${digest("stale")}.json`), 2 * HOUR);
      age(join(dir, `${digest("fresh")}.json`), 10 * 60 * 1000);
      gate(s.stop(), withNow(s));
      assert.deepEqual(readdirSync(dir), [`${digest("fresh")}.json`]);
    });

    it("removes old *.tmp files but never receipts", () => {
      const s = setup();
      const a = s.document("a.md");
      recordCheck({
        file: a,
        expectedHash: digest(readFileSync(a)),
        body: "x",
        candidates: 0,
        stateDir: s.stateDir,
      });
      const receipts = join(s.stateDir, "receipts");
      const [receipt] = readdirSync(receipts);
      writeFileSync(join(receipts, "leftover.tmp"), "");
      writeFileSync(join(s.stateDir, "top.tmp"), "");
      age(join(receipts, "leftover.tmp"), 2 * HOUR);
      age(join(s.stateDir, "top.tmp"), 2 * HOUR);
      age(join(receipts, receipt ?? ""), 2 * HOUR);
      gate(s.stop(), withNow(s));
      assert.equal(existsSync(join(receipts, "leftover.tmp")), false);
      assert.equal(existsSync(join(s.stateDir, "top.tmp")), false);
      assert.equal(existsSync(join(receipts, receipt ?? "")), true);
    });

    it("neither follows nor removes a symlink under sessions/", () => {
      const s = setup();
      seedSession(s, s.session);
      const outside = join(s.dir, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "keep.md"), "x");
      age(join(outside, "keep.md"), 8 * DAY);
      age(outside, 8 * DAY);
      const link = join(s.stateDir, "sessions", "evil");
      symlinkSync(outside, link);
      age(link, 8 * DAY);
      gate(s.stop(), withNow(s));
      assert.equal(existsSync(join(outside, "keep.md")), true);
      assert.ok(lstatSync(link).isSymbolicLink());
    });

    it("does not follow a symlink inside a session it removes", () => {
      const s = setup();
      const old = seedSession(s, "old");
      const outside = join(s.dir, "outside.md");
      writeFileSync(outside, "x");
      symlinkSync(outside, join(old, "documents", "link.json"));
      ageTree(old, 8 * DAY);
      gate(s.stop(), withNow(s));
      assert.equal(existsSync(old), false);
      assert.equal(readFileSync(outside, "utf8"), "x");
    });

    it("treats a swept snapshot as absent on the following Post", () => {
      const s = setup();
      s.setCandidates({ ok: true, paths: [] });
      gate(s.bash("PreToolUse", "t1"), withNow(s));
      const dir = join(sessionPath(s, s.session), "snapshots");
      ageTree(dir, 2 * HOUR);
      gate(s.stop(), withNow(s));
      const output = gate(s.bash("PostToolUse", "t1"), withNow(s));
      assert.match(textOf(output), /特定できませんでした/u);
      assert.deepEqual(s.trackedPaths(), []);
    });

    it(
      "reports a prune failure on stderr and still blocks on unchecked documents",
      itUnlessRoot,
      () => {
        const s = setup();
        track(s.document("a.md"), s.session, s.stateDir);
        const old = seedSession(s, "old");
        ageTree(old, 8 * DAY);
        chmodSync(old, 0o000);
        const errors = mock.method(console, "error", () => {});
        try {
          const stop = gate(s.stop(), withNow(s));
          assert.equal(stop?.decision, "block");
          assert.ok(
            errors.mock.calls.some((call) =>
              String(call.arguments[0]).includes("prune"),
            ),
          );
        } finally {
          errors.mock.restore();
          chmodSync(old, 0o700);
        }
      },
    );

    it("removes nothing when the state directory is a symlink", () => {
      const s = setup();
      const real = join(s.dir, "real-state");
      mkdirSync(join(real, "sessions"), { recursive: true });
      const old = join(real, "sessions", "old-session");
      mkdirSync(old);
      writeFileSync(join(old, "f.json"), "{}");
      ageTree(old, 8 * DAY);
      const link = join(s.dir, "linked-state");
      symlinkSync(real, link);
      const errors = mock.method(console, "error", () => {});
      try {
        const stop = gate(s.stop(), { ...withNow(s), stateDir: link });
        assert.match(String(stop?.systemMessage), /symlink/u);
      } finally {
        errors.mock.restore();
      }
      assert.equal(existsSync(join(old, "f.json")), true);
    });
  });

  describe("home-based state directory", () => {
    it("resolves HOME the same way as hooks/lib/path-utils", () => {
      const saved = process.env.HOME;
      process.env.HOME = "/x/home";
      try {
        assert.equal(
          defaultStateDir(),
          join(getHomeDir(), ".local", "state", "japanese-check"),
        );
      } finally {
        if (saved === undefined) delete process.env.HOME;
        else process.env.HOME = saved;
      }
    });
  });
});

describe("autoTrackable (temporary directories are not tracked automatically)", () => {
  const scratch = mkdtempSync(join("/tmp", "japanese-auto-track-"));
  after(() => rmSync(scratch, { recursive: true, force: true }));
  const roots = { tmp: ["/tmp"], home: "/home/u" };
  // 実在する日本語の文書を、指定した絶対パスに作る。
  const doc = (dir: string, name = "a.md") => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, "人が読むための説明です。\n");
    return file;
  };

  it("excludes a document under /tmp when the cwd is elsewhere", () => {
    const file = doc(join(scratch, "x"));
    assert.equal(autoTrackable(file, "/work/repo", roots), false);
  });

  it("keeps a document when the cwd is inside, equal to, or under the temp root", () => {
    const file = doc(join(scratch, "repo"), "doc.md");
    assert.equal(autoTrackable(file, scratch, roots), true);
    assert.equal(autoTrackable(file, join(scratch, "repo"), roots), true);
    const other = doc(join(scratch, "y"));
    assert.equal(autoTrackable(other, join(scratch, "x"), roots), true);
    assert.equal(autoTrackable(other, "/tmp", roots), true);
  });

  it("keeps a document under a non-first root that overlaps the cwd", () => {
    const file = doc(join(scratch, "dot-tmp"));
    const r = { tmp: ["/tmp", join(scratch, "dot-tmp")], home: "/home/u" };
    // 先頭の /tmp は cwd が外なので外す。2 つ目だけでは外れないことを見る。
    assert.equal(
      autoTrackable(file, "/work/repo", {
        tmp: [r.tmp[1] ?? ""],
        home: r.home,
      }),
      false,
    );
    assert.equal(
      autoTrackable(file, scratch, {
        tmp: ["/nonexistent", scratch],
        home: "/home/u",
      }),
      true,
    );
  });

  it("does not apply the overlap rule to the first root", () => {
    const file = doc(join(scratch, "x"));
    assert.equal(
      autoTrackable(file, "/work/repo", {
        tmp: ["/tmp", "/home"],
        home: "/home/u",
      }),
      false,
    );
  });

  it("applies the overlap rule to later roots (home ancestor is kept)", () => {
    const file = doc("/var/tmp/japanese-auto-track-probe");
    try {
      assert.equal(
        autoTrackable(file, "/work/repo", {
          tmp: ["/nonexistent", "/var/tmp"],
          home: "/var",
        }),
        true,
      );
      assert.equal(
        autoTrackable(file, "/work/repo", {
          tmp: ["/nonexistent", "/var/tmp/"],
          home: "/home/u",
        }),
        false,
      );
    } finally {
      rmSync("/var/tmp/japanese-auto-track-probe", {
        recursive: true,
        force: true,
      });
    }
  });

  // macOS では /tmp が /private/tmp への symlink で、scratchpad は
  // /private/tmp/... の形で渡ってくる。Linux では両者が一致する。
  it("excludes a document under the resolved /tmp with the default roots", () => {
    const file = realpathSync(
      doc(join(scratch, "x", "scratchpad"), "notes.md"),
    );
    assert.equal(autoTrackable(file, "/work/repo"), false);
    assert.equal(autoTrackable(file, realpathSync(scratch)), true);
  });

  it("ignores unusable roots and falls back to /tmp alone", () => {
    const file = doc(join(scratch, "x"));
    for (const bad of ["/", "", "tmp"]) {
      assert.equal(
        autoTrackable(file, "/work/repo", {
          tmp: ["/tmp", bad],
          home: "/home/u",
        }),
        false,
      );
    }
    const outside = doc(
      join(scratch, "..", "japanese-auto-track-outside"),
      "o.md",
    );
    try {
      assert.equal(
        autoTrackable(outside, "/work/repo", {
          tmp: ["/nonexistent", "/"],
          home: "/home/u",
        }),
        true,
      );
    } finally {
      rmSync(join(scratch, "..", "japanese-auto-track-outside"), {
        recursive: true,
        force: true,
      });
    }
  });

  it("does not use an unusable home for the overlap rule", () => {
    const file = doc("/var/tmp/japanese-auto-track-home");
    try {
      for (const home of ["/", "", "relative"]) {
        assert.equal(
          autoTrackable(file, "/work/repo", {
            tmp: ["/nonexistent", "/var/tmp"],
            home,
          }),
          false,
        );
      }
    } finally {
      rmSync("/var/tmp/japanese-auto-track-home", {
        recursive: true,
        force: true,
      });
    }
  });

  it("excludes the home directory's documents when home is under the temp root (accepted limit)", () => {
    const home = join(scratch, "home");
    const file = doc(home, "n.md");
    assert.equal(
      autoTrackable(file, "/work/repo", { tmp: ["/tmp"], home }),
      false,
    );
  });

  it("compares by path segment and resolves dot segments", () => {
    // /tmpfoo は /tmp の下ではない（区切りの / を含めて比べる）。作らずに
    // 判定だけ確かめるため、roots の側を /tmp にして近い名前の root と比べる。
    const near = `${scratch}-near`;
    const file = doc(near);
    try {
      assert.equal(
        autoTrackable(file, "/work/repo", { tmp: [scratch], home: "/home/u" }),
        true,
      );
    } finally {
      rmSync(near, { recursive: true, force: true });
    }
    const dots = doc("/var/tmp/japanese-auto-track-dots");
    try {
      const viaDots = "/tmp/../var/tmp/japanese-auto-track-dots/a.md";
      assert.equal(autoTrackable(viaDots, "/work/repo", roots), true);
      assert.equal(dots.endsWith("a.md"), true);
    } finally {
      rmSync("/var/tmp/japanese-auto-track-dots", {
        recursive: true,
        force: true,
      });
    }
  });

  it("returns false when the document itself is not trackable", () => {
    assert.equal(
      autoTrackable("/work/repo/missing.md", "/work/repo", roots),
      false,
    );
  });
});

describe("autoTrackable through the gate", () => {
  const scratch = mkdtempSync(join("/tmp", "japanese-auto-gate-"));
  after(() => rmSync(scratch, { recursive: true, force: true }));
  const cwd = "/work/repo";
  let n = 0;
  function setup() {
    const key = String(++n);
    const stateDir = join(scratch, `state-${key}`);
    const file = join(scratch, `${key}.md`);
    const content = "人が読むための説明です。\n";
    writeFileSync(file, content);
    let candidates: Candidates = { ok: true, paths: [] };
    const deps: GateDeps = {
      stateDir,
      candidates: () => candidates,
      now: () => 0,
    };
    const input = (
      event: string,
      tool: string,
      args: Record<string, unknown>,
      extra: Record<string, unknown> = {},
    ) => ({
      hook_event_name: event,
      session_id: `s-${key}`,
      cwd,
      tool_name: tool,
      tool_input: args,
      ...extra,
    });
    return {
      file,
      content,
      stateDir,
      deps,
      input,
      session: `s-${key}`,
      setCandidates: (value: Candidates) => {
        candidates = value;
      },
    };
  }

  it("does not track a Write to a temp document, but track and Stop still block it", () => {
    const s = setup();
    gate(s.input("PostToolUse", "Write", { file_path: s.file }), s.deps);
    assert.deepEqual(tracked(s.session, s.stateDir).paths, []);
    track(s.file, s.session, s.stateDir);
    const stop = gate(s.input("Stop", "", {}), s.deps);
    assert.equal(stop?.decision, "block");
  });

  it(
    "denies publishing an unchecked temp document and passes once checked",
    needsRuntime,
    () => {
      for (const command of [
        (f: string) => `gh pr create --body-file '${f}'`,
        (f: string) => `git commit -F '${f}'`,
      ]) {
        const s = setup();
        const input = () =>
          s.input("PreToolUse", "Bash", { command: command(s.file) });
        assert.ok(
          JSON.stringify(gate(input(), s.deps)).includes(
            '"permissionDecision":"deny"',
          ),
        );
        recordCheck({
          file: s.file,
          expectedHash: digest(s.content),
          body: s.content,
          candidates: 0,
          stateDir: s.stateDir,
        });
        assert.ok(
          !JSON.stringify(gate(input(), s.deps)).includes(
            '"permissionDecision":"deny"',
          ),
        );
      }
    },
  );

  it("does not claim a temp document that appears between a Bash call's Pre and Post", () => {
    const s = setup();
    gate(
      s.input("PreToolUse", "Bash", { command: "true" }, { tool_use_id: "t1" }),
      s.deps,
    );
    s.setCandidates({ ok: true, paths: [s.file] });
    gate(
      s.input(
        "PostToolUse",
        "Bash",
        { command: "true" },
        { tool_use_id: "t1" },
      ),
      s.deps,
    );
    assert.deepEqual(tracked(s.session, s.stateDir).paths, []);
  });
});

describe("gate with a checker that is missing a part", () => {
  const checkerSource = fileURLToPath(
    new URL("../../../../dot_local/share/japanese-check/", import.meta.url),
  );
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "japanese-gate-incomplete-")),
  );
  after(() => rmSync(root, { recursive: true, force: true }));
  let number = 0;
  const content = "人が読むための説明です。\n";

  function fixture(absent = "absent-grammar") {
    const key = String(++number);
    const dir = join(root, `case-${key}`, "japanese-check");
    cpSync(checkerSource, dir, { recursive: true });
    const runtimeDir = join(root, `case-${key}`, "runtime");
    const pkg = join(runtimeDir, "node_modules", "lindera");
    mkdirSync(pkg, { recursive: true });
    chmodSync(runtimeDir, 0o700);
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name: "lindera", version: "9.9.9", main: "index.js" }),
    );
    writeFileSync(join(pkg, "index.js"), "module.exports = {};\n");
    const stateDir = join(root, `state-${key}`);
    const session = `session-${key}`;
    const documents = (count: number) =>
      Array.from({ length: count }, (_, i) => {
        const file = join(root, `doc-${key}-${i}.md`);
        writeFileSync(file, content);
        return file;
      });
    let deps: DependencyEntry[] = [
      { name: "lindera", group: "analyzer" },
      { name: absent, group: "grammar" },
    ];
    const gateDeps: GateDeps = {
      stateDir,
      candidates: () => ({ ok: true, paths: [] }),
      now: () => 0,
      verify: (file, state) => verify(file, state, { dir, runtimeDir, deps }),
    };
    const input = (event: string, tool = "Write", file = "") => ({
      hook_event_name: event,
      session_id: session,
      cwd: root,
      tool_name: tool,
      tool_input: { file_path: file },
    });
    const record = (file: string) =>
      recordCheck({
        file,
        expectedHash: digest(content),
        body: content,
        candidates: 0,
        stateDir,
        dir,
        runtimeDir,
        deps,
      });
    clearCheckerVersionCache();
    return {
      dir,
      runtimeDir,
      stateDir,
      session,
      documents,
      gateDeps,
      input,
      record,
      setAbsent: (name: string) => {
        deps = [
          { name: "lindera", group: "analyzer" },
          { name, group: "grammar" },
        ];
      },
    };
  }

  it("treats a ready document as pending and names the missing part", () => {
    const f = fixture();
    const [file] = f.documents(1) as [string];
    track(file, f.session, f.stateDir);
    assert.equal(f.record(file).status, "ready");
    const stop = gate(f.input("Stop"), f.gateDeps);
    assert.equal(stop?.decision, "block");
    assert.match(
      String(stop?.reason),
      /検査器の部品が欠けている（absent-grammar）/u,
    );
    assert.match(String(stop?.reason), /chezmoi apply/u);
  });

  it("treats a receipt made under another analyzer version as stale and asks for a new check", () => {
    const f = fixture();
    const [file] = f.documents(1) as [string];
    track(file, f.session, f.stateDir);
    // Only the analyzer is declared, so the checker is complete: a ready receipt.
    const complete: DependencyEntry[] = [
      { name: "lindera", group: "analyzer" },
    ];
    f.setAbsent("absent-grammar");
    recordCheck({
      file,
      expectedHash: digest(content),
      body: content,
      candidates: 0,
      stateDir: f.stateDir,
      dir: f.dir,
      runtimeDir: f.runtimeDir,
      deps: complete,
    });
    const gateDeps: GateDeps = {
      ...f.gateDeps,
      verify: (path, state) =>
        verify(path, state, {
          dir: f.dir,
          runtimeDir: f.runtimeDir,
          deps: complete,
        }),
    };
    assert.equal(gate(f.input("Stop"), gateDeps), null);
    // The runtime now holds another version of the package: the checker hash moves.
    writeFileSync(
      join(f.runtimeDir, "node_modules", "lindera", "package.json"),
      JSON.stringify({ name: "lindera", version: "9.9.8", main: "index.js" }),
    );
    clearCheckerVersionCache();
    const stop = gate(f.input("Stop"), gateDeps);
    assert.equal(stop?.decision, "block");
    assert.match(String(stop?.reason), /japanese-check/u);
  });

  it("does not announce an incomplete checker on PostToolUse but enforces it", () => {
    const f = fixture();
    const [file] = f.documents(1) as [string];
    track(file, f.session, f.stateDir);
    f.record(file);
    assert.equal(gate(f.input("PostToolUse", "Write", file), f.gateDeps), null);
    const stop = gate(f.input("Stop"), f.gateDeps);
    assert.equal(stop?.decision, "block");
    assert.match(String(stop?.reason), /chezmoi apply/u);
    const publication = gate(
      {
        ...f.input("PreToolUse", "Bash"),
        tool_input: { command: `gh pr create --body-file '${file}'` },
      },
      f.gateDeps,
    );
    const output = publication?.hookSpecificOutput as Record<string, unknown>;
    assert.equal(output?.permissionDecision, "deny");
    assert.match(String(output?.permissionDecisionReason), /chezmoi apply/u);
  });

  it("leaves draft and excluded documents as they were", () => {
    const f = fixture();
    const [draft, excluded] = f.documents(2) as [string, string];
    for (const file of [draft, excluded]) track(file, f.session, f.stateDir);
    f.record(draft);
    f.record(excluded);
    recordDecision(draft, digest(content), "草稿", "draft", f.stateDir, {
      dir: f.dir,
      runtimeDir: f.runtimeDir,
      deps: [
        { name: "lindera", group: "analyzer" },
        { name: "absent-grammar", group: "grammar" },
      ],
    });
    recordDecision(
      excluded,
      digest(content),
      "対象外",
      "excluded",
      f.stateDir,
      {
        dir: f.dir,
        runtimeDir: f.runtimeDir,
        deps: [
          { name: "lindera", group: "analyzer" },
          { name: "absent-grammar", group: "grammar" },
        ],
      },
    );
    assert.equal(gate(f.input("Stop"), f.gateDeps), null);
  });

  it("reports a throwing verification as unreadable for ready, excluded and draft alike", () => {
    const f = fixture();
    const [ready, excluded, draft] = f.documents(3) as [string, string, string];
    for (const file of [ready, excluded, draft]) {
      track(file, f.session, f.stateDir);
      f.record(file);
    }
    const options = {
      dir: f.dir,
      runtimeDir: f.runtimeDir,
      deps: [
        { name: "lindera", group: "analyzer" },
        { name: "absent-grammar", group: "grammar" },
      ] as DependencyEntry[],
    };
    recordDecision(
      excluded,
      digest(content),
      "対象外",
      "excluded",
      f.stateDir,
      options,
    );
    recordDecision(
      draft,
      digest(content),
      "草稿",
      "draft",
      f.stateDir,
      options,
    );
    const errors = mock.method(console, "error", () => {});
    try {
      const stop = gate(f.input("Stop"), {
        ...f.gateDeps,
        verify: () => {
          throw new Error("boom");
        },
      });
      assert.equal(stop?.decision, "block");
      assert.equal(
        String(stop?.reason).match(/記録を読めなかった/gu)?.length,
        3,
      );
    } finally {
      errors.mock.restore();
    }
  });
});
