import { lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const hostPlatform: NodeJS.Platform = process.platform;

export type AgentKind = "ghtkn" | "org" | "pat";
export type CommandResult = {
  status: number | null;
  stdout: string;
  timedOut?: boolean;
};
export type CommandRunner = (
  file: string,
  args: string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
) => CommandResult;
// Where launchd runs the agents on macOS. chezmoi renders the one value from
// is_private_machine and mac_role; TypeScript and shell only read it.
export type LaunchdDomain = "gui" | "user";
export type ServiceOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  uid?: number;
  run?: CommandRunner;
  domain?: LaunchdDomain | undefined;
  now?: () => number;
  sleep?: (ms: number) => void;
};

export const runCommand: CommandRunner = (file, args, timeout, env) => {
  const result = spawnSync(file, args, { encoding: "utf8", timeout, env });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    timedOut:
      (result.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT",
  };
};

export function agentUnit(kind: AgentKind): string {
  return kind === "ghtkn" ? "ghtkn-agent.service" : `gh-${kind}-agent.service`;
}

function agentLabel(kind: AgentKind): string {
  return `com.berlysia.gh-auth.${kind}-agent`;
}

// Why no fallback to "gui" for a missing or odd value: the agents may be
// running in the other domain, and a second set would share their sockets.
export function readLaunchdDomain(
  env: NodeJS.ProcessEnv = process.env,
): LaunchdDomain {
  if (!env.HOME) throw new Error("HOME is not set");
  const file = path.join(env.HOME, ".config/gh-auth/launchd-domain");
  let value: string;
  try {
    value = readFileSync(file, "utf8").replace(/\n$/, "");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new Error(`cannot read ${file}: ${code}; run chezmoi apply`);
  }
  if (value !== "gui" && value !== "user")
    throw new Error(`${file} must hold gui or user; run chezmoi apply`);
  return value;
}

export function inUserDomain(
  platform: NodeJS.Platform = hostPlatform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return platform === "darwin" && readLaunchdDomain(env) === "user";
}

/** The name messages use; throws when the launchd domain cannot be read. */
export function agentName(
  kind: AgentKind,
  options: ServiceOptions = {},
): string {
  if ((options.platform ?? hostPlatform) !== "darwin") return agentUnit(kind);
  return serviceDomain(options) === "user" ? agentLabel(kind) : agentUnit(kind);
}

export function serviceDomain(options: ServiceOptions): LaunchdDomain {
  return options.domain ?? readLaunchdDomain(options.env ?? process.env);
}

export function agentTarget(
  kind: AgentKind,
  domain: LaunchdDomain,
  uid = process.getuid?.(),
): string {
  if (uid === undefined) throw new Error("cannot determine uid for launchd");
  return `${domain}/${uid}/${agentLabel(kind)}`;
}

export function serviceCommand(
  kind: AgentKind,
  action: "restart" | "cap" | "stop-time",
  options: ServiceOptions = {},
): { file: string; args: string[] } {
  const platform = options.platform ?? hostPlatform;
  if (platform === "darwin") {
    const target = agentTarget(kind, serviceDomain(options), options.uid);
    return {
      file: "launchctl",
      args:
        action === "restart" ? ["kickstart", "-k", target] : ["print", target],
    };
  }
  if (platform !== "linux") throw new Error(`unsupported OS: ${platform}`);
  const args =
    action === "restart"
      ? ["restart"]
      : action === "cap"
        ? ["show", "-p", "RuntimeMaxUSec", "-p", "NeedDaemonReload"]
        : [
            "show",
            "--timestamp=unix",
            "-p",
            "ActiveEnterTimestamp",
            "-p",
            "RuntimeMaxUSec",
          ];
  return { file: "systemctl", args: ["--user", ...args, agentUnit(kind)] };
}

type RestartResult = { ok: true } | { ok: false; reason: string };

// launchctl's exit codes: no such job, and no such domain (no GUI session).
const ABSENT = new Set([113, 125]);
// Covers the plist's ExitTimeOut of 30 s.
const UNLOAD_TIMEOUT_MS = 35_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Why not kickstart alone: after a reboot without a GUI login nobody has
// registered the jobs. Why the gui job must be gone first: org and pat replace
// the socket file without asking, which would strand a token in the old agent.
function restartInUserDomain(
  kind: AgentKind,
  options: ServiceOptions,
  timeoutMs: number,
): RestartResult {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepSync;
  const label = agentLabel(kind);
  const old = agentTarget(kind, "gui", options.uid);
  const target = agentTarget(kind, "user", options.uid);
  const launchctl = (...args: string[]) =>
    (options.run ?? runCommand)("launchctl", args, timeoutMs, env);
  const exit = (result: CommandResult) =>
    result.timedOut ? "timed out" : `launchctl exit ${result.status}`;
  const failed = (what: string, result: CommandResult): RestartResult => ({
    ok: false,
    reason: `could not ${what} (${exit(result)})`,
  });
  const absent = (result: CommandResult) =>
    !result.timedOut && result.status !== null && ABSENT.has(result.status);
  const present = (result: CommandResult) =>
    !result.timedOut && result.status === 0;

  let left = launchctl("print", old);
  if (present(left)) {
    const deadline = now() + UNLOAD_TIMEOUT_MS;
    launchctl("bootout", old);
    left = launchctl("print", old);
    while (present(left)) {
      if (now() >= deadline)
        return {
          ok: false,
          reason: `${old} is still loaded; run chezmoi apply, then try again`,
        };
      sleep(200);
      left = launchctl("print", old);
    }
  }
  if (!absent(left)) return failed(`check ${old}`, left);

  let current = launchctl("print", target);
  if (absent(current)) {
    if (!env.HOME) return { ok: false, reason: "HOME is not set" };
    const started = launchctl(
      "bootstrap",
      path.dirname(target),
      path.join(env.HOME, "Library/LaunchAgents", `${label}.plist`),
    );
    if (present(started)) return { ok: true };
    // chezmoi apply may have registered it in between.
    current = launchctl("print", target);
    if (!present(current)) return failed(`bootstrap ${label}`, started);
  }
  if (!present(current)) return failed(`check ${label}`, current);
  const kicked = launchctl("kickstart", "-k", target);
  return present(kicked) ? { ok: true } : failed(`restart ${label}`, kicked);
}

export function restartAgent(
  kind: AgentKind,
  options: ServiceOptions = {},
  timeoutMs = 5_000,
): RestartResult {
  try {
    if (
      (options.platform ?? hostPlatform) === "darwin" &&
      serviceDomain(options) === "user"
    )
      return restartInUserDomain(kind, options, timeoutMs);
    const command = serviceCommand(kind, "restart", options);
    const result = (options.run ?? runCommand)(
      command.file,
      command.args,
      timeoutMs,
      options.env ?? process.env,
    );
    return result.status === 0 && !result.timedOut
      ? { ok: true }
      : {
          ok: false,
          reason: `could not restart ${agentUnit(kind)}${result.timedOut ? " (timed out)" : ""}`,
        };
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
}

export function agentServiceHint(
  kind: AgentKind,
  action: "start" | "restart",
  platform: NodeJS.Platform = hostPlatform,
): string {
  if (platform === "darwin")
    return `launchctl kickstart -k gui/$(id -u)/com.berlysia.gh-auth.${kind}-agent`;
  if (platform === "linux")
    return `systemctl --user ${action} ${kind === "pat" ? agentUnit(kind) : agentUnit(kind).replace(/\.service$/, "")}`;
  return `unsupported OS: ${platform}`;
}

/** What to run, in order, when an agent is stopped or does not answer. */
export function agentRecovery(
  kind: AgentKind,
  action: "start" | "restart",
  unlock: string,
  platform: NodeJS.Platform = hostPlatform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    // The unlock registers and restarts the job itself; kickstart alone fails
    // on a job nobody has registered since the reboot.
    if (inUserDomain(platform, env)) return unlock;
  } catch {
    return `chezmoi apply, then ${unlock}`;
  }
  return `${agentServiceHint(kind, action, platform)}, then ${unlock}`;
}

export function runtimeDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = hostPlatform,
): string {
  if (platform === "linux") {
    if (!env.XDG_RUNTIME_DIR) throw new Error("XDG_RUNTIME_DIR is not set");
    return path.join(env.XDG_RUNTIME_DIR, "gh-auth");
  }
  if (platform === "darwin") {
    if (!env.HOME) throw new Error("HOME is not set");
    return path.join(env.HOME, ".cache", "gh-auth", "run");
  }
  throw new Error(`unsupported OS: ${platform}`);
}

export function ensureRuntimeDir(dir: string, uid = process.getuid?.()): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (
    !stat.isDirectory() ||
    (stat.mode & 0o777) !== 0o700 ||
    (uid !== undefined && stat.uid !== uid)
  ) {
    throw new Error(`unsafe runtime directory: ${dir}`);
  }
}

export function coreLimitsZero(
  platform: NodeJS.Platform = hostPlatform,
  read: () => string = () => {
    if (platform === "linux") return readFileSync("/proc/self/limits", "utf8");
    const result = spawnSync("sh", ["-c", "ulimit -Sc && ulimit -Hc"], {
      encoding: "utf8",
    });
    if (result.status !== 0) throw new Error("cannot read core limits");
    return result.stdout;
  },
): boolean {
  if (platform !== "linux" && platform !== "darwin") return false;
  try {
    const text = read();
    const values =
      platform === "linux"
        ? text
            .split("\n")
            .find((line) => line.startsWith("Max core file size"))
            ?.replace("Max core file size", "")
            .trim()
            .split(/\s+/)
        : text.trim().split(/\s+/);
    return values?.[0] === "0" && values?.[1] === "0";
  } catch {
    return false;
  }
}

export type ProcessRecord = {
  pid: number;
  ppid: number;
  start: string;
  comm: string;
};

export type ProcessList =
  | { ok: true; records: ProcessRecord[] }
  | { ok: false; reason: string };

export function ptyCommand(
  ghtknPath: string,
  platform: NodeJS.Platform = hostPlatform,
): [string, ...string[]] {
  if (platform === "linux")
    return [
      "script",
      "-qec",
      `${ghtknPath} agent unlock --enable-refresh`,
      "/dev/null",
    ];
  if (platform === "darwin")
    return [
      "sh",
      "-c",
      'cat | exec script -q /dev/null "$@"',
      "sh",
      ghtknPath,
      "agent",
      "unlock",
      "--enable-refresh",
    ];
  throw new Error(`unsupported OS: ${platform}`);
}

export function scriptMissingHint(
  platform: NodeJS.Platform = hostPlatform,
): string {
  if (platform === "linux") return "`script` (util-linux) is not installed";
  if (platform === "darwin") return "`/usr/bin/script` was not found";
  return `unsupported OS: ${platform}`;
}

function procRecord(pid: number): ProcessRecord {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const end = stat.lastIndexOf(")");
  const fields = stat.slice(end + 2).split(" ");
  if (!fields[19]) throw new Error("unreadable process start time");
  return {
    pid,
    ppid: Number(fields[1]),
    start: fields[19],
    comm: stat.slice(stat.indexOf("(") + 1, end),
  };
}

// ps answers in milliseconds; the limit only stops a hung ps from blocking an unlock.
const PS_TIMEOUT_MS = 2_000;

export function listProcesses(
  platform: NodeJS.Platform = hostPlatform,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = PS_TIMEOUT_MS,
): ProcessList {
  try {
    if (platform === "darwin") {
      const result = spawnSync("ps", ["-A", "-o", "pid=,ppid=,lstart=,comm="], {
        encoding: "utf8",
        env: { ...env, LC_ALL: "C" },
        timeout: timeoutMs,
      });
      if (result.status !== 0) return { ok: false, reason: "ps failed" };
      return { ok: true, records: parsePs(result.stdout) };
    }
    if (platform !== "linux")
      return { ok: false, reason: `unsupported OS: ${platform}` };
    const records: ProcessRecord[] = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        records.push(procRecord(Number(entry)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return { ok: true, records };
  } catch {
    return { ok: false, reason: "could not list processes" };
  }
}

export function processStartTime(
  pid: number,
  platform: NodeJS.Platform = hostPlatform,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = PS_TIMEOUT_MS,
): string | null {
  try {
    if (platform === "linux") return procRecord(pid).start;
    if (platform !== "darwin") return null;
    const result = spawnSync(
      "ps",
      ["-p", String(pid), "-o", "pid=,ppid=,lstart=,comm="],
      {
        encoding: "utf8",
        env: { ...env, LC_ALL: "C" },
        timeout: timeoutMs,
      },
    );
    return result.status === 0
      ? (parsePs(result.stdout).find((record) => record.pid === pid)?.start ??
          null)
      : null;
  } catch {
    return null;
  }
}

export function parsePs(text: string): ProcessRecord[] {
  return text.split("\n").flatMap((line) => {
    const match = line.match(
      /^\s*(\d+)\s+(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+?)\s*$/,
    );
    return match
      ? [
          {
            pid: Number(match[1]),
            ppid: Number(match[2]),
            start: match[3] ?? "",
            comm: match[4] ?? "",
          },
        ]
      : [];
  });
}

export function findGhtknDescendant(
  root: number,
  records: ProcessRecord[],
): { pid: number; start: string } | null {
  const descendants = new Set([root]);
  let previous = 0;
  while (previous !== descendants.size) {
    previous = descendants.size;
    for (const record of records) {
      if (descendants.has(record.ppid)) descendants.add(record.pid);
    }
  }
  const matches = records.filter(
    (record) =>
      record.pid !== root &&
      descendants.has(record.pid) &&
      path.basename(record.comm) === "ghtkn",
  );
  const match = matches[0];
  return matches.length === 1 && match
    ? { pid: match.pid, start: match.start }
    : null;
}
