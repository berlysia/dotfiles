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
import { after, before, describe, it } from "node:test";
import { issueApproval } from "../home/dot_claude/hooks/implementations/gh-approval-mark.ts";
import { runtimeDir } from "../home/dot_local/share/gh-auth/lib/platform.ts";
import { approvalsDir } from "../home/dot_local/share/gh-auth/lib/approval.ts";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import { agentServiceHint } from "../home/dot_local/share/gh-auth/lib/platform.ts";

const ROOT = join(import.meta.dirname, "..");
const SOURCE_DIR = join(ROOT, "home/dot_local/share/gh-auth");
const SOURCE_WRAPPER = join(SOURCE_DIR, "bin/executable_gh");
const TOKEN_ORG = "gho_test_only_org_token";
const TOKEN_PAT = "ghp_test_only_pat_token";
const TOKEN_GHTKN = "ghu_test_only_app_token";
const TOKEN_EXPLICIT = "ghp_test_only_explicit_token";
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
const HAS_SCRIPT = ["/usr/bin/script", "/bin/script"].some((p) =>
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

let ctx;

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
    "GH_AUTH_WRAPPED",
    "GH_HOST",
    "GH_REPO",
  ]) {
    delete env[key];
  }
  return env;
}

async function setup() {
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
printf 'ARGV:'
for arg in "$@"; do printf ' <%s>' "$arg"; done
printf '\\n'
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
  return {
    root,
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

async function invoke(args, options = {}) {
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
      ...terminal(`exec ${command}`),
      env,
      options.cwd ?? ctx.root,
      options.answer,
    );
  }
  return await runChild(
    "/bin/bash",
    [ctx.wrapper, ...args],
    env,
    options.cwd ?? ctx.root,
  );
}

function runChild(command, args, env, cwd, answer) {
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

function assertGhRan(result, kind) {
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.equal(result.ghCalls.length, 1);
  assert.match(result.stdout, new RegExp(`TOKEN_KIND=${kind}`));
  assert.match(result.stdout, /GH_APPROVED=unset/);
  assert.match(result.stdout, /GH_AUTH_WRAPPED=1/);
  assert.match(result.stdout, /GH_AUTH_CALLER=unset/);
  assertNoTokenLeaks(result);
}

before(async () => {
  ctx = await setup();
});

after(async () => {
  if (ctx) await ctx.dispose();
});

describe("gh-auth wrapper process", () => {
  it("uses the local org list and fails closed when it is absent or unset", async () => {
    try {
      writeFileSync(ctx.orgsFile, JSON.stringify({ orgs: [] }));
      const noOrg = await invoke(["pr", "checks", "1"], {
        cwd: ctx.usedOrgRepo,
      });
      assertGhRan(noOrg, "ghtkn");
      writeFileSync(ctx.orgsFile, JSON.stringify({ orgs: null }));
      const unset = await invoke(["pr", "checks", "1"], {
        cwd: ctx.usedOrgRepo,
      });
      assert.equal(unset.status, 113);
      assert.match(unset.stderr, /orgs.json.*"orgs"/);
      assert.equal(unset.ghCalls.length, 0);
      rmSync(ctx.orgsFile);
      for (const env of [{}, { GH_TOKEN: "" }]) {
        const missing = await invoke(["pr", "checks", "1"], { env });
        assert.equal(missing.status, 113);
        assert.equal(missing.ghCalls.length, 0);
      }
      for (const key of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN"]) {
        const explicit = await invoke(["api", "user"], {
          env: { [key]: TOKEN_EXPLICIT },
        });
        assert.equal(explicit.status, 0);
        assert.equal(explicit.ghCalls.length, 1);
      }
    } finally {
      writeFileSync(ctx.orgsFile, JSON.stringify({ orgs: ["dwango"] }));
    }
  });

  it("returns 112 for unapproved AI writes and fails closed with 113", async () => {
    const unapprovedUsedOrg = await invoke(["pr", "create"], {
      cwd: ctx.usedOrgRepo,
      env: { GH_AUTH_CALLER: "delivery-policy-merge" },
    });
    assert.equal(unapprovedUsedOrg.status, 112);
    assert.match(unapprovedUsedOrg.stderr, /gh-auth: approval-required/);
    assert.equal(unapprovedUsedOrg.ghCalls.length, 0);

    const invalidValue = await invoke(["pr", "create"], {
      cwd: ctx.usedOrgRepo,
      env: { GH_APPROVED: "1" },
    });
    assert.equal(invalidValue.status, 112);
    assert.match(invalidValue.stderr, /GH_APPROVED=1 gh pr create/);
    assert.equal(invalidValue.ghCalls.length, 0);

    const unapprovedUnknown = await invoke(
      ["api", "graphql", "-f", "query=mutation{x}"],
      { cwd: ctx.selfRepo },
    );
    assert.equal(unapprovedUnknown.status, 112);
    assert.match(unapprovedUnknown.stderr, /gh-auth: approval-required/);
    assert.equal(unapprovedUnknown.ghCalls.length, 0);

    for (const args of [
      ["api", "-X", "GET", "graphql", "-f", "query=mutation{x}"],
      ["api", "-X", "GET", "user", "-F", "k=@~/.ssh/id_ed25519"],
    ]) {
      const result = await invoke(args);
      assert.equal(result.status, 112);
      assert.equal(result.ghCalls.length, 0);
    }

    writeFileSync(ctx.configFile, "{broken json");
    const badConfig = await invoke(["api", "user"]);
    assert.equal(badConfig.status, 113);
    assert.match(badConfig.stderr, /config/i);
    assert.equal(badConfig.ghCalls.length, 0);
    writeFileSync(
      ctx.configFile,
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

    const noBunPath = join(ctx.root, "no-bun-path");
    mkdirSync(noBunPath);
    symlinkSync("/usr/bin/dirname", join(noBunPath, "dirname"));
    const missingBun = await invoke(["api", "user"], { path: noBunPath });
    assert.equal(missingBun.status, 113);
    assert.match(missingBun.stderr, /bun is not on PATH/);
    assert.equal(missingBun.ghCalls.length, 0);

    const throwDir = join(ctx.root, "throw-route");
    mkdirSync(join(throwDir, "share/gh-auth/bin"), { recursive: true });
    mkdirSync(join(throwDir, "fake-bin"), { recursive: true });
    symlinkSync(
      join(SOURCE_DIR, "lib"),
      join(throwDir, "share/gh-auth/lib"),
      "dir",
    );
    writeFileSync(
      join(throwDir, "share/gh-auth/route.ts"),
      'throw new Error("fixture route failure");\n',
    );
    copyFileSync(
      SOURCE_WRAPPER,
      join(throwDir, "share/gh-auth/bin/executable_gh"),
    );
    chmodSync(join(throwDir, "share/gh-auth/bin/executable_gh"), 0o755);
    writeFileSync(
      join(throwDir, "fake-bin/gh"),
      '#!/bin/sh\nprintf started > "$FAKE_GH_LOG"\n',
      { mode: 0o755 },
    );
    const throwResult = await invokeWithWrapper(
      join(throwDir, "share/gh-auth/bin/executable_gh"),
      ["api", "user"],
      {
        ...ctx.env,
        PATH: `${join(throwDir, "fake-bin")}:${ctx.env.PATH}`,
        FAKE_GH_LOG: join(throwDir, "fake-gh.log"),
      },
      ctx.root,
    );
    assert.equal(throwResult.status, 113);
    assert.match(throwResult.stderr, /route step failed/);
    assert.equal(existsSync(join(throwDir, "fake-gh.log")), false);
    rmSync(throwDir, { recursive: true, force: true });
  });

  it("does not send managed tokens to foreign hosts", async () => {
    const cases = [
      { args: ["api", "user"], env: { GH_HOST: "example.com" } },
      { args: ["repo", "view", "example.com/o/r"] },
      { args: ["api", "user", "--hostname", "example.com"] },
      { args: ["pr", "list"], cwd: ctx.foreignRepo },
    ];
    for (const row of cases) {
      const result = await invoke(row.args, {
        cwd: row.cwd,
        env: row.env,
      });
      assertGhRan(result, "none");
      assert.equal(result.agentRequests.length, 0);
      assert.equal(result.ghtknCalls.length, 0);
    }

    const explicit = await invoke(["api", "user"], {
      env: { GH_HOST: "example.com", GH_TOKEN: TOKEN_EXPLICIT },
    });
    assertGhRan(explicit, "explicit");
    assert.equal(explicit.agentRequests.length, 0);
    assert.equal(explicit.ghtknCalls.length, 0);
  });

  it("uses the one-time value, the narrowest owner token, and the PAT", async () => {
    const org = await invoke(["pr", "merge", "1", "-R", "dwango/private"], {
      cwd: ctx.usedOrgRepo,
      env: { GH_AUTH_CALLER: "delivery-policy-merge" },
    });
    assertGhRan(org, "org");
    assert.deepEqual(org.agentRequests, [{ op: "get", kind: "org" }]);

    const self = await invoke(["api", "user"], { cwd: ctx.selfRepo });
    assertGhRan(self, "ghtkn");
    assert.deepEqual(self.ghtknCalls, ["get"]);
    assert.equal(self.agentRequests.length, 0);

    const selfPrList = await invoke(["pr", "list"], { cwd: ctx.selfRepo });
    assertGhRan(selfPrList, "ghtkn");
    assert.deepEqual(selfPrList.ghtknCalls, ["get"]);

    const selfGraphqlRead = await invoke(
      ["api", "graphql", "-f", "query=query{viewer{login}}"],
      { cwd: ctx.selfRepo },
    );
    assertGhRan(selfGraphqlRead, "ghtkn");
    assert.deepEqual(selfGraphqlRead.ghtknCalls, ["get"]);
    assert.equal(selfGraphqlRead.agentRequests.length, 0);

    const usedOrgRead = await invoke(["pr", "checks", "1"], {
      cwd: ctx.usedOrgRepo,
    });
    assertGhRan(usedOrgRead, "org");
    assert.deepEqual(usedOrgRead.agentRequests, [{ op: "get", kind: "org" }]);

    const usedOrgApiUser = await invoke(["api", "user"], {
      cwd: ctx.usedOrgRepo,
    });
    assertGhRan(usedOrgApiUser, "ghtkn");
    assert.deepEqual(usedOrgApiUser.ghtknCalls, ["get"]);

    const splitSelfTarget = await invoke(["pr", "list", "-R", "dwango/x"], {
      cwd: ctx.selfRepo,
    });
    assertGhRan(splitSelfTarget, "pat");
    assert.deepEqual(splitSelfTarget.agentRequests, [
      { op: "get", kind: "pat" },
    ]);

    const otherOwnerRead = await invoke([
      "pr",
      "view",
      "https://github.com/w3c/y/pull/1",
    ]);
    assertGhRan(otherOwnerRead, "ghtkn");
    assert.deepEqual(otherOwnerRead.ghtknCalls, ["get"]);

    const otherRead = await invoke(["api", "user"]);
    assertGhRan(otherRead, "ghtkn");
    assert.deepEqual(otherRead.ghtknCalls, ["get"]);

    const orgValue = issueApproval(ctx.env, new Date());
    assert.ok(orgValue);
    const approvedUsedOrgWrite = await invoke(["pr", "create"], {
      cwd: ctx.usedOrgRepo,
      env: { GH_APPROVED: orgValue },
    });
    assertGhRan(approvedUsedOrgWrite, "org");
    assert.deepEqual(approvedUsedOrgWrite.agentRequests, [
      { op: "get", kind: "org" },
    ]);

    const otherValue = issueApproval(ctx.env, new Date());
    assert.ok(otherValue);
    const otherApproved = await invoke(
      ["pr", "view", "https://github.com/w3c/y/pull/1"],
      { env: { GH_APPROVED: otherValue } },
    );
    assertGhRan(otherApproved, "org");
    assert.deepEqual(otherApproved.agentRequests, [{ op: "get", kind: "org" }]);
    assert.equal(existsSync(join(approvalsDir(ctx.env), otherValue)), false);

    const undeterminedValue = issueApproval(ctx.env, new Date());
    assert.ok(undeterminedValue);
    const undeterminedWrite = await invoke(
      ["api", "graphql", "-F", "query=@mutation.graphql"],
      { env: { GH_APPROVED: undeterminedValue } },
    );
    assertGhRan(undeterminedWrite, "pat");
    assert.deepEqual(undeterminedWrite.agentRequests, [
      { op: "get", kind: "pat" },
    ]);

    const explicit = await invoke(["api", "user"], {
      env: { GH_TOKEN: TOKEN_EXPLICIT },
    });
    assertGhRan(explicit, "explicit");
    assert.equal(explicit.agentRequests.length, 0);
    assert.equal(explicit.ghtknCalls.length, 0);

    const approvedExplicitValue = issueApproval(ctx.env, new Date());
    assert.ok(approvedExplicitValue);
    const approvedExplicit = await invoke(["api", "user"], {
      env: {
        GH_TOKEN: TOKEN_EXPLICIT,
        GH_APPROVED: approvedExplicitValue,
      },
    });
    assertGhRan(approvedExplicit, "explicit");
    assert.equal(approvedExplicit.agentRequests.length, 0);

    const githubToken = await invoke(["api", "user"], {
      env: { GITHUB_TOKEN: "fake-github-token" },
    });
    assertGhRan(githubToken, "github-explicit");
    const enterpriseToken = await invoke(["api", "user"], {
      env: { GH_ENTERPRISE_TOKEN: "fake-enterprise-token" },
    });
    assertGhRan(enterpriseToken, "enterprise-explicit");
  });

  it("ignores other used org merge callers and keeps self merges on App", async () => {
    const otherCaller = await invoke(["pr", "merge", "1"], {
      cwd: ctx.usedOrgRepo,
      env: { GH_AUTH_CALLER: "other" },
    });
    assert.equal(otherCaller.status, 112);
    assert.match(otherCaller.stderr, /gh-auth: approval-required/);
    assert.equal(otherCaller.ghCalls.length, 0);

    const selfMerge = await invoke(["pr", "merge", "1"], {
      cwd: ctx.selfRepo,
      env: { GH_AUTH_CALLER: "delivery-policy-merge" },
    });
    assertGhRan(selfMerge, "ghtkn");
    assert.deepEqual(selfMerge.ghtknCalls, ["get"]);
  });

  it("reports closed or stopped token providers quickly", async () => {
    const started = Date.now();
    const locked = await invoke(["api", "user"], {
      cwd: ctx.selfRepo,
      env: { FAKE_GHTKN_MODE: "locked" },
    });
    assert.equal(locked.status, 111);
    assert.match(
      locked.stderr,
      /^gh-auth: the ghtkn agent is locked; run ghk unlock mine in a terminal outside Claude Code \(a \x60!\x60 command is refused\); .*ghk wait mine.*background$/m,
    );
    assert.ok(Date.now() - started < 1_000);
    assert.equal(locked.ghCalls.length, 0);

    const stoppedGhtkn = await invoke(["pr", "list"], {
      cwd: ctx.selfRepo,
      env: { FAKE_GHTKN_MODE: "stopped" },
    });
    assert.equal(stoppedGhtkn.status, 111);
    assert.match(stoppedGhtkn.stderr, /ghtkn-agent/);
    assert.match(stoppedGhtkn.stderr, /ghk wait mine.*background/);
    assert.ok(stoppedGhtkn.ms < 1_000, `took ${stoppedGhtkn.ms} ms`);
    assert.equal(stoppedGhtkn.ghCalls.length, 0);

    ctx.agentMode = "closed";
    // A read: an AI's used org write is refused for approval (112) first.
    const closed = await invoke(["pr", "list"], {
      cwd: ctx.usedOrgRepo,
    });
    assert.equal(closed.status, 111);
    assert.match(
      closed.stderr,
      /^gh-auth: the org agent is locked; run ghk unlock org in a terminal outside Claude Code \(a \x60!\x60 command is refused\); .*ghk wait org.*background$/m,
    );
    assert.ok(closed.ms < 1_000, `took ${closed.ms} ms`);
    assert.equal(closed.ghCalls.length, 0);

    ctx.agentMode = "token";
    await ctx.close();
    rmSync(ctx.socketPath, { force: true });
    const stopped = await invoke(["pr", "list"], {
      cwd: ctx.usedOrgRepo,
    });
    assert.equal(stopped.status, 111);
    assert.ok(stopped.stderr.includes(agentServiceHint("org", "start")));
    assert.match(stopped.stderr, /ghk wait org.*background/);
    assert.ok(stopped.ms < 1_000, `took ${stopped.ms} ms`);
    assert.equal(stopped.ghCalls.length, 0);

    const restrictedPath = join(ctx.root, "no-ghtkn-path");
    mkdirSync(restrictedPath);
    const bun = (ctx.env.PATH ?? "")
      .split(":")
      .map((directory) => join(directory, "bun"))
      .find((candidate) => existsSync(candidate));
    assert.ok(bun, "bun must be available to test the missing-ghtkn path");
    symlinkSync(realpathSync(bun), join(restrictedPath, "bun"));
    symlinkSync(join(ctx.fakeBin, "gh"), join(restrictedPath, "gh"));
    symlinkSync("/usr/bin/dirname", join(restrictedPath, "dirname"));
    const missingGhtkn = await invoke(
      ["pr", "list", "-R", "berlysia/dotfiles"],
      { path: restrictedPath },
    );
    assert.equal(missingGhtkn.status, 127);
    assert.match(missingGhtkn.stderr, /ghtkn is not installed/);
    assert.equal(missingGhtkn.ghCalls.length, 0);
    await ctx.restart();
  });

  it("uses only the pat socket for unapproved other writes and gives mine recovery", async () => {
    const args = ["issue", "create", "-R", "cli/cli", "-t", "x"];
    try {
      ctx.patAgent.mode = "closed";
      const closed = await invoke(args);
      assert.equal(closed.status, 111);
      assert.match(
        closed.stderr,
        /^gh-auth: the pat agent is locked; run ghk unlock mine /m,
      );
      assert.equal(closed.ghCalls.length, 0);
      assert.match(closed.stderr, /ghk wait pat.*background/);
      assert.doesNotMatch(closed.stderr, /ghk wait mine/);
      assert.deepEqual(closed.agentRequests, [{ op: "get", kind: "pat" }]);
      ctx.patAgent.mode = "token";
      assertGhRan(await invoke(args), "pat");
      await ctx.patAgent.close();
      rmSync(ctx.patAgent.socketPath, { force: true });
      const stopped = await invoke(args);
      assert.equal(stopped.status, 111);
      assert.ok(
        stopped.stderr.includes(
          `${agentServiceHint("pat", "start")}, then ghk unlock mine`,
        ),
      );
      assert.equal(stopped.ghCalls.length, 0);
      assert.match(stopped.stderr, /ghk wait pat.*background/);
      await ctx.patAgent.restart();
      ctx.patAgent.mode = "silent";
      const silent = await invoke(args);
      assert.equal(silent.status, 111);
      assert.ok(
        silent.stderr.includes(
          `${agentServiceHint("pat", "restart")}, then ghk unlock mine`,
        ),
      );
      assert.equal(silent.ghCalls.length, 0);
      assert.match(silent.stderr, /ghk wait pat.*background/);
    } finally {
      ctx.patAgent.mode = "token";
      await ctx.patAgent.restart();
    }
  });

  it("does not fall back when the selected provider is closed", async () => {
    const locked = await invoke(["api", "user"], {
      env: { FAKE_GHTKN_MODE: "locked" },
    });
    assert.equal(locked.status, 111);
    assert.match(locked.stderr, /ghk unlock mine/);
    assert.equal(locked.ghCalls.length, 0);
    assert.equal(locked.agentRequests.length, 0);

    ctx.agentMode = "closed";
    try {
      const api = await invoke(["api", "user"], { cwd: ctx.usedOrgRepo });
      assertGhRan(api, "ghtkn");
      const split = await invoke(["repo", "view", "cli/cli"], {
        cwd: ctx.selfRepo,
      });
      assertGhRan(split, "ghtkn");
      const usedOrg = await invoke(["pr", "view", "1"], {
        cwd: ctx.usedOrgRepo,
      });
      assert.equal(usedOrg.status, 111);
      assert.match(usedOrg.stderr, /ghk unlock org/);
      assert.equal(usedOrg.ghCalls.length, 0);
      assert.equal(usedOrg.ghtknCalls.length, 0);
    } finally {
      ctx.agentMode = "token";
    }
  });

  it("does not suggest waiting when ghtkn has no App token", async () => {
    const result = await invoke(["api", "user"], {
      cwd: ctx.selfRepo,
      env: { FAKE_GHTKN_MODE: "no-app" },
    });
    assert.equal(result.status, 111);
    assert.match(result.stderr, /ghtkn holds no GitHub App token yet/);
    assert.doesNotMatch(result.stderr, /ghk wait/);
    assert.equal(result.ghCalls.length, 0);
  });

  it("human used org and self paths that need no y/N work through a terminal", async (t) => {
    if (!HAS_SCRIPT) {
      t.skip("needs script to provide /dev/tty");
      return;
    }
    const usedOrg = await invoke(["pr", "create"], {
      cwd: ctx.usedOrgRepo,
      ai: false,
      tty: true,
    });
    assertGhRan(usedOrg, "org");

    const usedOrgApproved = await invoke(["pr", "create"], {
      cwd: ctx.usedOrgRepo,
      ai: false,
      tty: true,
      env: { GH_APPROVED: "1" },
    });
    assertGhRan(usedOrgApproved, "org");

    const selfApproved = await invoke(["pr", "list"], {
      cwd: ctx.selfRepo,
      ai: false,
      tty: true,
      env: { GH_APPROVED: "1" },
    });
    assertGhRan(selfApproved, "ghtkn");
  });

  it("prints refresh-pending before continuing with the ordinary token choice", async () => {
    const marker = join(ctx.stateHome, "gh-auth/refresh-pending");
    writeFileSync(
      marker,
      JSON.stringify({
        at: "2026-11-06T03:04:05.000Z",
        event: "test refresh",
        retryCommand: "gh-auth refresh",
      }),
    );
    const result = await invoke([
      "pr",
      "view",
      "https://github.com/w3c/y/pull/1",
    ]);
    assertGhRan(result, "ghtkn");
    assert.match(result.stderr, /^gh-auth: the org token .*test refresh/);
    assert.deepEqual(result.ghtknCalls, ["get"]);
  });

  it(
    "asks for y/N before using OAuth for a human other-owner call",
    {
      skip: !HAS_SCRIPT && "needs script to provide /dev/tty",
    },
    async () => {
      const result = await invoke(
        ["pr", "view", "https://github.com/w3c/y/pull/1"],
        { ai: false, tty: true, env: { GH_APPROVED: "1" }, answer: "y" },
      );
      assertGhRan(result, "org");
      assert.match(
        `${result.stdout}${result.stderr}`,
        /use the broad OAuth token.*\[y\/N\]/,
      );
    },
  );
});

async function invokeWithWrapper(wrapper, args, env, cwd) {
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
