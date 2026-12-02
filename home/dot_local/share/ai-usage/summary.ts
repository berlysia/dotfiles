/**
 * Provider-neutral view of the payloads: the 5-hour and weekly windows with
 * the same field names everywhere, so a caller choosing where to delegate
 * does not need a per-provider field map.
 */

import { isRecord } from "./lib.ts";

export type UsageWindow = {
  usedPercent: number;
  /** ISO 8601, or null when the provider gave no usable reset time. */
  resetsAt: string | null;
};

export type ProviderSummary = {
  fiveHour: UsageWindow | null;
  fiveHourStatus?: "absent" | "unknown";
  weekly: UsageWindow | null;
  /** True when a window is at 100% or the provider refuses ordinary use. */
  exhausted: boolean;
  /**
   * The provider has no window to report, only reachability. This states that
   * fact and nothing else; reading it as under quota is the caller's rule
   * (delegation's pace.ts).
   */
  unmetered?: true;
};

export const FIVE_HOUR_MINS = 300;
export const WEEK_MINS = 10_080;

function finitePercent(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isoFromMs(ms: unknown): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function isoFromString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function finish(
  fiveHour: UsageWindow | null,
  weekly: UsageWindow | null,
  refused = false,
): ProviderSummary {
  const full = [fiveHour, weekly].some(
    (w) => w !== null && w.usedPercent >= 100,
  );
  return { fiveHour, weekly, exhausted: refused || full };
}

export function antigravityWindow(raw: unknown): UsageWindow | null {
  if (
    !isRecord(raw) ||
    typeof raw.remainingFraction !== "number" ||
    !Number.isFinite(raw.remainingFraction) ||
    raw.remainingFraction < 0 ||
    raw.remainingFraction > 1
  )
    return null;
  return {
    usedPercent: (1 - raw.remainingFraction) * 100,
    resetsAt: isoFromString(raw.resetTime),
  };
}

/** Gemini is what agy users track; the Claude and GPT group is a side note. */
export function isGeminiGroup(group: unknown): boolean {
  return (
    isRecord(group) &&
    typeof group.displayName === "string" &&
    /^gemini/i.test(group.displayName)
  );
}

export function summarizeAntigravity(
  data: Record<string, unknown>,
): ProviderSummary {
  if (!isRecord(data)) return finish(null, null);
  let fiveHour: UsageWindow | null = null;
  let weekly: UsageWindow | null = null;
  for (const group of Array.isArray(data.groups) ? data.groups : []) {
    if (!isGeminiGroup(group) || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!isRecord(bucket)) continue;
      const window = antigravityWindow(bucket);
      if (!window) continue;
      if (
        bucket.window === "5h" &&
        (!fiveHour || window.usedPercent > fiveHour.usedPercent)
      )
        fiveHour = window;
      if (
        bucket.window === "weekly" &&
        (!weekly || window.usedPercent > weekly.usedPercent)
      )
        weekly = window;
    }
  }
  return finish(fiveHour, weekly);
}

function claudeWindow(raw: unknown): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const usedPercent = finitePercent(raw.utilization);
  if (usedPercent === null || usedPercent < 0) return null;
  return { usedPercent, resetsAt: isoFromString(raw.resets_at) };
}

export function summarizeClaude(
  data: Record<string, unknown>,
): ProviderSummary {
  const fiveHour = claudeWindow(data.five_hour);
  const weekly = claudeWindow(data.seven_day);
  const result = finish(fiveHour, weekly);
  if (fiveHour !== null) return result;
  if (data.five_hour != null) return { ...result, fiveHourStatus: "unknown" };
  return weekly !== null ? { ...result, fiveHourStatus: "absent" } : result;
}

export function summarizeCodex(data: Record<string, unknown>): ProviderSummary {
  // primary/secondary are slots, not durations; match on windowDurationMins
  // so a plan that reorders or drops a slot is not misread.
  const limits = isRecord(data.rateLimits) ? data.rateLimits : {};
  let fiveHour: UsageWindow | null = null;
  let weekly: UsageWindow | null = null;
  let invalidSlot = false;
  for (const slot of [limits.primary, limits.secondary]) {
    if (slot == null) continue;
    if (
      !isRecord(slot) ||
      (slot.windowDurationMins !== FIVE_HOUR_MINS &&
        slot.windowDurationMins !== WEEK_MINS)
    ) {
      invalidSlot = true;
      continue;
    }
    if (!isRecord(slot)) continue;
    const usedPercent = finitePercent(slot.usedPercent);
    if (usedPercent === null || usedPercent < 0) {
      if (slot.windowDurationMins === FIVE_HOUR_MINS) invalidSlot = true;
      continue;
    }
    const resetsAt =
      typeof slot.resetsAt === "number"
        ? isoFromMs(slot.resetsAt * 1000)
        : null;
    if (slot.windowDurationMins === FIVE_HOUR_MINS)
      fiveHour = { usedPercent, resetsAt };
    if (slot.windowDurationMins === WEEK_MINS)
      weekly = { usedPercent, resetsAt };
  }
  const result = finish(fiveHour, weekly, data.ordinaryUsageAllowed === false);
  if (fiveHour !== null) return result;
  if (invalidSlot) return { ...result, fiveHourStatus: "unknown" };
  return weekly !== null ? { ...result, fiveHourStatus: "absent" } : result;
}

export function summarizeCursor(
  data: Record<string, unknown>,
): ProviderSummary {
  const plan = isRecord(data.planInfo) ? data.planInfo : {};
  const period = isRecord(data.periodUsage) ? data.periodUsage : {};
  const usage = isRecord(period.planUsage) ? period.planUsage : {};
  const usedPercent = finitePercent(usage.totalPercentUsed);
  if (
    plan.includedUsagePeriod !== "INCLUDED_USAGE_PERIOD_WEEKLY" ||
    usedPercent === null
  )
    return finish(null, null);
  const ms =
    typeof period.billingCycleEnd === "string"
      ? Number(period.billingCycleEnd)
      : NaN;
  const date = new Date(ms);
  const resetsAt = Number.isFinite(date.getTime()) ? date.toISOString() : null;
  return finish(null, { usedPercent, resetsAt });
}

/**
 * Sarashina has no usage API. 429 on /v1/models is the only refusal signal and
 * says nothing about chat RPM. A missing key or a listing without the model
 * leaves unmetered off, which route reads as unknown.
 */
export function summarizeSarashina(
  data: Record<string, unknown>,
): ProviderSummary {
  if (data.configured !== true) return finish(null, null);
  if (data.status === 429)
    return { ...finish(null, null, true), unmetered: true };
  if (data.status === 200 && data.hasModel === true) {
    return { ...finish(null, null), unmetered: true };
  }
  return finish(null, null);
}

/**
 * Muse: the weekly window of the latest reply received. There is no 5-hour
 * window. Staleness is judged by the caller from the window's observation time.
 */
export function summarizeMuse(data: Record<string, unknown>): ProviderSummary {
  const reply = isRecord(data.reply) ? data.reply : {};
  const weekly = isRecord(reply.weekly) ? reply.weekly : {};
  const usedPercent = finitePercent(weekly.usedPercent);
  return finish(
    null,
    usedPercent === null
      ? null
      : { usedPercent, resetsAt: isoFromString(weekly.resetsAt) },
  );
}

/**
 * OpenCode Go uses server percentages.
 * The month has no window in this shape; it only feeds `exhausted`, so a spent
 * month stops route from recommending Go.
 */
export function summarizeOpencodeGo(
  data: Record<string, unknown>,
): ProviderSummary {
  const pick = (raw: unknown): (UsageWindow & { full: boolean }) | null => {
    if (!isRecord(raw)) return null;
    const usedPercent = finitePercent(raw.usedPercent);
    if (usedPercent === null) return null;
    return {
      usedPercent,
      resetsAt: typeof raw.resetsAt === "string" ? raw.resetsAt : null,
      full: raw.limited === true || usedPercent >= 100,
    };
  };
  const fiveHour = pick(data.fiveHour);
  const weekly = pick(data.weekly);
  const monthly = pick(data.monthly);
  const strip = (w: (UsageWindow & { full: boolean }) | null) =>
    w === null ? null : { usedPercent: w.usedPercent, resetsAt: w.resetsAt };
  const result = finish(
    strip(fiveHour),
    strip(weekly),
    [fiveHour, weekly, monthly].some((w) => w?.full === true),
  );
  return fiveHour === null && data.fiveHour != null
    ? { ...result, fiveHourStatus: "unknown" }
    : result;
}
