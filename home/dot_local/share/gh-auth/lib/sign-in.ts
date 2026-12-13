import { spawnSync } from "node:child_process";
import { inHerdrPane } from "./onepassword.ts";
import { inUserDomain } from "./platform.ts";

// How `op` signs in. "default": as op and the machine are set up. On a Mac that
// runs the agents without a GUI login, the person may be at its screen ("app":
// the 1Password app asks) or on SSH ("terminal": the master password).
export type SignIn = "default" | "app" | "terminal";

/** Runs a command and returns its stdout, or null when it fails. */
export type MacProbe = (file: string, args: readonly string[]) => string | null;

const run: MacProbe = (file, args) => {
  const result = spawnSync(file, [...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 5_000,
    maxBuffer: 1 << 24,
  });
  return result.status === 0 ? result.stdout : null;
};

const IN_USE_SECONDS = 60;

type Process = { parent: string; uid: number; name: string };

const isHerdr = (name: string) => name === "herdr-core" || name === "hc";

// Under sshd: a remote client. Under Herdr: a client inside a pane.
function startedOnThisMac(
  processes: ReadonlyMap<string, Process>,
  client: Process,
): boolean {
  const seen = new Set<string>();
  let at = client.parent;
  for (;;) {
    const ancestor = processes.get(at);
    if (ancestor === undefined || seen.has(at)) return true;
    if (ancestor.name.startsWith("sshd") || isHerdr(ancestor.name))
      return false;
    seen.add(at);
    at = ancestor.parent;
  }
}

// A pane's own environment says nothing about the client: it is the server's,
// fixed when that started.
function hasLocalHerdrClient(probe: MacProbe, uid: number): boolean {
  const list = probe("ps", ["-axo", "pid=,ppid=,uid=,comm="]);
  const argList = probe("ps", ["-axwwo", "pid=,args="]);
  if (list === null || argList === null) return false;

  const processes = new Map<string, Process>();
  for (const line of list.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const [, pid = "", parent = "", owner = "", command = ""] = m;
    const name = command.trim().split("/").at(-1) ?? "";
    processes.set(pid, { parent, uid: Number(owner), name });
  }
  const subcommands = new Map<string, string>();
  for (const line of argList.split("\n")) {
    const m = /^\s*(\d+)\s+(?:.*\/)?(?:herdr-core|hc)(?:\s+(.*))?$/.exec(line);
    if (!m) continue;
    const [, pid = "", rest = ""] = m;
    const subcommand = rest.split(/\s+/).find((arg) => !arg.startsWith("-"));
    subcommands.set(pid, subcommand ?? "");
  }

  return [...processes].some(([pid, entry]) => {
    const subcommand = subcommands.get(pid);
    return (
      entry.uid === uid &&
      isHerdr(entry.name) &&
      subcommand !== undefined &&
      ["", "connect", "attach"].includes(subcommand) &&
      startedOnThisMac(processes, entry)
    );
  });
}

function isScreenInUse(probe: MacProbe): boolean {
  const root = probe("ioreg", ["-n", "Root", "-d1"]);
  if (root === null || !/"IOConsoleLocked"\s*=\s*No\b/.test(root)) return false;
  const hid = probe("ioreg", ["-r", "-d1", "-c", "IOHIDSystem"]);
  const idle = /"HIDIdleTime"\s*=\s*(\d+)/.exec(hid ?? "")?.[1];
  return idle !== undefined && Number(idle) / 1e9 < IN_USE_SECONDS;
}

// Why every doubt means "terminal": a password prompt can be answered from
// either place, while the app's dialog is out of reach over SSH. Why recent
// input counts and not only the client: a local and an SSH client of Herdr are
// often attached at the same time.
export function detectSignIn(
  env: NodeJS.ProcessEnv = process.env,
  probe: MacProbe = run,
  uid = process.getuid?.() ?? -1,
): "app" | "terminal" {
  const local = inHerdrPane(env)
    ? hasLocalHerdrClient(probe, uid)
    : !env.SSH_CONNECTION &&
      probe("launchctl", ["managername"])?.trim() === "Aqua";
  return local && isScreenInUse(probe) ? "app" : "terminal";
}

/** Throws when the launchd domain of this Mac cannot be read. */
export function chooseSignIn(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
): SignIn {
  return inUserDomain(platform, env) ? detectSignIn(env) : "default";
}
