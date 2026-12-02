import { spawn } from "node:child_process";
import {
  findGhtknDescendant,
  hostPlatform,
  listProcesses,
  processStartTime,
  ptyCommand,
  type ProcessList,
} from "./platform.ts";

// The secret travels once over stdin, after the prompt and pid identification.
// Child output is inspected only for prompts and is never forwarded.
export const PTY_IDENTIFY_EXIT = 9;
export const PTY_STOP_EXIT = 10;
export type AgentResetResult = { ok: true } | { ok: false; reason: string };
export type PtyUnlockResult =
  | { kind: "unlocked" }
  | { kind: "rejected"; code: number }
  | { kind: "second-prompt" }
  | { kind: "timeout" }
  | { kind: "cancelled" }
  | { kind: "not-identified" }
  | { kind: "not-stopped" }
  | { kind: "cannot-start" };
export type PtyUnlockOptions = {
  ghtknPath: string;
  passphrase: string;
  promptTimeoutMs?: number;
  finishTimeoutMs?: number;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
  listProcesses?: () => ProcessList;
  startTime?: (pid: number) => string | null;
  kill?: typeof process.kill;
  restartAgent?: () => Promise<AgentResetResult>;
};

const UNLOCK_PROMPT = /Enter the agent passphrase:\s*$/;
const OTHER_PROMPT =
  /(Enter a new agent passphrase|Confirm the agent passphrase):\s*$/;
const SAFE_PATH = /^[A-Za-z0-9/._-]+$/;
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export function ptyUnlock(options: PtyUnlockOptions): Promise<PtyUnlockResult> {
  const platform = options.platform ?? hostPlatform;
  const env = options.env ?? process.env;
  const list = options.listProcesses ?? (() => listProcesses(platform, env));
  const startTime =
    options.startTime ?? ((pid) => processStartTime(pid, platform, env));
  const kill = options.kill ?? process.kill.bind(process);
  const killGraceMs = options.killGraceMs ?? 2_000;
  if (!SAFE_PATH.test(options.ghtknPath))
    return Promise.resolve({ kind: "cannot-start" });
  let command: [string, ...string[]];
  try {
    command = ptyCommand(options.ghtknPath, platform);
  } catch {
    return Promise.resolve({ kind: "cannot-start" });
  }

  return new Promise((resolve) => {
    let finishing: Promise<PtyUnlockResult> | undefined;
    let written = false;
    let tail = "";
    let ghtkn: { pid: number; start: string } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watcher: ReturnType<typeof setInterval> | undefined;
    let child: ReturnType<typeof spawn>;
    const onSignal = (signal: NodeJS.Signals) => {
      void finish({ kind: "cancelled" }, true).then((result) => {
        process.exit(
          result.kind === "not-stopped"
            ? PTY_STOP_EXIT
            : signal === "SIGINT"
              ? 130
              : 143,
        );
      });
    };
    const onAbort = () => {
      void finish({ kind: "cancelled" }, true);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      child = spawn(command[0], command.slice(1), {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
    } catch {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      resolve({ kind: "cannot-start" });
      return;
    }
    let exitCode: number | null = null;
    let hasExited = false;
    const exited = new Promise<void>((done) => {
      child.once("exit", (code) => {
        hasExited = true;
        exitCode = code;
        done();
      });
      child.once("error", () => {
        hasExited = true;
        done();
      });
    });
    const within = async (promise: Promise<void>, ms: number) => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        promise,
        new Promise<void>((done) => {
          timeout = setTimeout(done, ms);
        }),
      ]).finally(() => clearTimeout(timeout));
    };
    const group = (signal: NodeJS.Signals) => {
      if (child.pid === undefined || hasExited) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        /* already gone */
      }
    };
    const stop = async (): Promise<boolean> => {
      child.stdin?.end();
      if (ghtkn && startTime(ghtkn.pid) === ghtkn.start) {
        try {
          kill(ghtkn.pid, "SIGKILL");
        } catch {
          /* confirm below */
        }
      }
      // script must be allowed to reap its child before probing kill -0.
      const deadline = Date.now() + killGraceMs;
      let alive = false;
      if (ghtkn) {
        do {
          try {
            kill(ghtkn.pid, 0);
            alive = true;
          } catch (error) {
            alive = (error as NodeJS.ErrnoException).code !== "ESRCH";
          }
          if (!alive || Date.now() >= deadline) break;
          await sleep(20);
        } while (Date.now() < deadline);
      }
      group("SIGTERM");
      await within(exited, killGraceMs);
      group("SIGKILL");
      await within(exited, 5_000);
      if (written) {
        let reset: AgentResetResult;
        try {
          reset = options.restartAgent
            ? await options.restartAgent()
            : { ok: false, reason: "agent restart is not configured" };
        } catch {
          reset = { ok: false, reason: "agent restart or locked check failed" };
        }
        process.stderr.write(
          reset.ok
            ? "keys gh unlock mine: agent closed after stopping the unlock\n"
            : `keys gh unlock mine: ${reset.reason}; run 'keys gh lock mine'\n`,
        );
      }
      return !alive;
    };
    const finish = (
      result: PtyUnlockResult,
      needStop: boolean,
    ): Promise<PtyUnlockResult> => {
      if (finishing) return finishing;
      clearTimeout(timer);
      clearInterval(watcher);
      finishing = (async () => {
        if (needStop && !(await stop()) && written)
          result = { kind: "not-stopped" };
        if (written && result.kind === "cannot-start")
          result = { kind: "cancelled" };
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
        options.signal?.removeEventListener("abort", onAbort);
        resolve(result);
        return result;
      })();
      return finishing;
    };
    child.once("error", () => {
      void finish({ kind: "cannot-start" }, true);
    });
    child.stdin?.on("error", () => {
      void finish({ kind: "cannot-start" }, true);
    });
    // Capture early too, to clean up a child that never prints its prompt.
    let bridgeOnly = false;
    watcher = setInterval(() => {
      if (child.pid === undefined) return;
      const result = list();
      if (!result.ok) return;
      if (!ghtkn) ghtkn = findGhtknDescendant(child.pid, result.records);
      if (platform === "darwin") {
        const children = result.records.filter(
          (record) => record.ppid === child.pid,
        );
        const onlyCat =
          children.length > 0 &&
          children.every(
            (record) => record.comm.endsWith("/cat") || record.comm === "cat",
          );
        // Once script exits, close the bridge input so sh can reap cat
        // and report script's exit status, whether or not it prompted.
        if (bridgeOnly && onlyCat) child.stdin?.end();
        bridgeOnly = onlyCat;
      }
    }, 20);
    timer = setTimeout(() => {
      void finish({ kind: "timeout" }, true);
    }, options.promptTimeoutMs ?? 10_000);
    const onOutput = (chunk: Buffer) => {
      if (finishing) return;
      tail = (tail + chunk.toString("utf8")).replace(ANSI, "").slice(-512);
      if (!written && UNLOCK_PROMPT.test(tail)) {
        const result = list();
        const identified =
          result.ok && child.pid !== undefined
            ? findGhtknDescendant(child.pid, result.records)
            : null;
        if (!identified) {
          void finish({ kind: "not-identified" }, true);
          return;
        }
        ghtkn = identified;
        written = true;
        tail = "";
        // BSD script queues input but injects VEOF immediately on stdin EOF.
        // Keep the bridge open until script exits so EOF cannot overtake it.
        child.stdin?.write(`${options.passphrase}\n`);
        clearTimeout(timer);
        timer = setTimeout(() => {
          void finish({ kind: "timeout" }, true);
        }, options.finishTimeoutMs ?? 15_000);
        return;
      }
      if (UNLOCK_PROMPT.test(tail) || OTHER_PROMPT.test(tail))
        void finish(
          written ? { kind: "second-prompt" } : { kind: "cannot-start" },
          true,
        );
    };
    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();
    void exited.then(() => {
      if (finishing) return;
      void finish(
        !written
          ? { kind: "cannot-start" }
          : exitCode === 0
            ? { kind: "unlocked" }
            : { kind: "rejected", code: exitCode ?? 1 },
        false,
      );
    });
  });
}
