// Process tests for git-sequential-stage against real git repositories.
// The patch parsing is unit-tested in tests/git-sequential-stage.test.ts.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

const MAIN = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../home/dot_local/share/git-sequential-stage/main.ts",
);
const roots = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
}

function repo(files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gss-")));
  roots.push(root);
  const dir = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: GIT_ENV });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}

function gss(cwd, ...args) {
  const r = spawnSync("bun", [MAIN, ...args], {
    cwd,
    env: GIT_ENV,
    encoding: "utf8",
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Writes `git diff HEAD` to a patch file outside the work tree. */
function snapshot(dir) {
  const patch = join(dirname(dir), "changes.patch");
  writeFileSync(patch, git(dir, "diff", "HEAD"));
  return patch;
}

const lines = (n, edit = {}) =>
  Array.from({ length: n }, (_, i) => edit[i + 1] ?? String(i + 1)).join("\n") +
  "\n";
const staged = (dir) => git(dir, "diff", "--cached", "-U0", "--no-color");
const changedLines = (diff) =>
  diff.split("\n").filter((l) => /^[-+][^-+]/.test(l));

test("stages only the chosen hunk and leaves the working tree alone", () => {
  const dir = repo({ f: lines(30) });
  writeFileSync(join(dir, "f"), lines(30, { 2: "two", 25: "x25" }));
  const patch = snapshot(dir);
  assert.equal(gss(dir, "count-hunks").stdout, "f: 2\n");
  const r = gss(dir, "stage", `-patch=${patch}`, "-hunk=f:2");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "Successfully staged specified hunks\n");
  assert.deepEqual(changedLines(staged(dir)), ["-25", "+x25"]);
  assert.equal(
    readFileSync(join(dir, "f"), "utf8"),
    lines(30, { 2: "two", 25: "x25" }),
  );
});

test("works where go-git refuses to open the repository (extensions.worktreeconfig)", () => {
  const dir = repo({ f: lines(30) });
  git(dir, "config", "extensions.worktreeconfig", "true");
  writeFileSync(join(dir, "f"), lines(30, { 2: "two", 25: "x25" }));
  const patch = snapshot(dir);
  const r = gss(dir, "stage", "-patch", patch, "--hunk", "f:1");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(changedLines(staged(dir)), ["-2", "+two"]);
});

test("stages a later hunk of the same patch after an earlier one was committed", () => {
  const dir = repo({ f: lines(30) });
  writeFileSync(join(dir, "f"), lines(30, { 2: "a\nb\nc", 25: "x25" }));
  const patch = snapshot(dir);
  assert.equal(gss(dir, "stage", `-patch=${patch}`, "-hunk=f:1").status, 0);
  git(dir, "commit", "-qm", "first");
  const r = gss(dir, "stage", `-patch=${patch}`, "-hunk=f:2");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(changedLines(staged(dir)), ["-25", "+x25"]);
});

test("a hunk already in the index is reported and nothing is staged", () => {
  const dir = repo({ f: lines(30) });
  writeFileSync(join(dir, "f"), lines(30, { 2: "two", 25: "x25" }));
  const patch = snapshot(dir);
  gss(dir, "stage", `-patch=${patch}`, "-hunk=f:1");
  git(dir, "commit", "-qm", "first");
  const r = gss(dir, "stage", `-patch=${patch}`, "-hunk=f:2", "-hunk=f:1");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /hunk 1 of "f" is already staged/);
  assert.equal(staged(dir), "");
});

test("refuses when the index already has staged changes", () => {
  const dir = repo({ f: lines(30), g: "g\n" });
  writeFileSync(join(dir, "f"), lines(30, { 2: "two" }));
  writeFileSync(join(dir, "g"), "G\n");
  const patch = snapshot(dir);
  git(dir, "add", "g");
  const r = gss(dir, "stage", `-patch=${patch}`, "-hunk=f:1");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /SAFETY_CHECK_FAILED: staging_area_not_clean/);
  assert.match(r.stderr, /M\tg/);
});

test("all or nothing: a bad spec after a good one stages nothing", () => {
  const dir = repo({ f: lines(30), bin: Buffer.from([0, 1, 2]) });
  writeFileSync(join(dir, "f"), lines(30, { 2: "two" }));
  writeFileSync(join(dir, "bin"), Buffer.from([0, 9, 9]));
  const patch = snapshot(dir);
  const before = git(dir, "ls-files", "-s");
  const r = gss(dir, "stage", `-patch=${patch}`, "-hunk=bin:*", "-hunk=f:9");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /out of range/);
  assert.equal(git(dir, "ls-files", "-s"), before);
});

test("all or nothing: git refusing a later hunk rolls back the earlier ones", () => {
  const dir = repo({ f: lines(30), g: lines(10) });
  writeFileSync(join(dir, "f"), lines(30, { 2: "two" }));
  writeFileSync(join(dir, "g"), lines(10, { 5: "five" }));
  const patch = snapshot(dir);
  // Make g's hunk inapplicable: commit a different change to the same line.
  writeFileSync(join(dir, "g"), lines(10, { 5: "FIVE" }));
  git(dir, "commit", "-qm", "conflict", "--", "g");
  const before = git(dir, "ls-files", "-s");
  const r = gss(dir, "stage", `-patch=${patch}`, "-hunk=f:1", "-hunk=g:1");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /git apply --cached refused hunk 1 of "g"/);
  assert.equal(git(dir, "ls-files", "-s"), before);
  const gitDir = join(dir, ".git");
  assert.equal(existsSync(join(gitDir, "index.lock")), false);
});

test("an existing index.lock stops the run and is left in place", () => {
  const dir = repo({ f: lines(30) });
  writeFileSync(join(dir, "f"), lines(30, { 2: "two" }));
  const patch = snapshot(dir);
  writeFileSync(join(dir, ".git/index.lock"), "");
  const r = gss(dir, "stage", `-patch=${patch}`, "-hunk=f:1");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /index\.lock exists/);
  assert.equal(existsSync(join(dir, ".git/index.lock")), true);
  rmSync(join(dir, ".git/index.lock"));
  assert.equal(staged(dir), "");
});

test("in a linked worktree only that worktree's index changes", () => {
  const dir = repo({ f: lines(30) });
  const wt = join(dirname(dir), "wt");
  git(dir, "worktree", "add", "-q", "-b", "side", wt);
  writeFileSync(join(wt, "f"), lines(30, { 3: "three", 28: "x28" }));
  const patch = snapshot(wt);
  const r = gss(wt, "stage", `-patch=${patch}`, "-hunk=f:2");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(changedLines(staged(wt)), ["-28", "+x28"]);
  assert.equal(staged(dir), "");
});

test("with the same context twice, the hunk lands where the patch put it", () => {
  const block = "a\nb\nc\nd\nX\ne\nf\ng\nh\n";
  const dir = repo({ f: block + lines(20) + block });
  writeFileSync(
    join(dir, "f"),
    (block + lines(20) + block).replaceAll("X", "Y"),
  );
  const patch = snapshot(dir);
  assert.equal(gss(dir, "stage", `-patch=${patch}`, "-hunk=f:2").status, 0);
  assert.match(staged(dir), /^@@ -34 \+34 @@/m);
});

test("rename with changes: hunk 2 first, then hunk 1; a pure rename with :*", () => {
  const dir = repo({ a: lines(40), p: lines(5) });
  execFileSync("mv", [join(dir, "a"), join(dir, "b")]);
  writeFileSync(join(dir, "b"), lines(40, { 3: "three", 35: "x35" }));
  execFileSync("mv", [join(dir, "p"), join(dir, "q")]);
  git(dir, "add", "-N", "b", "q");
  const patch = join(dirname(dir), "changes.patch");
  writeFileSync(patch, git(dir, "diff", "HEAD", "-M"));
  assert.equal(gss(dir, "count-hunks").stdout, "b: 2\nq: *\n");

  let r = gss(dir, "stage", `-patch=${patch}`, "-hunk=b:2");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    git(dir, "diff", "--cached", "-M", "--name-status"),
    "R096\ta\tb\n",
  );
  git(dir, "commit", "-qm", "rename");

  r = gss(dir, "stage", `-patch=${patch}`, "-hunk=a:1", "-hunk=q:*");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    git(dir, "diff", "--cached", "-M", "--name-status"),
    "M\tb\nR100\tp\tq\n",
  );
});

test("new, intent-to-add and deleted files", () => {
  const dir = repo({ gone: "bye\n", keep: "k\n" });
  writeFileSync(join(dir, "added"), "hello\n");
  writeFileSync(join(dir, "ita"), "later\n");
  git(dir, "add", "-N", "added", "ita");
  rmSync(join(dir, "gone"));
  const patch = snapshot(dir);
  const r = gss(
    dir,
    "stage",
    `-patch=${patch}`,
    "-hunk=added:1",
    "-hunk=gone:*",
  );
  assert.equal(r.status, 0, r.stderr);
  assert.equal(
    git(dir, "diff", "--cached", "--name-status"),
    "A\tadded\nD\tgone\n",
  );
  // The other intent-to-add entry is still there and still unstaged.
  assert.match(git(dir, "diff", "--name-status"), /^A\tita$/m);
});

test("usage errors exit 2 and --help exits 0", () => {
  const dir = repo({ f: "x\n" });
  assert.equal(gss(dir, "stage", "-hunk=f:1").status, 2);
  assert.equal(gss(dir, "stage", "-patch").status, 2);
  assert.equal(gss(dir, "stage", "-bogus=1").status, 2);
  assert.equal(gss(dir, "count-hunks", "extra").status, 2);
  const help = gss(dir, "stage", "--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /count-hunks/);
});
