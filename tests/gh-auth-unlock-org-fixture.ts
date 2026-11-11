import net from "node:net";
import { callMain, runFakeBun, launchdJob } from "./gh-auth-direct.mjs";
import { main as unlockMain } from "../home/dot_local/share/gh-auth/unlock-org.ts";
// `ghk unlock org` (~/.local/bin/ghk) run as a process under `script` (a terminal)
// against a fake `op`, a fake `systemctl` that starts the real agent.ts, and
// a local fake GitHub. The access token's remaining life is set per test so
// the 460-minute refresh line (agentLifetimeMinutes 450 + 10) is exercised.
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

export const repo = path.join(import.meta.dirname, "..");
export const shareSrc = path.join(repo, "home/dot_local/share/gh-auth");
export const wrapper = path.join(repo, "home/dot_local/bin/executable_ghk");
export const bunPath = spawnSync("sh", ["-c", "command -v bun"], {
  encoding: "utf8",
}).stdout.trim();
export function terminal(command: string): [string, string[]] {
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
export const hasTools = ["script", "perl"].every(
  (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0,
);

export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
export const ACCESS_OLD = "gho_fake_access_old_111";
export const REFRESH_OLD = "ghr_fake_refresh_old_222";
export const ACCESS_NEW = "gho_fake_access_new_333";
export const REFRESH_NEW = "ghr_fake_refresh_new_444";
export const PAT = "ghp_fake_default_pat_555";
export const SECRETS = [
  ACCESS_OLD,
  REFRESH_OLD,
  ACCESS_NEW,
  REFRESH_NEW,
  PAT,
  GH_OAUTH_CLIENT_SECRET,
];
export const iso = (msFromNow: number) =>
  new Date(Date.now() + msFromNow).toISOString();

export type After = { after: (fn: () => void) => void };

// What every fake op answers to "account list"; the tool picks my.1password.com.
export const FAKE_ACCOUNTS =
  '[{"url":"tskaigi.1password.com"},{"url":"my.1password.com"}]';
// op keeps items as JSON files under $FAKE_STATE/items, logs argv, and can be
// told to fail (FAKE_OP_FAIL=<item subcommand>) or to stall (…_SLEEP_MS).
export const FAKE_OP = `#!/usr/bin/env bun
const fs = require("node:fs");
const path = require("node:path");
const state = process.env.FAKE_STATE;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(state, "op-args.log"), JSON.stringify(args) + "\\n");
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
if (args[0] === "--version" || args[0] === "whoami") process.exit(0);
if (args[0] === "account" && args[1] === "list") {
  process.stdout.write('${FAKE_ACCOUNTS}');
  process.exit(0);
}
if (args[0] === "item" && (process.env.FAKE_OP_FAIL ?? "") === args[1]) {
  process.stderr.write("[ERROR] fake failure\\n");
  process.exit(1);
}
const file = path.join(state, "items", args[2] + ".json");
if (args[0] === "item" && args[1] === "get") {
  if (args[2] === "oauthItem") {
    fs.writeFileSync(path.join(state, "get-started"), "");
    if (process.env.FAKE_OP_GET_HOLD) while (!fs.existsSync(path.join(state, "get-release"))) sleep(2);
    sleep(Number(process.env.FAKE_OP_GET_SLEEP_MS ?? 0));
  }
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
export const FAKE_SYSTEMCTL = `#!/bin/bash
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

export type GhMode =
  | "ok"
  | "5xx"
  | "drop"
  | "invalid_grant"
  | "bad_refresh_token"
  | "refused";
export type Github = { base: string; hits: () => number; bodies: string[] };

export async function startGithub(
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

export type SetupOptions = {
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

export function field(label: string, value: string, concealed = false) {
  return { id: label, label, type: concealed ? "CONCEALED" : "STRING", value };
}

export async function setup(t: After, o: SetupOptions = {}) {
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
      const pid = Number(
        fs.readFileSync(path.join(state, "agent.pid"), "utf8"),
      );
      if (pid > 1) process.kill(pid, "SIGKILL");
    } catch {
      // never started, or already gone
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
  fs.symlinkSync(shareSrc, path.join(home, ".local/share/gh-auth"));
  for (const dir of [bin, state, run]) fs.mkdirSync(dir, { mode: 0o700 });
  fs.mkdirSync(items);
  if (o.servicePlatform !== "darwin")
    fs.writeFileSync(path.join(bin, "op"), FAKE_OP, { mode: 0o755 });
  if (o.opExe)
    fs.writeFileSync(path.join(bin, "op.exe"), FAKE_OP, { mode: 0o755 });

  fs.writeFileSync(
    path.join(root, "org-entry.ts"),
    `import { main } from ${JSON.stringify(path.join(shareSrc, "unlock-org.ts"))}; await main(${JSON.stringify(o.servicePlatform ?? "linux")});\n`,
  );
  const tools = [
    ["systemctl", FAKE_SYSTEMCTL],
    [
      "bun",
      `#!/bin/bash
for arg in "$@"; do
  if [[ "$arg" == */unlock-org.ts ]]; then
    exec "${bunPath}" --config=/dev/null --no-env-file --no-install run "$FAKE_ENTRY"
  fi
done
exec "${bunPath}" "$@"
`,
    ],
    [
      "launchctl",
      `#!/bin/bash
echo "$*" >> "$FAKE_STATE/launchctl.log"
if [ "$1" = kickstart ]; then exec systemctl --user restart gh-org-agent.service; fi
[ "$1" = print ] || exit 64
printf 'job = {\\n program = %s/.local/share/mise/shims/bun\\n arguments = {\\n%s/.local/share/mise/shims/bun\\n%s/.local/share/gh-auth/lifetime.ts\\norg\\n }\\n}\\n' "$HOME" "$HOME" "$HOME"
`,
    ],
    [
      "perl",
      `#!/bin/bash
if [[ "$1" == */flock.pl ]]; then echo entered >> "$FAKE_STATE/flock-enter"; fi
exec /usr/bin/perl "$@"
`,
    ],
  ];
  const dispatch = `#!/bin/bash\ncase "\${0##*/}" in\n${tools.map(([name, text]) => `${name})\n${text.replace(/^#!.*\n/, "")}\n;;`).join("\n")}\n*) exit 64 ;;\nesac\n`;
  for (const [name] of tools) writeFakeBin(path.join(bin, name), dispatch);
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
    FAKE_ENTRY: path.join(root, "org-entry.ts"),
    GH_AUTH_GITHUB_BASE_URL: gh.base,
  };
  const savedKind = process.env.GH_AUTH_AGENT_KIND;
  process.env.GH_AUTH_AGENT_KIND = "org";
  const { handleRequest } = await import(
    `../home/dot_local/share/gh-auth/agent.ts?${root}`
  );
  if (savedKind === undefined) delete process.env.GH_AUTH_AGENT_KIND;
  else process.env.GH_AUTH_AGENT_KIND = savedKind;
  let server: net.Server | undefined;
  const sockets = new Set<net.Socket>();
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server?.close();
  });
  const startDirect = () => {
    fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
    server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => socket.destroy());
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk;
        if (buffer.includes("\n"))
          socket.end(
            `${JSON.stringify(handleRequest(buffer.split("\n")[0]))}\n`,
          );
      });
    });
    server.listen(sock);
    fs.writeFileSync(path.join(state, "agent.pid"), "0");
  };
  return {
    root,
    state,
    env,
    marker,
    sock,
    gh,
    items,
    options: o,
    startDirect,
    processReady: false,
  };
}
export type Ctx = Awaited<ReturnType<typeof setup>>;

export type Result = { status: number | null; out: string };

// The terminal is what makes the caller a human; `script` gives it one.
export function startUnlock(
  ctx: Ctx,
  extraEnv: Record<string, string> = {},
): { child: ChildProcess; done: Promise<Result> } {
  if (!ctx.processReady)
    for (const name of ["op", "op.exe"]) {
      const file = path.join(ctx.root, "bin", name);
      if (fs.existsSync(file))
        writeFakeBin(file, fs.readFileSync(file, "utf8"));
    }
  ctx.processReady = true;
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
export function assertNoSecrets(ctx: Ctx, out: string): void {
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

export async function unlock(
  ctx: Ctx,
  extraEnv: Record<string, string> = {},
): Promise<Result> {
  const result = extraEnv.PROCESS_TEST
    ? await startUnlock(ctx, extraEnv).done
    : await directUnlock(ctx, extraEnv);
  assertNoSecrets(ctx, result.out);
  return result;
}

export function opCalls(ctx: Ctx): string[][] {
  const file = path.join(ctx.state, "op-args.log");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as string[]);
}
export const itemCalls = (ctx: Ctx, sub: string, item: string) =>
  opCalls(ctx).filter((a) => a[0] === "item" && a[1] === sub && a[2] === item);

export function events(ctx: Ctx): string[] {
  const file = path.join(ctx.state, "events.log");
  return fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
    : [];
}

export function storedOAuth(ctx: Ctx): Record<string, string> {
  const item = JSON.parse(
    fs.readFileSync(path.join(ctx.items, "oauthItem.json"), "utf8"),
  ) as {
    fields: { label: string; value: string }[];
  };
  return Object.fromEntries(item.fields.map((f) => [f.label, f.value]));
}

export async function startAgentDirectly(ctx: Ctx): Promise<number> {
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
export function processGroup(pid: number): number {
  if (process.platform === "darwin")
    return Number(
      spawnSync("ps", ["-p", String(pid), "-o", "pgid="], {
        encoding: "utf8",
      }).stdout.trim(),
    );
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[2]);
}

export async function waitForAgent(ctx: Ctx): Promise<void> {
  for (const deadline = Date.now() + 5_000; Date.now() < deadline;) {
    if ((await getToken("org", ctx.sock)).kind !== "stopped") return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("the restarted agent never listened");
}

export const FUTURE = "2099-01-01T00:00:00.000Z";
export const held = (token: string) => ({ token, expiresAt: FUTURE });

export const MARKER_EVENT = "ghk unlock org refreshed the org token";
// getToken's 500 ms default keeps a shell start from waiting on a stuck
// agent. Here eight tests start agents at once, and on a busy CI runner the
// answer can take longer, which read as "no-answer" instead of the state
// under test; the assertion is about the state, not the latency.
export const HANDED_OVER_TIMEOUT_MS = 5_000;
export const handedOver = async (ctx: Ctx) => ({
  org: await getToken("org", ctx.sock, HANDED_OVER_TIMEOUT_MS),
  pat: await getToken(
    "pat",
    path.join(ctx.env.XDG_RUNTIME_DIR, "gh-auth/pat.sock"),
    HANDED_OVER_TIMEOUT_MS,
  ),
});

export async function directUnlock(
  ctx: Ctx,
  extraEnv: Record<string, string>,
): Promise<Result> {
  const env = { ...ctx.env, ...extraEnv };
  const read = (name: string) =>
    fs.readFileSync(path.join(ctx.state, name), "utf8").trim();
  const restart = () => {
    fs.appendFileSync(
      path.join(ctx.state, "events.log"),
      "restart gh-org-agent.service\n",
    );
    ctx.startDirect();
    return { status: 0 };
  };
  return callMain(() => unlockMain(ctx.options.servicePlatform ?? "linux"), {
    env,
    run(
      file: string,
      args: string[],
      options: { input?: string; env?: NodeJS.ProcessEnv },
    ) {
      if (file === "sh" && args[1] === "ulimit -Sc && ulimit -Hc")
        return { status: 0, stdout: "0\n0\n" };
      if (file === "sh" && args[1] === 'cat | "$0" "$@"')
        return runFakeBun(FAKE_OP, args.slice(3), options.env ?? env, options);
      if (file === "op" || file === "op.exe") {
        if (!fs.existsSync(path.join(ctx.root, "bin", file)))
          return { status: 1 };
        // Darwin cap tests deliberately install a smaller shell fake, with
        // identical read behavior and without an argument log.
        if (ctx.options.servicePlatform === "darwin") {
          if (args[0] === "account")
            return { status: 0, stdout: FAKE_ACCOUNTS };
          if (args[0] !== "item") return { status: 0 };
          return {
            status: 0,
            stdout: fs.readFileSync(
              path.join(ctx.items, `${args[2]}.json`),
              "utf8",
            ),
          };
        }
        return runFakeBun(FAKE_OP, args, options.env ?? env, options);
      }
      if (file === "systemctl") {
        if (args[1] === "restart") return restart();
        assert.equal(args[1], "show");
        if (args.includes("--timestamp=unix")) {
          if (fs.existsSync(path.join(ctx.state, "stop-time-fail")))
            return { status: 1 };
          return {
            status: 0,
            stdout: `ActiveEnterTimestamp=@${read("active-enter")}\nRuntimeMaxUSec=${read("cap")}\n`,
          };
        }
        return {
          status: 0,
          stdout: `RuntimeMaxUSec=${read("cap")}\nNeedDaemonReload=${read("reload")}\n`,
        };
      }
      if (file === "launchctl") {
        fs.appendFileSync(
          path.join(ctx.state, "launchctl.log"),
          `${args.join(" ")}\n`,
        );
        const failure = ctx.options.launchdFailure;
        if (args[0] === "kickstart")
          return { status: failure === "restart" ? 1 : 0 };
        assert.equal(args[0], "print");
        if (failure === "print") return { status: 1 };
        return {
          status: 0,
          stdout: launchdJob(env.HOME, "org", failure),
        };
      }
      throw new Error(`unexpected command: ${file} ${args.join(" ")}`);
    },
  });
}

export { getToken, loadToken, writeMarker };
