import { isRecord } from "./lib.ts";
import {
  DURATIONS,
  type Observation,
  type ProviderId,
  type ProviderState,
  type WindowId,
} from "./history-types.ts";

export function unavailable(
  now: number,
  reason: string,
  status: ProviderState["status"] = "unavailable",
): ProviderState {
  return {
    checkedAt: now,
    status,
    reason,
    activeWindows: [],
    windows: [],
    exhausted: false,
  };
}
function percent(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new Error("invalid_data");
  return value;
}
function reset(value: unknown, numericScale = 1): number | null {
  if (value == null) return null;
  const ms =
    typeof value === "number"
      ? value * numericScale
      : typeof value === "string"
        ? Date.parse(value)
        : NaN;
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 8_640_000_000_000_000)
    throw new Error("invalid_data");
  return ms;
}

export function normalizeCurrent(
  provider: ProviderId,
  data: Record<string, unknown>,
  now: number,
): ProviderState {
  if (
    data.supported === false ||
    data.unsupported === true ||
    data.status === "unsupported" ||
    data.code === "unsupported"
  )
    return unavailable(now, "unsupported", "unsupported");
  const windows: Observation[] = [];
  const add = (
    id: WindowId,
    used: unknown,
    resetsAt: number | null,
    durationMs: number | null,
    limited = false,
  ) => {
    windows.push({
      provider,
      id,
      durationMs,
      sampledAt: now,
      usedPercent: percent(used),
      resetsAt,
      estimated: provider === "opencode-go" && data.estimated === true,
      ...(limited ? { limited: true } : {}),
    });
  };
  let refused = false;
  let unmetered: true | undefined;
  if (provider === "claude") {
    if (!("five_hour" in data) && !("seven_day" in data))
      throw new Error("invalid_data");
    for (const id of ["five_hour", "seven_day"] as const) {
      const row = data[id];
      if (row == null) continue;
      if (!isRecord(row)) throw new Error("invalid_data");
      add(id, row.utilization, reset(row.resets_at), DURATIONS[id]);
    }
  } else if (provider === "codex") {
    if (!isRecord(data.rateLimits)) throw new Error("invalid_data");
    for (const key of ["primary", "secondary"]) {
      const row = data.rateLimits[key];
      if (row == null) continue;
      if (
        !isRecord(row) ||
        typeof row.windowDurationMins !== "number" ||
        !Number.isSafeInteger(row.windowDurationMins) ||
        row.windowDurationMins <= 0
      )
        throw new Error("invalid_data");
      const mins = row.windowDurationMins;
      const id =
        mins === 300
          ? "five_hour"
          : mins === 10_080
            ? "seven_day"
            : (`minutes_${mins}` as const);
      add(id, row.usedPercent, reset(row.resetsAt, 1000), mins * 60_000);
    }
    refused = data.ordinaryUsageAllowed === false;
  } else if (provider === "cursor") {
    if (!isRecord(data.planInfo) || !isRecord(data.periodUsage))
      throw new Error("invalid_data");
    const plan = data.planInfo;
    const period = data.periodUsage;
    if (plan.includedUsagePeriod !== "INCLUDED_USAGE_PERIOD_WEEKLY")
      return unavailable(now, "unknown_window", "unsupported");
    if (!isRecord(period.planUsage)) throw new Error("invalid_data");
    const raw = plan.includedUsageResetsAt ?? period.billingCycleEnd;
    const resetsAt =
      raw == null ? null : reset(typeof raw === "string" ? Number(raw) : raw);
    add(
      "seven_day",
      period.planUsage.totalPercentUsed,
      resetsAt,
      DURATIONS.seven_day,
    );
  } else if (provider === "opencode-go") {
    if (typeof data.estimated !== "boolean") throw new Error("invalid_data");
    for (const [key, id] of [
      ["fiveHour", "five_hour"],
      ["weekly", "seven_day"],
      ["monthly", "monthly"],
    ] as const) {
      const row = data[key];
      if (data.estimated === false) {
        if (!isRecord(row) || typeof row.limited !== "boolean")
          throw new Error("invalid_data");
        add(
          id,
          row.usedPercent,
          reset(row.resetsAt),
          DURATIONS[id],
          row.limited,
        );
        continue;
      }
      if (
        !isRecord(row) ||
        typeof row.limitUsd !== "number" ||
        !Number.isFinite(row.limitUsd) ||
        row.limitUsd <= 0
      )
        throw new Error("invalid_data");
      const used = percent(row.usedUsd);
      // No first use exists in an unused rolling window.
      add(
        id,
        (used / row.limitUsd) * 100,
        used === 0 ? null : reset(row.resetsAt),
        DURATIONS[id],
      );
    }
  } else {
    if (data.configured !== true) return unavailable(now, "not_configured");
    refused = data.status === 429;
    if (refused || (data.status === 200 && data.hasModel === true))
      unmetered = true;
  }
  return {
    checkedAt: now,
    status: "supported",
    reason: windows.length ? "observed" : "no_windows",
    activeWindows: windows.map((w) => w.id),
    windows,
    exhausted:
      refused || windows.some((w) => w.limited || w.usedPercent >= 100),
    refused,
    ...(unmetered ? { unmetered } : {}),
  };
}

export function toSummary(state: ProviderState) {
  const goWindows = state.windows.filter(
    (row) => row.provider === "opencode-go",
  );
  const pick = (id: WindowId) => {
    const row = state.windows.find((w) => w.id === id);
    return row
      ? {
          usedPercent: row.usedPercent,
          resetsAt:
            row.resetsAt === null ? null : new Date(row.resetsAt).toISOString(),
        }
      : null;
  };
  return {
    fiveHour: pick("five_hour"),
    weekly: pick("seven_day"),
    exhausted: state.exhausted,
    ...(goWindows.length > 0
      ? { estimated: goWindows.some((row) => row.estimated) }
      : {}),
    ...(state.unmetered ? { unmetered: true } : {}),
  };
}
