import { spawnSync } from "node:child_process";
import { getToken, loadTokens } from "./lib/agent-client.ts";
import { CMD } from "./lib/commands.ts";
import { readConfig } from "./lib/config.ts";
import { coreLimitIsZero } from "./lib/core-limit.ts";
import { isHuman } from "./lib/human.ts";
import { refreshTokens } from "./lib/oauth.ts";
import {
  opNotice,
  resolveOpCommand,
  OnePassword,
  opExeRuns,
  sameTokens,
} from "./lib/onepassword.ts";
import {
  clearMarker,
  markerLine,
  readMarker,
  writeMarker,
} from "./lib/pending-marker.ts";
import {
  formatIsoLocal,
  lifetimeNote,
  readStopTime,
} from "./lib/local-time.ts";
import { checkRuntimeCap } from "./lib/runtime-cap.ts";

// Exit codes:
//   0 the org agent holds the tokens (or already did)
//   2 config unreadable          3 lifetime cap check failed (nothing handed over)
//   4 refresh token rejected (sign in again with ghk login-org)
//   5 not a human                6 a refresh is pending (see the printed line)
//   7 the access token would expire before the agent stops
//   8 core dumps not disabled    10 1Password could not be opened or read
//   11 the new pair could not be stored (marker left)
//   12 GitHub could not be reached for the refresh
//   13 the org agent could not be restarted or did not take the tokens
const UNIT = "gh-org-agent.service";
const RETRY_LOGIN = CMD.loginOrg;
const MINUTE = 60_000;
const PAT_WARN_DAYS = 14;

function fail(code: number, message: string): never {
  process.stderr.write(`${CMD.unlockOrg}: ${message}\n`);
  process.exit(code);
}

function opGuidance(command: string): string {
  return command === "op"
    ? `sign in to the Linux op in this terminal (op signin) and run ${CMD.unlockOrg} again`
    : `approve the 1Password prompt on Windows (op.exe) and run ${CMD.unlockOrg} again`;
}

if (!isHuman())
  fail(5, "refusing: only a human at a terminal unlocks the org token");
if (!coreLimitIsZero())
  fail(8, `core dumps are not disabled; run it through ${CMD.unlockOrg}`);

const config = readConfig();
if (!config.ok) fail(2, config.reason);
const { agentLifetimeMinutes } = config.config;
const { vault, orgOauthItem, defaultPatItem } = config.config.onePassword;
if (vault === "" || orgOauthItem === "" || defaultPatItem === "") {
  fail(
    2,
    "set onePassword.vault, orgOauthItem and defaultPatItem in ~/.config/gh-auth/config.json",
  );
}

const pending = readMarker();
const current = await getToken("org");
if (current.kind === "token") {
  if (pending) process.stderr.write(`${markerLine(pending)}\n`);
  process.exit(0);
}
if (pending) fail(6, markerLine(pending));

const opChoice = resolveOpCommand(process.env, opExeRuns);
if (!opChoice.ok) fail(10, opChoice.reason);
process.stderr.write(`${opNotice(opChoice.value)}\n`);
const op = new OnePassword(opChoice.value);
const signedIn = op.ensureSignedIn();
if (!signedIn.ok) fail(10, `${signedIn.reason}; ${opGuidance(op.command)}`);
const stored = op.readOAuth(vault, orgOauthItem);
if (!stored.ok) fail(10, `${stored.reason}; ${opGuidance(op.command)}`);
const pat = op.readPat(vault, defaultPatItem);
if (!pat.ok) fail(10, `${pat.reason}; ${opGuidance(op.command)}`);

let tokens = stored.value;
const remaining = (iso: string) => Date.parse(iso) - Date.now();

if (remaining(tokens.accessExpiresAt) < (agentLifetimeMinutes + 10) * MINUTE) {
  // The marker comes first: if this process dies anywhere after the refresh
  // request, the next run sees it and does not spend the refresh token again.
  try {
    writeMarker(`${CMD.unlockOrg} refreshed the org token`, RETRY_LOGIN);
  } catch (error) {
    fail(
      11,
      `cannot write the refresh-pending marker (${(error as NodeJS.ErrnoException).code ?? "error"}); not refreshing`,
    );
  }
  const refreshed = await refreshTokens(tokens.refreshToken);
  if (!refreshed.ok) {
    if (refreshed.error === "not_sent") {
      clearMarker();
      fail(
        12,
        `GitHub could not be reached; nothing changed, run ${CMD.unlockOrg} again later`,
      );
    }
    // A definite rejection: the refresh token was not rotated. GitHub answers
    // bad_refresh_token; invalid_grant is the OAuth 2.0 name for the same case.
    if (
      refreshed.error === "bad_refresh_token" ||
      refreshed.error === "invalid_grant"
    ) {
      clearMarker();
      fail(
        4,
        `the refresh token was rejected; sign in again with ${RETRY_LOGIN}`,
      );
    }
    fail(
      12,
      `the refresh may have happened at GitHub (${refreshed.error}); run ${RETRY_LOGIN}`,
    );
  }
  const updated = op.updateOAuth(vault, orgOauthItem, refreshed.tokens);
  if (!updated.ok)
    fail(
      11,
      `could not store the new pair: ${updated.reason}; run ${RETRY_LOGIN}`,
    );
  const readBack = op.readOAuth(vault, orgOauthItem);
  if (!readBack.ok || !sameTokens(readBack.value, refreshed.tokens)) {
    fail(11, `1Password does not hold the new pair; run ${RETRY_LOGIN}`);
  }
  clearMarker();
  tokens = refreshed.tokens;
}

if (remaining(tokens.accessExpiresAt) < agentLifetimeMinutes * MINUTE) {
  fail(
    7,
    `the access token expires at ${tokens.accessExpiresAt}, before the agent would stop; run ${RETRY_LOGIN}`,
  );
}

const restart = spawnSync("systemctl", ["--user", "restart", UNIT], {
  stdio: "inherit",
});
if (restart.status !== 0) fail(13, `could not restart ${UNIT}`);
const show = spawnSync(
  "systemctl",
  ["--user", "show", "-p", "RuntimeMaxUSec", "-p", "NeedDaemonReload", UNIT],
  { encoding: "utf8" },
);
const cap = checkRuntimeCap(show.stdout ?? "", agentLifetimeMinutes);
if (!cap.ok) {
  fail(
    3,
    `${cap.reason}; not handing over the tokens. Recovery: remove drop-ins under ~/.config/systemd/user/${UNIT}.d/ and run 'systemctl --user revert ${UNIT}' then 'chezmoi apply'`,
  );
}

// The restarted agent needs a moment before its socket answers.
const deadline = Date.now() + 5_000;
while ((await getToken("org")).kind !== "closed" && Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 100));
}
const loaded = await loadTokens(
  { token: tokens.accessToken, expiresAt: tokens.accessExpiresAt },
  { token: pat.value.token, expiresAt: pat.value.expiresAt },
);
if (!loaded.ok) fail(13, loaded.reason);

if (remaining(pat.value.expiresAt) <= PAT_WARN_DAYS * 24 * 60 * MINUTE) {
  process.stderr.write(
    `${CMD.unlockOrg}: the default PAT expires at ${formatIsoLocal(pat.value.expiresAt)}; create a new public_repo PAT on GitHub and update its 1Password item\n`,
  );
}
process.stderr.write(
  `${CMD.unlockOrg}: the org agent holds the tokens until it stops ${lifetimeNote(agentLifetimeMinutes, readStopTime(UNIT))}\n`,
);
