import { chmodSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { agentSocketPath, type HeldToken } from "./lib/agent-client.ts";
import { ensureRuntimeDir, hostPlatform } from "./lib/platform.ts";

// Holds one token in memory, handed over once after this process starts.
// It never refreshes and
// never sees a refresh token; systemd's RuntimeMaxSec ends it, and with it
// the tokens. Wire format: lib/agent-client.ts.

const MAX_REQUEST_BYTES = 16 * 1024;
const READ_TIMEOUT_MS = 1_000;

let held: HeldToken | null = null;
let loadAccepted = false;
const kind = process.env.GH_AUTH_AGENT_KIND;

function isHeldToken(v: unknown): v is HeldToken {
  const t = v as Record<string, unknown> | null;
  return (
    typeof t === "object" &&
    t !== null &&
    typeof t.token === "string" &&
    t.token !== "" &&
    typeof t.expiresAt === "string" &&
    !Number.isNaN(Date.parse(t.expiresAt))
  );
}

export function handleRequest(line: string, now: Date = new Date()): unknown {
  let req: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null)
      return { error: "bad_request" };
    req = parsed as Record<string, unknown>;
  } catch {
    return { error: "bad_json" };
  }
  if (req.op === "get" || req.op === "peek") {
    if (req.kind !== kind) return { error: "bad_kind" };
    const token = held;
    if (!token || Date.parse(token.expiresAt) <= now.getTime())
      return { closed: true };
    if (req.op === "peek") return { ok: true, expiresAt: token.expiresAt };
    return { ok: true, token: token.token, expiresAt: token.expiresAt };
  }
  if (req.op === "load") {
    if (req.kind !== kind) return { error: "bad_kind" };
    if (loadAccepted) return { error: "already_loaded" };
    if (!isHeldToken(req)) return { error: "bad_load" };
    loadAccepted = true;
    // Copy only these fields, so nothing else a caller sent stays in memory.
    held = {
      token: req.token,
      expiresAt: req.expiresAt,
    };
    return { ok: true };
  }
  return { error: "bad_op" };
}

function serve(socket: net.Socket): void {
  let buffer = "";
  const timer = setTimeout(() => socket.destroy(), READ_TIMEOUT_MS);
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) {
      clearTimeout(timer);
      socket.end(`${JSON.stringify({ error: "too_large" })}\n`);
      return;
    }
    const nl = buffer.indexOf("\n");
    if (nl < 0) return;
    clearTimeout(timer);
    socket.end(`${JSON.stringify(handleRequest(buffer.slice(0, nl)))}\n`);
  });
  socket.on("error", () => socket.destroy());
  socket.on("close", () => clearTimeout(timer));
}

function prepareSocket(socketPath: string, platform: NodeJS.Platform): void {
  const dir = path.dirname(socketPath);
  if (platform === "linux") {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (stat.isDirectory() && stat.uid === process.getuid?.())
      chmodSync(dir, 0o700);
  }
  ensureRuntimeDir(dir);
  let stat;
  try {
    stat = lstatSync(socketPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`${socketPath} is a symlink; refusing to start`);
  }
  if (stat.isSocket()) {
    rmSync(socketPath);
    return;
  }
  throw new Error(
    `${socketPath} exists and is not a socket; refusing to start`,
  );
}

export function startAgent(platform: NodeJS.Platform = hostPlatform): void {
  if (kind !== "org" && kind !== "pat") {
    process.stderr.write(
      "gh-auth-agent: GH_AUTH_AGENT_KIND must be org or pat\n",
    );
    process.exit(1);
  }
  const socketPath = agentSocketPath(kind, process.env, platform);
  try {
    prepareSocket(socketPath, platform);
  } catch (error) {
    process.stderr.write(`gh-${kind}-agent: ${(error as Error).message}\n`);
    process.exit(1);
  }
  process.umask(0o077);
  const server = net.createServer(serve);
  server.on("error", (error) => {
    process.stderr.write(`gh-${kind}-agent: ${error.message}\n`);
    process.exit(1);
  });
  // Handlers go in before listen: a client can connect (and systemd or a test
  // can send SIGTERM) as soon as the socket is bound, and a signal that lands
  // before the handler exists kills the process instead of a clean exit 0.
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  server.listen(socketPath, () => chmodSync(socketPath, 0o600));
}

if (import.meta.main) startAgent();
