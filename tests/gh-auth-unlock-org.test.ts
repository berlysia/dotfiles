// `ghk unlock org` (~/.local/bin/ghk) run as a process under `script` (a terminal)
// against a fake `op`, a fake `systemctl` that starts the real agent.ts, and
// a local fake GitHub. The access token's remaining life is set per test so
// the 460-minute refresh line (agentLifetimeMinutes 450 + 10) is exercised.
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  getToken,
  loadToken,
} from "../home/dot_local/share/gh-auth/lib/agent-client.ts";
import { GH_OAUTH_CLIENT_SECRET } from "../home/dot_local/share/gh-auth/lib/oauth.ts";
import { writeMarker } from "../home/dot_local/share/gh-auth/lib/pending-marker.ts";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";

const repo = path.join(import.meta.dirname, "..");
const shareSrc = path.join(repo, "home/dot_local/share/gh-auth");
const wrapper = path.join(repo, "home/dot_local/bin/executable_ghk");
const bunPath = spawnSync("sh", ["-c", "command -v bun"], {
  encoding: "utf8",
}).stdout.trim();
function terminal(command: string): [string, string[]] {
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
const hasTools = ["script", "perl"].every(
  (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0,
);

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const ACCESS_OLD = "gho_fake_access_old_111";
const REFRESH_OLD = "ghr_fake_refresh_old_222";
const ACCESS_NEW = "gho_fake_access_new_333";
const REFRESH_NEW = "ghr_fake_refresh_new_444";
const PAT = "ghp_fake_default_pat_555";
const SECRETS = [
  ACCESS_OLD,
  REFRESH_OLD,
  ACCESS_NEW,
  REFRESH_NEW,
  PAT,
  GH_OAUTH_CLIENT_SECRET,
];
const iso = (msFromNow: number) =>
  new Date(Date.now() + msFromNow).toISOString();

type After = { after: (fn: () => void) => void };

// op keeps items as JSON files under $FAKE_STATE/items, logs argv, and can be
// told to fail (FAKE_OP_FAIL=<item subcommand>) or to stall (…_SLEEP_MS).
const FAKE_OP = `#!/usr/bin/env bun
const fs = require("node:fs");
const path = require("node:path");
const state = process.env.FAKE_STATE;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(state, "op-args.log"), JSON.stringify(args) + "\\n");
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (args[0] === "--version" || args[0] === "whoami") process.exit(0);
if (args[0] === "item" && (process.env.FAKE_OP_FAIL ?? "") === args[1]) {
  process.stderr.write("[ERROR] fake failure\\n");
  process.exit(1);
}
const file = path.join(state, "items", args[2] + ".json");
if (args[0] === "item" && args[1] === "get") {
  if (args[2] === "oauthItem") sleep(Number(process.env.FAKE_OP_GET_SLEEP_MS ?? 0));
  if (!fs.existsSync(file)) {
    process.stderr.write('[ERROR] "' + args[2] + '" isn\\'t an item\\n');
    process.exit(1);
  }
  process.stdout.write(fs.readFileSync(file, "utf8"));
  process.exit(0);
}
if (args[0] === "item" && args[1] === "edit") {
  const stdin = fs.readFileSync(0, "utf8");
  fs.writeFileSync(path.join(state, "edit-started"), String(process.ppid));
  sleep(Number(process.env.FAKE_OP_EDIT_SLEEP_MS ?? 0));
  fs.writeFileSync(file, stdin);
  process.stdout.write(stdin);
  process.exit(0);
}
process.exit(64);
`;

// Restart kills the previous agent (and waits for its socket to go), then
// starts the real agent.ts in the background with this same environment and
// records its pid. The lock fd that flock leaves open is closed first, as a
// systemd-started agent would not have it.
const FAKE_SYSTEMCTL = `#!/bin/bash
s="$FAKE_STATE"
shift
case "$1" in
  restart)
    echo "restart $2" >> "$s/events.log"
    if [ -f "$s/agent.pid" ]; then
      old=$(cat "$s/agent.pid")
      kill "$old" 2>/dev/null
      for _ in $(seq 100); do kill -0 "$old" 2>/dev/null || break; sleep 0.05; done
    fi
    for fd in $(seq 3 199); do
      if [ "$fd" -gt 2 ] && [ "$fd" -lt 200 ]; then eval "exec $fd>&-"; fi
    done 2>/dev/null
    perl -MPOSIX -e 'POSIX::setsid() >= 0 or die $!; exec @ARGV or die $!' -- bun run "$HOME/.local/share/gh-auth/agent.ts" </dev/null >>"$s/agent.log" 2>&1 &
    echo $! > "$s/agent.pid"
    case "$(uname -s)" in
      Darwin) socket="$HOME/.cache/gh-auth/run/agent.sock" ;;
      *) socket="$XDG_RUNTIME_DIR/gh-auth/agent.sock" ;;
    esac
    for _ in $(seq 100); do [ -S "$socket" ] && break; sleep 0.02; done
    exit 0 ;;
  show)
    if [[ " $* " == *" --timestamp=unix "* ]]; then
      [ -f "$s/stop-time-fail" ] && exit 1
      echo "ActiveEnterTimestamp=@$(cat "$s/active-enter")"
      echo "RuntimeMaxUSec=$(cat "$s/cap")"
      exit 0
    fi
    echo "RuntimeMaxUSec=$(cat "$s/cap")"
    echo "NeedDaemonReload=$(cat "$s/reload")" ;;
  *) exit 64 ;;
esac
`;

type GhMode =
  | "ok"
  | "5xx"
  | "drop"
  | "invalid_grant"
  | "bad_refresh_token"
  | "refused";
type Github = { base: string; hits: () => number; bodies: string[] };

async function startGithub(
  t: After,
  mode: GhMode,
  expiresInSeconds = 28_800,
): Promise<Github> {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      bodies.push(body);
      if (mode === "drop") return void req.socket.destroy();
      res.setHeader("Content-Type", "application/json");
      if (mode === "5xx") {
        res.statusCode = 502;
        return void res.end("{}");
      }
      res.end(
        JSON.stringify(
          mode === "invalid_grant" || mode === "bad_refresh_token"
            ? { error: mode }
            : {
                access_token: ACCESS_NEW,
                refresh_token: REFRESH_NEW,
                expires_in: expiresInSeconds,
                refresh_token_expires_in: 15_638_400,
              },
        ),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  if (mode === "refused") {
    // A port that was just free and has no listener now. (Port 1 is rejected
    // by undici as a bad port before any connection is tried.)
    await new Promise((r) => server.close(r));
  } else {
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
  }
  return { base, hits: () => bodies.length, bodies };
}

type SetupOptions = {
  servicePlatform?: "linux" | "darwin";
  launchdFailure?: string;
  accessMs?: number;
  patMs?: number;
  cap?: string;
  reload?: string;
  gh?: GhMode;
  expiresIn?: number;
  opExe?: boolean;
  stopTimeFailure?: boolean;
};

function field(label: string, value: string, concealed = false) {
  return { id: label, label, type: concealed ? "CONCEALED" : "STRING", value };
}

async function setup(t: After, o: SetupOptions = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(
      path.join(
        process.platform === "darwin" ? "/tmp" : os.tmpdir(),
        "gh-auth-unlock-org-",
      ),
    ),
  );
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const state = path.join(root, "state");
  const run = path.join(root, "run");
  const items = path.join(state, "items");
  const marker = path.join(root, "xdg-state/gh-auth/refresh-pending");
  const sock = path.join(
    process.platform === "darwin"
      ? path.join(home, ".cache/gh-auth/run")
      : path.join(run, "gh-auth"),
    "agent.sock",
  );
  t.after(() => {
    // Every agent this test started, by the fake systemctl or directly.
    try {
      process.kill(
        Number(fs.readFileSync(path.join(state, "agent.pid"), "utf8")),
        "SIGKILL",
      );
    } catch {
      // never started, or already gone
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
  fs.symlinkSync(shareSrc, path.join(home, ".local/share/gh-auth"));
  for (const dir of [bin, state, run]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(items);
  fs.writeFileSync(path.join(bin, "op"), FAKE_OP, { mode: 0o755 });
  if (o.opExe)
    fs.writeFileSync(path.join(bin, "op.exe"), FAKE_OP, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "systemctl"), FAKE_SYSTEMCTL, {
    mode: 0o755,
  });
  fs.writeFileSync(
    path.join(root, "org-entry.ts"),
    `import { main } from ${JSON.stringify(path.join(shareSrc, "unlock-org.ts"))}; await main(${JSON.stringify(o.servicePlatform ?? "linux")});\n`,
  );
  fs.writeFileSync(
    path.join(bin, "bun"),
    `#!/bin/bash
for arg in "$@"; do
  if [[ "$arg" == */unlock-org.ts ]]; then
    exec "${bunPath}" --config=/dev/null --no-env-file --no-install run "${root}/org-entry.ts"
  fi
done
exec "${bunPath}" "$@"
`,
    { mode: 0o755 },
  );
  const failure = o.launchdFailure ?? "none";
  fs.writeFileSync(
    path.join(bin, "launchctl"),
    `#!/bin/sh
echo "$*" >> "$FAKE_STATE/launchctl.log"
if [ "$1" = kickstart ]; then
  ${failure === "restart" ? "exit 1" : failure === "none" ? "exec systemctl --user restart gh-org-agent.service" : "exit 0"}
fi
[ "$1" = print ] || exit 64
${failure === "print" ? "exit 1" : ""}
echo 'job = {'
echo " program = ${failure === "bun" ? "/wrong/bun" : "$HOME/.local/share/mise/shims/bun"}"
${
  failure === "missing"
    ? ""
    : `echo ' arguments = {'
echo "$HOME/.local/share/mise/shims/bun"
echo "${failure === "supervisor" ? "/wrong/lifetime.ts" : "$HOME/.local/share/gh-auth/lifetime.ts"}"
${failure === "short" ? "" : `echo '${failure === "kind" ? "pat" : "org"}'`}
echo ' }'`
}
${failure === "truncated" ? "" : "echo '}'"}
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(state, "active-enter"),
    String(Date.parse("2026-11-06T13:30:30.000Z") / 1000),
  );
  if (o.stopTimeFailure)
    fs.writeFileSync(path.join(state, "stop-time-fail"), "");
  fs.writeFileSync(path.join(state, "cap"), `${o.cap ?? "7h 30min"}\n`);
  fs.writeFileSync(path.join(state, "reload"), `${o.reload ?? "no"}\n`);
  fs.writeFileSync(
    path.join(items, "oauthItem.json"),
    JSON.stringify({
      id: "oauthItem",
      title: "gh org oauth",
      fields: [
        field("access_token", ACCESS_OLD, true),
        field("refresh_token", REFRESH_OLD, true),
        field("access_expires_at", iso(o.accessMs ?? 8 * 60 * MIN)),
        field("refresh_expires_at", iso(100 * DAY)),
      ],
    }),
  );
  fs.writeFileSync(
    path.join(items, "patItem.json"),
    JSON.stringify({
      id: "patItem",
      title: "gh default pat",
      fields: [
        field("credential", PAT, true),
        field("expires_at", iso(o.patMs ?? 60 * DAY)),
      ],
    }),
  );
  const config = JSON.parse(
    fs.readFileSync(
      path.join(repo, "home/dot_config/gh-auth/config.json"),
      "utf8",
    ),
  );
  config.onePassword = {
    vault: "vault1",
    orgOauthItem: "oauthItem",
    defaultPatItem: "patItem",
  };
  fs.mkdirSync(path.join(home, ".config/gh-auth"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".config/gh-auth/config.json"),
    JSON.stringify(config),
  );
  const gh = await startGithub(t, o.gh ?? "ok", o.expiresIn);
  const env: Record<string, string> = {
    PATH: `${bin}:${path.dirname(bunPath)}:/usr/bin:/bin`,
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
    XDG_RUNTIME_DIR: run,
    GH_AUTH_AGENT_KIND: "org",
    FAKE_STATE: state,
    GH_AUTH_GITHUB_BASE_URL: gh.base,
  };
  return { root, state, env, marker, sock, gh, items };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

for (const failure of [
  "none",
  "restart",
  "print",
  "kind",
  "bun",
  "supervisor",
  "short",
  "missing",
  "truncated",
]) {
  describe(
    `darwin org ${failure}: verifies the loaded job`,
    { skip: !hasTools },
    () => {
      let ctx: Ctx;
      const cleanups: (() => void)[] = [];
      before(async () => {
        ctx = await setup(
          { after: (fn) => cleanups.push(fn) },
          {
            servicePlatform: "darwin",
            launchdFailure: failure,
          },
        );
        writeFakeBin(
          path.join(ctx.root, "bin/op"),
          `#!/bin/sh
case "$1" in
  --version|whoami) exit 0 ;;
  item) [ "$2" = get ] && cat "$FAKE_STATE/items/$3.json" ;;
  *) exit 64 ;;
esac
`,
        );
      });
      after(() => {
        for (const cleanup of cleanups.reverse()) cleanup();
      });
      it("hands over tokens only after a successful cap check", async () => {
        const result = await unlock(ctx);
        assert.equal(
          result.status,
          failure === "none" ? 0 : failure === "restart" ? 13 : 3,
          result.out,
        );
        assert.equal(
          fs.existsSync(path.join(ctx.state, "agent.pid")),
          failure === "none",
        );
        if (failure === "none") {
          const held = await getToken("org", ctx.sock);
          assert.equal(held.kind === "token" && held.token, ACCESS_OLD);
        } else if (failure !== "restart")
          assert.match(result.out, /launchctl print/);
        assert.match(
          fs.readFileSync(path.join(ctx.state, "launchctl.log"), "utf8"),
          /kickstart -k gui\/\d+\/com\.berlysia\.gh-auth\.org-agent/,
        );
      });
    },
  );
}

type Result = { status: number | null; out: string };

// The terminal is what makes the caller a human; `script` gives it one.
function startUnlock(
  ctx: Ctx,
  extraEnv: Record<string, string> = {},
): { child: ChildProcess; done: Promise<Result> } {
  const child = spawn(...terminal(`exec bash ${wrapper} unlock org`), {
    env: { ...ctx.env, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  let out = "";
  child.stdout?.on("data", (c) => (out += c));
  child.stderr?.on("data", (c) => (out += c));
  const done = new Promise<Result>((resolve) => {
    child.on("close", (status) => {
      clearTimeout(killer);
      resolve({ status, out });
    });
  });
  return { child, done };
}

// Nothing the tool prints or leaves behind outside 1Password (and the agent's
// memory) may hold a token, a refresh token or the client secret.
function assertNoSecrets(ctx: Ctx, out: string): void {
  const places = [out];
  for (const file of [
    ctx.marker,
    path.join(ctx.state, "op-args.log"),
    path.join(ctx.state, "events.log"),
    path.join(ctx.state, "agent.log"),
  ]) {
    if (fs.existsSync(file)) places.push(fs.readFileSync(file, "utf8"));
  }
  for (const text of places) {
    for (const secret of SECRETS) {
      assert.ok(!text.includes(secret), "a token or the secret leaked");
    }
  }
}

async function unlock(
  ctx: Ctx,
  extraEnv: Record<string, string> = {},
): Promise<Result> {
  const result = await startUnlock(ctx, extraEnv).done;
  assertNoSecrets(ctx, result.out);
  return result;
}

function opCalls(ctx: Ctx): string[][] {
  const file = path.join(ctx.state, "op-args.log");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as string[]);
}
const itemCalls = (ctx: Ctx, sub: string, item: string) =>
  opCalls(ctx).filter((a) => a[0] === "item" && a[1] === sub && a[2] === item);

function events(ctx: Ctx): string[] {
  const file = path.join(ctx.state, "events.log");
  return fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
    : [];
}

function storedOAuth(ctx: Ctx): Record<string, string> {
  const item = JSON.parse(
    fs.readFileSync(path.join(ctx.items, "oauthItem.json"), "utf8"),
  ) as {
    fields: { label: string; value: string }[];
  };
  return Object.fromEntries(item.fields.map((f) => [f.label, f.value]));
}

async function startAgentDirectly(ctx: Ctx): Promise<number> {
  const child = spawn(bunPath, ["run", path.join(shareSrc, "agent.ts")], {
    env: ctx.env,
    stdio: "ignore",
  });
  child.unref();
  fs.writeFileSync(path.join(ctx.state, "agent.pid"), String(child.pid));
  for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
    if ((await getToken("org", ctx.sock)).kind !== "stopped")
      return child.pid ?? 0;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("the agent did not start");
}

// process.getpgrp does not exist in Node; field 5 of /proc/self/stat is it.
function processGroup(pid: number): number {
  if (process.platform === "darwin")
    return Number(
      spawnSync("ps", ["-p", String(pid), "-o", "pgid="], {
        encoding: "utf8",
      }).stdout.trim(),
    );
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
}

async function waitForAgent(ctx: Ctx): Promise<void> {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
    if ((await getToken("org", ctx.sock)).kind !== "stopped") return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("the restarted agent never listened");
}

const FUTURE = "2099-01-01T00:00:00.000Z";
const held = (token: string) => ({ token, expiresAt: FUTURE });

const MARKER_EVENT = "ghk unlock org refreshed the org token";
// getToken's 500 ms default keeps a shell start from waiting on a stuck
// agent. Here eight tests start agents at once, and on a busy CI runner the
// answer can take longer, which read as "no-answer" instead of the state
// under test; the assertion is about the state, not the latency.
const HANDED_OVER_TIMEOUT_MS = 5_000;
const handedOver = async (ctx: Ctx) => ({
  org: await getToken("org", ctx.sock, HANDED_OVER_TIMEOUT_MS),
  pat: await getToken(
    "pat",
    path.join(ctx.env.XDG_RUNTIME_DIR, "gh-auth/pat.sock"),
    HANDED_OVER_TIMEOUT_MS,
  ),
});

describe(
  "ghk unlock org",
  {
    concurrency: process.platform === "darwin" ? 1 : 8,
    skip: !hasTools && "needs script and perl",
  },
  () => {
    // 460 min = agentLifetimeMinutes 450 + the 10-minute margin.
    it("access with 7h41m left is not refreshed and is handed over", async (t) => {
      const ctx = await setup(t, { accessMs: 461 * MIN });
      const r = await unlock(ctx);
      assert.equal(r.status, 0, r.out);
      assert.equal(ctx.gh.hits(), 0);
      assert.equal(itemCalls(ctx, "edit", "oauthItem").length, 0);
      assert.equal(storedOAuth(ctx).access_token, ACCESS_OLD);
      assert.ok(!fs.existsSync(ctx.marker));
      assert.match(r.out, /the org agent holds the tokens/);
      const { org, pat } = await handedOver(ctx);
      assert.equal(org.kind === "token" && org.token, ACCESS_OLD);
      assert.equal(pat.kind, "stopped");
      assert.equal(itemCalls(ctx, "get", "patItem").length, 0);
      assert.deepEqual(events(ctx), ["restart gh-org-agent.service"]);
    });

    // The check runs after bun, op and the fake systemctl have started, so the
    // remaining time is a little less than what was set. 20 s over the line
    // absorbs that on a loaded machine and keeps the case on the no-refresh
    // side; the case below, 1 min under the line, can only move further under.
    it("reports the unit start time plus its 450-minute lifetime in local time", async (t) => {
      const ctx = await setup(t, { accessMs: 461 * MIN });
      const r = await unlock(ctx, { TZ: "Asia/Tokyo" });
      assert.equal(r.status, 0, r.out);
      assert.match(
        r.out,
        /the org agent holds the tokens until it stops \(450 min, until 2026-11-07 06:00 JST\)/,
      );
    });

    it("omits the stop time when systemctl cannot read it and still exits 0", async (t) => {
      const ctx = await setup(t, {
        accessMs: 461 * MIN,
        stopTimeFailure: true,
      });
      const r = await unlock(ctx, { TZ: "Asia/Tokyo" });
      assert.equal(r.status, 0, r.out);
      assert.match(
        r.out,
        /the org agent holds the tokens until it stops \(450 min\)/,
      );
      assert.doesNotMatch(
        r.out,
        /the org agent holds the tokens until it stops \(450 min, until /,
      );
    });

    it("access at the 7h40m line (plus 20 s of slack) is not refreshed", async (t) => {
      const ctx = await setup(t, { accessMs: 460 * MIN + 20_000 });
      const r = await unlock(ctx);
      assert.equal(r.status, 0, r.out);
      assert.equal(ctx.gh.hits(), 0);
      assert.equal(itemCalls(ctx, "edit", "oauthItem").length, 0);
      assert.equal((await handedOver(ctx)).org.kind, "token");
    });

    it("access with 7h39m left is refreshed, stored, read back and handed over", async (t) => {
      const ctx = await setup(t, { accessMs: 459 * MIN });
      const r = await unlock(ctx);
      assert.equal(r.status, 0, r.out);
      assert.equal(ctx.gh.hits(), 1);
      const sent = new URLSearchParams(ctx.gh.bodies[0]);
      assert.equal(sent.get("grant_type"), "refresh_token");
      assert.equal(sent.get("refresh_token"), REFRESH_OLD);
      // get (read), get (update's own read), edit, get (read-back), in this order.
      const oauth = opCalls(ctx)
        .filter((a) => a[2] === "oauthItem")
        .map((a) => a[1]);
      assert.deepEqual(oauth, ["get", "get", "edit", "get"]);
      const stored = storedOAuth(ctx);
      assert.equal(stored.access_token, ACCESS_NEW);
      assert.equal(stored.refresh_token, REFRESH_NEW);
      assert.ok(
        !fs.existsSync(ctx.marker),
        "the marker is removed after the read-back",
      );
      const { org } = await handedOver(ctx);
      assert.equal(org.kind === "token" && org.token, ACCESS_NEW);
    });

    it("does not require a configured PAT item or read a PAT", async (t) => {
      const ctx = await setup(t);
      const configFile = path.join(ctx.env.HOME, ".config/gh-auth/config.json");
      const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
      config.onePassword.defaultPatItem = "";
      fs.writeFileSync(configFile, JSON.stringify(config));
      const r = await unlock(ctx);
      assert.equal(r.status, 0, r.out);
      assert.equal(itemCalls(ctx, "get", "patItem").length, 0);
      const { org, pat } = await handedOver(ctx);
      assert.equal(org.kind, "token");
      assert.equal(pat.kind, "stopped");
      assert.deepEqual(events(ctx), ["restart gh-org-agent.service"]);
    });

    describe("the lifetime cap check", () => {
      for (const [label, init] of [
        ["NeedDaemonReload=yes", { reload: "yes" }],
        ["RuntimeMaxUSec=infinity", { cap: "infinity" }],
        ["a different finite cap", { cap: "2h" }],
      ] as const) {
        it(`${label} exits 3 and hands nothing over`, async (t) => {
          const ctx = await setup(t, init);
          const r = await unlock(ctx);
          assert.equal(r.status, 3, r.out);
          assert.match(r.out, /not handing over the tokens/);
          // The cap check fails right after the restart, possibly before the new
          // agent listens; once it does, it is up and empty.
          await waitForAgent(ctx);
          const { org, pat } = await handedOver(ctx);
          assert.deepEqual([org.kind, pat.kind], ["closed", "stopped"]);
        });
      }
    });

    it("restarts the agent before loading it", async (t) => {
      // The stale agent has taken its one load (with an expired org token), so
      // loading it instead of a restarted one would be refused.
      const ctx = await setup(t, { accessMs: 461 * MIN });
      const stalePid = await startAgentDirectly(ctx);
      const past = "2000-01-01T00:00:00.000Z";
      const loaded = await loadToken(
        "org",
        { token: "stale", expiresAt: past },
        ctx.sock,
      );
      assert.deepEqual(loaded, { ok: true });
      const r = await unlock(ctx);
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(events(ctx), ["restart gh-org-agent.service"]);
      assert.throws(() => process.kill(stalePid, 0), "the stale agent is gone");
      const { org } = await handedOver(ctx);
      assert.equal(org.kind === "token" && org.token, ACCESS_OLD);
    });

    describe("a refresh-pending marker", () => {
      it("with an agent already holding the token prints the marker line and exits 0", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        await startAgentDirectly(ctx);
        assert.deepEqual(await loadToken("org", held(ACCESS_OLD), ctx.sock), {
          ok: true,
        });
        writeMarker(MARKER_EVENT, "gh-auth-login-org", ctx.marker);
        const r = await unlock(ctx);
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /the org token in 1Password may be stale/);
        // The marker was written under the old command name; it is shown renamed.
        assert.match(r.out, /run: ghk login-org$/m);
        assert.equal(ctx.gh.hits(), 0);
        assert.deepEqual(opCalls(ctx), []);
        assert.deepEqual(events(ctx), []);
        assert.ok(fs.existsSync(ctx.marker));
      });

      for (const agent of ["stopped", "empty"] as const) {
        it(`with the agent ${agent} exits 6 and never refreshes`, async (t) => {
          const ctx = await setup(t, { accessMs: 459 * MIN });
          if (agent === "empty") await startAgentDirectly(ctx);
          writeMarker(MARKER_EVENT, "ghk login-org", ctx.marker);
          const r = await unlock(ctx);
          assert.equal(r.status, 6, r.out);
          assert.match(r.out, /may be stale/);
          assert.equal(ctx.gh.hits(), 0);
          assert.deepEqual(opCalls(ctx), []);
          assert.ok(fs.existsSync(ctx.marker), "the marker stays");
        });
      }

      it("that cannot be written (a file in its place) stops before refreshing", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        fs.mkdirSync(path.dirname(path.dirname(ctx.marker)), {
          recursive: true,
        });
        fs.writeFileSync(path.dirname(ctx.marker), "not a directory");
        const r = await unlock(ctx);
        assert.equal(r.status, 11, r.out);
        assert.match(r.out, /cannot write the refresh-pending marker/);
        assert.equal(ctx.gh.hits(), 0);
        assert.equal(itemCalls(ctx, "edit", "oauthItem").length, 0);
        assert.deepEqual(events(ctx), []);
      });

      it("that cannot be written (read-only state home) stops before refreshing", async (t) => {
        if (process.getuid?.() === 0)
          return t.skip("root ignores directory modes");
        const ctx = await setup(t, { accessMs: 459 * MIN });
        const stateHome = path.dirname(path.dirname(ctx.marker));
        fs.mkdirSync(stateHome, { mode: 0o500 });
        fs.chmodSync(stateHome, 0o500);
        t.after(() => {
          // May already be gone with the temp root; the point is rm can enter it.
          if (fs.existsSync(stateHome)) fs.chmodSync(stateHome, 0o700);
        });
        const r = await unlock(ctx);
        assert.equal(r.status, 11, r.out);
        assert.equal(ctx.gh.hits(), 0);
        assert.deepEqual(events(ctx), []);
      });

      it("whose directory is read-only is made writable again and the run goes on", async (t) => {
        if (process.getuid?.() === 0)
          return t.skip("root ignores directory modes");
        const ctx = await setup(t, { accessMs: 459 * MIN });
        fs.mkdirSync(path.dirname(ctx.marker), {
          recursive: true,
          mode: 0o700,
        });
        fs.chmodSync(path.dirname(ctx.marker), 0o500);
        const r = await unlock(ctx);
        assert.equal(r.status, 0, r.out);
        assert.equal(fs.statSync(path.dirname(ctx.marker)).mode & 0o777, 0o700);
      });
    });

    describe("when the refresh fails", () => {
      it("a refused connection (nothing was sent) removes the marker and exits 12", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN, gh: "refused" });
        const r = await unlock(ctx);
        assert.equal(r.status, 12, r.out);
        assert.match(r.out, /could not be reached/);
        assert.ok(!fs.existsSync(ctx.marker));
        assert.equal(storedOAuth(ctx).refresh_token, REFRESH_OLD);
        assert.deepEqual(events(ctx), []);
      });

      for (const mode of ["5xx", "drop"] as const) {
        it(`${mode} (it may have reached GitHub) keeps the marker and exits 12`, async (t) => {
          const ctx = await setup(t, { accessMs: 459 * MIN, gh: mode });
          const r = await unlock(ctx);
          assert.equal(r.status, 12, r.out);
          assert.equal(ctx.gh.hits(), 1);
          assert.match(r.out, /may have happened at GitHub/);
          const marker = JSON.parse(fs.readFileSync(ctx.marker, "utf8"));
          assert.equal(marker.retryCommand, "ghk login-org");
          assert.deepEqual(events(ctx), []);
          // The next run stops at the marker without spending the token again.
          const again = await unlock(ctx);
          assert.equal(again.status, 6, again.out);
          assert.equal(ctx.gh.hits(), 1);
        });
      }

      for (const gh of ["invalid_grant", "bad_refresh_token"] as const) {
        it(`${gh} exits 4 and points at ghk login-org`, async (t) => {
          const ctx = await setup(t, { accessMs: 459 * MIN, gh });
          const r = await unlock(ctx);
          assert.equal(r.status, 4, r.out);
          assert.match(r.out, /ghk login-org/);
          assert.match(r.out, /rejected/);
          assert.ok(!fs.existsSync(ctx.marker));
          assert.deepEqual(events(ctx), []);
        });
      }

      it("a new token that would expire before the agent stops exits 7", async (t) => {
        const ctx = await setup(t, {
          accessMs: 459 * MIN,
          expiresIn: 7 * 3600 + 20 * 60,
        });
        const r = await unlock(ctx);
        assert.equal(r.status, 7, r.out);
        assert.equal(ctx.gh.hits(), 1);
        // The new pair is safely stored, so the marker is gone, and the agent
        // was never restarted or loaded.
        assert.equal(storedOAuth(ctx).access_token, ACCESS_NEW);
        assert.ok(!fs.existsSync(ctx.marker));
        assert.equal((await handedOver(ctx)).org.kind, "stopped");
        assert.deepEqual(events(ctx), []);
      });

      it("op failing on item edit keeps the marker, exits 11, hands nothing over", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        const r = await unlock(ctx, { FAKE_OP_FAIL: "edit" });
        assert.equal(r.status, 11, r.out);
        assert.equal(ctx.gh.hits(), 1);
        assert.match(r.out, /ghk login-org/);
        assert.ok(fs.existsSync(ctx.marker));
        assert.equal(storedOAuth(ctx).refresh_token, REFRESH_OLD);
        assert.equal((await handedOver(ctx)).org.kind, "stopped");
        assert.deepEqual(events(ctx), []);
      });

      it("SIGTERM after the refresh and before the read-back keeps the marker", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        const { done } = startUnlock(ctx, { FAKE_OP_EDIT_SLEEP_MS: "30000" });
        const flag = path.join(ctx.state, "edit-started");
        for (const deadline = Date.now() + 10_000; !fs.existsSync(flag);) {
          assert.ok(Date.now() < deadline, "op item edit never started");
          await new Promise((r) => setTimeout(r, 20));
        }
        // The stalled op's parent is the unlock process; signal its whole
        // process group, as ^C or a closing terminal would.
        const unlockPid = Number(fs.readFileSync(flag, "utf8"));
        const pgid = processGroup(unlockPid);
        assert.ok(
          pgid > 1 && pgid !== processGroup(process.pid),
          "not our own group",
        );
        process.kill(-pgid, "SIGTERM");
        const r = await done;
        assertNoSecrets(ctx, r.out);
        assert.notEqual(r.status, 0, r.out);
        assert.equal(ctx.gh.hits(), 1);
        assert.ok(
          fs.existsSync(ctx.marker),
          "the marker must survive the kill",
        );
        assert.equal((await handedOver(ctx)).org.kind, "stopped");
        assert.deepEqual(events(ctx), []);
      });
    });

    describe("when 1Password cannot be opened", () => {
      it("item get failing exits 10 with a message unlike the rejected-token one", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        const r = await unlock(ctx, { FAKE_OP_FAIL: "get" });
        assert.equal(r.status, 10, r.out);
        assert.match(r.out, /op item get failed/);
        assert.match(r.out, /op signin/);
        assert.doesNotMatch(r.out, /rejected|ghk login-org/);
        assert.equal(ctx.gh.hits(), 0);
        assert.ok(!fs.existsSync(ctx.marker));
      });

      it("without SSH and with op.exe the guidance is the Windows prompt", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN, opExe: true });
        const r = await unlock(ctx, { FAKE_OP_FAIL: "get" });
        assert.equal(r.status, 10, r.out);
        assert.match(r.out, /op\.exe item get failed/);
        assert.match(r.out, /approve the 1Password prompt on Windows/);
        assert.doesNotMatch(r.out, /op signin/);
      });

      it("with SSH_CONNECTION set the guidance is op signin even if op.exe exists", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN, opExe: true });
        const r = await unlock(ctx, {
          FAKE_OP_FAIL: "get",
          SSH_CONNECTION: "1 2 3 4",
        });
        assert.equal(r.status, 10, r.out);
        assert.match(r.out, /op signin/);
        assert.doesNotMatch(r.out, /Windows/);
      });

      it("an unreadable PAT item does not prevent an org refresh", async (t) => {
        const ctx = await setup(t, { accessMs: 459 * MIN });
        fs.rmSync(path.join(ctx.items, "patItem.json"));
        const r = await unlock(ctx);
        assert.equal(r.status, 0, r.out);
        assert.equal(ctx.gh.hits(), 1);
        assert.equal(itemCalls(ctx, "get", "patItem").length, 0);
        assert.ok(!fs.existsSync(ctx.marker));
      });
    });

    it("two at once: the second waits for the lock and does not restart again", async (t) => {
      const ctx = await setup(t, { accessMs: 461 * MIN });
      const slow = { FAKE_OP_GET_SLEEP_MS: "600" };
      const first = startUnlock(ctx, slow).done;
      const second = startUnlock(ctx, slow).done;
      const results = await Promise.all([first, second]);
      for (const r of results) assertNoSecrets(ctx, r.out);
      assert.deepEqual(
        results.map((r) => r.status),
        [0, 0],
        results.map((r) => r.out).join("\n---\n"),
      );
      // Only the run that took the lock read 1Password and restarted the agent.
      assert.deepEqual(events(ctx), ["restart gh-org-agent.service"]);
      assert.equal(itemCalls(ctx, "get", "oauthItem").length, 1);
    });

    it("an AI caller is refused with 5 before anything is touched", async (t) => {
      const ctx = await setup(t, { accessMs: 459 * MIN });
      const r = await unlock(ctx, { CLAUDECODE: "1" });
      assert.equal(r.status, 5, r.out);
      assert.deepEqual(opCalls(ctx), []);
      assert.equal(ctx.gh.hits(), 0);
      assert.deepEqual(events(ctx), []);
    });

    it("started without the wrapper's ulimit it refuses with 8", async (t) => {
      const hard = spawnSync("bash", ["-c", "ulimit -Hc"], {
        encoding: "utf8",
      }).stdout.trim();
      if (hard === "0") return t.skip("the hard core limit is already 0");
      const ctx = await setup(t, { accessMs: 459 * MIN });
      const r = spawnSync(
        ...terminal(
          `ulimit -c unlimited 2>/dev/null || ulimit -c 1; exec ${bunPath} run ${path.join(shareSrc, "unlock-org.ts")}`,
        ),
        { env: ctx.env, encoding: "utf8", timeout: 20_000 },
      );
      assert.equal(r.status, 8, `${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /core dumps are not disabled/);
      assert.deepEqual(opCalls(ctx), []);
      assert.equal(ctx.gh.hits(), 0);
    });
  },
);
