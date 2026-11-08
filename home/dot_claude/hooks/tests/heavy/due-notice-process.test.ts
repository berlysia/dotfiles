import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import {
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
import { after, test } from "node:test";
import { FAILED_LINE } from "../../lib/due-notice.ts";

const HOOKS = realpathSync(join(import.meta.dirname, "../.."));
const WRAPPER = join(HOOKS, "../../dot_local/bin/executable_due-notice");
const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "due-process-")));
  dirs.push(base);
  const home = join(base, "home");
  const cwd = join(base, "cwd");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(cwd);
  symlinkSync(HOOKS, join(home, ".claude/hooks"));
  return { base, home, cwd };
}
function index(cwd: string, text = "- 2000-01-01 [untrusted title](a.md)\n") {
  mkdirSync(join(cwd, "docs/plans"), { recursive: true });
  const file = join(cwd, "docs/plans/due.md");
  writeFileSync(file, text);
  return file;
}
function run(
  s: ReturnType<typeof setup>,
  args: string[] = [],
  extra: Record<string, string> = {},
) {
  const r = spawnSync("bash", [WRAPPER, ...args], {
    cwd: s.cwd,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: s.home,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...extra,
    },
    encoding: "utf8",
    timeout: 5000,
  });
  strictEqual(r.error, undefined, String(r.error));
  strictEqual(r.status, args.length > 1 ? 2 : 0);
  if (args.length <= 1) strictEqual(r.stderr, "");
  return r;
}

test("wrapper prints exactly one overdue line or stays silent", () => {
  const s = setup();
  strictEqual(run(s).stdout, "");
  index(s.cwd);
  const r = run(s);
  strictEqual(r.status, 0);
  deepStrictEqual(r.stdout.trim().split("\n").length, 1);
  ok(r.stdout.startsWith("[due]"));
  ok(!r.stdout.includes("untrusted title"));
});
for (const kind of ["fifo", "symlink", "large", "escape"] as const)
  test(`wrapper rejects ${kind} without waiting for a writer`, () => {
    const s = setup();
    const file = index(s.cwd);
    rmSync(file);
    if (kind === "fifo") execFileSync("mkfifo", [file]);
    else if (kind === "symlink") {
      writeFileSync(join(s.base, "target"), "- 2000-01-01 [x](a.md)");
      symlinkSync(join(s.base, "target"), file);
    } else if (kind === "large") writeFileSync(file, "x".repeat(65537));
    else {
      rmSync(join(s.cwd, "docs/plans"), { recursive: true });
      mkdirSync(join(s.base, "outside"));
      symlinkSync(join(s.base, "outside"), join(s.cwd, "docs/plans"));
    }
    const r = run(s);
    strictEqual(r.status, 0);
    strictEqual(r.stdout, `${FAILED_LINE}\n`);
  });
for (const arg of ["--help", "-h"])
  test(`wrapper ${arg} precedes reading cwd`, () => {
    const s = setup();
    index(s.cwd, "x".repeat(65537));
    const r = run(s, [arg]);
    strictEqual(r.status, 0);
    ok(r.stdout.includes("usage: due-notice"));
    ok(!r.stdout.includes(FAILED_LINE));
  });
test("wrapper rejects arguments with usage on stderr", () => {
  const r = run(setup(), ["--root", "/tmp"]);
  strictEqual(r.status, 2);
  strictEqual(r.stdout, "");
  ok(r.stderr.includes("usage: due-notice"));
});
test("wrapper ignores Claude root and disable overrides", () => {
  const s = setup();
  const other = join(s.base, "other");
  index(other);
  const env = {
    CLAUDE_TEST_CWD: other,
    CLAUDE_PROJECT_DIR: other,
    CLAUDE_HOOKS_DISABLE_DUE_NOTICE: "1",
  };
  strictEqual(run(s, [], env).stdout, "");
  index(s.cwd);
  ok(run(s, [], env).stdout.startsWith("[due]"));
});
test("wrapper ignores cwd preload and env file", () => {
  const s = setup();
  const marker = join(s.cwd, "preload-ran");
  writeFileSync(
    join(s.cwd, "preload.ts"),
    'import { writeFileSync } from "node:fs"; writeFileSync("preload-ran", "ran");',
  );
  writeFileSync(join(s.cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(join(s.cwd, ".env"), "DUE_UNTRUSTED_ENV=1\n");
  const r = run(s);
  strictEqual(r.status, 0);
  strictEqual(r.stdout, "");
  strictEqual(existsSync(marker), false);
});
