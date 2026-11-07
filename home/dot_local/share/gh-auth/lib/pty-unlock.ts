import { spawn } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";

// Types a passphrase into `ghtkn agent unlock`, which reads only from a
// terminal, by running it under util-linux `script` (a pseudo-terminal).
// The passphrase is written once, right after ghtkn's prompt; it never goes
// into argv, the environment, a file, the screen or a reason string, and the
// child's output is used only to spot the prompt.

export type PtyUnlockResult =
  | { kind: "unlocked" }
  | { kind: "rejected"; code: number }
  | { kind: "second-prompt" }
  | { kind: "timeout" }
  | { kind: "cannot-start" };

export type PtyUnlockOptions = {
  ghtknPath: string;
  passphrase: string;
  promptTimeoutMs?: number;
  finishTimeoutMs?: number;
  killGraceMs?: number;
  env?: NodeJS.ProcessEnv;
};

// Recorded in research §5.11 (ghtkn 0.4.3). Only the unlock prompt gets the
// passphrase; the first-use prompts mean the key file is missing, which the
// caller handles by typing by hand.
const UNLOCK_PROMPT = /Enter the agent passphrase:\s*$/;
const OTHER_PROMPT =
  /(Enter a new agent passphrase|Confirm the agent passphrase):\s*$/;
const SAFE_PATH = /^[A-Za-z0-9/._-]+$/;

// Terminal escape sequences (colour, cursor) are dropped so the prompt match
// sees text only. Built from the ESC code so the source has no control char.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

function childrenOf(pid: number): number[] {
  const kids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (ppid === pid) kids.push(Number(entry));
    } catch {
      // the process ended while we looked
    }
  }
  return kids;
}

function startTimeOf(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

function commOf(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch {
    return "";
  }
}

// `script` runs `sh -c`, which runs ghtkn in its own session (research §5.11),
// so a signal to script's process group does not reach it; find it by name.
function findGhtkn(scriptPid: number): { pid: number; start: string } | null {
  const queue = childrenOf(scriptPid);
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    if (commOf(pid) === "ghtkn") {
      const start = startTimeOf(pid);
      return start ? { pid, start } : null;
    }
    queue.push(...childrenOf(pid));
  }
  return null;
}

export function ptyUnlock(options: PtyUnlockOptions): Promise<PtyUnlockResult> {
  const promptTimeoutMs = options.promptTimeoutMs ?? 10_000;
  const finishTimeoutMs = options.finishTimeoutMs ?? 15_000;
  const killGraceMs = options.killGraceMs ?? 2_000;
  if (!SAFE_PATH.test(options.ghtknPath)) {
    return Promise.resolve({ kind: "cannot-start" });
  }

  return new Promise((resolve) => {
    let settled = false;
    let written = false;
    let tail = "";
    let ghtkn: { pid: number; start: string } | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watcher: ReturnType<typeof setInterval> | undefined;

    // Registered before the spawn: the child can report itself ready while
    // this process is still between fork and the next statement, and a signal
    // in that gap would otherwise kill this process without stopping the child.
    // The handler runs on a later tick, after `stop` below is initialized.
    const onSignal = (signal: NodeJS.Signals) => {
      void stop().then(() => process.exit(signal === "SIGINT" ? 130 : 143));
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        "script",
        [
          "-qec",
          `${options.ghtknPath} agent unlock --enable-refresh`,
          "/dev/null",
        ],
        {
          env: options.env ?? process.env,
          stdio: ["pipe", "pipe", "pipe"],
          detached: true,
        },
      );
    } catch {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      resolve({ kind: "cannot-start" });
      return;
    }
    let exitCode: number | null = null;
    const exitedPromise = new Promise<void>((done) => {
      child.on("exit", (code) => {
        exitCode = code;
        done();
      });
      // A spawn failure (no `script`) emits only "error", never "exit".
      child.on("error", () => done());
    });

    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // already gone
      }
    };
    const killGhtkn = () => {
      if (ghtkn && startTimeOf(ghtkn.pid) === ghtkn.start) {
        try {
          process.kill(ghtkn.pid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    };

    // Waits that clear their timer, so a settled race leaves nothing pending.
    const within = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> => {
      let t: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        p,
        new Promise<T>((r) => {
          t = setTimeout(() => r(fallback), ms);
        }),
      ]).finally(() => clearTimeout(t));
    };

    const stop = async () => {
      child.stdin?.end();
      if (child.pid === undefined) return;
      killGroup("SIGTERM");
      const graceful = await within(
        exitedPromise.then(() => true),
        killGraceMs,
        false,
      );
      killGhtkn();
      if (!graceful) killGroup("SIGKILL");
      await within(exitedPromise, 5_000, undefined);
    };

    const finish = async (result: PtyUnlockResult, needStop: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (watcher) clearInterval(watcher);
      if (needStop) await stop();
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      resolve(result);
    };

    child.on("error", () => void finish({ kind: "cannot-start" }, true));

    // Record ghtkn's pid early, while script is still its ancestor.
    watcher = setInterval(() => {
      if (ghtkn === null && child.pid !== undefined)
        ghtkn = findGhtkn(child.pid);
    }, 20);
    timer = setTimeout(
      () => void finish({ kind: "timeout" }, true),
      promptTimeoutMs,
    );

    const onOutput = (chunk: Buffer) => {
      if (settled) return;
      tail = stripAnsi(tail + chunk.toString("utf8")).slice(-512);
      if (!written && UNLOCK_PROMPT.test(tail)) {
        written = true;
        tail = "";
        child.stdin?.write(`${options.passphrase}\n`);
        if (timer) clearTimeout(timer);
        timer = setTimeout(
          () => void finish({ kind: "timeout" }, true),
          finishTimeoutMs,
        );
        return;
      }
      if (UNLOCK_PROMPT.test(tail) || OTHER_PROMPT.test(tail)) {
        void finish(
          written ? { kind: "second-prompt" } : { kind: "cannot-start" },
          true,
        );
      }
    };
    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);

    void exitedPromise.then(() => {
      if (settled) return;
      if (!written) {
        void finish({ kind: "cannot-start" }, false);
        return;
      }
      void finish(
        exitCode === 0
          ? { kind: "unlocked" }
          : { kind: "rejected", code: exitCode ?? 1 },
        false,
      );
    });
  });
}
