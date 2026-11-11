// Launches ~/.local/bin/ghk as a process (`bash <source>`; the source has no
// exec bit) against a fake ghtkn, a fake systemctl and a fake bun.
//
// The fake bun answers ghtkn-unlock.ts, unlock-org.ts and login-org.ts with a
// logged stub (FAKE_BUN_STUB=1) and hands every other script to the real bun
// (FAKE_BUN_STUB=0, used for the AI-environment refusal and `ghk status`, which
// run the real TypeScript). `script` gives the child a terminal; `setsid`
// takes it away.
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repo = path.join(import.meta.dirname, "..");
const ghk = path.join(repo, "home/dot_local/bin/executable_ghk");
const shareSrc = path.join(repo, "home/dot_local/share/gh-auth");
const which = (cmd) =>
  spawnSync("sh", ["-c", `command -v ${cmd}`], {
    encoding: "utf8",
  }).stdout.trim();
const realBun = which("bun");
const flockHelper = path.join(shareSrc, "lib/flock.pl");
const realPerl = which("perl");
const hasTools = Boolean(realBun && realPerl && which("script"));
const opts = { skip: !hasTools && "needs bun, script and perl" };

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
    if [ "\${FAKE_AUTH_HOLD:-0}" = 1 ]; then
      while [ ! -f "$s/auth-release" ]; do sleep 0.005; done
    fi
    [ "\${FAKE_AUTH_SLEEP:-0}" = 0 ] || sleep "\${FAKE_AUTH_SLEEP}"
    rc="\${FAKE_AUTH_EXIT:-0}"
    [ "$rc" -eq 0 ] && : > "$s/token"
    exit "$rc" ;;
  agent)
    echo "ghtkn agent $2" >> "$s/log"
    if [ "\${FAKE_LOCK_HOLD:-0}" = 1 ]; then
      while [ ! -f "$s/lock-release" ]; do sleep 0.005; done
    fi
    [ "\${FAKE_LOCK_SLEEP:-0}" = 0 ] || sleep "\${FAKE_LOCK_SLEEP}"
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
    [ "\${STUB_SLEEP:-0}" = 0 ] || sleep "\${STUB_SLEEP}"
    exit "$code"
  fi
fi
exec "${realBun}" run --silent "$script" "$@"
`;
function terminal(command) {
  return process.platform === "darwin"
    ? [
        "perl",
        [
          "-e",
          'pipe(my $r, my $w) or die $!; my $copy=fork() // die $!; if (!$copy) { close $r; while (sysread(STDIN, my $buf, 4096)) { syswrite($w, $buf) } sleep 86400; exit } close $w; my $child=fork() // die $!; if (!$child) { open(STDIN, "<&", $r) or die $!; exec @ARGV or die $! } close $r; waitpid($child, 0); my $rc=$?; kill "KILL", $copy; waitpid($copy, 0); exit(($rc & 127) ? 128+($rc & 127) : $rc >> 8);',
          "--",
          "/usr/bin/script",
          "-q",
          "/dev/null",
          "bash",
          "-c",
          command,
        ],
      ]
    : ["script", ["-qec", command, "/dev/null"]];
}
const noTerminal = (args) => [
  "perl",
  [
    "-MPOSIX",
    "-e",
    "POSIX::setsid() >= 0 or die $!; exec @ARGV or die $!",
    "--",
    ...args,
  ],
];

// Each test owns its directory and removes it in t.after, so tests can run
// concurrently.
function setup(t, { token = true } = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(
      path.join(
        process.platform === "darwin" ? "/tmp" : os.tmpdir(),
        "gh-auth-ghk-",
      ),
    ),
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
  fs.mkdirSync(path.join(home, ".config/gh-auth"), { recursive: true });
  fs.copyFileSync(
    path.join(repo, "home/dot_config/gh-auth/config.json"),
    path.join(home, ".config/gh-auth/config.json"),
  );
  for (const dir of [bin, state, run]) fs.mkdirSync(dir, { mode: 0o700 });
  const tools = [
    ["ghtkn", FAKE_GHTKN],
    ["systemctl", FAKE_SYSTEMCTL],
    ["bun", FAKE_BUN],
    ["uname", "#!/bin/sh\necho Linux\n"],
    [
      "launchctl",
      `#!/bin/sh
if [ "$1" = print ]; then echo 'state = running'; exit 0; fi
echo 'not available on this OS yet' >&2
exit 1
`,
    ],
    ["op", "#!/bin/sh\nexit 64\n"],
    ["op.exe", "#!/bin/sh\nexit 64\n"],
    ["gh", "#!/bin/sh\nexit 64\n"],
    [
      "perl",
      `#!/bin/bash
if [ "\${1##*/}" = flock.pl ]; then
  shift
  printf '%s\\n' "$*" >> "$FAKE_STATE/flock-log"
  exec "${realPerl}" "${flockHelper}" "$@"
fi
exec "${realPerl}" "$@"
`,
    ],
  ];
  const dispatch = `#!/bin/bash\ncase "\${0##*/}" in\n${tools.map(([name, text]) => `${name})\n${text.replace(/^#!.*\n/, "")}\n;;`).join("\n")}\n*) exit 64 ;;\nesac\n`;
  for (const [name] of tools) writeFakeBin(path.join(bin, name), dispatch);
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

// Only prompt tests need a terminal; `answer` opts into one unless tty is set.
// `answer` is typed once
// the [y/N] prompt has been printed. Resolves {status, out} on close.
function start(
  ctx,
  args,
  { answer, tty = answer !== undefined, extraEnv = {} } = {},
) {
  const [cmd, cmdArgs] = tty
    ? terminal(`exec bash ${ghk} ${args.join(" ")}`)
    : noTerminal(["bash", ghk, ...args]);
  const child = spawn(cmd, cmdArgs, {
    env: { ...ctx.env, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (answer === undefined) child.stdin.end();
  let out = "";
  let answered = false;
  const onData = (c) => {
    out += c;
    if (answer !== undefined && !answered && /\[y\/N\] /.test(out)) {
      answered = true;
      child.stdin.end(answer);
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

export {
  repo,
  shareSrc,
  realBun,
  realPerl,
  flockHelper,
  opts,
  setup,
  NO_TOKEN_ERR,
  NOT_RUNNING_ERR,
  LOCKED_INFO,
  STOPPED_INFO,
  start,
  runGhk,
  entries,
  lastLine,
};
