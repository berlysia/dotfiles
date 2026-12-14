import { getToken, loadToken } from "./lib/agent-client.ts";
import { CMD } from "./lib/commands.ts";
import { readConfig } from "./lib/config.ts";
import { coreLimitIsZero } from "./lib/core-limit.ts";
import { isHuman } from "./lib/human.ts";
import { refreshTokens } from "./lib/oauth.ts";
import {
  opNotice,
  opSignInHint,
  resolveOpCommand,
  OnePassword,
  opExeRuns,
  sameTokens,
  type OpCommand,
} from "./lib/onepassword.ts";
import {
  clearMarker,
  markerLine,
  readMarker,
  writeMarker,
} from "./lib/pending-marker.ts";
import { lifetimeNote, readStopTime } from "./lib/local-time.ts";
import { readRuntimeCap, runtimeCapHint } from "./lib/runtime-cap.ts";
import { hostPlatform, restartAgent } from "./lib/platform.ts";
import { chooseSignIn, type SignIn } from "./lib/sign-in.ts";

// Exit codes:
//   0 the org agent was restarted and holds the tokens
//   2 config unreadable          3 lifetime cap check failed (nothing handed over)
//   4 refresh token rejected (sign in again with keys gh login-org)
//   5 not a human                6 a refresh is pending (see the printed line)
//   7 the access token would expire before the agent stops
//   8 core dumps not disabled    10 1Password could not be opened or read
//   11 the new pair could not be stored (marker left)
//   12 GitHub could not be reached for the refresh
//   13 the org agent could not be restarted or did not take the tokens
const RETRY_LOGIN = CMD.loginOrg;
const MINUTE = 60_000;

function fail(code: number, message: string): never {
  process.stderr.write(`${CMD.unlockOrg}: ${message}\n`);
  process.exit(code);
}

function opGuidance(command: OpCommand, platform: NodeJS.Platform): string {
  return `${opSignInHint(command, platform)} and run ${CMD.unlockOrg} again`;
}

export async function main(
  platform: NodeJS.Platform = hostPlatform,
): Promise<void> {
  if (!isHuman())
    fail(5, "refusing: only a human at a terminal unlocks the org token");
  if (!coreLimitIsZero())
    fail(8, `core dumps are not disabled; run it through ${CMD.unlockOrg}`);

  const config = readConfig();
  if (!config.ok) fail(2, config.reason);
  let signIn: SignIn;
  try {
    signIn = chooseSignIn(platform);
  } catch (error) {
    fail(2, (error as Error).message);
  }
  const { agentLifetimeMinutes } = config.config;
  const { vault, orgOauthItem } = config.config.onePassword;
  if (vault === "" || orgOauthItem === "") {
    fail(
      2,
      "set onePassword.vault and orgOauthItem in ~/.config/gh-auth/config.json",
    );
  }

  // Why not stop when the agent already holds the tokens: its lifetime counts
  // from its start, so only a restart renews it. A failure before that
  // restart leaves an open agent running.
  const pending = readMarker();
  if (pending) fail(6, markerLine(pending));

  const opChoice = resolveOpCommand(
    process.env,
    opExeRuns,
    undefined,
    undefined,
    signIn,
  );
  if (!opChoice.ok) fail(10, opChoice.reason);
  process.stderr.write(
    `${opNotice(opChoice.value, platform, undefined, opChoice.why, signIn)}\n`,
  );
  const op = new OnePassword(opChoice.value, {
    terminalSignIn: signIn === "terminal",
  });
  const signedIn = op.ensureSignedIn();
  if (!signedIn.ok)
    fail(10, `${signedIn.reason}; ${opGuidance(op.command, platform)}`);
  const stored = op.readOAuth(vault, orgOauthItem);
  if (!stored.ok)
    fail(10, `${stored.reason}; ${opGuidance(op.command, platform)}`);

  let tokens = stored.value;
  const remaining = (iso: string) => Date.parse(iso) - Date.now();

  if (
    remaining(tokens.accessExpiresAt) <
    (agentLifetimeMinutes + 10) * MINUTE
  ) {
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

  const restart = restartAgent("org", { platform });
  if (!restart.ok) fail(13, restart.reason);
  const cap = readRuntimeCap("org", agentLifetimeMinutes, { platform });
  if (!cap.ok) {
    fail(
      3,
      `${cap.reason}; not handing over the tokens${platform === "darwin" ? "" : `. Recovery: ${runtimeCapHint("org", { platform })}`}`,
    );
  }

  // The restarted agent needs a moment before its socket answers.
  const deadline = Date.now() + 5_000;
  while ((await getToken("org")).kind !== "closed" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  const loaded = await loadToken("org", {
    token: tokens.accessToken,
    expiresAt: tokens.accessExpiresAt,
  });
  if (!loaded.ok) fail(13, loaded.reason);

  process.stderr.write(
    `${CMD.unlockOrg}: the org agent holds the tokens until it stops ${lifetimeNote(agentLifetimeMinutes, readStopTime("org", { platform }))}\n`,
  );
}

if (import.meta.main) await main();
