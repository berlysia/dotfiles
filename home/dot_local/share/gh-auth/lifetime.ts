import { spawn } from "node:child_process";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { defaultConfigPath, readConfig } from "./lib/config.ts";
import {
  coreLimitsZero,
  ensureRuntimeDir,
  hostPlatform,
  runtimeDir,
} from "./lib/platform.ts";

export type LifetimeOptions = {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  configPath: string;
  coreZero: () => boolean;
  now: () => number;
  schedule: (fn: () => void, ms: number) => () => void;
  onTerm: (fn: () => void) => () => void;
  signalGroup: (signal: "SIGTERM" | "SIGKILL") => void;
  start: (
    command: [string, ...string[]],
    env: NodeJS.ProcessEnv,
  ) => { exited: Promise<number> };
  error: (line: string) => void;
  graceMs: number;
};

const defaults: LifetimeOptions = {
  env: process.env,
  platform: hostPlatform,
  configPath: defaultConfigPath(),
  coreZero: coreLimitsZero,
  now: Date.now,
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
  onTerm: (fn) => {
    process.on("SIGTERM", fn);
    return () => process.off("SIGTERM", fn);
  },
  signalGroup: (signal) => {
    process.kill(0, signal);
  },
  start: (command, env) => {
    const child = spawn(command[0], command.slice(1), {
      env,
      stdio: "inherit",
      detached: false,
    });
    return {
      exited: new Promise((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) =>
          resolve(code ?? (signal ? 128 + constants.signals[signal] : 1)),
        );
      }),
    };
  },
  error: (line) => {
    process.stderr.write(`gh-auth lifetime: ${line}\n`);
  },
  graceMs: 10_000,
};

export async function runLifetime(
  kind: string | undefined,
  overrides: Partial<LifetimeOptions> = {},
): Promise<number> {
  const options = { ...defaults, ...overrides };
  const errorLine = (error: Error) =>
    options.error(error.message.replace(/[\r\n]+/g, " "));
  if (kind !== "ghtkn" && kind !== "org" && kind !== "pat") {
    options.error("expected kind: ghtkn, org or pat");
    return 1;
  }
  const config = readConfig(options.configPath);
  if (!config.ok) {
    errorLine(new Error(config.reason));
    return 1;
  }
  if (!options.coreZero()) {
    options.error("core soft and hard limits must both be zero");
    return 1;
  }
  let file: string;
  try {
    const dir = runtimeDir(options.env, options.platform);
    ensureRuntimeDir(dir);
    file = path.join(dir, `${kind}.stop-at`);
  } catch (error) {
    errorLine(error as Error);
    return 1;
  }
  const home = options.env.HOME;
  if (!home) {
    options.error("HOME is not set");
    return 1;
  }
  const shim = path.join(home, ".local/share/mise/shims");
  const command: [string, ...string[]] =
    kind === "ghtkn"
      ? [path.join(shim, "ghtkn"), "agent", "start"]
      : [
          path.join(shim, "bun"),
          "run",
          path.join(home, ".local/share/gh-auth/agent.ts"),
        ];
  const env = { ...options.env };
  if (kind !== "ghtkn") env.GH_AUTH_AGENT_KIND = kind;
  const lifetimeMs = config.config.agentLifetimeMinutes * 60_000;
  let cancelCap = () => {};
  let cancelGrace = () => {};
  let removeTerm = () => {};
  let stopping = false;
  const cleanupFile = () => rmSync(file, { force: true });
  const stop = () => {
    if (stopping) return;
    stopping = true;
    cancelCap();
    cancelGrace = options.schedule(() => {
      // SIGKILL includes this supervisor, so remove the marker first.
      cleanupFile();
      options.signalGroup("SIGKILL");
    }, options.graceMs);
    options.signalGroup("SIGTERM");
  };
  try {
    removeTerm = options.onTerm(stop);
    const started = options.now();
    const child = options.start(command, env);
    try {
      writeFileSync(file, `${Math.floor((started + lifetimeMs) / 1000)}\n`, {
        mode: 0o600,
      });
      chmodSync(file, 0o600);
      cancelCap = options.schedule(
        stop,
        Math.max(0, started + lifetimeMs - options.now()),
      );
    } catch (error) {
      errorLine(error as Error);
      stop();
      await child.exited;
      return 1;
    }
    return await child.exited;
  } catch (error) {
    errorLine(error as Error);
    return 1;
  } finally {
    cancelCap();
    cancelGrace();
    removeTerm();
    cleanupFile();
  }
}

if (import.meta.main) process.exit(await runLifetime(process.argv[2]));
