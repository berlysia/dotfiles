// OAuth with the GitHub CLI's own OAuth App, for the broad token used on
// company orgs and other private repos. Token values never reach stdout,
// logs, error messages or argv: errors carry only GitHub's error code.

// From cli/cli internal/authflow/flow.go, where the secret is marked "safe to
// be embedded in version control" (an OAuth App secret for a public client).
export const GH_OAUTH_CLIENT_ID = "178c6fc778ccc68e1d6a";
export const GH_OAUTH_CLIENT_SECRET =
  "34ddeff2b558a23d38fba8a6de74f086ede1cc0b"; // gitleaks:allow

// offline_access makes GitHub issue an 8h access token with a refresh token.
export const ORG_SCOPES = [
  "repo",
  "read:org",
  "gist",
  "offline_access",
] as const;

export type OAuthTokens = {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
  refreshExpiresAt: string;
};

export type OAuthResult =
  | { ok: true; tokens: OAuthTokens }
  | { ok: false; error: string };

export type DeviceCode = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  intervalSeconds: number;
  expiresInSeconds: number;
};

// Tests point this at a local server; the default is GitHub.
export function githubBase(env: NodeJS.ProcessEnv = process.env): string {
  return env.GH_AUTH_GITHUB_BASE_URL || "https://github.com";
}

async function postForm(
  url: string,
  form: Record<string, string>,
): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(form).toString(),
    });
    const body: unknown = await res.json();
    return typeof body === "object" && body !== null
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export function tokensFromResponse(
  body: Record<string, unknown>,
  now: Date = new Date(),
): OAuthResult {
  if (typeof body.error === "string") return { ok: false, error: body.error };
  const { access_token, refresh_token, expires_in, refresh_token_expires_in } =
    body;
  if (
    typeof access_token !== "string" ||
    typeof refresh_token !== "string" ||
    typeof expires_in !== "number" ||
    typeof refresh_token_expires_in !== "number"
  ) {
    // Without a refresh token the grant is not the expiring kind we need.
    return { ok: false, error: "not_expiring_token" };
  }
  const at = (seconds: number) =>
    new Date(now.getTime() + seconds * 1000).toISOString();
  return {
    ok: true,
    tokens: {
      accessToken: access_token,
      refreshToken: refresh_token,
      accessExpiresAt: at(expires_in),
      refreshExpiresAt: at(refresh_token_expires_in),
    },
  };
}

export async function requestDeviceCode(
  base: string = githubBase(),
): Promise<DeviceCode | { error: string }> {
  const body = await postForm(`${base}/login/device/code`, {
    client_id: GH_OAUTH_CLIENT_ID,
    scope: ORG_SCOPES.join(" "),
  });
  if (body === null) return { error: "network_error" };
  if (typeof body.error === "string") return { error: body.error };
  const { device_code, user_code, verification_uri, interval, expires_in } =
    body;
  if (
    typeof device_code !== "string" ||
    typeof user_code !== "string" ||
    typeof verification_uri !== "string"
  ) {
    return { error: "malformed_device_code" };
  }
  return {
    deviceCode: device_code,
    userCode: user_code,
    verificationUri: verification_uri,
    intervalSeconds: typeof interval === "number" ? interval : 5,
    expiresInSeconds: typeof expires_in === "number" ? expires_in : 900,
  };
}

export async function pollDeviceToken(
  code: DeviceCode,
  base: string = githubBase(),
  sleep: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<OAuthResult> {
  let interval = code.intervalSeconds * 1000;
  const deadline = Date.now() + code.expiresInSeconds * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    const body = await postForm(`${base}/login/oauth/access_token`, {
      client_id: GH_OAUTH_CLIENT_ID,
      device_code: code.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (body === null) return { ok: false, error: "network_error" };
    if (body.error === "authorization_pending") continue;
    if (body.error === "slow_down") {
      interval += 5000;
      continue;
    }
    return tokensFromResponse(body);
  }
  return { ok: false, error: "expired_token" };
}

// Connection refused or a name that does not resolve means the request never
// reached GitHub, so the refresh token is unchanged. Any other failure
// (timeout, 5xx, a dropped connection) may have rotated it at GitHub.
const NOT_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ConnectionRefused",
]);

function wasNotSent(error: unknown): boolean {
  const codes = [
    (error as { code?: unknown })?.code,
    (error as { cause?: { code?: unknown } })?.cause?.code,
  ];
  return codes.some((c) => typeof c === "string" && NOT_SENT_CODES.has(c));
}

export type RefreshResult =
  | OAuthResult
  | { ok: false; error: "not_sent" | "maybe_rotated" };

export async function refreshTokens(
  refreshToken: string,
  base: string = githubBase(),
  timeoutMs = 30_000,
): Promise<RefreshResult> {
  let res: Response;
  try {
    res = await fetch(`${base}/login/oauth/access_token`, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: GH_OAUTH_CLIENT_ID,
        client_secret: GH_OAUTH_CLIENT_SECRET,
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }).toString(),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ok: false,
      error: wasNotSent(error) ? "not_sent" : "maybe_rotated",
    };
  }
  if (res.status >= 500) return { ok: false, error: "maybe_rotated" };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { ok: false, error: "maybe_rotated" };
  }
  if (typeof body !== "object" || body === null) {
    return { ok: false, error: "maybe_rotated" };
  }
  return tokensFromResponse(body as Record<string, unknown>);
}
