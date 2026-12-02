import { Readable } from "node:stream";
import { runCli } from "../../home/dot_local/share/delegation/cli.ts";

import { writeFakeBin } from "../../home/dot_claude/hooks/tests/support/fake-bin.ts";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openStore } from "../../home/dot_local/share/delegation/store.ts";
import {
  buildVerifiedRecord,
  requiredTargetsOf,
  writeVerifiedRecord,
} from "../../home/dot_local/share/delegation/offload.ts";

export const main = new URL(
  "../../home/dot_local/share/delegation/main.ts",
  import.meta.url,
).pathname;

export function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "delegation-cli-")));
  const home = join(root, "home");
  const bin = join(root, "bin");
  const env = {
    HOME: home,
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_RUNTIME_DIR: join(root, "xdg-runtime"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    PATH: bin,
  };
  for (const path of [
    home,
    bin,
    ...Object.values(env).filter(
      (v) => v !== bin && v !== home && v !== env.XDG_DATA_HOME,
    ),
  ]) {
    mkdirSync(path, {
      recursive: true,
      mode: path === env.XDG_RUNTIME_DIR ? 0o700 : 0o755,
    });
  }
  const T0 = "2026-10-29T00:00:00.000Z";
  const processRun = (args, { input, now = T0, extraEnv = {} } = {}) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [main, ...args], {
        env: {
          ...env,
          DELEGATION_NOW: now,
          ...extraEnv,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
      child.stdin.on("error", () => {});
      child.stdin.end(input ?? "");
    });
  const run = async (args, { now = T0, extraEnv = {} } = {}) => {
    let stdout = "";
    let stderr = "";
    const status = await runCli(args, {
      env: { ...env, DELEGATION_NOW: now, ...extraEnv },
      cwd: process.cwd(),
      stdin: Readable.from([]),
      stdout: {
        write: (s) => {
          stdout += s;
        },
      },
      stderr: {
        write: (s) => {
          stderr += s;
        },
      },
    });
    return { status, stdout, stderr };
  };
  const open = (payload, opts) =>
    processRun(["open"], {
      input: JSON.stringify({ v: 1, ...payload }),
      ...opts,
    });
  const store = () => openStore(env, { retryDelayMs: 0 });
  return {
    root,
    env,
    run,
    processRun,
    open,
    store,
    done: () => rmSync(root, { recursive: true }),
  };
}

export function addHostExecutable(sb, name) {
  const source = (process.env.PATH ?? "")
    .split(delimiter)
    .map((dir) => join(dir, name))
    .find((path) => existsSync(path) && (statSync(path).mode & 0o111) !== 0);
  if (source === undefined) return false;
  accessSync(source, fsConstants.X_OK);
  symlinkSync(realpathSync(source), join(sb.env.PATH, name));
  return true;
}

export function seedVerifiedOpencode(sb, models) {
  const configDir = join(sb.env.HOME, ".config", "opencode");
  const authDir = join(sb.env.HOME, ".local", "share", "opencode");
  const config = join(configDir, "opencode.jsonc");
  const executable = join(sb.env.PATH, "opencode");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(authDir, { recursive: true, mode: 0o700 });
  chmodSync(authDir, 0o700);
  writeFileSync(config, "{}\n");
  writeFileSync(executable, "#!/bin/sh\nexit 0\n");
  chmodSync(executable, 0o755);

  const sha256 = (path) =>
    createHash("sha256").update(readFileSync(path)).digest("hex");
  // The entrance accepts a record only when it pins every file it requires
  // (both plugins, the offload-run modules, the rules and bwrap).
  const bwrap = join(sb.env.PATH, "bwrap");
  writeFileSync(bwrap, "#!/bin/sh\nexit 0\n");
  chmodSync(bwrap, 0o755);
  for (const t of requiredTargetsOf(sb.env)) {
    if (t.label === "bwrap") continue;
    mkdirSync(join(t.path, ".."), { recursive: true });
    writeFileSync(t.path, `${t.label} fixture\n`);
  }
  const targets = requiredTargetsOf(sb.env).map((t) => ({
    path: t.path,
    sha256: sha256(t.path),
  }));
  const inputs = {
    realpath: realpathSync(executable),
    executableSha256: sha256(executable),
    targetSha256: {},
    configSha256: sha256(config),
    foundConfigPaths: [],
    toolFilePath: join(configDir, "tools", "safe_grep.ts"),
    toolsDir: { kind: "absent" },
    record: { kind: "missing" },
    authFile: { kind: "missing" },
    authDb: { kind: "missing" },
    authFiles: [],
    authDir: { mode: 0o700, ownedBySelf: true, symlink: false },
  };
  const record = buildVerifiedRecord({
    inputs,
    version: "test",
    models,
    targets,
    now: new Date("2026-10-29T00:00:00.000Z"),
  });
  writeVerifiedRecord(sb.env, record);
  // A row is usable only while its provider has a stored credential.
  writeFileSync(
    join(authDir, "auth.json"),
    JSON.stringify(
      Object.fromEntries(
        models.map((m) => [m.split("/")[0], { key: "fixture" }]),
      ),
    ),
    { mode: 0o600 },
  );
}

export const agent = (extra = {}) => ({
  tool: "Agent",
  tool_use_id: "tu1",
  sessionId: "s1",
  model: "sonnet",
  effort: "high",
  ...extra,
});
export const runner = (extra = {}) => ({
  source: "runner",
  runner: "reviewer-casm-run",
  harness: "codex-cli",
  reviewer: "scope-justification-reviewer",
  model: "gpt-6-luna",
  effort: "max",
  sessionId: "s1",
  ...extra,
});
export const ID_RE = /^d-[0-9a-f]{12}$/;
export const idOf = (r) => r.stdout.trim().split(" ")[0];
export const REC = ["--kind", "impl", "--size", "M", "--verdict", "adopted"];
export const recordedRow = (id, verdict) => ({
  v: 1,
  type: "delegation",
  id,
  at: "2026-10-29T00:00:00.000Z",
  harness: "claude-code-agent",
  invocation: [],
  model: "sonnet",
  effort: "high",
  kind: "impl",
  size: "M",
  sessionId: "s1",
  manual: false,
  durationMs: null,
  endReason: null,
  verdict,
});
export const routeWindow = (usedPercent, resetsAt) => ({
  usedPercent,
  resetsAt,
});
export const routeUsageEntry = (weekly, extra = {}) => ({
  ok: true,
  fiveHour: routeWindow(10, "2026-10-29T03:00:00.000Z"),
  weekly: routeWindow(weekly, "2026-11-04T00:00:00.000Z"),
  exhausted: false,
  ...extra,
});
export function seedRouteUsage(sb, providers) {
  const usageBin = join(sb.root, "ai-usage");
  const usage = { fetchedAt: "2026-10-29T00:00:00.000Z", providers };
  writeFileSync(`${usageBin}.data`, `${JSON.stringify(usage)}\n`);
  writeFakeBin(
    usageBin,
    '#!/bin/sh\nwhile IFS= read -r line; do printf "%s\\n" "$line"; done < "$0.data"\n',
  );
  return usageBin;
}
