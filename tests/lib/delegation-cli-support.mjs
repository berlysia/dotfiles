import { Readable } from "node:stream";
import { runCli } from "../../home/dot_local/share/delegation/cli.ts";

import { writeFakeBin } from "../../home/dot_claude/hooks/tests/support/fake-bin.ts";
import { spawn } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { openStore } from "../../home/dot_local/share/delegation/store.ts";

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
  const run = async (args, { input, now = T0, extraEnv = {} } = {}) => {
    let stdout = "";
    let stderr = "";
    const status = await runCli(args, {
      env: { ...env, DELEGATION_NOW: now, ...extraEnv },
      cwd: process.cwd(),
      stdin: Readable.from(input === undefined ? [] : [input]),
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
  // In process: the CLI is injectable, so most open cases need no process.
  // processRun stays for the tests that pin the executable's wiring.
  const open = (payload, opts) =>
    run(["open"], {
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
