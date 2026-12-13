#!/usr/bin/env node
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  execFileSync,
  type ExecFileSyncOptionsWithStringEncoding,
} from "node:child_process";
import { createHash, ECDH, randomBytes } from "node:crypto";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

interface Host {
  name: string;
  hostname: string;
  user: string;
  // Absent in settings written before agent forwarding existed; absent means
  // "do not forward" (fail closed).
  platform?: "darwin" | "linux";
}
const ONE_PASSWORD_AGENT_SOCKET =
  "~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock";
interface Settings {
  clientPublicKey: string;
  authorizedKeys: string[];
  hosts: Host[];
  localName?: string;
  identityMode: "local" | "legacy-agent";
}
interface KeyReference {
  publicKey: string;
  keyFingerprint: string;
  legacyAgent?: true;
}
type RegisteredKey = KeyReference;
interface Machine extends Host {
  platform: "darwin" | "linux";
  localHostname: string;
  keyName: string;
  key: RegisteredKey;
  previousKeys: RegisteredKey[];
}
interface InventoryKey {
  name: string;
  key: RegisteredKey;
  previousKeys: RegisteredKey[];
  sourceOnly: boolean;
}
interface Inventory {
  version: 3;
  vault: string;
  machines: Machine[];
  keys: InventoryKey[];
}
interface Snapshot {
  config: string;
  authorizedKeys: string;
  clientPublicKey: string;
  settings: string;
}
interface PlannedMachine {
  machine: Machine;
  before: Snapshot;
  stage: Settings;
  final: Settings;
}
interface SyncPlan {
  digest: string;
  scriptDigest: string;
  targets: PlannedMachine[];
}
type CommandRunner = (
  command: string,
  args: string[],
  options: ExecFileSyncOptionsWithStringEncoding,
) => string;

export interface RegisterKeyHost {
  name: string;
  hostname: string;
  user: string;
  platform: "darwin" | "linux";
  localHostname: string;
}

export interface RegisterKeyRequest {
  name: string;
  publicKey: string;
  keyFingerprint: string;
  host?: RegisterKeyHost;
  // Set by enroll when the key section is already in the inventory and only
  // the host section is missing, as after an interrupted registration.
  existingKey?: true;
}

export interface RegisterKeySection {
  label: string;
  values: Record<string, string>;
}

export interface RegisterKeyEdit {
  item: Record<string, unknown>;
  sections: RegisterKeySection[];
  assignments: string[];
}

export interface RegisterKeyOptions {
  stdinIsTTY?: boolean;
  stdoutIsTTY?: boolean;
  readConfirmation?: () => string;
  writeOutput?: (text: string) => void;
  existingKey?: boolean;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Expected a JSON object");
  }
  return value as Record<string, unknown>;
}
function isArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}
const begin = "# BEGIN chezmoi tailnet-ssh";
const end = "# END chezmoi tailnet-ssh";

function publicKey(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    throw new Error("An Ed25519 public key without a comment is required");
  }
  const blob = Buffer.from(value.slice("ssh-ed25519 ".length), "base64");
  if (
    blob.length !== 51 ||
    blob.readUInt32BE(0) !== 11 ||
    blob.subarray(4, 15).toString() !== "ssh-ed25519" ||
    blob.readUInt32BE(15) !== 32
  ) {
    throw new Error("Invalid Ed25519 public key");
  }
  return value;
}

function authorizedPublicKey(value: unknown): string {
  if (typeof value === "string" && value.startsWith("ssh-ed25519 "))
    return publicKey(value);
  if (
    typeof value !== "string" ||
    !/^ecdsa-sha2-nistp256 [A-Za-z0-9+/]+={0,2}$/.test(value)
  )
    throw new Error(
      "An Ed25519 or ECDSA P-256 public key without a comment is required",
    );
  const blob = Buffer.from(value.slice(value.indexOf(" ") + 1), "base64");
  if (
    blob.length !== 104 ||
    blob.readUInt32BE(0) !== 19 ||
    blob.subarray(4, 23).toString() !== "ecdsa-sha2-nistp256" ||
    blob.readUInt32BE(23) !== 8 ||
    blob.subarray(27, 35).toString() !== "nistp256" ||
    blob.readUInt32BE(35) !== 65 ||
    blob[39] !== 4
  )
    throw new Error("Invalid ECDSA P-256 public key");
  ECDH.convertKey(blob.subarray(39), "prime256v1");
  return value;
}

function token(
  value: unknown,
  label: string,
  pattern = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/,
) {
  if (typeof value !== "string" || !pattern.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function hostPlatform(value: unknown): "darwin" | "linux" {
  if (value !== "darwin" && value !== "linux")
    throw new Error("Invalid host platform");
  return value;
}

export function validateSettings(value: unknown): Settings {
  const input = record(value);
  if (!isArray(input.authorizedKeys) || !isArray(input.hosts)) {
    throw new Error(
      "Settings require clientPublicKey, authorizedKeys and hosts",
    );
  }
  const identityMode = input.identityMode ?? "local";
  if (identityMode !== "local" && identityMode !== "legacy-agent")
    throw new Error("Invalid identity mode");
  const clientPublicKey = publicKey(input.clientPublicKey);
  const authorizedKeys = [
    ...new Set(input.authorizedKeys.map(authorizedPublicKey)),
  ];
  const names = new Set<string>();
  const hosts = input.hosts.map((value) => {
    const host = record(value);
    const name = token(host.name, "host alias");
    if (names.has(name)) throw new Error(`Duplicate host alias: ${name}`);
    names.add(name);
    return {
      name,
      hostname: token(
        host.hostname,
        "hostname",
        /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/,
      ),
      user: token(host.user, "login user"),
      ...(host.platform === undefined
        ? {}
        : { platform: hostPlatform(host.platform) }),
    };
  });
  const localName =
    input.localName === undefined
      ? undefined
      : token(input.localName, "local machine name");
  if (localName !== undefined && !names.has(localName))
    throw new Error("Local machine name must refer to a configured host");
  return {
    clientPublicKey,
    identityMode,
    authorizedKeys,
    hosts,
    ...(localName !== undefined ? { localName } : {}),
  };
}

function regularFile(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isFile()) {
    throw new Error(`Expected a regular file: ${path}`);
  }
}

function readOptional(path: string) {
  regularFile(path);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export function replaceBlock(content: string, lines: string[]): string {
  const rows = content.split("\n");
  const starts = rows.flatMap((line, index) => (line === begin ? [index] : []));
  const stops = rows.flatMap((line, index) => (line === end ? [index] : []));
  const start = starts[0];
  const stop = stops[0];
  if (
    starts.length !== stops.length ||
    starts.length > 1 ||
    (start !== undefined && stop !== undefined && start >= stop)
  ) {
    throw new Error(
      "Malformed tailnet-ssh managed block; repair its markers first",
    );
  }
  const block = lines.length ? [begin, ...lines, end] : [];
  if (start !== undefined && stop !== undefined) {
    rows.splice(start, stop - start + 1, ...block);
    return rows.join("\n");
  }
  if (!block.length) return content;
  return `${content}${content && !content.endsWith("\n") ? "\n" : ""}${block.join("\n")}\n`;
}

function privateDirectory(path: string) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) {
    throw new Error(`Expected a real directory: ${path}`);
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function writePrivate(path: string, contents: string) {
  regularFile(path);
  if (existsSync(path) && readFileSync(path, "utf8") === contents) {
    chmodSync(path, 0o600);
    return;
  }
  const temporary = `${path}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function readSnapshot(home: string): Snapshot {
  const directory = join(home, ".ssh");
  const entry = lstatSync(directory, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory())
    throw new Error(`Expected a real directory: ${directory}`);
  return {
    config: readOptional(join(directory, "config")),
    authorizedKeys: readOptional(join(directory, "authorized_keys")),
    clientPublicKey: readOptional(join(directory, "tailnet-login.pub")),
    settings: readOptional(
      join(home, ".config", "tailnet-ssh", "settings.json"),
    ),
  };
}

// Post-quantum hybrid key exchanges, preferred over everything else on macOS
// (see renderSnapshot). mlkem768x25519 needs OpenSSH 9.9 on both sides;
// sntrup761x25519 covers peers from 8.5 on, such as Ubuntu 24.04's 9.6.
const POST_QUANTUM_KEX = [
  "mlkem768x25519-sha256",
  "sntrup761x25519-sha512",
] as const;

function renderSnapshot(
  before: Snapshot,
  settings: Settings,
  platform: string,
): Snapshot {
  const configLines = settings.hosts.flatMap((host) => {
    // Only a macOS client holds the 1Password agent, and only Linux/WSL hosts
    // are meant to use it (git auth and signing there). Anything else, or an
    // unknown destination platform, keeps forwarding off.
    const forwards = platform === "darwin" && host.platform === "linux";
    // Why a forwarding block cannot say "IdentityAgent none": ssh then unsets
    // SSH_AUTH_SOCK, finds no agent when it checks before the session starts,
    // and drops the forwarding request without a message, even though
    // ForwardAgent names a socket. Naming the agent keeps the request; login
    // still uses only the local key file (IdentitiesOnly + IdentityFile).
    const namesAgent =
      forwards ||
      (settings.identityMode === "legacy-agent" && platform === "darwin");
    return [
      `Host ${host.name}`,
      `    HostName ${host.hostname}`,
      `    User ${host.user}`,
      settings.identityMode === "legacy-agent"
        ? "    IdentityFile ~/.ssh/tailnet-login.pub"
        : `    IdentityFile ~/.ssh/tailnet-keys/${keyId(settings.clientPublicKey)}`,
      ...(settings.identityMode === "local" && !namesAgent
        ? ["    IdentityAgent none"]
        : []),
      "    IdentitiesOnly yes",
      forwards
        ? `    ForwardAgent "${ONE_PASSWORD_AGENT_SOCKET}"`
        : "    ForwardAgent no",
      ...(namesAgent
        ? [`    IdentityAgent "${ONE_PASSWORD_AGENT_SOCKET}"`]
        : []),
      "",
    ];
  });
  // Why macOS gets a key exchange line: the system ssh_config includes
  // /etc/ssh/crypto/apple.conf, whose "KexAlgorithms ^ecdh-sha2-nistp256" puts
  // a non post-quantum method first, so GitHub and Linux hosts settle on it.
  // ssh keeps the first value it reads and reads ~/.ssh/config first, so this
  // line, placed before any Host, wins over it for every destination. The "^"
  // form keeps OpenSSH's own default list and only moves these to the front.
  const globalLines =
    platform === "darwin"
      ? [`KexAlgorithms ^${POST_QUANTUM_KEX.join(",")}`, ""]
      : [];
  const managedLines = [
    ...globalLines,
    ...(configLines.length ? [...configLines, "Host *", ""] : []),
  ];
  return {
    // Tailnet-specific values must precede broad user defaults. Reset Host scope
    // so the preserved Includes and defaults keep their original global scope.
    config: managedLines.length
      ? replaceBlock("", managedLines) + replaceBlock(before.config, [])
      : replaceBlock(before.config, []),
    // Windows is only a client: its sshd is not part of the tailnet, so the
    // receiving side stays as it is.
    authorizedKeys:
      platform === "win32"
        ? before.authorizedKeys
        : replaceBlock(
            before.authorizedKeys,
            settings.authorizedKeys.map(
              (key) => `from="100.64.0.0/10,fd7a:115c:a1e0::/48" ${key}`,
            ),
          ),
    clientPublicKey: `${settings.clientPublicKey}\n`,
    settings: `${JSON.stringify(settings, null, 2)}\n`,
  };
}

function commitSnapshot(
  home: string,
  next: Snapshot,
  persistSettings: boolean,
  platform: string,
) {
  privateDirectory(join(home, ".ssh"));
  if (persistSettings) {
    const path = join(home, ".config", "tailnet-ssh", "settings.json");
    privateDirectory(dirname(path));
    // Persist desired state first: a later apply can repair an interrupted import.
    writePrivate(path, next.settings);
  }
  if (platform !== "win32")
    writePrivate(join(home, ".ssh", "authorized_keys"), next.authorizedKeys);
  writePrivate(join(home, ".ssh", "config"), next.config);
  // Switch the sending identity only after the receiving configuration is installed.
  writePrivate(join(home, ".ssh", "tailnet-login.pub"), next.clientPublicKey);
}

export function applySettings(
  home: string,
  input: unknown,
  platform: NodeJS.Platform = process.platform,
): Settings {
  const settings = validateSettings(input);
  if (settings.identityMode === "local")
    verifyLocalKey(home, settings.clientPublicKey, platform);
  const next = renderSnapshot(readSnapshot(home), settings, platform);
  commitSnapshot(home, next, false, platform);
  return settings;
}

function importSettings(home: string, input: unknown) {
  const settings = validateSettings(input);
  if (settings.identityMode === "local")
    verifyLocalKey(home, settings.clientPublicKey);
  const next = renderSnapshot(readSnapshot(home), settings, process.platform);
  commitSnapshot(home, next, true, process.platform);
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function fingerprint(value: unknown): string {
  const key = authorizedPublicKey(value);
  const blob = Buffer.from(key.slice(key.indexOf(" ") + 1), "base64");
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

export function validateRegisterKeyRequestText(
  text: string,
): RegisterKeyRequest {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    throw new Error("Request file must contain valid JSON");
  }

  const input = record(decoded);
  const allowed = ["name", "publicKey", "keyFingerprint", "host"];
  if (Object.keys(input).some((field) => !allowed.includes(field))) {
    throw new Error(`Request allows only these keys: ${allowed.join(", ")}`);
  }
  for (const field of ["name", "publicKey"] as const) {
    if (!(field in input))
      throw new Error(`Request is missing required key: ${field}`);
  }

  const name = token(input.name, "key name");
  const suppliedPublicKey = input.publicKey;
  if (
    typeof suppliedPublicKey !== "string" ||
    /[\r\n]/.test(suppliedPublicKey) ||
    suppliedPublicKey.includes("-----BEGIN")
  ) {
    throw new Error("Request publicKey must be a single-line public key");
  }
  const keyWords = suppliedPublicKey.trim().split(/\s+/);
  if (keyWords.length < 2) {
    throw new Error("Request publicKey must contain a key type and key data");
  }
  const cleanPublicKey = authorizedPublicKey(`${keyWords[0]} ${keyWords[1]}`);
  const keyFingerprint = fingerprint(cleanPublicKey);
  if (
    input.keyFingerprint !== undefined &&
    input.keyFingerprint !== keyFingerprint
  ) {
    throw new Error("Request keyFingerprint does not match publicKey");
  }

  let host: RegisterKeyHost | undefined;
  if (input.host !== undefined) {
    const value = record(input.host);
    const hostKeys = ["name", "hostname", "user", "platform", "localHostname"];
    if (Object.keys(value).some((field) => !hostKeys.includes(field))) {
      throw new Error(`Host allows only these keys: ${hostKeys.join(", ")}`);
    }
    for (const field of hostKeys) {
      if (!(field in value))
        throw new Error(`Host is missing required key: ${field}`);
    }
    const platform = value.platform;
    if (platform !== "darwin" && platform !== "linux") {
      throw new Error("Host platform must be darwin or linux");
    }
    host = {
      name: token(value.name, "host alias"),
      hostname: token(
        value.hostname,
        "hostname",
        /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/,
      ),
      user: token(value.user, "login user"),
      platform,
      localHostname: token(value.localHostname, "local hostname"),
    };
  }

  return {
    name,
    publicKey: cleanPublicKey,
    keyFingerprint,
    ...(host ? { host } : {}),
  };
}

function keyId(value: unknown): string {
  return Buffer.from(
    fingerprint(value).slice("SHA256:".length),
    "base64",
  ).toString("hex");
}

export function localKeyPath(home: string, key: unknown): string {
  return join(home, ".ssh", "tailnet-keys", keyId(key));
}

function verifyLocalKey(
  home: string,
  key: unknown,
  platform: NodeJS.Platform = process.platform,
): string {
  const expected = publicKey(key);
  const path = localKeyPath(home, expected);
  const directory = lstatSync(dirname(path), { throwIfNoEntry: false });
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!directory?.isDirectory() || !entry?.isFile())
    throw new Error(
      `Machine-local private key is missing or not a regular file: ${path}`,
    );
  // Windows has no POSIX modes; its OpenSSH checks the file's ACL instead, and
  // the ssh-keygen call below runs that same check.
  if (platform !== "win32" && (entry.mode & 0o777) !== 0o600)
    throw new Error("Machine-local private key must have permissions 600");
  let derived: string;
  try {
    derived = execFileSync("ssh-keygen", ["-y", "-P", "", "-f", path], {
      encoding: "utf8",
      timeout: 10_000,
    }).trim();
  } catch (error) {
    if (platform !== "win32") throw error;
    throw new Error(
      `ssh-keygen could not read the machine-local private key; if it reports an unprotected key, leave only your own access on ${path} (see docs/tailnet-ssh.md)`,
      { cause: error },
    );
  }
  if (derived !== expected)
    throw new Error(
      "Machine-local private key does not match the registered public key",
    );
  return path;
}

export function generateLocalKey(
  home: string,
  run: CommandRunner = execFileSync,
): KeyReference {
  privateDirectory(join(home, ".ssh"));
  const directory = join(home, ".ssh", "tailnet-keys");
  privateDirectory(directory);
  const temporary = mkdtempSync(join(directory, ".generate-"));
  try {
    const generated = join(temporary, "identity");
    run(
      "ssh-keygen",
      ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", generated],
      { encoding: "utf8", timeout: 30_000 },
    );
    const key = publicKey(readOptional(`${generated}.pub`).trim());
    const target = localKeyPath(home, key);
    regularFile(target);
    regularFile(`${target}.pub`);
    if (existsSync(target) || existsSync(`${target}.pub`))
      throw new Error("Generated key already exists; refusing to overwrite");
    chmodSync(generated, 0o600);
    renameSync(generated, target);
    writePrivate(`${target}.pub`, `${key}\n`);
    verifyLocalKey(home, key);
    // Export only public information. The private key stays in this home.
    return { publicKey: key, keyFingerprint: fingerprint(key) };
  } finally {
    rmSync(temporary, { recursive: true });
  }
}

function snapshotHash(snapshot: Snapshot): string {
  return hash(JSON.stringify(snapshot));
}

function shellQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

interface InventoryKeyInput {
  name: unknown;
  publicKey: unknown;
  keyFingerprint: unknown;
  previousKeys: unknown;
}
interface InventoryHostInput {
  name: unknown;
  hostname: unknown;
  user: unknown;
  platform: unknown;
  localHostname: unknown;
  keyName: unknown;
}
type InventoryFieldMap = Map<string, string>;

function buildInventory(
  vaultValue: unknown,
  hostValues: unknown[],
  keyValues: unknown[],
): Inventory {
  const vault = token(vaultValue, "vault");
  if (hostValues.length === 0)
    throw new Error("The private inventory must contain hosts");
  if (keyValues.length === 0)
    throw new Error("The private inventory must contain keys");

  const registered = new Set<string>();
  const keyNames = new Set<string>();
  const inventoryKeys: InventoryKey[] = keyValues.map((value) => {
    const input = record(value);
    const allowed = new Set([
      "name",
      "publicKey",
      "keyFingerprint",
      "previousKeys",
    ]);
    if (Object.keys(input).some((field) => !allowed.has(field)))
      throw new Error("Key registrations must contain public information only");
    const name = token(input.name, "key name");
    if (keyNames.has(name)) throw new Error(`Duplicate key name: ${name}`);
    keyNames.add(name);
    const readKey = (value: unknown, previous = false): RegisteredKey => {
      const entry = record(value);
      const entryFields = new Set([
        "publicKey",
        "keyFingerprint",
        ...(previous ? ["legacyAgent"] : []),
      ]);
      if (Object.keys(entry).some((field) => !entryFields.has(field)))
        throw new Error(
          "Key registrations must contain public information only",
        );
      const keyFingerprint = token(
        entry.keyFingerprint,
        "key fingerprint",
        /^SHA256:[A-Za-z0-9+/]{43}$/,
      );
      const key = authorizedPublicKey(entry.publicKey);
      if (fingerprint(key) !== keyFingerprint)
        throw new Error("Registered public key fingerprint mismatch");
      if (registered.has(keyFingerprint))
        throw new Error(
          `A key is registered more than once: ${keyFingerprint}`,
        );
      if (
        entry.legacyAgent !== undefined &&
        (!previous || entry.legacyAgent !== true)
      )
        throw new Error(
          "Legacy agents are only permitted for explicitly registered previous keys during migration",
        );
      registered.add(keyFingerprint);
      return {
        publicKey: key,
        keyFingerprint,
        ...(entry.legacyAgent === true ? { legacyAgent: true } : {}),
      };
    };
    const key = readKey({
      publicKey: input.publicKey,
      keyFingerprint: input.keyFingerprint,
    });
    if (!isArray(input.previousKeys))
      throw new Error(`previousKeys must be an array: ${name}`);
    const previousKeys = input.previousKeys.map((entry) =>
      readKey(entry, true),
    );
    return { name, key, previousKeys, sourceOnly: false };
  });

  const keysByName = new Map(inventoryKeys.map((entry) => [entry.name, entry]));
  const hostNames = new Set<string>();
  const destinations = new Set<string>();
  const identities = new Set<string>();
  const references = new Set<string>();
  const machines = hostValues.map((value): Machine => {
    const input = record(value);
    const allowed = new Set([
      "name",
      "hostname",
      "user",
      "platform",
      "localHostname",
      "keyName",
    ]);
    if (Object.keys(input).some((field) => !allowed.has(field)))
      throw new Error(
        "Host registrations must contain public information only",
      );
    const name = token(input.name, "machine name");
    const address = token(
      input.hostname,
      "hostname",
      /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/,
    );
    const user = token(input.user, "login user");
    const platform = input.platform;
    if (platform !== "darwin" && platform !== "linux")
      throw new Error(`Unsupported platform: ${name}`);
    const localHostname = token(input.localHostname, "local hostname");
    const keyName = token(input.keyName, "key name");
    const identity = `${platform}/${normalizeHostname(localHostname)}`;
    const destination = `${user}@${address.toLowerCase()}`;
    if (
      hostNames.has(name) ||
      destinations.has(destination) ||
      identities.has(identity)
    )
      throw new Error(`Duplicate machine registration: ${name}`);
    hostNames.add(name);
    destinations.add(destination);
    identities.add(identity);
    const key = keysByName.get(keyName);
    if (!key) throw new Error(`Unknown keyName: ${keyName}`);
    // Managed hosts generate and rotate their own Ed25519 identities.
    publicKey(key.key.publicKey);
    for (const previous of key.previousKeys) publicKey(previous.publicKey);
    if (references.has(keyName))
      throw new Error(`A key may be referenced by only one host: ${keyName}`);
    references.add(keyName);
    return {
      name,
      hostname: address,
      user,
      platform,
      localHostname,
      keyName,
      key: key.key,
      previousKeys: key.previousKeys,
    };
  });
  for (const entry of inventoryKeys) {
    entry.sourceOnly = !references.has(entry.name);
    if (
      entry.sourceOnly &&
      entry.previousKeys.some((key) => key.legacyAgent === true)
    )
      throw new Error(
        `Source-only keys cannot use legacy agents: ${entry.name}`,
      );
  }
  return { version: 3, vault, machines, keys: inventoryKeys };
}

function legacyInventory(value: unknown): Inventory {
  const input = record(value);
  if (
    Object.keys(input).some(
      (field) => !["version", "vault", "machines"].includes(field),
    )
  )
    throw new Error("Inventory must contain public information only");
  if (input.version !== 3)
    throw new Error(
      "Inventory version 3 with public keys and pinned fingerprints is required",
    );
  if (!isArray(input.machines) || input.machines.length === 0)
    throw new Error("The private inventory must contain machines");
  const hosts: InventoryHostInput[] = [];
  const keys: InventoryKeyInput[] = [];
  const machineNames = new Set<string>();
  for (const value of input.machines) {
    const machine = record(value);
    const allowed = new Set([
      "name",
      "hostname",
      "user",
      "platform",
      "localHostname",
      "publicKey",
      "keyFingerprint",
      "previousKeys",
    ]);
    if (Object.keys(machine).some((field) => !allowed.has(field)))
      throw new Error(
        "Machine registrations must contain public information only",
      );
    const name = token(machine.name, "machine name");
    if (machineNames.has(name))
      throw new Error(`Duplicate machine registration: ${name}`);
    machineNames.add(name);
    const previous = machine.previousKeys ?? [];
    if (!isArray(previous))
      throw new Error(`previousKeys must be an array: ${name}`);
    hosts.push({
      name: machine.name,
      hostname: machine.hostname,
      user: machine.user,
      platform: machine.platform,
      localHostname: machine.localHostname,
      keyName: name,
    });
    keys.push({
      name,
      publicKey: machine.publicKey,
      keyFingerprint: machine.keyFingerprint,
      previousKeys: previous,
    });
  }
  return buildInventory(input.vault, hosts, keys);
}

function isNotesField(field: Record<string, unknown>): boolean {
  if (field.section !== undefined && field.section !== null) return false;
  return (
    field.label === "notesPlain" ||
    field.id === "notesPlain" ||
    field.purpose === "NOTES"
  );
}

function isNewInventoryItem(item: Record<string, unknown>): boolean {
  const sections = item.sections;
  if (sections !== undefined && !isArray(sections))
    throw new Error("1Password item sections must be an array");
  if (isArray(sections) && sections.length > 0) return true;
  if (!isArray(item.fields)) return false;
  return item.fields.some((value) => !isNotesField(record(value)));
}

function parseInventorySections(item: Record<string, unknown>): Inventory {
  if (item.category !== undefined && item.category !== "SECURE_NOTE")
    throw new Error("Tailnet SSH inventory must be a Secure Note");
  if (!isArray(item.fields) || !isArray(item.sections))
    throw new Error("Section inventory requires fields and sections");

  const sections = new Map<string, string>();
  for (const value of item.sections) {
    const section = record(value);
    if (typeof section.id !== "string" || !section.id)
      throw new Error("Inventory sections require an id");
    if (typeof section.label !== "string")
      throw new Error("Inventory sections require a display label");
    if (sections.has(section.id))
      throw new Error(`Duplicate inventory section id: ${section.id}`);
    sections.set(section.id, section.label);
  }

  const rootFields = new Map<string, string>();
  const fieldsBySection = new Map<string, InventoryFieldMap>();
  let notesCount = 0;
  for (const value of item.fields) {
    const field = record(value);
    if (isNotesField(field)) {
      notesCount++;
      if (notesCount > 1) throw new Error("Duplicate notesPlain fields");
      if (
        field.type !== "STRING" ||
        (field.value !== undefined && typeof field.value !== "string")
      )
        throw new Error("notesPlain must be a STRING field");
      continue;
    }
    if (typeof field.label !== "string" || !field.label)
      throw new Error("Inventory fields require a label");
    if (
      field.type !== "STRING" ||
      (field.value !== undefined && typeof field.value !== "string")
    )
      throw new Error("Inventory fields must be STRING values");
    const fieldValue = typeof field.value === "string" ? field.value : "";
    if (field.section === undefined || field.section === null) {
      if (field.label !== "version" && field.label !== "vault")
        throw new Error(`Unknown inventory root field: ${field.label}`);
      if (rootFields.has(field.label))
        throw new Error(`Duplicate inventory root field: ${field.label}`);
      rootFields.set(field.label, fieldValue);
      continue;
    }
    const section = record(field.section);
    if (typeof section.id !== "string" || !sections.has(section.id))
      throw new Error("Unknown inventory section reference");
    let sectionFields = fieldsBySection.get(section.id);
    if (!sectionFields) {
      sectionFields = new Map();
      fieldsBySection.set(section.id, sectionFields);
    }
    if (sectionFields.has(field.label))
      throw new Error(`Duplicate field in inventory section: ${field.label}`);
    sectionFields.set(field.label, fieldValue);
  }

  if (rootFields.get("version") !== "4")
    throw new Error("Section inventory version 4 is required");
  if (!rootFields.has("vault"))
    throw new Error("Section inventory requires a vault field");

  const hosts: InventoryHostInput[] = [];
  const keys: InventoryKeyInput[] = [];
  for (const [id, label] of sections) {
    const values = fieldsBySection.get(id);
    if (!values || values.size === 0)
      throw new Error(`Inventory section is empty: ${label}`);
    const type = values.get("type");
    if (type === "host") {
      const allowed = new Set([
        "type",
        "name",
        "hostname",
        "user",
        "platform",
        "localHostname",
        "keyName",
      ]);
      for (const field of values.keys()) {
        if (!allowed.has(field))
          throw new Error(`Unknown host inventory field: ${field}`);
      }
      hosts.push({
        name: values.get("name"),
        hostname: values.get("hostname"),
        user: values.get("user"),
        platform: values.get("platform"),
        localHostname: values.get("localHostname"),
        keyName: values.get("keyName"),
      });
      continue;
    }
    if (type !== "key")
      throw new Error(`Inventory section type must be host or key: ${label}`);

    const allowed = new Set(["type", "name", "publicKey", "keyFingerprint"]);
    const previous = new Map<number, Map<string, string>>();
    for (const field of values.keys()) {
      if (allowed.has(field)) continue;
      const match =
        /^(previousPublicKey|previousKeyFingerprint|previousLegacyAgent)([1-9]\d*)$/.exec(
          field,
        );
      const kind = match?.[1];
      const suffix = match?.[2];
      if (!kind || !suffix)
        throw new Error(`Unknown key inventory field: ${field}`);
      const number = Number(suffix);
      let group = previous.get(number);
      if (!group) {
        group = new Map();
        previous.set(number, group);
      }
      group.set(kind, values.get(field) ?? "");
    }
    const previousKeys: Record<string, unknown>[] = [];
    const numbers = [...previous.keys()].sort((left, right) => left - right);
    for (let index = 0; index < numbers.length; index++) {
      const number = numbers[index];
      if (number !== index + 1)
        throw new Error("Previous key fields must be numbered consecutively");
      const group = previous.get(number);
      if (
        !group?.has("previousPublicKey") ||
        !group.has("previousKeyFingerprint")
      )
        throw new Error("Previous public keys and fingerprints must be paired");
      const oldPublicKey = group.get("previousPublicKey");
      const oldFingerprint = group.get("previousKeyFingerprint");
      if (!oldPublicKey || !oldFingerprint)
        throw new Error(
          "Previous public keys and fingerprints must be non-empty",
        );
      const legacyAgent = group.get("previousLegacyAgent");
      if (
        legacyAgent !== undefined &&
        legacyAgent !== "" &&
        legacyAgent !== "true"
      )
        throw new Error("previousLegacyAgent must be empty or true");
      previousKeys.push({
        publicKey: oldPublicKey,
        keyFingerprint: oldFingerprint,
        ...(legacyAgent === "true" ? { legacyAgent: true } : {}),
      });
    }
    keys.push({
      name: values.get("name"),
      publicKey: values.get("publicKey"),
      keyFingerprint: values.get("keyFingerprint"),
      previousKeys,
    });
  }
  return buildInventory(rootFields.get("vault"), hosts, keys);
}

function notesPlainValue(item: Record<string, unknown>): string {
  if (!isArray(item.fields)) throw new Error("1Password item requires fields");
  const notes = item.fields.filter((value) => isNotesField(record(value)));
  if (notes.length !== 1)
    throw new Error("Legacy inventory requires exactly one notesPlain field");
  const field = record(notes[0]);
  if (field.type !== "STRING" || typeof field.value !== "string")
    throw new Error("notesPlain must be a STRING field");
  return field.value;
}

export function parseInventoryItem(value: unknown): Inventory {
  const item = record(value);
  if (isNewInventoryItem(item)) return parseInventorySections(item);
  if (item.category !== undefined && item.category !== "SECURE_NOTE")
    throw new Error("Tailnet SSH inventory must be a Secure Note");
  return legacyInventory(JSON.parse(notesPlainValue(item)));
}

function normalizedHeading(value: string): string {
  return value.replace(/\s/g, "").toLowerCase();
}

function escapedAssignmentName(value: string): string {
  return value.replace(/[\\.=]/g, "\\$&");
}

function uniqueInventoryId(prefix: string, used: Set<string>): string {
  let candidate = prefix;
  let suffix = 0;
  while (used.has(candidate)) {
    suffix++;
    candidate = `${prefix}-${suffix}`;
  }
  used.add(candidate);
  return candidate;
}

export function buildRegisterKeyEdit(
  itemValue: unknown,
  request: RegisterKeyRequest,
): RegisterKeyEdit {
  const original = record(itemValue);
  if (!isNewInventoryItem(original)) {
    throw new Error(
      "Run inventory-template first to migrate the legacy inventory item",
    );
  }
  if (typeof original.id !== "string" || !original.id.trim()) {
    throw new Error("Inventory item requires a non-empty id");
  }
  const vault = record(original.vault);
  if (typeof vault.id !== "string" || !vault.id.trim()) {
    throw new Error("Inventory item requires a non-empty vault.id");
  }
  if (!isArray(original.sections) || !isArray(original.fields)) {
    throw new Error("Section inventory requires fields and sections");
  }

  const valuesForSuffix = [
    request.name,
    request.publicKey,
    request.keyFingerprint,
    ...(request.host
      ? [
          request.host.name,
          request.host.hostname,
          request.host.user,
          request.host.platform,
          request.host.localHostname,
        ]
      : [""]),
  ];
  const suffix = createHash("sha256")
    .update(JSON.stringify(valuesForSuffix))
    .digest("hex")
    .slice(0, 32);

  if (request.existingKey) {
    const registered = parseInventoryItem(original).keys.find(
      (entry) => entry.name === request.name,
    );
    if (!request.host || registered?.key.publicKey !== request.publicKey)
      throw new Error(
        `Key ${request.name} must already be registered with the same public key to add only its host`,
      );
  }
  const sections: RegisterKeySection[] = [];
  if (!request.existingKey)
    sections.push({
      label: `Key ${request.name} ${suffix}`,
      values: {
        type: "key",
        name: request.name,
        publicKey: request.publicKey,
        keyFingerprint: request.keyFingerprint,
      },
    });
  if (request.host) {
    sections.push({
      label: `Host ${request.host.name} ${suffix}`,
      values: {
        type: "host",
        name: request.host.name,
        hostname: request.host.hostname,
        user: request.host.user,
        platform: request.host.platform,
        localHostname: request.host.localHostname,
        keyName: request.name,
      },
    });
  }

  const existingLabels = original.sections.map((value) => {
    const section = record(value);
    if (typeof section.label !== "string")
      throw new Error("Inventory sections require a display label");
    return section.label;
  });
  for (const section of sections) {
    const collision = existingLabels.find(
      (label) => normalizedHeading(label) === normalizedHeading(section.label),
    );
    if (collision !== undefined) {
      throw new Error(`Inventory section heading already exists: ${collision}`);
    }
  }

  const clone = JSON.parse(JSON.stringify(original)) as Record<string, unknown>;
  const clonedSections = clone.sections;
  const clonedFields = clone.fields;
  if (!isArray(clonedSections) || !isArray(clonedFields)) {
    throw new Error("Section inventory requires fields and sections");
  }
  const usedIds = new Set<string>();
  for (const value of [...clonedSections, ...clonedFields]) {
    const entry = record(value);
    if (typeof entry.id === "string") usedIds.add(entry.id);
  }

  const assignments: string[] = [];
  for (const section of sections) {
    const kind = section.values.type === "key" ? "key" : "host";
    const sectionId = uniqueInventoryId(
      `register-key-${kind}-${suffix}`,
      usedIds,
    );
    clonedSections.push({ id: sectionId, label: section.label });
    for (const [fieldLabel, fieldValue] of Object.entries(section.values)) {
      const fieldId = uniqueInventoryId(
        `register-key-field-${createHash("sha256")
          .update(`${sectionId}\0${fieldLabel}`)
          .digest("hex")
          .slice(0, 32)}`,
        usedIds,
      );
      clonedFields.push({
        id: fieldId,
        type: "STRING",
        label: fieldLabel,
        value: fieldValue,
        section: { id: sectionId, label: section.label },
      });
      assignments.push(
        `${escapedAssignmentName(section.label)}.${escapedAssignmentName(fieldLabel)}[text]=${fieldValue}`,
      );
    }
  }

  parseInventoryItem(clone);
  return { item: clone, sections, assignments };
}

export function inventoryTemplate(value: unknown): Record<string, unknown> {
  const item = record(value);
  const inventory = parseInventoryItem(item);
  if (isNewInventoryItem(item))
    return JSON.parse(JSON.stringify(item)) as Record<string, unknown>;

  if (!isArray(item.fields)) throw new Error("1Password item requires fields");
  const fields: Record<string, unknown>[] = item.fields.map((value) => {
    const field = record(value);
    if (!isNotesField(field)) return { ...field };
    const blank = { ...field };
    delete blank.value;
    return blank;
  });
  const sections: Record<string, string>[] = [];
  const makeSection = (
    kind: "host" | "key",
    name: string,
    values: Record<string, string>,
  ) => {
    const id = `tailnet-${kind}-${createHash("sha256")
      .update(`${kind}\0${name}`)
      .digest("hex")
      .slice(0, 20)}`;
    const label = `${kind === "host" ? "Host" : "Key"} ${name}`;
    sections.push({ id, label });
    for (const [fieldLabel, fieldValue] of Object.entries(values)) {
      fields.push({
        id: `field-${createHash("sha256")
          .update(`${id}\0${fieldLabel}`)
          .digest("hex")
          .slice(0, 20)}`,
        type: "STRING",
        label: fieldLabel,
        value: fieldValue,
        section: { id, label },
      });
    }
  };
  const rootField = (label: string, fieldValue: string) => {
    fields.push({
      id: `field-${createHash("sha256")
        .update(`root\0${label}`)
        .digest("hex")
        .slice(0, 20)}`,
      type: "STRING",
      label,
      value: fieldValue,
    });
  };
  rootField("version", "4");
  rootField("vault", inventory.vault);
  for (const machine of inventory.machines) {
    makeSection("host", machine.name, {
      type: "host",
      name: machine.name,
      hostname: machine.hostname,
      user: machine.user,
      platform: machine.platform,
      localHostname: machine.localHostname,
      keyName: machine.keyName,
    });
  }
  for (const entry of inventory.keys) {
    const values: Record<string, string> = {
      type: "key",
      name: entry.name,
      publicKey: entry.key.publicKey,
      keyFingerprint: entry.key.keyFingerprint,
    };
    entry.previousKeys.forEach((previous, index) => {
      const number = index + 1;
      values[`previousPublicKey${number}`] = previous.publicKey;
      values[`previousKeyFingerprint${number}`] = previous.keyFingerprint;
      if (previous.legacyAgent) values[`previousLegacyAgent${number}`] = "true";
    });
    makeSection("key", entry.name, values);
  }
  const output: Record<string, unknown> = {
    ...item,
    fields,
    sections,
  };
  if (typeof output.notesPlain === "string") output.notesPlain = "";
  return output;
}

function read1PasswordItem(run: CommandRunner): Record<string, unknown> {
  return record(
    JSON.parse(
      run("op", ["item", "get", "Tailnet SSH inventory", "--format", "json"], {
        encoding: "utf8",
      }),
    ),
  );
}

function loadInventory(run: CommandRunner): Inventory {
  return parseInventoryItem(read1PasswordItem(run));
}

function normalizeHostname(value: string): string {
  return value.toLowerCase().replace(/\.local$/, "");
}

function localMachine(inventory: Inventory): Machine {
  const matches = inventory.machines.filter(
    (machine) =>
      machine.platform === process.platform &&
      normalizeHostname(machine.localHostname) ===
        normalizeHostname(hostname()),
  );
  const local = matches[0];
  if (matches.length !== 1 || !local)
    throw new Error(
      "Inventory must match this computer's platform and localHostname exactly once",
    );
  return local;
}

function settingsFor(
  inventory: Inventory,
  machine: Machine,
  includePrevious: boolean,
): Settings {
  return validateSettings({
    clientPublicKey: machine.key.publicKey,
    identityMode: "local",
    localName: machine.name,
    authorizedKeys: inventory.keys.flatMap((entry) => [
      entry.key.publicKey,
      ...(includePrevious || entry.sourceOnly
        ? entry.previousKeys.map((key) => key.publicKey)
        : []),
    ]),
    hosts: inventory.machines.map(({ name, hostname, user, platform }) => ({
      name,
      hostname,
      user,
      platform,
    })),
  });
}

export function bootstrapFrom1Password(
  name: string,
  run: CommandRunner = execFileSync,
): Settings {
  const inventory = loadInventory(run);
  const machine = inventory.machines.find((entry) => entry.name === name);
  if (!machine) throw new Error(`Machine is not registered: ${name}`);
  return settingsFor(inventory, machine, true);
}

// A source-only key belongs to a computer that only connects out, such as
// Windows beside WSL on the same PC. It gets the host list and nothing to
// accept: no other key is allowed into it.
export function bootstrapClientFrom1Password(
  keyName: string,
  run: CommandRunner = execFileSync,
): Settings {
  const inventory = loadInventory(run);
  const entry = inventory.keys.find((candidate) => candidate.name === keyName);
  if (!entry) throw new Error(`Key is not registered: ${keyName}`);
  if (!entry.sourceOnly)
    throw new Error(
      `Key belongs to a registered machine; use bootstrap for it: ${keyName}`,
    );
  return validateSettings({
    clientPublicKey: entry.key.publicKey,
    identityMode: "local",
    authorizedKeys: [],
    hosts: inventory.machines.map(({ name, hostname, user, platform }) => ({
      name,
      hostname,
      user,
      platform,
    })),
  });
}

// Tailscale authenticates every peer by its node key, so an address that
// `tailscale status` attributes to a peer reaches that peer and nothing else.
// trust-hosts relies on this to record SSH host keys without a second channel.
interface TailscaleNode {
  dnsName: string;
  addresses: string[];
}
interface TailscaleStatus {
  self: TailscaleNode;
  peers: TailscaleNode[];
}
const MAC_TAILSCALE = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";

function tailscaleNode(value: unknown): TailscaleNode {
  const node = record(value);
  return {
    dnsName:
      typeof node.DNSName === "string"
        ? node.DNSName.replace(/\.$/, "").toLowerCase()
        : "",
    addresses: isArray(node.TailscaleIPs)
      ? node.TailscaleIPs.filter(
          (address): address is string => typeof address === "string",
        )
      : [],
  };
}

export function readTailscaleStatus(
  run: CommandRunner = execFileSync,
  platform: NodeJS.Platform = process.platform,
): TailscaleStatus {
  const args = ["status", "--json"];
  const options = { encoding: "utf8" as const, timeout: 15_000 };
  let output: string;
  try {
    output = run("tailscale", args, options);
  } catch (error) {
    // The standalone macOS app does not put its CLI on PATH.
    if (platform !== "darwin" || !existsSync(MAC_TAILSCALE))
      throw new Error(
        "Could not run `tailscale status --json`; install Tailscale and sign in to the tailnet",
        { cause: error },
      );
    output = run(MAC_TAILSCALE, args, options);
  }
  const status = record(JSON.parse(output));
  if (status.BackendState !== "Running")
    throw new Error(
      "Tailscale is not connected; sign in to the tailnet and try again",
    );
  const self = tailscaleNode(status.Self);
  if (!self.dnsName)
    throw new Error("Tailscale reports no MagicDNS name for this computer");
  return {
    self,
    peers: Object.values(record(status.Peer ?? {})).map(tailscaleNode),
  };
}

function tailscaleAddress(address: string): boolean {
  const v4 = /^100\.(\d+)\.\d+\.\d+$/.exec(address);
  if (v4) {
    const second = Number(v4[1]);
    return second >= 64 && second <= 127;
  }
  return address.toLowerCase().startsWith("fd7a:115c:a1e0:");
}

function nodesFor(target: string, nodes: TailscaleNode[]): TailscaleNode[] {
  const wanted = target.toLowerCase().replace(/\.$/, "");
  return nodes.filter(
    (node) =>
      node.dnsName === wanted ||
      node.dnsName.split(".")[0] === wanted ||
      node.addresses.includes(wanted),
  );
}

function knownHostsPath(home: string): string {
  return join(home, ".ssh", "known_hosts");
}

function knownHost(home: string, host: string, run: CommandRunner): boolean {
  const path = knownHostsPath(home);
  regularFile(path);
  if (!existsSync(path)) return false;
  try {
    return (
      run("ssh-keygen", ["-F", host, "-f", path], {
        encoding: "utf8",
        timeout: 10_000,
      }).trim() !== ""
    );
  } catch {
    // ssh-keygen -F exits 1 when the host is absent.
    return false;
  }
}

// Records the SSH host key of every listed host that known_hosts lacks. A key
// that is already present is never replaced, so a changed host key still
// stops later connections.
export function trustHosts(
  home: string,
  hosts: Host[],
  run: CommandRunner = execFileSync,
  writeOutput: (text: string) => void = (text) => console.log(text),
  status: TailscaleStatus = readTailscaleStatus(run),
): void {
  const failures: string[] = [];
  for (const host of hosts) {
    if (nodesFor(host.hostname, [status.self]).length) continue;
    if (knownHost(home, host.hostname, run)) {
      writeOutput(`tailnet-ssh: host key of ${host.name} is already known`);
      continue;
    }
    const peers = nodesFor(host.hostname, status.peers);
    const peer = peers[0];
    if (peers.length !== 1 || !peer) {
      failures.push(
        `${host.name}: ${peers.length ? "several" : "no"} tailnet peers match ${host.hostname}`,
      );
      continue;
    }
    const address =
      peer.addresses.find((value) => value.includes(".")) ?? peer.addresses[0];
    if (!address || !tailscaleAddress(address)) {
      failures.push(`${host.name}: no Tailscale address for ${host.hostname}`);
      continue;
    }
    let scanned: string;
    try {
      scanned = run("ssh-keyscan", ["-T", "10", "-t", "ed25519", address], {
        encoding: "utf8",
        timeout: 30_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      scanned = "";
    }
    const keys = scanned
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(
        (words) =>
          words.length >= 3 &&
          words[0] === address &&
          words[1] === "ssh-ed25519",
      )
      .map((words) => authorizedPublicKey(`${words[1]} ${words[2]}`));
    const hostKey = keys[0];
    if (keys.length !== 1 || !hostKey) {
      failures.push(
        `${host.name}: no SSH server answered at ${address} (is it online with SSH enabled?)`,
      );
      continue;
    }
    privateDirectory(join(home, ".ssh"));
    const path = knownHostsPath(home);
    const current = readOptional(path);
    writeFileSync(
      path,
      `${current && !current.endsWith("\n") ? "\n" : ""}${host.hostname} ${hostKey}\n`,
      { flag: "a", mode: 0o600 },
    );
    writeOutput(
      `tailnet-ssh: trusted host key of ${host.name} via Tailscale (${address}): ${fingerprint(hostKey)}`,
    );
  }
  if (failures.length)
    throw new Error(
      `Could not record host keys:\n  ${failures.join("\n  ")}\nRun dotfiles tailnet-ssh trust-hosts again once these machines are reachable`,
    );
}

export interface EnrollOptions extends RegisterKeyOptions {
  platform?: NodeJS.Platform;
  localHostname?: string;
  user?: string;
}

function pendingKeyPath(home: string): string {
  return join(home, ".config", "tailnet-ssh", "enroll-key.pub");
}

// Reuse the key from an enrollment that stopped before registering, so a rerun
// does not leave a trail of unregistered keys.
function pendingKey(home: string): string | undefined {
  const path = pendingKeyPath(home);
  const text = readOptional(path).trim();
  if (!text) return undefined;
  try {
    const key = publicKey(text);
    verifyLocalKey(home, key);
    return key;
  } catch {
    return undefined;
  }
}

export function defaultMachineName(localHostname: string): string {
  return normalizeHostname(localHostname).split(".")[0] ?? "";
}

// Runs every step a new macOS or Linux machine can do by itself: generate its
// key, register it through 1Password, import its settings, and record the
// other machines' host keys. Rerunning resumes where an earlier run stopped.
export function enroll(
  home: string,
  name: string | undefined,
  run: CommandRunner = execFileSync,
  options: EnrollOptions = {},
): Machine {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux")
    throw new Error(
      "enroll supports macOS and Linux; on Windows follow the source-only steps in docs/tailnet-ssh.md",
    );
  const writeOutput =
    options.writeOutput ?? ((text: string) => console.log(text));
  const localHostname = options.localHostname ?? hostname();
  const status = readTailscaleStatus(run, platform);
  let inventory = loadInventory(run);
  const isLocal = (machine: Machine) =>
    machine.platform === platform &&
    normalizeHostname(machine.localHostname) ===
      normalizeHostname(localHostname);
  let machine = inventory.machines.find(isLocal);
  if (machine) {
    if (name !== undefined && machine.name !== name)
      throw new Error(
        `This computer is already registered as ${machine.name}; run enroll without a name or with ${machine.name}`,
      );
    writeOutput(
      `tailnet-ssh: already registered as ${machine.name}; skipping registration`,
    );
  } else {
    const alias = token(name ?? defaultMachineName(localHostname), "name");
    // A key section without its host section is what an interrupted earlier
    // registration leaves; add only the host when this computer holds the key.
    const registered = inventory.keys.find((entry) => entry.name === alias);
    let key: string | undefined;
    if (registered) {
      const owner = inventory.machines.find((entry) => entry.keyName === alias);
      if (owner)
        throw new Error(
          `Key ${alias} already belongs to ${owner.name} (${owner.localHostname}); choose another name`,
        );
      try {
        verifyLocalKey(home, registered.key.publicKey);
      } catch (error) {
        throw new Error(
          `Key ${alias} is in 1Password but its private key is not on this computer; choose another name or delete that key section`,
          { cause: error },
        );
      }
      key = registered.key.publicKey;
      writeOutput(
        `tailnet-ssh: key ${alias} is already registered; adding only its host`,
      );
    } else key = pendingKey(home);
    if (!key) {
      key = generateLocalKey(home, run).publicKey;
      privateDirectory(join(home, ".config", "tailnet-ssh"));
      writePrivate(pendingKeyPath(home), `${key}\n`);
    }
    writeOutput(
      `tailnet-ssh: this computer's key is ${fingerprint(key)}; the plan on the distributing machine must list it`,
    );
    registerKey(
      JSON.stringify({
        name: alias,
        publicKey: key,
        host: {
          name: alias,
          hostname: status.self.dnsName,
          user: options.user ?? userInfo().username,
          platform,
          localHostname,
        },
      }),
      home,
      run,
      { ...options, existingKey: registered !== undefined },
    );
    inventory = loadInventory(run);
    machine = inventory.machines.find(
      (entry) => entry.name === alias && isLocal(entry),
    );
    if (!machine)
      throw new Error(
        `Registration of ${alias} is not in the inventory; check 1Password and run enroll again`,
      );
    rmSync(pendingKeyPath(home), { force: true });
  }
  try {
    verifyLocalKey(home, machine.key.publicKey);
  } catch (error) {
    throw new Error(
      `${machine.name} is registered with a key that is not on this computer; rotate its key as in docs/tailnet-ssh.md`,
      { cause: error },
    );
  }
  importSettings(home, settingsFor(inventory, machine, true));
  writeOutput(`tailnet-ssh: imported the settings for ${machine.name}`);
  let trustError: unknown;
  try {
    trustHosts(
      home,
      inventory.machines.filter((entry) => entry !== machine),
      run,
      writeOutput,
      status,
    );
  } catch (error) {
    trustError = error;
  }
  writeOutput(
    [
      "",
      "Next steps:",
      ...(platform === "darwin"
        ? [
            "  0. On this Mac, turn on System Settings > General > Sharing > Remote Login for this user.",
          ]
        : []),
      "  1. On the machine that runs sync:",
      "       dotfiles tailnet-ssh trust-hosts",
      "       dotfiles tailnet-ssh plan",
      `     Check that the plan adds ${fingerprint(machine.key.publicKey)}, then run the sync command it prints.`,
      "  2. Back on this computer:",
      ...(trustError ? ["       dotfiles tailnet-ssh trust-hosts"] : []),
      "       dotfiles tailnet-ssh check",
    ].join("\n"),
  );
  if (trustError) throw trustError;
  return machine;
}

function sshArgs(
  home: string,
  machine: Host,
  identity: string,
  fallbackIdentity?: string,
  legacyAgent = false,
): string[] {
  return [
    "-F",
    "/dev/null",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    `UserKnownHostsFile="${join(home, ".ssh", "known_hosts")}"`,
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=2",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardX11=no",
    "-o",
    "IdentitiesOnly=yes",
    ...(!legacyAgent
      ? ["-o", "IdentityAgent=none"]
      : process.platform === "darwin"
        ? [
            "-o",
            `IdentityAgent="${join(homedir(), "Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock")}"`,
          ]
        : []),
    "-i",
    identity,
    ...(fallbackIdentity ? ["-i", fallbackIdentity] : []),
    `${machine.user}@${machine.hostname}`,
  ];
}

function nodeCommand(script: string): string {
  return `if command -v node >/dev/null 2>&1; then node -e ${shellQuote(script)}; else "$HOME/.local/bin/mise" exec -- node -e ${shellQuote(script)}; fi`;
}

// Used by both the read-only preflight and the remote installer's comparison.
const snapshotReader = `
const fs = require('node:fs');
const path = require('node:path');
const home = require('node:os').homedir();
const directory = path.join(home, '.ssh');
const sshEntry = fs.lstatSync(directory, {throwIfNoEntry:false});
if (sshEntry && !sshEntry.isDirectory()) throw new Error('Expected a real .ssh directory');
function read(file) {
  const entry = fs.lstatSync(file, {throwIfNoEntry:false});
  if (entry && !entry.isFile()) throw new Error('Expected a regular file: ' + file);
  return entry ? fs.readFileSync(file, 'utf8') : '';
}
const snapshot = {
  config: read(path.join(directory, 'config')),
  authorizedKeys: read(path.join(directory, 'authorized_keys')),
  clientPublicKey: read(path.join(directory, 'tailnet-login.pub')),
  settings: read(path.join(home, '.config', 'tailnet-ssh', 'settings.json')),
};
`;

function parseSnapshot(value: string): Snapshot {
  const input = record(JSON.parse(value));
  const string = (value: unknown): string => {
    if (typeof value !== "string") throw new Error("Invalid SSH snapshot");
    return value;
  };
  return {
    config: string(input.config),
    authorizedKeys: string(input.authorizedKeys),
    clientPublicKey: string(input.clientPublicKey),
    settings: string(input.settings),
  };
}

function keysInBlock(content: string): string[] {
  replaceBlock(content, []); // Validate markers before interpreting the block.
  const block = content.split(`${begin}\n`)[1]?.split(`\n${end}`)[0];
  if (!block) return [];
  return block
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const match =
        /^(?:from="100\.64\.0\.0\/10,fd7a:115c:a1e0::\/48" )?((?:ssh-ed25519|ecdsa-sha2-nistp256) [A-Za-z0-9+/]+={0,2})$/.exec(
          line,
        );
      if (!match)
        throw new Error(
          "Unexpected directive in managed authorized_keys block",
        );
      return authorizedPublicKey(match[1]);
    });
}

// A remote key-pair check returns no private material, only the SSH snapshot.
const remoteKeyVerifier = `
function verifyLocalKey(expected) {
  const crypto = require('node:crypto');
  const blob = Buffer.from(expected.slice('ssh-ed25519 '.length), 'base64');
  const id = crypto.createHash('sha256').update(blob).digest('hex');
  const keys = path.join(home, '.ssh', 'tailnet-keys');
  const file = path.join(keys, id);
  const directoryEntry = fs.lstatSync(keys, {throwIfNoEntry:false});
  const entry = fs.lstatSync(file, {throwIfNoEntry:false});
  if (!directoryEntry || !directoryEntry.isDirectory() || !entry || !entry.isFile()) throw new Error('Machine-local private key is missing or not a regular file');
  if ((entry.mode & 0o777) !== 0o600) throw new Error('Machine-local private key must have permissions 600');
  const derived = require('node:child_process').execFileSync('ssh-keygen', ['-y', '-P', '', '-f', file], {encoding:'utf8', timeout:10000}).trim();
  if (derived !== expected) throw new Error('Machine-local private key does not match the registered public key');
}
`;

function withHostKeyHint<T>(machine: Host, action: () => T): T {
  try {
    return action();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    if (!/host key/i.test(detail)) throw error;
    throw new Error(
      `${detail.trim()}\nIf ${machine.name} is new, record its host key with dotfiles tailnet-ssh trust-hosts`,
      { cause: error },
    );
  }
}

function createPlan(
  home: string,
  inventory: Inventory,
  run: CommandRunner,
  script: string,
  probeKey: string,
  identity: string,
  legacyAgent: boolean,
): SyncPlan {
  const local = localMachine(inventory);
  const targets = inventory.machines.map((machine): PlannedMachine => {
    const before =
      machine === local
        ? readSnapshot(home)
        : parseSnapshot(
            withHostKeyHint(machine, () =>
              run(
                "ssh",
                [
                  ...sshArgs(home, machine, identity, probeKey, legacyAgent),
                  nodeCommand(
                    `${snapshotReader}${remoteKeyVerifier}verifyLocalKey(${JSON.stringify(machine.key.publicKey)});process.stdout.write(JSON.stringify(snapshot));`,
                  ),
                ],
                { encoding: "utf8", timeout: 30_000 },
              ),
            ),
          );
    const client = publicKey(before.clientPublicKey.trim());
    if (
      ![machine.key, ...machine.previousKeys].some(
        (key) => key.publicKey === client,
      )
    )
      throw new Error(
        `Unregistered client key on ${machine.name}; check the machine locally`,
      );
    const final = settingsFor(inventory, machine, false);
    const selected = [machine.key, ...machine.previousKeys].find(
      (key) => key.publicKey === client,
    );
    const stage: Settings = {
      ...settingsFor(inventory, machine, true),
      clientPublicKey: client,
      identityMode: selected?.legacyAgent ? "legacy-agent" : "local",
    };
    renderSnapshot(before, stage, machine.platform);
    keysInBlock(before.authorizedKeys);
    return { machine, before, stage, final };
  });
  const scriptDigest = hash(script);
  const digest = hash(
    JSON.stringify({
      inventory,
      targets,
      scriptDigest,
      knownHosts: hash(readOptional(join(home, ".ssh", "known_hosts"))),
    }),
  );
  return { digest, scriptDigest, targets };
}

function printPlan(plan: SyncPlan) {
  console.log(
    "tailnet-ssh: review this plan (no SSH configuration has changed)",
  );
  console.log(`helper SHA256:${plan.scriptDigest}`);
  for (const target of plan.targets) {
    const old = new Set(
      keysInBlock(target.before.authorizedKeys).map(fingerprint),
    );
    const next = new Set(target.final.authorizedKeys.map(fingerprint));
    console.log(
      `${target.machine.name}: ${target.machine.user}@${target.machine.hostname}`,
    );
    console.log(
      `  client ${fingerprint(target.before.clientPublicKey.trim())} -> ${fingerprint(target.final.clientPublicKey)}`,
    );
    console.log(`  registered public key ${target.machine.key.keyFingerprint}`);
    for (const previous of target.machine.previousKeys) {
      console.log(
        `  previous public key ${previous.keyFingerprint}${previous.legacyAgent ? " (legacy agent)" : ""}`,
      );
    }
    for (const key of next) if (!old.has(key)) console.log(`  add ${key}`);
    for (const key of old) if (!next.has(key)) console.log(`  remove ${key}`);
    for (const key of target.stage.authorizedKeys) {
      const pin = fingerprint(key);
      if (!next.has(pin))
        console.log(`  temporary ${old.has(pin) ? "keep" : "add"} ${pin}`);
    }
    console.log(
      `  configuration snapshot SHA256:${snapshotHash(target.before)}`,
    );
  }
  console.log(`dotfiles tailnet-ssh sync --approve ${plan.digest}`);
}

const installer = `${snapshotReader}
const cp = require('node:child_process');
const crypto = require('node:crypto');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const digest = crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
if (digest !== payload.expectedSnapshot) throw new Error('SSH configuration changed since the approved plan');
const directoryBin = path.join(home, '.local', 'bin');
const directoryEntry = fs.lstatSync(directoryBin, {throwIfNoEntry:false});
if (directoryEntry && !directoryEntry.isDirectory()) throw new Error('Expected a real helper directory');
fs.mkdirSync(directoryBin, {recursive:true, mode:0o700});
const target = path.join(directoryBin, 'tailnet-ssh.mts');
const entry = fs.lstatSync(target, {throwIfNoEntry:false});
if (entry && !entry.isFile()) throw new Error('tailnet-ssh must be a regular file');
const temporary = path.join(directoryBin, 'tailnet-ssh.tmp-' + process.pid + '.mts');
try {
  fs.writeFileSync(temporary, payload.script, {mode:0o700, flag:'wx'});
  const url = require('node:url').pathToFileURL(temporary).href;
  cp.execFileSync(process.execPath, ['-e', 'import(' + JSON.stringify(url) + ')']);
  fs.renameSync(temporary, target);
} finally {
  if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
}
cp.execFileSync(process.execPath, [target, 'import'], {input:JSON.stringify(payload.settings), stdio:['pipe','inherit','inherit']});
`;

export function syncFrom1Password(
  home: string,
  run: CommandRunner = execFileSync,
  approval?: string,
): SyncPlan {
  const inventory = loadInventory(run);
  const local = localMachine(inventory);
  const current = publicKey(readSnapshot(home).clientPublicKey.trim());
  const selected = [local.key, ...local.previousKeys].find(
    (key) => key.publicKey === current,
  );
  if (!selected)
    throw new Error(
      `Unregistered client key on ${local.name}; check the machine locally`,
    );
  const legacyAgent = selected.legacyAgent === true;
  const identity = legacyAgent
    ? join(home, ".ssh", "tailnet-login.pub")
    : verifyLocalKey(home, current);
  const probeKey = verifyLocalKey(home, local.key.publicKey);
  const script = readFileSync(new URL(import.meta.url), "utf8");
  // Preflight and staging may use either registered controller key. This also
  // reaches receivers that already finalized before an earlier run failed.
  const plan = createPlan(
    home,
    inventory,
    run,
    script,
    probeKey,
    identity,
    legacyAgent,
  );
  if (approval === undefined) {
    printPlan(plan);
    return plan;
  }
  if (!/^[a-f0-9]{64}$/.test(approval) || plan.digest !== approval)
    throw new Error(
      "Plan changed or approval is invalid; review a fresh plan before syncing",
    );
  const apply = (
    target: PlannedMachine,
    settings: Settings,
    expected: Snapshot,
    final: boolean,
  ) => {
    if (target.machine === local) {
      if (snapshotHash(readSnapshot(home)) !== snapshotHash(expected))
        throw new Error(
          "Local SSH configuration changed since the approved plan",
        );
      importSettings(home, settings);
    } else {
      const args = final
        ? sshArgs(home, target.machine, probeKey)
        : sshArgs(home, target.machine, identity, probeKey, legacyAgent);
      run("ssh", [...args, nodeCommand(installer)], {
        encoding: "utf8",
        timeout: 30_000,
        input: JSON.stringify({
          script,
          settings,
          expectedSnapshot: snapshotHash(expected),
        }),
        stdio: ["pipe", "inherit", "inherit"],
      });
    }
  };
  // Stage only explicitly registered keys and preserve each sending identity.
  const remoteThenLocal = [
    ...plan.targets.filter((target) => target.machine !== local),
    ...plan.targets.filter((target) => target.machine === local),
  ];
  for (const target of remoteThenLocal) {
    console.log(`tailnet-ssh: stage ${target.machine.name}`);
    apply(target, target.stage, target.before, false);
  }
  // The new controller key must authenticate independently of the old one.
  for (const target of plan.targets) {
    if (target.machine === local) continue;
    run("ssh", [...sshArgs(home, target.machine, probeKey), "true"], {
      encoding: "utf8",
      timeout: 30_000,
    });
  }
  for (const target of remoteThenLocal) {
    console.log(`tailnet-ssh: final ${target.machine.name}`);
    apply(
      target,
      target.final,
      renderSnapshot(target.before, target.stage, target.machine.platform),
      true,
    );
  }
  console.log(
    "tailnet-ssh: all machines synchronized; verify outgoing access on each machine before deleting previous keys",
  );
  return plan;
}

export function checkConnections(
  home: string,
  run: CommandRunner = execFileSync,
) {
  const settings = validateSettings(
    JSON.parse(
      readOptional(join(home, ".config", "tailnet-ssh", "settings.json")),
    ),
  );
  if (settings.identityMode !== "local")
    throw new Error(
      "Finish migrating to a machine-local key before checking connections",
    );
  const identity = verifyLocalKey(home, settings.clientPublicKey);
  for (const host of settings.hosts) {
    if (host.name === settings.localName) continue;
    run("ssh", [...sshArgs(home, host, identity), "true"], {
      encoding: "utf8",
      timeout: 30_000,
    });
    console.log(`tailnet-ssh: authenticated ${host.name}`);
  }
}

interface ContentDifference {
  label: string;
  section: string;
}

function sectionLabels(item: Record<string, unknown>): Map<string, string> {
  const result = new Map<string, string>();
  if (!isArray(item.sections)) return result;
  for (const value of item.sections) {
    const section = record(value);
    if (typeof section.id === "string" && typeof section.label === "string") {
      result.set(section.id, section.label);
    }
  }
  return result;
}

function fieldDescription(
  fieldValue: unknown,
  labels: Map<string, string>,
): ContentDifference {
  const field = record(fieldValue);
  const section =
    field.section === undefined || field.section === null
      ? "(root)"
      : (labels.get(String(record(field.section).id)) ?? "(unknown section)");
  return {
    label: typeof field.label === "string" ? field.label : "(unknown field)",
    section,
  };
}

function fieldSectionId(field: Record<string, unknown>): string | undefined {
  const reference = field.section;
  if (!reference || typeof reference !== "object" || Array.isArray(reference)) {
    return undefined;
  }
  const id = (reference as Record<string, unknown>).id;
  return typeof id === "string" ? id : undefined;
}

function recordMap(values: unknown[], keyPrefix: string) {
  const entries = new Map<string, Record<string, unknown>>();
  const duplicates = new Set<string>();
  values.forEach((value, index) => {
    const entry = record(value);
    const key =
      typeof entry.id === "string" && entry.id
        ? `id:${entry.id}`
        : `index:${index}`;
    const mapKey = `${keyPrefix}${key}`;
    if (entries.has(mapKey)) duplicates.add(key);
    entries.set(mapKey, entry);
  });
  return { entries, duplicates };
}

function existingContentDifferences(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): ContentDifference[] {
  const differences: ContentDifference[] = [];
  if (before.id !== after.id) {
    differences.push({ label: "item id", section: "(item)" });
  }
  const beforeVault = record(before.vault);
  const afterVault = record(after.vault);
  if (beforeVault.id !== afterVault.id) {
    differences.push({ label: "vault.id", section: "(item)" });
  }
  if (!isArray(before.sections) || !isArray(after.sections)) {
    differences.push({ label: "sections", section: "(item)" });
  } else {
    const oldSections = recordMap(before.sections, "section:");
    const currentSections = recordMap(after.sections, "section:");
    for (const [key, section] of oldSections.entries) {
      const current = currentSections.entries.get(key);
      if (!current || !isDeepStrictEqual(section, current)) {
        differences.push({
          label: "section",
          section:
            typeof section.label === "string"
              ? section.label
              : "(unknown section)",
        });
      }
    }
    if (oldSections.duplicates.size || currentSections.duplicates.size) {
      differences.push({ label: "section id", section: "(item)" });
    }
  }
  if (!isArray(before.fields) || !isArray(after.fields)) {
    differences.push({ label: "fields", section: "(item)" });
  } else {
    const oldFields = recordMap(before.fields, "field:");
    const currentFields = recordMap(after.fields, "field:");
    const oldLabels = sectionLabels(before);
    for (const [key, field] of oldFields.entries) {
      const current = currentFields.entries.get(key);
      if (!current || !isDeepStrictEqual(field, current)) {
        differences.push(fieldDescription(field, oldLabels));
      }
    }
    if (oldFields.duplicates.size || currentFields.duplicates.size) {
      differences.push({ label: "field id", section: "(item)" });
    }
  }
  return differences;
}

function uniqueDescriptions(differences: ContentDifference[]): string[] {
  return [
    ...new Set(
      differences.map(({ label, section }) => `${label} (${section})`),
    ),
  ];
}

function registerKeyResultDifferences(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  additions: RegisterKeySection[],
): ContentDifference[] {
  const differences = existingContentDifferences(before, after);
  if (!isArray(before.sections) || !isArray(after.sections)) {
    return differences;
  }
  if (!isArray(before.fields) || !isArray(after.fields)) {
    return differences;
  }
  const previousSectionIds = new Set(
    before.sections.map((value) => record(value).id),
  );
  const expectedLabels = new Set(additions.map((section) => section.label));
  const addedSections = after.sections
    .map((value) => record(value))
    .filter((section) => !previousSectionIds.has(section.id));
  if (addedSections.length !== additions.length) {
    differences.push({ label: "new sections", section: "(item)" });
  }

  const labels = sectionLabels(after);
  const expectedSectionIds = new Set<string>();
  for (const expected of additions) {
    const matches = addedSections.filter(
      (section) => section.label === expected.label,
    );
    if (matches.length !== 1) {
      differences.push({ label: "section", section: expected.label });
      continue;
    }
    const section = matches[0];
    if (!section) continue;
    if (
      typeof section.id !== "string" ||
      !section.id ||
      previousSectionIds.has(section.id)
    ) {
      differences.push({ label: "section id", section: expected.label });
      continue;
    }
    expectedSectionIds.add(section.id);
    const fields = after.fields
      .map((value) => record(value))
      .filter((field) => fieldSectionId(field) === section.id);
    for (const [fieldLabel, expectedValue] of Object.entries(expected.values)) {
      const matchesForLabel = fields.filter(
        (field) => field.label === fieldLabel,
      );
      const field = matchesForLabel[0];
      if (matchesForLabel.length !== 1 || !field) {
        differences.push({ label: fieldLabel, section: expected.label });
        continue;
      }
      if (
        field.type !== "STRING" ||
        field.value !== expectedValue ||
        record(field.section).label !== expected.label
      ) {
        differences.push({ label: fieldLabel, section: expected.label });
      }
    }
    for (const field of fields) {
      if (!Object.hasOwn(expected.values, String(field.label))) {
        differences.push({
          label:
            typeof field.label === "string" ? field.label : "(unknown field)",
          section: expected.label,
        });
      }
    }
  }
  for (const section of addedSections) {
    if (
      typeof section.label !== "string" ||
      !expectedLabels.has(section.label)
    ) {
      differences.push({
        label: "unexpected section",
        section:
          typeof section.label === "string"
            ? section.label
            : "(unknown section)",
      });
    }
  }

  const previousFieldIds = new Set(
    before.fields
      .map((value) => record(value).id)
      .filter((id) => typeof id === "string"),
  );
  const addedFields = after.fields
    .map((value) => record(value))
    .filter(
      (field) =>
        typeof field.id !== "string" || !previousFieldIds.has(field.id),
    );
  const expectedFieldCount = additions.reduce(
    (total, section) => total + Object.keys(section.values).length,
    0,
  );
  if (addedFields.length !== expectedFieldCount) {
    differences.push({ label: "new fields", section: "(item)" });
  }
  for (const field of addedFields) {
    const sectionId = fieldSectionId(field);
    if (typeof sectionId !== "string" || !expectedSectionIds.has(sectionId)) {
      const description = fieldDescription(field, labels);
      differences.push(description);
    }
  }
  return differences;
}

function registerKeyLockPath(home: string): string {
  return join(home, ".config", "tailnet-ssh", "register-key.lock");
}

function acquireRegisterKeyLock(home: string): { path: string; token: string } {
  const path = registerKeyLockPath(home);
  const directory = dirname(path);
  privateDirectory(directory);
  const token = randomBytes(16).toString("hex");
  const contents = `${process.pid} ${token}\n`;
  const temporary = join(
    directory,
    `register-key.lock.tmp-${process.pid}-${token}`,
  );
  let acquired = false;
  let temporaryCreated = false;
  try {
    writeFileSync(temporary, contents, { mode: 0o600, flag: "wx" });
    temporaryCreated = true;
    try {
      linkSync(temporary, path);
      acquired = true;
    } catch (error) {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry) {
        let processId = "unknown";
        try {
          const existing = readFileSync(path, "utf8").trim();
          const match = /^(\d+)\s+[a-f0-9]+$/.exec(existing);
          if (match?.[1]) processId = match[1];
        } catch {
          // A malformed or unreadable lock remains owned by whoever created it.
        }
        throw new Error(
          `register-key lock is held at ${path} (process ID: ${processId}); confirm no other register-key is running, remove the lock file manually, then retry`,
          { cause: error },
        );
      }
      throw new Error(`Could not create register-key lock at ${path}`, {
        cause: error,
      });
    }
  } finally {
    if (temporaryCreated && existsSync(temporary)) unlinkSync(temporary);
  }
  if (!acquired)
    throw new Error(`Could not acquire register-key lock at ${path}`);
  return { path, token: contents };
}

function releaseRegisterKeyLock(lock: { path: string; token: string }): void {
  const entry = lstatSync(lock.path, { throwIfNoEntry: false });
  if (!entry) return;
  if (!entry.isFile()) return;
  if (readFileSync(lock.path, "utf8") === lock.token) unlinkSync(lock.path);
}

// The line is read by a child shell, not by readSync in this process: while
// the SIGINT handler is installed, a blocking readSync keeps waiting through
// Ctrl-C. The child dies with the foreground process group instead, so the
// confirmation fails and the lock is released.
function readTerminalLine(): string {
  return execFileSync(
    "sh",
    ["-c", 'IFS= read -r answer && printf %s "$answer"'],
    {
      encoding: "utf8",
      stdio: ["inherit", "pipe", "inherit"],
    },
  ).replace(/\r$/, "");
}

function callRegisterOp(
  run: CommandRunner,
  args: string[],
  label: string,
): string {
  try {
    return run("op", args, { encoding: "utf8" });
  } catch (error) {
    throw new Error(`Could not ${label}; 1Password was not changed`, {
      cause: error,
    });
  }
}

function parseRegisterOpJson(output: string, label: string): unknown {
  try {
    return JSON.parse(output);
  } catch (error) {
    throw new Error(
      `Invalid JSON returned by ${label}; 1Password was not changed`,
      {
        cause: error,
      },
    );
  }
}

function showRegisterKeySections(
  sections: RegisterKeySection[],
  writeOutput: (text: string) => void,
): void {
  writeOutput("Register-key will add:");
  for (const section of sections) {
    writeOutput(`  ${section.label}`);
    for (const [label, value] of Object.entries(section.values)) {
      writeOutput(`    ${label}: ${value}`);
    }
  }
}

let registerKeySignalHandlingInstalled = false;
let activeRegisterKeySignal: { received?: NodeJS.Signals } | undefined;
let registerKeySignalGeneration = 0;

const registerKeyOnInterrupt = () => handleRegisterKeySignal("SIGINT");
const registerKeyOnTerminate = () => handleRegisterKeySignal("SIGTERM");

function handleRegisterKeySignal(signal: NodeJS.Signals): void {
  if (activeRegisterKeySignal) {
    activeRegisterKeySignal.received = signal;
    return;
  }
  process.exitCode = signal === "SIGINT" ? 130 : 143;
}

function installRegisterKeySignalHandling(): void {
  if (registerKeySignalHandlingInstalled) return;
  process.on("SIGINT", registerKeyOnInterrupt);
  process.on("SIGTERM", registerKeyOnTerminate);
  registerKeySignalHandlingInstalled = true;
}

function scheduleRegisterKeySignalCleanup(generation: number): void {
  setTimeout(() => {
    if (generation !== registerKeySignalGeneration || activeRegisterKeySignal) {
      return;
    }
    process.removeListener("SIGINT", registerKeyOnInterrupt);
    process.removeListener("SIGTERM", registerKeyOnTerminate);
    registerKeySignalHandlingInstalled = false;
  }, 25);
}

export function registerKey(
  requestText: string,
  home: string,
  run: CommandRunner = execFileSync,
  options: RegisterKeyOptions = {},
): void {
  const request: RegisterKeyRequest = {
    ...validateRegisterKeyRequestText(requestText),
    ...(options.existingKey ? { existingKey: true as const } : {}),
  };
  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY === true;
  const stdoutIsTTY = options.stdoutIsTTY ?? process.stdout.isTTY === true;
  const writeOutput =
    options.writeOutput ?? ((text: string) => console.log(text));
  installRegisterKeySignalHandling();
  const signalGeneration = ++registerKeySignalGeneration;
  const signalState: { received?: NodeJS.Signals } = {};
  activeRegisterKeySignal = signalState;
  let lock: { path: string; token: string } | undefined;
  let writeStarted = false;

  try {
    lock = acquireRegisterKeyLock(home);
    const initialOutput = callRegisterOp(
      run,
      ["item", "get", "Tailnet SSH inventory", "--format", "json"],
      "read Tailnet SSH inventory",
    );
    const initialItem = record(
      parseRegisterOpJson(initialOutput, "Tailnet SSH inventory get"),
    );
    let initialEdit: RegisterKeyEdit;
    try {
      initialEdit = buildRegisterKeyEdit(initialItem, request);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : "Invalid inventory"}; 1Password was not changed`,
        { cause: error },
      );
    }

    const listOutput = callRegisterOp(
      run,
      ["item", "list", "--categories", "Secure Note", "--format", "json"],
      "list Secure Note items",
    );
    const listed = parseRegisterOpJson(listOutput, "Secure Note item list");
    if (!isArray(listed)) {
      throw new Error(
        "Secure Note item list must be a JSON array; 1Password was not changed",
      );
    }
    const matchingTitles = listed.filter((value) => {
      const item = record(value);
      return item.title === "Tailnet SSH inventory";
    });
    const firstId = initialItem.id;
    if (
      matchingTitles.length !== 1 ||
      record(matchingTitles[0]).id !== firstId
    ) {
      throw new Error(
        "Found zero, multiple, or a different item titled Tailnet SSH inventory; 1Password was not changed",
      );
    }

    showRegisterKeySections(initialEdit.sections, writeOutput);
    const vault = record(initialItem.vault);
    const itemId = String(initialItem.id);
    const vaultId = String(vault.id);
    const dryRunOutput = callRegisterOp(
      run,
      [
        "item",
        "edit",
        itemId,
        "--vault",
        vaultId,
        "--dry-run",
        "--format",
        "json",
        ...initialEdit.assignments,
      ],
      "run item edit --dry-run",
    );
    const dryRunItem = record(
      parseRegisterOpJson(dryRunOutput, "item edit --dry-run"),
    );
    const dryRunDifferences = registerKeyResultDifferences(
      initialItem,
      dryRunItem,
      initialEdit.sections,
    );
    try {
      parseInventoryItem(dryRunItem);
    } catch (error) {
      throw new Error(
        `Dry-run verification (d) failed: ${error instanceof Error ? error.message : "invalid inventory"}; 1Password was not changed`,
        { cause: error },
      );
    }
    if (dryRunDifferences.length) {
      throw new Error(
        `Dry-run verification (a)-(c) failed for ${uniqueDescriptions(dryRunDifferences).join(", ")}; 1Password was not changed`,
      );
    }
    if (!stdinIsTTY || !stdoutIsTTY) {
      throw new Error(
        "Run register-key in an interactive terminal to confirm; 1Password was not changed",
      );
    }

    writeOutput("Write these sections to 1Password? [y/N]");
    const answer = (options.readConfirmation ?? readTerminalLine)()
      .trim()
      .toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      throw new Error("Registration cancelled; 1Password was not changed");
    }

    const beforeWriteOutput = callRegisterOp(
      run,
      ["item", "get", itemId, "--vault", vaultId, "--format", "json"],
      "re-read Tailnet SSH inventory before writing",
    );
    const beforeWriteItem = record(
      parseRegisterOpJson(beforeWriteOutput, "pre-write inventory get"),
    );
    const changed = existingContentDifferences(initialItem, beforeWriteItem);
    if (
      changed.length ||
      !isArray(initialItem.fields) ||
      !isArray(beforeWriteItem.fields) ||
      initialItem.fields.length !== beforeWriteItem.fields.length ||
      !isArray(initialItem.sections) ||
      !isArray(beforeWriteItem.sections) ||
      initialItem.sections.length !== beforeWriteItem.sections.length
    ) {
      throw new Error(
        `The inventory changed; start over (${uniqueDescriptions(changed).join(", ") || "sections or fields"}); 1Password was not changed`,
      );
    }
    let currentEdit: RegisterKeyEdit;
    try {
      currentEdit = buildRegisterKeyEdit(beforeWriteItem, request);
    } catch (error) {
      throw new Error(
        `${error instanceof Error ? error.message : "Invalid inventory"}; 1Password was not changed`,
        { cause: error },
      );
    }
    if (!isDeepStrictEqual(currentEdit.assignments, initialEdit.assignments)) {
      throw new Error(
        "The inventory changed; start over; 1Password was not changed",
      );
    }

    let writeError: unknown;
    writeStarted = true;
    try {
      run(
        "op",
        [
          "item",
          "edit",
          itemId,
          "--vault",
          vaultId,
          ...initialEdit.assignments,
        ],
        { encoding: "utf8" },
      );
    } catch (error) {
      writeError = error;
    }

    let finalItem: Record<string, unknown>;
    try {
      const finalOutput = callRegisterOp(
        run,
        ["item", "get", itemId, "--vault", vaultId, "--format", "json"],
        "read the inventory after writing",
      );
      finalItem = record(
        parseRegisterOpJson(finalOutput, "final inventory get"),
      );
    } catch (error) {
      throw new Error(
        `Changes may have been made; check section ${initialEdit.sections.map((section) => section.label).join(", ")} in 1Password`,
        { cause: error },
      );
    }

    const finalDifferences = registerKeyResultDifferences(
      initialItem,
      finalItem,
      initialEdit.sections,
    );
    try {
      parseInventoryItem(finalItem);
    } catch {
      finalDifferences.push({
        label: "inventory validation",
        section: "(item)",
      });
    }
    if (finalDifferences.length) {
      throw new Error(
        `Changes may have been made; verify ${uniqueDescriptions(finalDifferences).join(", ")} in 1Password`,
      );
    }
    if (writeError !== undefined) {
      throw new Error(
        "op returned an error, but the registration is present in the inventory",
        { cause: writeError },
      );
    }
    writeOutput(
      "Registration verified; review the result with dotfiles tailnet-ssh plan.",
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Registration failed";
    if (
      writeStarted ||
      message.includes("1Password was not changed") ||
      message.includes("Changes may have been made") ||
      message.includes("op returned an error")
    ) {
      throw error;
    }
    throw new Error(`${message}; 1Password was not changed`, { cause: error });
  } finally {
    try {
      if (lock) releaseRegisterKeyLock(lock);
    } finally {
      activeRegisterKeySignal = undefined;
      // execFileSync can defer signal delivery until this synchronous call stack ends.
      scheduleRegisterKeySignalCleanup(signalGeneration);
    }
  }
  if (signalState.received) {
    const outcome = writeStarted
      ? "Changes may have been made"
      : "1Password was not changed";
    throw new Error(`${signalState.received}; ${outcome}`);
  }
}

const HELP = `Usage: dotfiles tailnet-ssh [command]

Manage the SSH configuration for tailnet machines. With no command it runs
\`apply\`.

Commands:
  apply                          write the SSH configuration from the private settings (default)
  keygen                         generate the local key and print it as JSON
  import                         read private settings JSON from stdin and apply
  bootstrap <machine>            print bootstrap data for a registered machine
  bootstrap-client <key>         print bootstrap data for a source-only key
  inventory-template            print the validated 1Password item as JSON
  plan                           show the planned sync from 1Password
  sync --approve <plan hash>     apply the planned sync
  check                          check connections to the configured hosts
  enroll [name]                  add this computer: key, 1Password registration, import, host keys
  trust-hosts                    record missing host keys of registered machines via Tailscale
  register-key <request.json>    validate and register a public key
  -h, --help                     print this help and exit 0
`;

function main() {
  if (process.argv[2] === "-h" || process.argv[2] === "--help") {
    process.stdout.write(HELP);
    return;
  }
  const command = process.argv[2] ?? "apply";
  const home = homedir();
  const settingsPath = join(home, ".config", "tailnet-ssh", "settings.json");
  if (command === "keygen") {
    if (process.argv.length !== 3)
      throw new Error("Usage: dotfiles tailnet-ssh keygen");
    process.stdout.write(
      `${JSON.stringify(generateLocalKey(home), null, 2)}\n`,
    );
  } else if (command === "import") {
    importSettings(home, JSON.parse(readFileSync(0, "utf8")));
    console.log(
      "tailnet-ssh: private settings imported and SSH configuration applied",
    );
  } else if (command === "register-key") {
    if (process.argv.length !== 4) {
      throw new Error(
        "Usage: dotfiles tailnet-ssh register-key <request.json>",
      );
    }
    const requestPath = process.argv[3];
    if (requestPath === undefined) {
      throw new Error(
        "Usage: dotfiles tailnet-ssh register-key <request.json>",
      );
    }
    if (!requestPath.endsWith(".json")) {
      throw new Error("register-key request file name must end in .json");
    }
    regularFile(requestPath);
    if (!existsSync(requestPath)) {
      throw new Error("register-key request file does not exist");
    }
    const requestText = readFileSync(requestPath, "utf8");
    validateRegisterKeyRequestText(requestText);
    registerKey(requestText, home, execFileSync, {
      stdinIsTTY: process.stdin.isTTY === true,
      stdoutIsTTY: process.stdout.isTTY === true,
    });
  } else if (command === "apply") {
    if (!existsSync(settingsPath)) return;
    applySettings(home, JSON.parse(readOptional(settingsPath)));
    console.log("tailnet-ssh: SSH configuration applied");
  } else if (command === "plan" || command === "sync") {
    const args = process.argv.slice(3);
    if (command === "plan" && args.length)
      throw new Error("plan does not take arguments");
    if (args.length && (args.length !== 2 || args[0] !== "--approve"))
      throw new Error("Usage: dotfiles tailnet-ssh sync --approve <plan hash>");
    syncFrom1Password(home, execFileSync, args[1]);
  } else if (command === "bootstrap") {
    const name = process.argv[3];
    if (!name || process.argv.length !== 4)
      throw new Error(
        "Usage: dotfiles tailnet-ssh bootstrap <registered machine name>",
      );
    process.stdout.write(
      `${JSON.stringify(bootstrapFrom1Password(name), null, 2)}\n`,
    );
  } else if (command === "bootstrap-client") {
    const name = process.argv[3];
    if (!name || process.argv.length !== 4)
      throw new Error(
        "Usage: dotfiles tailnet-ssh bootstrap-client <source-only key name>",
      );
    process.stdout.write(
      `${JSON.stringify(bootstrapClientFrom1Password(name), null, 2)}\n`,
    );
  } else if (command === "inventory-template") {
    if (process.argv.length !== 3)
      throw new Error("Usage: dotfiles tailnet-ssh inventory-template");
    process.stdout.write(
      `${JSON.stringify(inventoryTemplate(read1PasswordItem(execFileSync)), null, 2)}\n`,
    );
  } else if (command === "check") {
    checkConnections(home);
  } else if (command === "enroll") {
    if (process.argv.length > 4)
      throw new Error("Usage: dotfiles tailnet-ssh enroll [name]");
    enroll(home, process.argv[3]);
  } else if (command === "trust-hosts") {
    if (process.argv.length !== 3)
      throw new Error("Usage: dotfiles tailnet-ssh trust-hosts");
    trustHosts(home, loadInventory(execFileSync).machines);
  } else {
    throw new Error(
      "Usage: dotfiles tailnet-ssh [keygen|apply|import|register-key <request.json>|bootstrap <machine>|bootstrap-client <key>|inventory-template|plan|sync --approve <hash>|check|enroll [name]|trust-hosts]",
    );
  }
}

if (
  process.argv[1] &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
) {
  try {
    main();
  } catch (error) {
    console.error(
      `tailnet-ssh: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
