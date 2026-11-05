import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import {
  GH_OAUTH_CLIENT_SECRET,
  ORG_SCOPES,
  pollDeviceToken,
  refreshTokens,
  requestDeviceCode,
  tokensFromResponse,
} from "../home/dot_local/share/gh-auth/lib/oauth.ts";

const ACCESS = "gho_fake_access_value";
const REFRESH = "ghr_fake_refresh_value";
const grant = {
  access_token: ACCESS,
  refresh_token: REFRESH,
  expires_in: 28800,
  refresh_token_expires_in: 15638400,
  token_type: "bearer",
  scope: "repo,read:org,gist",
};

async function withServer(
  handler: (path: string, form: URLSearchParams) => unknown,
  body: (base: string, seen: URLSearchParams[]) => Promise<void>,
) {
  const seen: URLSearchParams[] = [];
  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      const form = new URLSearchParams(data);
      seen.push(form);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(handler(req.url ?? "", form)));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    await body(`http://127.0.0.1:${port}`, seen);
  } finally {
    server.close();
  }
}

const noSleep = async () => {};

test("the device flow asks for the org scopes and returns an expiring pair", async () => {
  let polls = 0;
  await withServer(
    (path) => {
      if (path === "/login/device/code") {
        return {
          device_code: "dc",
          user_code: "ABCD-EFGH",
          verification_uri: "https://github.com/login/device",
          interval: 0,
          expires_in: 60,
        };
      }
      polls += 1;
      return polls === 1 ? { error: "authorization_pending" } : grant;
    },
    async (base, seen) => {
      const code = await requestDeviceCode(base);
      assert.ok(!("error" in code));
      assert.equal(seen[0]?.get("scope"), ORG_SCOPES.join(" "));
      assert.ok(seen[0]?.get("scope")?.includes("offline_access"));
      const result = await pollDeviceToken(code, base, noSleep);
      assert.ok(result.ok);
      assert.equal(result.tokens.refreshToken, REFRESH);
      // The device flow is a public-client flow: no secret is sent.
      assert.ok(seen.every((f) => !f.has("client_secret")));
    },
  );
});

test("refresh reports invalid_grant by its code, without the token", async () => {
  await withServer(
    () => ({ error: "invalid_grant", error_description: "bad" }),
    async (base, seen) => {
      const result = await refreshTokens(REFRESH, base);
      assert.deepEqual(result, { ok: false, error: "invalid_grant" });
      assert.equal(seen[0]?.get("grant_type"), "refresh_token");
      assert.equal(seen[0]?.get("client_secret"), GH_OAUTH_CLIENT_SECRET);
    },
  );
});

test("a grant without a refresh token is refused", () => {
  const { refresh_token: _, ...noRefresh } = grant;
  const result = tokensFromResponse(noRefresh);
  assert.deepEqual(result, { ok: false, error: "not_expiring_token" });
  assert.ok(!JSON.stringify(result).includes(ACCESS));
});

test("expiry times are absolute", () => {
  const now = new Date("2026-11-05T00:00:00Z");
  const result = tokensFromResponse(grant, now);
  assert.ok(result.ok);
  assert.equal(result.tokens.accessExpiresAt, "2026-11-05T08:00:00.000Z");
});

test("a refused connection is not_sent; a 5xx is maybe_rotated", async () => {
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port: p } = probe.address() as AddressInfo;
      probe.close(() => resolve(p));
    });
  });
  const refused = await refreshTokens(REFRESH, `http://127.0.0.1:${port}`);
  assert.deepEqual(refused, { ok: false, error: "not_sent" });
  const server = http.createServer((_req, res) => {
    res.statusCode = 502;
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { port: p } = server.address() as AddressInfo;
    const result = await refreshTokens(REFRESH, `http://127.0.0.1:${p}`);
    assert.deepEqual(result, { ok: false, error: "maybe_rotated" });
  } finally {
    server.close();
  }
});
