import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeDir } from "../home/dot_local/share/gh-auth/lib/platform.ts";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";

const ROOT = join(import.meta.dirname, "..");
export const SOURCE_DIR = join(ROOT, "home/dot_local/share/gh-auth");
export const SOURCE_WRAPPER = join(SOURCE_DIR, "bin/executable_gh");
const TOKEN_ORG = "gho_test_only_org_token";
const TOKEN_PAT = "ghp_test_only_pat_token";
const TOKEN_GHTKN = "ghu_test_only_app_token";
export const TOKEN_EXPLICIT = "ghp_test_only_explicit_token";
const FUTURE = "2099-01-01T00:00:00.000Z";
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
export const HAS_SCRIPT = ["/usr/bin/script", "/bin/script"].some((p) =>
  existsSync(p),
);
const AI_ENV = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "AI_AGENT",
  "OPENCODE",
  "OPENCODE_SESSION_ID",
  "OPENCODE_TERMINAL",
];

function cleanEnvironment() {
  const env = { ...process.env };
  for (const key of [
    ...AI_ENV,
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GH_APPROVED",
    "GH_AUTH_CALLER",
    "GH_AUTH_SELF_DIR",
    "GH_AUTH_SOURCE",
    "GH_AUTH_WRAPPED",
    "GH_HOST",
    "GH_REPO",
  ]) {
    delete env[key];
  }
  return env;
}

export async function setup() {
  const root = realpathSync(
    mkdtempSync(
      join(
        process.platform === "darwin" ? "/tmp" : tmpdir(),
        "gh-auth-wrapper-",
      ),
    ),
  );
  const share = join(root, "share/gh-auth");
  const wrapperDir = join(share, "bin");
  const fakeBin = join(root, "fake-bin");
  const configHome = join(root, ".config");
  const runDir = join(root, "run");
  const stateHome = join(root, "state");
  const logs = join(root, "logs");
  const route = join(share, "route.ts");
  const wrapper = join(wrapperDir, "executable_gh");
  const socketDir = runtimeDir({ HOME: root, XDG_RUNTIME_DIR: runDir });
  mkdirSync(wrapperDir, { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(configHome, "gh-auth"), { recursive: true });
  mkdirSync(socketDir, { recursive: true, mode: 0o700 });
  mkdirSync(join(stateHome, "gh-auth"), { recursive: true });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  chmodSync(runDir, 0o700);
  chmodSync(socketDir, 0o700);
  symlinkSync(join(SOURCE_DIR, "lib"), join(share, "lib"), "dir");
  symlinkSync(join(SOURCE_DIR, "route.ts"), route);
  copyFileSync(SOURCE_WRAPPER, wrapper);
  chmodSync(wrapper, 0o755);

  writeFileSync(
    join(configHome, "gh-auth/config.json"),
    JSON.stringify({
      agentLifetimeMinutes: 420,
      onePassword: {
        vault: "test-vault",
        orgOauthItem: "test-org-item",
        defaultPatItem: "test-default-item",
        ghtknPassphraseItem: "test-passphrase-item",
      },
      promptOnShellStart: true,
    }),
  );
  writeFileSync(logs, "");
  writeFakeBin(
    join(fakeBin, "gh"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
kind=none
if [ "\${GH_TOKEN-}" = '${TOKEN_ORG}' ]; then kind=org; fi
if [ "\${GH_TOKEN-}" = '${TOKEN_PAT}' ]; then kind=pat; fi
if [ "\${GH_TOKEN-}" = '${TOKEN_GHTKN}' ]; then kind=ghtkn; fi
if [ "\${GH_TOKEN-}" = '${TOKEN_EXPLICIT}' ]; then kind=explicit; fi
if [ -n "\${GH_TOKEN-}" ] && [ "$kind" = none ]; then kind=unknown; fi
if [ -z "\${GH_TOKEN-}" ] && [ -n "\${GITHUB_TOKEN-}" ]; then kind=github-explicit; fi
if [ -z "\${GH_TOKEN-}" ] && [ -n "\${GH_ENTERPRISE_TOKEN-}" ]; then kind=enterprise-explicit; fi
printf 'TOKEN_KIND=%s\\n' "$kind"
printf 'GH_APPROVED=%s\\n' "\${GH_APPROVED-unset}"
printf 'GH_AUTH_WRAPPED=%s\\n' "\${GH_AUTH_WRAPPED-unset}"
printf 'GH_AUTH_CALLER=%s\\n' "\${GH_AUTH_CALLER-unset}"
printf 'GH_AUTH_SOURCE=%s\\n' "\${GH_AUTH_SOURCE-unset}"
printf 'ARGV:'
for arg in "$@"; do printf ' <%s>' "$arg"; done
printf '\\n'
exit "\${FAKE_GH_EXIT-0}"
`,
  );
  writeFakeBin(
    join(fakeBin, "ghtkn"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$GHTKN_LOG"
case "\${FAKE_GHTKN_MODE-ok}" in
  locked) printf '%s\\n' 'the ghtkn agent is locked' >&2; exit 1 ;;
  stopped) printf '%s\\n' 'the ghtkn agent is not running' >&2; exit 1 ;;
  no-app) printf '%s\\n' 'no valid GitHub App User access token' >&2; exit 1 ;;
  silent) sleep 2; exit 1 ;;
  fail) printf '%s\\n' 'fake ghtkn failure' >&2; exit 1 ;;
  *) printf '%s\\n' '${TOKEN_GHTKN}' ;;
esac
`,
  );

  writeFileSync(
    join(configHome, "gh-auth/orgs.json"),
    JSON.stringify({ orgs: ["dwango"] }),
  );

  const env = cleanEnvironment();
  env.PATH = `${fakeBin}:${env.PATH ?? "/usr/bin:/bin"}`;
  env.HOME = root;
  env.XDG_CONFIG_HOME = join(root, "other-config");
  env.XDG_RUNTIME_DIR = runDir;
  env.XDG_STATE_HOME = stateHome;
  env.XDG_CACHE_HOME = join(root, "cache");
  env.FAKE_GH_LOG = logs;
  env.GHTKN_LOG = join(root, "ghtkn.log");
  writeFileSync(env.GHTKN_LOG, "");

  const requests = [];
  async function fakeAgent(kind) {
    let mode = "token";
    const socketPath = join(
      socketDir,
      kind === "org" ? "agent.sock" : "pat.sock",
    );
    const server = net.createServer((socket) => {
      let buffer = "";
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const index = buffer.indexOf("\n");
        if (index < 0) return;
        const request = JSON.parse(buffer.slice(0, index));
        requests.push(request);
        assert.equal(request.kind, kind);
        if (mode === "closed") return socket.end('{"closed":true}\n');
        if (mode === "silent") return;
        const token = kind === "org" ? TOKEN_ORG : TOKEN_PAT;
        socket.end(
          `${JSON.stringify({ ok: true, token, expiresAt: FUTURE })}\n`,
        );
      });
    });
    const start = () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
    await start();
    return {
      socketPath,
      get mode() {
        return mode;
      },
      set mode(value) {
        mode = value;
      },
      async close() {
        if (server.listening)
          await new Promise((resolve) => server.close(resolve));
      },
      async restart() {
        if (!server.listening) await start();
      },
    };
  }
  const orgAgent = await fakeAgent("org");
  const patAgent = await fakeAgent("pat");

  const selfRepo = createRepo(root, "git@github.com:berlysia/dotfiles.git");
  const usedOrgRepo = createRepo(root, "https://github.com/dwango/private.git");
  const foreignRepo = createRepo(root, "git@example.com:o/r.git");
  const ctx = {
    root,
    invoke: (args, options) => invoke(ctx, args, options),
    wrapper,
    route,
    fakeBin,
    configFile: join(configHome, "gh-auth/config.json"),
    orgsFile: join(configHome, "gh-auth/orgs.json"),
    runDir,
    stateHome,
    socketPath: orgAgent.socketPath,
    patAgent,
    logs,
    env,
    requests,
    selfRepo,
    usedOrgRepo,
    foreignRepo,
    get agentMode() {
      return orgAgent.mode;
    },
    set agentMode(value) {
      orgAgent.mode = value;
    },
    close: () => orgAgent.close(),
    restart: () => orgAgent.restart(),
    dispose: async () => {
      await orgAgent.close();
      await patAgent.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return ctx;
}

function createRepo(root, remoteUrl) {
  const repo = realpathSync(mkdtempSync(join(root, "repo-")));
  const env = {
    ...cleanEnvironment(),
    HOME: root,
    XDG_CONFIG_HOME: join(root, "git-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  execFileSync("git", ["init", "--quiet", repo], { env });
  execFileSync("git", ["-C", repo, "remote", "add", "origin", remoteUrl], {
    env,
  });
  return repo;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

async function invoke(ctx, args, options = {}) {
  writeFileSync(ctx.logs, "");
  writeFileSync(ctx.env.GHTKN_LOG, "");
  ctx.requests.length = 0;
  const env = { ...ctx.env };
  const extra = options.env ?? {};
  for (const [key, value] of Object.entries(extra)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  if (options.path !== undefined) env.PATH = options.path;
  if (options.ai !== false) env.CLAUDECODE = "1";
  else delete env.CLAUDECODE;
  if (options.tty) {
    const command = ["/bin/bash", ctx.wrapper, ...args]
      .map(shellQuote)
      .join(" ");
    return await runChild(
      ctx,
      ...terminal(`exec ${command}`),
      env,
      options.cwd ?? ctx.root,
      options.answer,
    );
  }
  return await runChild(
    ctx,
    "/bin/bash",
    [ctx.wrapper, ...args],
    env,
    options.cwd ?? ctx.root,
  );
}

function runChild(ctx, command, args, env, cwd, answer) {
  const start = Date.now();
  const child = spawn(command, args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let answered = false;
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
    if (
      answer !== undefined &&
      !answered &&
      /\[y\/N\] /.test(stdout + stderr)
    ) {
      answered = true;
      child.stdin.write(`${answer}\n`);
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
    if (
      answer !== undefined &&
      !answered &&
      /\[y\/N\] /.test(stdout + stderr)
    ) {
      answered = true;
      child.stdin.write(`${answer}\n`);
    }
  });
  child.stdin.on("error", () => {});
  const timeout = setTimeout(() => child.kill("SIGKILL"), 3_000);
  return new Promise((resolve) => {
    let settled = false;
    const done = (status, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({
        status,
        stdout,
        stderr,
        error,
        ms: Date.now() - start,
        ghCalls: readFileSync(ctx.logs, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean),
        ghtknCalls: readFileSync(ctx.env.GHTKN_LOG, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean),
        agentRequests: [...ctx.requests],
      });
    };
    child.once("error", (error) => done(null, error));
    child.once("close", (status) => done(status));
  });
}

function assertNoTokenLeaks(result) {
  for (const token of [TOKEN_ORG, TOKEN_PAT, TOKEN_GHTKN, TOKEN_EXPLICIT]) {
    assert.equal(result.stdout.includes(token), false);
    assert.equal(result.ghCalls.join(" ").includes(token), false);
  }
}

export function assertGhRan(result, kind) {
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(result.ghCalls.length, 1);
  assert.match(result.stdout, new RegExp(`TOKEN_KIND=${kind}`));
  assert.match(result.stdout, /GH_APPROVED=unset/);
  assert.match(result.stdout, /GH_AUTH_WRAPPED=1/);
  assert.match(result.stdout, /GH_AUTH_CALLER=unset/);
  assert.match(result.stdout, /GH_AUTH_SOURCE=unset/);
  assertNoTokenLeaks(result);
}

export async function invokeWithWrapper(wrapper, args, env, cwd) {
  const child = spawn("/bin/bash", [wrapper, ...args], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  const timeout = setTimeout(() => child.kill("SIGKILL"), 3_000);
  child.stdout.on("data", (chunk) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => (stderr += chunk.toString("utf8")));
  return await new Promise((resolve) => {
    child.once("close", (status) => {
      clearTimeout(timeout);
      resolve({ status, stdout, stderr });
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      resolve({ status: null, stdout, stderr, error });
    });
  });
}
