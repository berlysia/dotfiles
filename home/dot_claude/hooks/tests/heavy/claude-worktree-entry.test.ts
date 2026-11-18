import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, describe, it } from "node:test";
import {
  createRepo,
  createTempTracker,
  git,
} from "../support/claude-worktree-fixture.ts";

import {
  cleanupEntry,
  createEntry,
  hasBun,
  hooksDir,
  runBun,
} from "../support/claude-worktree-entry-fixture.ts";

// Real-process tests of the two entries. They need bun (the production
// runtime); without it the whole file is skipped with that reason.

const temp = createTempTracker();
// The entry places worktrees under $HOME/worktrees, so the children must not see the real home.
const originalHome = process.env.HOME;
const testHome = temp.make("cwt-entry-home-");
process.env.HOME = testHome;
after(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  temp.cleanup();
});

function createdPath(commonDir: string): string {
  return join(
    testHome,
    "worktrees",
    basename(dirname(commonDir)),
    "worktree-bold-oak-a3f2",
  );
}

const hookTimer = join(hooksDir, "executable_hook-timer.sh");

function createPayload(cwd: string, name: string): string {
  return JSON.stringify({ hook_event_name: "WorktreeCreate", name, cwd });
}

describe(
  "worktree entries as processes",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    it("P03: a stdin read exception uses the same two-line KD3 failure", () => {
      const inputDir = temp.make("cwt-entry-stdin-dir-");
      const fd = openSync(inputDir, "r");
      try {
        const result = spawnSync("bun", [createEntry], {
          stdio: [fd, "pipe", "pipe"],
          encoding: "utf8",
          env: { ...process.env, HOME: testHome },
          timeout: 5000,
        });
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, "");
        const lines = result.stderr.trimEnd().split("\n");
        assert.equal(lines.length, 2, result.stderr);
        assert.match(
          lines[0] ?? "",
          /^worktree create failed \(git-failed\): /,
        );
        assert.ok(lines[1]?.startsWith("worktree-create-failure: "));
        const record = JSON.parse(
          (lines[1] ?? "").slice("worktree-create-failure: ".length),
        ) as {
          v: number;
          reason: string;
          message: string;
          recovery: null;
          path: null;
        };
        assert.equal(record.v, 1);
        assert.equal(record.reason, "git-failed");
        assert.match(record.message, /EISDIR/);
        assert.equal(record.recovery, null);
        assert.equal(record.path, null);
      } finally {
        closeSync(fd);
      }
    });

    for (const mode of [
      "none",
      "commit",
      "switch",
      "tracked",
      "untracked",
      "ignored",
    ] as const) {
      it(`P01: ${mode} survives three Create-Remove-Create cycles`, () => {
        const repo = createRepo(temp);
        const childHome = temp.make(`cwt-cycle-${mode}-home-`);
        const env = {
          ...process.env,
          HOME: childHome,
          XDG_CONFIG_HOME: join(childHome, ".config"),
          AGENT_VM_MARKER: join(childHome, "no-vm-marker"),
        };
        const name = `cycle-${mode}`;
        const path = join(
          childHome,
          "worktrees",
          basename(repo.dir),
          `worktree-${name}`,
        );
        appendFileSync(join(repo.commonDir, "info", "exclude"), "\n.env\n");
        const payload = createPayload(repo.dir, name);
        const first = runBun(createEntry, payload, env);
        assert.equal(first.status, 0, first.stderr);
        assert.equal(first.stdout, `${path}\n`);
        const snapshot = () => ({
          head: git(path, "symbolic-ref", "HEAD"),
          tip: git(path, "rev-parse", "HEAD"),
          files: ["a.txt", "notes.txt", ".env"].map((file) => [
            file,
            existsSync(join(path, file))
              ? readFileSync(join(path, file), "utf8")
              : null,
          ]),
        });
        for (let cycle = 0; cycle < 3; cycle++) {
          if (mode === "commit") {
            writeFileSync(join(path, "a.txt"), `commit ${cycle}\n`);
            git(path, "add", "a.txt");
            git(path, "commit", "-qm", `work ${cycle}`);
          } else if (mode === "switch") {
            if (cycle === 0) git(path, "switch", "-c", "feat/x");
            else git(path, "switch", "feat/x");
            writeFileSync(join(path, "a.txt"), `switch ${cycle}\n`);
            git(path, "add", "a.txt");
            git(path, "commit", "-qm", `switch work ${cycle}`);
          } else if (mode === "tracked")
            writeFileSync(join(path, "a.txt"), `edit ${cycle}\n`);
          else if (mode === "untracked")
            writeFileSync(join(path, "notes.txt"), `notes ${cycle}\n`);
          else if (mode === "ignored")
            writeFileSync(join(path, ".env"), `A=${cycle}\n`);
          const before = snapshot();
          const refs = () =>
            git(
              repo.dir,
              "for-each-ref",
              "--format=%(refname)",
              `refs/claude-worktree/worktree-${name}/`,
            )
              .split("\n")
              .filter(Boolean);
          const previousRefs = refs();
          const removed = runBun(
            cleanupEntry,
            JSON.stringify({
              hook_event_name: "WorktreeRemove",
              cwd: repo.dir,
              worktree_path: path,
            }),
            env,
          );
          assert.equal(
            removed.status,
            0,
            `${mode}/${cycle}: ${removed.stderr}`,
          );
          assert.equal(removed.stdout, "");
          assert.equal(existsSync(path), false, `${mode}/${cycle}`);
          const saved = refs().filter((ref) => !previousRefs.includes(ref));
          if (mode === "switch" || mode === "tracked" || mode === "untracked") {
            assert.equal(saved.length, 1, `${mode}/${cycle}: one snapshot`);
            const ref = saved[0] ?? "";
            assert.equal(git(repo.dir, "rev-parse", `${ref}^`), before.tip);
            for (const file of ["a.txt", "notes.txt"]) {
              const content = before.files.find((row) => row[0] === file)?.[1];
              if (content !== null && content !== undefined)
                assert.equal(
                  git(repo.dir, "show", `${ref}:${file}`),
                  content.trimEnd(),
                );
            }
            if (mode === "switch")
              assert.equal(git(repo.dir, "rev-parse", "feat/x"), before.tip);
          } else {
            assert.deepEqual(saved, []);
          }
          const again = runBun(createEntry, payload, env);
          assert.equal(again.status, 0, `${mode}/${cycle}: ${again.stderr}`);
          assert.equal(again.stdout, first.stdout);
          if (mode === "none" || mode === "commit")
            assert.deepEqual(
              snapshot(),
              before,
              `${mode}/${cycle}: committed work preserved`,
            );
          assert.equal(
            git(path, "symbolic-ref", "HEAD"),
            `refs/heads/worktree-${name}`,
          );
          if (mode === "ignored")
            assert.equal(existsSync(join(path, ".env")), false);
        }
      });
    }

    it("P02: marker conflict is exactly two stderr lines from the entry process", () => {
      const repo = createRepo(temp);
      const other = createRepo(temp);
      const root = join(testHome, "worktrees", basename(repo.dir));
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, ".common-dir"), `${other.commonDir}\n`);
      const result = runBun(createEntry, createPayload(repo.dir, "conflict"));
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      const lines = result.stderr.trimEnd().split("\n");
      assert.equal(lines.length, 2, result.stderr);
      assert.ok(lines[1]?.startsWith("worktree-create-failure: "));
      const record = JSON.parse(
        (lines[1] ?? "").slice("worktree-create-failure: ".length),
      ) as { v: number; reason: string; recovery: object | null };
      assert.equal(record.v, 1);
      assert.equal(record.reason, "path-occupied");
      assert.ok(record.recovery);
    });

    it("E01: worktree-create prints the path alone on stdout and exits 0", () => {
      const repo = createRepo(temp);
      const result = runBun(
        createEntry,
        createPayload(repo.dir, "bold-oak-a3f2"),
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `${createdPath(repo.commonDir)}\n`);
    });

    it("E02: through hook-timer.sh the last non-empty stdout line and the exit code are the same", () => {
      const repo = createRepo(temp);
      const logs = temp.make("cwt-timer-logs-");
      const result = spawnSync(
        "sh",
        [hookTimer, "WorktreeCreate", "0", `bun ${createEntry}`],
        {
          input: createPayload(repo.dir, "bold-oak-a3f2"),
          encoding: "utf8",
          env: { ...process.env, CLAUDE_LOGS_DIR: logs },
          timeout: 60_000,
        },
      );
      assert.equal(result.status, 0, result.stderr);
      const lastLine = result.stdout
        .split("\n")
        .filter((line) => line !== "")
        .at(-1);
      assert.equal(lastLine, createdPath(repo.commonDir));

      const failing = spawnSync(
        "sh",
        [hookTimer, "WorktreeCreate", "0", `bun ${createEntry}`],
        {
          input: "",
          encoding: "utf8",
          env: { ...process.env, CLAUDE_LOGS_DIR: logs },
          timeout: 60_000,
        },
      );
      assert.equal(failing.status, 1);
      assert.equal(failing.stdout, "");
    });

    it("E03: a git-worktree-deps that writes to stdout and stderr leaves the entry's stdout as the path alone", () => {
      const repo = createRepo(temp);
      const bin = join(testHome, ".local", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        join(bin, "git-worktree-deps"),
        "#!/bin/sh\necho noise-on-stdout\necho noise-on-stderr >&2\nexit 3\n",
        { mode: 0o755 },
      );
      const result = runBun(
        createEntry,
        createPayload(repo.dir, "bold-oak-a3f2"),
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `${createdPath(repo.commonDir)}\n`);
      assert.match(result.stderr, /noise-on-stdout/);
      assert.match(result.stderr, /noise-on-stderr/);
      assert.match(result.stderr, /status 3/);
    });

    it("E04: a missing git-worktree-deps still exits 0 with the path alone on stdout", () => {
      const repo = createRepo(temp);
      rmSync(join(testHome, ".local", "bin", "git-worktree-deps"), {
        force: true,
      });
      const result = runBun(
        createEntry,
        createPayload(repo.dir, "bold-oak-a3f2"),
      );
      assert.match(result.stderr, /git-worktree-deps/);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `${createdPath(repo.commonDir)}\n`);
    });

    it("E06: importing an entry runs nothing", () => {
      const repo = createRepo(temp);
      const dir = temp.make("cwt-import-");
      for (const [entry, payload] of [
        [createEntry, createPayload(repo.dir, "never")],
        [
          cleanupEntry,
          JSON.stringify({
            hook_event_name: "SubagentStop",
            agent_id: "abc",
            cwd: repo.dir,
          }),
        ],
      ] as const) {
        const script = join(dir, "import.mjs");
        writeFileSync(
          script,
          `await import(${JSON.stringify(pathToFileURL(entry).href)});\n`,
        );
        // The payload would make a running entry create / look for a worktree.
        const result = runBun(script, payload);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr, "");
      }
      assert.equal(git(repo.dir, "branch", "--list", "worktree-*"), "");
    });
  },
);
