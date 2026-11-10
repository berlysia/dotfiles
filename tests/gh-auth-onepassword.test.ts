// 1Password access, the refresh-pending marker, and `ghk login-org` run as a
// process against a fake `op` and a local fake GitHub.
import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  chooseOpCommand,
  fieldValue,
  parseExpiry,
  opNotice,
  opSignInHint,
  resolveOpCommand,
  MAX_PASSPHRASE_BYTES,
  normalizePassphrase,
  OnePassword,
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

test("the marker holds three fields, mode 600 under a 700 directory", () => {
  const file = path.join(
    tempRoot("gh-auth-marker-"),
    "state/gh-auth/refresh-pending",
  );
  writeMarker(
    "refresh failed",
    "ghk unlock org",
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
  assert.match(markerLine(marker), /run: ghk unlock org$/);
  clearMarker(file);
  assert.equal(readMarker(file), null);
});

test("a marker written under an old command name is read under the new one", () => {
  const file = path.join(
    tempRoot("gh-auth-marker-"),
    "state/gh-auth/refresh-pending",
  );
  for (const [old, current] of [
    ["gh-auth-login-org", "ghk login-org"],
    ["gh-unlock-org", "ghk unlock org"],
    ["ghtkn-unlock", "ghk unlock mine"],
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

const opts = { skip: !hasTools && "needs script and perl" };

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
      assert.equal(marker.retryCommand, "ghk login-org");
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
  const root = tempRoot("gh-auth-passphrase-");
  const bin = path.join(root, "bin");
  const state = path.join(root, "state");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(state, "items"), { recursive: true });
  writeFakeBin(path.join(bin, "op"), FAKE_OP, {
    warmupPath: path.dirname(bunPath),
  });
  fs.writeFileSync(
    path.join(state, "items/pp1.json"),
    JSON.stringify({ id: "pp1", fields }),
  );
  return { bin, state };
}

// OnePassword spawns `op` from process.env, so point PATH at the fake for the
// duration of one call.
function readWithFake(
  fixture: { bin: string; state: string },
  vault = "vault1",
  item = "pp1",
) {
  const saved = { PATH: process.env.PATH, FAKE_STATE: process.env.FAKE_STATE };
  process.env.PATH = `${fixture.bin}:${path.dirname(bunPath)}:/usr/bin:/bin`;
  process.env.FAKE_STATE = fixture.state;
  try {
    return new OnePassword("op").readPassphrase(vault, item);
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.FAKE_STATE === undefined) delete process.env.FAKE_STATE;
    else process.env.FAKE_STATE = saved.FAKE_STATE;
  }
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
    "item",
    "get",
    "pp1",
    "--vault",
    "vault1",
    "--format",
    "json",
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
  });
  assert.deepEqual(resolveOpCommand({ GH_AUTH_OP: "op" }, yes, yes), {
    ok: true,
    value: "op",
  });
  assert.deepEqual(resolveOpCommand({ GH_AUTH_OP: "op.exe" }, yes, no), {
    ok: true,
    value: "op.exe",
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
    },
  );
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
