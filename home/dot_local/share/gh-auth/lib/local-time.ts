import { readFileSync } from "node:fs";
import path from "node:path";
import {
  hostPlatform,
  runCommand,
  runtimeDir,
  serviceCommand,
  type AgentKind,
  type ServiceOptions,
} from "./platform.ts";
import { parseTimespanUsec } from "./runtime-cap.ts";

// Times shown to the user, in the system time zone (TZ, else /etc/localtime,
// as Intl resolves it): "2026-11-06 22:30 JST". A zone Intl cannot resolve
// falls back to UTC, labelled "UTC".

function resolvedZone(timeZone?: string): string {
  try {
    const zone =
      timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone;
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return zone;
  } catch {
    return "UTC";
  }
}

export function formatLocalTime(date: Date, timeZone?: string): string {
  if (Number.isNaN(date.getTime())) return "unknown time";
  const zone = resolvedZone(timeZone);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  // en-US names Asia/Tokyo "GMT+9"; the common abbreviation reads better.
  const name = get("timeZoneName");
  const label = zone === "Asia/Tokyo" && name === "GMT+9" ? "JST" : name;
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")} ${label}`;
}

export function formatIsoLocal(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : formatLocalTime(date, timeZone);
}

// When a unit's RuntimeMaxSec ends: systemd counts it from the unit's own
// start, and the unlock tools restart the unit before unlocking, so the
// unlock's finish time plus N would be late. null when systemd cannot say.
export function parseStopTime(showOutput: string): Date | null {
  const props = new Map<string, string>();
  for (const line of showOutput.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) props.set(line.slice(0, i), line.slice(i + 1).trim());
  }
  const started = /^@(\d+)$/.exec(props.get("ActiveEnterTimestamp") ?? "");
  const cap = parseTimespanUsec(props.get("RuntimeMaxUSec") ?? "");
  if (!started?.[1] || typeof cap !== "number") return null;
  return new Date(Number(started[1]) * 1000 + Math.floor(cap / 1000));
}

export function readStopTime(
  kind: AgentKind,
  options: ServiceOptions = {},
): Date | null {
  try {
    const platform = options.platform ?? hostPlatform;
    const env = options.env ?? process.env;
    if (platform === "darwin") {
      const text = readFileSync(
        path.join(runtimeDir(env, platform), `${kind}.stop-at`),
        "utf8",
      ).trim();
      if (!/^\d+$/.test(text)) return null;
      const date = new Date(Number(text) * 1000);
      return Number.isNaN(date.getTime()) ? null : date;
    }
    const command = serviceCommand(kind, "stop-time", options);
    const show = (options.run ?? runCommand)(
      command.file,
      command.args,
      2_000,
      env,
    );
    return show.status === 0 ? parseStopTime(show.stdout) : null;
  } catch {
    return null;
  }
}

// "(450 min, until 2026-11-06 22:30 JST)", or "(450 min)" without a time.
export function lifetimeNote(minutes: number, stop: Date | null): string {
  return stop
    ? `(${minutes} min, until ${formatLocalTime(stop)})`
    : `(${minutes} min)`;
}
