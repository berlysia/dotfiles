import net from "node:net";
import path from "node:path";
import { runtimeDir } from "./platform.ts";

// Each agent's wire format: one request
// and one reply per connection, each a single line of JSON.
//   {"op":"get","kind":"org"|"pat"} -> {"ok":true,"token":..,"expiresAt":..} | {"closed":true}
//   {"op":"peek","kind":"org"|"pat"} -> {"ok":true,"expiresAt":..} | {"closed":true}
//   {"op":"load","kind":"org"|"pat","token":..,"expiresAt":..} -> {"ok":true} | {"error":..}
// Anything else gets {"error":...} or a closed connection.

export type TokenKind = "org" | "pat";
export type HeldToken = { token: string; expiresAt: string };

export type AgentReply =
  | { kind: "token"; token: string; expiresAt: string }
  | { kind: "closed" }
  | { kind: "stopped" }
  | { kind: "no-answer" };

export type PeekReply =
  | { kind: "open"; expiresAt: string }
  | { kind: "closed" }
  | { kind: "stopped" }
  | { kind: "no-answer" };

export function agentSocketPath(
  kind: TokenKind,
  env: NodeJS.ProcessEnv = process.env,
  platform?: NodeJS.Platform,
): string {
  return path.join(
    runtimeDir(env, platform),
    kind === "org" ? "agent.sock" : "pat.sock",
  );
}

// Sends one line and resolves with the reply line, null on no answer within
// timeoutMs, or "stopped" when nothing listens on the socket.
export function exchange(
  request: unknown,
  socketPath: string,
  timeoutMs = 500,
): Promise<string | null | "stopped"> {
  return new Promise((resolve) => {
    let settled = false;
    let data = "";
    const done = (value: string | null | "stopped") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => done(null), timeoutMs);
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => {
      data += chunk.toString("utf8");
      const nl = data.indexOf("\n");
      if (nl >= 0) done(data.slice(0, nl));
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      // connect() on a path that is not a socket gives ECONNREFUSED on Linux
      // but ENOTSOCK on macOS; both mean nothing listens there.
      done(
        error.code === "ENOENT" ||
          error.code === "ECONNREFUSED" ||
          error.code === "ENOTSOCK"
          ? "stopped"
          : null,
      );
    });
    socket.on("close", () => done(data === "" ? null : data));
  });
}

export async function getToken(
  kind: TokenKind,
  socketPath?: string,
  timeoutMs = 500,
): Promise<AgentReply> {
  const line = await exchange(
    { op: "get", kind },
    socketPath ?? agentSocketPath(kind),
    timeoutMs,
  );
  if (line === "stopped") return { kind: "stopped" };
  if (line === null) return { kind: "no-answer" };
  try {
    const reply = JSON.parse(line) as Record<string, unknown>;
    if (
      reply.ok === true &&
      typeof reply.token === "string" &&
      typeof reply.expiresAt === "string"
    ) {
      return { kind: "token", token: reply.token, expiresAt: reply.expiresAt };
    }
    if (reply.closed === true) return { kind: "closed" };
  } catch {
    // a malformed reply is treated like no answer
  }
  return { kind: "no-answer" };
}

export async function peekToken(
  kind: TokenKind,
  socketPath?: string,
  timeoutMs = 500,
): Promise<PeekReply> {
  const line = await exchange(
    { op: "peek", kind },
    socketPath ?? agentSocketPath(kind),
    timeoutMs,
  );
  if (line === "stopped") return { kind: "stopped" };
  if (line === null) return { kind: "no-answer" };
  try {
    const reply: { ok?: boolean; expiresAt?: string; closed?: boolean } | null =
      JSON.parse(line);
    if (
      reply?.ok === true &&
      typeof reply.expiresAt === "string" &&
      !Number.isNaN(Date.parse(reply.expiresAt))
    ) {
      return { kind: "open", expiresAt: reply.expiresAt };
    }
    if (reply?.closed === true) return { kind: "closed" };
  } catch {
    // A malformed reply is treated like no answer.
  }
  return { kind: "no-answer" };
}

export async function loadToken(
  kind: TokenKind,
  held: HeldToken,
  socketPath?: string,
  timeoutMs = 2_000,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const line = await exchange(
    { op: "load", kind, token: held.token, expiresAt: held.expiresAt },
    socketPath ?? agentSocketPath(kind),
    timeoutMs,
  );
  if (line === "stopped")
    return { ok: false, reason: `the ${kind} agent is not running` };
  if (line === null)
    return {
      ok: false,
      reason: `the ${kind} agent did not answer (timed out)`,
    };
  try {
    const reply = JSON.parse(line) as Record<string, unknown>;
    if (reply.ok === true) return { ok: true };
    return {
      ok: false,
      reason: `the ${kind} agent refused the load: ${String(reply.error)}`,
    };
  } catch {
    return {
      ok: false,
      reason: `the ${kind} agent answered with malformed JSON`,
    };
  }
}
