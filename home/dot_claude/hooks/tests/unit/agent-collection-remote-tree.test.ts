import { deepStrictEqual, strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  serializeCatalogEntry,
  serializeCatalogState,
  type CatalogEntry,
  type CatalogSnapshot,
} from "../../lib/agent-collection/catalog-format.ts";
import {
  collectionEventHash,
  serializeCollectionEvent,
} from "../../lib/agent-collection/events.ts";
import {
  LEARNINGS_CATALOG_STATE_PATH,
  learningsCatalogEntryPath,
  learningsCatalogReceiptPath,
  learningsInboxBranch,
  learningsInboxEventPath,
} from "../../lib/agent-collection/paths.ts";
import {
  parseCatalogTree,
  parseInboxTree,
  validateCatalogConsistency,
  type CatalogTreeError,
  type InboxTreeError,
} from "../../lib/agent-collection/remote-tree.ts";
import {
  LEARNINGS_CATALOG_BRANCH,
  type CatalogState,
  type CollectionReceipt,
  type RemoteTreeRecord,
} from "../../lib/agent-collection/types.ts";
import {
  ALIAS_SHARED_ID,
  CANONICAL_SHARED_ID,
  MACHINE_ID,
  POLICY_HASH,
  REPO_KEY,
  makeUuid,
  makePutEvent,
  tombstoneAliasScenario,
} from "../support/agent-collection-fixtures.ts";

const TIP = "a".repeat(40);
const PROCESSED_EVENT_ID = makeUuid(302);

function record(
  path: string,
  text: string,
  mode: "100644" | "100755" = "100644",
): RemoteTreeRecord {
  return { path, mode, bytes: Buffer.from(text, "utf8") };
}

function entryFixture(
  sharedId: string,
  revision: number,
  body = "本文。",
): CatalogEntry {
  return {
    sharedId,
    revision,
    sourceRepo: REPO_KEY,
    title: "見出し",
    body,
    updated: "2026-10-15T01:02:03Z",
    src: null,
    why: null,
    on: null,
  };
}

function entryRecord(entry: CatalogEntry): RemoteTreeRecord {
  const path = learningsCatalogEntryPath(entry.sharedId);
  if (!path.ok) throw new Error("bad shared id");
  return record(path.path, serializeCatalogEntry(entry));
}

function receiptRecord(receipt: CollectionReceipt): RemoteTreeRecord {
  const path = learningsCatalogReceiptPath(receipt.eventId);
  if (!path.ok) throw new Error("bad event id");
  return record(path.path, JSON.stringify(receipt));
}

function stateRecord(state: CatalogState): RemoteTreeRecord {
  return record(LEARNINGS_CATALOG_STATE_PATH, serializeCatalogState(state));
}

function acceptedReceipt(
  sharedId: string,
  revision: number,
  eventId = PROCESSED_EVENT_ID,
): CollectionReceipt {
  return { outcome: "accepted", eventId, sharedId, revision };
}

/** alias → canonical（撤回済み）と、その処理済み event の receipt を持つ完全な tree。 */
function consistentState(): CatalogState {
  return {
    version: 1,
    origins: [
      {
        machineId: MACHINE_ID,
        repoKey: REPO_KEY,
        localId: "L-000000000001",
        sharedId: CANONICAL_SHARED_ID,
      },
    ],
    aliases: [{ aliasId: ALIAS_SHARED_ID, canonicalId: CANONICAL_SHARED_ID }],
    tombstones: [
      {
        sharedId: CANONICAL_SHARED_ID,
        revision: 3,
        eventId: PROCESSED_EVENT_ID,
      },
    ],
    processedEvents: [{ eventId: PROCESSED_EVENT_ID, hash: POLICY_HASH }],
  };
}

function validRecords(): RemoteTreeRecord[] {
  return [
    stateRecord(consistentState()),
    entryRecord(entryFixture(CANONICAL_SHARED_ID, 3)),
    receiptRecord(acceptedReceipt(CANONICAL_SHARED_ID, 3)),
  ];
}

function parse(records: readonly RemoteTreeRecord[]) {
  return parseCatalogTree({
    destinationId: "acme",
    ref: LEARNINGS_CATALOG_BRANCH,
    tip: TIP,
    records,
  });
}

function errorOf(records: readonly RemoteTreeRecord[]): CatalogTreeError {
  const parsed = parse(records);
  if (parsed.ok) throw new Error("expected catalog tree error");
  return parsed.error;
}

function snapshotOf(records: readonly RemoteTreeRecord[]): CatalogSnapshot {
  const parsed = parse(records);
  if (!parsed.ok) throw new Error(`unexpected: ${parsed.error.kind}`);
  return parsed.snapshot;
}

function baseState(overrides: Partial<CatalogState> = {}): CatalogState {
  return {
    version: 1,
    origins: [],
    aliases: [],
    tombstones: [],
    processedEvents: [],
    ...overrides,
  };
}

describe("agent-collection remote tree", () => {
  it("entries・state・receipts が対応した catalog を 1 世代として通す", () => {
    const snapshot = snapshotOf(validRecords());
    strictEqual(snapshot.destinationId, "acme");
    strictEqual(snapshot.tip, TIP);
    strictEqual(snapshot.entries.length, 1);
    strictEqual(snapshot.entries[0]?.sharedId, CANONICAL_SHARED_ID);
    strictEqual(snapshot.state.aliases.length, 1);
    strictEqual(snapshot.receipts.length, 1);
    deepStrictEqual(validateCatalogConsistency(snapshot), { ok: true });
  });

  it("state がない・許可外のパス・非 UTF-8 を拒否する", () => {
    strictEqual(
      errorOf(
        validRecords().filter((r) => r.path !== LEARNINGS_CATALOG_STATE_PATH),
      ).kind,
      "missing-state",
    );
    strictEqual(
      errorOf([...validRecords(), record("learnings/extra.md", "x")]).kind,
      "unexpected-path",
    );
    strictEqual(
      errorOf([...validRecords(), record("README.md", "x")]).kind,
      "unexpected-path",
    );
    const binary: RemoteTreeRecord = {
      path: "learnings/state.json",
      mode: "100644",
      bytes: Uint8Array.from([0xff, 0xfe, 0x00]),
    };
    const withoutState = validRecords().filter(
      (r) => r.path !== LEARNINGS_CATALOG_STATE_PATH,
    );
    strictEqual(errorOf([...withoutState, binary]).kind, "invalid-utf8");
  });

  it("実行可能ビット以外の mode を拒否する", () => {
    const symlink: RemoteTreeRecord = {
      path: "learnings/extra",
      // git の symlink mode。transport が先に弾くが、この層でも受け付けない。
      mode: "120000" as unknown as RemoteTreeRecord["mode"],
      bytes: Buffer.from("target", "utf8"),
    };
    strictEqual(errorOf([...validRecords(), symlink]).kind, "invalid-mode");
  });

  it("state と entries の対応が崩れた catalog を拒否する", () => {
    // alias の ID に実体があると二重注入になる。
    const aliasEntry = entryRecord(entryFixture(ALIAS_SHARED_ID, 1));
    strictEqual(errorOf([...validRecords(), aliasEntry]).kind, "inconsistent");

    // origin が指す共有 ID が entries/aliases/tombstones のどこにも無い。
    const unknownOrigin = stateRecord(
      baseState({
        origins: [
          {
            machineId: MACHINE_ID,
            repoKey: REPO_KEY,
            localId: "L-000000000009",
            sharedId: "L-000000000ccc",
          },
        ],
      }),
    );
    const missingTarget = errorOf([
      unknownOrigin,
      entryRecord(entryFixture(CANONICAL_SHARED_ID, 1)),
    ]);
    strictEqual(missingTarget.kind, "inconsistent");
    if (missingTarget.kind === "inconsistent")
      strictEqual(missingTarget.reason, "origin-unknown-id");

    // alias の統合先が存在しない。
    const danglingAlias = stateRecord(
      baseState({
        aliases: [{ aliasId: ALIAS_SHARED_ID, canonicalId: "L-000000000ddd" }],
      }),
    );
    const dangling = errorOf([
      danglingAlias,
      entryRecord(entryFixture(CANONICAL_SHARED_ID, 1)),
    ]);
    strictEqual(dangling.kind, "inconsistent");
    if (dangling.kind === "inconsistent")
      strictEqual(dangling.reason, "alias-target-missing");
  });

  it("receipts と processedEvents の対応が崩れた catalog を拒否する", () => {
    const entry = entryRecord(entryFixture(CANONICAL_SHARED_ID, 3));
    // 処理済みでない event の receipt。
    const unprocessed = errorOf([
      stateRecord(baseState()),
      entry,
      receiptRecord(acceptedReceipt(CANONICAL_SHARED_ID, 3)),
    ]);
    strictEqual(unprocessed.kind, "inconsistent");
    if (unprocessed.kind === "inconsistent")
      strictEqual(unprocessed.reason, "receipt-not-processed");

    // processedEvents にあるのに receipt が無い。
    const withoutReceipt = errorOf([
      stateRecord(
        baseState({
          processedEvents: [{ eventId: PROCESSED_EVENT_ID, hash: POLICY_HASH }],
        }),
      ),
      entry,
    ]);
    strictEqual(withoutReceipt.kind, "inconsistent");
    if (withoutReceipt.kind === "inconsistent")
      strictEqual(withoutReceipt.reason, "processed-without-receipt");

    // 同じ event の receipt が 2 つある。
    const duplicated = errorOf([
      stateRecord(
        baseState({
          processedEvents: [{ eventId: PROCESSED_EVENT_ID, hash: POLICY_HASH }],
        }),
      ),
      entry,
      receiptRecord(acceptedReceipt(CANONICAL_SHARED_ID, 3)),
      record(
        `learnings/receipts/${PROCESSED_EVENT_ID}.json`,
        JSON.stringify(acceptedReceipt(CANONICAL_SHARED_ID, 3)),
      ),
    ]);
    strictEqual(duplicated.kind, "duplicate-path");

    // accepted の revision が entry より先にある（entry が古い）。
    const ahead = errorOf([
      stateRecord(
        baseState({
          processedEvents: [{ eventId: PROCESSED_EVENT_ID, hash: POLICY_HASH }],
        }),
      ),
      entryRecord(entryFixture(CANONICAL_SHARED_ID, 1)),
      receiptRecord(acceptedReceipt(CANONICAL_SHARED_ID, 2)),
    ]);
    strictEqual(ahead.kind, "inconsistent");
    if (ahead.kind === "inconsistent")
      strictEqual(ahead.reason, "accepted-revision-ahead");

    // accepted の sharedId が catalog に無い。
    const unknownAccepted = errorOf([
      stateRecord(
        baseState({
          processedEvents: [{ eventId: PROCESSED_EVENT_ID, hash: POLICY_HASH }],
        }),
      ),
      entryRecord(entryFixture(CANONICAL_SHARED_ID, 1)),
      receiptRecord(acceptedReceipt("L-000000000eee", 1)),
    ]);
    strictEqual(unknownAccepted.kind, "inconsistent");
    if (unknownAccepted.kind === "inconsistent")
      strictEqual(unknownAccepted.reason, "accepted-unknown-id");
  });

  it("状態遷移 fixture（停止した chain・merged-id）の receipt 形式を受け入れる", () => {
    const receipts: CollectionReceipt[] = [
      {
        outcome: "deferred",
        eventId: makeUuid(601),
        missingEventId: makeUuid(602),
      },
      {
        outcome: "rejected",
        eventId: makeUuid(603),
        reason: "merged-id",
        canonicalId: CANONICAL_SHARED_ID,
      },
    ];
    const records = [
      stateRecord(
        baseState({
          processedEvents: receipts.map((receipt) => ({
            eventId: receipt.eventId,
            hash: POLICY_HASH,
          })),
        }),
      ),
      entryRecord(entryFixture(CANONICAL_SHARED_ID, 1)),
      ...receipts.map(receiptRecord),
    ];
    const snapshot = snapshotOf(records);
    deepStrictEqual(
      snapshot.receipts.map((receipt) => receipt.outcome),
      ["deferred", "rejected"],
    );
  });
});

describe("agent-collection inbox tree", () => {
  const branch = learningsInboxBranch(MACHINE_ID);
  if (!branch.ok) throw new Error("fixture machine id is invalid");
  const event = makePutEvent({ eventId: makeUuid(701), sequence: 1 });
  const eventPath = learningsInboxEventPath(MACHINE_ID, event.eventId);
  if (!eventPath.ok) throw new Error("fixture event id is invalid");

  function parseInbox(records: readonly RemoteTreeRecord[]) {
    return parseInboxTree({
      destinationId: "acme",
      ref: branch.branch,
      machineId: MACHINE_ID,
      records,
    });
  }

  function inboxError(records: readonly RemoteTreeRecord[]): InboxTreeError {
    const parsed = parseInbox(records);
    if (parsed.ok) throw new Error("expected inbox tree error");
    return parsed.error;
  }

  it("machine UUID ごとの branch から event を読み、hash を付ける", () => {
    const record0 = record(eventPath.path, serializeCollectionEvent(event));
    const parsed = parseInbox([record0]);
    if (!parsed.ok) throw new Error(`unexpected: ${parsed.error.kind}`);
    strictEqual(parsed.events.length, 1);
    strictEqual(parsed.events[0]?.event.eventId, event.eventId);
    strictEqual(parsed.events[0]?.hash, collectionEventHash(event));
    strictEqual(parsed.events[0]?.path, eventPath.path);
  });

  it("branch・パス・宛先・ID の不一致を拒否する", () => {
    const good = record(eventPath.path, serializeCollectionEvent(event));
    strictEqual(
      inboxError([
        {
          path: `learnings/events/${MACHINE_ID}/${makeUuid(999)}.json`,
          mode: "100644",
          bytes: Buffer.from(serializeCollectionEvent(event), "utf8"),
        },
      ]).kind,
      "event-id-mismatch",
    );
    strictEqual(
      inboxError([record("learnings/entries/x.md", "x")]).kind,
      "unexpected-path",
    );
    strictEqual(
      inboxError([
        {
          path: `learnings/events/${makeUuid(998)}/${event.eventId}.json`,
          mode: "100644",
          bytes: Buffer.from(serializeCollectionEvent(event), "utf8"),
        },
      ]).kind,
      "unexpected-path",
    );

    const otherDestination = makePutEvent({
      eventId: makeUuid(702),
      destination: "other",
    });
    const otherPath = learningsInboxEventPath(
      MACHINE_ID,
      otherDestination.eventId,
    );
    if (!otherPath.ok) throw new Error("fixture event id is invalid");
    strictEqual(
      inboxError([
        record(otherPath.path, serializeCollectionEvent(otherDestination)),
      ]).kind,
      "destination-mismatch",
    );

    const wrongRef = parseInboxTree({
      destinationId: "acme",
      ref: `${branch.branch}/extra`,
      machineId: MACHINE_ID,
      records: [good],
    });
    strictEqual(wrongRef.ok, false);
    if (!wrongRef.ok) strictEqual(wrongRef.error.kind, "ref-mismatch");

    const otherMachineEvent = makePutEvent({
      eventId: makeUuid(703),
      sourceEntry: {
        machineId: "00000000-0000-4000-8000-0000000000ff",
        repoKey: REPO_KEY,
        localId: "L-000000000001",
      },
    });
    const otherMachinePath = learningsInboxEventPath(
      MACHINE_ID,
      otherMachineEvent.eventId,
    );
    if (!otherMachinePath.ok) throw new Error("fixture event id is invalid");
    strictEqual(
      inboxError([
        record(
          otherMachinePath.path,
          serializeCollectionEvent(otherMachineEvent),
        ),
      ]).kind,
      "machine-mismatch",
    );
  });

  it("壊れた event と非 UTF-8 を拒否する", () => {
    const broken = record(eventPath.path, "{not json");
    const error = inboxError([broken]);
    strictEqual(error.kind, "invalid-event");
    if (error.kind === "invalid-event") strictEqual(error.reason, "not-json");
    strictEqual(
      inboxError([
        {
          path: eventPath.path,
          mode: "100644",
          bytes: Uint8Array.from([0xc3, 0x28]),
        },
      ]).kind,
      "invalid-utf8",
    );
  });
});

describe("agent-collection remote tree correspondence", () => {
  it("共有 fixture の cross-repo origin を origin-repo-mismatch として拒否する", () => {
    const records = [
      stateRecord(tombstoneAliasScenario()),
      entryRecord(entryFixture(CANONICAL_SHARED_ID, 3)),
      receiptRecord(acceptedReceipt(CANONICAL_SHARED_ID, 3)),
    ];
    const error = errorOf(records);
    strictEqual(error.kind, "inconsistent");
    if (error.kind === "inconsistent")
      strictEqual(error.reason, "origin-repo-mismatch");
  });

  it("receipt のファイル名と payload の eventId が違えば拒否する", () => {
    const path = learningsCatalogReceiptPath(PROCESSED_EVENT_ID);
    if (!path.ok) throw new Error("bad event id");
    const mismatched: RemoteTreeRecord = {
      path: path.path,
      mode: "100644",
      bytes: Buffer.from(
        JSON.stringify(acceptedReceipt(CANONICAL_SHARED_ID, 1, makeUuid(555))),
        "utf8",
      ),
    };
    const error = errorOf([
      stateRecord(
        baseState({
          processedEvents: [{ eventId: PROCESSED_EVENT_ID, hash: POLICY_HASH }],
        }),
      ),
      entryRecord(entryFixture(CANONICAL_SHARED_ID, 1)),
      mismatched,
    ]);
    strictEqual(error.kind, "receipt-mismatch");
  });

  it("撤回 revision が entry より新しい catalog を拒否する", () => {
    const error = errorOf([
      stateRecord(
        baseState({
          tombstones: [
            {
              sharedId: CANONICAL_SHARED_ID,
              revision: 4,
              eventId: PROCESSED_EVENT_ID,
            },
          ],
          processedEvents: [{ eventId: PROCESSED_EVENT_ID, hash: POLICY_HASH }],
        }),
      ),
      entryRecord(entryFixture(CANONICAL_SHARED_ID, 3)),
      receiptRecord(acceptedReceipt(CANONICAL_SHARED_ID, 3)),
    ]);
    strictEqual(error.kind, "inconsistent");
    if (error.kind === "inconsistent")
      strictEqual(error.reason, "tombstone-newer-than-entry");
  });

  it("撤回 event が処理済みでない catalog を拒否する", () => {
    const error = errorOf([
      stateRecord(
        baseState({
          tombstones: [
            {
              sharedId: CANONICAL_SHARED_ID,
              revision: 1,
              eventId: makeUuid(777),
            },
          ],
          processedEvents: [{ eventId: PROCESSED_EVENT_ID, hash: POLICY_HASH }],
        }),
      ),
      entryRecord(entryFixture(CANONICAL_SHARED_ID, 1)),
      receiptRecord(acceptedReceipt(CANONICAL_SHARED_ID, 1)),
    ]);
    strictEqual(error.kind, "inconsistent");
    if (error.kind === "inconsistent")
      strictEqual(error.reason, "tombstone-event-unknown");
  });

  for (const chained of [false, true]) {
    it(`keeps historical alias revisions independent after merge (chained=${chained})`, () => {
      const intermediate = "L-000000000ccc";
      const aliases = chained
        ? [
            { aliasId: ALIAS_SHARED_ID, canonicalId: intermediate },
            { aliasId: intermediate, canonicalId: CANONICAL_SHARED_ID },
          ]
        : [{ aliasId: ALIAS_SHARED_ID, canonicalId: CANONICAL_SHARED_ID }];
      const snapshot = snapshotOf([
        stateRecord(
          baseState({
            origins: [
              {
                machineId: MACHINE_ID,
                repoKey: REPO_KEY,
                localId: "L-000000000001",
                sharedId: ALIAS_SHARED_ID,
              },
            ],
            aliases,
            processedEvents: [
              { eventId: PROCESSED_EVENT_ID, hash: POLICY_HASH },
            ],
          }),
        ),
        entryRecord(entryFixture(CANONICAL_SHARED_ID, 2)),
        receiptRecord(acceptedReceipt(ALIAS_SHARED_ID, 7)),
      ]);
      deepStrictEqual(validateCatalogConsistency(snapshot), { ok: true });
      strictEqual(snapshot.receipts[0]?.outcome, "accepted");
    });
  }

  it("alias 経由の受理 receipt を履歴として拒否しない", () => {
    const snapshot = snapshotOf(validRecords());
    deepStrictEqual(validateCatalogConsistency(snapshot), { ok: true });
  });
});
