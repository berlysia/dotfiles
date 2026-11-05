import { spawnSync } from "node:child_process";
import { readConfig } from "./lib/config.ts";
import { isHuman } from "./lib/human.ts";
import { checkRuntimeCap } from "./lib/runtime-cap.ts";

// Exit codes: 0 unlocked (or already was), 2 config unreadable, 3 lifetime
// cap check failed (not unlocked), 4 agent restart failed, 5 not a human,
// otherwise ghtkn's own exit code from the unlock.
const UNIT = "ghtkn-agent.service";

type AgentState = "unlocked" | "locked" | "stopped" | "unknown";

function readAgentState(): AgentState {
  const r = spawnSync("ghtkn", ["info"], {
    encoding: "utf8",
    env: { ...process.env, GHTKN_BACKEND: "agent" },
    timeout: 5_000,
  });
  if (r.status !== 0) return "unknown";
  try {
    const agent = (
      JSON.parse(r.stdout) as {
        agent?: { running?: boolean; locked?: boolean };
      }
    ).agent;
    if (agent?.running !== true) return "stopped";
    return agent.locked === false ? "unlocked" : "locked";
  } catch {
    return "unknown";
  }
}

function fail(code: number, message: string): never {
  process.stderr.write(`ghtkn-unlock: ${message}\n`);
  process.exit(code);
}

if (!isHuman()) {
  fail(5, "refusing: only a human at a terminal unlocks the agent");
}
const config = readConfig();
if (!config.ok) fail(2, config.reason);

if (readAgentState() === "unlocked") process.exit(0);

const restart = spawnSync("systemctl", ["--user", "restart", UNIT], {
  stdio: "inherit",
});
if (restart.status !== 0) fail(4, `could not restart ${UNIT}`);

const show = spawnSync(
  "systemctl",
  ["--user", "show", "-p", "RuntimeMaxUSec", "-p", "NeedDaemonReload", UNIT],
  { encoding: "utf8" },
);
const cap = checkRuntimeCap(
  show.stdout ?? "",
  config.config.agentLifetimeMinutes,
);
if (!cap.ok) {
  fail(
    3,
    `${cap.reason}; not unlocking. Recovery: remove drop-ins under ~/.config/systemd/user/${UNIT}.d/ and run 'systemctl --user revert ${UNIT}' then 'chezmoi apply'`,
  );
}

// The restarted agent needs a moment before its socket answers.
const deadline = Date.now() + 5_000;
while (readAgentState() !== "locked" && Date.now() < deadline) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
}

const unlock = spawnSync("ghtkn", ["agent", "unlock", "--enable-refresh"], {
  stdio: "inherit",
});
process.exit(unlock.status ?? 1);
