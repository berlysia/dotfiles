// Tests for the sandbox_run plugin: the core logic (scripts/opencode-sandbox-tool)
// and the generated file that opencode loads. offload-run is replaced by a fake
// script that bun runs, the five verified files are fixtures in a temp dir, and
// opencode itself is never started.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import {
  CHECK_SUBCOMMANDS,
  KILL_GRACE_MS,
  PLUGIN_TIME_LIMIT_MS,
  READ_SUBCOMMANDS,
  deriveRuntimeDir,
  resolveVerifiedPath,
} from "../scripts/opencode-sandbox-tool/core.ts";
import {
  TOOL_PATH,
  buildToolSource,
} from "../scripts/opencode-sandbox-tool/build.ts";
import {
  CHECK_COMMANDS,
  DEFAULT_LIMITS,
  READ_COMMANDS,
} from "../home/dot_local/share/delegation/offload-run-core.ts";
import { offloadRecordPath } from "../home/dot_local/share/delegation/offload.ts";

const MIB = 1024 * 1024;
const UID = process.getuid();

const made = [];
function tmpDir(label) {
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), `sandbox-tool-${label}-`)),
  );
  made.push(dir);
  return dir;
}
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function findBunDir() {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (!dir.startsWith("/")) continue;
    try {
      accessSync(join(dir, "bun"), fsConstants.X_OK);
      return dir;
    } catch {
      // keep looking
    }
  }
  throw new Error("bun is not on PATH");
}
const BUN_DIR = findBunDir();

const sha = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

/**
 * The five verified files (a fake offload-run.ts, three inert helpers and a
 * fake bwrap), a matching verified.json under a temp XDG_DATA_HOME, and a
 * working directory. `body` is what the fake offload-run does after it logs
 * its argv, cwd and env to `calls.log`.
 */
function fixture(body = 'process.stderr.write("offload-run: 0 pass\\n");') {
  const root = tmpDir("fx");
  const delegationDir = join(root, "delegation");
  const binDir = join(root, "bin");
  const dataHome = join(root, "data");
  const workdir = join(root, "work");
  const runtimeDir = join(root, "runtime");
  for (const d of [delegationDir, binDir, dataHome, workdir]) mkdirSync(d);
  mkdirSync(runtimeDir, { mode: 0o700 });
  chmodSync(runtimeDir, 0o700);
  const logPath = join(root, "calls.log");
  const script = [
    'import { appendFileSync, writeFileSync } from "node:fs";',
    `const LOG = ${JSON.stringify(logPath)};`,
    `const PIDFILE = ${JSON.stringify(join(root, "pid"))};`,
    "appendFileSync(LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env }) + '\\n');",
    "void writeFileSync;",
    body,
    "",
  ].join("\n");
  const files = {
    "offload-run.ts": script,
    "offload-run-core.ts": "// core\n",
    "exposure-rules.ts": "// rules\n",
    "exposure-rules.json": "{}\n",
  };
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(delegationDir, name), text);
  }
  const bwrap = join(binDir, "bwrap");
  writeFileSync(bwrap, "#!/bin/sh\nexit 0\n");
  chmodSync(bwrap, 0o755);
  const env = {
    HOME: join(root, "home"),
    XDG_DATA_HOME: dataHome,
    PATH: `${binDir}:${BUN_DIR}`,
    LANG: "C.UTF-8",
  };
  const fx = {
    root,
    delegationDir,
    workdir,
    runtimeDir,
    env,
    bwrap,
    file: (name) => join(delegationDir, name),
    pid: () => Number(readFileSync(join(root, "pid"), "utf8")),
    calls() {
      try {
        return readFileSync(logPath, "utf8")
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    writeRecord(mutate = (targets) => targets) {
      const targets = [
        ...Object.keys(files).map((n) => join(delegationDir, n)),
        bwrap,
      ].map((path) => ({ path, sha256: sha(path) }));
      const dir = join(dataHome, "delegation-ledger", "offload");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "verified.json"),
        JSON.stringify({ v: 2, targets: mutate(targets) }),
      );
    },
    recordPath: join(dataHome, "delegation-ledger", "offload", "verified.json"),
    options: (extra = {}) => ({
      env,
      delegationDir,
      runtimeDir,
      uid: UID,
      graceMs: 200,
      ...extra,
    }),
  };
  fx.writeRecord();
  return fx;
}

/** The generated plugin with a stand-in for @opencode/plugin. */
let pluginPromise;
function loadGeneratedPlugin() {
  pluginPromise ??= (async () => {
    const stage = tmpDir("stage");
    const pluginDir = join(stage, "node_modules", "@opencode", "plugin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "package.json"),
      JSON.stringify({
        name: "@opencode/plugin",
        type: "module",
        exports: "./index.js",
      }),
    );
    writeFileSync(
      join(pluginDir, "index.js"),
      "export const Plugin = { define(input) { return input; } };\n",
    );
    writeFileSync(join(stage, "package.json"), '{"type":"module"}');
    const toolFile = join(stage, "sandbox_run.ts");
    writeFileSync(toolFile, readFileSync(TOOL_PATH));
    return (await import(pathToFileURL(toolFile).href)).default;
  })();
  return pluginPromise;
}

async function setupTool(directory, options) {
  const plugin = await loadGeneratedPlugin();
  const registered = [];
  await plugin.setup({
    location: { directory },
    sandboxRunOptions: options,
    tool: {
      transform(callback) {
        callback({ add: (tool) => registered.push(tool) });
        return Promise.resolve({ dispose() {} });
      },
    },
  });
  return registered;
}

/** Register against the fixture and call `execute` once. */
async function call(fx, args, context = { agent: "worktree-edit" }, extra) {
  const [tool] = await setupTool(fx.workdir, fx.options(extra));
  return tool.execute(args, context);
}

const lastLine = (result) => result.content.trimEnd().split("\n").at(-1);

// ---- the generated file --------------------------------------------------------

test("plugins/sandbox_run.ts equals the build output", async () => {
  assert.equal(readFileSync(TOOL_PATH, "utf8"), await buildToolSource());
});

test("plugins/sandbox_run.ts imports only node: modules and @opencode/plugin", () => {
  const source = readFileSync(TOOL_PATH, "utf8");
  const specifiers = [
    ...source.matchAll(/^import\b[^;]*?\bfrom\s+"([^"]+)"/gms),
  ].map((m) => m[1]);
  assert.ok(specifiers.length > 0);
  for (const s of specifiers) {
    assert.ok(s.startsWith("node:") || s === "@opencode/plugin", s);
  }
  assert.doesNotMatch(source, /\brequire\s*\(|\bimport\s*\(/);
});

test("setup registers one tool whose schema lists the offload-run subcommands", async () => {
  const fx = fixture();
  const registered = await setupTool(fx.workdir, fx.options());
  assert.equal(registered.length, 1);
  const [tool] = registered;
  assert.equal(tool.name, "sandbox_run");
  assert.equal(tool.id, undefined);
  assert.deepEqual(tool.options, { permission: "sandbox_run" });
  assert.deepEqual(tool.input.properties.subcommand.enum, [
    ...CHECK_COMMANDS,
    ...READ_COMMANDS,
  ]);
  assert.deepEqual([...CHECK_SUBCOMMANDS], [...CHECK_COMMANDS]);
  assert.deepEqual([...READ_SUBCOMMANDS], [...READ_COMMANDS]);
  assert.equal(tool.input.properties.args.maxItems, 64);
  assert.deepEqual(tool.input.required, ["subcommand"]);
  assert.match(tool.description, /no \.git directory/);
  assert.match(tool.description, /empty HOME and \/tmp/);
  assert.match(tool.description, /no network/);
});

test("setup does not register when location.directory is relative or a symlink", async () => {
  const fx = fixture();
  assert.deepEqual(await setupTool("relative/dir", fx.options()), []);
  const link = join(tmpDir("link"), "work");
  symlinkSync(fx.workdir, link);
  assert.deepEqual(await setupTool(link, fx.options()), []);
});

test("the plugin time limit is larger than offload-run's own", () => {
  assert.ok(PLUGIN_TIME_LIMIT_MS > DEFAULT_LIMITS.timeMs);
  assert.equal(KILL_GRACE_MS, 10_000);
});

test("the record path follows store.ts for XDG_DATA_HOME and HOME", () => {
  for (const env of [
    { XDG_DATA_HOME: "/x", HOME: "/h" },
    { HOME: "/h" },
    { XDG_DATA_HOME: "relative", HOME: "/h" },
  ]) {
    assert.equal(
      resolveVerifiedPath(env),
      offloadRecordPath(env),
      JSON.stringify(env),
    );
  }
  assert.equal(resolveVerifiedPath({}), null);
});

// ---- gating and input ----------------------------------------------------------

test("a read agent cannot run a check subcommand and nothing is started", async () => {
  const fx = fixture();
  const r = await call(fx, { subcommand: "test" }, { agent: "worktree-read" });
  assert.match(r.content, /test は agent worktree-read では使えない/);
  assert.equal(lastLine(r), "offload-run: 70 rejected");
  assert.deepEqual(fx.calls(), []);
});

test("an undefined or unknown agent cannot run fmt", async () => {
  const fx = fixture();
  for (const context of [{}, { agent: "build" }]) {
    const r = await call(fx, { subcommand: "fmt" }, context);
    assert.match(r.content, /使えない/);
  }
  assert.deepEqual(fx.calls(), []);
});

test("a read agent can run grep: offload-run gets the subcommand and args", async () => {
  const fx = fixture();
  const r = await call(
    fx,
    { subcommand: "grep", args: ["-r", "x", "."] },
    {
      agent: "worktree-read",
    },
  );
  assert.equal(lastLine(r), "offload-run: 0 pass");
  assert.deepEqual(
    fx.calls().map((c) => c.argv),
    [["grep", "-r", "x", "."]],
  );
});

test("the edit agent can run fmt", async () => {
  const fx = fixture();
  const r = await call(fx, { subcommand: "fmt" });
  assert.equal(lastLine(r), "offload-run: 0 pass");
  assert.equal(fx.calls().length, 1);
});

test("input outside the schema is refused without starting anything", async () => {
  const fx = fixture();
  const bad = [
    { subcommand: "deploy" },
    { subcommand: "grep", args: Array.from({ length: 65 }, () => "a") },
    { subcommand: "grep", args: ["a\0b"] },
    { subcommand: "grep", args: ["a".repeat(4097)] },
    { subcommand: "grep", args: [1] },
    { subcommand: "grep", args: "x" },
    { subcommand: "grep", cwd: "/" },
    null,
  ];
  for (const input of bad) {
    const r = await call(fx, input);
    assert.equal(
      lastLine(r),
      "offload-run: 70 rejected",
      JSON.stringify(input)?.slice(0, 60),
    );
  }
  assert.deepEqual(fx.calls(), []);
});

// ---- verification --------------------------------------------------------------

test("changing any one of the five verified files stops the start", async () => {
  for (const name of [
    "offload-run.ts",
    "offload-run-core.ts",
    "exposure-rules.ts",
    "exposure-rules.json",
    "bwrap",
  ]) {
    const fx = fixture();
    const path = name === "bwrap" ? fx.bwrap : fx.file(name);
    writeFileSync(path, `${readFileSync(path, "utf8")}\n// changed\n`);
    const r = await call(fx, { subcommand: "test" });
    assert.equal(lastLine(r), "offload-run: 70 rejected", name);
    assert.deepEqual(fx.calls(), [], name);
  }
});

test("a missing, broken or incomplete verified.json stops the start", async () => {
  const missing = fixture();
  rmSync(missing.recordPath);
  const broken = fixture();
  writeFileSync(broken.recordPath, "{not json");
  const noTarget = fixture();
  noTarget.writeRecord((targets) => targets.slice(1));
  const noBwrap = fixture();
  noBwrap.writeRecord((targets) => targets.slice(0, -1));
  for (const fx of [missing, broken, noTarget, noBwrap]) {
    const r = await call(fx, { subcommand: "test" });
    assert.equal(lastLine(r), "offload-run: 70 rejected");
    assert.deepEqual(fx.calls(), []);
  }
});

test("a start directory replaced after setup stops the start", async () => {
  const fx = fixture();
  const [tool] = await setupTool(fx.workdir, fx.options());
  const moved = join(fx.root, "moved");
  renameSync(fx.workdir, moved);
  mkdirSync(fx.workdir);
  const r = await tool.execute(
    { subcommand: "test" },
    { agent: "worktree-edit" },
  );
  assert.equal(lastLine(r), "offload-run: 70 rejected");
  assert.deepEqual(fx.calls(), []);
});

test("XDG_RUNTIME_DIR is derived only from the caller's own private directory", () => {
  const root = tmpDir("rt");
  const good = join(root, "good");
  mkdirSync(good, { mode: 0o700 });
  chmodSync(good, 0o700);
  const open = join(root, "open");
  mkdirSync(open);
  chmodSync(open, 0o755);
  const link = join(root, "link");
  symlinkSync(good, link);
  assert.equal(deriveRuntimeDir(good, UID), good);
  assert.equal(deriveRuntimeDir(open, UID), null);
  assert.equal(deriveRuntimeDir(good, UID + 1), null);
  assert.equal(deriveRuntimeDir(link, UID), null);
  assert.equal(deriveRuntimeDir(join(root, "absent"), UID), null);
  assert.equal(deriveRuntimeDir(null, UID), null);
});

// ---- the child process ---------------------------------------------------------

test(
  "the child gets a minimal env and the start directory as cwd",
  { timeout: 1000 },
  async () => {
    const fx = fixture();
    await call(fx, { subcommand: "test" });
    const [logged] = fx.calls();
    assert.equal(logged.cwd, fx.workdir);
    const allowed = new Set(["PATH", "HOME", "LANG", "XDG_RUNTIME_DIR"]);
    // bun adds a few variables of its own; only the ones we pass matter.
    assert.equal(logged.env.XDG_RUNTIME_DIR, fx.runtimeDir);
    assert.equal(logged.env.HOME, fx.env.HOME);
    assert.equal(logged.env.XDG_DATA_HOME, undefined);
    for (const key of Object.keys(logged.env)) {
      if (allowed.has(key)) continue;
      assert.ok(!/TOKEN|SECRET|KEY|XDG_DATA|DBUS/.test(key), key);
    }
  },
);

test(
  "a runtime dir that fails the checks is not passed on",
  { timeout: 1000 },
  async () => {
    const fx = fixture();
    await call(fx, { subcommand: "test" }, undefined, { runtimeDir: null });
    assert.equal(fx.calls()[0].env.XDG_RUNTIME_DIR, undefined);
  },
);

test(
  "the last line of offload-run is returned unchanged",
  { timeout: 1000 },
  async () => {
    const fx = fixture(
      'process.stdout.write("out\\n"); process.stderr.write("noise\\noffload-run: 1 check-failed oom\\n");',
    );
    const r = await call(fx, { subcommand: "test" });
    assert.equal(lastLine(r), "offload-run: 1 check-failed oom");
    assert.match(r.content, /^out\nnoise\noffload-run: 1 check-failed oom$/);
  },
);

test(
  "stdout of 2 MiB and 8 MiB is not stopped; the reply keeps the first 32 KiB",
  { timeout: 2000 },
  async () => {
    for (const size of [2 * MIB, 8 * MIB]) {
      const fx = fixture(
        `process.stdout.write("a".repeat(${size})); process.stderr.write("offload-run: 0 pass\\n");`,
      );
      const r = await call(fx, { subcommand: "test" });
      assert.equal(lastLine(r), "offload-run: 0 pass");
      assert.ok(r.content.length < 33 * 1024 + 400, `${r.content.length}`);
      assert.match(r.content, new RegExp(`stdout は ${size} バイト`));
      assert.doesNotMatch(r.content, /killed/);
    }
  },
);

test(
  "9 MiB of stdout stops the child with SIGTERM and ends output-cap",
  { timeout: 1000 },
  async () => {
    const fx = fixture(
      [
        'process.on("SIGTERM", () => { writeFileSync(PIDFILE, "term"); process.exit(70); });',
        'process.stdout.write("a".repeat(9 * 1024 * 1024));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const r = await call(fx, { subcommand: "test" });
    assert.equal(lastLine(r), "offload-run: 124 output-cap");
    assert.equal(readFileSync(join(fx.root, "pid"), "utf8"), "term");
    assert.doesNotMatch(r.content, /残りうる/);
  },
);

test(
  "output past the cap from a child that ignores SIGTERM is killed after the grace period",
  { timeout: 1000 },
  async () => {
    const fx = fixture(
      [
        'process.on("SIGTERM", () => {});',
        "writeFileSync(PIDFILE, String(process.pid));",
        'process.stdout.write("a".repeat(9 * 1024 * 1024));',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const r = await call(fx, { subcommand: "test" });
    const lines = r.content.trimEnd().split("\n");
    assert.equal(lines.at(-1), "offload-run: 124 output-cap killed");
    assert.match(lines.at(-2), /一時/);
    assert.throws(() => process.kill(fx.pid(), 0), { code: "ESRCH" });
  },
);

test(
  "a child that outlasts the time limit is stopped and ends timeout",
  { timeout: 1000 },
  async () => {
    const fx = fixture(
      'process.on("SIGTERM", () => process.exit(70)); setInterval(() => {}, 1000);',
    );
    const r = await call(fx, { subcommand: "test" }, undefined, {
      timeoutMs: 200,
    });
    assert.equal(lastLine(r), "offload-run: 124 timeout");
  },
);

test("an already aborted signal starts nothing and ends cancelled", async () => {
  const fx = fixture();
  const controller = new AbortController();
  controller.abort();
  const r = await call(
    fx,
    { subcommand: "test" },
    {
      agent: "worktree-edit",
      signal: controller.signal,
    },
  );
  assert.equal(lastLine(r), "offload-run: 70 cancelled");
  assert.deepEqual(fx.calls(), []);
});

/** Abort once the child has printed READY. */
async function abortWhenReady(fx, body) {
  const controller = new AbortController();
  return call(
    fx,
    { subcommand: "test" },
    { agent: "worktree-edit", signal: controller.signal },
    {
      onOutput: (stream, chunk) => {
        if (stream === "stdout" && chunk.toString().includes("READY")) {
          controller.abort();
        }
      },
    },
  );
}

test(
  "aborting while the child runs sends SIGTERM and returns the child's own last line",
  { timeout: 1000 },
  async () => {
    const fx = fixture(
      [
        'process.on("SIGTERM", () => { process.stderr.write("offload-run: 70 rejected\\n"); process.exit(70); });',
        'process.stdout.write("READY\\n");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const r = await abortWhenReady(fx);
    assert.equal(lastLine(r), "offload-run: 70 rejected");
  },
);

test(
  "aborting a child that ignores SIGTERM ends cancelled killed",
  { timeout: 1000 },
  async () => {
    const fx = fixture(
      [
        'process.on("SIGTERM", () => {});',
        'process.stdout.write("READY\\n");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    const r = await abortWhenReady(fx);
    assert.equal(lastLine(r), "offload-run: 124 cancelled killed");
  },
);
