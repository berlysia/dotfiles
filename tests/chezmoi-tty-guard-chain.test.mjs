// Runs chezmoi-tty-guard as outer and inner guards that hand the terminal settings on, against a fake
// stty. Apart from chezmoi-tty-guard.test.mjs so that the two run in parallel.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FAKE_STTY, INITIAL_TTY_FLAGS as INITIAL } from "./lib/fake-stty.mjs";

const guard = path.join(
  import.meta.dirname,
  "../home/dot_local/bin/executable_chezmoi-tty-guard",
);

let dir;
let state;
let log;
let tmp;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tty-chain-")));
  state = path.join(dir, "state");
  log = path.join(dir, "tty-changes.log");
  tmp = path.join(dir, "tmp");
  fs.mkdirSync(tmp);
  fs.writeFileSync(state, `${INITIAL}\n`);
  fs.writeFileSync(path.join(dir, "tty"), "");
  fs.writeFileSync(path.join(dir, "stty"), FAKE_STTY, { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

// detached: the guard runs without a controlling terminal, so the real /dev/tty is never touched.
function runGuard(label, script, env) {
  return spawnSync(guard, ["run", label, "--", "/bin/sh", "-c", script], {
    env: {
      PATH: "/usr/bin:/bin",
      HOME: dir,
      TMPDIR: tmp,
      G: guard,
      FAKE_STTY_STATE: state,
      FAKE_STTY_CALLS: path.join(dir, "calls"),
      CHEZMOI_TTY_GUARD_TEST: "1",
      CHEZMOI_TTY_GUARD_STTY: path.join(dir, "stty"),
      CHEZMOI_TTY_GUARD_TTY: path.join(dir, "tty"),
      CHEZMOI_TTY_GUARD_LOG: log,
      ...env,
    },
    encoding: "utf8",
    detached: true,
    timeout: 5000,
  });
}

const words = () => fs.readFileSync(state, "utf8").trim();
const entries = () =>
  fs.existsSync(log)
    ? fs
        .readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => l.split("\t").slice(1))
    : [];
const guardLines = (stderr) =>
  stderr.split("\n").filter((l) => l.startsWith("chezmoi-tty-guard:"));

describe("chezmoi-tty-guard chain", () => {
  // The child of the outer guard runs inner guards as "$G" run <label> -- <cmd>.
  const runOuter = (script, env = {}) =>
    runGuard("outer", script, { CHEZMOI_TTY_GUARD_CHAIN: "new", ...env });
  const set = (flag) => `"$CHEZMOI_TTY_GUARD_STTY" ${flag}`;

  it("records a change between two guarded commands", () => {
    const r = runOuter(
      `"$G" run A -- true; ${set("-onlcr")}; "$G" run B -- cat "$FAKE_STTY_STATE"`,
    );
    assert.equal(r.status, 0);
    assert.deepEqual(entries(), [["between A and B", "-onlcr"]]);
    assert.deepEqual(guardLines(r.stderr), [
      "chezmoi-tty-guard: terminal settings changed between A and B (-onlcr); restored",
    ]);
    assert.equal(r.stdout.trim(), INITIAL);
    assert.equal(words(), INITIAL);
  });

  it("records a change before the first guarded command", () => {
    runOuter(`${set("-onlcr")}; "$G" run A -- true`);
    assert.deepEqual(entries(), [["between outer and A", "-onlcr"]]);
    assert.equal(words(), INITIAL);
  });

  it("records a change after the last guarded command", () => {
    const r = runOuter(
      `"$G" run A -- true; "$G" run B -- true; ${set("-opost")}; exit 3`,
    );
    assert.equal(r.status, 3);
    assert.deepEqual(entries(), [["between B and end of outer", "-opost"]]);
    assert.equal(words(), INITIAL);
  });

  it("names only the command when the change happens inside it", () => {
    runOuter(
      `"$G" run A -- true; "$G" run B -- /bin/sh -c '${set("-onlcr")}'; "$G" run C -- true`,
    );
    assert.deepEqual(entries(), [["B", "-onlcr"]]);
    assert.equal(words(), INITIAL);
  });

  it("removes the chain directory", () => {
    const r = runOuter(
      `test -f "$CHEZMOI_TTY_GUARD_CHAIN" || exit 9; "$G" run A -- true`,
    );
    assert.equal(r.status, 0);
    assert.deepEqual(fs.readdirSync(tmp), []);
  });

  it("runs the child when the chain cannot be created", () => {
    const r = runOuter(
      `"$G" run A -- true; ${set("-onlcr")}; "$G" run B -- true; exit 7`,
      { TMPDIR: path.join(dir, "missing") },
    );
    assert.equal(r.status, 7);
    assert.deepEqual(entries(), [["outer", "-onlcr"]]);
    assert.equal(words(), INITIAL);
  });

  // Each chain holds settings unlike the terminal's, so a guard that trusted it would change them.
  const other = "fake:-icanon:-opost\nA\n-icanon\n-opost\n";
  for (const [name, make] of [
    ["missing", () => {}],
    [
      "a symlink",
      (file) => {
        fs.writeFileSync(`${file}.target`, other);
        fs.symlinkSync(`${file}.target`, file);
      },
    ],
    ["a fifo", (file) => spawnSync("mkfifo", [file])],
    ["empty", (file) => fs.writeFileSync(file, "")],
    [
      "an option for stty",
      (file) => fs.writeFileSync(file, "-icanon\nA\n-icanon\n"),
    ],
    [
      "a mode name for stty",
      (file) => fs.writeFileSync(file, "raw\nA\n-icanon\n"),
    ],
  ]) {
    it(`ignores a chain file it cannot trust: ${name}`, () => {
      const file = path.join(dir, "chain");
      make(file);
      const read = () =>
        fs.statSync(file, { throwIfNoEntry: false })?.isFile()
          ? fs.readFileSync(file, "utf8")
          : null;
      const before = read();
      const r = runGuard("B", "exit 5", { CHEZMOI_TTY_GUARD_CHAIN: file });
      assert.equal(r.status, 5);
      assert.deepEqual(entries(), []);
      assert.equal(words(), INITIAL);
      assert.equal(read(), before);
    });
  }

  it("says so when a between change cannot be restored", () => {
    const r = runOuter(
      `"$G" run A -- true; ${set("-onlcr")}; "$G" run B -- true; exit 4`,
      { FAKE_STTY_FAIL_RESTORE: "1" },
    );
    assert.equal(r.status, 4);
    assert.match(
      r.stderr,
      /changed between A and B \(-onlcr\); could not restore; run: stty sane/,
    );
    assert.doesNotMatch(r.stderr, /restored/);
  });

  it("replaces control characters in both labels", () => {
    const r = runOuter(
      `"$G" run "$(printf 'a\\033b')" -- true; ${set("-onlcr")}; "$G" run "$(printf 'c\\td')" -- true`,
    );
    assert.equal(r.stderr.includes("\u001b"), false);
    assert.deepEqual(entries(), [["between a?b and c?d", "-onlcr"]]);
  });

  it("replaces control characters in a label read from the chain file", () => {
    const file = path.join(dir, "chain");
    fs.writeFileSync(file, "fake:-icanon\na\u001bb\n-icanon\n");
    const r = runGuard("B", "true", { CHEZMOI_TTY_GUARD_CHAIN: file });
    assert.equal(r.stderr.includes("\u001b"), false);
    assert.equal(entries()[0][0], "between a?b and B");
  });
});
