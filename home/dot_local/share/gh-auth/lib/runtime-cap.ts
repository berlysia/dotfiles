// Checks that a running agent unit still carries the lifetime cap from
// config.json. A drop-in or `systemctl --user set-property RuntimeMaxSec=`
// can lift it; reading it after the restart and right before unlocking
// catches both.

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
