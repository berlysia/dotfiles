import { CMD } from "./lib/commands.ts";
import { readConfig } from "./lib/config.ts";
import { coreLimitIsZero } from "./lib/core-limit.ts";
import { isHuman } from "./lib/human.ts";
import {
  opNotice,
  resolveOpCommand,
  OnePassword,
  opExeRuns,
  sameTokens,
} from "./lib/onepassword.ts";
import { pollDeviceToken, requestDeviceCode } from "./lib/oauth.ts";
import { hostPlatform } from "./lib/platform.ts";
import { chooseSignIn, type SignIn } from "./lib/sign-in.ts";
import { clearMarker, writeMarker } from "./lib/pending-marker.ts";

// Exit codes: 0 stored and read back, 2 config, 4 GitHub sign-in failed,
// 5 not a human, 6 core dumps not disabled, 7 1Password failed (marker left).
const RETRY = CMD.loginOrg;
const ITEM_TITLE = "gh-auth org OAuth (GitHub CLI app)";

function fail(code: number, message: string): never {
  process.stderr.write(`${CMD.loginOrg}: ${message}\n`);
  process.exit(code);
}

if (!isHuman()) fail(5, "refusing: only a human at a terminal signs in");
if (!coreLimitIsZero())
  fail(6, `core dumps are not disabled; run it through ${CMD.loginOrg}`);

const config = readConfig();
if (!config.ok) fail(2, config.reason);
let signIn: SignIn;
try {
  signIn = chooseSignIn(hostPlatform);
} catch (error) {
  fail(2, (error as Error).message);
}
const { vault, orgOauthItem } = config.config.onePassword;
if (vault === "")
  fail(2, "set onePassword.vault in ~/.config/gh-auth/config.json first");

const opChoice = resolveOpCommand(
  process.env,
  opExeRuns,
  undefined,
  undefined,
  signIn,
);
if (!opChoice.ok) fail(7, opChoice.reason);
process.stderr.write(
  `${opNotice(opChoice.value, undefined, undefined, opChoice.why, signIn)}\n`,
);
const op = new OnePassword(opChoice.value, {
  terminalSignIn: signIn === "terminal",
});
const signedIn = op.ensureSignedIn();
if (!signedIn.ok) fail(7, signedIn.reason);

const code = await requestDeviceCode();
if ("error" in code) fail(4, `could not start the device flow: ${code.error}`);
process.stderr.write(
  `Open ${code.verificationUri} and enter the code ${code.userCode}\n`,
);
const result = await pollDeviceToken(code);
if (!result.ok) fail(4, `sign-in failed: ${result.error}`);
const tokens = result.tokens;

// From here the new pair exists at GitHub; until 1Password holds it, say so.
writeMarker(`${CMD.loginOrg} got a new token pair`, RETRY);

let itemId = orgOauthItem;
if (itemId === "") {
  const created = op.createOAuth(vault, ITEM_TITLE, tokens);
  if (!created.ok)
    fail(7, `could not create the 1Password item: ${created.reason}`);
  itemId = created.value;
} else {
  const updated = op.updateOAuth(vault, itemId, tokens);
  if (!updated.ok)
    fail(7, `could not update the 1Password item: ${updated.reason}`);
}

const readBack = op.readOAuth(vault, itemId);
if (!readBack.ok)
  fail(7, `could not read the 1Password item back: ${readBack.reason}`);
if (!sameTokens(readBack.value, tokens))
  fail(7, "the 1Password item does not hold the new token pair");

clearMarker();
process.stderr.write(
  `Stored. Access token expires at ${tokens.accessExpiresAt}.\n`,
);
if (orgOauthItem === "") {
  process.stderr.write(
    `Set onePassword.orgOauthItem to ${itemId} in home/dot_config/gh-auth/config.json and run chezmoi apply.\n`,
  );
}
