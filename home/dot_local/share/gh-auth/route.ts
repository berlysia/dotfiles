import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readSync,
  realpathSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { getToken } from "./lib/agent-client.ts";
import { approvalRetryLine, consumeApproval } from "./lib/approval.ts";
import { classify } from "./lib/classify.ts";
import { CMD } from "./lib/commands.ts";
import { readConfig } from "./lib/config.ts";
import { isHuman } from "./lib/human.ts";
import { resolveOwner, readRemote } from "./lib/owner.ts";
import { markerLine, readMarker } from "./lib/pending-marker.ts";

// The decision half of the gh wrapper (bin/executable_gh). It never runs gh:
// it writes steps for the wrapper on fd 3, one per line, tab separated:
//   exec <real gh path> | set <NAME> <value> | unset <NAME> | exit <code>
// Messages go to stderr. A token only ever travels as a `set GH_TOKEN` step
// into the wrapper's environment for gh; never on argv or stdout.
// Exit codes the wrapper passes on: 111 an agent is closed or stopped,
// 112 approval required, 127 a tool is missing, 1 the human answered no.

const EXIT_AGENT = 111;
const EXIT_APPROVAL = 112;
const EXIT_MISSING = 127;
const AGENT_TIMEOUT_MS = 500;
// ghk refuses to unlock from Claude Code, its `!` prefix included (it reads as
// an AI there), so the guidance says where to run it.
const OUTSIDE = "in a terminal outside Claude Code (a `!` command is refused)";
const GHTKN_TIMEOUT_MS = 800;

const steps: string[] = [];
const step = (...parts: string[]) => steps.push(parts.join("\t"));
const say = (line: string) => process.stderr.write(`${line}\n`);

function finish(): never {
  writeSync(3, steps.length > 0 ? `${steps.join("\n")}\n` : "");
  process.exit(0);
}

function stop(code: number, message: string): never {
  say(message);
  steps.length = 0;
  step("exit", String(code));
  finish();
}

function findRealGh(selfDir: string, env: NodeJS.ProcessEnv): string | null {
  const self = safeRealpath(selfDir);
  for (const dir of (env.PATH ?? "").split(":")) {
    if (dir === "" || safeRealpath(dir) === self) continue;
    const candidate = path.join(dir, "gh");
    try {
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    // A second copy of this wrapper elsewhere on PATH is not the real gh.
    if (safeRealpath(path.dirname(safeRealpath(candidate))) === self) continue;
    return candidate;
  }
  return null;
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function askYesNo(question: string): boolean {
  let fd: number;
  try {
    fd = openSync("/dev/tty", "r+");
  } catch {
    return false;
  }
  try {
    writeSync(fd, `${question} [y/N] `);
    const buf = Buffer.alloc(256);
    let answer = "";
    while (!answer.includes("\n")) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      answer += buf.subarray(0, n).toString("utf8");
    }
    return /^\s*y/i.test(answer);
  } finally {
    closeSync(fd);
  }
}

// Classifies `ghtkn get` failures by their stderr text (research §5.11: every
// failure exits 1 with an empty stdout).
function ghtknToken(env: NodeJS.ProcessEnv): string {
  const r = spawnSync("ghtkn", ["get"], {
    env: { ...env, GHTKN_BACKEND: "agent" },
    encoding: "utf8",
    timeout: GHTKN_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") {
    stop(EXIT_MISSING, "gh-auth: ghtkn is not installed; run: mise install");
  }
  const token = (r.stdout ?? "").trim();
  if (r.status === 0 && token !== "") return token;
  const err = r.stderr ?? "";
  if (/agent is locked/.test(err)) {
    stop(
      EXIT_AGENT,
      `gh-auth: the ghtkn agent is locked; run ${CMD.unlockMine} ${OUTSIDE}`,
    );
  }
  if (/agent is not running/.test(err)) {
    stop(
      EXIT_AGENT,
      `gh-auth: the ghtkn agent is not running; run systemctl --user start ghtkn-agent, then ${CMD.unlockMine} ${OUTSIDE}`,
    );
  }
  if (/no valid GitHub App User access token/.test(err)) {
    stop(
      EXIT_AGENT,
      `gh-auth: ghtkn holds no GitHub App token yet; run ${CMD.unlockMine} ${OUTSIDE} (it offers the device flow)`,
    );
  }
  stop(
    EXIT_AGENT,
    `gh-auth: ghtkn did not give a token (${r.error ? "timed out" : `exit ${r.status}`}); run ${CMD.unlockMine} ${OUTSIDE}`,
  );
}

async function agentToken(kind: "org" | "default"): Promise<string> {
  const reply = await getToken(kind, undefined, AGENT_TIMEOUT_MS);
  switch (reply.kind) {
    case "token":
      return reply.token;
    case "closed":
      return stop(
        EXIT_AGENT,
        `gh-auth: the org agent is locked; run ${CMD.unlockOrg} ${OUTSIDE}`,
      );
    case "stopped":
      return stop(
        EXIT_AGENT,
        `gh-auth: the org agent is not running; run systemctl --user start gh-org-agent, then ${CMD.unlockOrg} ${OUTSIDE}`,
      );
    default:
      return stop(
        EXIT_AGENT,
        `gh-auth: the org agent did not answer; run systemctl --user restart gh-org-agent, then ${CMD.unlockOrg} ${OUTSIDE}`,
      );
  }
}

type Source = "ghtkn" | "org" | "default";

async function main(): Promise<never> {
  const args = process.argv.slice(2);
  const env = process.env;
  const selfDir = env.GH_AUTH_SELF_DIR ?? "";

  const marker = readMarker();
  if (marker) say(markerLine(marker));

  const realGh = findRealGh(selfDir, env);
  if (realGh === null) {
    stop(
      EXIT_MISSING,
      "gh-auth: the real gh is not on PATH; run: mise install",
    );
  }

  const approvalRaw = env.GH_APPROVED;
  step("unset", "GH_APPROVED");
  step("unset", "GH_AUTH_CALLER");
  step("unset", "GH_AUTH_SELF_DIR");

  const human = isHuman(env);
  // A value from the hook is used up even when the call turns out not to need
  // it, so it cannot be kept for a later call.
  let issued = false;
  let humanAsked = false;
  if (approvalRaw !== undefined && approvalRaw !== "") {
    if (human && approvalRaw === "1") {
      humanAsked = true;
    } else {
      issued = consumeApproval(approvalRaw, env).ok;
      if (!issued && !human) stop(EXIT_APPROVAL, approvalRetryLine(args));
    }
  }

  // A token the caller set is the caller's choice (spec table, last rows).
  if (env.GH_TOKEN || env.GITHUB_TOKEN || env.GH_ENTERPRISE_TOKEN) {
    step("exec", realGh);
    finish();
  }

  const config = readConfig();
  if (!config.ok) {
    stop(
      113,
      `gh-auth: ${config.reason}; the real gh was not run. To bypass the wrapper, run the real gh by its absolute path (mise which gh).`,
    );
  }

  const owner = resolveOwner({
    args,
    env,
    remote: readRemote(),
    companyOrgs: config.config.companyOrgs,
  });
  if (owner.kind === "other-host") {
    step("exec", realGh);
    finish();
  }

  const access = classify(args);
  const approved = issued;
  const needApproval = () => {
    if (human) return;
    stop(EXIT_APPROVAL, approvalRetryLine(args));
  };
  const confirmHuman = (what: string) => {
    if (!askYesNo(`gh-auth: use the broad OAuth token for ${what}?`)) {
      stop(1, "gh-auth: not approved; nothing was run");
    }
  };

  // spec K9: delivery-policy marks only its own `gh pr merge`, after its
  // ledger and check gates. Any process of this user can set the value, so it
  // spares the user a confirmation per merge; it is not proof of the caller.
  const deliveryPolicyMerge =
    env.GH_AUTH_CALLER === "delivery-policy-merge" &&
    args[0] === "pr" &&
    args[1] === "merge";

  let source: Source;
  switch (owner.kind) {
    case "self":
      source = "ghtkn";
      break;
    case "company":
      if (access === "write" && !human && !approved && !deliveryPolicyMerge)
        needApproval();
      source = "org";
      break;
    case "other":
      if (humanAsked) {
        confirmHuman(`${owner.owner} (${access})`);
        source = "org";
      } else source = approved ? "org" : "default";
      break;
    case "undetermined":
      if (humanAsked) {
        confirmHuman(`a call whose owner is not known (${owner.reason})`);
        source = "org";
      } else if (
        access === "read" &&
        owner.cause === "no-target" &&
        owner.remoteIsSelf
      ) {
        // spec K11: in the user's own repository a read that names no target
        // (`gh api user`, a GraphQL query) takes the App token, so the user's
        // own PRs and merges never wait on the org agent.
        source = "ghtkn";
      } else {
        if (access === "write" && !human && !approved) needApproval();
        source = "default";
      }
      break;
  }

  const token = source === "ghtkn" ? ghtknToken(env) : await agentToken(source);
  step("set", "GH_TOKEN", token);
  step("unset", "GITHUB_TOKEN");
  step("exec", realGh);
  finish();
}

try {
  await main();
} catch (error) {
  say(
    `gh-auth: the wrapper failed (${error instanceof Error ? error.message : String(error)}); the real gh was not run. To bypass it, run the real gh by its absolute path (mise which gh).`,
  );
  process.exit(113);
}
