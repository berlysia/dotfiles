import { spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces } from "node:os";
import type { OAuthTokens } from "./oauth.ts";
import { hostPlatform } from "./platform.ts";
import type { SignIn } from "./sign-in.ts";
import { defaultOrgsPath, readOnePasswordAccount } from "./orgs.ts";

// Opens 1Password with the Windows op.exe (approved by Windows Hello through
// the desktop app) or, over SSH from another machine (in a Herdr pane, through
// the attached client) or without op.exe, the Linux op signed in in the
// terminal. Values travel only on stdin/stdout, never in argv.

export type OpCommand = "op" | "op.exe";

// why: for the op choice, the reason shown with the notice (for example
// "SSH from 203.0.113.5" or "GH_AUTH_OP=op").
export type OpResult<T> =
  | { ok: true; value: T; why?: string }
  | { ok: false; reason: string };

// What this host looks like from the inside: whether it is WSL (Windows
// commands can be started from it) and the addresses of its interfaces.
export type HostView = { wsl: boolean; addresses: readonly string[] };

export function hostView(): HostView {
  const wsl = ["WSLInterop", "WSLInterop-late"].some((name) =>
    existsSync(`/proc/sys/fs/binfmt_misc/${name}`),
  );
  const addresses = wsl
    ? Object.values(networkInterfaces()).flatMap((list) =>
        (list ?? []).map((entry) => entry.address),
      )
    : [];
  return { wsl, addresses };
}

// An SSH session opened from the Windows of this same PC: the client address
// is a loopback or one of this host's own addresses, which is what a
// connection from Windows looks like under WSL mirrored networking. There
// the Windows Hello prompt of op.exe shows on the screen the person is using.
// Not counted: the NAT gateway, because a port proxy on Windows makes a
// connection from another machine arrive from that same address, and a
// prompt nobody sees would only stall the unlock.
export function sshFromThisWindows(
  env: NodeJS.ProcessEnv,
  view: HostView,
): boolean {
  if (!view.wsl) return false;
  const first = (env.SSH_CONNECTION ?? "").trim().split(/\s+/)[0] ?? "";
  const client = first.toLowerCase().replace(/^::ffff:/, "");
  if (client === "") return false;
  if (client === "::1" || /^127\./.test(client)) return true;
  return view.addresses.some(
    (address) => address.toLowerCase().replace(/^::ffff:/, "") === client,
  );
}

// What herdr-client-ssh prints: the SSH_CONNECTION of the Herdr client in
// use ("" for a local one), or null when it cannot tell.
export function inHerdrPane(env: NodeJS.ProcessEnv): boolean {
  return (
    env.HERDR_ENV === "1" ||
    Boolean(env.HC_TERMINAL_SOCKET) ||
    Boolean(env.HC_TERMINAL_ID)
  );
}

export function herdrClientSsh(env: NodeJS.ProcessEnv): string | null {
  const r = spawnSync("herdr-client-ssh", [], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  });
  return r.status === 0 ? r.stdout.replace(/\r?\n$/, "") : null;
}

export function herdrClientInterop(env: NodeJS.ProcessEnv): string | null {
  const r = spawnSync("herdr-client-ssh", ["--interop"], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
  });
  if (r.status !== 0) return null;
  const sock = r.stdout.replace(/\r?\n$/, "");
  return sock === "" ? null : sock;
}

export type WslInteropDeps = {
  view?: () => HostView;
  herdrInterop?: (env: NodeJS.ProcessEnv) => string | null;
  runDir?: string;
  procDir?: string;
  isSocket?: (p: string) => boolean;
};

// Picks a live interactive WSL_INTEROP socket for op.exe. A Herdr pane (or an
// SSH shell) may carry no WSL_INTEROP or a Session-0 relay socket that cannot
// reach the 1Password desktop app; preferring the attached local client's
// socket (then any live /run/WSL/<pid>_interop) lets op.exe reach Windows
// Hello without mutating the shell's own WSL_INTEROP.
export function resolveWslInterop(
  env: NodeJS.ProcessEnv = process.env,
  deps: WslInteropDeps = {},
): string | undefined {
  const view = deps.view ?? hostView;
  if (!view().wsl) return undefined;
  const herdrInterop = deps.herdrInterop ?? herdrClientInterop;
  const runDir = deps.runDir ?? "/run/WSL";
  const procDir = deps.procDir ?? "/proc";
  const isSocket =
    deps.isSocket ??
    ((p: string) => {
      try {
        return statSync(p).isSocket();
      } catch {
        return false;
      }
    });
  const isLiveInterop = (sockPath: string): boolean => {
    if (!sockPath || !isSocket(sockPath)) return false;
    const base = sockPath.split("/").pop() ?? "";
    const m = /^(\d+)_interop$/.exec(base);
    return m ? existsSync(`${procDir}/${m[1]}`) : true;
  };

  if (inHerdrPane(env)) {
    const clientSock = herdrInterop(env);
    if (clientSock) return clientSock;
  }

  if (
    env.WSL_DISTRO_NAME &&
    env.WSL_INTEROP &&
    isLiveInterop(env.WSL_INTEROP)
  ) {
    return undefined;
  }

  let entries: string[];
  try {
    entries = readdirSync(runDir);
  } catch {
    return undefined;
  }
  const candidates: { path: string; mtimeMs: number; pid: number }[] = [];
  for (const name of entries) {
    const m = /^(\d+)_interop$/.exec(name);
    if (!m) continue;
    const sockPath = `${runDir}/${name}`;
    if (!isLiveInterop(sockPath)) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(sockPath).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    candidates.push({ path: sockPath, mtimeMs, pid: Number(m[1]) });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.pid - a.pid);
  return candidates[0]?.path;
}

// The SSH_CONNECTION that decides the choice. A Herdr pane keeps the
// environment the Herdr server started with, whichever client is attached
// now, so there the attached client's value is asked for; when that cannot
// be told, the pane's own value stays. Same rule as _ope_client_ssh in
// home/dot_shell_common/functions.sh.
export function clientSshConnection(
  env: NodeJS.ProcessEnv,
  herdr: (env: NodeJS.ProcessEnv) => string | null = herdrClientSsh,
): string {
  const own = env.SSH_CONNECTION ?? "";
  if (!inHerdrPane(env)) return own;
  return herdr(env) ?? own;
}

export type OpChoice = { command: OpCommand; why: string };

// The automatic choice and why it was made, for the notice: the person sees
// both which CLI is asked and what decided it (in a Herdr pane, the client).
export function chooseOp(
  env: NodeJS.ProcessEnv,
  opExeRuns: () => boolean,
  view: () => HostView = hostView,
  herdr: (env: NodeJS.ProcessEnv) => string | null = herdrClientSsh,
): OpChoice {
  const inHerdr = inHerdrPane(env);
  const ssh = clientSshConnection(env, herdr);
  const client = ssh.trim().split(/\s+/)[0] ?? "";
  const who = inHerdr ? "Herdr client over SSH" : "SSH";
  let reason: string;
  if (ssh === "") reason = inHerdr ? "Herdr client on this PC" : "not over SSH";
  else if (sshFromThisWindows({ ...env, SSH_CONNECTION: ssh }, view()))
    reason = `${who} from this PC's Windows`;
  else return { command: "op", why: `${who} from ${client}` };
  return opExeRuns()
    ? { command: "op.exe", why: reason }
    : { command: "op", why: `${reason}, op.exe does not start` };
}

export function chooseOpCommand(
  env: NodeJS.ProcessEnv,
  opExeRuns: () => boolean,
  view: () => HostView = hostView,
  herdr: (env: NodeJS.ProcessEnv) => string | null = herdrClientSsh,
): OpCommand {
  return chooseOp(env, opExeRuns, view, herdr).command;
}

// `keys unlock` runs its stages (ssh, gh mine, gh org) as separate processes,
// and each would otherwise probe `herdr-client-ssh` and `op.exe` again. `keys`
// names a file in its private handoff directory here; the first automatic
// choice writes `command` and `why` there and later stages reuse it.
export const CHOICE_HANDOFF_VARIABLE = "KEYS_OP_CHOICE_FILE";

function isValidOpCommand(value: unknown): value is OpCommand {
  return value === "op" || value === "op.exe";
}

function isValidChoiceWhy(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() === "") return false;
  return ![...value].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
  });
}

export function readChoiceHandoff(file: string): OpChoice | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const m = /^([^\t\n]+)\t([^\n]+)\n?$/.exec(text);
  const [, command, why] = m ?? [];
  if (!isValidOpCommand(command) || !isValidChoiceWhy(why)) return null;
  return { command, why };
}

// Best effort: a failed write only costs a later stage re-choosing the CLI.
export function writeChoiceHandoff(file: string, choice: OpChoice): void {
  if (!isValidOpCommand(choice.command) || !isValidChoiceWhy(choice.why))
    return;
  try {
    writeFileSync(file, `${choice.command}\t${choice.why}\n`, { mode: 0o600 });
  } catch {
    // keep going without a handoff
  }
}

// GH_AUTH_OP picks the tool explicitly ("op" or "op.exe"), ahead of the
// automatic choice. A tool that was asked for but cannot run is an error: we
// never fall back to the other one silently. Another command (keys ssh) reuses
// this with its own variable name, so the choice and the wording stay one
// implementation; the default keeps every existing caller unchanged.
export function resolveOpCommand(
  env: NodeJS.ProcessEnv,
  opExeRuns: () => boolean,
  opRuns: () => boolean = linuxOpRuns,
  variable = "GH_AUTH_OP",
  signIn: SignIn = "default",
): OpResult<OpCommand> {
  const wanted = env[variable] ?? "";
  // Why not ask chooseOp here too: it starts op.exe and asks Herdr for the
  // client, and neither can change the answer when only op is usable.
  if (signIn !== "default") {
    if (wanted === "") return { ok: true, value: "op" };
    if (wanted !== "op")
      return { ok: false, reason: `${variable} must be "op" on this machine` };
    return opRuns()
      ? { ok: true, value: "op", why: `${variable}=op` }
      : { ok: false, reason: `${variable}=op but op cannot run here` };
  }
  if (wanted === "") {
    const handoffFile = env[CHOICE_HANDOFF_VARIABLE] ?? "";
    if (handoffFile !== "") {
      const cached = readChoiceHandoff(handoffFile);
      if (cached) return { ok: true, value: cached.command, why: cached.why };
    }
    const choice = chooseOp(env, opExeRuns);
    if (handoffFile !== "") writeChoiceHandoff(handoffFile, choice);
    return { ok: true, value: choice.command, why: choice.why };
  }
  if (wanted === "op.exe") {
    return opExeRuns()
      ? { ok: true, value: "op.exe", why: `${variable}=op.exe` }
      : { ok: false, reason: `${variable}=op.exe but op.exe cannot run here` };
  }
  if (wanted === "op") {
    return opRuns()
      ? { ok: true, value: "op", why: `${variable}=op` }
      : {
          ok: false,
          reason: `${variable}=op but the Linux op cannot run here`,
        };
  }
  return { ok: false, reason: `${variable} must be "op" or "op.exe"` };
}

// Said before 1Password is opened, so a silent wait for Windows Hello (or a
// password prompt) is not mistaken for a hang.
// op.exe exists only under WSL, so only plain op needs the OS in its name.
function opName(platform: NodeJS.Platform): string {
  return platform === "linux" ? "the Linux op" : "op";
}

// The line names the CLI first, then why it was chosen (when known), so the
// person can tell op.exe from op at a glance.
export function opNotice(
  command: OpCommand,
  platform: NodeJS.Platform = hostPlatform,
  names: { prefix: string; variable: string } = {
    prefix: "gh-auth",
    variable: "GH_AUTH_OP",
  },
  why?: string,
  signIn: SignIn = "default",
): string {
  const because = why ? ` (${why})` : "";
  if (signIn === "app")
    return `${names.prefix}: using op${because}: approve in the 1Password app on this Mac, or type the master password here if its CLI integration is off`;
  return command === "op.exe"
    ? `${names.prefix}: using op.exe${because}: waiting for 1Password approval on Windows (Windows Hello); set ${names.variable}=op to use the Linux op instead`
    : `${names.prefix}: using ${opName(platform)}${because}: 1Password master password in this terminal`;
}

/** What to do when 1Password could not be opened or read with this command. */
export function opSignInHint(
  command: OpCommand,
  platform: NodeJS.Platform = hostPlatform,
): string {
  return command === "op.exe"
    ? "approve the 1Password prompt on Windows (op.exe)"
    : `sign in to ${opName(platform)} in this terminal (op signin)`;
}

export function linuxOpRuns(): boolean {
  const r = spawnSync("op", ["--version"], {
    stdio: "ignore",
    timeout: 15_000,
  });
  return r.status === 0;
}

export function opExeRuns(env: NodeJS.ProcessEnv = process.env): boolean {
  const interop = resolveWslInterop(env);
  const r = spawnSync("op.exe", ["--version"], {
    env: interop ? { ...env, WSL_INTEROP: interop } : env,
    stdio: "ignore",
    timeout: 15_000,
  });
  return r.status === 0;
}

export const OAUTH_FIELDS = {
  accessToken: "access_token",
  refreshToken: "refresh_token",
  accessExpiresAt: "access_expires_at",
  refreshExpiresAt: "refresh_expires_at",
} as const;

type ItemField = {
  id?: string;
  label?: string;
  value?: unknown;
  type?: string;
};
type ItemJson = { id?: string; fields?: ItemField[] } & Record<string, unknown>;

export type OnePasswordOptions = {
  // Start every op from the caller's environment minus OP_* (service-account
  // tokens, Connect hosts, stale sessions), so only the 1Password the user
  // signs in to here can answer. Off by default: existing callers are unchanged.
  excludeOpEnv?: boolean;
  // Overrides the resolved WSL_INTEROP for op.exe (null disables resolution).
  wslInterop?: string | null;
  // Sign in with an account added by `op account add`, never through the
  // desktop app, whose approval needs a GUI session. Why not decide from
  // SSH_CONNECTION: a Herdr server started over SSH reports a local client.
  terminalSignIn?: boolean;
};

export type SshKeyItem = {
  id: string;
  vaultId: string;
  title: string;
  publicKey: string;
};

// The process that receives a private key on its stdin. `env` is added to and
// `unsetEnv` removed from the environment it inherits; OP_* names are always
// removed, so the 1Password session never reaches it.
export type KeyReceiver = {
  file: string;
  args: readonly string[];
  env?: Readonly<Record<string, string>>;
  unsetEnv?: readonly string[];
};

const NO_ACCOUNT =
  "1Password could not be opened: op has no account on this machine; run OP_BIOMETRIC_UNLOCK_ENABLED=false op account add";

const OP_ID = /^[A-Za-z0-9_-]+$/;

// `keys unlock` runs its stages (ssh, gh mine, gh org) as separate processes,
// and each would ask for the master password again: a signin session lives
// only in the process that ran `op signin`. `keys` makes a private directory
// for one run and names a file in it here; the first stage that signs in
// writes its session there, later stages start from it, and `keys` removes
// the directory when the run ends. Unset, every process signs in on its own.
export const SESSION_HANDOFF_VARIABLE = "KEYS_OP_SESSION_FILE";
const SESSION_NAME = /^OP_SESSION_[A-Za-z0-9_]+$/;
const SESSION_VALUE = /^[A-Za-z0-9_-]+$/;

function readHandoff(file: string): [string, string] | null {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const m = /^([^=\n]+)=([^\n]*)\n?$/.exec(text);
  const [, name, value] = m ?? [];
  if (!name || !value) return null;
  return SESSION_NAME.test(name) && SESSION_VALUE.test(value)
    ? [name, value]
    : null;
}

// Best effort: a failed write only costs a later stage one more signin.
function writeHandoff(file: string, name: string, value: string): void {
  if (!SESSION_NAME.test(name) || !SESSION_VALUE.test(value)) return;
  try {
    writeFileSync(file, `${name}=${value}\n`, { mode: 0o600 });
  } catch {
    // keep going without a handoff
  }
}

// "$@" is, in order: mode, op argv length, op argv, receiver argv. bash exits
// with 1 + the index of the stage that failed (0 when none did), so the
// parent learns which stage failed without reading any stage's output. Why not
// report the codes on an extra fd: Bun's spawnSync does not return extra pipes.
const KEY_PIPE_SCRIPT = `mode=$1; n=$2; shift 2
opargv=("\${@:1:n}"); shift "$n"
if [ "$mode" = strip ]; then
  "\${opargv[@]}" | tr -d '\\r' | "$@" >/dev/null
else
  "\${opargv[@]}" | "$@" >/dev/null
fi
codes=("\${PIPESTATUS[@]}")
first=0
for i in "\${!codes[@]}"; do
  c=\${codes[$i]}
  [ "$c" = 0 ] && continue
  [ "$first" = 0 ] && first=$((i + 1))
  # 141 is SIGPIPE: an upstream stage that died because a later one quit, so
  # the later stage is the cause.
  [ "$c" = 141 ] || exit $((i + 1))
done
exit "$first"
`;

export class OnePassword {
  readonly command: OpCommand;
  private readonly excludeOpEnv: boolean;
  private readonly wslInterop: string | undefined;
  private readonly terminalSignIn: boolean;
  private readonly sessionEnv: Record<string, string> = {};
  private account: OpResult<string[]> | undefined;

  constructor(command: OpCommand, options: OnePasswordOptions = {}) {
    this.command = command;
    this.excludeOpEnv = options.excludeOpEnv ?? false;
    this.terminalSignIn = options.terminalSignIn ?? false;
    this.wslInterop =
      command !== "op.exe"
        ? undefined
        : options.wslInterop === undefined
          ? resolveWslInterop(process.env)
          : (options.wslInterop ?? undefined);
  }

  // The one place an op environment is built. The signin session is added
  // after the OP_* filter, so it is the only OP_* name that survives.
  private opEnv(): NodeJS.ProcessEnv {
    const base = this.excludeOpEnv
      ? Object.fromEntries(
          Object.entries(process.env).filter(([k]) => !k.startsWith("OP_")),
        )
      : { ...process.env };
    return {
      ...base,
      ...(this.wslInterop ? { WSL_INTEROP: this.wslInterop } : {}),
      ...(this.terminalSignIn ? { OP_BIOMETRIC_UNLOCK_ENABLED: "false" } : {}),
      ...this.sessionEnv,
    };
  }

  private accountArgs(): OpResult<string[]> {
    if (this.command === "op.exe") return { ok: true, value: [] };
    this.account ??= this.selectAccount();
    return this.account;
  }

  private selectAccount(): OpResult<string[]> {
    const file = defaultOrgsPath();
    const failed = (detail: string): OpResult<string[]> => ({
      ok: false,
      reason: `1Password could not be opened: ${detail}; set "onePasswordAccount": "<URL>" in ${file}`,
    });
    const configured = readOnePasswordAccount(file);
    if (!configured.ok) return failed(configured.reason);
    if (configured.value !== undefined) {
      return { ok: true, value: ["--account", configured.value] };
    }
    const result = this.listAccounts();
    if (result.status !== 0) return failed("op account list failed");
    let accounts: { url?: string }[];
    try {
      accounts = JSON.parse(result.stdout);
    } catch {
      return failed("op account list returned malformed JSON");
    }
    if (
      !Array.isArray(accounts) ||
      !accounts.every(
        (entry) =>
          entry !== null &&
          typeof entry === "object" &&
          typeof entry.url === "string" &&
          entry.url !== "",
      )
    ) {
      return failed("op account list returned invalid accounts");
    }
    if (accounts.length === 0 && this.terminalSignIn)
      return { ok: false, reason: NO_ACCOUNT };
    const selected =
      accounts.find((entry) => entry.url === "my.1password.com") ??
      (accounts.length === 1 ? accounts[0] : undefined);
    return selected?.url
      ? { ok: true, value: ["--account", selected.url] }
      : failed("could not select a 1Password account");
  }

  private listAccounts() {
    return spawnSync("op", ["account", "list", "--format", "json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
      maxBuffer: 1 << 20,
      env: this.opEnv(),
    });
  }

  private hasNoAccount(): boolean {
    const listed = this.listAccounts();
    if (listed.status !== 0) return false;
    try {
      const accounts: unknown = JSON.parse(listed.stdout);
      return Array.isArray(accounts) && accounts.length === 0;
    } catch {
      return false;
    }
  }

  private run(args: string[], input?: string): OpResult<string> {
    const account = this.accountArgs();
    if (!account.ok) return account;
    args = [...args, ...account.value];
    // op reads a piped template only when its stdin is a FIFO. spawnSync hands
    // the child a socket (Node) or a memfd (Bun), which op ignores: `item edit`
    // then saves the item unchanged and `item create` asks for --category. A
    // shell pipe gives op a real FIFO and keeps the values off disk and argv.
    const [file, argv] =
      input === undefined
        ? [this.command, args]
        : ["sh", ["-c", 'cat | "$0" "$@"', this.command, ...args]];
    const r = spawnSync(file, argv, {
      input,
      encoding: "utf8",
      env: this.opEnv(),
      stdio: [input === undefined ? "inherit" : "pipe", "pipe", "pipe"],
      timeout: 120_000,
      maxBuffer: 1 << 20,
    });
    if (r.status === 0) return { ok: true, value: r.stdout };
    // op's stderr names the failure (not signed in, no such item) and never
    // echoes field values; keep only its first line.
    const first =
      (r.stderr ?? "").split("\n").find((l) => l.trim() !== "") ?? "";
    return {
      ok: false,
      reason: `${this.command} ${args[0]} ${args[1] ?? ""} failed (exit ${r.status ?? "signal"}): ${first.slice(0, 200)}`,
    };
  }

  // The Linux op needs `op signin` in the terminal; its session token is kept
  // in this process's environment for the later calls and, while `keys`
  // runs, in its handoff file (SESSION_HANDOFF_VARIABLE) and nowhere else.
  ensureSignedIn(): OpResult<void> {
    if (this.command === "op.exe") return { ok: true, value: undefined };
    const account = this.accountArgs();
    if (!account.ok) return account;
    const whoami = () =>
      spawnSync("op", ["whoami", ...account.value], {
        stdio: "ignore",
        env: this.opEnv(),
      }).status === 0;
    const handoff = process.env[SESSION_HANDOFF_VARIABLE] ?? "";
    const handed = handoff === "" ? null : readHandoff(handoff);
    if (handed) this.sessionEnv[handed[0]] = handed[1];
    if (whoami()) {
      return { ok: true, value: undefined };
    }
    // A handed session that op no longer accepts must not ride along into
    // the signin below.
    if (handed) delete this.sessionEnv[handed[0]];
    const r = spawnSync("op", ["signin", ...account.value], {
      encoding: "utf8",
      stdio: ["inherit", "pipe", "inherit"],
      timeout: 300_000,
      env: this.opEnv(),
    });
    if (r.status !== 0) {
      // A configured account skips the list in selectAccount, so an empty one
      // is first seen here.
      return {
        ok: false,
        reason:
          this.terminalSignIn && this.hasNoAccount()
            ? NO_ACCOUNT
            : "op signin failed",
      };
    }
    const m = /export (OP_SESSION_[A-Za-z0-9_]+)="([^"]+)"/.exec(r.stdout);
    const [, name, session] = m ?? [];
    if (!name || !session) {
      if (whoami()) {
        return { ok: true, value: undefined };
      }
      return { ok: false, reason: "op signin printed no session" };
    }
    this.sessionEnv[name] = session;
    if (handoff !== "") writeHandoff(handoff, name, session);
    return { ok: true, value: undefined };
  }

  // Lists SSH Key items with their public keys. The list call returns no field
  // values; each public key is then read by its secret reference, which names
  // the public_key field by id, so no call here can return the private key.
  // Why not `op item get <id>` without a field: it returns the whole item,
  // private key included. Why not `--fields public_key`: that flag selects by
  // label or type, and labels change with the app language.
  listSshKeys(): OpResult<SshKeyItem[]> {
    const listed = this.run([
      "item",
      "list",
      "--categories",
      "SSH Key",
      "--format",
      "json",
    ]);
    if (!listed.ok) return listed;
    let rows: unknown;
    try {
      rows = JSON.parse(listed.value);
    } catch {
      return { ok: false, reason: "op item list returned malformed JSON" };
    }
    if (!Array.isArray(rows)) {
      return { ok: false, reason: "op item list returned no list" };
    }
    const items: SshKeyItem[] = [];
    for (const row of rows as {
      id?: unknown;
      title?: unknown;
      vault?: { id?: unknown };
    }[]) {
      const id = row?.id;
      const vaultId = row?.vault?.id;
      if (
        typeof id !== "string" ||
        typeof vaultId !== "string" ||
        !OP_ID.test(id) ||
        !OP_ID.test(vaultId)
      ) {
        return { ok: false, reason: "op item list returned an unusable item" };
      }
      const key = this.run(["read", `op://${vaultId}/${id}/public_key`]);
      if (!key.ok) return key;
      items.push({
        id,
        vaultId,
        title: typeof row.title === "string" ? row.title : "",
        publicKey: key.value.replace(/\r?\n$/, ""),
      });
    }
    return { ok: true, value: items };
  }

  // Connects the private key to the receiver's stdin through OS pipes built by
  // bash, so this process never holds the key bytes. Why not run(): it returns
  // stdout as a string. Why not spawnSync with `input`: the key would pass
  // through this process's memory. A reason carries only exit codes, never any
  // stage's output.
  pipePrivateKey(
    vaultId: string,
    itemId: string,
    receiver: KeyReceiver,
  ): OpResult<void> {
    if (!OP_ID.test(vaultId) || !OP_ID.test(itemId)) {
      return { ok: false, reason: "the SSH key item id is not valid" };
    }
    if (receiver.file === "" || receiver.file.startsWith("-")) {
      return { ok: false, reason: "the key receiver command is not valid" };
    }
    const account = this.accountArgs();
    if (!account.ok) return account;
    const env = this.opEnv();
    const opArgv = [
      this.command,
      "read",
      `op://${vaultId}/${itemId}/private_key?ssh-format=openssh`,
      ...account.value,
    ];
    // Names are counted from the environment bash itself gets, so a session
    // added by ensureSignedIn is removed from the receiver too.
    const unset = [
      ...Object.keys(env).filter((k) => k.startsWith("OP_")),
      ...(receiver.unsetEnv ?? []),
    ];
    const receiverArgv = [
      "env",
      ...unset.flatMap((name) => ["-u", name]),
      ...Object.entries(receiver.env ?? {}).map(([k, v]) => `${k}=${v}`),
      receiver.file,
      ...receiver.args,
    ];
    const r = spawnSync(
      "bash",
      [
        "-c",
        KEY_PIPE_SCRIPT,
        "bash",
        this.command === "op.exe" ? "strip" : "plain",
        String(opArgv.length),
        ...opArgv,
        ...receiverArgv,
      ],
      {
        env,
        encoding: "utf8",
        stdio: ["ignore", "ignore", "inherit"],
        timeout: 120_000,
      },
    );
    if (r.status === 0) return { ok: true, value: undefined };
    const names =
      this.command === "op.exe"
        ? [`${this.command} read`, "line-end filter", "key receiver"]
        : [`${this.command} read`, "key receiver"];
    const stage = names[(r.status ?? 0) - 1];
    return {
      ok: false,
      reason: stage
        ? `${stage} failed`
        : `the key pipe failed (${r.error ? r.error.message.slice(0, 100) : `exit ${r.status ?? "signal"}`})`,
    };
  }

  getItem(vault: string, item: string): OpResult<ItemJson> {
    const r = this.run([
      "item",
      "get",
      item,
      "--vault",
      vault,
      "--format",
      "json",
    ]);
    if (!r.ok) return r;
    try {
      return { ok: true, value: JSON.parse(r.value) as ItemJson };
    } catch {
      return { ok: false, reason: "op item get returned malformed JSON" };
    }
  }

  readOAuth(vault: string, item: string): OpResult<OAuthTokens> {
    const got = this.getItem(vault, item);
    if (!got.ok) return got;
    return oauthFromItem(got.value);
  }

  // The ghtkn passphrase item is a Password item: the value is its "password"
  // field. The value never goes into a reason string.
  readPassphrase(vault: string, item: string): OpResult<string> {
    const got = this.getItem(vault, item);
    if (!got.ok) return got;
    const password = fieldValue(got.value.fields ?? [], "password");
    if (password === undefined) {
      return { ok: false, reason: "the passphrase item has no password field" };
    }
    return normalizePassphrase(password);
  }

  // The PAT item is made by hand as an API Credential item: the token in its
  // built-in credential field (id "credential", shown as "認証情報" in the
  // Japanese app) or a custom field labelled "credential", and its expiry in a
  // field labelled "expires_at" (a date field or an ISO date).
  readPat(
    vault: string,
    item: string,
  ): OpResult<{ token: string; expiresAt: string }> {
    const got = this.getItem(vault, item);
    if (!got.ok) return got;
    const fields = got.value.fields ?? [];
    const token = fieldValue(fields, "credential");
    const expiresRaw = fieldValue(fields, "expires_at");
    if (token === undefined || token === "") {
      return { ok: false, reason: "the PAT item has no credential field" };
    }
    const expiresAt = expiresRaw === undefined ? null : parseExpiry(expiresRaw);
    if (expiresAt === null) {
      return { ok: false, reason: "the PAT item has no expires_at date" };
    }
    return { ok: true, value: { token, expiresAt } };
  }

  createOAuth(
    vault: string,
    title: string,
    tokens: OAuthTokens,
  ): OpResult<string> {
    const template = {
      title,
      category: "API_CREDENTIAL",
      fields: Object.entries(OAUTH_FIELDS).map(([key, label]) => ({
        id: label,
        label,
        type: key.endsWith("Token") ? "CONCEALED" : "STRING",
        value: tokens[key as keyof OAuthTokens],
      })),
    };
    const r = this.run(
      ["item", "create", "--vault", vault, "--format", "json"],
      JSON.stringify(template),
    );
    if (!r.ok) return r;
    try {
      const id = (JSON.parse(r.value) as ItemJson).id;
      return typeof id === "string"
        ? { ok: true, value: id }
        : { ok: false, reason: "op item create returned no id" };
    } catch {
      return { ok: false, reason: "op item create returned malformed JSON" };
    }
  }

  updateOAuth(
    vault: string,
    item: string,
    tokens: OAuthTokens,
  ): OpResult<void> {
    const got = this.getItem(vault, item);
    if (!got.ok) return got;
    const json = got.value;
    const fields = json.fields ?? [];
    for (const [key, label] of Object.entries(OAUTH_FIELDS)) {
      const value = tokens[key as keyof OAuthTokens];
      const field = fields.find((f) => f.id === label || f.label === label);
      if (field) field.value = value;
      else
        fields.push({
          id: label,
          label,
          type: key.endsWith("Token") ? "CONCEALED" : "STRING",
          value,
        });
    }
    json.fields = fields;
    const r = this.run(
      ["item", "edit", item, "--vault", vault, "--format", "json"],
      JSON.stringify(json),
    );
    return r.ok ? { ok: true, value: undefined } : r;
  }
}

// The passphrase is typed into a terminal line, so it must be one line of
// printable text well under the terminal's line limit (about 4 KiB).
export const MAX_PASSPHRASE_BYTES = 1024;

export function normalizePassphrase(raw: string): OpResult<string> {
  // op.exe through WSL interop may end values with CRLF; strip one line end only.
  const value = raw.replace(/\r?\n$/, "");
  if (value === "") return { ok: false, reason: "the passphrase is empty" };
  const hasControl = [...value].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
  if (hasControl) {
    return {
      ok: false,
      reason: "the passphrase contains a line break or control character",
    };
  }
  if (Buffer.byteLength(value, "utf8") > MAX_PASSPHRASE_BYTES) {
    return {
      ok: false,
      reason: `the passphrase is longer than ${MAX_PASSPHRASE_BYTES} bytes`,
    };
  }
  return { ok: true, value };
}

// Items made by hand can carry two fields that answer to one name: an API
// Credential item's built-in field (id "credential", its label translated by
// the app, e.g. "認証情報") and a custom field labelled "credential" that a
// user adds when the built-in one does not show that name. The filled one wins.
export function fieldValue(
  fields: readonly ItemField[],
  name: string,
): string | undefined {
  const matches = fields.filter((f) => f.id === name || f.label === name);
  const filled = matches.find(
    (f) => typeof f.value === "string" && f.value !== "",
  );
  const value = (filled ?? matches[0])?.value;
  return typeof value === "string" ? value : undefined;
}

// 1Password DATE fields come back as Unix seconds ("1801656060"); text fields
// may hold an ISO date. Returns an ISO string, or null when neither parses.
export function parseExpiry(value: string): string | null {
  if (/^\d{1,11}$/.test(value))
    return new Date(Number(value) * 1000).toISOString();
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function oauthFromItem(item: ItemJson): OpResult<OAuthTokens> {
  const out: Partial<OAuthTokens> = {};
  for (const [key, label] of Object.entries(OAUTH_FIELDS)) {
    const value = fieldValue(item.fields ?? [], label);
    if (value === undefined || value === "") {
      return { ok: false, reason: `the OAuth item has no ${label}` };
    }
    out[key as keyof OAuthTokens] = value;
  }
  return { ok: true, value: out as OAuthTokens };
}

export function sameTokens(a: OAuthTokens, b: OAuthTokens): boolean {
  return (Object.keys(OAUTH_FIELDS) as (keyof OAuthTokens)[]).every(
    (k) => a[k] === b[k],
  );
}
