// 1Password access, the refresh-pending marker, and gh-auth-login-org run as a
// process against a fake `op` and a local fake GitHub.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chooseOpCommand } from "../home/dot_local/share/gh-auth/lib/onepassword.ts";
import { coreLimitIsZero } from "../home/dot_local/share/gh-auth/lib/core-limit.ts";
import {
  clearMarker,
  markerLine,
  readMarker,
  writeMarker,
} from "../home/dot_local/share/gh-auth/lib/pending-marker.ts";
import { GH_OAUTH_CLIENT_SECRET } from "../home/dot_local/share/gh-auth/lib/oauth.ts";

const repo = path.join(import.meta.dirname, "..");
const shareSrc = path.join(repo, "home/dot_local/share/gh-auth");
const wrapper = path.join(
  repo,
  "home/dot_local/bin/executable_gh-auth-login-org",
);
const bunPath = spawnSync("sh", ["-c", "command -v bun"], {
  encoding: "utf8",
}).stdout.trim();
const hasTools = ["script", "flock"].every(
  (cmd) => spawnSync("sh", ["-c", `command -v ${cmd}`]).status === 0,
);

const ACCESS = "gho_fake_access_value_123";
const REFRESH = "ghr_fake_refresh_value_456";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});
function tempRoot(prefix: string): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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

test("the marker holds three fields, mode 600 under a 700 directory", () => {
  const file = path.join(
    tempRoot("gh-auth-marker-"),
    "state/gh-auth/refresh-pending",
  );
  writeMarker(
    "refresh failed",
    "gh-unlock-org",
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
  assert.match(markerLine(marker), /run: gh-unlock-org$/);
  clearMarker(file);
  assert.equal(readMarker(file), null);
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
const stdin = process.stdin.isTTY ? "" : fs.readFileSync(0, "utf8");
if (stdin) fs.appendFileSync(path.join(state, "op-stdin.log"), stdin + "\\n");
const items = path.join(state, "items");
fs.mkdirSync(items, { recursive: true });
const failOn = process.env.FAKE_OP_FAIL ?? "";
const out = (s) => process.stdout.write(s);
if (args[0] === "whoami") process.exit(0);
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
  fs.writeFileSync(path.join(bin, "op"), FAKE_OP, { mode: 0o755 });
  const config = JSON.parse(
    fs.readFileSync(
      path.join(repo, "home/dot_config/gh-auth/config.json"),
      "utf8",
    ),
  );
  config.onePassword = { vault: "vault1", orgOauthItem, defaultPatItem: "" };
  fs.mkdirSync(path.join(root, "config/gh-auth"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "config/gh-auth/config.json"),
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
    const child = spawn(
      "script",
      ["-qec", `exec bash ${wrapper}`, "/dev/null"],
      {
        env: { ...ctx.env, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("exit", (status) => resolve({ status, out }));
  });
}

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

const opts = { skip: !hasTools };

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
      assert.equal(marker.retryCommand, "gh-auth-login-org");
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
    const config = path.join(ctx.env.XDG_CONFIG_HOME, "gh-auth/config.json");
    const c = JSON.parse(fs.readFileSync(config, "utf8"));
    c.onePassword.orgOauthItem = "itemX";
    fs.writeFileSync(config, JSON.stringify(c));
    const r = await runLogin(ctx, {
      GH_AUTH_GITHUB_BASE_URL: gh.base,
      FAKE_OP_TAMPER: "1",
    });
    assert.equal(r.status, 7, r.out);
    assert.match(r.out, /does not hold the new token pair/);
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
      "script",
      [
        "-qec",
        `ulimit -c unlimited 2>/dev/null || ulimit -c 1; exec ${bunPath} run ${path.join(shareSrc, "login-org.ts")}`,
        "/dev/null",
      ],
      { env: ctx.env, encoding: "utf8" },
    );
    assert.equal(r.status, 6, `${r.stdout}${r.stderr}`);
  },
);
