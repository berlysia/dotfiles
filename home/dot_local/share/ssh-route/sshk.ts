import { execFile, spawn, spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defaultConfigPath, readConfig } from "../gh-auth/lib/config.ts";
import { coreLimitIsZero } from "../gh-auth/lib/core-limit.ts";
import { isHuman } from "../gh-auth/lib/human.ts";
import { chooseSignIn, type SignIn } from "../gh-auth/lib/sign-in.ts";
import {
  linuxOpRuns,
  OnePassword,
  opExeRuns,
  opNotice,
  opSignInHint,
  resolveOpCommand,
  type SshKeyItem,
} from "../gh-auth/lib/onepassword.ts";
import {
  HOST_PLATFORM,
  fixedSocket,
  isMacOS,
  opensshCommand,
} from "./lib/host.ts";
import {
  ensureRegistered,
  jobState,
  restartJob,
  waitForAgent,
} from "./lib/launchd.ts";
import { readHostKeys } from "./lib/hostkeys.ts";
import {
  keyId,
  parseAgentListing,
  parseKeyLine,
  readKeyList,
  readSigningKeys,
  type GitRunner,
  type ListedKey,
  type PublicKey,
} from "./lib/keys.ts";

// keys ssh puts the SSH keys named in ~/.config/ssh-route/keys into the fixed
// agent socket (the one git-ssh-route authenticates with), from 1Password, for
// a limited time.
//
// Exit codes: 0 ok, 2 configuration (key list, gh-auth config,
// XDG_RUNTIME_DIR, op choice, signing key), 4 agent or 1Password (cannot load,
// the agent does not hold what the list names, op failed), 5 not a human,
// 9 another keys ssh is running (the bash entry), 64 usage (the bash entry).
// wait: 10 timeout, 130 SIGINT, 143 SIGTERM.
const EXIT = { config: 2, agent: 4, notHuman: 5 } as const;

// ssh-add must never fall back to a graphical or helper prompt: a key that
// asks for a passphrase should fail, not open a window the user did not expect.
const ASK_ENV = ["SSH_ASKPASS", "SSH_ASKPASS_REQUIRE", "DISPLAY"] as const;

const SSH_ADD_TIMEOUT_MS = 10_000;

function fail(code: number, message: string): never {
  process.stderr.write(`keys ssh: ${message}\n`);
  process.exit(code);
}

// Text that came from a file or 1Password is shown to a human; a control
// character in it (an escape sequence) must not be able to rewrite the screen.
function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

function shown(file: string): string {
  const home = homedir();
  return file === home || file.startsWith(`${home}${path.sep}`)
    ? `~${file.slice(home.length)}`
    : file;
}

export { fixedSocket };

export function keyListPath(env: NodeJS.ProcessEnv): string {
  const override = env.SSH_ROUTE_KEYS ?? "";
  return override !== ""
    ? override
    : path.join(homedir(), ".config", "ssh-route", "keys");
}

type Run = { status: number | null; stdout: string; stderr: string };

// Every ssh-add keys ssh starts talks to the fixed socket and nothing else, and
// never to the caller's agent. Why not unset SSH_AUTH_SOCK and pass -a: ssh-add
// has no such option.
export function agentEnv(
  sock: string,
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, SSH_AUTH_SOCK: sock };
  for (const name of ASK_ENV) delete env[name];
  // ssh-add has no use for 1Password's session or service-account token.
  for (const name of Object.keys(env)) {
    if (name.startsWith("OP_")) delete env[name];
  }
  // The handoff files' paths are not secrets, but nothing here reads them.
  delete env.KEYS_OP_SESSION_FILE;
  delete env.KEYS_OP_CHOICE_FILE;
  return env;
}

// What the message says when no fixed socket can be derived: the Mac one
// hangs off HOME, the Linux one off XDG_RUNTIME_DIR.
const NO_SOCKET_REASON = isMacOS
  ? "HOME is not set (the fixed agent socket lives under $HOME/.cache/ssh-route/run)"
  : "XDG_RUNTIME_DIR is not set";

function sshAdd(sock: string, args: string[]): Run {
  const r = spawnSync(opensshCommand("ssh-add"), args, {
    env: agentEnv(sock, process.env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: SSH_ADD_TIMEOUT_MS,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function fingerprintLine(key: PublicKey, comment: string): string | null {
  const r = spawnSync(opensshCommand("ssh-keygen"), ["-lf", "-"], {
    input: `${keyId(key)}${comment === "" ? "" : ` ${comment}`}\n`,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    timeout: SSH_ADD_TIMEOUT_MS,
  });
  const line = (r.stdout ?? "").split("\n")[0] ?? "";
  return r.status === 0 && line !== "" ? line : null;
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

const runGit: GitRunner = (args) => {
  const r = spawnSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: SSH_ADD_TIMEOUT_MS,
  });
  return { status: r.status, stdout: (r.stdout ?? "").replace(/\r?\n$/, "") };
};

// The agent answers when ssh-add -l says "keys" (0) or "no keys" (1); 2 is
// "cannot reach an agent".
function agentAnswers(sock: string): boolean {
  const status = sshAdd(sock, ["-l"]).status;
  return status === 0 || status === 1;
}

function clearAgent(sock: string): void {
  sshAdd(sock, ["-D"]);
}

// Which items hold the listed keys. Exactly one item per listed key: none
// means nothing to load, two means 1Password holds two keys that look alike
// and keys ssh cannot tell which one the user meant.
export function matchItems(
  listed: readonly ListedKey[],
  items: readonly SshKeyItem[],
): { ok: true; items: SshKeyItem[] } | { ok: false; reason: string } {
  const byKey = new Map<string, SshKeyItem[]>();
  for (const item of items) {
    const key = parseKeyLine(item.publicKey);
    if (!key) continue;
    byKey.set(keyId(key), [...(byKey.get(keyId(key)) ?? []), item]);
  }
  const matched: SshKeyItem[] = [];
  for (const key of listed) {
    const found = byKey.get(keyId(key)) ?? [];
    const label = key.comment === "" ? key.type : printable(key.comment);
    if (found.length === 0) {
      return {
        ok: false,
        reason: `no 1Password SSH key item matches the listed key "${label}"`,
      };
    }
    if (found.length > 1) {
      return {
        ok: false,
        reason: `${found.length} 1Password SSH key items match the listed key "${label}"; keep one`,
      };
    }
    matched.push(...found);
  }
  return { ok: true, items: matched };
}

export function sameKeySet(
  a: readonly PublicKey[],
  b: readonly PublicKey[],
): boolean {
  const left = new Set(a.map(keyId));
  const right = new Set(b.map(keyId));
  return left.size === right.size && [...left].every((k) => right.has(k));
}

// What ssh-agent says when a destination-constrained key is asked to sign
// outside its destination. Only this wording proves the constraint took
// effect: another failure (a key the agent does not hold fails with "No
// private key found") says nothing about it. docs/ssh-route.md quotes it.
export const AGENT_REFUSED = "agent refused operation";

// The destination constraint on a Mac: the key may be used for github.com,
// verified against the pinned host keys, and for nothing else. The agent runs
// for a user who is often not at the machine, so a key it will sign with for
// any peer would be usable by whoever can reach the socket.
const GITHUB_HOST = "github.com";
const HOST_KEYS_FILE = path.join(import.meta.dirname, "github_known_hosts");

function loadArgs(seconds: number): string[] {
  return isMacOS
    ? [
        "-q",
        "-t",
        String(seconds),
        "-H",
        HOST_KEYS_FILE,
        "-h",
        GITHUB_HOST,
        "-",
      ]
    : ["-q", "-t", String(seconds), "-"];
}

// Probe files that exist right now; a signal handler removes them too.
const probeFiles = new Set<string>();

type AsyncRun = { status: number | null; stderr: string };

// Why not spawnSync: a signal handler runs only when the event loop turns,
// and a synchronous child would let an interrupt wait out the whole probe.
function runAsync(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  input: string,
): Promise<AsyncRun> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), SSH_ADD_TIMEOUT_MS);
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ status: null, stderr });
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

type ProbeResult = { ok: true } | { ok: false; reason: string };

// Asks the agent to sign with each held key. A constrained key must refuse;
// a signature, a timeout, any other message or a key the agent no longer
// holds all mean the constraint is not proven. The public keys come from the
// listing that was just compared with the key list, written next to the
// socket (a private directory) and removed again whatever happens.
async function probeConstraints(
  sock: string,
  keys: readonly PublicKey[],
): Promise<ProbeResult> {
  try {
    for (const [index, key] of keys.entries()) {
      const file = path.join(
        path.dirname(sock),
        `probe-${process.pid}-${index}.pub`,
      );
      writeFileSync(file, `${keyId(key)}\n`, { mode: 0o600, flag: "wx" });
      probeFiles.add(file);
      const r = await runAsync(
        opensshCommand("ssh-keygen"),
        ["-Y", "sign", "-n", "ssh-route-probe", "-f", file],
        agentEnv(sock, process.env),
        "keys ssh probe\n",
      );
      if (r.status === 0) {
        return {
          ok: false,
          reason: "a loaded key can sign: the constraint is not in effect",
        };
      }
      if (!r.stderr.includes(AGENT_REFUSED)) {
        return {
          ok: false,
          reason: `the signing probe ended without the agent's refusal (${r.status === null ? "no exit status" : `exit ${r.status}`})`,
        };
      }
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      reason: `the signing probe could not run: ${(error as Error).message}`,
    };
  } finally {
    for (const file of probeFiles) rmSync(file, { force: true });
    probeFiles.clear();
  }
}

async function unlock(env: NodeJS.ProcessEnv, args: string[]): Promise<void> {
  // Argument errors come before every other check: nothing is read, loaded or
  // started (no op) for a call that is malformed.
  let lifetimeOverride: number | undefined;
  try {
    lifetimeOverride = parseUnlockArgs(args).lifetimeMinutes;
  } catch (error) {
    process.stderr.write(
      `keys ssh unlock: ${(error as Error).message}\n${UNLOCK_USAGE}\n`,
    );
    process.exit(64);
  }
  if (process.stdin.isTTY !== true || !isHuman(env)) {
    fail(EXIT.notHuman, "refusing: only a human at a terminal loads keys");
  }
  const sock = fixedSocket(env);
  if (sock === undefined) fail(EXIT.config, NO_SOCKET_REASON);
  if (!coreLimitIsZero()) {
    fail(EXIT.config, "core dumps are not disabled; run it through keys ssh");
  }

  const listFile = keyListPath(env);
  const list = readKeyList(listFile);
  if (!list.ok) {
    fail(
      EXIT.config,
      `${list.reason.replace(listFile, shown(listFile))}; write one public key per line in ${shown(listFile)}`,
    );
  }
  const listed = list.value;

  const config = readConfig();
  if (!config.ok) {
    fail(
      EXIT.config,
      `${config.reason}; fix ${shown(defaultConfigPath())} (agentLifetimeMinutes)`,
    );
  }
  const lifetimeMinutes =
    lifetimeOverride ?? config.config.agentLifetimeMinutes;
  const seconds = lifetimeMinutes * 60;

  const signing = readSigningKeys(runGit, homedir(), readText);
  if (!signing.ok) {
    fail(EXIT.config, `${signing.reason}; refusing to load keys`);
  }
  if (signing.value.defaultKeyCommand) {
    fail(
      EXIT.config,
      "gpg.ssh.defaultKeyCommand is set; refusing to load keys",
    );
  }
  const listedIds = new Set(listed.map(keyId));
  if (signing.value.keys.some((k) => listedIds.has(keyId(k)))) {
    fail(
      EXIT.config,
      `the signing key must not be loaded; remove it from ${shown(listFile)}`,
    );
  }

  // How op signs in, decided from the launchd domain file (gh-auth's own
  // rule, not a copy of it). A domain file that cannot be read stops here:
  // nothing has called launchctl or op yet.
  let signIn: SignIn = "default";
  if (isMacOS) {
    try {
      signIn = chooseSignIn(HOST_PLATFORM, env);
    } catch (error) {
      fail(EXIT.config, (error as Error).message);
    }
  }

  // The pinned host keys are judged before op is started: a file that is not
  // exactly the three plain github.com lines must not reach ssh-add -H.
  if (isMacOS) {
    const hostKeys = readHostKeys(HOST_KEYS_FILE);
    if (!hostKeys.ok) {
      fail(
        EXIT.config,
        `${hostKeys.reason}; restore it as described in docs/ssh-route.md (updating the pinned GitHub host keys)`,
      );
    }
  }

  // The job must be registered and answering before the human spends a
  // 1Password approval. launchctl gets an environment without any session.
  if (isMacOS) {
    const registered = ensureRegistered({ env: agentEnv(sock, process.env) });
    if (!registered.ok) fail(EXIT.agent, registered.reason);
    const answering = waitForAgent(() => agentAnswers(sock), {
      env: process.env,
    });
    if (!answering.ok) {
      fail(EXIT.agent, `${answering.reason} (socket ${sock})`);
    }
  }

  const choice = resolveOpCommand(
    env,
    opExeRuns,
    linuxOpRuns,
    "SSHK_OP",
    signIn,
  );
  if (!choice.ok) fail(EXIT.config, choice.reason);

  // What the list asks for, before 1Password is opened: a key a stranger added
  // to the list is seen here, while the human can still say no with ^C.
  process.stdout.write(`keys ssh: keys in ${shown(listFile)}:\n`);
  for (const key of listed) {
    const line = fingerprintLine(key, key.comment);
    if (line === null) {
      fail(
        EXIT.config,
        `a listed key in ${shown(listFile)} is not a valid public key: ${printable(key.type)}`,
      );
    }
    process.stdout.write(`  ${printable(line)}\n`);
  }

  // The agent must be there before the human spends a 1Password approval.
  if (sshAdd(sock, ["-l"]).status === 2) {
    fail(
      EXIT.agent,
      isMacOS
        ? `the key agent at ${sock} is not running; run chezmoi apply to register its launchd job`
        : `the key agent at ${sock} is not running; run: systemctl --user start ssh-route-agent`,
    );
  }

  process.stderr.write(
    `${opNotice(choice.value, undefined, { prefix: "keys ssh", variable: "SSHK_OP" }, choice.why, signIn)}\n`,
  );
  // The Linux op reads OP_* from the environment (service-account token,
  // Connect host, stale session) and would answer for a 1Password other than
  // the one the user signs in to here. op.exe is a Windows process and does not.
  const op = new OnePassword(choice.value, {
    excludeOpEnv: choice.value === "op",
    terminalSignIn: signIn === "terminal",
  });
  const signedIn = op.ensureSignedIn();
  if (!signedIn.ok) {
    fail(EXIT.agent, `${signedIn.reason} (${opSignInHint(choice.value)})`);
  }
  const items = op.listSshKeys();
  if (!items.ok) fail(EXIT.agent, items.reason);
  const matched = matchItems(listed, items.value);
  if (!matched.ok) fail(EXIT.agent, matched.reason);

  clearAgent(sock);
  // From the first load until the probe has passed, an interrupt must leave
  // no key behind: a key whose constraint is not proven is not kept. A
  // handler runs when the event loop turns, which the probe's awaits do; a
  // signal that arrives during an earlier synchronous step is handled there.
  const leave = (code: number) => () => {
    clearAgent(sock);
    for (const file of probeFiles) rmSync(file, { force: true });
    process.stderr.write(
      "keys ssh: interrupted; removed every key from the agent\n",
    );
    process.exit(code);
  };
  // SIGHUP too: a Mac server is used over SSH, and the connection can drop.
  const interrupts = [
    ["SIGHUP", leave(129)],
    ["SIGINT", leave(130)],
    ["SIGTERM", leave(143)],
  ] as const;
  if (isMacOS) {
    for (const [signal, handler] of interrupts) process.on(signal, handler);
  }
  for (const item of matched.items) {
    // The private key goes from op's stdout to ssh-add's stdin through pipes
    // the bash inside pipePrivateKey builds; this process never holds it. -q
    // keeps ssh-add from printing the key's own comment on stderr.
    const loaded = op.pipePrivateKey(item.vaultId, item.id, {
      file: opensshCommand("ssh-add"),
      args: loadArgs(seconds),
      env: { SSH_AUTH_SOCK: sock },
      unsetEnv: ASK_ENV,
    });
    if (!loaded.ok) {
      clearAgent(sock);
      fail(
        EXIT.agent,
        `could not load "${printable(item.title)}": ${loaded.reason}`,
      );
    }
  }

  // Counting keys would not notice an op that handed over a different key
  // than the one whose public half matched. The agent must hold exactly the
  // listed set, and none of the signing keys.
  const held = sshAdd(sock, ["-L"]);
  const heldKeys = held.status === 0 ? parseAgentListing(held.stdout) : [];
  if (
    held.status !== 0 ||
    !sameKeySet(heldKeys, listed) ||
    signing.value.keys.some((k) => heldKeys.some((h) => keyId(h) === keyId(k)))
  ) {
    clearAgent(sock);
    fail(
      EXIT.agent,
      "the agent does not hold exactly the listed keys after loading; removed them all",
    );
  }
  if (isMacOS) {
    const probe = await probeConstraints(sock, heldKeys);
    if (!probe.ok) {
      clearAgent(sock);
      fail(EXIT.agent, `${probe.reason}; removed every key from the agent`);
    }
    for (const [signal, handler] of interrupts) process.off(signal, handler);
  }
  const shownKeys = sshAdd(sock, ["-l"]);
  process.stdout.write(
    `keys ssh: ${heldKeys.length} key(s) loaded for ${lifetimeMinutes} minutes:\n`,
  );
  for (const line of shownKeys.stdout.split("\n").filter((l) => l !== "")) {
    process.stdout.write(`  ${printable(line)}\n`);
  }
  process.stdout.write(
    `keys ssh: from 1Password items: ${matched.items.map((i) => `"${printable(i.title)}"`).join(", ")}\n`,
  );
}

function lock(env: NodeJS.ProcessEnv): void {
  const sock = fixedSocket(env);
  if (sock === undefined) fail(EXIT.config, NO_SOCKET_REASON);
  const r = sshAdd(sock, ["-D"]);
  if (r.status === 0) {
    process.stdout.write("keys ssh: all keys removed from the agent\n");
    return;
  }
  // ssh-add exits 2 when it cannot reach an agent. On Linux that means no key
  // is loaded. On a Mac a running job whose socket does not answer (2, or no
  // status when the time limit killed ssh-add) may still hold keys, so "gone"
  // is said only after a restart and an empty answer.
  if (r.status === 2 && !isMacOS) {
    process.stdout.write(
      "keys ssh: the agent is not running; no keys are loaded\n",
    );
    return;
  }
  if (isMacOS && (r.status === 2 || r.status === null)) {
    const launchd = { env: agentEnv(sock, process.env) };
    const state = jobState(launchd);
    if (!state.ok) fail(EXIT.agent, state.reason);
    if (state.state === "absent") {
      process.stdout.write(
        "keys ssh: the agent is not registered; no keys are loaded\n",
      );
      return;
    }
    const restarted = restartJob(launchd);
    if (!restarted.ok) fail(EXIT.agent, restarted.reason);
    const answering = waitForAgent(() => agentAnswers(sock), {
      env: process.env,
    });
    if (!answering.ok) fail(EXIT.agent, `${answering.reason} (socket ${sock})`);
    if (sshAdd(sock, ["-l"]).status !== 1) {
      fail(EXIT.agent, "the restarted agent still holds keys");
    }
    process.stdout.write(
      "keys ssh: the agent was restarted; no keys are loaded\n",
    );
    return;
  }
  fail(EXIT.agent, `ssh-add -D failed (exit ${r.status ?? "signal"})`);
}

// Keys loaded from stdin show "(stdin)" as their comment in `ssh-add -l`. The
// list file knows the real name, so status shows that for a matching
// fingerprint. A missing or unreadable list, or a listed key without a
// comment, yields nothing: status never fails because of the list. The line is
// rebuilt from ssh-add's own fields and the comment, not taken from ssh-keygen,
// which would escape control characters itself and hide a missing sanitizer.
function listedCommentsByFingerprint(
  env: NodeJS.ProcessEnv,
): Map<string, string> {
  const comments = new Map<string, string>();
  const list = readKeyList(keyListPath(env));
  if (!list.ok) return comments;
  for (const key of list.value) {
    if (key.comment === "") continue;
    const fingerprint = fingerprintLine(key, "")?.split(" ")[1];
    if (fingerprint !== undefined) comments.set(fingerprint, key.comment);
  }
  return comments;
}

// "256 SHA256:... (stdin) (ED25519)" -> "256 SHA256:... <comment> (ED25519)".
const AGENT_LINE = /^(\S+\s+\S+)\s+.*\s+(\([^()\s]*\))$/;

function withListedComment(
  line: string,
  comments: Map<string, string>,
): string {
  const comment = comments.get(line.split(" ")[1] ?? "");
  const m = AGENT_LINE.exec(line);
  return comment === undefined || m === null
    ? line
    : `${m[1]} ${comment} ${m[2]}`;
}

function status(env: NodeJS.ProcessEnv): void {
  const sock = fixedSocket(env);
  if (sock === undefined) {
    process.stdout.write(`keys ssh: agent unknown (${NO_SOCKET_REASON})\n`);
    return;
  }
  const r = sshAdd(sock, ["-l"]);
  if (r.status === 0) {
    const lines = r.stdout.split("\n").filter((l) => l !== "");
    const comments = listedCommentsByFingerprint(env);
    process.stdout.write(`keys ssh: agent running, ${lines.length} key(s):\n`);
    for (const line of lines) {
      const shownLine = withListedComment(line, comments);
      process.stdout.write(`  ${printable(shownLine)}\n`);
    }
  } else if (r.status === 1) {
    process.stdout.write("keys ssh: agent running, no keys\n");
  } else if (r.status === 2) {
    process.stdout.write("keys ssh: agent not running\n");
  } else {
    process.stdout.write("keys ssh: agent unknown (ssh-add did not answer)\n");
  }
}

export type WaitProbe = "held" | "empty" | "unreachable";
type WaitDependencies = {
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  probe: () => Promise<WaitProbe>;
  write: (line: string) => void;
  intervalMs: number;
};

const UNLOCK_USAGE = "Usage: keys ssh unlock [--lifetime <minutes>]";
const WAIT_USAGE = "Usage: keys ssh wait [--timeout <minutes>]";
const WAIT_PROBE_TIMEOUT_MS = 2000;
const WAIT_INTERVAL_MS = 2000;

// One option that takes whole minutes up to the specified limit, given at most once.
function parseMinutesOption(
  option: string,
  args: string[],
  maxMinutes: number,
): number | undefined {
  let minutes: number | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== option) throw new Error(`unknown argument: ${args[i]}`);
    const value = args[++i];
    if (
      minutes !== undefined ||
      !value ||
      !/^\d+$/.test(value) ||
      Number(value) < 1 ||
      Number(value) > maxMinutes
    ) {
      throw new Error(
        `${option} must be specified once, in whole minutes from 1 to ${maxMinutes}`,
      );
    }
    minutes = Number(value);
  }
  return minutes;
}

export function parseWaitArgs(args: string[]): { timeoutMinutes: number } {
  return {
    timeoutMinutes: parseMinutesOption("--timeout", args, 1440) ?? 1440,
  };
}

export function parseUnlockArgs(args: string[]): {
  lifetimeMinutes: number | undefined;
} {
  return { lifetimeMinutes: parseMinutesOption("--lifetime", args, 1440) };
}

// Asks the fixed agent whether it holds a key, by the exit code of ssh-add -l
// alone (0 keys, 1 none, 2 not reachable). Asynchronous and capped, unlike
// sshAdd: a hung agent must not stop wait from honouring its deadline or a
// signal, and a synchronous call would not even run the signal handler.
export function probeAgent(
  sock: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = WAIT_PROBE_TIMEOUT_MS,
): Promise<WaitProbe> {
  return new Promise((resolve) => {
    const child = execFile(
      opensshCommand("ssh-add"),
      ["-l"],
      {
        env: agentEnv(sock, env),
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        encoding: "utf8",
      },
      (error) => {
        if (error === null) return resolve("held");
        // A killed (timed out) or missing ssh-add has a signal or string code.
        const code: unknown = (error as { code?: unknown }).code;
        resolve(code === 1 ? "empty" : "unreachable");
      },
    );
    child.stdin?.end();
  });
}

const waitDefaults = (): Omit<WaitDependencies, "probe"> => ({
  now: () => performance.now(),
  sleep: async (ms, signal) => {
    try {
      await delay(ms, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  },
  write: (line) => process.stdout.write(`${line}\n`),
  intervalMs: WAIT_INTERVAL_MS,
});

export async function waitForKey(
  timeoutMinutes: number,
  dependencies: WaitDependencies,
  signal: AbortSignal = new AbortController().signal,
): Promise<number> {
  const deps = dependencies;
  const deadline = deps.now() + timeoutMinutes * 60_000;
  const interrupted = () => {
    deps.write("keys ssh wait: interrupted");
    return signal.reason === "SIGINT" ? 130 : 143;
  };
  deps.write(
    `keys ssh wait: waiting for a key in the agent (up to ${timeoutMinutes} min); run: keys ssh unlock`,
  );
  for (;;) {
    if (signal.aborted) return interrupted();
    // The deadline is judged before the probe: a stuck probe then cannot push
    // the end past the limit by more than its own cap.
    const remaining = deadline - deps.now();
    if (remaining <= 0) {
      deps.write("keys ssh wait: timed out");
      return 10;
    }
    const state = await deps.probe();
    if (signal.aborted) return interrupted();
    if (state === "held") {
      deps.write("keys ssh wait: the agent holds a key");
      return 0;
    }
    await deps.sleep(Math.min(deps.intervalMs, remaining), signal);
  }
}

// The test-only SSHK_WAIT_INTERVAL_MS shortens the poll; production keeps 2 s,
// the interval keys gh wait uses.
export async function waitMain(
  args: string[],
  env: NodeJS.ProcessEnv,
  dependencies: Partial<WaitDependencies> = {},
): Promise<number> {
  let timeoutMinutes: number;
  try {
    timeoutMinutes = parseWaitArgs(args).timeoutMinutes;
  } catch (error) {
    process.stderr.write(
      `keys ssh wait: ${(error as Error).message}\n${WAIT_USAGE}\n`,
    );
    return 64;
  }
  const sock = fixedSocket(env);
  if (sock === undefined) {
    process.stderr.write(`keys ssh: ${NO_SOCKET_REASON}\n`);
    return EXIT.config;
  }
  const override = Number(env.SSHK_WAIT_INTERVAL_MS ?? "");
  const deps: WaitDependencies = {
    ...waitDefaults(),
    probe: () => probeAgent(sock, env),
    ...(Number.isInteger(override) && override > 0
      ? { intervalMs: override }
      : {}),
    ...dependencies,
  };
  const controller = new AbortController();
  const interrupt = () => controller.abort("SIGINT");
  const terminate = () => controller.abort("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    return await waitForKey(timeoutMinutes, deps, controller.signal);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

export function main(
  argv: string[],
  env: NodeJS.ProcessEnv,
): void | Promise<void> {
  switch (argv[0]) {
    case "unlock":
      return unlock(env, argv.slice(1));
    case "lock":
      return lock(env);
    case "status":
      return status(env);
    default:
      // The bash entry validates arguments; reaching here means a direct run.
      fail(
        64,
        "run it through the keys ssh command (unlock, lock, status or wait)",
      );
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv[0] === "wait") {
    process.exit(await waitMain(argv.slice(1), process.env));
  }
  await main(argv, process.env);
}
