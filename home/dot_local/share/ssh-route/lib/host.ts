// The host facts keys ssh branches on. The two seam lines are the only
// values the tests rewrite (tests/lib/ssh-route-seam.mjs): neither reads an
// environment variable, because a variable that could move OpenSSH elsewhere
// would void the decision to call it by absolute path. process.platform and
// the fixed directory are the sources; the tests swap the whole line.
import path from "node:path";

export const HOST_PLATFORM: NodeJS.Platform = process.platform; // ssh-route-seam
export const OPENSSH_DIR = "/usr/bin"; // ssh-route-seam

export const isMacOS = HOST_PLATFORM === "darwin";

// How to start an OpenSSH tool. A Mac gets the absolute path so that a PATH
// entry (Homebrew, a shim) cannot stand in for the system client; elsewhere
// PATH decides, as before.
export function opensshCommand(name: string): string {
  return isMacOS ? path.join(OPENSSH_DIR, name) : name;
}

// The fixed socket mirrors route_fixed_sock in route.sh. On a Mac it hangs off
// HOME, not XDG_RUNTIME_DIR, which launchd does not set; an empty HOME yields
// no socket instead of a path relative to the current directory.
export function fixedSocket(env: NodeJS.ProcessEnv): string | undefined {
  if (isMacOS) {
    const home = env.HOME ?? "";
    return home === ""
      ? undefined
      : path.join(home, ".cache", "ssh-route", "run", "agent.sock");
  }
  const dir = env.XDG_RUNTIME_DIR ?? "";
  // No fallback to /tmp: a world-writable directory would let another user
  // plant a socket we then trust.
  return dir === "" ? undefined : path.join(dir, "ssh-route", "agent.sock");
}
