import { readFileSync } from "node:fs";
import path from "node:path";

// The key list (~/.config/ssh-route/keys) and the git signing key, read as
// public keys. Identity is type + body; the comment is never compared. This
// must agree with route_agent_holds_listed_key in route.sh, which reads the
// same list on the authentication path.

export type Result<T> = { ok: true; value: T } | { ok: false; reason: string };

export type PublicKey = { type: string; body: string };
export type ListedKey = PublicKey & { comment: string };

// A type word is anything without whitespace that cannot be an authorized_keys
// option: options carry `=` or `"` (command="x") or are followed by a word
// that is not base64 (restrict ssh-ed25519 ...). Key types are not listed on
// purpose: a list of types would reject a new one (sk-*, certificates) as
// "unreadable" the day OpenSSH adds it.
const TYPE_WORD = /^[A-Za-z0-9][A-Za-z0-9@._-]*$/;
const BASE64_BODY = /^[A-Za-z0-9+/]+={0,2}$/;
const KEY_LINE = /^(\S+)\s+(\S+)(?:\s+(.*))?$/;

export function keyId(key: PublicKey): string {
  return `${key.type} ${key.body}`;
}

export function parseKeyLine(line: string): ListedKey | null {
  const m = KEY_LINE.exec(line.trim());
  if (!m) return null;
  const [, type, body, comment] = m;
  if (type === undefined || body === undefined) return null;
  if (!TYPE_WORD.test(type) || !BASE64_BODY.test(body)) return null;
  return { type, body, comment: comment?.trim() ?? "" };
}

export function parseKeyList(text: string): Result<ListedKey[]> {
  const seen = new Set<string>();
  const keys: ListedKey[] = [];
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const key = parseKeyLine(trimmed);
    if (!key) {
      return {
        ok: false,
        reason: `line ${index + 1} is not a public key ("type base64-body [comment]"; options in front of the type are not supported)`,
      };
    }
    if (seen.has(keyId(key))) continue;
    seen.add(keyId(key));
    keys.push(key);
  }
  if (keys.length === 0) {
    return { ok: false, reason: "the key list has no public keys" };
  }
  return { ok: true, value: keys };
}

export function readKeyList(file: string): Result<ListedKey[]> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    return { ok: false, reason: `cannot read ${file}: ${code}` };
  }
  return parseKeyList(text);
}

// The output of `ssh-add -L`. Call it only when ssh-add exited 0: its message
// for an empty agent ("The agent has no identities.") looks like a key line.
export function parseAgentListing(text: string): PublicKey[] {
  const keys: PublicKey[] = [];
  for (const line of text.split(/\r?\n/)) {
    const key = parseKeyLine(line);
    if (key) keys.push({ type: key.type, body: key.body });
  }
  return keys;
}

function expandHome(value: string, home: string): string {
  if (value === "~") return home;
  return value.startsWith("~/") ? path.join(home, value.slice(2)) : value;
}

// The three forms git accepts for an SSH signing key: the key itself,
// `key::` plus the key, or the path of a file holding it. A private key file
// is read through its .pub neighbour, like route.sh does, because deriving the
// public key would run ssh-keygen on a private key.
export function parseSigningKeyValue(
  value: string,
  home: string,
  readText: (file: string) => string | null,
): PublicKey | null {
  const trimmed = value.trim();
  const literal = trimmed.startsWith("key::");
  const inline = parseKeyLine(literal ? trimmed.slice(5) : trimmed);
  if (inline) return { type: inline.type, body: inline.body };
  if (literal) return null;
  const file = expandHome(trimmed, home);
  for (const candidate of [file, `${file}.pub`]) {
    const text = readText(candidate);
    if (text === null) continue;
    const first = text.split(/\r?\n/).find((l) => l.trim() !== "");
    const key = first === undefined ? null : parseKeyLine(first);
    if (key) return { type: key.type, body: key.body };
  }
  return null;
}

export type GitRunner = (args: string[]) => {
  status: number | null;
  stdout: string;
};

export type SigningKeys = {
  keys: PublicKey[];
  // gpg.ssh.defaultKeyCommand picks the signing key at signing time, so what
  // it will choose cannot be checked against the list now.
  defaultKeyCommand: boolean;
};

// user.signingkey is read where keys ssh runs (includeIf and local config apply)
// and from the global config, which a local value may hide. Unset is fine;
// set but unreadable is an error, never "no signing key": an unreadable value
// must not grant permission to load keys.
export function readSigningKeys(
  runGit: GitRunner,
  home: string,
  readText: (file: string) => string | null,
): Result<SigningKeys> {
  const keys: PublicKey[] = [];
  let defaultKeyCommand = false;
  for (const scope of [[], ["--global"]]) {
    const key = runGit(["config", ...scope, "--get", "user.signingkey"]);
    if (key.status === 0) {
      const parsed = parseSigningKeyValue(key.stdout, home, readText);
      if (!parsed) {
        return { ok: false, reason: "cannot read user.signingkey" };
      }
      keys.push(parsed);
    } else if (key.status !== 1) {
      return { ok: false, reason: "cannot read user.signingkey" };
    }
    const cmd = runGit([
      "config",
      ...scope,
      "--get",
      "gpg.ssh.defaultKeyCommand",
    ]);
    if (cmd.status === 0) defaultKeyCommand = true;
    else if (cmd.status !== 1) {
      return { ok: false, reason: "cannot read gpg.ssh.defaultKeyCommand" };
    }
  }
  return { ok: true, value: { keys, defaultKeyCommand } };
}
