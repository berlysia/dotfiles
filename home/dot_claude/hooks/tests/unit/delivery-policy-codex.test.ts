import { strict as assert } from "node:assert";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  appendLedger,
  ledgerPath,
  readLedger,
} from "../../lib/delivery-policy.ts";
import {
  createCodexDeliveryPolicyRequest,
  syncCodexDeliveryPolicyAnswer,
} from "../../lib/delivery-policy-codex.ts";
import { resolveCodexSession } from "../../lib/workflow-codex.ts";

const SESSION = "01a1a56b-fc9e-77d3-86c3-51453de75951";
const OTHER_SESSION = "01a1a56d-ee68-7082-95f6-165b3fdb921e";
const ROOT = "/repo";
const REPO = "berlysia/dotfiles";
const START = "2026-11-05T07:20:00.000Z";
const ISSUED = "2026-11-05T07:21:00.000Z";
const ANSWERED = "2026-11-05T07:22:00.000Z";
const SYNCED = "2026-11-05T07:23:00.000Z";

type Row = {
  timestamp: string;
  type: string;
  payload: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};
const row = (
  type: string,
  payload: Record<string, unknown>,
  timestamp = START,
): Row => ({ type, payload, timestamp });
const meta = (id: string) =>
  row("session_meta", { id, cwd: ROOT, source: "vscode" });
const user = (
  text: string,
  timestamp = ANSWERED,
  id = "user-1",
  metadata?: Record<string, unknown>,
): Row => ({
  ...row(
    "response_item",
    {
      type: "message",
      role: "user",
      id,
      content: [{ type: "input_text", text }],
    },
    timestamp,
  ),
  ...(metadata ? { metadata } : {}),
});

const homes: string[] = [];
function fixture(id = SESSION, sharedHome?: string) {
  const home =
    sharedHome ??
    realpathSync(mkdtempSync(join(tmpdir(), "delivery-policy-codex-")));
  homes.push(home);
  const codexHome = join(home, ".codex");
  const folder = join(codexHome, "sessions", "2026", "11", "05");
  mkdirSync(folder, { recursive: true });
  const parentPath = join(folder, `rollout-2026-11-05T07-20-00-${id}.jsonl`);
  const put = (rows: Row[]) =>
    writeFileSync(
      parentPath,
      `${rows.map((event) => JSON.stringify(event)).join("\n")}\n`,
      { mode: 0o600 },
    );
  put([meta(id)]);
  const session = resolveCodexSession({ threadId: id, codexHome });
  return { home, codexHome, parentPath, put, session };
}

function ask(f: ReturnType<typeof fixture>, at = ISSUED): string {
  return createCodexDeliveryPolicyRequest({
    home: f.home,
    repo: REPO,
    session: f.session,
    at,
  }).nonce;
}

function sync(f: ReturnType<typeof fixture>, at = SYNCED) {
  return syncCodexDeliveryPolicyAnswer({
    home: f.home,
    repo: REPO,
    session: f.session,
    at,
  });
}

function onlyRequestFile(home: string): string {
  const dir = join(
    home,
    ".claude",
    "state",
    "delivery-policy",
    "codex-requests",
  );
  const files = readdirSync(dir).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 1);
  return join(dir, files[0] as string);
}

afterEach(() => {
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true });
});

describe("Codex delivery-policy answer recording", () => {
  it("sync records merge-checks-optional", () => {
    const f = fixture();
    const scope = "merge-checks-optional";
    f.put([meta(SESSION), user(`delivery-policy ${REPO} ${scope} ${ask(f)}`)]);
    assert.deepEqual(sync(f), { kind: "recorded", scope });
    assert.equal(readLedger(f.home).latest.get(REPO)?.scope, scope);
  });

  it("records each exact scope once from the parent's real user message", () => {
    for (const scope of [
      "commit",
      "push",
      "pr",
      "merge",
      "direct",
      "local",
    ] as const) {
      const f = fixture();
      const nonce = ask(f);
      assert.match(nonce, /^[a-f0-9]{32}$/);
      f.put([meta(SESSION), user(`delivery-policy ${REPO} ${scope} ${nonce}`)]);

      assert.deepEqual(sync(f), { kind: "recorded", scope });
      assert.equal(readLedger(f.home).latest.get(REPO)?.scope, scope);
      assert.deepEqual(sync(f), { kind: "consumed", scope });
      assert.equal(readLedger(f.home).latest.get(REPO)?.scope, scope);
    }
  });

  it("works when existing .claude ancestors are group writable", () => {
    const f = fixture();
    const claudeDir = join(f.home, ".claude");
    const stateDir = join(claudeDir, "state");
    mkdirSync(stateDir, { recursive: true, mode: 0o775 });
    chmodSync(claudeDir, 0o775);
    chmodSync(stateDir, 0o775);
    const nonce = ask(f);
    f.put([meta(SESSION), user(`delivery-policy ${REPO} pr ${nonce}`)]);

    assert.deepEqual(sync(f), { kind: "recorded", scope: "pr" });
  });

  for (const ending of ["\n", "\r\n"]) {
    it(`accepts one trailing ${JSON.stringify(ending)}`, () => {
      const f = fixture();
      const nonce = ask(f);
      f.put([
        meta(SESSION),
        user(`delivery-policy ${REPO} commit ${nonce}${ending}`),
      ]);
      assert.deepEqual(sync(f), { kind: "recorded", scope: "commit" });
    });
  }

  it("waits for an exact answer from after this request in this parent session", () => {
    const invalidMessages: Array<(nonce: string) => Row> = [
      (nonce) => {
        const wrong = nonce.replace(/^./, nonce[0] === "a" ? "b" : "a");
        return user(`delivery-policy ${REPO} commit ${wrong}`);
      },
      (nonce) =>
        user(`delivery-policy ${REPO} commit ${nonce}`, ANSWERED, "q", {
          inherited_user_message: true,
        }),
      (nonce) => {
        const message = user(`delivery-policy ${REPO} commit ${nonce}`);
        message.payload.role = "assistant";
        return message;
      },
      (nonce) => user(`delivery-policy ${REPO} commit ${nonce} please`),
      (nonce) => user(`delivery-policy ${REPO} commit ${nonce}\nextra`),
      (nonce) => user(`delivery-policy ${REPO} commit ${nonce}\n\n`),
      (nonce) => user(`delivery-policy ${REPO} commit ${nonce} `),
      (nonce) => user(` delivery-policy ${REPO} commit ${nonce}`),
      (nonce) => user(`delivery-policy elsewhere/repo commit ${nonce}`),
      (nonce) => user(`delivery-policy ${REPO} unknown ${nonce}`),
      (nonce) => user(`delivery-policy ${REPO} Local ${nonce}`),
      (nonce) => user(`Quote: delivery-policy ${REPO} commit ${nonce}`),
      (nonce) =>
        user(
          `delivery-policy ${REPO} commit ${nonce}`,
          "2026-11-05T07:20:30.000Z",
        ),
      (nonce) => ({
        ...user(`delivery-policy ${REPO} commit ${nonce}`),
        payload: {
          type: "message",
          role: "user",
          id: "multi-1",
          content: [
            {
              type: "input_text",
              text: `delivery-policy ${REPO} commit ${nonce}`,
            },
            { type: "input_text", text: "another fragment" },
          ],
        },
      }),
    ];
    for (const makeMessage of invalidMessages) {
      const f = fixture();
      const nonce = ask(f);
      f.put([meta(SESSION), makeMessage(nonce)]);
      assert.deepEqual(sync(f), { kind: "pending" });
      assert.equal(readLedger(f.home).latest.size, 0);
    }
  });

  it("invalidates the prior nonce when the same repo and parent ask again", () => {
    const f = fixture();
    const oldNonce = ask(f);
    const newNonce = ask(f, "2026-11-05T07:21:30.000Z");
    assert.notEqual(newNonce, oldNonce);
    f.put([meta(SESSION), user(`delivery-policy ${REPO} commit ${oldNonce}`)]);
    assert.deepEqual(sync(f), { kind: "pending" });
  });

  it("marks a request stale when any ledger bytes changed after it was issued", () => {
    const f = fixture();
    const nonce = ask(f);
    f.put([meta(SESSION), user(`delivery-policy ${REPO} merge ${nonce}`)]);
    appendLedger(f.home, {
      repo: "other/repo",
      scope: "commit",
      at: ANSWERED,
    });
    const result = sync(f);
    assert.equal(result.kind, "stale");
    assert.match(result.kind === "stale" ? result.reason : "", /changed/i);
    assert.equal(readLedger(f.home).latest.get(REPO), undefined);
  });

  it("keeps requests for distinct parent sessions and rejects the older ledger snapshot after one records", () => {
    const first = fixture();
    const second = fixture(OTHER_SESSION, first.home);
    const firstNonce = ask(first);
    const secondNonce = ask(second);
    first.put([
      meta(SESSION),
      user(`delivery-policy ${REPO} merge ${firstNonce}`),
    ]);
    second.put([
      meta(OTHER_SESSION),
      user(`delivery-policy ${REPO} pr ${secondNonce}`),
    ]);

    assert.deepEqual(sync(first), { kind: "recorded", scope: "merge" });
    assert.equal(sync(second).kind, "stale");
    assert.equal(readLedger(first.home).latest.get(REPO)?.scope, "merge");
  });

  it("does not replay a consumed answer over a later narrower scope", () => {
    const f = fixture();
    const nonce = ask(f);
    f.put([meta(SESSION), user(`delivery-policy ${REPO} merge ${nonce}`)]);
    assert.deepEqual(sync(f), { kind: "recorded", scope: "merge" });
    appendLedger(f.home, { repo: REPO, scope: "commit", at: SYNCED });

    assert.deepEqual(sync(f), { kind: "consumed", scope: "merge" });
    assert.equal(readLedger(f.home).latest.get(REPO)?.scope, "commit");
  });

  it("records at most once when sync calls arrive together", async () => {
    const f = fixture();
    const nonce = ask(f);
    f.put([meta(SESSION), user(`delivery-policy ${REPO} push ${nonce}`)]);
    const results = await Promise.all([
      Promise.resolve().then(() => sync(f)),
      Promise.resolve().then(() => sync(f)),
    ]);

    assert.deepEqual(results, [
      { kind: "recorded", scope: "push" },
      { kind: "consumed", scope: "push" },
    ]);
    assert.equal(
      readFileSync(ledgerPath(f.home), "utf-8")
        .split("\n")
        .filter((line) => line.trim() !== "").length,
      1,
    );
  });

  it("rejects a symlink at the request directory", () => {
    const f = fixture();
    const stateDir = join(f.home, ".claude", "state", "delivery-policy");
    mkdirSync(stateDir, { recursive: true });
    const outside = join(f.home, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(stateDir, "codex-requests"));
    assert.throws(() => ask(f), /symlink|directory/i);
  });

  it("rejects a symlink at the request file", () => {
    const f = fixture();
    ask(f);
    const path = onlyRequestFile(f.home);
    const outside = join(f.home, "outside-request");
    writeFileSync(outside, "{}", { mode: 0o600 });
    unlinkSync(path);
    symlinkSync(outside, path);

    assert.throws(() => sync(f), /symlink|regular file/i);
    assert.equal(readLedger(f.home).latest.size, 0);
  });

  it("rejects a request directory replaced with a symlink after ask", () => {
    const f = fixture();
    const nonce = ask(f);
    f.put([meta(SESSION), user(`delivery-policy ${REPO} merge ${nonce}`)]);
    const directory = join(
      f.home,
      ".claude",
      "state",
      "delivery-policy",
      "codex-requests",
    );
    const outside = join(f.home, "moved-requests");
    renameSync(directory, outside);
    symlinkSync(outside, directory);
    // The directory must be rejected before parsing anything behind the link.
    writeFileSync(onlyRequestFile(f.home), "{");

    assert.throws(() => sync(f), /symlink|directory/i);
    assert.equal(readLedger(f.home).latest.size, 0);
  });

  it("rejects malformed and oversized request state without appending", () => {
    for (const contents of ["{", "x".repeat(16 * 1024 + 1)]) {
      const f = fixture();
      ask(f);
      writeFileSync(onlyRequestFile(f.home), contents);
      assert.throws(() => sync(f), /valid JSON|size limit/);
      assert.equal(readLedger(f.home).latest.size, 0);
    }
  });

  it("fails closed when another writer holds the shared lock", () => {
    const f = fixture();
    const nonce = ask(f);
    f.put([meta(SESSION), user(`delivery-policy ${REPO} commit ${nonce}`)]);
    const lockPath = join(
      f.home,
      ".claude",
      "state",
      "delivery-policy",
      ".write-lock",
    );
    appendFileSync(lockPath, "other writer\n", { mode: 0o600 });

    assert.throws(() => sync(f), /verify no writer is active/);
    assert.equal(readLedger(f.home).latest.size, 0);
  });

  it("does not read or append the ledger through a symlink", () => {
    const f = fixture();
    const path = ledgerPath(f.home);
    mkdirSync(join(f.home, ".claude", "state", "delivery-policy"), {
      recursive: true,
      mode: 0o700,
    });
    const outside = join(f.home, "outside-ledger");
    writeFileSync(outside, "protected outside file");
    symlinkSync(outside, path);
    assert.throws(
      () =>
        appendLedger(f.home, {
          repo: REPO,
          scope: "commit",
          at: SYNCED,
        }),
      /symlink|regular file|EEXIST|ELOOP/i,
    );
    assert.equal(readLedger(f.home).readError !== undefined, true);
  });
});
