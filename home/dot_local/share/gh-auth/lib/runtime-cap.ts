// Checks that a running agent unit still carries the lifetime cap from
// config.json. A drop-in or `systemctl --user set-property RuntimeMaxSec=`
// can lift it; reading it after the restart and right before unlocking
// catches both.
import {
  agentName,
  agentTarget,
  agentUnit,
  hostPlatform,
  runCommand,
  serviceCommand,
  serviceDomain,
  type AgentKind,
  type ServiceOptions,
} from "./platform.ts";
import path from "node:path";

const UNIT_USEC = {
  us: 1,
  ms: 1_000,
  s: 1_000_000,
  min: 60_000_000,
  h: 3_600_000_000,
  d: 86_400_000_000,
  w: 604_800_000_000,
  month: 2_629_800_000_000,
  y: 31_557_600_000_000,
} as const;
type TimeUnit = keyof typeof UNIT_USEC;

// systemctl show prints USec properties in systemd's timespan form
// ("7h 30min", "2min", "infinity"), not as a plain number.
export function parseTimespanUsec(text: string): number | "infinity" | null {
  const value = text.trim();
  if (value === "infinity") return "infinity";
  if (/^\d+$/.test(value)) return Number(value);
  const parts = value.split(/\s+/);
  let total = 0;
  for (const part of parts) {
    const m = /^(\d+(?:\.\d+)?)(us|ms|s|min|h|d|w|month|y)$/.exec(part);
    if (!m) return null;
    total += Number(m[1]) * UNIT_USEC[m[2] as TimeUnit];
  }
  return parts.length > 0 ? Math.round(total) : null;
}

export type RuntimeCapResult = { ok: true } | { ok: false; reason: string };

export function checkLaunchdCap(
  text: string,
  kind: AgentKind,
  env: NodeJS.ProcessEnv = process.env,
): RuntimeCapResult {
  if (!env.HOME) return { ok: false, reason: "HOME is not set" };
  const bun = path.join(env.HOME, ".local/share/mise/shims/bun");
  const expected = [
    bun,
    path.join(env.HOME, ".local/share/gh-auth/lifetime.ts"),
    kind,
  ];
  const lines = text
    .trim()
    .split("\n")
    .map((line) => line.trim());
  let depth = 0;
  let program: string | undefined;
  let args: string[] | undefined;
  let inArgs = false;
  let closed = false;
  for (const line of lines) {
    if (closed && line !== "")
      return { ok: false, reason: "unexpected text after launchctl job" };
    // launchctl opens keyed blocks with ` = {` and dictionaries nested in
    // them (LWCR's "reqs") with ` => {`; counting only the first closes the
    // job one brace early.
    if (line.endsWith(" = {") || line.endsWith(" => {")) {
      if (depth === 1 && line === "arguments = {") {
        if (args)
          return {
            ok: false,
            reason: "duplicate arguments in launchctl print",
          };
        args = [];
        inArgs = true;
      } else if (inArgs)
        return { ok: false, reason: "nested launchctl arguments" };
      depth++;
    } else if (line === "}") {
      if (depth === 2 && inArgs) inArgs = false;
      depth--;
      if (depth === 0) closed = true;
      if (depth < 0) return { ok: false, reason: "unbalanced launchctl print" };
    } else if (inArgs) args?.push(line);
    else if (depth === 1 && line.startsWith("program = ")) {
      if (program !== undefined)
        return { ok: false, reason: "duplicate program in launchctl print" };
      program = line.slice("program = ".length);
    }
  }
  if (depth !== 0 || !closed || !args || !program)
    return {
      ok: false,
      reason: "incomplete launchctl print: expected program and arguments",
    };
  if (
    program !== bun ||
    args.length !== expected.length ||
    args.some((arg, i) => arg !== expected[i])
  )
    return {
      ok: false,
      reason: "loaded program or arguments do not match the gh-auth supervisor",
    };
  return { ok: true };
}

export function runtimeCapHint(
  kind: AgentKind,
  options: ServiceOptions = {},
): string {
  if ((options.platform ?? hostPlatform) === "darwin")
    return `inspect 'launchctl print ${agentTarget(kind, serviceDomain(options), options.uid)}' and reload the expected plist with chezmoi apply`;
  const unit = agentUnit(kind);
  return `remove drop-ins under ~/.config/systemd/user/${unit}.d/ and run 'systemctl --user revert ${unit}' then 'chezmoi apply'`;
}

export function readRuntimeCap(
  kind: AgentKind,
  minutes: number,
  options: ServiceOptions = {},
  timeoutMs = 5_000,
): RuntimeCapResult {
  const darwin = (options.platform ?? hostPlatform) === "darwin";
  let result: RuntimeCapResult;
  let hint = "";
  try {
    if (darwin) hint = `; ${runtimeCapHint(kind, options)}`;
    const command = serviceCommand(kind, "cap", options);
    const show = (options.run ?? runCommand)(
      command.file,
      command.args,
      timeoutMs,
      options.env ?? process.env,
    );
    result =
      show.status !== 0 || show.timedOut
        ? {
            ok: false,
            reason: `could not ${darwin ? "print" : "show"} ${agentName(kind, options)}${show.timedOut ? " (timed out)" : ""}`,
          }
        : darwin
          ? checkLaunchdCap(show.stdout, kind, options.env)
          : checkRuntimeCap(show.stdout, minutes);
  } catch (error) {
    result = { ok: false, reason: (error as Error).message };
  }
  return result.ok ? result : { ok: false, reason: `${result.reason}${hint}` };
}

export function checkRuntimeCap(
  showOutput: string,
  expectedMinutes: number,
): RuntimeCapResult {
  const props = new Map<string, string>();
  for (const line of showOutput.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) props.set(line.slice(0, i), line.slice(i + 1));
  }
  const reload = props.get("NeedDaemonReload");
  if (reload !== "no") {
    return {
      ok: false,
      reason:
        reload === "yes"
          ? "the unit has changes systemd has not loaded (NeedDaemonReload=yes)"
          : "NeedDaemonReload is missing from systemctl show",
    };
  }
  const raw = props.get("RuntimeMaxUSec");
  if (raw === undefined) {
    return {
      ok: false,
      reason: "RuntimeMaxUSec is missing from systemctl show",
    };
  }
  const usec = parseTimespanUsec(raw);
  const expected = expectedMinutes * UNIT_USEC.min;
  if (usec !== expected) {
    return {
      ok: false,
      reason: `RuntimeMaxUSec is ${raw}, not the configured ${expectedMinutes}min`,
    };
  }
  return { ok: true };
}
