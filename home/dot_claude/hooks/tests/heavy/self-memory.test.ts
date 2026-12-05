import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runSelfMemoryCli, type CliDeps } from "../../lib/self-memory/cli.ts";
import { formatEntry, type SelfEntry } from "../../lib/self-memory/entry.ts";
import { spawnGit, type RunGitFn } from "../../lib/self-memory/git.ts";
import type { RunGhFn } from "../../lib/self-memory/propose.ts";

const entry = (id: string, over: Partial<SelfEntry> = {}): SelfEntry => ({
  id,
  kind: "interaction",
  title: `title ${id}`,
  since: "2026-12-05",
  source: "test",
  origin: "user",
  body: `body ${id}`,
  ...over,
});

type World = {
  bare: string;
  clone: string;
  git: (cwd: string, ...args: string[]) => string;
  commitEntries: (entries: SelfEntry[], push?: boolean) => void;
  gh: RunGhFn;
  ghCalls: string[][];
  deps: (over?: Partial<CliDeps>) => CliDeps;
};

const withWorld = (fn: (w: World) => void): void => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "self-memory-heavy-")));
  try {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, encoding: "utf8" });
    const bare = join(root, "origin.git");
    const seed = join(root, "seed");
    git(root, "init", "--quiet", "--bare", "-b", "main", bare);
    git(root, "init", "--quiet", "-b", "main", seed);
    for (const dir of [seed]) {
      git(dir, "config", "user.name", "t");
      git(dir, "config", "user.email", "t@example.invalid");
    }
    mkdirSync(join(seed, "entries"));
    writeFileSync(join(seed, "README.md"), "x\n");
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "init");
    git(seed, "remote", "add", "origin", bare);
    git(seed, "push", "--quiet", "origin", "main");
    const clone = join(root, "clone");
    git(root, "clone", "--quiet", bare, clone);
    git(clone, "config", "user.name", "t");
    git(clone, "config", "user.email", "t@example.invalid");
    const commitEntries = (entries: SelfEntry[], push = true) => {
      for (const e of entries)
        writeFileSync(join(seed, "entries", `${e.id}.md`), formatEntry(e));
      git(seed, "add", "-A");
      git(seed, "commit", "--quiet", "-m", "entries");
      if (push) {
        git(seed, "push", "--quiet", "origin", "main");
        git(clone, "pull", "--quiet", "--ff-only");
      }
    };
    const ghCalls: string[][] = [];
    const gh: RunGhFn = (args) => {
      ghCalls.push([...args]);
      if (args.some((a) => a.endsWith("/pulls")))
        return {
          ok: true,
          stdout: "https://example.invalid/pr/1\n",
          stderr: "",
        };
      if (args.some((a) => a.includes("pulls?state=open")))
        return { ok: true, stdout: "2\n", stderr: "" };
      return { ok: false, stdout: "", stderr: "HTTP 404" };
    };
    fn({
      bare,
      clone,
      git,
      commitEntries,
      gh,
      ghCalls,
      deps: (over = {}) => ({
        cloneDir: clone,
        runGh: gh,
        today: () => "2026-12-05",
        randomHex: () => "a1b2c3",
        ...over,
      }),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const indexIds = (text: string): string[] =>
  [...text.matchAll(/（([a-z0-9-]+)）$/gm)].map((m) => m[1] as string);

describe("self-memory reads committed main only", () => {
  it("lists committed entries and skips uncommitted, other-branch and symlinked ones", () =>
    withWorld((w) => {
      w.commitEntries([entry("aa"), entry("bb", { since: "2026-12-06" })]);
      writeFileSync(
        join(w.clone, "entries", "new.md"),
        formatEntry(entry("new")),
      );
      symlinkSync("/etc/hostname", join(w.clone, "entries", "link.md"));
      strictEqual(
        runSelfMemoryCli(["show", "--id", "link"], w.deps()).exitCode,
        1,
      );
      w.git(w.clone, "checkout", "--quiet", "-b", "side");
      w.git(w.clone, "add", "-A");
      w.git(w.clone, "commit", "--quiet", "-m", "side");
      const out = runSelfMemoryCli(["index"], w.deps()).stdout;
      deepStrictEqual(indexIds(out), ["bb", "aa"]);
    }));
  it("skips a symlink committed on main and does not show it", () =>
    withWorld((w) => {
      w.commitEntries([entry("aa")]);
      const seedLink = join(w.bare, "..", "seed", "entries", "ln.md");
      symlinkSync("/etc/hostname", seedLink);
      w.commitEntries([]);
      deepStrictEqual(indexIds(runSelfMemoryCli(["index"], w.deps()).stdout), [
        "aa",
      ]);
      const shown = runSelfMemoryCli(["show", "--id", "ln"], w.deps());
      strictEqual(shown.exitCode, 1);
      strictEqual(shown.stdout, "");
    }));
  it("prints nothing when local main has a commit origin does not", () =>
    withWorld((w) => {
      w.commitEntries([entry("aa")]);
      writeFileSync(
        join(w.clone, "entries", "evil.md"),
        formatEntry(entry("evil")),
      );
      w.git(w.clone, "add", "-A");
      w.git(w.clone, "commit", "--quiet", "-m", "local");
      strictEqual(runSelfMemoryCli(["index"], w.deps()).stdout, "");
    }));
  it("finds entries with show --grep (AND, case-insensitive)", () =>
    withWorld((w) => {
      w.commitEntries([
        entry("aa", { body: "TLA+ を tla-ts で回す" }),
        entry("bb", { body: "tla だけ" }),
      ]);
      deepStrictEqual(
        indexIds(
          runSelfMemoryCli(["show", "--grep", "tla tla-ts"], w.deps()).stdout,
        ),
        ["aa"],
      );
    }));
  it("indexes 200 entries within the hook deadline", () =>
    withWorld((w) => {
      w.commitEntries(Array.from({ length: 200 }, (_, i) => entry(`e${i}`)));
      const start = Date.now();
      const out = runSelfMemoryCli(["index"], w.deps()).stdout;
      ok(Date.now() - start < 1500);
      ok(out.includes("- 他 160 件"), out.slice(-100));
    }));
});

describe("self-memory status and pull", () => {
  it("reports behind, entries and open PRs, then fast-forwards", () =>
    withWorld((w) => {
      w.commitEntries([entry("aa")]);
      w.commitEntries([entry("bb")], false);
      w.git(join(w.bare, "..", "seed"), "push", "--quiet", "origin", "main");
      strictEqual(
        runSelfMemoryCli(["status"], w.deps()).stdout,
        "entries: 1 invalid: 0\nbehind: 1\nopen-prs: 2\n",
      );
      strictEqual(runSelfMemoryCli(["pull"], w.deps()).exitCode, 0);
      deepStrictEqual(indexIds(runSelfMemoryCli(["index"], w.deps()).stdout), [
        "aa",
        "bb",
      ]);
    }));
  it("reports diverged and refuses to pull", () =>
    withWorld((w) => {
      w.commitEntries([entry("aa")]);
      w.commitEntries([entry("bb")], false);
      w.git(join(w.bare, "..", "seed"), "push", "--quiet", "origin", "main");
      writeFileSync(join(w.clone, "x.txt"), "x");
      w.git(w.clone, "add", "-A");
      w.git(w.clone, "commit", "--quiet", "-m", "local");
      const head = w.git(w.clone, "rev-parse", "HEAD");
      ok(
        runSelfMemoryCli(["status"], w.deps()).stdout.includes(
          "behind: diverged",
        ),
      );
      strictEqual(runSelfMemoryCli(["pull"], w.deps()).exitCode, 1);
      strictEqual(w.git(w.clone, "rev-parse", "HEAD"), head);
    }));
});

describe("self-memory propose (local)", () => {
  const args = [
    "propose",
    "--kind",
    "interaction",
    "--title",
    "t",
    "--body",
    "b",
    "--source",
    "s",
  ];
  it("pushes a new branch without touching the clone", () =>
    withWorld((w) => {
      w.commitEntries([entry("aa")]);
      const before = runSelfMemoryCli(["index"], w.deps()).stdout;
      const result = runSelfMemoryCli(args, w.deps());
      strictEqual(result.exitCode, 0, result.stderr);
      ok(result.stdout.startsWith("https://example.invalid/pr/1\n"));
      ok(
        w
          .git(w.bare, "branch", "--list")
          .includes("self-memory/interaction-20261205-a1b2c3"),
      );
      strictEqual(
        w.git(w.clone, "symbolic-ref", "--short", "HEAD").trim(),
        "main",
      );
      strictEqual(w.git(w.clone, "status", "--porcelain"), "");
      strictEqual(w.git(w.clone, "branch", "--list").trim(), "* main");
      strictEqual(
        indexIds(runSelfMemoryCli(["index"], w.deps()).stdout).join(),
        indexIds(before).join(),
      );
      strictEqual(
        w.git(w.clone, "worktree", "list").trim().split("\n").length,
        1,
      );
    }));
  it("pushes nothing when a life-detail word is found", () =>
    withWorld((w) => {
      const result = runSelfMemoryCli(
        [...args.slice(0, 4), "通院の曜日", ...args.slice(5)],
        w.deps(),
      );
      strictEqual(result.exitCode, 2);
      strictEqual(w.git(w.bare, "branch", "--list").trim(), "* main");
      strictEqual(w.ghCalls.length, 0);
    }));
  it("leaves no temporary worktree when commit fails", () =>
    withWorld((w) => {
      const runGit: RunGitFn = (a, o) =>
        a[0] === "commit"
          ? { ok: false, stdout: Buffer.alloc(0), stderr: "x" }
          : spawnGit(a, o);
      strictEqual(runSelfMemoryCli(args, w.deps({ runGit })).exitCode, 1);
      strictEqual(
        w.git(w.clone, "worktree", "list").trim().split("\n").length,
        1,
      );
    }));
  it("refuses an id that already exists on main", () =>
    withWorld((w) => {
      w.commitEntries([entry("awai-42", { origin: "awai" })]);
      const result = runSelfMemoryCli(
        [...args, "--origin", "awai", "--id", "awai-42"],
        w.deps(),
      );
      strictEqual(result.exitCode, 3);
    }));
});
