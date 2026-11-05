import { spawn } from "node:child_process";
import { getToken } from "./lib/agent-client.ts";

// One line for gh_auth_unlock.sh: "ghtkn=<state> org=<state>". Both agents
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

const [ghtkn, org] = await Promise.all([
  ghtknState(),
  getToken("org").then((r) => r.kind),
]);
process.stdout.write(`ghtkn=${ghtkn} org=${org}\n`);
