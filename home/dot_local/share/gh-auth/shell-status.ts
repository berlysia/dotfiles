import { spawn } from "node:child_process";
import { getToken } from "./lib/agent-client.ts";
import { markerLine, readMarker } from "./lib/pending-marker.ts";

// One line for gh_auth_unlock.sh: "ghtkn=<state> org=<state>"; with --human,
// the three lines of `ghk status`. Both agents
// are asked at once and each answer is capped at 0.5 s, so a shell start
// never waits on a stuck agent.
//   ghtkn: unlocked | locked | stopped | unknown
//   org:   token | closed | stopped | no-answer

function ghtknState(): Promise<string> {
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

// Local wall-clock time ("2026-11-06 15:16"), so the line reads at a glance.
function localTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const [ghtkn, org] = await Promise.all([ghtknState(), getToken("org")]);

if (process.argv.includes("--human")) {
  // `ghk status`: three lines, never a token value. Always exits 0; the state
  // is in the text.
  const orgLine =
    org.kind === "token"
      ? `open (token valid until ${localTime(org.expiresAt)})`
      : org.kind;
  const marker = readMarker();
  process.stdout.write(`mine (ghtkn): ${ghtkn}\n`);
  process.stdout.write(`org: ${orgLine}\n`);
  process.stdout.write(
    marker
      ? `refresh-pending: ${markerLine(marker)}\n`
      : "refresh-pending: none\n",
  );
} else {
  process.stdout.write(`ghtkn=${ghtkn} org=${org.kind}\n`);
}
