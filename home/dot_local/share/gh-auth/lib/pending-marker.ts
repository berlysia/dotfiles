import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { CMD, currentCommand } from "./commands.ts";

// Marks that a new token pair may exist only in memory or only at GitHub:
// written before 1Password is updated and removed once a read-back matches.
// It holds three fields and never a token, a secret or 1Password item JSON.

export type PendingMarker = {
  at: string;
  event: string;
  retryCommand: string;
};

export function markerPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
  return path.join(base, "gh-auth", "refresh-pending");
}

export function writeMarker(
  event: string,
  retryCommand: string,
  file: string = markerPath(),
  now: Date = new Date(),
): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const marker: PendingMarker = { at: now.toISOString(), event, retryCommand };
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

export function readMarker(file: string = markerPath()): PendingMarker | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (
      typeof raw.at === "string" &&
      typeof raw.event === "string" &&
      typeof raw.retryCommand === "string"
    ) {
      return {
        at: raw.at,
        event: raw.event,
        // A marker written before the rename still names the old command.
        retryCommand: currentCommand(raw.retryCommand),
      };
    }
  } catch {
    // fall through: a damaged marker still means "something is pending"
  }
  return {
    at: "unknown",
    event: "unreadable marker",
    retryCommand: CMD.loginOrg,
  };
}

export function clearMarker(file: string = markerPath()): void {
  rmSync(file, { force: true });
}

export function markerLine(marker: PendingMarker): string {
  return `gh-auth: the org token in 1Password may be stale (${marker.event} at ${marker.at}); run: ${marker.retryCommand}`;
}
