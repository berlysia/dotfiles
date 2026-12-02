import { setTimeout as delay } from "node:timers/promises";
import { peekToken, type PeekReply } from "./lib/agent-client.ts";
import { ghtknState, type GhtknState } from "./shell-status.ts";

export type WaitAgent = "mine" | "pat" | "org";
export type WaitTarget = WaitAgent | "all";
export type WaitState = GhtknState | PeekReply["kind"];
type WaitOptions = { target: WaitTarget; timeoutMinutes: number };
type Dependencies = {
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  probe: (agent: WaitAgent) => Promise<WaitState>;
  write: (line: string) => void;
};

const USAGE = "Usage: keys gh wait [mine|pat|org|all] [--timeout <minutes>]";

export function parseWaitArgs(args: string[]): WaitOptions {
  let target: WaitTarget | undefined;
  let timeoutMinutes = 1440;
  let hasTimeout = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--timeout") {
      const value = args[++i];
      if (
        hasTimeout ||
        !value ||
        !/^\d+$/.test(value) ||
        Number(value) < 1 ||
        Number(value) > 1440
      ) {
        throw new Error(
          "--timeout must be specified once, in whole minutes from 1 to 1440",
        );
      }
      hasTimeout = true;
      timeoutMinutes = Number(value);
    } else if (
      arg === "mine" ||
      arg === "pat" ||
      arg === "org" ||
      arg === "all"
    ) {
      if (target) throw new Error("only one target is allowed");
      target = arg;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { target: target ?? "all", timeoutMinutes };
}

export async function probeAgent(agent: WaitAgent): Promise<WaitState> {
  return agent === "mine" ? ghtknState() : (await peekToken(agent)).kind;
}

const defaults: Dependencies = {
  now: () => performance.now(),
  sleep: async (ms, signal) => {
    try {
      await delay(ms, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) {
        process.stderr.write("keys gh wait: sleep failed\n");
        throw error;
      }
    }
  },
  probe: probeAgent,
  write: (line) => process.stdout.write(`${line}\n`),
};

export async function waitForAgents(
  options: WaitOptions,
  dependencies: Partial<Dependencies> = {},
  signal: AbortSignal = new AbortController().signal,
): Promise<number> {
  const deps = { ...defaults, ...dependencies };
  const agents: WaitAgent[] =
    options.target === "all" ? ["mine", "org"] : [options.target];
  const deadline = deps.now() + options.timeoutMinutes * 60_000;
  const last: Record<WaitAgent, WaitState> = {
    mine: "unknown",
    pat: "unknown",
    org: "unknown",
  };
  const finish = (code: number, result: string) => {
    deps.write(
      `keys gh wait: ${result}; ${agents.map((agent) => `${agent}=${last[agent]}`).join(" ")}`,
    );
    return code;
  };
  deps.write(
    `keys gh wait: waiting for ${agents.join(" and ")} (timeout ${options.timeoutMinutes} minutes)`,
  );
  for (;;) {
    if (signal.aborted)
      return finish(signal.reason === "SIGINT" ? 130 : 143, "interrupted");
    await Promise.all(
      agents.map(async (agent) => {
        last[agent] = await deps.probe(agent);
      }),
    );
    if (signal.aborted)
      return finish(signal.reason === "SIGINT" ? 130 : 143, "interrupted");
    const remaining = deadline - deps.now();
    if (remaining <= 0) return finish(10, "timed out");
    if (
      agents.every(
        (agent) => last[agent] === (agent === "mine" ? "unlocked" : "open"),
      )
    ) {
      return finish(0, "open");
    }
    await deps.sleep(Math.min(2000, remaining), signal);
  }
}

export async function waitMain(
  args: string[],
  dependencies: Partial<Dependencies> = {},
): Promise<number> {
  let options: WaitOptions;
  try {
    options = parseWaitArgs(args);
  } catch (error) {
    process.stderr.write(
      `keys gh wait: ${(error as Error).message}\n${USAGE}\n`,
    );
    return 64;
  }
  const controller = new AbortController();
  const interrupt = () => controller.abort("SIGINT");
  const terminate = () => controller.abort("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    return await waitForAgents(options, dependencies, controller.signal);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

if (import.meta.main) process.exit(await waitMain(process.argv.slice(2)));
