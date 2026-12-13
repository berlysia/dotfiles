import { readFileSync } from "node:fs";
import type { Result } from "./keys.ts";

// The pinned GitHub host keys (github_known_hosts) that `ssh-add -h github.com
// -H <file>` binds a loaded key to. The file is checked for its shape only:
// anyone who can rewrite it can rewrite this check too, and a wrong key makes
// GitHub's connection fail rather than loosen the restriction. The shape
// rules exist so that nothing but plain `github.com <type> <key>` lines can
// reach ssh-add -H, which would honour markers, wildcards and hashed hosts.

export type HostKey = { type: string; body: string };

const HOST = "github.com";
const TYPES = ["ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"] as const;
const LINE = /^(\S+)[ \t]+(\S+)[ \t]+(\S+)$/;
const BASE64_BODY = /^[A-Za-z0-9+/]+={0,2}$/;

export function parseHostKeys(text: string): Result<HostKey[]> {
  // One final newline is the end of the last line; a second one is a blank line.
  const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
  const keys: HostKey[] = [];
  for (const [index, line] of lines.entries()) {
    const m = LINE.exec(line);
    const [, host, type, body] = m ?? [];
    if (
      host !== HOST ||
      type === undefined ||
      body === undefined ||
      !(TYPES as readonly string[]).includes(type) ||
      !BASE64_BODY.test(body)
    ) {
      return {
        ok: false,
        reason: `line ${index + 1} is not "${HOST} <${TYPES.join("|")}> <base64 key>"`,
      };
    }
    if (keys.some((key) => key.type === type)) {
      return { ok: false, reason: `line ${index + 1} repeats ${type}` };
    }
    keys.push({ type, body });
  }
  const missing = TYPES.filter(
    (type) => !keys.some((key) => key.type === type),
  );
  if (missing.length > 0) {
    return { ok: false, reason: `no ${missing.join(", ")} key` };
  }
  return { ok: true, value: keys };
}

export function readHostKeys(file: string): Result<HostKey[]> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `cannot read ${file}: ${detail}` };
  }
  const result = parseHostKeys(text);
  return result.ok
    ? result
    : { ok: false, reason: `${file}: ${result.reason}` };
}
