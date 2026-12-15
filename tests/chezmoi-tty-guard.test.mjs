// Runs chezmoi-tty-guard as a process against a fake stty whose terminal state lives in a file.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FAKE_STTY, INITIAL_TTY_FLAGS } from "./lib/fake-stty.mjs";

const repo = path.join(import.meta.dirname, "..");
const guard = path.join(
  repo,
  "home/dot_local/bin/executable_chezmoi-tty-guard",
);
const configTemplate = path.join(repo, "home/.chezmoi.toml.tmpl");

const INITIAL = INITIAL_TTY_FLAGS;

const MAC_STTY_A = `speed 9600 baud; 24 rows; 80 columns;
lflags: icanon isig iexten echo echoe -echok echoke -echonl echoctl
\t-echoprt -altwerase -noflsh -tostop -flusho -pendin -nokerninfo
\t-extproc
iflags: -istrip icrnl -inlcr -igncr ixon -ixoff ixany imaxbel iutf8
\t-ignbrk brkint -inpck -ignpar -parmrk
oflags: opost onlcr -oxtabs -onocr -onlret
cflags: cread cs8 -parenb -parodd hupcl -clocal -cstopb -crtscts -dsrflow
\t-dtrflow -mdmbuf
cchars: discard = ^O; dsusp = ^Y; eof = ^D; eol = <undef>;
\teol2 = <undef>; erase = ^?; intr = ^C; kill = ^U; lnext = ^V;
\tmin = 1; quit = ^\\; reprint = ^R; start = ^Q; status = ^T;
\tstop = ^S; susp = ^Z; time = 0; werase = ^W;
`;

const LINUX_STTY_A = `speed 38400 baud; rows 24; columns 80; line = 0;
intr = ^C; quit = ^\\; erase = ^?; kill = ^U; eof = ^D; eol = <undef>;
eol2 = <undef>; swtch = <undef>; start = ^Q; stop = ^S; susp = ^Z; rprnt = ^R;
werase = ^W; lnext = ^V; discard = ^O; min = 1; time = 0;
-parenb -parodd -cmspar cs8 -hupcl -cstopb cread -clocal -crtscts
-ignbrk -brkint -ignpar -parmrk -inpck -istrip -inlcr -igncr icrnl ixon -ixoff
-iuclc -ixany -imaxbel iutf8
opost -olcuc -ocrnl onlcr -onocr -onlret -ofill -ofdel nl0 cr0 tab0 bs0 vt0 ff0
isig icanon iexten echo echoe echok -echonl -noflsh -xcase -tostop -echoprt
echoctl echoke -flusho -extproc
`;

let dir;
let state;
let calls;
let tty;
let log;
let fakeStty;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tty-guard-")));
  state = path.join(dir, "state");
  calls = path.join(dir, "calls");
  tty = path.join(dir, "tty");
  log = path.join(dir, "tty-changes.log");
  fakeStty = path.join(dir, "stty");
  fs.writeFileSync(state, `${INITIAL}\n`);
  fs.writeFileSync(calls, "");
  fs.writeFileSync(tty, "");
  fs.writeFileSync(fakeStty, FAKE_STTY, { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function baseEnv(extra = {}) {
  return {
    PATH: "/usr/bin:/bin",
    HOME: dir,
    XDG_STATE_HOME: path.join(dir, "xdg-state"),
    FAKE_STTY_STATE: state,
    FAKE_STTY_CALLS: calls,
    CHEZMOI_TTY_GUARD_TEST: "1",
    CHEZMOI_TTY_GUARD_STTY: fakeStty,
    CHEZMOI_TTY_GUARD_TTY: tty,
    CHEZMOI_TTY_GUARD_LOG: log,
    ...extra,
  };
}

// detached: the guard runs without a controlling terminal, so the real /dev/tty is never touched.
function runGuard(label, script, { env = {}, input } = {}) {
  return spawnSync(guard, ["run", label, "--", "/bin/sh", "-c", script], {
    env: baseEnv(env),
    encoding: "utf8",
    input,
    detached: true,
  });
}

const words = () => fs.readFileSync(state, "utf8").trim();
const logLines = () =>
  fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean)
    : [];
const guardLines = (stderr) =>
  stderr.split("\n").filter((l) => l.startsWith("chezmoi-tty-guard:"));

describe("chezmoi-tty-guard run", () => {
  it("restores flags a child changed and records the script", () => {
    const r = runGuard(
      ".chezmoiscripts/run_after_x.sh",
      `"$CHEZMOI_TTY_GUARD_STTY" -onlcr -opost; exit 3`,
    );
    assert.equal(r.status, 3);
    assert.equal(words(), INITIAL);
    const lines = guardLines(r.stderr);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /\.chezmoiscripts\/run_after_x\.sh/);
    const entries = logLines();
    assert.equal(entries.length, 1);
    const cols = entries[0].split("\t");
    assert.equal(cols.length, 3);
    assert.match(cols[0], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.equal(cols[1], ".chezmoiscripts/run_after_x.sh");
    assert.equal(cols[2], "-onlcr -opost");
  });

  it("prints only the after-side words", () => {
    const r = runGuard("s", `"$CHEZMOI_TTY_GUARD_STTY" -onlcr -opost`);
    const [line] = guardLines(r.stderr);
    assert.match(line, /\(-onlcr -opost\); restored$/);
  });

  it("stays silent when nothing changed", () => {
    const r = runGuard("s", "echo child-out >&2; exit 0");
    assert.equal(r.status, 0);
    assert.equal(r.stderr, "child-out\n");
    assert.equal(fs.existsSync(log), false);
  });

  it("ignores pendin", () => {
    const r = runGuard("s", `"$CHEZMOI_TTY_GUARD_STTY" pendin`);
    assert.equal(r.status, 0);
    assert.deepEqual(guardLines(r.stderr), []);
    assert.equal(fs.existsSync(log), false);
  });

  it("runs the child without a terminal", () => {
    const r = runGuard("s", "exit 7", {
      env: { CHEZMOI_TTY_GUARD_TTY: path.join(dir, "missing") },
    });
    assert.equal(r.status, 7);
    assert.equal(r.stderr, "");
    assert.equal(fs.existsSync(log), false);
  });

  it("runs the child when the terminal cannot be opened", () => {
    fs.chmodSync(tty, 0o000);
    const r = runGuard("s", "exit 7");
    fs.chmodSync(tty, 0o600);
    assert.equal(r.status, 7);
    assert.equal(r.stderr, "");
    assert.equal(fs.existsSync(log), false);
  });

  it("restores before exiting on SIGINT", () => {
    const r = runGuard(
      "s",
      `"$CHEZMOI_TTY_GUARD_STTY" -onlcr; kill -INT $PPID; exit 0`,
    );
    assert.equal(r.status, 130);
    assert.equal(words(), INITIAL);
  });

  it("restores before exiting on SIGTERM", () => {
    const r = runGuard(
      "s",
      `"$CHEZMOI_TTY_GUARD_STTY" -onlcr; kill -TERM $PPID; exit 0`,
    );
    assert.equal(r.status, 143);
    assert.equal(words(), INITIAL);
  });

  it("keeps the child's exit code when restoring fails", () => {
    const r = runGuard("s", `"$CHEZMOI_TTY_GUARD_STTY" -onlcr; exit 5`, {
      env: { FAKE_STTY_FAIL_RESTORE: "1" },
    });
    assert.equal(r.status, 5);
  });

  it("passes stdin to the child", () => {
    const r = runGuard("s", 'read x; echo "$x"', { input: "hello\n" });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "hello\n");
  });

  it("replaces control characters in the label", () => {
    const r = runGuard("a\u001b[31mb\nc", `"$CHEZMOI_TTY_GUARD_STTY" -onlcr`);
    const lines = guardLines(r.stderr);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /a\?\[31mb\?c/);
    assert.equal(r.stderr.includes("\u001b"), false);
    const entries = logLines();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].split("\t")[1], "a?[31mb?c");
  });

  it("runs the child when the label is empty", () => {
    const r = runGuard("", "exit 4");
    assert.equal(r.status, 4);
  });

  for (const [name, fixture] of [
    ["macOS", MAC_STTY_A],
    ["Linux", LINUX_STTY_A],
  ]) {
    it(`real ${name} stty -a output yields no change, and one flipped word is found`, () => {
      const fixtureFile = path.join(dir, `${name}.txt`);
      fs.writeFileSync(fixtureFile, fixture);
      const env = { FAKE_STTY_FIXTURE: fixtureFile };
      const quiet = runGuard("s", "exit 0", { env });
      assert.deepEqual(guardLines(quiet.stderr), []);
      assert.equal(fs.existsSync(log), false);
      const flipped = runGuard("s", `"$CHEZMOI_TTY_GUARD_STTY" -onlcr`, {
        env,
      });
      const [line] = guardLines(flipped.stderr);
      assert.match(line, /\(-onlcr\); restored$/);
      assert.equal(words(), INITIAL);
    });
  }

  it("ignores the test overrides unless CHEZMOI_TTY_GUARD_TEST=1", () => {
    const r = runGuard("s", "exit 6", { env: { CHEZMOI_TTY_GUARD_TEST: "" } });
    assert.equal(r.status, 6);
    assert.equal(fs.readFileSync(calls, "utf8"), "");
  });

  it("exits 2 without a command", () => {
    const r = spawnSync(guard, ["run"], {
      env: baseEnv(),
      encoding: "utf8",
      detached: true,
    });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /usage/i);
  });
});

function renderConfig(home) {
  return spawnSync(
    "chezmoi",
    [
      "execute-template",
      "--init",
      "--config",
      path.join(home, "none.toml"),
      "--source",
      path.join(repo, "home"),
    ],
    {
      input: fs.readFileSync(configTemplate, "utf8"),
      env: { PATH: process.env.PATH, HOME: home },
      encoding: "utf8",
    },
  );
}

function interpretersSection(config) {
  // Up to the next table header line: the args value itself contains `[`.
  const lines = config.split("\n");
  const start = lines.indexOf("[interpreters.sh]");
  if (start === -1) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("["));
  return [lines[start], ...(end === -1 ? rest : rest.slice(0, end))].join("\n");
}

const hasChezmoi = spawnSync("chezmoi", ["--version"]).status === 0;

describe(
  "config template",
  { skip: hasChezmoi ? false : "chezmoi is not on PATH" },
  () => {
    it("config template embeds the guard as an absolute path", () => {
      const r = renderConfig(dir);
      assert.equal(r.status, 0, r.stderr);
      const section = interpretersSection(r.stdout);
      assert.notEqual(section, "");
      assert.ok(
        section.includes(`${dir}/.local/bin/chezmoi-tty-guard`),
        section,
      );
      assert.equal(section.includes("~/"), false);
    });

    it("config template routes .sh scripts through the guard, falling back without it", () => {
      const section = interpretersSection(renderConfig(dir).stdout);
      const cfg = path.join(dir, "cfg.toml");
      fs.writeFileSync(cfg, section);
      const src = path.join(dir, "src");
      fs.mkdirSync(path.join(src, ".chezmoiscripts"), { recursive: true });
      fs.writeFileSync(
        path.join(src, ".chezmoiscripts/run_after_10-bashy.sh"),
        '#!/bin/bash\necho "bash=${BASH_VERSION:+yes}"\n',
      );
      fs.writeFileSync(
        path.join(src, ".chezmoiscripts/run_after_20-raw.sh"),
        '#!/bin/sh\n"$CHEZMOI_TTY_GUARD_STTY" -onlcr\n',
      );
      const apply = (n) =>
        spawnSync(
          "chezmoi",
          [
            "--source",
            src,
            "--destination",
            path.join(dir, `dst${n}`),
            "--config",
            cfg,
            "--persistent-state",
            path.join(dir, `s${n}.boltdb`),
            "apply",
          ],
          {
            env: { ...baseEnv(), PATH: process.env.PATH },
            encoding: "utf8",
            detached: true,
          },
        );
      fs.mkdirSync(path.join(dir, "dst1"));
      fs.mkdirSync(path.join(dir, "dst2"));

      const without = apply(1);
      assert.equal(without.status, 0, without.stderr);
      assert.match(without.stdout, /bash=yes/);
      assert.equal(fs.existsSync(log), false);
      fs.writeFileSync(state, `${INITIAL}\n`);

      fs.mkdirSync(path.join(dir, ".local/bin"), { recursive: true });
      fs.copyFileSync(guard, path.join(dir, ".local/bin/chezmoi-tty-guard"));
      fs.chmodSync(path.join(dir, ".local/bin/chezmoi-tty-guard"), 0o755);
      const withGuard = apply(2);
      assert.equal(withGuard.status, 0, withGuard.stderr);
      assert.match(withGuard.stdout, /bash=yes/);
      assert.equal(words(), INITIAL);
      const entries = logLines();
      assert.equal(entries.length, 1);
      assert.equal(
        entries[0].split("\t")[1],
        ".chezmoiscripts/run_after_20-raw.sh",
      );
    });
  },
);
