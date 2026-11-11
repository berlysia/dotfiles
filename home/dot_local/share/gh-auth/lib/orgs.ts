import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { OpResult } from "./onepassword.ts";

export type OrgsResult =
  | { ok: true; orgs: readonly string[] }
  | { ok: false; reason: string };

export function defaultOrgsPath(): string {
  return path.join(homedir(), ".config", "gh-auth", "orgs.json");
}

export function readOnePasswordAccount(
  file: string = defaultOrgsPath(),
): OpResult<string | undefined> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    if (code === "ENOENT") return { ok: true, value: undefined };
    return { ok: false, reason: `cannot read ${file}: ${code}` };
  }
  let raw: { onePasswordAccount?: string };
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: `${file} is not valid JSON` };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: `${file} must be an object` };
  }
  const account = raw.onePasswordAccount;
  if (account !== undefined && typeof account !== "string") {
    return {
      ok: false,
      reason: `${file}: "onePasswordAccount" must be a string`,
    };
  }
  return { ok: true, value: account === "" ? undefined : account };
}

export function readOrgs(file: string = defaultOrgsPath()): OrgsResult {
  const guidance =
    'set "orgs" to ["<org>"] with lowercase names, or [] for none';
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return {
      ok: false,
      reason: `cannot read ${file}: ${code}; run chezmoi apply, then ${guidance}`,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: `${file} is not valid JSON; ${guidance}` };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: `${file} must be an object; ${guidance}` };
  }
  const orgs = (raw as Record<string, unknown>).orgs;
  if (orgs === null)
    return { ok: false, reason: `${file} is not configured yet; ${guidance}` };
  if (
    !Array.isArray(orgs) ||
    !orgs.every((org) => typeof org === "string" && org.length > 0)
  ) {
    return {
      ok: false,
      reason: `${file}: "orgs" must be an array of non-empty strings; ${guidance}`,
    };
  }
  if (orgs.some((org) => org !== org.toLowerCase())) {
    return {
      ok: false,
      reason: `${file}: "orgs" must be lowercase; ${guidance}`,
    };
  }
  return { ok: true, orgs };
}
