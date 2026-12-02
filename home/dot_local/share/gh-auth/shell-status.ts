import { spawn } from "node:child_process";
import { peekToken, type PeekReply } from "./lib/agent-client.ts";
import { formatIsoLocal } from "./lib/local-time.ts";
import { markerLine, readMarker } from "./lib/pending-marker.ts";

// One line for gh_auth_unlock.sh: "ghtkn=<state> org=<state> pat=<state>";
// with --human, the four lines of `keys gh status`. All three agents
// are asked at once and each answer is capped at 0.5 s, so a shell start
// never waits on a stuck agent.
//   ghtkn: unlocked | locked | stopped | unknown
//   org/pat: token (open) | closed | stopped | no-answer

export type GhtknState = "unlocked" | "locked" | "stopped" | "unknown";

export function ghtknState(): Promise<GhtknState> {
  return new Promise((resolve) => {
    let out = "";
    let child;
    try {
      child = spawn("ghtkn", ["info"], {
        env: { ...process.env, GHTKN_BACKEND: "agent" },
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      resolve("unknown");
      return;
    }
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve("unknown");
    }, 500);
    child.stdout.on("data", (c) => (out += c));
    child.on("error", () => {
      clearTimeout(timer);
      resolve("unknown");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve("unknown");
      try {
        const agent = (
          JSON.parse(out) as { agent?: { running?: boolean; locked?: boolean } }
        ).agent;
        if (agent?.running !== true) return resolve("stopped");
        resolve(agent.locked === false ? "unlocked" : "locked");
      } catch {
        resolve("unknown");
      }
    });
  });
}

async function main(): Promise<void> {
  const [ghtkn, org, pat] = await Promise.all([
    ghtknState(),
    peekToken("org"),
    peekToken("pat"),
  ]);

  if (process.argv.includes("--human")) {
    // `keys gh status`: four lines, never a token value. Always exits 0; the state
    // is in the text.
    const agentLabel = (reply: PeekReply) =>
      reply.kind === "open"
        ? `open (token valid until ${formatIsoLocal(reply.expiresAt)})`
        : reply.kind;
    const marker = readMarker();
    process.stdout.write(`mine (ghtkn): ${ghtkn}\n`);
    process.stdout.write(`org: ${agentLabel(org)}\n`);
    process.stdout.write(`pat: ${agentLabel(pat)}\n`);
    process.stdout.write(
      marker
        ? `refresh-pending: ${markerLine(marker)}\n`
        : "refresh-pending: none\n",
    );
  } else {
    const shellKind = (reply: PeekReply) =>
      reply.kind === "open" ? "token" : reply.kind;
    process.stdout.write(
      `ghtkn=${ghtkn} org=${shellKind(org)} pat=${shellKind(pat)}\n`,
    );
  }
}

if (import.meta.main) await main();
