// Runs dotfiles-apply-report against a fake chezmoi, git and dotfiles-feedback.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { FAKE_STTY, INITIAL_TTY_FLAGS } from "./lib/fake-stty.mjs";

const script = path.join(
  import.meta.dirname,
  "../home/dot_local/bin/executable_dotfiles-apply-report",
);
const guardScript = path.join(
  import.meta.dirname,
  "../home/dot_local/bin/executable_chezmoi-tty-guard",
);
const shellFunction = path.join(
  import.meta.dirname,
  "../home/dot_shell_common/apply_report.sh",
);

// FAKE_CHEZMOI_STDERR is printed to stderr, FAKE_CHEZMOI_RC is the exit status.
const FAKE_CHEZMOI = `#!/bin/sh
case "$1" in
  source-path) echo "$FAKE_TREE/home"; exit 0 ;;
  --version) echo "chezmoi version v2.99.0"; exit 0 ;;
esac
echo "args: $*" >>"$FAKE_LOG"
echo "stdout line"
[ -n "\${FAKE_CHEZMOI_STDERR-}" ] && printf '%s\\n' "$FAKE_CHEZMOI_STDERR" >&2
[ -n "\${FAKE_CHEZMOI_SH-}" ] && sh -c "$FAKE_CHEZMOI_SH"
exit "\${FAKE_CHEZMOI_RC:-0}"
`;

const FAKE_GIT = `#!/bin/sh
case "$*" in
  *--show-toplevel*) echo "$FAKE_TREE" ;;
  *--short*) echo "abc1234" ;;
esac
`;

// Records cwd, arguments and body of each send; FAKE_FEEDBACK_RC=1 makes it fail.
const FAKE_FEEDBACK = `#!/bin/sh
n=$(ls "$FAKE_SENT" | wc -l | tr -d ' ')
d="$FAKE_SENT/$n"
mkdir -p "$d"
pwd >"$d/cwd"
printf '%s\\n' "$@" >"$d/args"
cat >"$d/body"
exit "\${FAKE_FEEDBACK_RC:-0}"
`;

let dir;
let bin;
let home;
let state;
let sentDir;
let chezmoiLog;
let tree;

beforeEach(() => {
  dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "apply-report-")),
  );
  bin = path.join(dir, "bin");
  home = path.join(dir, "home", "someone");
  state = path.join(dir, "state");
  sentDir = path.join(dir, "sent");
  tree = path.join(dir, "tree");
  chezmoiLog = path.join(dir, "chezmoi.log");
  for (const d of [bin, home, sentDir, tree])
    fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, "chezmoi"), FAKE_CHEZMOI, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "git"), FAKE_GIT, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "dotfiles-feedback"), FAKE_FEEDBACK, {
    mode: 0o755,
  });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function env(extra = {}) {
  return {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    TMPDIR: dir,
    DOTFILES_APPLY_REPORT_STATE: state,
    FAKE_TREE: tree,
    FAKE_LOG: chezmoiLog,
    FAKE_SENT: sentDir,
    ...extra,
  };
}

function run(args, extra = {}, stdio = "pipe") {
  return spawnSync("/bin/bash", [script, ...args], {
    env: env(extra),
    encoding: "utf8",
    stdio,
  });
}

function sent() {
  return fs
    .readdirSync(sentDir)
    .sort((a, b) => Number(a) - Number(b))
    .map((n) => ({
      cwd: fs.readFileSync(path.join(sentDir, n, "cwd"), "utf8").trim(),
      args: fs
        .readFileSync(path.join(sentDir, n, "args"), "utf8")
        .trim()
        .split("\n"),
      body: fs.readFileSync(path.join(sentDir, n, "body"), "utf8"),
    }));
}

function pending() {
  return Number(run(["pending"]).stdout.trim());
}

describe("dotfiles-apply-report run with chezmoi-tty-guard", () => {
  let ttyState;
  let ttyEnv;
  beforeEach(() => {
    ttyState = path.join(dir, "tty-state");
    fs.writeFileSync(ttyState, `${INITIAL_TTY_FLAGS}\n`);
    fs.writeFileSync(path.join(dir, "tty"), "");
    fs.writeFileSync(path.join(bin, "fake-stty"), FAKE_STTY, { mode: 0o755 });
    fs.copyFileSync(guardScript, path.join(bin, "chezmoi-tty-guard"));
    fs.chmodSync(path.join(bin, "chezmoi-tty-guard"), 0o755);
    ttyEnv = {
      FAKE_STTY_STATE: ttyState,
      FAKE_STTY_CALLS: path.join(dir, "stty-calls"),
      CHEZMOI_TTY_GUARD_TEST: "1",
      CHEZMOI_TTY_GUARD_STTY: path.join(bin, "fake-stty"),
      CHEZMOI_TTY_GUARD_TTY: path.join(dir, "tty"),
    };
  });
  const ttyLog = () => path.join(state, "tty-changes.log");
  const notices = (stderr) =>
    stderr.split("\n").filter((l) => l.includes("端末の設定を戻した"));

  it("tells the user when a script changed the terminal settings", () => {
    const r = run(["run", "apply"], {
      ...ttyEnv,
      FAKE_CHEZMOI_RC: "4",
      FAKE_CHEZMOI_SH: '"$CHEZMOI_TTY_GUARD_STTY" -onlcr',
    });
    assert.equal(r.status, 4);
    assert.equal(fs.readFileSync(ttyState, "utf8").trim(), INITIAL_TTY_FLAGS);
    const lines = r.stderr.trimEnd().split("\n");
    assert.match(lines.at(-1), /端末の設定を戻した/);
    assert.ok(lines.at(-1).includes("tty-changes.log"), lines.at(-1));
    assert.equal(
      fs.readFileSync(ttyLog(), "utf8").split("\n").filter(Boolean).length,
      1,
    );
  });

  it("notifies once when the inner guard already restored, and does not report a guard line as a failure", () => {
    const r = run(["run", "apply"], {
      ...ttyEnv,
      FAKE_CHEZMOI_SH:
        "chezmoi-tty-guard run .chezmoiscripts/run_after_error-x.sh -- sh -c '\"$CHEZMOI_TTY_GUARD_STTY\" -onlcr'",
    });
    assert.equal(r.status, 0);
    assert.equal(notices(r.stderr).length, 1);
    const entries = fs
      .readFileSync(ttyLog(), "utf8")
      .split("\n")
      .filter(Boolean);
    assert.equal(entries.length, 1);
    assert.equal(
      entries[0].split("\t")[1],
      ".chezmoiscripts/run_after_error-x.sh",
    );
    assert.deepEqual(sent(), []);
    assert.equal(pending(), 0);
  });

  it("starts a new chain whatever the caller's environment holds", () => {
    const stale = path.join(dir, "stale-chain");
    const r = run(["run", "apply"], {
      ...ttyEnv,
      CHEZMOI_TTY_GUARD_CHAIN: stale,
      FAKE_CHEZMOI_SH:
        'echo "chain=$CHEZMOI_TTY_GUARD_CHAIN"; test -f "$CHEZMOI_TTY_GUARD_CHAIN" && echo readable',
    });
    assert.equal(r.status, 0);
    assert.match(r.stdout, /^chain=\/.+$/m);
    assert.match(r.stdout, /^readable$/m);
    assert.equal(r.stdout.includes(stale), false);
  });

  it("stays quiet when nothing changed the terminal settings", () => {
    const r = run(["run", "apply"], ttyEnv);
    assert.equal(r.status, 0);
    assert.deepEqual(notices(r.stderr), []);
  });
});

describe("dotfiles-apply-report run", () => {
  it("passes chezmoi's exit status and stderr through and sends nothing on a clean apply", () => {
    const r = run(["run", "apply"]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /stdout line/);
    assert.deepEqual(sent(), []);
    assert.equal(pending(), 0);
  });

  it("sends a failed apply from the checkout with the stderr tail and the home masked", () => {
    const r = run(["run", "apply", "-v"], {
      FAKE_CHEZMOI_RC: "1",
      FAKE_CHEZMOI_STDERR: `installing in ${home}/.claude\nchezmoi: .chezmoiscripts/run_after_10-install-casm-deps.sh: exit status 1`,
    });
    assert.equal(r.status, 1);
    // The user still sees chezmoi's stderr.
    assert.match(r.stderr, /exit status 1/);
    const [item, ...rest] = sent();
    assert.deepEqual(rest, []);
    assert.equal(item.cwd, tree);
    assert.ok(item.args.includes("--kind=bug"));
    assert.ok(
      item.args.includes(
        "--target=home/.chezmoiscripts/run_after_10-install-casm-deps.sh",
      ),
      item.args.join(" "),
    );
    const title = item.args.find((a) => a.startsWith("--title="));
    assert.match(title, /^--title=chezmoi apply -v failed: /);
    assert.ok(title.length <= "--title=".length + 80);
    assert.match(item.body, /終了コード: 1/);
    assert.match(item.body, /installing in ~\/\.claude/);
    assert.doesNotMatch(item.body, new RegExp(home));
    assert.match(item.body, /dotfiles の commit: abc1234/);
    assert.match(item.body, /## 困ること/);
    assert.equal(pending(), 0);
  });

  it("does not report an apply the user interrupted, and says where the log is", () => {
    const r = run(["run", "update"], {
      FAKE_CHEZMOI_RC: "130",
      FAKE_CHEZMOI_STDERR: "installed 10 tools",
    });
    assert.equal(r.status, 130);
    assert.match(r.stderr, /中断したため報告しない。記録: .*\.log/);
    assert.deepEqual(sent(), []);
    assert.equal(pending(), 0);
  });

  it("reports an interrupted apply when it had printed an error", () => {
    const r = run(["run", "update"], {
      FAKE_CHEZMOI_RC: "130",
      FAKE_CHEZMOI_STDERR: "fatal: Could not read from remote repository.",
    });
    assert.equal(r.status, 130);
    const [item, ...rest] = sent();
    assert.deepEqual(rest, []);
    assert.match(item.body, /終了コード: 130/);
  });

  it("does not send the same failure twice within a day", () => {
    const failing = {
      FAKE_CHEZMOI_RC: "1",
      FAKE_CHEZMOI_STDERR: "chezmoi: template: x:3: boom",
    };
    run(["run", "apply"], failing);
    run(["run", "apply"], failing);
    assert.equal(sent().length, 1);
    assert.equal(pending(), 0);
  });

  it("keeps the report when dotfiles-feedback is missing and sends it on a later flush", () => {
    fs.renameSync(
      path.join(bin, "dotfiles-feedback"),
      path.join(dir, "feedback"),
    );
    const r = run(["run", "init", "--apply"], {
      FAKE_CHEZMOI_RC: "1",
      FAKE_CHEZMOI_STDERR: "chezmoi: git: exit status 128",
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /保存した/);
    assert.equal(pending(), 1);
    fs.renameSync(
      path.join(dir, "feedback"),
      path.join(bin, "dotfiles-feedback"),
    );
    run(["flush"]);
    assert.equal(sent().length, 1);
    assert.equal(pending(), 0);
  });

  it("keeps the report when dotfiles-feedback fails", () => {
    run(["run", "apply"], {
      FAKE_CHEZMOI_RC: "2",
      FAKE_CHEZMOI_STDERR: "chezmoi: boom",
      FAKE_FEEDBACK_RC: "1",
    });
    assert.equal(pending(), 1);
  });

  it("reports error lines from an apply that succeeded once only", () => {
    const warn = { FAKE_CHEZMOI_STDERR: "could not download x: error 404" };
    assert.equal(run(["run", "apply"], warn).status, 0);
    const [item] = sent();
    assert.match(
      item.args.find((a) => a.startsWith("--title=")),
      /warned/,
    );
    // Once-only, unlike failures: even after the day has passed it is not sent again.
    const marker = fs.readdirSync(path.join(state, "sent"))[0];
    assert.match(marker, /\.once$/);
    const old = new Date(Date.now() - 3 * 86400_000);
    fs.utimesSync(path.join(state, "sent", marker), old, old);
    run(["run", "apply"], warn);
    assert.equal(sent().length, 1);
  });

  it("reports a syntax error in the deployed shell start-up files", () => {
    fs.mkdirSync(path.join(home, ".shell_common"));
    fs.writeFileSync(
      path.join(home, ".shell_common", "functions.sh"),
      "f() {\n  echo\n",
    );
    assert.equal(run(["run", "apply"]).status, 0);
    const [item] = sent();
    assert.match(
      item.args.find((a) => a.startsWith("--title=")),
      /shell start-up syntax error/,
    );
    assert.ok(
      item.args.includes("--target=.shell_common/functions.sh"),
      item.args.join(" "),
    );
    assert.doesNotMatch(item.body, new RegExp(home));
  });

  it("does not wait for a daemon that keeps stderr open", () => {
    fs.writeFileSync(
      path.join(bin, "chezmoi"),
      FAKE_CHEZMOI.replace(
        'echo "stdout line"',
        'sleep 8 >/dev/null </dev/null &\necho "stdout line"',
      ),
      { mode: 0o755 },
    );
    const started = Date.now();
    // stderr goes to /dev/null: a pipe would keep spawnSync waiting on the tee left behind,
    // which a terminal does not.
    const r = run(
      ["run", "apply"],
      { FAKE_CHEZMOI_RC: "1", FAKE_CHEZMOI_STDERR: "chezmoi: boom" },
      ["ignore", "pipe", "ignore"],
    );
    assert.equal(r.status, 1);
    assert.ok(Date.now() - started < 6000, `took ${Date.now() - started} ms`);
    assert.equal(sent().length, 1);
  });

  it("runs other subcommands untouched", () => {
    const r = run(["run", "diff"], {
      FAKE_CHEZMOI_RC: "1",
      FAKE_CHEZMOI_STDERR: "chezmoi: x",
    });
    assert.equal(r.status, 1);
    assert.deepEqual(sent(), []);
    assert.equal(pending(), 0);
  });

  it("keeps only the newest logs", () => {
    for (let i = 0; i < 12; i++) {
      fs.mkdirSync(path.join(state, "logs"), { recursive: true });
      fs.writeFileSync(
        path.join(
          state,
          "logs",
          `20260101T0000${String(i).padStart(2, "0")}Z-1.log`,
        ),
        "",
      );
    }
    run(["run", "apply"]);
    const logs = fs.readdirSync(path.join(state, "logs"));
    assert.equal(logs.length, 10);
    assert.ok(!logs.includes("20260101T000000Z-1.log"));
  });
});

describe("chezmoi shell function", () => {
  function viaFunction(args, extra = {}) {
    fs.writeFileSync(
      path.join(bin, "dotfiles-apply-report"),
      `#!/bin/sh\necho "report $*" >>"$FAKE_LOG"\n`,
      { mode: 0o755 },
    );
    const probe = `. "${shellFunction}"; chezmoi "$@"`;
    return spawnSync("/bin/sh", ["-c", probe, "sh", ...args], {
      env: env(extra),
      encoding: "utf8",
    });
  }
  const calls = () => fs.readFileSync(chezmoiLog, "utf8").trim().split("\n");

  it("routes apply, update and init through the reporter", () => {
    viaFunction(["apply"]);
    viaFunction(["-v", "update"]);
    viaFunction(["init", "--apply", "berlysia"]);
    assert.deepEqual(calls(), [
      "report run apply",
      "report run -v update",
      "report run init --apply berlysia",
    ]);
  });

  it("leaves other subcommands and the opt-out alone", () => {
    viaFunction(["diff"]);
    viaFunction(["apply"], { DOTFILES_APPLY_REPORT: "0" });
    assert.deepEqual(calls(), ["args: diff", "args: apply"]);
  });
});

describe("flush at shell start-up", () => {
  const shells = [
    ["sh", []],
    ["bash", ["--norc"]],
    ["zsh", ["-f"]],
  ];

  function start(shell, flags) {
    fs.writeFileSync(
      path.join(bin, "dotfiles-apply-report"),
      `#!/bin/sh\necho "report $*" >>"$FAKE_LOG"\n`,
      { mode: 0o755 },
    );
    return spawnSync(shell, [...flags, "-c", `. "${shellFunction}"; echo ok`], {
      env: env({ XDG_STATE_HOME: path.join(dir, "xdg") }),
      encoding: "utf8",
    });
  }

  for (const [shell, flags] of shells) {
    const skip = spawnSync(shell, ["-c", ":"]).error
      ? `${shell} is not installed`
      : false;

    it(`${shell} prints nothing when no report is pending`, { skip }, () => {
      fs.mkdirSync(path.join(dir, "xdg/dotfiles-apply-report/pending"), {
        recursive: true,
      });
      const r = start(shell, flags);
      assert.equal(r.stderr, "");
      assert.equal(r.stdout, "ok\n");
      assert.equal(fs.existsSync(chezmoiLog), false);
    });

    it(`${shell} flushes once when reports are pending`, { skip }, async () => {
      for (const id of ["a", "b"])
        fs.mkdirSync(path.join(dir, "xdg/dotfiles-apply-report/pending", id), {
          recursive: true,
        });
      const r = start(shell, flags);
      assert.equal(r.stderr, "");
      // The flush runs in the background, so it may finish after the shell has exited.
      const log = () =>
        fs.existsSync(chezmoiLog) ? fs.readFileSync(chezmoiLog, "utf8") : "";
      for (let i = 0; i < 100 && log() === ""; i++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(log(), "report flush\n");
    });
  }
});
