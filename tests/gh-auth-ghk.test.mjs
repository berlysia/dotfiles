// Launches ~/.local/bin/ghk as a process (`bash <source>`; the source has no
// exec bit) against a fake ghtkn, a fake systemctl and a fake bun.
//
// The fake bun answers ghtkn-unlock.ts, unlock-org.ts and login-org.ts with a
// logged stub (FAKE_BUN_STUB=1) and hands every other script to the real bun
// (FAKE_BUN_STUB=0, used for the AI-environment refusal and `ghk status`, which
// run the real TypeScript). `script` gives the child a terminal; `setsid`
// takes it away.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const ghk = path.join(repo, "home/dot_local/bin/executable_ghk");
const shareSrc = path.join(repo, "home/dot_local/share/gh-auth");
const which = (cmd) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`], {
    encoding: "utf8",
  }).stdout.trim();
const realBun = which("bun");
const realFlock = which("flock");
const hasTools = Boolean(
  realBun && realFlock && which("script") && which("setsid"),
);
const opts = { skip: !hasTools && "needs bun, script, setsid and flock" };

// State files under $FAKE_STATE: info (JSON that `ghtkn info` prints; absent =
// exit 1), token (present = `ghtkn exec` succeeds), exec-stderr / exec-exit
// (the failure when there is no token), org-active (present = unit active).
const FAKE_GHTKN = `#!/bin/bash
s="$FAKE_STATE"
case "$1" in
  info)
    [ -f "$s/info" ] || exit 1
    cat "$s/info" ;;
  exec)
    echo "ghtkn exec" >> "$s/log"
    [ -f "$s/token" ] && exit 0
    cat "$s/exec-stderr" >&2
    exit "$(cat "$s/exec-exit" 2>/dev/null || echo 111)" ;;
  auth)
    echo "ghtkn auth" >> "$s/log"
    ulimit -c > "$s/auth-core"
    sleep "\${FAKE_AUTH_SLEEP:-0}"
    rc="\${FAKE_AUTH_EXIT:-0}"
    [ "$rc" -eq 0 ] && : > "$s/token"
    exit "$rc" ;;
  agent)
    echo "ghtkn agent $2" >> "$s/log"
    # Like ghtkn 0.4.3, which logs a hint to run its own unlock command.
    echo 'INF ghtkn agent locked; run \`ghtkn agent unlock\` to use it again' >&2
    exit "\${FAKE_LOCK_EXIT:-0}" ;;
  *) exit 64 ;;
esac
`;
const FAKE_SYSTEMCTL = `#!/bin/bash
s="$FAKE_STATE"
shift # --user
case "$1" in
  is-active)
    case "\${*: -1}" in
      gh-pat-agent.service) [ -f "$s/pat-active" ] ;;
      gh-org-agent.service) [ -f "$s/org-active" ] ;;
      *) exit 64 ;;
    esac ;;
  restart)
    echo "systemctl restart $2" >> "$s/log"
    if [ "$2" = gh-pat-agent.service ]; then exit "\${FAKE_PAT_RESTART_EXIT:-0}"; fi
    exit "\${FAKE_RESTART_EXIT:-0}" ;;
  *) exit 64 ;;
esac
`;
const FAKE_BUN = `#!/bin/bash
# bun [--flags] run --silent <script> [args]
while [ "\${1#--}" != "$1" ]; do shift; done
script="$3"
shift 3
name=$(basename "$script" .ts)
if [ "$FAKE_BUN_STUB" = 1 ]; then
  case "$name" in
    ghtkn-unlock) tag=mine; code="\${STUB_MINE_EXIT:-0}" ;;
    unlock-org) tag=org; code="\${STUB_ORG_EXIT:-0}" ;;
    login-org) tag=login; code="\${STUB_LOGIN_EXIT:-0}" ;;
  esac
  if [ -n "\${tag:-}" ]; then
    echo "entry $tag $* op=\${GH_AUTH_OP:-} core=$(ulimit -c)" >> "$FAKE_STATE/log"
    if [ "$tag" = mine ] && [ "\${STUB_PAT_LOAD:-0}" = 1 ]; then
      : > "$FAKE_STATE/pat-read-started"
      sleep 0.3
      echo 'pat load' >> "$FAKE_STATE/log"
    fi
    sleep "\${STUB_SLEEP:-0}"
    exit "$code"
  fi
fi
exec "${realBun}" run --silent "$script" "$@"
`;
// The real flock with its 5 s wait for a busy lock cut to 0.3 s, so the "lock
// is held" tests do not each wait 5 s. Nothing else is changed.
const FAKE_FLOCK = `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_STATE/flock-log"
args=()
while [ $# -gt 0 ]; do
  if [ "$1" = -w ] && [ "$2" = 5 ]; then args+=(-w 0.3); shift 2; else args+=("$1"); shift; fi
done
exec "${realFlock}" "\${args[@]}"
`;

// Each test owns its directory and removes it in t.after, so tests can run
// concurrently.
function setup(t, { token = true } = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-ghk-")),
  );
  const cleanups = [() => fs.rmSync(root, { recursive: true, force: true })];
  t.after(() => {
    for (const fn of cleanups.reverse()) fn();
  });
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const state = path.join(root, "state");
  const run = path.join(root, "run");
  fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
  fs.symlinkSync(shareSrc, path.join(home, ".local/share/gh-auth"));
  fs.mkdirSync(path.join(root, "config/gh-auth"), { recursive: true });
  fs.copyFileSync(
    path.join(repo, "home/dot_config/gh-auth/config.json"),
    path.join(root, "config/gh-auth/config.json"),
  );
  for (const dir of [bin, state, run]) fs.mkdirSync(dir, { mode: 0o700 });
  for (const [name, text] of [
    ["ghtkn", FAKE_GHTKN],
    ["systemctl", FAKE_SYSTEMCTL],
    ["bun", FAKE_BUN],
    ["flock", FAKE_FLOCK],
  ]) {
    fs.writeFileSync(path.join(bin, name), text, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(state, "log"), "");
  if (token) fs.writeFileSync(path.join(state, "token"), "");
  // No AI variables and nothing inherited: a human's `env -i` with the basics.
  const env = {
    PATH: `${bin}:${path.dirname(realBun)}:/usr/bin:/bin`,
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
    XDG_RUNTIME_DIR: run,
    FAKE_STATE: state,
    FAKE_BUN_STUB: "1",
  };
  const log = () =>
    fs
      .readFileSync(path.join(state, "log"), "utf8")
      .split("\n")
      .filter(Boolean);
  const set = (file, text = "") =>
    fs.writeFileSync(path.join(state, file), text);
  return {
    root,
    state,
    run,
    env,
    log,
    set,
    onCleanup: (fn) => cleanups.push(fn),
    lockDir: path.join(run, "gh-auth"),
  };
}

const NO_TOKEN_ERR =
  'time=2026-11-06T00:00:00Z level=ERROR msg="failed" error="no valid GitHub App User access token is available. The Device Flow is only started by `ghtkn auth`"\n';
const NOT_RUNNING_ERR =
  'time=2026-11-06T00:00:00Z level=ERROR msg="failed" error="the ghtkn agent is not running"\n';
const LOCKED_INFO = JSON.stringify(
  { agent: { running: true, locked: true } },
  null,
  2,
);
const STOPPED_INFO = JSON.stringify({ agent: { running: false } }, null, 2);

// Starts ghk with a terminal (default) or without one. `answer` is typed once
// the [y/N] prompt has been printed. Resolves {status, out} on close.
function start(ctx, args, { tty = true, extraEnv = {}, answer } = {}) {
  const [cmd, cmdArgs] = tty
    ? ["script", ["-qec", `exec bash ${ghk} ${args.join(" ")}`, "/dev/null"]]
    : ["setsid", ["-w", "bash", ghk, ...args]];
  const child = spawn(cmd, cmdArgs, {
    env: { ...ctx.env, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let answered = false;
  const onData = (c) => {
    out += c;
    if (answer !== undefined && !answered && /\[y\/N\] /.test(out)) {
      answered = true;
      child.stdin.write(answer);
    }
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  child.stdin.on("error", () => {});
  const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const done = new Promise((resolve) => {
    // "close", not "exit": the pipes may still hold the last output at exit.
    child.on("close", (status) => {
      clearTimeout(killer);
      resolve({ status, out });
    });
  });
  return { done, out: () => out };
}

const runGhk = (ctx, args, o) => start(ctx, args, o).done;
const entries = (ctx) => ctx.log().filter((l) => l.startsWith("entry "));
const lastLine = (out) =>
  out
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .at(-1);

describe("ghk unlock", { concurrency: true }, () => {
  test(
    "without a target unlocks mine then org; both 0 gives 0",
    opts,
    async (t) => {
      const ctx = setup(t);
      const r = await runGhk(ctx, ["unlock"]);
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(entries(ctx), [
        "entry mine  op= core=0",
        "entry org  op= core=0",
      ]);
      assert.equal(lastLine(r.out), "ghk: mine ok; org ok");
    },
  );

  test(
    "mine 3 and org 0: both are tried, exit 3, the last line says which",
    opts,
    async (t) => {
      const ctx = setup(t);
      const r = await runGhk(ctx, ["unlock"], {
        extraEnv: { STUB_MINE_EXIT: "3" },
      });
      assert.equal(r.status, 3, r.out);
      assert.equal(entries(ctx).length, 2);
      assert.equal(lastLine(r.out), "ghk: mine exit 3; org ok");
      // A failed unlock goes no further: the App token is not checked.
      assert.ok(!ctx.log().includes("ghtkn exec"));
    },
  );

  test(
    "mine 6 and org 6: the last line tells the two stages apart",
    opts,
    async (t) => {
      const ctx = setup(t);
      const r = await runGhk(ctx, ["unlock"], {
        extraEnv: { STUB_MINE_EXIT: "6", STUB_ORG_EXIT: "6" },
      });
      assert.equal(r.status, 6, r.out);
      assert.equal(lastLine(r.out), "ghk: mine exit 6; org exit 6");
    },
  );

  test(
    "the first failing stage decides the exit code (org 7 after mine 0)",
    opts,
    async (t) => {
      const ctx = setup(t);
      const r = await runGhk(ctx, ["unlock"], {
        extraEnv: { STUB_ORG_EXIT: "7" },
      });
      assert.equal(r.status, 7, r.out);
      assert.equal(lastLine(r.out), "ghk: mine ok; org exit 7");
    },
  );

  test(
    "an AI environment is refused with 5 by both stages; no exec, no auth",
    opts,
    async (t) => {
      const ctx = setup(t, { token: false });
      ctx.set("exec-stderr", NO_TOKEN_ERR);
      const r = await runGhk(ctx, ["unlock"], {
        extraEnv: { FAKE_BUN_STUB: "0", CLAUDECODE: "1" },
      });
      assert.equal(r.status, 5, r.out);
      assert.equal(lastLine(r.out), "ghk: mine exit 5; org exit 5");
      assert.deepEqual(ctx.log(), []);
    },
  );

  test(
    "the App token check passing asks nothing and starts no auth",
    opts,
    async (t) => {
      const ctx = setup(t);
      const r = await runGhk(ctx, ["unlock", "mine"]);
      assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(r.out, /device flow|\[y\/N\]/);
      assert.deepEqual(
        ctx.log().filter((l) => l.startsWith("ghtkn")),
        ["ghtkn exec"],
      );
    },
  );

  describe("no App token yet", { concurrency: true }, () => {
    const noToken = (t) => {
      const ctx = setup(t, { token: false });
      ctx.set("exec-stderr", NO_TOKEN_ERR);
      return ctx;
    };

    test(
      "y at the prompt starts ghtkn auth with core dumps off; exit 0",
      opts,
      async (t) => {
        const ctx = noToken(t);
        const r = await runGhk(ctx, ["unlock", "mine"], { answer: "y\n" });
        assert.equal(r.status, 0, r.out);
        assert.match(
          r.out,
          /no GitHub App token yet\. Start the device flow now\? \[y\/N\]/,
        );
        assert.deepEqual(
          ctx.log().filter((l) => l.startsWith("ghtkn")),
          ["ghtkn exec", "ghtkn auth"],
        );
        assert.equal(
          fs.readFileSync(path.join(ctx.state, "auth-core"), "utf8").trim(),
          "0",
          "ulimit -c inside ghtkn auth",
        );
      },
    );

    test("N at the prompt starts no auth and exits 0", opts, async (t) => {
      const ctx = noToken(t);
      const r = await runGhk(ctx, ["unlock", "mine"], { answer: "n\n" });
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /run ghk unlock mine again when ready/);
      assert.ok(!ctx.log().includes("ghtkn auth"));
    });

    test(
      "without a target, N shows mine as skipped (no token)",
      opts,
      async (t) => {
        const ctx = noToken(t);
        const r = await runGhk(ctx, ["unlock"], { answer: "\n" });
        assert.equal(r.status, 0, r.out);
        assert.equal(lastLine(r.out), "ghk: mine skipped (no token); org ok");
        assert.ok(!ctx.log().includes("ghtkn auth"));
      },
    );

    test(
      "no terminal counts as N: no prompt, no auth, exit 0",
      opts,
      async (t) => {
        const ctx = noToken(t);
        const r = await runGhk(ctx, ["unlock", "mine"], { tty: false });
        assert.equal(r.status, 0, r.out);
        assert.doesNotMatch(r.out, /\[y\/N\]/);
        assert.match(r.out, /run ghk unlock mine again when ready/);
        assert.ok(!ctx.log().includes("ghtkn auth"));
      },
    );

    test("a failing ghtkn auth exits 11", opts, async (t) => {
      const ctx = noToken(t);
      const r = await runGhk(ctx, ["unlock", "mine"], {
        answer: "y\n",
        extraEnv: { FAKE_AUTH_EXIT: "1" },
      });
      assert.equal(r.status, 11, r.out);
      assert.ok(ctx.log().includes("ghtkn auth"));
    });

    test(
      "the agent not running is exit 10, with the reason, and no auth",
      opts,
      async (t) => {
        const ctx = setup(t, { token: false });
        ctx.set("exec-stderr", NOT_RUNNING_ERR);
        const r = await runGhk(ctx, ["unlock", "mine"], { answer: "y\n" });
        assert.equal(r.status, 10, r.out);
        assert.match(
          r.out,
          /ghk unlock mine: cannot check the GitHub App token: the ghtkn agent is not running/,
        );
        assert.doesNotMatch(r.out, /\[y\/N\]/);
        assert.ok(!ctx.log().includes("ghtkn auth"));
      },
    );

    test(
      'an error text without error="..." is exit 10 with a generic reason',
      opts,
      async (t) => {
        const ctx = setup(t, { token: false });
        ctx.set("exec-stderr", "boom\n");
        const r = await runGhk(ctx, ["unlock", "mine"]);
        assert.equal(r.status, 10, r.out);
        assert.match(r.out, /cannot check the GitHub App token: ghtkn failed/);
      },
    );

    test(
      "two ghk unlock mine at once start ghtkn auth only once",
      opts,
      async (t) => {
        const ctx = noToken(t);
        const first = start(ctx, ["unlock", "mine"], {
          answer: "y\n",
          extraEnv: { FAKE_AUTH_SLEEP: "1" },
        });
        // The first holds the auth lock from its prompt until auth ends.
        for (let i = 0; i < 400 && !/\[y\/N\]/.test(first.out()); i++) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.match(first.out(), /\[y\/N\]/);
        const second = start(ctx, ["unlock", "mine"]);
        const [a, b] = await Promise.all([first.done, second.done]);
        assert.equal(a.status, 0, a.out);
        assert.equal(b.status, 9, b.out);
        assert.match(b.out, /another ghk is checking the App token/);
        assert.equal(ctx.log().filter((l) => l === "ghtkn auth").length, 1);
      },
    );
  });

  test("--manual reaches mine only; org gets no argument", opts, async (t) => {
    const ctx = setup(t);
    const r = await runGhk(ctx, ["unlock", "--manual"]);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(entries(ctx), [
      "entry mine --manual op= core=0",
      "entry org  op= core=0",
    ]);
  });

  test("GH_AUTH_OP reaches the org stage", opts, async (t) => {
    const ctx = setup(t);
    const r = await runGhk(ctx, ["unlock", "org"], {
      extraEnv: { GH_AUTH_OP: "op" },
    });
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(entries(ctx), ["entry org  op=op core=0"]);
  });
});

test(
  "ghk login-org reaches only the login entry, with core dumps off",
  opts,
  async (t) => {
    const ctx = setup(t);
    const r = await runGhk(ctx, ["login-org"], {
      extraEnv: { STUB_LOGIN_EXIT: "4" },
    });
    assert.equal(r.status, 4, r.out);
    assert.deepEqual(entries(ctx), ["entry login  op= core=0"]);
  },
);

describe("ghk lock", { concurrency: true }, () => {
  const running = (ctx) => {
    ctx.set(
      "info",
      JSON.stringify({ agent: { running: true, locked: false } }, null, 2),
    );
    ctx.set("org-active");
  };

  test(
    "closes both; ghtkn agent lock failing (1) still restarts org; exit 1",
    opts,
    async (t) => {
      const ctx = setup(t);
      running(ctx);
      const r = await runGhk(ctx, ["lock"], {
        extraEnv: { FAKE_LOCK_EXIT: "1" },
      });
      assert.equal(r.status, 1, r.out);
      assert.deepEqual(ctx.log(), [
        "ghtkn agent lock",
        "systemctl restart gh-org-agent.service",
      ]);
      assert.equal(lastLine(r.out), "ghk: mine exit 1; org ok");
    },
  );

  test(
    "both closing gives 0 and needs no human (no terminal, AI environment)",
    opts,
    async (t) => {
      const ctx = setup(t);
      running(ctx);
      const r = await runGhk(ctx, ["lock"], {
        tty: false,
        extraEnv: { CLAUDECODE: "1" },
      });
      assert.equal(r.status, 0, r.out);
      assert.equal(lastLine(r.out), "ghk: mine ok; org ok");
      // ghk is the command to type; ghtkn's own hint stays hidden.
      assert.ok(!r.out.includes("ghtkn agent unlock"), r.out);
    },
  );

  test(
    "stopped agents are 'already closed' with 0 and nothing is run",
    opts,
    async (t) => {
      const ctx = setup(t);
      ctx.set("info", STOPPED_INFO);
      const mine = await runGhk(ctx, ["lock", "mine"]);
      assert.equal(mine.status, 0, mine.out);
      assert.match(mine.out, /ghk lock mine: ghtkn already closed/);
      assert.match(mine.out, /ghk lock mine: pat already closed/);
      const org = await runGhk(ctx, ["lock", "org"]);
      assert.equal(org.status, 0, org.out);
      assert.match(org.out, /ghk lock org: already closed/);
      assert.deepEqual(ctx.log(), []);
    },
  );

  for (const [target, lockFile, forbidden] of [
    ["org", "org.lock", "systemctl restart gh-org-agent.service"],
    ["mine", "ghtkn-unlock.lock", "ghtkn agent lock"],
  ]) {
    test(
      `ghk lock ${target} while an unlock holds ${lockFile} exits 9 and does not close`,
      opts,
      async (t) => {
        const ctx = setup(t);
        running(ctx);
        fs.mkdirSync(ctx.lockDir, { mode: 0o700 });
        const holder = spawn(
          realFlock,
          [path.join(ctx.lockDir, lockFile), "sh", "-c", "echo held; sleep 30"],
          { stdio: ["ignore", "pipe", "ignore"], detached: true },
        );
        // The whole group: flock waits on a child that would outlive a plain kill.
        ctx.onCleanup(() => process.kill(-holder.pid, "SIGKILL"));
        await new Promise((resolve) => holder.stdout.once("data", resolve));
        const r = await runGhk(ctx, ["lock", target]);
        assert.equal(r.status, 9, r.out);
        assert.match(r.out, /an unlock is in progress/);
        assert.ok(!ctx.log().includes(forbidden), ctx.log().join("\n"));
      },
    );
  }
});

describe(
  "mine lock closes ghtkn and pat under one lock",
  { concurrency: true },
  () => {
    for (const [name, running, mineExit, patExit, expected] of [
      ["ghtkn stopped", false, 0, 0, 0],
      ["ghtkn lock failed", true, 6, 0, 6],
      ["pat restart failed", true, 0, 7, 7],
      ["both failed", true, 6, 7, 6],
    ]) {
      test(name, opts, async (t) => {
        const ctx = setup(t);
        ctx.set("info", running ? LOCKED_INFO : STOPPED_INFO);
        ctx.set("pat-active");
        const result = await runGhk(ctx, ["lock", "mine"], {
          tty: false,
          extraEnv: {
            FAKE_LOCK_EXIT: String(mineExit),
            FAKE_PAT_RESTART_EXIT: String(patExit),
          },
        });
        assert.equal(result.status, expected, result.out);
        assert.deepEqual(ctx.log(), [
          ...(running ? ["ghtkn agent lock"] : []),
          "systemctl restart gh-pat-agent.service",
        ]);
        assert.match(result.out, /ghk lock mine: ghtkn/);
        assert.match(result.out, /ghk lock mine: pat/);
        if (!running) assert.match(result.out, /ghtkn already closed/);
        if (mineExit) assert.match(result.out, /ghtkn could not lock/);
        if (patExit) assert.match(result.out, /pat could not close/);
      });
    }

    test(
      "an inactive pat is not restarted even when ghtkn is running",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", LOCKED_INFO);
        const result = await runGhk(ctx, ["lock", "mine"]);
        assert.equal(result.status, 0, result.out);
        assert.deepEqual(ctx.log(), ["ghtkn agent lock"]);
        assert.match(result.out, /pat already closed/);
      },
    );

    test(
      "one 0.2 second wait, no operations on timeout even if ghtkn is stopped",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", STOPPED_INFO);
        ctx.set("pat-active");
        fs.mkdirSync(ctx.lockDir, { mode: 0o700 });
        const holder = spawn(
          realFlock,
          [
            path.join(ctx.lockDir, "ghtkn-unlock.lock"),
            "sh",
            "-c",
            "echo held; sleep 30",
          ],
          {
            stdio: ["ignore", "pipe", "ignore"],
            detached: true,
          },
        );
        ctx.onCleanup(() => process.kill(-holder.pid, "SIGKILL"));
        await new Promise((resolve) => holder.stdout.once("data", resolve));
        const began = Date.now();
        const result = await runGhk(ctx, ["lock", "mine"], {
          tty: false,
          extraEnv: { GH_AUTH_LOCK_WAIT_SECONDS: "0.2" },
        });
        assert.equal(result.status, 9, result.out);
        assert.ok(
          Date.now() - began < 1000,
          "lock waited more than the single injected wait",
        );
        assert.deepEqual(ctx.log(), []);
        assert.deepEqual(
          fs
            .readFileSync(path.join(ctx.state, "flock-log"), "utf8")
            .trim()
            .split("\n"),
          ["-w 0.2 -E 209 9"],
        );
      },
    );

    test(
      "lock waits for unlock's PAT load, then closes both",
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", LOCKED_INFO);
        ctx.set("pat-active");
        const unlock = start(ctx, ["unlock", "mine"], {
          tty: false,
          extraEnv: { STUB_PAT_LOAD: "1" },
        });
        const deadline = Date.now() + 3000;
        while (!fs.existsSync(path.join(ctx.state, "pat-read-started"))) {
          assert.ok(Date.now() < deadline, "unlock did not take its lock");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const lock = start(ctx, ["lock", "mine"], {
          tty: false,
          extraEnv: { GH_AUTH_LOCK_WAIT_SECONDS: "2" },
        });
        const [unlocked, locked] = await Promise.all([unlock.done, lock.done]);
        assert.equal(unlocked.status, 0, unlocked.out);
        assert.equal(locked.status, 0, locked.out);
        assert.deepEqual(
          ctx
            .log()
            .filter(
              (line) =>
                line === "pat load" ||
                line === "ghtkn agent lock" ||
                line.startsWith("systemctl restart"),
            ),
          [
            "pat load",
            "ghtkn agent lock",
            "systemctl restart gh-pat-agent.service",
          ],
        );
      },
    );

    test("untargeted lock closes all three agents", opts, async (t) => {
      const ctx = setup(t);
      ctx.set("info", LOCKED_INFO);
      ctx.set("pat-active");
      ctx.set("org-active");
      const result = await runGhk(ctx, ["lock"], { tty: false });
      assert.equal(result.status, 0, result.out);
      assert.deepEqual(ctx.log(), [
        "ghtkn agent lock",
        "systemctl restart gh-pat-agent.service",
        "systemctl restart gh-org-agent.service",
      ]);
    });

    test("help describes three agents", opts, async (t) => {
      const ctx = setup(t);
      const result = await runGhk(ctx, ["--help"]);
      assert.match(result.out, /three agents/);
      assert.match(result.out, /mine.*ghtkn.*PAT/i);
    });
  },
);

describe("ghk status", { concurrency: true }, () => {
  const ORG_SECRET = "ORG-TOKEN-SECRET-VALUE";
  const PAT_SECRET = "PAT-TOKEN-SECRET-VALUE";
  const GHTKN_SECRET = "GHTKN-TOKEN-SECRET-VALUE";

  // The real org agent on the fake runtime dir. load = true gives it a token.
  async function startOrgAgent(ctx, load, kind = "org") {
    const child = spawn(realBun, ["run", path.join(shareSrc, "agent.ts")], {
      env: { ...ctx.env, GH_AUTH_AGENT_KIND: kind },
      stdio: "ignore",
    });
    ctx.onCleanup(() => child.kill("SIGKILL"));
    const socket = path.join(
      ctx.lockDir,
      kind === "org" ? "agent.sock" : "pat.sock",
    );
    for (let i = 0; i < 200; i++) {
      const answered = await new Promise((resolve) => {
        const s = net.createConnection(socket, () =>
          s.write(`${JSON.stringify({ op: "get", kind })}\n`),
        );
        s.on("data", () => {
          s.destroy();
          resolve(true);
        });
        s.on("error", () => resolve(false));
      });
      if (answered) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    if (!load) return;
    const future = new Date(Date.now() + 3_600_000).toISOString();
    await new Promise((resolve) => {
      const s = net.createConnection(socket, () =>
        s.write(
          `${JSON.stringify({ op: "load", kind, token: kind === "pat" ? PAT_SECRET : ORG_SECRET, expiresAt: future })}\n`,
        ),
      );
      s.on("data", () => s.end());
      s.on("close", resolve);
    });
  }

  function infoWith(agent) {
    return JSON.stringify({ agent, token: GHTKN_SECRET }, null, 2);
  }

  async function status(ctx) {
    const r = await runGhk(ctx, ["status"], {
      tty: false,
      extraEnv: { FAKE_BUN_STUB: "0", TZ: "Asia/Tokyo" },
    });
    const lines = r.out.split("\n").filter(Boolean);
    assert.equal(r.status, 0, r.out);
    assert.equal(lines.length, 4, r.out);
    assert.ok(!r.out.includes(ORG_SECRET), "org token on screen");
    assert.ok(!r.out.includes(PAT_SECRET), "pat token on screen");
    assert.ok(!r.out.includes(GHTKN_SECRET), "ghtkn token on screen");
    assert.ok(!r.out.includes("MARKER-SECRET"), "marker value on screen");
    return lines;
  }

  test("both open, no marker: status labels the time zone", opts, async (t) => {
    const ctx = setup(t);
    ctx.set("info", infoWith({ running: true, locked: false }));
    await startOrgAgent(ctx, true);
    await startOrgAgent(ctx, true, "pat");
    const lines = await status(ctx);
    assert.equal(lines[0], "mine (ghtkn): unlocked");
    assert.match(
      lines[1],
      /^org: open \(token valid until \d{4}-\d\d-\d\d \d\d:\d\d JST\)$/,
    );
    assert.match(
      lines[2],
      /^pat: open \(token valid until \d{4}-\d\d-\d\d \d\d:\d\d JST\)$/,
    );
    assert.equal(lines[3], "refresh-pending: none");
  });

  test(
    "a refresh-pending marker is shown after the three agents",
    opts,
    async (t) => {
      const ctx = setup(t);
      ctx.set("info", infoWith({ running: true, locked: true }));
      await startOrgAgent(ctx, false);
      const dir = path.join(ctx.root, "xdg-state/gh-auth");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        path.join(dir, "refresh-pending"),
        `${JSON.stringify({ at: "2026-11-06T00:00:00.000Z", event: "refresh failed", retryCommand: "gh-auth-login-org", token: "MARKER-SECRET" })}\n`,
      );
      const lines = await status(ctx);
      assert.equal(lines[0], "mine (ghtkn): locked");
      assert.equal(lines[1], "org: closed");
      assert.match(
        lines[3],
        /^refresh-pending: .*refresh failed.*run: ghk login-org$/,
      );
    },
  );

  test("both agents stopped", opts, async (t) => {
    const ctx = setup(t);
    ctx.set("info", infoWith({ running: false }));
    const lines = await status(ctx);
    assert.equal(lines[0], "mine (ghtkn): stopped");
    assert.equal(lines[1], "org: stopped");
    assert.equal(lines[2], "pat: stopped");
  });

  test(
    "an org agent that does not answer is no-answer (0.5 s cap)",
    opts,
    async (t) => {
      const ctx = setup(t);
      ctx.set("info", infoWith({ running: true, locked: false }));
      fs.mkdirSync(ctx.lockDir, { recursive: true, mode: 0o700 });
      const held = [];
      const server = net
        .createServer((s) => held.push(s))
        .listen(path.join(ctx.lockDir, "agent.sock"));
      ctx.onCleanup(() => {
        for (const s of held) s.destroy();
        server.close();
      });
      await new Promise((r) => server.on("listening", r));
      const lines = await status(ctx);
      assert.equal(lines[1], "org: no-answer");
    },
  );

  test("an unreadable ghtkn state is unknown", opts, async (t) => {
    const ctx = setup(t); // no info file: the fake ghtkn info exits 1
    const lines = await status(ctx);
    assert.equal(lines[0], "mine (ghtkn): unknown");
  });
});

describe("ghk arguments", { concurrency: true }, () => {
  for (const args of [
    ["frobnicate"],
    [],
    ["unlock", "mine", "org"],
    ["unlock", "org", "--manual"],
    ["unlock", "--x"],
    ["lock", "--x"],
    ["lock", "mine", "org"],
    ["status", "extra"],
    ["login-org", "extra"],
  ]) {
    test(
      `ghk ${args.join(" ")} is a usage error (64) and starts nothing`,
      opts,
      async (t) => {
        const ctx = setup(t);
        ctx.set("info", LOCKED_INFO);
        const r = await runGhk(ctx, args, { tty: false });
        assert.equal(r.status, 64, r.out);
        assert.match(r.out, /Usage: ghk/);
        assert.deepEqual(ctx.log(), []);
      },
    );
  }

  for (const args of [
    ["--help"],
    ["-h"],
    ["unlock", "--help"],
    ["unlock", "mine", "org", "--help"],
    ["frobnicate", "--help"],
    ["lock", "mine", "--help"],
  ]) {
    test(
      `ghk ${args.join(" ")} prints the usage, exits 0 and starts nothing`,
      opts,
      async (t) => {
        const ctx = setup(t);
        const r = await runGhk(ctx, args, { tty: false });
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /Usage: ghk <subcommand>/);
        assert.match(r.out, /unlock \[mine\|org\] \[--manual\]/);
        assert.deepEqual(ctx.log(), []);
      },
    );
  }

  test(
    "ghk revoke-old says it is not available yet and exits 64",
    opts,
    async (t) => {
      const ctx = setup(t);
      const r = await runGhk(ctx, ["revoke-old"], { tty: false });
      assert.equal(r.status, 64, r.out);
      assert.match(r.out, /not available yet/);
      assert.deepEqual(ctx.log(), []);
    },
  );
});
