import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { CMD } from "./lib/commands.ts";
import { readConfig } from "./lib/config.ts";
import { coreLimitIsZero } from "./lib/core-limit.ts";
import { isHuman } from "./lib/human.ts";
import {
  opNotice,
  opSignInHint,
  resolveOpCommand,
  OnePassword,
  opExeRuns,
} from "./lib/onepassword.ts";
import { loadPat } from "./lib/pat-load.ts";
import {
  ptyUnlock,
  PTY_IDENTIFY_EXIT,
  PTY_STOP_EXIT,
  type AgentResetResult,
} from "./lib/pty-unlock.ts";
import {
  agentName,
  hostPlatform,
  restartAgent,
  scriptMissingHint,
} from "./lib/platform.ts";
import { chooseSignIn, type SignIn } from "./lib/sign-in.ts";
import { lifetimeNote, readStopTime } from "./lib/local-time.ts";
import { readRuntimeCap, runtimeCapHint } from "./lib/runtime-cap.ts";

// Exit codes:
//   0 unlocked (renewed if it already was)   2 config unreadable
//   3 lifetime cap check failed   4 agent restart failed or not answering
//   5 not a human                 6 ghtkn did not accept the 1Password value
//   7 typing through the pty timed out   8 core dumps not disabled
//   9 ghtkn not identified; passphrase not written   10 ghtkn did not stop
//   12 1Password gave no passphrase; the agent was open and stays open, not renewed
// When the passphrase is typed by hand (the terminal flow), ghtkn's own exit
// code is passed through, so a 6 or 7 there is ghtkn's and not ours. The only
// caller today (gh_auth_unlock.sh) does not branch on the exit code.
const UNIT = "ghtkn-agent.service";

type AgentState = "unlocked" | "locked" | "stopped" | "unknown";

function readAgentState(env: NodeJS.ProcessEnv = process.env): AgentState {
  const r = spawnSync("ghtkn", ["info"], {
    encoding: "utf8",
    env: { ...env, GHTKN_BACKEND: "agent" },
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

export function restartAgentUnit(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = hostPlatform,
): AgentResetResult {
  return restartAgent("ghtkn", { env, platform });
}

export async function waitForLockedAgent(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 5_000,
  name = UNIT,
): Promise<AgentResetResult> {
  const deadline = Date.now() + timeoutMs;
  while (readAgentState(env) !== "locked") {
    if (Date.now() >= deadline)
      return {
        ok: false,
        reason: `${name} did not answer locked after the restart`,
      };
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  return { ok: true };
}

export async function resetGhtknAgent(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = hostPlatform,
): Promise<AgentResetResult> {
  const restart = restartAgentUnit(env, platform);
  return restart.ok
    ? waitForLockedAgent(env, undefined, agentName("ghtkn", { env, platform }))
    : restart;
}

function fail(code: number, message: string): never {
  process.stderr.write(`${CMD.unlockMine}: ${message}\n`);
  process.exit(code);
}

function note(message: string): void {
  process.stderr.write(`${CMD.unlockMine}: ${message}\n`);
}

function keyFileExists(env: NodeJS.ProcessEnv = process.env): boolean {
  const candidates = [
    env.GHTKN_AGENT_KEY,
    env.XDG_DATA_HOME
      ? path.join(env.XDG_DATA_HOME, "ghtkn", "key")
      : undefined,
    path.join(homedir(), ".local", "share", "ghtkn", "key"),
  ];
  const first = candidates.find((c) => c !== undefined && c !== "");
  return first !== undefined && existsSync(first);
}

function commandPath(name: string): string | null {
  const r = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  const found = r.stdout.trim();
  return r.status === 0 && found !== "" ? found : null;
}

export async function main(
  platform: NodeJS.Platform = hostPlatform,
  unlockThroughPty: typeof ptyUnlock = ptyUnlock,
): Promise<never> {
  const manual = process.argv.slice(2).includes("--manual");

  // 1. Only a human at a terminal. 2. No core dumps (the passphrase is in memory).
  if (!isHuman())
    fail(5, "refusing: only a human at a terminal unlocks the agent");
  if (!coreLimitIsZero()) {
    fail(8, `core dumps are not disabled; run it through ${CMD.unlockMine}`);
  }

  // 3. Config.
  const parsed = readConfig();
  if (!parsed.ok) fail(2, parsed.reason);
  const config = parsed.config;
  let signIn: SignIn;
  let name: string;
  try {
    signIn = chooseSignIn(platform);
    name = agentName("ghtkn", { platform });
  } catch (error) {
    fail(2, (error as Error).message);
  }
  const resolveOp = () =>
    resolveOpCommand(process.env, opExeRuns, undefined, undefined, signIn);
  let op: OnePassword | undefined;
  let signInAttempted = false;
  let signedIn = false;
  let signInReason = "1Password could not be opened";

  // The agent locks again when its unit's RuntimeMaxSec ends; say when.
  async function unlocked(): Promise<never> {
    note(
      `the ghtkn agent stays unlocked until it stops ${lifetimeNote(config.agentLifetimeMinutes, readStopTime("ghtkn", { platform }))}`,
    );
    const pat = await loadPat(
      {
        readPat(vault, item) {
          if (!signInAttempted) {
            signInAttempted = true;
            const choice = resolveOp();
            if (!choice.ok) {
              signInReason = `1Password could not be opened: ${choice.reason}`;
              return { ok: false, reason: signInReason };
            }
            process.stderr.write(
              `${opNotice(choice.value, undefined, undefined, choice.why, signIn)}\n`,
            );
            op = new OnePassword(choice.value, {
              terminalSignIn: signIn === "terminal",
            });
            const result = op.ensureSignedIn();
            signedIn = result.ok;
            if (!result.ok)
              signInReason = result.reason.startsWith(
                "1Password could not be opened",
              )
                ? result.reason
                : `1Password could not be opened: ${result.reason}`;
          }
          if (!signedIn || !op) return { ok: false, reason: signInReason };
          return op.readPat(vault, item);
        },
      },
      config,
      undefined,
      platform,
    );
    if (!pat.ok)
      note(`the pat agent was not loaded (${pat.reason}); ${pat.next}`);
    else if (pat.warning) note(pat.warning);
    process.exit(0);
  }

  // 4. Why not stop when the agent is already unlocked: its lifetime counts from
  // its start, so only a restart renews it. The restart also closes it, so an
  // open agent is restarted only once the passphrase is at hand.
  const wasUnlocked = readAgentState() === "unlocked";

  // 5. Restart, then read the cap the running unit really has. The restarted
  // agent must answer, locked, before anything is typed.
  let closed = false;
  async function closeOnce(): Promise<void> {
    if (closed) return;
    closed = true;
    const restart = restartAgentUnit(process.env, platform);
    if (!restart.ok) fail(4, restart.reason);
    const cap = readRuntimeCap("ghtkn", config.agentLifetimeMinutes, {
      platform,
    });
    if (!cap.ok) {
      fail(
        3,
        `${cap.reason}; not unlocking${platform === "darwin" ? "" : `. Recovery: ${runtimeCapHint("ghtkn", { platform })}`}`,
      );
    }
    const locked = await waitForLockedAgent(process.env, undefined, name);
    if (!locked.ok) fail(4, locked.reason);
  }

  async function typeByHand(reason: string): Promise<never> {
    await closeOnce();
    note(`${reason}; type the passphrase`);
    const unlock = spawnSync("ghtkn", ["agent", "unlock", "--enable-refresh"], {
      stdio: "inherit",
    });
    if (unlock.status === 0) return unlocked();
    process.exit(unlock.status ?? 1);
  }

  // Typing by hand closes an open agent first, and ^C at the prompt would then
  // leave it closed; keep it and let the human choose --manual.
  function withoutPassphrase(reason: string): Promise<never> {
    if (wasUnlocked)
      fail(
        12,
        `${reason}; the ghtkn agent stays open but was not renewed; try again or run '${CMD.unlockMineManual}'`,
      );
    return typeByHand(reason);
  }

  // 6. A locked agent has nothing to lose: check it before 1Password asks for
  // an approval.
  if (!wasUnlocked) await closeOnce();

  // 7. Decide whether the passphrase comes from 1Password or from the keyboard.
  const { vault, ghtknPassphraseItem } = config.onePassword;
  if (manual) return typeByHand("--manual given");
  if (vault === "" || ghtknPassphraseItem === "") {
    return typeByHand(
      "no 1Password item for the ghtkn passphrase is configured",
    );
  }
  if (!keyFileExists()) {
    note(
      "first unlock: create a long random password in 1Password, set it as the onePassword.ghtknPassphraseItem item, and paste it at both prompts",
    );
    return typeByHand("ghtkn has no key file yet");
  }
  if (commandPath("script") === null) return typeByHand(scriptMissingHint());
  const ghtknPath = commandPath("ghtkn");
  if (ghtknPath === null) return typeByHand("ghtkn is not on PATH");

  const opChoice = resolveOp();
  if (!opChoice.ok) fail(2, opChoice.reason);
  process.stderr.write(
    `${opNotice(opChoice.value, platform, undefined, opChoice.why, signIn)}\n`,
  );
  op = new OnePassword(opChoice.value, {
    terminalSignIn: signIn === "terminal",
  });
  const opHint = opSignInHint(op.command, platform);
  signInAttempted = true;
  const signInResult = op.ensureSignedIn();
  signedIn = signInResult.ok;
  if (!signInResult.ok) {
    signInReason = signInResult.reason.startsWith(
      "1Password could not be opened",
    )
      ? signInResult.reason
      : `1Password could not be opened: ${signInResult.reason}`;
    return withoutPassphrase(`${signInReason} (${opHint})`);
  }
  const secret = op.readPassphrase(vault, ghtknPassphraseItem);
  if (!secret.ok) {
    return withoutPassphrase(
      `the passphrase could not be read from 1Password (check the item and its password field; ${opHint})`,
    );
  }

  // 8. Type it through the pseudo-terminal, once.
  await closeOnce();
  const result = await unlockThroughPty({
    ghtknPath,
    passphrase: secret.value,
    restartAgent: () => resetGhtknAgent(process.env, platform),
  });
  if (result.kind === "unlocked") return unlocked();
  if (result.kind === "not-identified")
    fail(
      PTY_IDENTIFY_EXIT,
      `could not identify ghtkn; passphrase was not written; run '${CMD.unlockMineManual}'`,
    );
  if (result.kind === "not-stopped")
    fail(
      PTY_STOP_EXIT,
      "ghtkn did not stop; check the agent with 'ghtkn info'",
    );
  if (result.kind === "cannot-start")
    return typeByHand("could not type through a pseudo-terminal");

  if (result.kind === "rejected" && readAgentState() === "unlocked")
    return unlocked();
  const guidance = [
    "fix the 1Password item to hold the current passphrase",
    `or run '${CMD.unlockMineManual}' to type it`,
    "check the agent with 'ghtkn info'",
  ].join("; ");
  if (result.kind === "timeout")
    fail(7, `ghtkn did not finish in time; ${guidance}`);
  fail(6, `ghtkn did not accept the passphrase from 1Password; ${guidance}`);
}

if (import.meta.main) await main();
