import { existsSync } from "node:fs";
import path from "node:path";
import type {
  CommandResult,
  CommandRunner,
} from "../../gh-auth/lib/platform.ts";
import { runCommand } from "../../gh-auth/lib/platform.ts";

// The launchd job that runs the fixed agent on a Mac (ADR-0107). The job
// lives in the user domain: it must run with nobody at the screen.
export const LABEL = "com.berlysia.ssh-route.agent";

export type LaunchdOptions = {
  env?: NodeJS.ProcessEnv;
  uid?: number;
  run?: CommandRunner;
  now?: () => number;
  sleep?: (ms: number) => void;
  exists?: (file: string) => boolean;
};

export type LaunchdResult = { ok: true } | { ok: false; reason: string };

// One launchctl call may take this long; a hung launchd must not hang keys ssh.
const LAUNCHCTL_TIMEOUT_MS = 5_000;
// Exit codes of `launchctl print` that mean "not registered": no such job, and
// no such domain. gh-auth reads 125 the same way (platform.ts). The output's
// wording is never parsed.
const ABSENT = new Set([113, 125]);

const DEFAULT_WAIT_SECONDS = 10;
const WAIT_INTERVAL_MS = 200;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function describe(result: CommandResult): string {
  return result.timedOut ? "timed out" : `launchctl exit ${result.status}`;
}

type Job = {
  target: string;
  domain: string;
  plist: string;
  launchctl: (...args: string[]) => CommandResult;
  exists: (file: string) => boolean;
};

function jobOf(options: LaunchdOptions): Job | LaunchdResult {
  const env = options.env ?? process.env;
  const home = env.HOME ?? "";
  if (home === "") return { ok: false, reason: "HOME is not set" };
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) return { ok: false, reason: "the user id is unknown" };
  const domain = `user/${uid}`;
  return {
    domain,
    target: `${domain}/${LABEL}`,
    plist: path.join(home, "Library/LaunchAgents", `${LABEL}.plist`),
    launchctl: (...args) =>
      (options.run ?? runCommand)("launchctl", args, LAUNCHCTL_TIMEOUT_MS, env),
    exists: options.exists ?? existsSync,
  };
}

const isJob = (value: Job | LaunchdResult): value is Job => "target" in value;

type State = "registered" | "absent" | { failed: string };

function stateOf(job: Job): State {
  const printed = job.launchctl("print", job.target);
  if (!printed.timedOut && printed.status === 0) return "registered";
  if (
    !printed.timedOut &&
    printed.status !== null &&
    ABSENT.has(printed.status)
  )
    return "absent";
  return { failed: `could not check ${LABEL} (${describe(printed)})` };
}

function bootstrap(job: Job): LaunchdResult {
  // Without the plist there is nothing to register; chezmoi apply writes it.
  if (!job.exists(job.plist)) {
    return {
      ok: false,
      reason: `${job.plist} does not exist; run chezmoi apply`,
    };
  }
  const started = job.launchctl("bootstrap", job.domain, job.plist);
  if (!started.timedOut && started.status === 0) return { ok: true };
  // chezmoi apply may have registered the job between the check and here.
  if (stateOf(job) === "registered") return { ok: true };
  return {
    ok: false,
    reason: `could not bootstrap ${LABEL} (${describe(started)})`,
  };
}

export type JobState =
  | { ok: true; state: "registered" | "absent" }
  | { ok: false; reason: string };

// Whether launchd knows the job; nothing is started or registered.
export function jobState(options: LaunchdOptions = {}): JobState {
  const job = jobOf(options);
  if (!isJob(job))
    return { ok: false, reason: job.ok ? "unknown" : job.reason };
  const state = stateOf(job);
  return typeof state === "string"
    ? { ok: true, state }
    : { ok: false, reason: state.failed };
}

// Registers the job when it is not registered yet.
export function ensureRegistered(options: LaunchdOptions = {}): LaunchdResult {
  const job = jobOf(options);
  if (!isJob(job)) return job;
  const state = stateOf(job);
  if (state === "registered") return { ok: true };
  if (state === "absent") return bootstrap(job);
  return { ok: false, reason: state.failed };
}

// Starts the job over: a registered job is kicked (its agent loses every key
// it held), a missing one is registered.
export function restartJob(options: LaunchdOptions = {}): LaunchdResult {
  const job = jobOf(options);
  if (!isJob(job)) return job;
  const state = stateOf(job);
  if (state === "absent") return bootstrap(job);
  if (state !== "registered") return { ok: false, reason: state.failed };
  const kicked = job.launchctl("kickstart", "-k", job.target);
  return !kicked.timedOut && kicked.status === 0
    ? { ok: true }
    : { ok: false, reason: `could not restart ${LABEL} (${describe(kicked)})` };
}

// Polls until `answers()` is true, every 200 ms, for at most
// SSHK_AGENT_WAIT_SECONDS (default 10). The clock and the sleep are injected so
// that tests do not wait.
export function waitForAgent(
  answers: () => boolean,
  options: Pick<LaunchdOptions, "env" | "now" | "sleep"> = {},
): LaunchdResult {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepSync;
  const raw = (options.env ?? process.env).SSHK_AGENT_WAIT_SECONDS ?? "";
  const seconds = /^[1-9]\d*$/.test(raw) ? Number(raw) : DEFAULT_WAIT_SECONDS;
  const deadline = now() + seconds * 1000;
  for (;;) {
    if (answers()) return { ok: true };
    const left = deadline - now();
    if (left <= 0) {
      return {
        ok: false,
        reason: `the agent did not answer within ${seconds} seconds`,
      };
    }
    sleep(Math.min(WAIT_INTERVAL_MS, left));
  }
}
