import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type {
  CallerChannel,
  CallerFacts,
  ProcChainEntry,
  ProcessChainInspection,
} from "../core/caller.ts";

export type ProcEntry = {
  comm: string;
  ppid: number;
};

export type ReadProcEntry = (pid: number) => ProcEntry | null;

export function readLinuxProcEntry(pid: number): ProcEntry | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const open = stat.indexOf("(");
    const close = stat.lastIndexOf(")");
    if (open === -1 || close <= open) return null;
    const comm = stat
      .slice(open + 1, close)
      .trim()
      .toLowerCase();
    const rest = stat
      .slice(close + 1)
      .trimStart()
      .split(/\s+/);
    const ppid = Number.parseInt(rest[1] ?? "", 10);
    if (!comm || !Number.isSafeInteger(ppid) || ppid < 0) return null;
    return { comm, ppid };
  } catch {
    return null;
  }
}

export function readDarwinProcEntry(pid: number): ProcEntry | null {
  try {
    const out = execFileSync(
      "/bin/ps",
      ["-o", "ppid=,comm=", "-p", String(pid)],
      {
        encoding: "utf8",
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    if (!out) return null;
    const match = /^\s*(\d+)\s+(.+)$/.exec(out);
    if (!match) return null;
    const ppid = Number.parseInt(match[1] ?? "", 10);
    const comm = basename((match[2] ?? "").trim()).toLowerCase();
    if (!comm || !Number.isSafeInteger(ppid) || ppid < 0) return null;
    return { comm, ppid };
  } catch {
    return null;
  }
}

export function collectProcessChain(options?: {
  pid?: number;
  readProc?: ReadProcEntry;
  platform?: string;
}): ProcessChainInspection {
  const platform = options?.platform ?? process.platform;
  const readProc =
    options?.readProc ??
    (platform === "darwin" ? readDarwinProcEntry : readLinuxProcEntry);
  let pid = options?.pid ?? process.pid;
  const visited = new Set<number>();
  const entries: ProcChainEntry[] = [];
  let visitedPid1 = false;

  for (let hop = 0; hop < 64 && pid > 0; hop++) {
    if (visited.has(pid)) {
      return { ok: false, reason: "process cycle" };
    }
    visited.add(pid);
    const entry = readProc(pid);
    if (entry === null) {
      return { ok: false, reason: `unreadable pid ${pid}` };
    }
    entries.push({ pid, comm: entry.comm, ppid: entry.ppid });
    if (pid === 1) visitedPid1 = true;
    if (entry.ppid === 0 || entry.ppid === pid) break;
    pid = entry.ppid;
  }

  let pid1Comm: string | null = null;
  if (!visitedPid1 && platform === "linux") {
    const pid1 = readProc(1);
    pid1Comm = pid1 ? pid1.comm : null;
  }

  return { ok: true, entries, pid1Comm };
}

export function collectCallerFacts(
  channel: CallerChannel,
  overrides: {
    env?: Record<string, string | undefined>;
    stdinIsTty?: boolean;
    stdoutIsTty?: boolean;
    pid?: number;
    readProc?: ReadProcEntry;
    platform?: string;
  } = {},
): CallerFacts {
  const env = overrides.env ?? process.env;
  const envNames = Object.entries(env)
    .filter(([, value]) => typeof value === "string" && value.length > 0)
    .map(([name]) => name);
  const platform = overrides.platform ?? process.platform;
  return {
    channel,
    stdinIsTty: overrides.stdinIsTty ?? process.stdin.isTTY === true,
    stdoutIsTty: overrides.stdoutIsTty ?? process.stdout.isTTY === true,
    envNames,
    processChain: collectProcessChain({
      ...(overrides.pid !== undefined ? { pid: overrides.pid } : {}),
      ...(overrides.readProc !== undefined
        ? { readProc: overrides.readProc }
        : {}),
      platform,
    }),
    platform,
  };
}
