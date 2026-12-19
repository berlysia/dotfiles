// 1Password access, the refresh-pending marker, and `keys gh login-org` run as a
// process against a fake `op` and a local fake GitHub.
import { terminal } from "./terminal-fixture.mjs";
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  CHOICE_HANDOFF_VARIABLE,
  chooseOp,
  chooseOpCommand,
  clientSshConnection,
  fieldValue,
  inHerdrPane,
  parseExpiry,
  opNotice,
  opSignInHint,
  readChoiceHandoff,
  resolveOpCommand,
  resolveWslInterop,
  sshFromThisWindows,
  linuxOpRuns,
  MAX_PASSPHRASE_BYTES,
  normalizePassphrase,
  OnePassword,
  writeChoiceHandoff,
} from "../home/dot_local/share/gh-auth/lib/onepassword.ts";
import { coreLimitIsZero } from "../home/dot_local/share/gh-auth/lib/core-limit.ts";
import {
  clearMarker,
  markerLine,
  readMarker,
  writeMarker,
} from "../home/dot_local/share/gh-auth/lib/pending-marker.ts";
import { GH_OAUTH_CLIENT_SECRET } from "../home/dot_local/share/gh-auth/lib/oauth.ts";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";

const repo = path.join(import.meta.dirname, "..");
const shareSrc = path.join(repo, "home/dot_local/share/gh-auth");
const wrapper = path.join(repo, "home/dot_local/share/gh-auth/keys-gh.sh");
const bunPath = spawnSync("sh", ["-c", "command -v bun"], {
  encoding: "utf8",
}).stdout.trim();

const hasTools = ["script", "perl"].every(
  (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0,
);
const opts = { skip: !hasTools && "needs script and perl" };

const ACCESS = "gho_fake_access_value_123";
const REFRESH = "ghr_fake_refresh_value_456";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
function tempRoot(prefix: string): string {
  const root = fs.realpathSync(
    fs.mkdtempSync(
      path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), prefix),
    ),
  );
  roots.push(root);
  return root;
}

test("SSH or a missing op.exe picks the Linux op; otherwise op.exe", () => {
  assert.equal(
    chooseOpCommand({ SSH_CONNECTION: "1 2 3 4" }, () => true),
    "op",
  );
  assert.equal(
    chooseOpCommand({}, () => false),
    "op",
  );
  assert.equal(
    chooseOpCommand({}, () => true),
    "op.exe",
  );
});

test("SSH from this PC's Windows under WSL still tries op.exe", () => {
  const wsl = { wsl: true, addresses: ["127.0.0.1", "::1", "192.168.1.20"] };
  const ssh = (client: string) => ({
    SSH_CONNECTION: `${client} 50000 192.168.1.20 22`,
  });
  for (const client of [
    "127.0.0.1",
    "::1",
    "192.168.1.20",
    "::ffff:192.168.1.20",
  ]) {
    assert.equal(sshFromThisWindows(ssh(client), wsl), true, client);
    assert.equal(
      chooseOpCommand(
        ssh(client),
        () => true,
        () => wsl,
      ),
      "op.exe",
      client,
    );
    // op.exe that does not start falls back to op, as without SSH.
    assert.equal(
      chooseOpCommand(
        ssh(client),
        () => false,
        () => wsl,
      ),
      "op",
    );
  }
  // Another machine, the NAT gateway, and a host that is not WSL keep op,
  // and op.exe is never started for them.
  const never = () => {
    throw new Error("op.exe must not be probed");
  };
  for (const [env, view] of [
    [ssh("192.168.1.99"), wsl],
    [ssh("172.20.0.1"), wsl],
    [ssh("127.0.0.1"), { wsl: false, addresses: ["127.0.0.1"] }],
  ] as const) {
    assert.equal(
      chooseOpCommand(env, never, () => view),
      "op",
    );
  }
  assert.equal(sshFromThisWindows({}, wsl), false);
});

test("in a Herdr pane the attached client's SSH_CONNECTION decides", () => {
  const remote = "203.0.113.5 50000 10.0.0.2 22";
  const asked: string[] = [];
  const herdr = (value: string | null) => (env: NodeJS.ProcessEnv) => {
    asked.push(env.HERDR_ENV ?? "");
    return value;
  };
  const noView = () => ({ wsl: false, addresses: [] });
  // A local client: op.exe though the pane kept the server's SSH_CONNECTION.
  assert.equal(
    chooseOpCommand(
      { HERDR_ENV: "1", SSH_CONNECTION: remote },
      () => true,
      noView,
      herdr(""),
    ),
    "op.exe",
  );
  // A client over SSH: op though the pane has none.
  assert.equal(
    chooseOpCommand({ HERDR_ENV: "1" }, () => true, noView, herdr(remote)),
    "op",
  );
  // A client from this PC's Windows keeps the op.exe rule.
  const wsl = { wsl: true, addresses: ["192.168.1.20"] };
  assert.equal(
    chooseOpCommand(
      { HERDR_ENV: "1" },
      () => true,
      () => wsl,
      herdr("192.168.1.20 50000 192.168.1.20 22"),
    ),
    "op.exe",
  );
  // Undecided: the pane's own value stays.
  assert.equal(
    clientSshConnection(
      { HERDR_ENV: "1", SSH_CONNECTION: remote },
      herdr(null),
    ),
    remote,
  );
  assert.deepEqual(asked, ["1", "1", "1", "1"]);
  // Outside Herdr the client is never asked.
  const never = () => {
    throw new Error("herdr-client-ssh must not run");
  };
  assert.equal(clientSshConnection({ SSH_CONNECTION: remote }, never), remote);
  assert.equal(clientSshConnection({ HERDR_ENV: "0" }, never), "");
});

test("the choice carries its reason, and the notice names the CLI and the reason", () => {
  const remote = "203.0.113.5 50000 10.0.0.2 22";
  const noView = () => ({ wsl: false, addresses: [] });
  const wsl = () => ({ wsl: true, addresses: ["192.168.1.20"] });
  const herdr = (value: string | null) => () => value;
  const cases: [
    NodeJS.ProcessEnv,
    boolean,
    () => any,
    string | null,
    string,
    string,
  ][] = [
    [{}, true, noView, null, "op.exe", "not over SSH"],
    [{}, false, noView, null, "op", "not over SSH, op.exe does not start"],
    [
      { SSH_CONNECTION: remote },
      true,
      noView,
      null,
      "op",
      "SSH from 203.0.113.5",
    ],
    [
      { SSH_CONNECTION: "192.168.1.20 1 192.168.1.20 22" },
      true,
      wsl,
      null,
      "op.exe",
      "SSH from this PC's Windows",
    ],
    [{ HERDR_ENV: "1" }, true, noView, "", "op.exe", "Herdr client on this PC"],
    [
      { HERDR_ENV: "1" },
      true,
      noView,
      remote,
      "op",
      "Herdr client over SSH from 203.0.113.5",
    ],
  ];
  for (const [env, exe, view, client, command, why] of cases) {
    assert.deepEqual(
      chooseOp(env, () => exe, view, herdr(client)),
      { command, why },
      why,
    );
  }
  assert.equal(
    opNotice("op.exe", "linux", undefined, "Herdr client on this PC"),
    "gh-auth: using op.exe (Herdr client on this PC): waiting for 1Password approval on Windows (Windows Hello); set GH_AUTH_OP=op to use the Linux op instead",
  );
  assert.equal(
    opNotice("op", "linux", undefined, "SSH from 203.0.113.5"),
    "gh-auth: using the Linux op (SSH from 203.0.113.5): 1Password master password in this terminal",
  );
  // An explicit choice names the variable.
  assert.deepEqual(
    resolveOpCommand(
      { GH_AUTH_OP: "op" },
      () => true,
      () => true,
    ),
    {
      ok: true,
      value: "op",
      why: "GH_AUTH_OP=op",
    },
  );
});

test("the marker holds three fields, mode 600 under a 700 directory", () => {
  const file = path.join(
    tempRoot("gh-auth-marker-"),
    "state/gh-auth/refresh-pending",
  );
  writeMarker(
    "refresh failed",
    "keys gh unlock org",
    file,
    new Date("2026-11-05T00:00:00Z"),
  );
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, "utf8"))), [
    "at",
    "event",
    "retryCommand",
  ]);
  const marker = readMarker(file);
  assert.ok(marker);
  assert.match(markerLine(marker), /run: keys gh unlock org$/);
  clearMarker(file);
  assert.equal(readMarker(file), null);
});

test("a marker written under an old command name is read under the new one", () => {
  const file = path.join(
    tempRoot("gh-auth-marker-"),
    "state/gh-auth/refresh-pending",
  );
  for (const [old, current] of [
    ["gh-auth-login-org", "keys gh login-org"],
    ["gh-unlock-org", "keys gh unlock org"],
    ["ghtkn-unlock", "keys gh unlock mine"],
  ]) {
    writeMarker("refresh failed", old, file);
    const marker = readMarker(file);
    assert.ok(marker);
    assert.equal(marker.retryCommand, current);
    assert.match(markerLine(marker), new RegExp(`run: ${current}$`));
  }
});

test("the core limit check reads both soft and hard", () => {
  const line = (soft: string, hard: string) =>
    `Max cpu time   unlimited  unlimited  seconds\nMax core file size        ${soft}                    ${hard}                    bytes\n`;
  assert.equal(coreLimitIsZero(line("0", "0")), true);
  assert.equal(coreLimitIsZero(line("0", "unlimited")), false);
  assert.equal(coreLimitIsZero(line("unlimited", "unlimited")), false);
  assert.equal(coreLimitIsZero(""), false);
});

// A fake `op` that keeps items as JSON files and logs argv and stdin.
const FAKE_OP = `#!/usr/bin/env bun
const fs = require("node:fs");
const path = require("node:path");
const state = process.env.FAKE_STATE;
const args = process.argv.slice(2);
fs.appendFileSync(path.join(state, "op-args.log"), JSON.stringify(args) + "\\n");
const writes = args[0] === "item" && (args[1] === "create" || args[1] === "edit");
// The real op (2.41) reads a piped template only when stdin is a FIFO; a
// socket or memfd stdin (what Node's and Bun's spawnSync give) is ignored, and
// edit then saves the item unchanged.
const stdin = writes && fs.fstatSync(0).isFIFO() ? fs.readFileSync(0, "utf8") : "";
if (stdin) fs.appendFileSync(path.join(state, "op-stdin.log"), stdin + "\\n");
if (writes && args[1] === "create" && !stdin) {
  process.stderr.write("[ERROR] provide the item category with '--category' flag\\n");
  process.exit(1);
}
if (writes && args[1] === "edit" && !stdin) {
  const file = path.join(state, "items", args[2] + ".json");
  process.stdout.write(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "{}");
  process.exit(0);
}
const items = path.join(state, "items");
fs.mkdirSync(items, { recursive: true });
const failOn = process.env.FAKE_OP_FAIL ?? "";
const out = (s) => process.stdout.write(s);
if (args[0] === "--version") process.exit(0);
if (args[0] === "account" && args[1] === "list") {
  const file = path.join(state, "accounts.json");
  out(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : '[{"url":"tskaigi.1password.com"},{"url":"my.1password.com"}]');
  process.exit(process.env.FAKE_ACCOUNT_FAIL ? 1 : 0);
}
if (args[0] === "whoami") {
  if (!process.env.FAKE_SIGNIN) process.exit(0);
  // strict: only the session signin printed counts as signed in.
  if (process.env.FAKE_SIGNIN === "strict") process.exit(process.env.OP_SESSION_x === "y" ? 0 : 1);
  process.exit(process.env.FAKE_SIGNIN !== "failed" && fs.existsSync(path.join(state, "signed-in")) ? 0 : 1);
}
if (args[0] === "signin") {
  fs.writeFileSync(path.join(state, "signed-in"), "");
  if (process.env.FAKE_SIGNIN === "session" || process.env.FAKE_SIGNIN === "strict") out('export OP_SESSION_x="y"');
  process.exit(0);
}
if (process.env.OP_SESSION_x) fs.writeFileSync(path.join(state, "session-env"), process.env.OP_SESSION_x);
if (args[0] === "item" && failOn === args[1]) {
  process.stderr.write("[ERROR] fake failure\\n");
  process.exit(1);
}
if (args[0] === "item" && args[1] === "create") {
  const item = { id: "item" + Date.now(), ...JSON.parse(stdin) };
  fs.writeFileSync(path.join(items, item.id + ".json"), JSON.stringify(item));
  out(JSON.stringify(item));
  process.exit(0);
}
if (args[0] === "item" && args[1] === "get") {
  const file = path.join(items, args[2] + ".json");
  if (!fs.existsSync(file)) {
    process.stderr.write('[ERROR] "' + args[2] + "\\" isn't an item\\n");
    process.exit(1);
  }
  const item = JSON.parse(fs.readFileSync(file, "utf8"));
  if (process.env.FAKE_OP_TAMPER && fs.existsSync(path.join(state, "edited"))) {
    item.fields[0].value = "something-else";
  }
  out(JSON.stringify(item));
  process.exit(0);
}
if (args[0] === "item" && args[1] === "edit") {
  fs.writeFileSync(path.join(items, args[2] + ".json"), stdin);
  fs.writeFileSync(path.join(state, "edited"), "");
  out(stdin);
  process.exit(0);
}
process.exit(64);
`;

async function fakeGithub(): Promise<{ base: string; close: () => void }> {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify(
          req.url === "/login/device/code"
            ? {
                device_code: "dc",
                user_code: "ABCD-EFGH",
                verification_uri: "https://github.com/login/device",
                interval: 0,
                expires_in: 60,
              }
            : {
                access_token: ACCESS,
                refresh_token: REFRESH,
                expires_in: 28800,
                refresh_token_expires_in: 15638400,
              },
        ),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${port}`, close: () => server.close() };
}

function setup(orgOauthItem = "") {
  const root = tempRoot("gh-auth-login-");
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const state = path.join(root, "state");
  const run = path.join(root, "run");
  fs.mkdirSync(path.join(home, ".local/share"), { recursive: true });
  fs.symlinkSync(shareSrc, path.join(home, ".local/share/gh-auth"));
  for (const dir of [bin, state, run]) fs.mkdirSync(dir, { mode: 0o700 });
  writeFakeBin(path.join(bin, "op"), FAKE_OP, {
    warmupPath: path.dirname(bunPath),
  });
  const config = JSON.parse(
    fs.readFileSync(
      path.join(repo, "home/dot_config/gh-auth/config.json"),
      "utf8",
    ),
  );
  config.onePassword = { vault: "vault1", orgOauthItem, defaultPatItem: "" };
  fs.mkdirSync(path.join(home, ".config/gh-auth"), { recursive: true });
  fs.writeFileSync(path.join(home, ".config/gh-auth/launchd-domain"), "gui\n");
  fs.writeFileSync(
    path.join(home, ".config/gh-auth/config.json"),
    JSON.stringify(config),
  );
  const env: Record<string, string> = {
    PATH: `${bin}:${path.dirname(bunPath)}:/usr/bin:/bin`,
    HOME: home,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_STATE_HOME: path.join(root, "xdg-state"),
    XDG_RUNTIME_DIR: run,
    FAKE_STATE: state,
  };
  const marker = path.join(root, "xdg-state/gh-auth/refresh-pending");
  return { root, state, env, marker };
}

function runLogin(
  ctx: ReturnType<typeof setup>,
  extraEnv: Record<string, string>,
): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(...terminal(`exec bash ${wrapper} login-org`), {
      env: { ...ctx.env, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("exit", (status) => resolve({ status, out }));
  });
}

function withOpEnv<T>(
  ctx: ReturnType<typeof setup>,
  extra: Record<string, string>,
  run: (op: OnePassword) => T,
): T {
  const saved = { ...process.env };
  try {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, ctx.env, extra);
    return run(new OnePassword("op"));
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

test("signin without a session succeeds when the second whoami succeeds", () => {
  const ctx = setup();
  withOpEnv(ctx, { FAKE_SIGNIN: "app" }, (op) => {
    assert.deepEqual(op.ensureSignedIn(), { ok: true, value: undefined });
  });
  const args = fs.readFileSync(path.join(ctx.state, "op-args.log"), "utf8");
  assert.deepEqual(
    args
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [
      ["account", "list", "--format", "json"],
      ["whoami", "--account", "my.1password.com"],
      ["signin", "--account", "my.1password.com"],
      ["whoami", "--account", "my.1password.com"],
    ],
  );
});

test("signin without a session fails when the second whoami fails", () => {
  withOpEnv(setup(), { FAKE_SIGNIN: "failed" }, (op) => {
    assert.deepEqual(op.ensureSignedIn(), {
      ok: false,
      reason: "op signin printed no session",
    });
  });
});

test("Linux signin exports stay in the environment of later op calls", () => {
  const ctx = setup();
  withOpEnv(ctx, { FAKE_SIGNIN: "session" }, (op) => {
    assert.equal(op.ensureSignedIn().ok, true);
    op.getItem("vault1", "missing");
  });
  assert.equal(
    fs.readFileSync(path.join(ctx.state, "session-env"), "utf8"),
    "y",
  );
  assert.equal(opCalls(ctx).filter((args) => args[0] === "whoami").length, 1);
});

test("a session handed over by keys spares later processes the signin", () => {
  const ctx = setup();
  const file = path.join(ctx.root, "run", "session");
  const extra = { FAKE_SIGNIN: "strict", KEYS_OP_SESSION_FILE: file };
  withOpEnv(ctx, extra, (op) => assert.equal(op.ensureSignedIn().ok, true));
  assert.equal(fs.readFileSync(file, "utf8"), "OP_SESSION_x=y\n");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // A second process (a new OnePassword) starts from the file.
  withOpEnv(ctx, extra, (op) => {
    assert.equal(op.ensureSignedIn().ok, true);
    op.getItem("vault1", "missing");
  });
  const calls = opCalls(ctx).map((args) => args[0]);
  assert.equal(calls.filter((c) => c === "signin").length, 1);
  assert.equal(
    fs.readFileSync(path.join(ctx.state, "session-env"), "utf8"),
    "y",
  );
});

test("a handed session op no longer accepts is replaced by a new signin", () => {
  const ctx = setup();
  const file = path.join(ctx.root, "run", "session");
  fs.writeFileSync(file, "OP_SESSION_x=stale\n", { mode: 0o600 });
  withOpEnv(ctx, { FAKE_SIGNIN: "strict", KEYS_OP_SESSION_FILE: file }, (op) =>
    assert.equal(op.ensureSignedIn().ok, true),
  );
  assert.equal(fs.readFileSync(file, "utf8"), "OP_SESSION_x=y\n");
  assert.equal(opCalls(ctx).filter((args) => args[0] === "signin").length, 1);
});

test("a handoff file that does not hold one OP_SESSION_ line is not used", () => {
  for (const text of [
    "OP_SERVICE_ACCOUNT_TOKEN=y\n",
    "OP_SESSION_x=y\nOP_SESSION_z=w\n",
    "OP_SESSION_x=y z\n",
    "",
  ]) {
    const ctx = setup();
    const file = path.join(ctx.root, "run", "session");
    fs.writeFileSync(file, text, { mode: 0o600 });
    withOpEnv(
      ctx,
      { FAKE_SIGNIN: "strict", KEYS_OP_SESSION_FILE: file },
      (op) => assert.equal(op.ensureSignedIn().ok, true),
    );
    assert.equal(
      opCalls(ctx).filter((args) => args[0] === "signin").length,
      1,
      JSON.stringify(text),
    );
  }
});

test("op availability is checked without an account flag", () => {
  const ctx = setup();
  withOpEnv(ctx, {}, () => assert.equal(linuxOpRuns(), true));
  assert.deepEqual(opCalls(ctx), [["--version"]]);
});

function opCalls(ctx: { state: string }): string[][] {
  return fs
    .readFileSync(path.join(ctx.state, "op-args.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

for (const [name, settings, accounts, selected] of [
  ["prefers the personal URL", undefined, undefined, "my.1password.com"],
  [
    "honors an explicit URL",
    { onePasswordAccount: "tskaigi.1password.com" },
    undefined,
    "tskaigi.1password.com",
  ],
  [
    "uses the single account",
    undefined,
    [{ url: "example.1password.com" }],
    "example.1password.com",
  ],
  [
    "treats an empty setting as unspecified",
    { onePasswordAccount: "" },
    undefined,
    "my.1password.com",
  ],
  ["ignores unconfigured orgs", { orgs: null }, undefined, "my.1password.com"],
] as const) {
  test(`account selection ${name}`, () => {
    const ctx = setup();
    if (settings)
      fs.writeFileSync(
        path.join(ctx.env.HOME, ".config/gh-auth/orgs.json"),
        JSON.stringify(settings),
      );
    if (accounts)
      fs.writeFileSync(
        path.join(ctx.state, "accounts.json"),
        JSON.stringify(accounts),
      );
    withOpEnv(ctx, {}, (op) => {
      assert.equal(op.ensureSignedIn().ok, true);
      op.getItem("vault1", "missing");
    });
    const calls = opCalls(ctx);
    assert.deepEqual(
      calls
        .filter((args) => args[0] !== "account")
        .map((args) => args.slice(-2)),
      [
        ["--account", selected],
        ["--account", selected],
      ],
    );
    assert.equal(
      calls.filter((args) => args[0] === "account").length,
      settings &&
        "onePasswordAccount" in settings &&
        settings.onePasswordAccount
        ? 0
        : 1,
    );
  });
}

for (const [name, raw, extra] of [
  ["ambiguous", '[{"url":"a.1password.com"},{"url":"b.1password.com"}]', {}],
  ["empty", "[]", {}],
  ["malformed JSON", "private-account-data-not-json", {}],
  ["wrong shape", '{"private-account-data":"x"}', {}],
  ["invalid entry", '[{"private-account-data":"x"}]', {}],
  ["failed command", "private-account-data", { FAKE_ACCOUNT_FAIL: "1" }],
] as const) {
  test(`account selection stops on ${name} without echoing the list`, () => {
    const ctx = setup();
    fs.writeFileSync(path.join(ctx.state, "accounts.json"), raw);
    const reason = withOpEnv(ctx, extra, (op) =>
      failReason(op.ensureSignedIn()),
    );
    assert.ok(
      reason.includes(path.join(ctx.env.HOME, ".config/gh-auth/orgs.json")),
    );
    assert.ok(reason.includes('"onePasswordAccount": "<URL>"'));
    assert.ok(!reason.includes("private-account-data"));
    assert.deepEqual(opCalls(ctx), [["account", "list", "--format", "json"]]);
  });
}

for (const raw of ['{"onePasswordAccount":3}', "not json"]) {
  test(`bad account configuration stops before querying op: ${raw}`, () => {
    const ctx = setup();
    const file = path.join(ctx.env.HOME, ".config/gh-auth/orgs.json");
    fs.writeFileSync(file, raw);
    const reason = withOpEnv(ctx, {}, (op) => failReason(op.ensureSignedIn()));
    assert.ok(reason.includes(file));
    assert.equal(fs.existsSync(path.join(ctx.state, "op-args.log")), false);
  });
}

test("an unreadable account file never falls back to a default", () => {
  const ctx = setup();
  const file = path.join(ctx.env.HOME, ".config/gh-auth/orgs.json");
  fs.writeFileSync(file, '{"onePasswordAccount":"tskaigi.1password.com"}');
  fs.chmodSync(file, 0);
  try {
    const reason = withOpEnv(ctx, {}, (op) => failReason(op.ensureSignedIn()));
    assert.ok(reason.includes(file));
    assert.match(reason, /EACCES/);
    assert.equal(fs.existsSync(path.join(ctx.state, "op-args.log")), false);
  } finally {
    fs.chmodSync(file, 0o600);
  }
});

test("op.exe skips account configuration and never adds --account", () => {
  const ctx = setup();
  writeFakeBin(path.join(ctx.root, "bin/op.exe"), FAKE_OP, {
    warmupPath: path.dirname(bunPath),
  });
  fs.writeFileSync(
    path.join(ctx.env.HOME, ".config/gh-auth/orgs.json"),
    "invalid json",
  );
  withOpEnv(ctx, {}, () => {
    const op = new OnePassword("op.exe");
    assert.equal(op.ensureSignedIn().ok, true);
    op.getItem("vault1", "missing");
  });
  assert.deepEqual(opCalls(ctx), [
    ["item", "get", "missing", "--vault", "vault1", "--format", "json"],
  ]);
});

for (const [command, exit] of [
  ["unlock org", 10],
  ["login-org", 7],
] as const) {
  test(
    `${command} stops with account guidance before reading or creating items`,
    opts,
    () => {
      const ctx = setup("oauth-item");
      fs.writeFileSync(
        path.join(ctx.state, "accounts.json"),
        '[{"url":"a.1password.com"},{"url":"b.1password.com"}]',
      );
      const r = spawnSync(...terminal(`exec bash ${wrapper} ${command}`), {
        env: ctx.env,
        encoding: "utf8",
        timeout: command === "unlock org" ? 5_000 : 1000,
      });
      const out = `${r.stdout}${r.stderr}`;
      assert.equal(r.status, exit, out);
      assert.ok(
        out.includes(path.join(ctx.env.HOME, ".config/gh-auth/orgs.json")),
      );
      assert.ok(out.includes('"onePasswordAccount": "<URL>"'));
      assert.deepEqual(opCalls(ctx), [["account", "list", "--format", "json"]]);
      assert.equal(fs.existsSync(ctx.marker), false);
    },
  );
}

test(
  "keys gh unlock mine keeps the account guidance for manual unlock and the PAT",
  opts,
  () => {
    const ctx = setup();
    const bin = path.join(ctx.root, "bin");
    const configFile = path.join(ctx.env.HOME, ".config/gh-auth/config.json");
    const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
    config.onePassword.ghtknPassphraseItem = "passphrase";
    config.onePassword.defaultPatItem = "pat";
    fs.writeFileSync(configFile, JSON.stringify(config));
    fs.writeFileSync(
      path.join(ctx.state, "accounts.json"),
      '[{"url":"a.1password.com"},{"url":"b.1password.com"}]',
    );
    ctx.env.GHTKN_AGENT_KEY = path.join(ctx.root, "key");
    fs.writeFileSync(ctx.env.GHTKN_AGENT_KEY, "fake-key");
    const fakeServices = `#!/bin/sh
case "\${0##*/}:$1:$2" in
  ghtkn:info:) echo '{"agent":{"running":true,"locked":true}}' ;;
  ghtkn:agent:unlock) echo manual > "$FAKE_STATE/manual" ;;
  ghtkn:exec:-e|systemctl:--user:restart|launchctl:kickstart:*) exit 0 ;;
  systemctl:--user:show) printf 'RuntimeMaxUSec=7h 30min\nNeedDaemonReload=no\n' ;;
  launchctl:print:*) printf 'job = {\nprogram = %s/.local/share/mise/shims/bun\narguments = {\n%s/.local/share/mise/shims/bun\n%s/.local/share/gh-auth/lifetime.ts\nghtkn\n}\n}\n' "$HOME" "$HOME" "$HOME" ;;
  *) exit 64 ;;
esac
`;
    for (const name of ["ghtkn", "systemctl", "launchctl"])
      writeFakeBin(path.join(bin, name), fakeServices);
    const r = spawnSync(...terminal(`exec bash ${wrapper} unlock mine`), {
      env: ctx.env,
      encoding: "utf8",
      timeout: 1000,
    });
    const out = `${r.stdout}${r.stderr}`;
    assert.equal(r.status, 0, out);
    assert.equal(
      fs.readFileSync(path.join(ctx.state, "manual"), "utf8").trim(),
      "manual",
    );
    const guidance = out
      .split(/\r?\n/)
      .filter((line) => line.includes('"onePasswordAccount": "<URL>"'));
    assert.equal(guidance.length, 2, out);
    for (const line of guidance)
      assert.ok(
        line.includes(path.join(ctx.env.HOME, ".config/gh-auth/orgs.json")),
      );
    assert.match(guidance[0], /type the passphrase/);
    assert.match(guidance[1], /pat agent was not loaded/);
    assert.deepEqual(opCalls(ctx), [["account", "list", "--format", "json"]]);
  },
);

// Every place but the fakes' own argv/stdin records must be free of values.
function assertNoSecrets(ctx: ReturnType<typeof setup>, out: string) {
  const places = [out];
  if (fs.existsSync(ctx.marker))
    places.push(fs.readFileSync(ctx.marker, "utf8"));
  const argsLog = path.join(ctx.state, "op-args.log");
  if (fs.existsSync(argsLog)) places.push(fs.readFileSync(argsLog, "utf8"));
  for (const text of places) {
    for (const value of [ACCESS, REFRESH, GH_OAUTH_CLIENT_SECRET]) {
      assert.ok(!text.includes(value), "a token or the secret leaked");
    }
  }
}

test(
  "login-org creates the item, reads it back and leaves no marker",
  opts,
  async () => {
    const gh = await fakeGithub();
    try {
      const ctx = setup();
      const r = await runLogin(ctx, { GH_AUTH_GITHUB_BASE_URL: gh.base });
      assert.equal(r.status, 0, r.out);
      assert.ok(!fs.existsSync(ctx.marker));
      assert.match(r.out, /Set onePassword\.orgOauthItem to item\d+/);
      const stdinLog = fs.readFileSync(
        path.join(ctx.state, "op-stdin.log"),
        "utf8",
      );
      assert.ok(stdinLog.includes(REFRESH), "values go to op on stdin");
      const calls = opCalls(ctx);
      assert.deepEqual(calls[0], ["account", "list", "--format", "json"]);
      for (const args of calls.slice(1))
        assert.deepEqual(args.slice(-2), ["--account", "my.1password.com"]);
      assertNoSecrets(ctx, r.out);
    } finally {
      gh.close();
    }
  },
);

test(
  "a failed write leaves the marker pointing at login-org",
  opts,
  async () => {
    const gh = await fakeGithub();
    try {
      const ctx = setup();
      const r = await runLogin(ctx, {
        GH_AUTH_GITHUB_BASE_URL: gh.base,
        FAKE_OP_FAIL: "create",
      });
      assert.equal(r.status, 7, r.out);
      const marker = JSON.parse(fs.readFileSync(ctx.marker, "utf8"));
      assert.equal(marker.retryCommand, "keys gh login-org");
      assertNoSecrets(ctx, r.out);
    } finally {
      gh.close();
    }
  },
);

test("a read-back that differs fails and keeps the marker", opts, async () => {
  const gh = await fakeGithub();
  try {
    const ctx = setup();
    fs.mkdirSync(path.join(ctx.state, "items"), { recursive: true });
    fs.writeFileSync(
      path.join(ctx.state, "items/itemX.json"),
      JSON.stringify({ id: "itemX", fields: [] }),
    );
    const config = path.join(ctx.env.HOME, ".config/gh-auth/config.json");
    const c = JSON.parse(fs.readFileSync(config, "utf8"));
    c.onePassword.orgOauthItem = "itemX";
    fs.writeFileSync(config, JSON.stringify(c));
    const r = await runLogin(ctx, {
      GH_AUTH_GITHUB_BASE_URL: gh.base,
      FAKE_OP_TAMPER: "1",
    });
    assert.equal(r.status, 7, r.out);
    assert.match(r.out, /does not hold the new token pair/);
    assert.ok(
      opCalls(ctx).some((args) => args[0] === "item" && args[1] === "edit"),
    );
    for (const args of opCalls(ctx).filter((args) => args[0] === "item")) {
      assert.deepEqual(args.slice(-2), ["--account", "my.1password.com"]);
    }
    assert.ok(fs.existsSync(ctx.marker));
    assertNoSecrets(ctx, r.out);
  } finally {
    gh.close();
  }
});

test("an AI caller is refused with 5", opts, async () => {
  const ctx = setup();
  const r = await runLogin(ctx, { CLAUDECODE: "1" });
  assert.equal(r.status, 5, r.out);
});

test(
  "login-org started without the wrapper's ulimit refuses with 6",
  opts,
  () => {
    const ctx = setup();
    const r = spawnSync(
      ...terminal(
        `ulimit -c unlimited 2>/dev/null || ulimit -c 1; exec ${bunPath} run ${path.join(shareSrc, "login-org.ts")}`,
      ),
      { env: ctx.env, encoding: "utf8" },
    );
    assert.equal(r.status, 6, `${r.stdout}${r.stderr}`);
  },
);

// readPassphrase / normalizePassphrase: the ghtkn passphrase item.

function failReason(result: { ok: boolean; reason?: string }): string {
  assert.equal(result.ok, false);
  return result.reason ?? "";
}

test("normalizePassphrase strips one line end and keeps other spaces", () => {
  const cases: [string, string][] = [
    ["pass word\r\n", "pass word"],
    ["pass word\n", "pass word"],
    ["  pw  ", "  pw  "],
    ["  pw  \n", "  pw  "],
    ["日本語のパスフレーズ", "日本語のパスフレーズ"],
  ];
  for (const [raw, want] of cases) {
    const r = normalizePassphrase(raw);
    assert.ok(r.ok, JSON.stringify(raw));
    assert.equal(r.value, want);
  }
});

test("normalizePassphrase rejects empty, control chars and line breaks", () => {
  const bad = [
    "",
    "\n",
    "\r\n",
    "a\nb",
    "a\r\nb",
    "a\n\n",
    "a\x03b",
    "a\x00b",
    "a\tb",
    "a\x1bb",
    "a\x7fb",
    "\r",
  ];
  for (const raw of bad) {
    const reason = failReason(normalizePassphrase(raw));
    assert.notEqual(reason, "");
    // Letters of the value must not be echoed into the reason.
    assert.ok(!reason.includes("a\x03b"), "value leaked into reason");
  }
});

test("normalizePassphrase caps at 1024 UTF-8 bytes, not characters", () => {
  assert.equal(MAX_PASSPHRASE_BYTES, 1024);
  assert.ok(normalizePassphrase("x".repeat(1024)).ok);
  assert.equal(normalizePassphrase("x".repeat(1025)).ok, false);
  // 3-byte characters: 341 * 3 = 1023, plus one ASCII byte = 1024.
  const edge = `${"あ".repeat(341)}x`;
  assert.equal(Buffer.byteLength(edge), 1024);
  assert.ok(normalizePassphrase(edge).ok);
  // 342 * 3 = 1026 bytes but only 342 characters: still too long.
  const over = "あ".repeat(342);
  assert.equal(over.length, 342);
  assert.equal(normalizePassphrase(over).ok, false);
  // The line end does not count toward the cap.
  assert.ok(normalizePassphrase(`${"x".repeat(1024)}\r\n`).ok);
});

function passphraseFixture(fields: unknown) {
  const ctx = setup();
  const { state } = ctx;
  fs.mkdirSync(path.join(state, "items"), { recursive: true });
  fs.writeFileSync(
    path.join(state, "items/pp1.json"),
    JSON.stringify({ id: "pp1", fields }),
  );
  return ctx;
}

// OnePassword spawns `op` from process.env, so point PATH at the fake for the
// duration of one call.
function readWithFake(
  fixture: ReturnType<typeof setup>,
  vault = "vault1",
  item = "pp1",
) {
  return withOpEnv(fixture, {}, (op) => op.readPassphrase(vault, item));
}

test("readPassphrase reads the password field by id or by label", () => {
  const byId = readWithFake(
    passphraseFixture([
      { id: "username", value: "u" },
      { id: "password", value: "pass word\r\n" },
    ]),
  );
  assert.ok(byId.ok);
  assert.equal(byId.value, "pass word");
  const byLabel = readWithFake(
    passphraseFixture([{ id: "f1", label: "password", value: "  pw  " }]),
  );
  assert.ok(byLabel.ok);
  assert.equal(byLabel.value, "  pw  ");
});

test("readPassphrase asks op with item get --format json and no value in argv", () => {
  const secret = "s3cret-passphrase-value";
  const fixture = passphraseFixture([{ id: "password", value: secret }]);
  const r = readWithFake(fixture, "vault1", "pp1");
  assert.ok(r.ok);
  const argsLog = fs.readFileSync(
    path.join(fixture.state, "op-args.log"),
    "utf8",
  );
  assert.deepEqual(JSON.parse(argsLog.trim().split("\n")[0]), [
    "account",
    "list",
    "--format",
    "json",
  ]);
  assert.deepEqual(JSON.parse(argsLog.trim().split("\n")[1]), [
    "item",
    "get",
    "pp1",
    "--vault",
    "vault1",
    "--format",
    "json",
    "--account",
    "my.1password.com",
  ]);
  assert.ok(!argsLog.includes(secret));
});

test("readPassphrase fails with a reason when the field is missing or bad", () => {
  const cases: [string, unknown][] = [
    ["no password field", [{ id: "username", value: "u" }]],
    ["no fields at all", undefined],
    ["a non-string value", [{ id: "password", value: 12345 }]],
    ["an empty value", [{ id: "password", value: "" }]],
    ["a line break inside", [{ id: "password", value: "ab-secret\ncd" }]],
    ["a control char", [{ id: "password", value: "ab-secret\x03cd" }]],
    ["1025 bytes", [{ id: "password", value: "k".repeat(1025) }]],
  ];
  for (const [name, fields] of cases) {
    const reason = failReason(readWithFake(passphraseFixture(fields)));
    assert.notEqual(reason, "", name);
    assert.ok(!reason.includes("ab-secret"), `${name}: value in reason`);
    assert.ok(!reason.includes("kkkkkkkk"), `${name}: value in reason`);
  }
  const ok1024 = readWithFake(
    passphraseFixture([{ id: "password", value: `${"あ".repeat(341)}x` }]),
  );
  assert.ok(ok1024.ok);
});

test("readPassphrase on an unknown item fails without running anything else", () => {
  const fixture = passphraseFixture([{ id: "password", value: "x" }]);
  const reason = failReason(readWithFake(fixture, "vault1", "nope"));
  assert.match(reason, /item get/);
});

test("GH_AUTH_OP picks the tool and never falls back silently", () => {
  const yes = () => true;
  const no = () => false;
  assert.deepEqual(resolveOpCommand({}, yes, yes), {
    ok: true,
    value: "op.exe",
    why: "not over SSH",
  });
  assert.deepEqual(resolveOpCommand({ GH_AUTH_OP: "op" }, yes, yes), {
    ok: true,
    value: "op",
    why: "GH_AUTH_OP=op",
  });
  assert.deepEqual(resolveOpCommand({ GH_AUTH_OP: "op.exe" }, yes, no), {
    ok: true,
    value: "op.exe",
    why: "GH_AUTH_OP=op.exe",
  });
  assert.equal(resolveOpCommand({ GH_AUTH_OP: "op" }, yes, no).ok, false);
  assert.equal(resolveOpCommand({ GH_AUTH_OP: "op.exe" }, no, yes).ok, false);
  assert.equal(
    resolveOpCommand({ GH_AUTH_OP: "1password" }, yes, yes).ok,
    false,
  );
  // Unset or empty keeps the automatic choice, SSH included.
  assert.deepEqual(
    resolveOpCommand({ GH_AUTH_OP: "", SSH_CONNECTION: "1 2 3 4" }, yes, yes),
    {
      ok: true,
      value: "op",
      why: "SSH from 1",
    },
  );
});

test("an automatic op choice is handed off via KEYS_OP_CHOICE_FILE without re-probing", () => {
  const root = tempRoot("gh-auth-choice-handoff-");
  const file = path.join(root, "choice");
  let probes = 0;
  const first = resolveOpCommand({ [CHOICE_HANDOFF_VARIABLE]: file }, () => {
    probes++;
    return true;
  });
  assert.deepEqual(first, {
    ok: true,
    value: "op.exe",
    why: "not over SSH",
  });
  assert.equal(probes, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readChoiceHandoff(file), {
    command: "op.exe",
    why: "not over SSH",
  });

  // A later stage reuses the cached command and why without probing op.exe or
  // herdr-client-ssh, even if the environment would otherwise pick differently.
  const never = () => {
    throw new Error("op.exe must not be probed");
  };
  const second = resolveOpCommand(
    {
      [CHOICE_HANDOFF_VARIABLE]: file,
      HERDR_ENV: "1",
      SSH_CONNECTION: "203.0.113.5 50000 10.0.0.2 22",
    },
    never,
    never,
  );
  assert.deepEqual(second, {
    ok: true,
    value: "op.exe",
    why: "not over SSH",
  });

  // writeChoiceHandoff ignores invalid values and write failures.
  const invalidFile = path.join(root, "invalid");
  writeChoiceHandoff(invalidFile, {
    command: "bash" as "op",
    why: "not over SSH",
  });
  writeChoiceHandoff(invalidFile, { command: "op", why: "" });
  writeChoiceHandoff(invalidFile, { command: "op", why: "bad\nline" });
  writeChoiceHandoff(invalidFile, { command: "op", why: "bad\x1b[31m" });
  assert.equal(fs.existsSync(invalidFile), false);
  writeChoiceHandoff(path.join(root, "missing-dir", "choice"), {
    command: "op",
    why: "SSH from 203.0.113.5",
  });
});

test("explicit GH_AUTH_OP and SSHK_OP neither read nor overwrite KEYS_OP_CHOICE_FILE", () => {
  const root = tempRoot("gh-auth-choice-override-");
  const existing = path.join(root, "existing");
  writeChoiceHandoff(existing, {
    command: "op.exe",
    why: "Herdr client on this PC",
  });
  assert.deepEqual(
    resolveOpCommand(
      { GH_AUTH_OP: "op", [CHOICE_HANDOFF_VARIABLE]: existing },
      () => true,
      () => true,
    ),
    { ok: true, value: "op", why: "GH_AUTH_OP=op" },
  );
  assert.deepEqual(readChoiceHandoff(existing), {
    command: "op.exe",
    why: "Herdr client on this PC",
  });

  const absent = path.join(root, "absent");
  assert.deepEqual(
    resolveOpCommand(
      { SSHK_OP: "op", [CHOICE_HANDOFF_VARIABLE]: absent },
      () => true,
      () => true,
      "SSHK_OP",
    ),
    { ok: true, value: "op", why: "SSHK_OP=op" },
  );
  assert.equal(fs.existsSync(absent), false);
});

test("a corrupt or invalid KEYS_OP_CHOICE_FILE is ignored and overwritten", () => {
  const badContents = [
    "",
    "bash\tnot over SSH\n",
    "op\t\n",
    "op\t   \n",
    "op\tline1\nline2\n",
    "op\tbad\x1b[31m\n",
    "op\tbad\twhy\n",
    "op\tbad\r\n",
    "not-a-choice",
  ];
  const never = () => {
    throw new Error("op.exe must not be probed");
  };
  for (const raw of badContents) {
    const file = path.join(tempRoot("gh-auth-choice-bad-"), "choice");
    fs.writeFileSync(file, raw, { mode: 0o600 });
    assert.equal(readChoiceHandoff(file), null, JSON.stringify(raw));
    const resolved = resolveOpCommand(
      {
        SSH_CONNECTION: "203.0.113.5 50000 10.0.0.2 22",
        [CHOICE_HANDOFF_VARIABLE]: file,
      },
      never,
    );
    assert.deepEqual(
      resolved,
      { ok: true, value: "op", why: "SSH from 203.0.113.5" },
      JSON.stringify(raw),
    );
    assert.deepEqual(readChoiceHandoff(file), {
      command: "op",
      why: "SSH from 203.0.113.5",
    });
  }
});

test("signIn !== default forces op and ignores KEYS_OP_CHOICE_FILE", () => {
  const root = tempRoot("gh-auth-choice-signin-");
  const existing = path.join(root, "existing");
  writeChoiceHandoff(existing, {
    command: "op.exe",
    why: "not over SSH",
  });
  const never = () => {
    throw new Error("op.exe must not be probed");
  };
  for (const signIn of ["app", "terminal"] as const) {
    assert.deepEqual(
      resolveOpCommand(
        { [CHOICE_HANDOFF_VARIABLE]: existing },
        never,
        () => true,
        "GH_AUTH_OP",
        signIn,
      ),
      { ok: true, value: "op" },
    );
    assert.deepEqual(readChoiceHandoff(existing), {
      command: "op.exe",
      why: "not over SSH",
    });

    const absent = path.join(root, `absent-${signIn}`);
    assert.deepEqual(
      resolveOpCommand(
        { [CHOICE_HANDOFF_VARIABLE]: absent },
        never,
        () => true,
        "GH_AUTH_OP",
        signIn,
      ),
      { ok: true, value: "op" },
    );
    assert.equal(fs.existsSync(absent), false);
  }
});

test("the notice says where the approval happens", () => {
  assert.match(opNotice("op.exe"), /Windows Hello/);
  assert.match(opNotice("op.exe"), /GH_AUTH_OP=op/);
  assert.match(opNotice("op", "linux"), /Linux op/);
});

test("macOS hints do not call op the Linux op", () => {
  assert.doesNotMatch(opNotice("op", "darwin"), /Linux/);
  assert.match(opNotice("op", "darwin"), /\bop\b/);
  assert.doesNotMatch(opSignInHint("op", "darwin"), /Linux/);
  assert.match(opSignInHint("op", "darwin"), /op signin/);
  assert.match(
    opSignInHint("op", "linux"),
    /sign in to the Linux op in this terminal \(op signin\)/,
  );
  assert.match(
    opSignInHint("op.exe", "linux"),
    /approve the 1Password prompt on Windows \(op\.exe\)/,
  );
});

// The shape of a hand-made API Credential item in the Japanese app (values fake).
const patFields = [
  { id: "notesPlain", label: "notesPlain", value: "" },
  { id: "credential", label: "認証情報", value: "" },
  { id: "b4n6co4xi3owo3rxyndu7amvtu", label: "credential", value: "ghp_fake" },
  {
    id: "p6qgt7okih6i2wexos4a2ahenq",
    label: "expires_at",
    value: "1801656060",
  },
];

test("the filled field wins when two answer to one name", () => {
  assert.equal(fieldValue(patFields, "credential"), "ghp_fake");
  const builtInFilled = [
    { id: "credential", label: "認証情報", value: "ghp_builtin" },
  ];
  assert.equal(fieldValue(builtInFilled, "credential"), "ghp_builtin");
  assert.equal(
    fieldValue([{ id: "credential", label: "x", value: "" }], "credential"),
    "",
  );
  assert.equal(fieldValue([], "credential"), undefined);
});

test("expiry reads Unix seconds from a date field and ISO text", () => {
  assert.equal(
    parseExpiry("1801656060"),
    new Date(1801656060 * 1000).toISOString(),
  );
  assert.equal(parseExpiry("2027-02-05"), "2027-02-05T00:00:00.000Z");
  assert.equal(parseExpiry("soon"), null);
  assert.equal(parseExpiry(""), null);
});

// ---- SSH key access (listSshKeys, pipePrivateKey, OP_* filter) ----

// A fake op for SSH Key items. `item get` always fails: the only way to learn
// a public key is `op read .../public_key`, so a call that asks for a whole
// item cannot succeed. Every call logs the OP_* names it was started with.
const FAKE_SSH_OP = `#!/bin/sh
cmd="$1 $2"
names=$(env | sed -n 's/^\\(OP_[A-Za-z0-9_]*\\)=.*/\\1/p' | sort | tr '\\n' ',')
echo "$cmd|$names" >> "$FAKE_STATE/op-calls.log"
case "$1" in
  --version) exit 0 ;;
  account) echo '[{"url":"my.1password.com"}]'; exit 0 ;;
  whoami) [ -e "$FAKE_STATE/signed-in" ] && exit 0; exit 1 ;;
  signin) : > "$FAKE_STATE/signed-in"; echo 'export OP_SESSION_new="sess-value"'; exit 0 ;;
esac
if [ "$cmd" = "item list" ]; then
  echo '[{"id":"item1","title":"Key One","vault":{"id":"vaultA"}},{"id":"item2","title":"Key Two","vault":{"id":"vaultA"}}]'
  exit 0
fi
if [ "$1" = read ]; then
  case "$2" in
    op://vaultA/*/public_key) [ -z "$FAKE_NO_PUB" ] || exit 1; id=\${2#op://vaultA/}; id=\${id%/public_key}; echo "ssh-ed25519 AAAA\${id}"; exit 0 ;;
    *'/private_key?ssh-format=openssh')
      [ -z "$FAKE_OP_READ_FAIL" ] || { echo "op read failed" >&2; exit "$FAKE_OP_READ_FAIL"; }
      printf '%b' "$FAKE_KEY"; exit 0 ;;
  esac
fi
exit 1
`;

const KEY_MARK = "key-marker-line";

function sshSetup(command: "op" | "op.exe" = "op") {
  const ctx = setup();
  writeFakeBin(path.join(ctx.root, `bin/${command}`), FAKE_SSH_OP);
  const recv = path.join(ctx.root, "bin/recv");
  writeFakeBin(
    recv,
    `#!/bin/sh
cat > "$FAKE_STATE/received"
env > "$FAKE_STATE/recv-env"
exit "\${RECV_EXIT:-0}"
`,
  );
  return { ...ctx, recv };
}

function withProcessEnv<T>(
  ctx: { env: Record<string, string> },
  extra: Record<string, string>,
  run: () => T,
): T {
  const saved = { ...process.env };
  try {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, ctx.env, extra);
    return run();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

test("listSshKeys returns id, title and public key, naming only public_key", () => {
  const ctx = sshSetup();
  const r = withProcessEnv(ctx, {}, () => new OnePassword("op").listSshKeys());
  assert.ok(r.ok);
  assert.deepEqual(r.value, [
    {
      id: "item1",
      vaultId: "vaultA",
      title: "Key One",
      publicKey: "ssh-ed25519 AAAAitem1",
    },
    {
      id: "item2",
      vaultId: "vaultA",
      title: "Key Two",
      publicKey: "ssh-ed25519 AAAAitem2",
    },
  ]);
  const calls = fs.readFileSync(path.join(ctx.state, "op-calls.log"), "utf8");
  assert.ok(!calls.includes("item get"));
  assert.ok(!calls.includes("private_key"));
});

test("listSshKeys fails when a public key cannot be read", () => {
  const ctx = sshSetup();
  const r = withProcessEnv(ctx, { FAKE_NO_PUB: "1" }, () =>
    new OnePassword("op").listSshKeys(),
  );
  assert.equal(r.ok, false);
});

function pipe(
  ctx: ReturnType<typeof sshSetup>,
  extra: Record<string, string>,
  receiver: Partial<Parameters<OnePassword["pipePrivateKey"]>[2]> = {},
  command: "op" | "op.exe" = "op",
) {
  return withProcessEnv(ctx, { FAKE_KEY: KEY_MARK, ...extra }, () =>
    new OnePassword(command).pipePrivateKey("vaultA", "item1", {
      file: ctx.recv,
      args: [],
      ...receiver,
    }),
  );
}

test("pipePrivateKey delivers op's stdout to the receiver and shows it nowhere else", () => {
  const ctx = sshSetup();
  const r = pipe(ctx, {});
  assert.ok(r.ok);
  assert.equal(
    fs.readFileSync(path.join(ctx.state, "received"), "utf8"),
    KEY_MARK,
  );
  assert.ok(!JSON.stringify(r).includes(KEY_MARK));
  const calls = fs.readFileSync(path.join(ctx.state, "op-calls.log"), "utf8");
  assert.match(calls, /read op:\/\/vaultA\/item1\/private_key/);
});

test("pipePrivateKey strips CR from op.exe output only", () => {
  const ctx = sshSetup("op.exe");
  const r = pipe(ctx, { FAKE_KEY: "line1\\r\\nline2\\r\\n" }, {}, "op.exe");
  assert.ok(r.ok);
  assert.equal(
    fs.readFileSync(path.join(ctx.state, "received"), "utf8"),
    "line1\nline2\n",
  );
  const plain = sshSetup("op");
  assert.ok(pipe(plain, { FAKE_KEY: "a\\r\\n" }).ok);
  assert.equal(
    fs.readFileSync(path.join(plain.state, "received"), "utf8"),
    "a\r\n",
  );
});

test("pipePrivateKey fails when op fails, without the mark in the reason", () => {
  const ctx = sshSetup();
  const r = pipe(ctx, { FAKE_OP_READ_FAIL: "1" });
  assert.equal(r.ok, false);
  assert.match(failReason(r), /op read failed/);
  assert.ok(!JSON.stringify(r).includes(KEY_MARK));
});

test("pipePrivateKey fails when the receiver exits 1 or does not exist", () => {
  const ctx = sshSetup();
  const bad = pipe(ctx, { RECV_EXIT: "1" });
  assert.equal(bad.ok, false);
  assert.match(failReason(bad), /key receiver failed/);
  assert.ok(!JSON.stringify(bad).includes(KEY_MARK));
  const missing = pipe(ctx, {}, { file: path.join(ctx.root, "bin/nope") });
  assert.equal(missing.ok, false);
  assert.match(failReason(missing), /key receiver failed/);
});

test("excludeOpEnv leaves only the signin session in every op call", () => {
  const ctx = sshSetup();
  const dirty = {
    OP_SESSION_x: "old",
    OP_SERVICE_ACCOUNT_TOKEN: "tok",
    OP_CONNECT_HOST: "h",
    FAKE_KEY: KEY_MARK,
  };
  const r = withProcessEnv(ctx, dirty, () => {
    const op = new OnePassword("op", { excludeOpEnv: true });
    const signed = op.ensureSignedIn();
    if (!signed.ok) return signed;
    const listed = op.listSshKeys();
    if (!listed.ok) return listed;
    return op.pipePrivateKey("vaultA", "item1", { file: ctx.recv, args: [] });
  });
  assert.ok(r.ok);
  const calls = fs
    .readFileSync(path.join(ctx.state, "op-calls.log"), "utf8")
    .trim()
    .split("\n");
  assert.ok(calls.length >= 6);
  for (const line of calls) {
    const [call, names] = line.split("|");
    assert.match(names, /^(OP_SESSION_new,)?$/, `${call} saw ${names}`);
  }
  assert.ok(
    calls.some((l) => l.startsWith("read ") && l.includes("OP_SESSION_new")),
  );
});

test("without excludeOpEnv the caller's OP_* variables still reach op", () => {
  const ctx = sshSetup();
  withProcessEnv(ctx, { OP_SESSION_x: "old" }, () =>
    new OnePassword("op").listSshKeys(),
  );
  const calls = fs.readFileSync(path.join(ctx.state, "op-calls.log"), "utf8");
  assert.match(calls, /OP_SESSION_x/);
});

test("the receiver gets the caller's env and none of OP_* or the session, and ps shows no session value", async () => {
  const ctx = sshSetup();
  // A slow receiver keeps the pipeline alive long enough for ps to see it.
  const slow = path.join(ctx.root, "bin/slowrecv");
  writeFakeBin(
    slow,
    `#!/bin/sh
cat > "$FAKE_STATE/received"
env > "$FAKE_STATE/recv-env"
: > "$FAKE_STATE/started"
sleep 0.4
`,
  );
  const dirty = { OP_SESSION_x: "old", OP_CONNECT_HOST: "h", ASKPASS_X: "bye" };
  const saved = { ...process.env };
  let result: ReturnType<OnePassword["pipePrivateKey"]> | undefined;
  const psOut: string[] = [];
  try {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, ctx.env, dirty, { FAKE_KEY: KEY_MARK });
    const op = new OnePassword("op", { excludeOpEnv: true });
    assert.ok(op.ensureSignedIn().ok);
    // spawnSync blocks this process, so sample ps from a helper process.
    const sampler = spawn(
      "sh",
      [
        "-c",
        `while [ ! -e "${ctx.state}/started" ]; do :; done; ps -eo args > "${ctx.state}/ps.out"`,
      ],
      { stdio: "ignore" },
    );
    result = op.pipePrivateKey("vaultA", "item1", {
      file: slow,
      args: [],
      env: { SSH_AUTH_SOCK: "/run/x.sock" },
      unsetEnv: ["ASKPASS_X"],
    });
    await new Promise((r) => sampler.on("exit", r));
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
  assert.ok(result?.ok);
  const env = fs.readFileSync(path.join(ctx.state, "recv-env"), "utf8");
  assert.ok(!/^OP_/m.test(env));
  assert.ok(!env.includes("sess-value"));
  assert.ok(!/^ASKPASS_X=/m.test(env));
  assert.match(env, /^SSH_AUTH_SOCK=\/run\/x\.sock$/m);
  void psOut;
  const ps = fs.readFileSync(path.join(ctx.state, "ps.out"), "utf8");
  assert.ok(!ps.includes("sess-value"));
  assert.ok(!ps.includes(KEY_MARK));
});

test("resolveOpCommand and opNotice take another variable name and prefix", () => {
  const no = () => false;
  assert.deepEqual(
    resolveOpCommand(
      { SSHK_OP: "op", GH_AUTH_OP: "op.exe" },
      no,
      () => true,
      "SSHK_OP",
    ),
    { ok: true, value: "op", why: "SSHK_OP=op" },
  );
  assert.deepEqual(resolveOpCommand({ SSHK_OP: "OP" }, no, no, "SSHK_OP"), {
    ok: false,
    reason: 'SSHK_OP must be "op" or "op.exe"',
  });
  assert.deepEqual(resolveOpCommand({ SSHK_OP: "op.exe" }, no, no, "SSHK_OP"), {
    ok: false,
    reason: "SSHK_OP=op.exe but op.exe cannot run here",
  });
  const notice = opNotice("op.exe", "linux", {
    prefix: "keys ssh",
    variable: "SSHK_OP",
  });
  assert.ok(notice.startsWith("keys ssh:"));
  assert.ok(notice.includes("set SSHK_OP=op"));
  assert.ok(opNotice("op", "linux").startsWith("gh-auth: using the Linux op"));
});

test("inHerdrPane, clientSshConnection, and chooseOp recognize herdr-core env", () => {
  const remote = "203.0.113.5 50000 10.0.0.2 22";
  const noView = () => ({ wsl: false, addresses: [] });
  assert.equal(inHerdrPane({}), false);
  assert.equal(inHerdrPane({ HERDR_ENV: "1" }), true);
  assert.equal(
    inHerdrPane({ HC_TERMINAL_SOCKET: "/run/hc/default.sock" }),
    true,
  );
  assert.equal(inHerdrPane({ HC_TERMINAL_ID: "t1x" }), true);

  assert.deepEqual(
    chooseOp(
      { HC_TERMINAL_SOCKET: "/run/hc/default.sock", SSH_CONNECTION: remote },
      () => true,
      noView,
      () => "",
    ),
    { command: "op.exe", why: "Herdr client on this PC" },
  );
  assert.deepEqual(
    chooseOp(
      { HC_TERMINAL_ID: "t1x" },
      () => true,
      noView,
      () => remote,
    ),
    { command: "op", why: "Herdr client over SSH from 203.0.113.5" },
  );
  assert.equal(
    clientSshConnection(
      { HC_TERMINAL_ID: "t1x", SSH_CONNECTION: remote },
      () => null,
    ),
    remote,
  );
});

test("resolveWslInterop picks live interactive socket and falls back safely", async (t) => {
  const root = tempRoot("gh-auth-wsl-interop-");
  const runDir = path.join(root, "run");
  const procDir = path.join(root, "proc");
  fs.mkdirSync(runDir);
  fs.mkdirSync(procDir);
  const servers: net.Server[] = [];
  t.after(() => {
    for (const s of servers) s.close();
  });
  const mkSock = async (name: string, livePid: boolean) => {
    const sockPath = path.join(runDir, name);
    const s = net.createServer();
    servers.push(s);
    await new Promise<void>((r) => s.listen(sockPath, r));
    if (livePid) {
      const pid = name.split("_")[0];
      fs.mkdirSync(path.join(procDir, pid));
    }
    return sockPath;
  };

  const oldSock = await mkSock("100_interop", true);
  const newSock = await mkSock("200_interop", true);
  const deadSock = await mkSock("999_interop", false);
  fs.utimesSync(oldSock, 1_000, 1_000);
  fs.utimesSync(newSock, 2_000, 2_000);
  fs.utimesSync(deadSock, 3_000, 3_000);

  const wsl = () => ({ wsl: true, addresses: [] });
  const nonWsl = () => ({ wsl: false, addresses: [] });

  assert.equal(
    resolveWslInterop(
      { HC_TERMINAL_ID: "t1x" },
      { view: nonWsl, herdrInterop: () => newSock, runDir, procDir },
    ),
    undefined,
  );

  // Priority 1: Herdr / herdr-core pane prefers herdrInterop result.
  assert.equal(
    resolveWslInterop(
      { HC_TERMINAL_ID: "t1x", WSL_INTEROP: oldSock },
      { view: wsl, herdrInterop: () => newSock, runDir, procDir },
    ),
    newSock,
  );

  // Priority 2: Working Windows Terminal / wsl.exe interop is kept as-is.
  assert.equal(
    resolveWslInterop(
      { WSL_DISTRO_NAME: "Ubuntu", WSL_INTEROP: oldSock },
      { view: wsl, herdrInterop: () => null, runDir, procDir },
    ),
    undefined,
  );

  // Priority 3: Dead WSL_INTEROP or missing WSL_DISTRO_NAME picks newest live socket.
  assert.equal(
    resolveWslInterop(
      { WSL_DISTRO_NAME: "Ubuntu", WSL_INTEROP: deadSock },
      { view: wsl, herdrInterop: () => null, runDir, procDir },
    ),
    newSock,
  );
  assert.equal(
    resolveWslInterop(
      { WSL_INTEROP: oldSock },
      { view: wsl, herdrInterop: () => null, runDir, procDir },
    ),
    newSock,
  );
});

test("OnePassword passes wslInterop override to op.exe", () => {
  const root = tempRoot("gh-auth-op-wsl-interop-");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  const seenFile = path.join(root, "seen-interop");
  writeFakeBin(
    path.join(bin, "op.exe"),
    `#!/bin/sh
printf '%s\n' "\${WSL_INTEROP:-}" > "${seenFile}"
echo '[]'
`,
  );
  const prevPath = process.env.PATH;
  const prevInterop = process.env.WSL_INTEROP;
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  process.env.WSL_INTEROP = "/run/WSL/session0_interop";
  try {
    const op = new OnePassword("op.exe", {
      wslInterop: "/run/WSL/console_interop",
    });
    const listed = op.listSshKeys();
    assert.ok(listed.ok);
    assert.equal(
      fs.readFileSync(seenFile, "utf8"),
      "/run/WSL/console_interop\n",
    );
  } finally {
    process.env.PATH = prevPath;
    if (prevInterop === undefined) delete process.env.WSL_INTEROP;
    else process.env.WSL_INTEROP = prevInterop;
  }
});
