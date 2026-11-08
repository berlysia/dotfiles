import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fetchAntigravityUsage } from "../home/dot_local/share/ai-usage/providers/antigravity.ts";
import { normalizeCurrent } from "../home/dot_local/share/ai-usage/current.ts";
import { HistoryStore } from "../home/dot_local/share/ai-usage/history.ts";
import {
  cachedCurrent,
  errorCode,
  runHistoryCommand,
} from "../home/dot_local/share/ai-usage/history-command.ts";
import { formatHuman } from "../home/dot_local/share/ai-usage/human.ts";
import { summarizeAntigravity } from "../home/dot_local/share/ai-usage/summary.ts";

const main = new URL(
  "../home/dot_local/share/ai-usage/main.ts",
  import.meta.url,
).pathname;
const opts = { timeoutMs: 400, verbose: false, details: false };
const expiryAfter = (milliseconds) =>
  new Date(Date.now() + milliseconds).toISOString();
const standardGroups = [
  {
    displayName: "Claude and GPT models",
    buckets: [
      {
        bucketId: "five-hour",
        window: "5h",
        remainingFraction: 0.25,
        resetTime: "2026-11-09T13:04:00.000Z",
      },
      {
        bucketId: "weekly",
        window: "weekly",
        remainingFraction: 0.9,
        resetTime: "2026-11-16T13:04:00.000Z",
      },
    ],
  },
];
const standardModels = {
  "gem\u001bini\u0085": {
    displayName: "Gemi\nni\u007f",
    modelProvider: "MODEL_PROVIDER_GOOGLE",
    quotaInfo: { remainingFraction: 0.25, resetTime: "2026-11-09T13:04:00Z" },
  },
  "gemini-flash": {
    displayName: "Gemini Flash",
    modelProvider: "MODEL_PROVIDER_GOOGLE",
    quotaInfo: { remainingFraction: 0.3 },
  },
  anthropic: {
    displayName: "Claude Sonnet",
    modelProvider: "MODEL_PROVIDER_ANTHROPIC",
    quotaInfo: { remainingFraction: 0 },
  },
  internal: {},
};

function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "antigravity-test-")));
  const previous = {
    HOME: process.env.HOME,
    AI_USAGE_DB: process.env.AI_USAGE_DB,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  };
  process.env.HOME = root;
  process.env.AI_USAGE_DB = join(root, "state", "usage.db");
  process.env.XDG_STATE_HOME = join(root, "xdg-state");
  const authFile = join(
    root,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token",
  );
  const markerFile = join(
    dirname(process.env.AI_USAGE_DB),
    "antigravity-rejected-token",
  );
  const saveCredential = (expiry, accessToken = "access-secret") => {
    mkdirSync(dirname(authFile), { recursive: true });
    const token = {
      access_token: accessToken,
      refresh_token: "refresh-secret",
      ...(expiry === undefined ? {} : { expiry }),
    };
    writeFileSync(
      authFile,
      JSON.stringify({ token, id_token_email: "email-secret" }),
      { mode: 0o600 },
    );
  };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    authFile,
    dbPath: process.env.AI_USAGE_DB,
    markerFile,
    saveCredential,
  };
}

function sendJson(response, body, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function startStub(t, handler) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const record = {
        url: request.url ?? "",
        method: request.method ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(record);
      Promise.resolve(handler(record, response)).catch(() =>
        response.destroy(),
      );
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
  });
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    server,
  };
}

function defaultReply(
  record,
  response,
  groups = standardGroups,
  models = standardModels,
) {
  sendJson(
    response,
    record.url.endsWith("retrieveUserQuotaSummary") ? { groups } : { models },
  );
}

function fetchUsage(box, stub, options = {}) {
  const requestOpts = {
    ...opts,
    ...(options.timeoutMs === undefined
      ? {}
      : { timeoutMs: options.timeoutMs }),
    ...(options.authFile === undefined
      ? { authFile: box.authFile }
      : { authFile: options.authFile }),
  };
  const now = options.now ?? Date.now;
  return fetchAntigravityUsage(
    requestOpts,
    stub.baseUrl,
    now,
    options.markerFile,
  );
}

function localTime(timestamp) {
  const date = new Date(timestamp);
  const two = (value) => String(value).padStart(2, "0");
  return `${two(date.getMonth() + 1)}/${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

function runMain(box, args, extraEnv = {}) {
  const env = {
    HOME: box.root,
    AI_USAGE_DB: box.dbPath,
    XDG_STATE_HOME: join(box.root, "xdg-state"),
    PATH: box.root,
    CLAUDE_ACCESS_TOKEN: "",
    ...extraEnv,
  };
  return spawnSync(process.execPath, [main, ...args], {
    encoding: "utf8",
    timeout: 10_000,
    env,
  });
}

function insertObservations(box, rows) {
  const store = new HistoryStore(box.dbPath);
  try {
    store.insert(rows);
  } finally {
    store.close();
  }
}

async function captureCommand(fn) {
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  const originalExitCode = process.exitCode;
  let stdout = "";
  let stderr = "";
  // node --test reports test events as Buffers on the child's stdout; pass
  // those through so only the command's own text output is captured.
  process.stdout.write = (chunk, ...rest) => {
    if (typeof chunk !== "string")
      return originalOut.call(process.stdout, chunk, ...rest);
    stdout += chunk;
    return true;
  };
  process.stderr.write = (chunk) => {
    stderr += String(chunk);
    return true;
  };
  process.exitCode = 0;
  try {
    await fn();
    return { stdout, stderr, exitCode: process.exitCode ?? 0 };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
    process.exitCode = originalExitCode;
  }
}

test("payload filters models, sanitizes API text and sends the fixed request shape", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const stub = await startStub(t, (record, response) =>
    defaultReply(record, response),
  );
  const data = await fetchUsage(box, stub);
  assert.deepEqual(data.groups, [
    {
      displayName: "Claude and GPT models",
      buckets: [
        {
          bucketId: "five-hour",
          window: "5h",
          remainingFraction: 0.25,
          resetTime: "2026-11-09T13:04:00.000Z",
        },
        {
          bucketId: "weekly",
          window: "weekly",
          remainingFraction: 0.9,
          resetTime: "2026-11-16T13:04:00.000Z",
        },
      ],
    },
  ]);
  assert.equal(data.models.length, 3);
  assert.equal(data.models[0].id, "gemini");
  assert.equal(data.models[0].displayName, "Gemini");
  assert.equal(data.models[1].id, "gemini-flash");
  assert.equal(data.models[2].id, "anthropic");
  assert.deepEqual(Object.keys(data.models[0]), [
    "id",
    "displayName",
    "modelProvider",
    "remainingFraction",
    "resetTime",
  ]);
  assert.equal(stub.requests.length, 2);
  for (const request of stub.requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.body, "{}");
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers["user-agent"], "antigravity");
    assert.equal(request.headers.authorization, "Bearer access-secret");
  }
  assert.equal(JSON.stringify(data).includes("access-secret"), false);
  assert.equal(JSON.stringify(data).includes("refresh-secret"), false);
  assert.equal(JSON.stringify(data).includes("email-secret"), false);
  assert.equal(
    [...JSON.stringify(data)].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 31 || (code >= 127 && code <= 159);
    }),
    false,
  );
});

test("expiry at one hour ago or within the 60-second margin is stale without requests", async (t) => {
  const box = sandbox(t);
  const stub = await startStub(t, (record, response) =>
    defaultReply(record, response),
  );
  const now = 1_800_000_000_000;
  for (const milliseconds of [-3_600_000, 30_000]) {
    const expiry = new Date(now + milliseconds).toISOString();
    box.saveCredential(expiry);
    const data = await fetchUsage(box, stub, { now: () => now });
    assert.equal(
      data.stale,
      `Antigravity credential expired at ${expiry}; run agy to refresh`,
    );
    assert.equal(data.groups, undefined);
  }
  assert.equal(stub.requests.length, 0);
});

test("a credential without expiry is used, and malformed or missing credentials fail safely", async (t) => {
  const box = sandbox(t);
  const stub = await startStub(t, (record, response) =>
    defaultReply(record, response),
  );
  box.saveCredential(undefined);
  await fetchUsage(box, stub);
  assert.equal(stub.requests.length, 2);

  const invalidCredentials = [
    () => rmSync(box.authFile, { force: true }),
    () => writeFileSync(box.authFile, "{"),
    () =>
      writeFileSync(
        box.authFile,
        JSON.stringify({ token: { access_token: 42 } }),
      ),
  ];
  for (const invalidate of invalidCredentials) {
    invalidate();
    await assert.rejects(fetchUsage(box, stub), (error) => {
      assert.ok(error.message.includes(box.authFile));
      assert.match(error.message, /credential/i);
      assert.equal(errorCode(error), "authentication");
      return true;
    });
  }
  assert.equal(stub.requests.length, 2);
});

test("quota 401 writes a private hash marker and blocks the same token until it changes", async (t) => {
  const box = sandbox(t);
  const token = "access-secret";
  box.saveCredential(expiryAfter(3_600_000), token);
  const stub = await startStub(t, (record, response) => {
    if (record.url.endsWith("retrieveUserQuotaSummary"))
      sendJson(response, { error: { status: "UNAUTHENTICATED" } }, 401);
    else defaultReply(record, response);
  });
  await assert.rejects(fetchUsage(box, stub), (error) => {
    assert.match(error.message, /HTTP 401/);
    assert.equal(errorCode(error), "authentication");
    return true;
  });
  assert.equal(
    stub.requests.filter((request) =>
      request.url.endsWith("retrieveUserQuotaSummary"),
    ).length,
    1,
  );
  assert.equal(existsSync(box.markerFile), true);
  const hash = createHash("sha256").update(token).digest("hex");
  assert.equal(readFileSync(box.markerFile, "utf8"), `${hash}\n`);
  assert.equal(readFileSync(box.markerFile, "utf8").includes(token), false);
  assert.equal(statSync(box.markerFile).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(box.markerFile)).mode & 0o777, 0o700);

  const requestCount = stub.requests.length;
  const blocked = await fetchUsage(box, stub);
  assert.equal(
    blocked.stale,
    `Antigravity credential rejected earlier (marker: ${box.markerFile}); run agy to sign in again`,
  );
  assert.equal(stub.requests.length, requestCount);

  box.saveCredential(expiryAfter(3_600_000), "changed-access-secret");
  const successStub = await startStub(t, (record, response) =>
    defaultReply(record, response),
  );
  const result = await fetchUsage(box, successStub);
  assert.equal(result.groups.length, 1);
  assert.equal(successStub.requests.length, 2);
});

test("models-only 401 is partial and does not block the next fetch", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const stub = await startStub(t, (record, response) => {
    if (record.url.endsWith("fetchAvailableModels"))
      sendJson(response, { error: { status: "UNAUTHENTICATED" } }, 401);
    else sendJson(response, { groups: standardGroups });
  });
  const first = await fetchUsage(box, stub);
  assert.deepEqual(first.groups.length, 1);
  assert.equal(first.models, null);
  assert.match(first.modelsError, /HTTP 401/);
  assert.equal(existsSync(box.markerFile), false);
  const second = await fetchUsage(box, stub);
  assert.equal(second.models, null);
  assert.equal(stub.requests.length, 4);
});

test("an unwritable marker never replaces the quota 401 failure", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const blocker = join(box.root, "marker-parent-is-a-file");
  writeFileSync(blocker, "untouched");
  const markerFile = join(blocker, "antigravity-rejected-token");
  const stub = await startStub(t, (record, response) => {
    if (record.url.endsWith("retrieveUserQuotaSummary"))
      sendJson(response, { error: { status: "UNAUTHENTICATED" } }, 401);
    else defaultReply(record, response);
  });
  for (let call = 1; call <= 2; call++) {
    await assert.rejects(
      fetchUsage(box, stub, { markerFile }),
      /Antigravity quota failed \(HTTP 401 UNAUTHENTICATED\)/,
    );
    assert.equal(stub.requests.length, call * 2);
  }
  assert.equal(readFileSync(blocker, "utf8"), "untouched");
});

test("garbage and directory markers are treated as absent", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const stub = await startStub(t, (record, response) =>
    defaultReply(record, response),
  );
  mkdirSync(dirname(box.markerFile), { recursive: true });
  writeFileSync(box.markerFile, "garbage");
  assert.equal((await fetchUsage(box, stub)).groups.length, 1);
  rmSync(box.markerFile);
  mkdirSync(box.markerFile);
  assert.equal((await fetchUsage(box, stub)).groups.length, 1);
  assert.equal(stub.requests.length, 4);
});

test("a symlink marker cannot overwrite its target after quota 401", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const target = join(box.root, "marker-target");
  writeFileSync(target, "leave this file unchanged");
  mkdirSync(dirname(box.markerFile), { recursive: true });
  symlinkSync(target, box.markerFile);
  const stub = await startStub(t, (record, response) => {
    if (record.url.endsWith("retrieveUserQuotaSummary"))
      sendJson(response, { error: { status: "UNAUTHENTICATED" } }, 401);
    else defaultReply(record, response);
  });
  await assert.rejects(fetchUsage(box, stub), /HTTP 401/);
  assert.equal(readFileSync(target, "utf8"), "leave this file unchanged");
  assert.equal(lstatSync(box.markerFile).isSymbolicLink(), true);
});

test("API error status is allow-listed and free-form error text stays private", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const fakeStatus = "ACCESS_TOKEN_SECRET";
  const secretBody = {
    error: {
      status: fakeStatus,
      message: "access-secret refresh-secret email-secret unauthorized boom",
    },
    access_token: "access-secret",
    refresh_token: "refresh-secret",
    id_token_email: "email-secret",
  };
  const stub = await startStub(t, (record, response) => {
    if (record.url.endsWith("retrieveUserQuotaSummary"))
      sendJson(
        response,
        { error: { status: "INTERNAL", message: "unauthorized boom" } },
        500,
      );
    else defaultReply(record, response);
  });
  await assert.rejects(fetchUsage(box, stub), (error) => {
    assert.equal(error.message, "Antigravity quota failed (HTTP 500 INTERNAL)");
    assert.equal(error.message.includes("boom"), false);
    assert.equal(error.message.includes("INTERNAL"), true);
    assert.equal(errorCode(error), "fetch_failed");
    return true;
  });

  const secretStub = await startStub(t, (record, response) => {
    sendJson(response, secretBody, 403);
  });
  await assert.rejects(fetchUsage(box, secretStub), (error) => {
    for (const secret of [
      "access-secret",
      "refresh-secret",
      "email-secret",
      fakeStatus,
      "unauthorized boom",
    ])
      assert.equal(error.message.includes(secret), false);
    assert.equal(error.message, "Antigravity quota failed (HTTP 403)");
    assert.equal(errorCode(error), "authentication");
    return true;
  });

  const modelsSecretStub = await startStub(t, (record, response) => {
    if (record.url.endsWith("fetchAvailableModels"))
      sendJson(response, secretBody, 403);
    else sendJson(response, { groups: standardGroups });
  });
  const partial = await fetchUsage(box, modelsSecretStub);
  for (const secret of [
    "access-secret",
    "refresh-secret",
    "email-secret",
    fakeStatus,
  ])
    assert.equal(partial.modelsError.includes(secret), false);
  assert.equal(partial.models, null);
});

test("redirects are rejected without contacting the redirect target", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const target = await startStub(t, (record, response) =>
    defaultReply(record, response),
  );
  const source = await startStub(t, (record, response) => {
    if (record.url.endsWith("retrieveUserQuotaSummary")) {
      response.writeHead(302, { location: `${target.baseUrl}/redirected` });
      response.end();
    } else defaultReply(record, response);
  });
  await assert.rejects(fetchUsage(box, source), /quota failed: network error/);
  assert.equal(target.requests.length, 0);
});

test("quota timeouts fail with a fixed timeout message", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const stub = await startStub(t, (record, response) => {
    if (!record.url.endsWith("retrieveUserQuotaSummary"))
      defaultReply(record, response);
  });
  await assert.rejects(fetchUsage(box, stub, { timeoutMs: 100 }), (error) => {
    assert.equal(error.message, "Antigravity quota failed: timeout");
    assert.equal(errorCode(error), "timeout");
    return true;
  });
});

test("models failures preserve quota for HTTP, JSON, timeout and connection-reset errors", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const failures = [
    (record, response) => sendJson(response, {}, 500),
    (_record, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{");
    },
    (_record, _response) => {},
    (_record, response) => response.destroy(),
  ];
  for (const failModels of failures) {
    const stub = await startStub(t, (record, response) => {
      if (record.url.endsWith("fetchAvailableModels"))
        failModels(record, response);
      else sendJson(response, { groups: standardGroups });
    });
    const result = await fetchUsage(box, stub, { timeoutMs: 100 });
    assert.equal(result.groups.length, 1);
    assert.equal(result.models, null);
    assert.match(result.modelsError, /^Antigravity models failed/);
  }
  const closed = await startStub(t, () => {});
  const address = closed.server.address();
  assert.ok(address && typeof address === "object");
  closed.server.closeAllConnections();
  await new Promise((resolve) => closed.server.close(() => resolve()));
  let upstreamRefused = false;
  const closedUpstream = await startStub(t, async (record, response) => {
    if (!record.url.endsWith("fetchAvailableModels")) {
      sendJson(response, { groups: standardGroups });
      return;
    }
    try {
      await fetch(`${closed.baseUrl}/closed-port`);
      sendJson(response, { models: standardModels });
    } catch (error) {
      upstreamRefused =
        error instanceof TypeError && error.cause?.code === "ECONNREFUSED";
      response.destroy();
    }
  });
  const partial = await fetchUsage(box, closedUpstream);
  assert.equal(partial.groups.length, 1);
  assert.equal(partial.models, null);
  assert.match(
    partial.modelsError,
    /^Antigravity models failed: network error$/,
  );
  assert.equal(upstreamRefused, true);

  await assert.rejects(
    fetchAntigravityUsage(
      { ...opts, authFile: box.authFile },
      closed.baseUrl,
      Date.now,
      box.markerFile,
    ),
    /Antigravity quota failed: network error/,
  );
});

test("malformed quota nesting fails only Antigravity; malformed models are skipped", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const malformedQuota = await startStub(t, (record, response) => {
    if (record.url.endsWith("retrieveUserQuotaSummary"))
      sendJson(response, { groups: [{ buckets: {} }] });
    else defaultReply(record, response);
  });
  await assert.rejects(
    fetchUsage(box, malformedQuota),
    /Antigravity quota failed \(HTTP 200\): unexpected response/,
  );
  const text = formatHuman([
    {
      provider: "antigravity",
      ok: false,
      error: "Antigravity quota failed (HTTP 200): unexpected response",
    },
    {
      provider: "codex",
      ok: true,
      data: {},
      summary: {
        fiveHour: null,
        weekly: { usedPercent: 10, resetsAt: null },
        exhausted: false,
      },
    },
  ]);
  assert.match(text, /Antigravity.*failed: Antigravity quota failed/);
  assert.match(text, /Codex.*week 10%/);

  const malformedModels = await startStub(t, (record, response) => {
    if (record.url.endsWith("fetchAvailableModels"))
      sendJson(response, {
        models: {
          good: {
            displayName: "Gemini",
            modelProvider: "MODEL_PROVIDER_GOOGLE",
            quotaInfo: { remainingFraction: 0.3 },
          },
          badModel: null,
          badQuota: {
            displayName: "Invalid model",
            modelProvider: "MODEL_PROVIDER_GOOGLE",
            quotaInfo: "invalid",
          },
          badFraction: {
            displayName: "Invalid fraction",
            modelProvider: "MODEL_PROVIDER_GOOGLE",
            quotaInfo: { remainingFraction: "x" },
          },
        },
      });
    else sendJson(response, { groups: standardGroups });
  });
  const result = await fetchUsage(box, malformedModels);
  assert.equal(result.models.length, 1);
  assert.equal(result.models[0].id, "good");
  assert.equal(result.groups.length, 1);
});

test("readable payload strings are stripped and capped at 80 characters", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const stub = await startStub(t, (record, response) => {
    if (record.url.endsWith("retrieveUserQuotaSummary"))
      sendJson(response, {
        groups: [
          {
            displayName: `Group\u001b${"g".repeat(100)}`,
            buckets: [],
          },
        ],
      });
    else
      sendJson(response, {
        models: {
          [`id\n${"i".repeat(100)}`]: {
            displayName: `Name\u0085${"n".repeat(100)}`,
            modelProvider: "MODEL_PROVIDER_GOOGLE",
            quotaInfo: { remainingFraction: 0.5 },
          },
        },
      });
  });
  const data = await fetchUsage(box, stub);
  assert.equal(data.groups[0].displayName.length, 80);
  assert.equal(data.groups[0].displayName.startsWith("Groupg"), true);
  assert.equal(data.models[0].id.length, 80);
  assert.equal(data.models[0].id.startsWith("id"), true);
  assert.equal(data.models[0].displayName.length, 80);
  assert.equal(data.models[0].displayName.startsWith("Namen"), true);
});

test("current and summary select shared maxima but ignore invalid unknown windows", async (t) => {
  const box = sandbox(t);
  const store = new HistoryStore(box.dbPath);
  t.after(() => store.close());
  const now = 1_800_000_000_000;
  const single = {
    groups: [
      {
        buckets: [
          { window: "5h", remainingFraction: 0.25 },
          { window: "weekly", remainingFraction: 0.9 },
        ],
      },
    ],
  };
  const firstResult = await cachedCurrent(store, ["antigravity"], opts, {
    clock: () => now,
    fetchers: { antigravity: async () => single },
  });
  assert.equal(
    firstResult.providers.antigravity.windows.find(
      (row) => row.id === "five_hour",
    ).usedPercent,
    75,
  );
  assert.ok(
    Math.abs(
      firstResult.providers.antigravity.windows.find(
        (row) => row.id === "seven_day",
      ).usedPercent - 10,
    ) < 1e-9,
  );
  assert.equal(
    store.response(["antigravity"], now, now).observations.length,
    2,
  );

  const groups = [
    {
      buckets: [
        { window: "5h", remainingFraction: 0.1 },
        { window: "weekly", remainingFraction: 0.9 },
      ],
    },
    { buckets: [{ window: "5h", remainingFraction: 0.8 }] },
  ];
  const pairNow = now + 1000;
  for (const ordered of [groups, [...groups].reverse()]) {
    const result = await cachedCurrent(store, ["antigravity"], opts, {
      clock: () => pairNow,
      ttlMs: 0,
      fetchers: { antigravity: async () => ({ groups: ordered }) },
    });
    assert.equal(result.providers.antigravity.windows.length, 2);
    assert.equal(
      result.providers.antigravity.windows.find((row) => row.id === "five_hour")
        .usedPercent,
      90,
    );
  }
  const observations = store
    .response(["antigravity"], pairNow, pairNow)
    .observations.filter((row) => row.sampledAt === pairNow);
  assert.equal(observations.length, 2);
  assert.equal(observations.filter((row) => row.id === "five_hour").length, 1);
  assert.equal(
    observations.find((row) => row.id === "five_hour").usedPercent,
    90,
  );

  const invalidUnknown = normalizeCurrent(
    "antigravity",
    { groups: [{ buckets: [{ window: "daily", remainingFraction: "x" }] }] },
    now,
  );
  assert.equal(invalidUnknown.reason, "no_windows");
  assert.doesNotThrow(() =>
    summarizeAntigravity({
      groups: [{ buckets: [{ window: "daily", remainingFraction: "x" }] }],
    }),
  );
});

test("--help lists antigravity, and a missing --auth-file fails without API access", (t) => {
  const box = sandbox(t);
  const help = runMain(box, ["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /antigravity/);
  const missing = join(box.root, "missing-credential");
  const result = runMain(box, [
    "antigravity",
    "--json",
    "--auth-file",
    missing,
  ]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ai-usage: antigravity:/);
  assert.ok(result.stderr.includes(missing));
  assert.equal(result.stdout, "");
});

test("stale human lines append the latest observations from only the last seven days", (t) => {
  const box = sandbox(t);
  const now = Date.now();
  const sampledAtFiveHour = now - 5_000;
  const sampledAtWeekly = now - 1_000;
  const fiveHourReset = now - 20_000;
  const weeklyReset = now - 10_000;
  insertObservations(box, [
    {
      provider: "antigravity",
      id: "five_hour",
      durationMs: 5 * 60 * 60_000,
      sampledAt: sampledAtFiveHour,
      usedPercent: 12,
      resetsAt: fiveHourReset,
      estimated: false,
    },
    {
      provider: "antigravity",
      id: "seven_day",
      durationMs: 7 * 86_400_000,
      sampledAt: sampledAtWeekly,
      usedPercent: 30,
      resetsAt: weeklyReset,
      estimated: false,
    },
  ]);
  box.saveCredential(expiryAfter(-3_600_000));
  const result = runMain(box, ["antigravity"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /stale: Antigravity credential expired/);
  assert.match(
    result.stdout,
    new RegExp(
      `last ${localTime(sampledAtWeekly)}: 5h 12% \\(${localTime(fiveHourReset)}\\)  week 30% \\(${localTime(weeklyReset)}\\)`,
    ),
  );

  const emptyBox = sandbox(t);
  emptyBox.saveCredential(expiryAfter(-3_600_000));
  const noObservations = runMain(emptyBox, ["antigravity"]);
  assert.equal(noObservations.status, 0);
  assert.match(noObservations.stdout, /stale: Antigravity credential expired/);
  assert.doesNotMatch(noObservations.stdout, /; last /);

  const oldBox = sandbox(t);
  const oldAt = Date.now() - 8 * 86_400_000;
  insertObservations(oldBox, [
    {
      provider: "antigravity",
      id: "five_hour",
      durationMs: 5 * 60 * 60_000,
      sampledAt: oldAt,
      usedPercent: 12,
      resetsAt: oldAt + 1000,
      estimated: false,
    },
  ]);
  oldBox.saveCredential(expiryAfter(-3_600_000));
  const tooOld = runMain(oldBox, ["antigravity"]);
  assert.equal(tooOld.status, 0);
  assert.doesNotMatch(tooOld.stdout, /; last /);
});

test("--auth-file, --json and DB errors keep stale lines free of history", (t) => {
  const box = sandbox(t);
  const now = Date.now();
  insertObservations(box, [
    {
      provider: "antigravity",
      id: "five_hour",
      durationMs: 5 * 60 * 60_000,
      sampledAt: now - 1000,
      usedPercent: 12,
      resetsAt: now + 60_000,
      estimated: false,
    },
  ]);
  box.saveCredential(expiryAfter(-3_600_000));
  const authFile = runMain(box, ["antigravity", "--auth-file", box.authFile]);
  assert.equal(authFile.status, 0);
  assert.match(authFile.stdout, /stale: Antigravity credential expired/);
  assert.doesNotMatch(authFile.stdout, /; last /);

  const json = runMain(box, ["antigravity", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  assert.match(JSON.parse(json.stdout).stale, /credential expired/);
  assert.doesNotMatch(json.stdout, /; last /);

  const summary = runMain(box, ["antigravity", "--summary"]);
  assert.equal(summary.status, 0, summary.stderr);
  const entry = JSON.parse(summary.stdout).providers.antigravity;
  assert.equal(entry.ok, true);
  assert.equal(entry.fiveHour, null);
  assert.equal(entry.weekly, null);

  const invalidDatabasePath = join(box.root, "database-is-a-directory");
  mkdirSync(invalidDatabasePath);
  const dbError = runMain(box, ["antigravity", "claude"], {
    AI_USAGE_DB: invalidDatabasePath,
  });
  assert.equal(dbError.status, 1);
  assert.match(
    dbError.stdout,
    /Antigravity.*stale: Antigravity credential expired/,
  );
  assert.match(dbError.stdout, /Claude.*failed:/);
  assert.doesNotMatch(dbError.stdout, /; last /);
});

test("a matching rejection marker shows the last history in the stale CLI line", (t) => {
  const box = sandbox(t);
  const now = Date.now();
  const token = "rejected-access-secret";
  insertObservations(box, [
    {
      provider: "antigravity",
      id: "five_hour",
      durationMs: 5 * 60 * 60_000,
      sampledAt: now - 1000,
      usedPercent: 12,
      resetsAt: now + 60_000,
      estimated: false,
    },
    {
      provider: "antigravity",
      id: "seven_day",
      durationMs: 7 * 86_400_000,
      sampledAt: now - 2000,
      usedPercent: 30,
      resetsAt: now + 120_000,
      estimated: false,
    },
  ]);
  box.saveCredential(expiryAfter(3_600_000), token);
  mkdirSync(dirname(box.markerFile), { recursive: true });
  writeFileSync(
    box.markerFile,
    `${createHash("sha256").update(token).digest("hex")}\n`,
    { mode: 0o600 },
  );
  const result = runMain(box, ["antigravity"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /rejected earlier/);
  assert.match(result.stdout, /last .*: 5h 12% .*week 30%/);
  assert.ok(result.stdout.includes(box.markerFile));
});

test("--summary turns invalid known buckets into antigravity error; human summary keeps valid week", async (t) => {
  const box = sandbox(t);
  box.saveCredential(expiryAfter(3_600_000));
  const stub = await startStub(t, (record, response) => {
    if (record.url.endsWith("retrieveUserQuotaSummary"))
      sendJson(response, {
        groups: [
          {
            displayName: "Claude and GPT models",
            buckets: [
              { window: "5h", remainingFraction: "x" },
              { window: "weekly", remainingFraction: 0.9 },
            ],
          },
        ],
      });
    else defaultReply(record, response, [], {});
  });
  const human = formatHuman([
    {
      provider: "antigravity",
      ok: true,
      data: {
        groups: [
          {
            displayName: "Claude and GPT models",
            buckets: [
              { window: "5h", remainingFraction: "x" },
              { window: "weekly", remainingFraction: 0.9 },
            ],
          },
        ],
        models: [],
      },
      summary: summarizeAntigravity({
        groups: [
          {
            buckets: [
              { window: "5h", remainingFraction: "x" },
              { window: "weekly", remainingFraction: 0.9 },
            ],
          },
        ],
      }),
    },
  ]);
  assert.match(human, /week 10%/);
  assert.doesNotMatch(human, /5h/);

  const captured = await captureCommand(() =>
    runHistoryCommand(
      "current",
      ["antigravity", "--summary", "--db", box.dbPath],
      {
        fetchers: {
          antigravity: (requestOpts) =>
            fetchAntigravityUsage(
              { ...requestOpts, authFile: box.authFile },
              stub.baseUrl,
              Date.now,
              box.markerFile,
            ),
        },
      },
    ),
  );
  assert.equal(captured.exitCode, 1);
  assert.equal(JSON.parse(captured.stdout).providers.antigravity.ok, false);
  assert.equal(
    JSON.parse(captured.stdout).providers.antigravity.error,
    "invalid_data",
  );
  assert.match(captured.stderr, /ai-usage: antigravity: invalid_data/);
  assert.equal(stub.requests.length, 2);
});
