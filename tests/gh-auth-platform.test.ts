import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  runtimeDir,
  ensureRuntimeDir,
  ptyCommand,
  listProcesses,
  processStartTime,
  scriptMissingHint,
} from "../home/dot_local/share/gh-auth/lib/platform.ts";

test("pty command keeps the secret out of argv and uses the BSD pipe bridge", () => {
  assert.deepEqual(ptyCommand("/fake/ghtkn", "darwin"), [
    "sh",
    "-c",
    'cat | exec script -q /dev/null "$@"',
    "sh",
    "/fake/ghtkn",
    "agent",
    "unlock",
    "--enable-refresh",
  ]);
  assert.deepEqual(ptyCommand("/fake/ghtkn", "linux"), [
    "script",
    "-qec",
    "/fake/ghtkn agent unlock --enable-refresh",
    "/dev/null",
  ]);
  assert.throws(() => ptyCommand("/fake/ghtkn", "win32"), /unsupported OS/);
  assert.match(scriptMissingHint("darwin"), /\/usr\/bin\/script/);
  assert.match(scriptMissingHint("linux"), /util-linux/);
});

test("process listing distinguishes failure and reads a single pid's start time", () => {
  const listed = listProcesses();
  assert.equal(listed.ok, true);
  if (!listed.ok) return;
  const self = listed.records.find((record) => record.pid === process.pid);
  assert.ok(self);
  assert.equal(processStartTime(process.pid), self.start);
  assert.equal(listProcesses("win32").ok, false);
});

// The fake ps answers in milliseconds, but a fully loaded test run once took
// over the 2 s production limit to start it (2026-11-10); this test checks
// the arguments and locale, not the limit.
const LOADED_MACHINE_MS = 30_000;

test("macOS ps uses the C locale and distinguishes an empty listing from failure", (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ps-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    HOME: root,
    XDG_CONFIG_HOME: root,
    XDG_DATA_HOME: root,
    XDG_RUNTIME_DIR: root,
    PATH: root,
    LC_ALL: "ja_JP.UTF-8",
  };
  const ps = path.join(root, "ps");
  fs.writeFileSync(
    ps,
    `#!/bin/sh
[ "$LC_ALL" = C ] || exit 5
printf '%s\\n' "$*" > "$HOME/args"
echo '42 10 Tue Nov 10 16:05:27 2026 /usr/bin/ghtkn'
`,
    { mode: 0o755 },
  );
  assert.equal(listProcesses("darwin", env, LOADED_MACHINE_MS).ok, true);
  assert.equal(
    fs.readFileSync(path.join(root, "args"), "utf8"),
    "-A -o pid=,ppid=,lstart=,comm=\n",
  );
  assert.equal(
    processStartTime(42, "darwin", env, LOADED_MACHINE_MS),
    "Tue Nov 10 16:05:27 2026",
  );
  assert.equal(
    fs.readFileSync(path.join(root, "args"), "utf8"),
    "-p 42 -o pid=,ppid=,lstart=,comm=\n",
  );
  fs.writeFileSync(ps, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  assert.deepEqual(listProcesses("darwin", env, LOADED_MACHINE_MS), {
    ok: false,
    reason: "ps failed",
  });
  fs.writeFileSync(ps, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  assert.deepEqual(listProcesses("darwin", env, LOADED_MACHINE_MS), {
    ok: true,
    records: [],
  });
});

test("runtime directory follows the OS and rejects unsafe permissions", (t) => {
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-platform-")),
  );
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = runtimeDir({ HOME: home }, "darwin");
  assert.equal(dir, path.join(home, ".cache/gh-auth/run"));
  ensureRuntimeDir(dir);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.throws(() => ensureRuntimeDir(dir, fs.statSync(dir).uid + 1));
  fs.chmodSync(dir, 0o755);
  assert.throws(() => ensureRuntimeDir(dir));
  assert.throws(() => runtimeDir({}, "linux"), /XDG_RUNTIME_DIR/);
  assert.equal(
    runtimeDir({ XDG_RUNTIME_DIR: home }, "linux"),
    path.join(home, "gh-auth"),
  );
  assert.throws(() => runtimeDir({}, "win32"), /unsupported OS/);
});

test("socket and approval paths use the selected platform runtime directory", async () => {
  const { agentSocketPath } =
    await import("../home/dot_local/share/gh-auth/lib/agent-client.ts");
  const { approvalsDir } =
    await import("../home/dot_local/share/gh-auth/lib/approval.ts");
  const env = { HOME: "/isolated-home", XDG_RUNTIME_DIR: "/isolated-run" };
  assert.equal(
    agentSocketPath("org", env, "darwin"),
    "/isolated-home/.cache/gh-auth/run/agent.sock",
  );
  assert.equal(
    approvalsDir(env, "darwin"),
    "/isolated-home/.cache/gh-auth/run/approvals",
  );
  assert.equal(
    agentSocketPath("pat", env, "linux"),
    "/isolated-run/gh-auth/pat.sock",
  );
  assert.equal(approvalsDir(env, "linux"), "/isolated-run/gh-auth/approvals");
});

test("macOS core limits require both limits to be zero", async () => {
  const { coreLimitsZero } =
    await import("../home/dot_local/share/gh-auth/lib/platform.ts");
  assert.equal(
    coreLimitsZero("darwin", () => "0\n0\n"),
    true,
  );
  assert.equal(
    coreLimitsZero("darwin", () => "0\nunlimited\n"),
    false,
  );
  assert.equal(
    coreLimitsZero("darwin", () => {
      throw new Error("unavailable");
    }),
    false,
  );
});

test("parses C locale ps records and ignores malformed lines", async () => {
  const { parsePs } =
    await import("../home/dot_local/share/gh-auth/lib/platform.ts");
  assert.deepEqual(
    parsePs("  42  10 Tue Nov 10 16:05:27 2026 /usr/bin/ghtkn\nbroken\n"),
    [
      {
        pid: 42,
        ppid: 10,
        start: "Tue Nov 10 16:05:27 2026",
        comm: "/usr/bin/ghtkn",
      },
    ],
  );
});

test("identifies exactly one ghtkn among descendants", async () => {
  const { findGhtknDescendant } =
    await import("../home/dot_local/share/gh-auth/lib/platform.ts");
  const records = [
    { pid: 2, ppid: 1, start: "a", comm: "script" },
    { pid: 3, ppid: 2, start: "b", comm: "/usr/bin/ghtkn" },
    { pid: 4, ppid: 99, start: "c", comm: "ghtkn" },
  ];
  assert.deepEqual(findGhtknDescendant(1, records), { pid: 3, start: "b" });
  assert.equal(findGhtknDescendant(1, []), null);
  assert.equal(
    findGhtknDescendant(1, [
      ...records,
      { pid: 5, ppid: 2, start: "d", comm: "ghtkn" },
    ]),
    null,
  );
});
