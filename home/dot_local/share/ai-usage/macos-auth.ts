import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isRecord } from "./lib.ts";

type KeychainResult = { status: number | null; stdout: string };

export function readClaudeKeychain(
  read: () => KeychainResult = () =>
    spawnSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", "Claude Code-credentials", "-w"],
      { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024 },
    ),
): string {
  const result = read();
  if (result.status !== 0)
    throw new Error("Claude Keychain credential unavailable");
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new Error("Invalid Claude Keychain credential");
  }
  const oauth = isRecord(parsed) ? parsed.claudeAiOauth : undefined;
  if (
    !isRecord(oauth) ||
    typeof oauth.accessToken !== "string" ||
    !oauth.accessToken
  )
    throw new Error("Invalid Claude Keychain credential");
  return oauth.accessToken;
}

export function readCursorDesktop(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const sqlite = process.getBuiltinModule("node:sqlite");
    if (!sqlite) throw new Error("sqlite unavailable");
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout=200");
      const row = db
        .prepare("SELECT value FROM ItemTable WHERE key = ?")
        .get("cursorAuth/accessToken");
      return typeof row?.value === "string" && row.value
        ? row.value
        : undefined;
    } finally {
      db.close();
    }
  } catch {
    throw new Error("Cursor desktop credential unavailable");
  }
}

// An alternate HOME must not silently use the real user's login credentials.
export function usesMacOSLoginHome(): boolean {
  return process.platform === "darwin" && homedir() === userInfo().homedir;
}

export function readAntigravityKeychain(
  read: () => KeychainResult = () =>
    spawnSync(
      "/usr/bin/security",
      ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
      { encoding: "utf8", timeout: 5000, maxBuffer: 1024 * 1024 },
    ),
): unknown {
  const result = read();
  if (result.status === 44) return undefined;
  if (result.status !== 0)
    throw new Error("Antigravity Keychain credential unavailable");
  const prefix = "go-keyring-base64:";
  if (!result.stdout.trim().startsWith(prefix))
    throw new Error("Invalid Antigravity Keychain credential");
  try {
    return JSON.parse(
      Buffer.from(result.stdout.trim().slice(prefix.length), "base64").toString(
        "utf8",
      ),
    ) as unknown;
  } catch {
    throw new Error("Invalid Antigravity Keychain credential");
  }
}
