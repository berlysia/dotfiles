import { realpathSync } from "node:fs";
// 受信と cache 交換の統合検査。remote は一時 bare repo だけで、実ネットワークと
// 実 credential は使わない。J3 の範囲（検証・cache・status）だけを検査し、
// 採用・競合の判断は行わない。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  serializeCatalogEntry,
  serializeCatalogState,
  type CatalogEntry,
} from "../../lib/agent-collection/catalog-format.ts";
import {
  listGenerations,
  nodeCacheFs,
  readGeneration,
  readStatus,
  type CacheFs,
} from "../../lib/agent-collection/cache.ts";
import { createGitTransport } from "../../lib/agent-collection/git-transport.ts";
import { destinationPaths } from "../../lib/agent-collection/paths.ts";
import {
  receiveCatalog,
  receiveInboxEvents,
  type ReceiveDeps,
} from "../../lib/agent-collection/receive.ts";
import {
  CATALOG_STATE_VERSION,
  LEARNINGS_CATALOG_BRANCH,
  type CatalogState,
  type CollectionEvent,
  type CollectionGitTransport,
  type CollectionReceipt,
  type RemoteTreeRecord,
} from "../../lib/agent-collection/types.ts";
import {
  CANONICAL_SHARED_ID,
  MACHINE_ID,
  POLICY_HASH,
  REPO_KEY,
  makePutEvent,
  makeUuid,
} from "../support/agent-collection-fixtures.ts";
import {
  LEARNINGS_CATALOG_STATE_PATH,
  learningsCatalogEntryPath,
  learningsCatalogReceiptPath,
  learningsInboxBranch,
  learningsInboxEventPath,
} from "../../lib/agent-collection/paths.ts";
import { serializeCollectionEvent } from "../../lib/agent-collection/events.ts";

const temp = realpathSync(
  mkdtempSync(join(tmpdir(), "agent-collection-receive-")),
);
after(() => rmSync(temp, { recursive: true, force: true }));

const NOW = new Date("2026-05-05T01:02:03Z");
const RECEIPT_EVENT_ID = makeUuid(1101);

function testEnv(home: string): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: home,
    LANG: process.env["LANG"] ?? "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function gitIn(
  home: string,
  cwd: string,
  args: readonly string[],
  input?: string,
): string {
  return execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.com",
      ...args,
    ],
    {
      cwd,
      env: testEnv(home),
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    },
  ).trim();
}

function makeBare(directory: string): void {
  mkdirSync(directory, { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet"], {
    cwd: directory,
    env: testEnv(directory),
    stdio: "ignore",
  });
}

function home(name: string): string {
  const directory = join(temp, `${name}-home`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function remote(name: string): string {
  const directory = join(temp, `${name}.git`);
  makeBare(directory);
  return directory;
}

function entry(
  sharedId = CANONICAL_SHARED_ID,
  body = "本文。\n",
): CatalogEntry {
  return {
    sharedId,
    revision: 1,
    sourceRepo: REPO_KEY,
    title: "見出し",
    body,
    updated: "2026-10-15T01:02:03Z",
    src: null,
    why: null,
    on: null,
  };
}

function state(overrides: Partial<CatalogState> = {}): CatalogState {
  return {
    version: CATALOG_STATE_VERSION,
    origins: [],
    aliases: [],
    tombstones: [],
    processedEvents: [],
    ...overrides,
  };
}

function entryRecord(catalogEntry: CatalogEntry): RemoteTreeRecord {
  const path = learningsCatalogEntryPath(catalogEntry.sharedId);
  if (!path.ok) throw new Error("bad shared id");
  return {
    path: path.path,
    mode: "100644",
    bytes: Buffer.from(serializeCatalogEntry(catalogEntry), "utf8"),
  };
}

function receiptRecord(receipt: CollectionReceipt): RemoteTreeRecord {
  const path = learningsCatalogReceiptPath(receipt.eventId);
  if (!path.ok) throw new Error("bad event id");
  return {
    path: path.path,
    mode: "100644",
    bytes: Buffer.from(`${JSON.stringify(receipt)}\n`, "utf8"),
  };
}

function stateRecord(catalogState: CatalogState): RemoteTreeRecord {
  return {
    path: LEARNINGS_CATALOG_STATE_PATH,
    mode: "100644",
    bytes: Buffer.from(serializeCatalogState(catalogState), "utf8"),
  };
}

function validRecords(body = "本文。\n"): RemoteTreeRecord[] {
  const receipt: CollectionReceipt = {
    outcome: "accepted",
    eventId: RECEIPT_EVENT_ID,
    sharedId: CANONICAL_SHARED_ID,
    revision: 1,
  };
  return [
    entryRecord(entry(CANONICAL_SHARED_ID, body)),
    stateRecord(
      state({
        processedEvents: [{ eventId: RECEIPT_EVENT_ID, hash: POLICY_HASH }],
      }),
    ),
    receiptRecord(receipt),
  ];
}

type Harness = {
  dataHome: string;
  acme: string;
  personal: string;
  transport: CollectionGitTransport;
  publish: (
    destinationId: string,
    records: readonly RemoteTreeRecord[],
  ) => Promise<void>;
  receiveDeps: (fs?: CacheFs) => ReceiveDeps;
  cacheDir: (destinationId: string) => string;
};

function harness(name: string): Harness {
  const dataHome = home(name);
  const acme = remote(`${name}-acme`);
  const personal = remote(`${name}-personal`);
  const transport = createGitTransport({
    home: dataHome,
    remotes: { acme, personal },
    allowLocalRemotes: true,
    env: testEnv(dataHome),
    identity: { name: "agent-collection", email: "agent-collection@localhost" },
    now: () => NOW,
    timeoutMs: 20_000,
  });
  const publish = async (
    destinationId: string,
    records: readonly RemoteTreeRecord[],
  ): Promise<void> => {
    const ref = await transport.readRef({
      destinationId,
      ref: LEARNINGS_CATALOG_BRANCH,
    });
    if (!ref.ok) throw new Error("readRef failed");
    const published = await transport.publishTree({
      destinationId,
      ref: LEARNINGS_CATALOG_BRANCH,
      expectedTip: ref.value.tip,
      records,
      message: "agent-collection: catalog",
    });
    if (!published.ok)
      throw new Error(`publish failed: ${published.error.kind}`);
  };
  return {
    dataHome,
    acme,
    personal,
    transport,
    publish,
    receiveDeps: (fs) => ({
      home: dataHome,
      transport,
      now: () => NOW,
      ...(fs === undefined ? {} : { fs }),
    }),
    cacheDir: (destinationId) => {
      const paths = destinationPaths(dataHome, destinationId);
      if (!paths.ok) throw new Error("bad destination id");
      return paths.paths.cache;
    },
  };
}

function failingFs(shouldFail: (from: string, to: string) => boolean): CacheFs {
  return {
    ...nodeCacheFs,
    rename: async (from, to) => {
      if (shouldFail(from, to)) throw new Error("simulated interruption");
      await nodeCacheFs.rename(from, to);
    },
  };
}

describe("agent-collection receive", () => {
  it("検証済み catalog を新しい世代にし、同じ commit の再受信は unchanged", async () => {
    const h = harness("updated");
    await h.publish("acme", validRecords());
    const first = await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    assert.equal(first.kind, "updated");
    if (first.kind !== "updated") return;
    assert.equal(first.generation.catalog.entries.length, 1);
    assert.equal(first.generation.catalog.entries[0]?.title, "見出し");

    const cached = await readGeneration(
      { home: h.dataHome, now: () => NOW },
      { destinationId: "acme", policyHash: POLICY_HASH },
    );
    assert.equal(cached.ok, true);
    if (cached.ok)
      assert.equal(
        cached.generation.generationId,
        first.generation.generationId,
      );

    const second = await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    assert.equal(second.kind, "unchanged");
    assert.equal(
      (await listGenerations({ home: h.dataHome, now: () => NOW }, "acme"))
        .length,
      1,
    );

    const status = await readStatus(
      { home: h.dataHome, now: () => NOW },
      "acme",
    );
    assert.equal(
      status.lastSuccess?.catalogCommit,
      first.generation.catalogCommit,
    );
  });

  it("catalog がまだない宛先は失敗ではなく empty", async () => {
    const h = harness("empty");
    const result = await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    assert.equal(result.kind, "empty");
    const status = await readStatus(
      { home: h.dataHome, now: () => NOW },
      "acme",
    );
    assert.equal(status.lastSuccess, null);
    assert.equal(status.lastFailure, null);
  });

  it("state/receipts/entries の対応が崩れた catalog は世代全体を拒否する", async () => {
    const h = harness("inconsistent");
    await h.publish("acme", validRecords());
    const good = await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    if (good.kind !== "updated") throw new Error("initial receive failed");

    // processedEvents にあるのに receipt が無い catalog を公開する。
    await h.publish("acme", [
      entryRecord(entry()),
      stateRecord(
        state({
          processedEvents: [{ eventId: RECEIPT_EVENT_ID, hash: POLICY_HASH }],
        }),
      ),
    ]);
    const broken = await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    assert.equal(broken.kind, "failed");
    if (broken.kind === "failed") assert.equal(broken.reason, "inconsistent");

    // 旧世代は残り、失敗理由が status に載る。
    const cached = await readGeneration(
      { home: h.dataHome, now: () => NOW },
      { destinationId: "acme", policyHash: POLICY_HASH },
    );
    if (!cached.ok) throw new Error("old generation lost");
    assert.equal(
      cached.generation.catalogCommit,
      good.generation.catalogCommit,
    );
    const status = await readStatus(
      { home: h.dataHome, now: () => NOW },
      "acme",
    );
    assert.match(status.lastFailure?.reason ?? "", /^inconsistent/);
  });

  it("未知 schema と許可外 path の catalog を拒否する", async () => {
    const h = harness("schema");
    await h.publish("acme", validRecords());
    const good = await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    if (good.kind !== "updated") throw new Error("initial receive failed");

    const unknownVersion: RemoteTreeRecord = {
      path: LEARNINGS_CATALOG_STATE_PATH,
      mode: "100644",
      bytes: Buffer.from(
        `${JSON.stringify({
          version: 2,
          origins: [],
          aliases: [],
          tombstones: [],
          processedEvents: [],
        })}\n`,
        "utf8",
      ),
    };
    await h.publish("acme", [entryRecord(entry()), unknownVersion]);
    const rejected = await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    assert.equal(rejected.kind, "failed");
    if (rejected.kind === "failed")
      assert.equal(rejected.reason, "invalid-tree");

    const cached = await readGeneration(
      { home: h.dataHome, now: () => NOW },
      { destinationId: "acme", policyHash: POLICY_HASH },
    );
    if (!cached.ok) throw new Error("old generation lost");
    assert.equal(
      cached.generation.catalogCommit,
      good.generation.catalogCommit,
    );
  });

  it("symlink を含む catalog tree を読み取り段階で拒否する", async () => {
    const h = harness("symlink");
    const blob = gitIn(
      h.dataHome,
      h.acme,
      ["hash-object", "-w", "--stdin"],
      "target",
    );
    const tree = gitIn(
      h.dataHome,
      h.acme,
      ["mktree", "-z"],
      `120000 blob ${blob}\tlearnings\0`,
    );
    const commit = gitIn(
      h.dataHome,
      h.acme,
      ["commit-tree", tree, "-F", "-"],
      "symlink\n",
    );
    gitIn(h.dataHome, h.acme, [
      "update-ref",
      `refs/heads/${LEARNINGS_CATALOG_BRANCH}`,
      commit,
    ]);

    const result = await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    assert.equal(result.kind, "failed");
    if (result.kind === "failed") assert.equal(result.reason, "invalid-tree");
    assert.equal(
      (await listGenerations({ home: h.dataHome, now: () => NOW }, "acme"))
        .length,
      0,
    );
  });

  it("容量超過は capacity-exceeded として止め、旧世代を残す", async () => {
    const h = harness("capacity");
    await h.publish("acme", validRecords());
    const good = await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    if (good.kind !== "updated") throw new Error("initial receive failed");

    const capacityTransport: CollectionGitTransport = {
      readRef: async (request) => ({
        ok: true,
        value: { ref: request.ref, tip: "b".repeat(40) },
      }),
      listInboxes: async () => ({
        ok: false,
        error: { kind: "io", operation: "listInboxes", reason: "unused" },
      }),
      readTree: async (request) => ({
        ok: false,
        error: {
          kind: "capacity-exceeded",
          limit: request.maxBytes,
          actual: request.maxBytes + 1,
        },
      }),
      publishTree: async () => ({
        ok: false,
        error: { kind: "io", operation: "publishTree", reason: "unused" },
      }),
    };
    const result = await receiveCatalog(
      { home: h.dataHome, transport: capacityTransport, now: () => NOW },
      { destinationId: "acme", policyHash: POLICY_HASH },
    );
    assert.equal(result.kind, "failed");
    if (result.kind === "failed")
      assert.equal(result.reason, "capacity-exceeded");

    const cached = await readGeneration(
      { home: h.dataHome, now: () => NOW },
      { destinationId: "acme", policyHash: POLICY_HASH },
    );
    if (!cached.ok) throw new Error("old generation lost");
    assert.equal(
      cached.generation.catalogCommit,
      good.generation.catalogCommit,
    );
    const status = await readStatus(
      { home: h.dataHome, now: () => NOW },
      "acme",
    );
    assert.match(status.lastFailure?.reason ?? "", /^capacity-exceeded/);
  });

  it("許可 path 外へ書かない（宛先 root の外に cache を作らない）", async () => {
    const h = harness("paths");
    await h.publish("acme", validRecords());
    await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    const cacheDir = h.cacheDir("acme");
    assert.equal(
      cacheDir,
      join(h.dataHome, ".local", "share", "agent-collection", "acme", "cache"),
    );
    // 別宛先の cache は作られていない。
    assert.equal(
      (await listGenerations({ home: h.dataHome, now: () => NOW }, "personal"))
        .length,
      0,
    );
  });

  it("cache 交換の直前に止まっても旧世代を残す", async () => {
    const h = harness("interrupted");
    await h.publish("acme", validRecords());
    const first = await receiveCatalog(h.receiveDeps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    if (first.kind !== "updated") throw new Error("initial receive failed");

    // 本文を変えた新しい catalog を公開し、rename で失敗させる。
    await h.publish("acme", validRecords("新しい本文。\n"));
    const interrupted = await receiveCatalog(
      h.receiveDeps(
        failingFs(
          (from, to) => from.includes("tmp-") && to.includes("generations"),
        ),
      ),
      { destinationId: "acme", policyHash: POLICY_HASH },
    );
    assert.equal(interrupted.kind, "failed");
    if (interrupted.kind === "failed")
      assert.equal(interrupted.reason, "cache-write");

    const cached = await readGeneration(
      { home: h.dataHome, now: () => NOW },
      { destinationId: "acme", policyHash: POLICY_HASH },
    );
    if (!cached.ok) throw new Error("old generation lost");
    assert.equal(
      cached.generation.catalogCommit,
      first.generation.catalogCommit,
    );
    assert.equal(cached.generation.catalog.entries[0]?.body, "本文。\n");
  });

  it("2 宛先を同時に受信しても互いの cache を壊さない", async () => {
    const h = harness("concurrent");
    await h.publish("acme", validRecords("acme の本文。\n"));
    await h.publish("personal", validRecords("personal の本文。\n"));
    const [acme, personal] = await Promise.all([
      receiveCatalog(h.receiveDeps(), {
        destinationId: "acme",
        policyHash: POLICY_HASH,
      }),
      receiveCatalog(h.receiveDeps(), {
        destinationId: "personal",
        policyHash: POLICY_HASH,
      }),
    ]);
    assert.equal(acme.kind, "updated");
    assert.equal(personal.kind, "updated");
    const acmeCache = await readGeneration(
      { home: h.dataHome, now: () => NOW },
      { destinationId: "acme", policyHash: POLICY_HASH },
    );
    const personalCache = await readGeneration(
      { home: h.dataHome, now: () => NOW },
      { destinationId: "personal", policyHash: POLICY_HASH },
    );
    if (!acmeCache.ok || !personalCache.ok)
      throw new Error("cache read failed");
    assert.equal(
      acmeCache.generation.catalog.entries[0]?.body,
      "acme の本文。\n",
    );
    assert.equal(
      personalCache.generation.catalog.entries[0]?.body,
      "personal の本文。\n",
    );
  });

  function inboxEvent(sequence: number): CollectionEvent {
    return makePutEvent({
      eventId: makeUuid(2000 + sequence),
      sequence,
      ...(sequence === 1
        ? { previousEventId: null }
        : {
            previousEventId: makeUuid(2000 + sequence - 1),
            expected: { kind: "revision" as const, value: sequence - 1 },
          }),
      payload: {
        title: "見出し" + String(sequence),
        body: "本文" + String(sequence),
        on: null,
        src: null,
        why: null,
        updated: "2026-10-15T01:02:03Z",
      },
    });
  }

  async function publishInbox(
    h: Harness,
    events: readonly CollectionEvent[],
  ): Promise<string> {
    const branch = learningsInboxBranch(MACHINE_ID);
    if (!branch.ok) throw new Error("bad machine id");
    const ref = await h.transport.readRef({
      destinationId: "acme",
      ref: branch.branch,
    });
    if (!ref.ok) throw new Error("readRef failed");
    const records: RemoteTreeRecord[] = events.map((event) => {
      const path = learningsInboxEventPath(MACHINE_ID, event.eventId);
      if (!path.ok) throw new Error("bad event id");
      return {
        path: path.path,
        mode: "100644",
        bytes: Buffer.from(serializeCollectionEvent(event), "utf8"),
      };
    });
    const published = await h.transport.publishTree({
      destinationId: "acme",
      ref: branch.branch,
      expectedTip: ref.value.tip,
      records,
      message: "agent-collection: inbox",
    });
    if (!published.ok) throw new Error("inbox publish failed");
    return published.value.tip;
  }

  it("inbox は端末 UUID ごとに読み、複数バッチを順に返す", async () => {
    const h = harness("inbox-batches");
    const firstBatch = [inboxEvent(1), inboxEvent(2), inboxEvent(3)];
    const tip1 = await publishInbox(h, firstBatch);
    const first = await receiveInboxEvents(
      { home: h.dataHome, transport: h.transport, now: () => NOW },
      { destinationId: "acme", machineId: MACHINE_ID },
    );
    if (first.kind !== "events") throw new Error("inbox read failed");
    assert.deepEqual(
      first.events.map((record) => record.event.sequence),
      [1, 2, 3],
    );
    assert.equal(first.tip, tip1);

    const all = [...firstBatch, inboxEvent(4), inboxEvent(5)];
    const tip2 = await publishInbox(h, all);
    const second = await receiveInboxEvents(
      { home: h.dataHome, transport: h.transport, now: () => NOW },
      { destinationId: "acme", machineId: MACHINE_ID },
    );
    if (second.kind !== "events") throw new Error("inbox read failed");
    assert.deepEqual(
      second.events.map((record) => record.event.sequence),
      [1, 2, 3, 4, 5],
    );
    assert.equal(second.tip, tip2);
  });

  it("inbox は 100 件を超えても切り捨てない（処理上限は J4 が持つ）", async () => {
    const h = harness("inbox-many");
    const events: CollectionEvent[] = [];
    for (let sequence = 1; sequence <= 105; sequence++)
      events.push(inboxEvent(sequence));
    await publishInbox(h, events);
    const received = await receiveInboxEvents(
      { home: h.dataHome, transport: h.transport, now: () => NOW },
      { destinationId: "acme", machineId: MACHINE_ID },
    );
    if (received.kind !== "events") throw new Error("inbox read failed");
    assert.equal(received.events.length, 105);
    assert.equal(received.events[0]?.event.sequence, 1);
    assert.equal(received.events[104]?.event.sequence, 105);
  });
});
