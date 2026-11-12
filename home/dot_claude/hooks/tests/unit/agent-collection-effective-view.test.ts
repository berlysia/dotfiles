import {
  loadCollectionConfig,
  collectionNoSyncPath,
} from "../../lib/agent-collection/config.ts";
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type {
  CatalogEntry,
  CatalogSnapshot,
} from "../../lib/agent-collection/catalog-format.ts";
import { writeGeneration } from "../../lib/agent-collection/cache.ts";
import {
  collectionFileIo,
  loadEffectiveLearnings,
  readCachedGeneration,
  readDestinationPending,
  readEffectiveLearnings,
  type EffectiveLocalEntry,
  type EffectiveSharedState,
  type EffectiveViewInput,
} from "../../lib/agent-collection/effective-view.ts";
import {
  outboxPaths,
  writeOutboxEvent,
} from "../../lib/agent-collection/outbox.ts";
import { destinationPaths } from "../../lib/agent-collection/paths.ts";
import {
  LEARNINGS_CATALOG_BRANCH,
  type CatalogState,
  type CollectionEvent,
  type CollectionReceipt,
  type RouteDecision,
} from "../../lib/agent-collection/types.ts";
import {
  ALIAS_SHARED_ID,
  CANONICAL_SHARED_ID,
  MACHINE_ID,
  OTHER_MACHINE_ID,
  POLICY_HASH,
  REPO_KEY,
  personalTokenConfigDocument,
  defaultPutPayload,
  makePutEvent,
  makeSourceEntry,
  makeUuid,
  makeWithdrawEvent,
} from "../support/agent-collection-fixtures.ts";

const OTHER_REPO = "github.com/berlysia/other";
const TIP = "a".repeat(40);
const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const destination = {
  id: "acme",
  repo: "github.com/acme/learnings",
  authProfile: "work",
  policyHash: POLICY_HASH,
};
const routed: RouteDecision = {
  kind: "routed",
  sourceRepo: REPO_KEY,
  destination,
};
const localOnly: RouteDecision = { kind: "local-only", reason: "unmatched" };
const blocked: RouteDecision = { kind: "blocked", reason: "invalid-config" };

const entryOf = (over: Partial<CatalogEntry> = {}): CatalogEntry => ({
  sharedId: CANONICAL_SHARED_ID,
  revision: 1,
  sourceRepo: REPO_KEY,
  title: "共有の見出し",
  body: "共有の本文。",
  updated: "2026-10-15T01:02:03Z",
  src: null,
  why: null,
  on: null,
  ...over,
});

const stateOf = (over: Partial<CatalogState> = {}): CatalogState => ({
  version: 1,
  origins: [
    {
      machineId: MACHINE_ID,
      repoKey: REPO_KEY,
      localId: "L-000000000001",
      sharedId: CANONICAL_SHARED_ID,
    },
  ],
  aliases: [],
  tombstones: [],
  processedEvents: [],
  ...over,
});

const snapshotOf = (
  entries: readonly CatalogEntry[],
  state: CatalogState = stateOf(),
  receipts: readonly CollectionReceipt[] = [],
  destinationId = "acme",
): CatalogSnapshot => ({
  destinationId,
  ref: LEARNINGS_CATALOG_BRANCH,
  tip: TIP,
  entries,
  state,
  receipts,
});

const localEntry = (
  over: Partial<EffectiveLocalEntry> = {},
): EffectiveLocalEntry => ({
  id: "L-000000000001",
  title: "ローカルの見出し",
  body: "ローカルの本文。",
  seen: 1,
  updated: "2026-10-01T00:00:00Z",
  on: null,
  src: null,
  why: null,
  repos: [REPO_KEY],
  ...over,
});

const inputOf = (
  over: Partial<EffectiveViewInput> = {},
): EffectiveViewInput => ({
  route: routed,
  sourceRepo: REPO_KEY,
  repoKey: REPO_KEY,
  machineId: MACHINE_ID,
  destinationId: "acme",
  localRepo: [],
  localCommon: [],
  pending: { kind: "ok", events: [] },
  catalog: null,
  shared: "ok",
  classifiedDestinationId: "acme",
  repoDestination: () => "acme",
  ...over,
});

describe("readEffectiveLearnings", () => {
  it("hides the local copy of the same origin (machineId/repoKey/localId)", () => {
    const view = readEffectiveLearnings(
      inputOf({
        localRepo: [localEntry()],
        catalog: snapshotOf([entryOf()]),
      }),
    );
    deepStrictEqual(
      view.repo.map((item) => item.entry.id),
      [CANONICAL_SHARED_ID],
    );
    strictEqual(view.repo[0]?.source, "shared");
    // 同じ origin のローカル写しは二重表示しない（本地の内容で上書きもしない）
    strictEqual(
      view.suppressed.some((item) => item.reason === "shared-origin"),
      true,
    );
  });

  it("does not let another machine with the same repo/localId claim the origin", () => {
    const view = readEffectiveLearnings(
      inputOf({
        machineId: OTHER_MACHINE_ID,
        localRepo: [localEntry()],
        catalog: snapshotOf([entryOf()]),
      }),
    );
    // 別端末の写しとして残す（同じ repoKey/localId でも machineId が違う）
    strictEqual(view.repo.filter((item) => item.source === "local").length, 1);
  });

  it("refuses inconsistent caller input instead of trusting shared: ok", () => {
    const wrongSource = readEffectiveLearnings(
      inputOf({
        sourceRepo: OTHER_REPO,
        localRepo: [localEntry({ id: "L-0000000000a1" })],
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(wrongSource.sharedApplied, false);
    strictEqual(wrongSource.shared, "input-mismatch");
    strictEqual(
      wrongSource.repo
        .map((item) => item.entry.id)
        .includes(CANONICAL_SHARED_ID),
      false,
    );

    const wrongRepoKey = readEffectiveLearnings(
      inputOf({
        repoKey: OTHER_REPO,
        localRepo: [localEntry({ id: "L-0000000000a2" })],
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(wrongRepoKey.sharedApplied, false);

    const wrongDestination = readEffectiveLearnings(
      inputOf({
        destinationId: "other-company",
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(wrongDestination.sharedApplied, false);

    const invalidPending = readEffectiveLearnings(
      inputOf({
        shared: "ok",
        pending: { kind: "invalid" },
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(invalidPending.sharedApplied, false);
    strictEqual(invalidPending.shared, "pending-invalid");
  });

  it("does not claim an identical origin when machine id is unknown", () => {
    const view = readEffectiveLearnings(
      inputOf({
        machineId: null,
        localRepo: [localEntry()],
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(view.repo.length, 2);
  });

  it("uses another machine's origin as a different origin (no suppression)", () => {
    const view = readEffectiveLearnings(
      inputOf({
        localRepo: [localEntry({ id: "L-000000000002" })],
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(view.repo.length, 2);
  });

  it("keeps the same title with a different origin", () => {
    const view = readEffectiveLearnings(
      inputOf({
        localRepo: [
          localEntry({ repos: [REPO_KEY], title: "同じ見出し" }),
          localEntry({
            id: "L-0000000000aa",
            repos: [OTHER_REPO],
            title: "同じ見出し",
          }),
        ],
      }),
    );
    strictEqual(view.repo.length, 2);
    strictEqual(new Set(view.repo.map((item) => item.entry.repos[0])).size, 2);
  });

  it("lets a pending withdraw (targetSharedId null) hide the canonical entry", () => {
    const event = makeWithdrawEvent({
      targetSharedId: null,
      sourceEntry: makeSourceEntry({
        machineId: MACHINE_ID,
        localId: "L-000000000001",
      }),
      expected: { kind: "revision", value: 1 },
    });
    const view = readEffectiveLearnings(
      inputOf({
        pending: { kind: "ok", events: [event] },
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(view.repo.length, 0);
    strictEqual(
      view.suppressed.some((item) => item.reason === "pending-withdraw"),
      true,
    );
  });

  it("applies a pending put before the canonical entry", () => {
    const event = makePutEvent({
      targetSharedId: null,
      payload: { ...defaultPutPayload(), title: "未送信の更新" },
      sourceEntry: makeSourceEntry({
        machineId: MACHINE_ID,
        localId: "L-000000000001",
      }),
      expected: { kind: "revision", value: 1 },
    });
    const view = readEffectiveLearnings(
      inputOf({
        pending: { kind: "ok", events: [event] },
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(view.repo.length, 1);
    strictEqual(view.repo[0]?.source, "shared-pending");
    strictEqual(view.repo[0]?.entry.title, "未送信の更新");
  });

  it("ignores pending events of another source repo on the same destination", () => {
    const event = makePutEvent({
      targetSharedId: CANONICAL_SHARED_ID,
      payload: { ...defaultPutPayload(), title: "別 repo の更新" },
      sourceEntry: makeSourceEntry({
        machineId: MACHINE_ID,
        repoKey: OTHER_REPO,
        localId: "L-0000000000bb",
      }),
      expected: { kind: "revision", value: 1 },
    });
    const view = readEffectiveLearnings(
      inputOf({
        pending: { kind: "ok", events: [event] },
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(view.repo.length, 1);
    strictEqual(view.repo[0]?.entry.title, "共有の見出し");
  });

  it("treats an unreadable pending set as fail closed for shared data", () => {
    const view = readEffectiveLearnings(
      inputOf({
        pending: { kind: "unreadable" },
        shared: "pending-unreadable",
        localRepo: [localEntry({ id: "L-0000000000cc" })],
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(view.sharedApplied, false);
    deepStrictEqual(
      view.repo.map((item) => item.entry.id),
      ["L-0000000000cc"],
    );
  });

  it("hides a tombstoned entry after alias resolution and stops on a cycle", () => {
    const tombstoned = readEffectiveLearnings(
      inputOf({
        catalog: snapshotOf(
          [entryOf()],
          stateOf({
            aliases: [
              { aliasId: ALIAS_SHARED_ID, canonicalId: CANONICAL_SHARED_ID },
            ],
            tombstones: [
              {
                sharedId: CANONICAL_SHARED_ID,
                revision: 2,
                eventId: makeUuid(301),
              },
            ],
          }),
        ),
      }),
    );
    strictEqual(tombstoned.repo.length, 0);
    strictEqual(
      tombstoned.suppressed.some((item) => item.reason === "tombstone"),
      true,
    );

    const cycle = readEffectiveLearnings(
      inputOf({
        catalog: snapshotOf(
          [entryOf()],
          stateOf({
            aliases: [
              { aliasId: ALIAS_SHARED_ID, canonicalId: CANONICAL_SHARED_ID },
              { aliasId: CANONICAL_SHARED_ID, canonicalId: ALIAS_SHARED_ID },
            ],
          }),
        ),
      }),
    );
    strictEqual(cycle.repo.length, 0);
    strictEqual(
      cycle.suppressed.some((item) => item.reason === "alias-cycle"),
      true,
    );
  });

  it("keeps the catalog revision as the current revision", () => {
    const view = readEffectiveLearnings(
      inputOf({ catalog: snapshotOf([entryOf({ revision: 4 })]) }),
    );
    strictEqual(view.repo[0]?.entry.id, CANONICAL_SHARED_ID);
    strictEqual(view.repo[0]?.revision, 4);
  });

  it("allows different repo origins that route to the same destination", () => {
    const view = readEffectiveLearnings(
      inputOf({
        localCommon: [
          localEntry({ id: "L-0000000000b1", repos: [REPO_KEY] }),
          localEntry({ id: "L-0000000000b2", repos: [REPO_KEY, OTHER_REPO] }),
        ],
        repoDestination: (repoKey) =>
          repoKey === REPO_KEY || repoKey === OTHER_REPO ? "acme" : null,
      }),
    );
    deepStrictEqual(
      view.common.map((item) => item.entry.id),
      ["L-0000000000b1", "L-0000000000b2"],
    );
  });

  it("drops a pending duplicate that the catalog already accepted", () => {
    const event = makePutEvent({
      eventId: makeUuid(302),
      targetSharedId: CANONICAL_SHARED_ID,
      payload: { ...defaultPutPayload(), title: "受理済みの更新" },
    });
    const view = readEffectiveLearnings(
      inputOf({
        pending: { kind: "ok", events: [event] },
        catalog: snapshotOf([entryOf()], stateOf(), [
          {
            outcome: "accepted",
            eventId: makeUuid(302),
            sharedId: CANONICAL_SHARED_ID,
            revision: 2,
          },
        ]),
      }),
    );
    strictEqual(view.repo.length, 1);
    strictEqual(view.repo[0]?.entry.title, "共有の見出し");
  });

  it("never accepts a catalog of another destination", () => {
    const view = readEffectiveLearnings(
      inputOf({
        localRepo: [localEntry({ id: "L-0000000000dd" })],
        catalog: snapshotOf([entryOf()], stateOf(), [], "personal"),
      }),
    );
    strictEqual(
      view.repo.map((item) => item.entry.id).includes(CANONICAL_SHARED_ID),
      false,
    );
    strictEqual(view.repo.length, 1);
  });

  it("needs every common origin to resolve to the current destination", () => {
    const view = readEffectiveLearnings(
      inputOf({
        localCommon: [
          localEntry({ id: "L-0000000000e1", repos: [] }),
          localEntry({ id: "L-0000000000e2", repos: [REPO_KEY, REPO_KEY] }),
          localEntry({ id: "L-0000000000e3", repos: [REPO_KEY, OTHER_REPO] }),
          localEntry({
            id: "L-0000000000e4",
            repos: ["local/unknown-12345678"],
          }),
        ],
        repoDestination: (repoKey) => (repoKey === REPO_KEY ? "acme" : null),
      }),
    );
    deepStrictEqual(
      view.common.map((item) => item.entry.id),
      ["L-0000000000e1", "L-0000000000e2"],
    );
    strictEqual(
      view.suppressed.filter((item) => item.reason === "foreign-source").length,
      2,
    );
  });

  it("keeps explicit global common but not repo-derived common when blocked", () => {
    const view = readEffectiveLearnings(
      inputOf({
        route: blocked,
        sourceRepo: null,
        destinationId: null,
        shared: "not-routed",
        classifiedDestinationId: null,
        catalog: null,
        localCommon: [
          localEntry({ id: "L-0000000000f1", repos: [] }),
          localEntry({ id: "L-0000000000f2", repos: [REPO_KEY] }),
        ],
      }),
    );
    deepStrictEqual(
      view.common.map((item) => item.entry.id),
      ["L-0000000000f1"],
    );
  });

  it("reads local entries on a local-only route without shared data", () => {
    const view = readEffectiveLearnings(
      inputOf({
        route: localOnly,
        catalog: snapshotOf([entryOf()]),
        localRepo: [localEntry({ id: "L-0000000000ab" })],
      }),
    );
    strictEqual(view.sharedApplied, false);
    strictEqual(view.repo.length, 1);
    strictEqual(view.repo[0]?.source, "local");
  });

  it("keeps both entries and marks ambiguity on a local/shared id collision", () => {
    const view = readEffectiveLearnings(
      inputOf({
        localRepo: [localEntry({ id: ALIAS_SHARED_ID })],
        catalog: snapshotOf([entryOf({ sharedId: ALIAS_SHARED_ID })]),
      }),
    );
    strictEqual(view.repo.length, 2);
    deepStrictEqual(view.ambiguousIds, [ALIAS_SHARED_ID]);
    // 参照自体は落とさない（明示の宛先が要る、という印だけを持つ）
    strictEqual(view.refs.get(ALIAS_SHARED_ID)?.destinationId, "acme");
  });
});

describe("readCachedGeneration", () => {
  const home = (): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "effective-view-")));
    roots.push(dir);
    return dir;
  };

  it("reads the generation J3 wrote", async () => {
    const root = home();
    const written = await writeGeneration(
      { home: root, now: () => new Date("2026-05-05T01:02:03.456Z") },
      {
        destinationId: "acme",
        policyHash: POLICY_HASH,
        catalogCommit: TIP,
        catalog: snapshotOf([entryOf()]),
      },
    );
    ok(written.ok);
    const read = readCachedGeneration({
      home: root,
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    if (!read.ok) throw new Error(`unexpected: ${read.reason}`);
    strictEqual(read.generation.catalog.entries.length, 1);
    strictEqual(read.generation.catalogCommit, TIP);
  });

  it("rejects another policy and a tampered entry file", async () => {
    const root = home();
    const written = await writeGeneration(
      { home: root },
      {
        destinationId: "acme",
        policyHash: POLICY_HASH,
        catalogCommit: TIP,
        catalog: snapshotOf([entryOf()]),
      },
    );
    ok(written.ok);
    strictEqual(
      readCachedGeneration({
        home: root,
        destinationId: "acme",
        policyHash: "f".repeat(64),
      }).ok,
      false,
    );

    const paths = destinationPaths(root, "acme");
    if (!paths.ok) throw new Error("expected paths");
    const entryPath = join(
      paths.paths.cache,
      "generations",
      written.generation.generationId,
      "learnings",
      "entries",
      `${CANONICAL_SHARED_ID}.md`,
    );
    writeFileSync(entryPath, "tampered\n");
    const tampered = readCachedGeneration({
      home: root,
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    strictEqual(tampered.ok, false);
  });

  it("rejects a malformed state or receipt in an otherwise valid generation", async () => {
    const root = home();
    const written = await writeGeneration(
      { home: root },
      {
        destinationId: "acme",
        policyHash: POLICY_HASH,
        catalogCommit: TIP,
        catalog: snapshotOf([entryOf()]),
      },
    );
    ok(written.ok);
    const paths = destinationPaths(root, "acme");
    if (!paths.ok) throw new Error("expected paths");
    const statePath = join(
      paths.paths.cache,
      "generations",
      written.generation.generationId,
      "learnings",
      "state.json",
    );
    writeFileSync(statePath, '{"version": 1}');
    strictEqual(
      readCachedGeneration({
        home: root,
        destinationId: "acme",
        policyHash: POLICY_HASH,
      }).ok,
      false,
    );
  });

  it("rejects a symlink on the entries parent directory", async () => {
    const root = home();
    const written = await writeGeneration(
      { home: root },
      {
        destinationId: "acme",
        policyHash: POLICY_HASH,
        catalogCommit: TIP,
        catalog: snapshotOf([entryOf()]),
      },
    );
    ok(written.ok);
    const paths = destinationPaths(root, "acme");
    if (!paths.ok) throw new Error("expected paths");
    const learnings = join(
      paths.paths.cache,
      "generations",
      written.generation.generationId,
      "learnings",
    );
    const entries = join(learnings, "entries");
    const moved = `${entries}-real`;
    const { renameSync } = await import("node:fs");
    renameSync(entries, moved);
    symlinkSync(moved, entries);
    strictEqual(
      readCachedGeneration({
        home: root,
        destinationId: "acme",
        policyHash: POLICY_HASH,
      }).ok,
      false,
    );
  });

  it("refuses a generation reached through a symlinked ancestor", async () => {
    const root = home();
    const written = await writeGeneration(
      { home: root },
      {
        destinationId: "acme",
        policyHash: POLICY_HASH,
        catalogCommit: TIP,
        catalog: snapshotOf([entryOf()]),
      },
    );
    ok(written.ok);
    const paths = destinationPaths(root, "acme");
    if (!paths.ok) throw new Error("expected paths");
    const generations = join(paths.paths.cache, "generations");
    const moved = `${generations}-real`;
    const { renameSync } = await import("node:fs");
    renameSync(generations, moved);
    symlinkSync(moved, generations);
    ok(lstatSync(generations).isSymbolicLink());
    strictEqual(
      readCachedGeneration({
        home: root,
        destinationId: "acme",
        policyHash: POLICY_HASH,
      }).ok,
      false,
    );
  });

  it("keeps the local view when the cache is invalid", () => {
    const root = home();
    mkdirSync(
      join(root, ".local", "share", "agent-collection", "acme", "cache"),
      {
        recursive: true,
      },
    );
    writeFileSync(
      join(
        root,
        ".local",
        "share",
        "agent-collection",
        "acme",
        "cache",
        "current.json",
      ),
      "{not json",
    );
    const view = loadEffectiveLearnings({
      home: root,
      cwd: root,
      repoKey: REPO_KEY,
      machineId: null,
      runGit: () => ({
        ok: true,
        stdout: "https://github.com/berlysia/dotfiles.git",
      }),
      readLocalRepo: () => [localEntry({ id: "L-0000000000aa" })],
      readLocalCommon: () => [],
    });
    strictEqual(view.sharedApplied, false);
    deepStrictEqual(
      view.repo.map((item) => item.entry.id),
      ["L-0000000000aa"],
    );
  });
});

describe("readDestinationPending", () => {
  const home = (): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "effective-pending-")));
    roots.push(dir);
    return dir;
  };

  it("reads every pending event and keeps a late withdraw", () => {
    const root = home();
    const paths = outboxPaths(root, "acme");
    if (!paths.ok) throw new Error("expected paths");
    for (let index = 1; index <= 205; index++) {
      const event = makePutEvent({
        eventId: makeUuid(1000 + index),
        sequence: index,
        previousEventId: index === 1 ? null : makeUuid(1000 + index - 1),
        targetSharedId: CANONICAL_SHARED_ID,
        payload: { ...defaultPutPayload(), title: `pending ${index}` },
        expected: { kind: "revision", value: 1 },
      });
      ok(writeOutboxEvent(paths.paths, event).ok);
    }
    const withdraw = makeWithdrawEvent({
      eventId: makeUuid(5000),
      sequence: 206,
      previousEventId: makeUuid(1000 + 205),
      targetSharedId: CANONICAL_SHARED_ID,
      expected: { kind: "revision", value: 1 },
    });
    ok(writeOutboxEvent(paths.paths, withdraw).ok);

    const read = readDestinationPending({
      home: root,
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    if (read.kind !== "ok") throw new Error(`unexpected: ${read.kind}`);
    strictEqual(read.events.length, 206);

    const view = readEffectiveLearnings(
      inputOf({
        pending: read as { kind: "ok"; events: readonly CollectionEvent[] },
        catalog: snapshotOf([entryOf()]),
      }),
    );
    strictEqual(view.repo.length, 0);
    strictEqual(
      view.suppressed.some((item) => item.reason === "pending-withdraw"),
      true,
    );
  });

  it("fails closed when one pending file is corrupt", () => {
    const root = home();
    const paths = outboxPaths(root, "acme");
    if (!paths.ok) throw new Error("expected paths");
    ok(
      writeOutboxEvent(paths.paths, makePutEvent({ eventId: makeUuid(6001) }))
        .ok,
    );
    mkdirSync(paths.paths.pending, { recursive: true });
    writeFileSync(
      join(paths.paths.pending, `${makeUuid(6002)}.json`),
      "{broken",
    );
    const read = readDestinationPending({
      home: root,
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    strictEqual(read.kind, "invalid");
  });

  it("reports an empty set when the destination has no outbox", () => {
    const root = home();
    deepStrictEqual(
      readDestinationPending({
        home: root,
        destinationId: "acme",
        policyHash: POLICY_HASH,
      }),
      { kind: "ok", events: [] },
    );
  });
});

it("preserves same-origin local data if pending cannot be read", () => {
  const view = readEffectiveLearnings(
    inputOf({
      localRepo: [localEntry()],
      catalog: snapshotOf([entryOf()]),
      pending: { kind: "invalid" },
      shared: "pending-invalid",
    }),
  );
  strictEqual(view.sharedApplied, false);
  strictEqual(view.repo[0]?.source, "local");
  strictEqual(view.repo[0]?.entry.body, "ローカルの本文。");
});

it("does not mark a deduplicated same-origin local id as ambiguous", () => {
  const view = readEffectiveLearnings(
    inputOf({
      localRepo: [localEntry({ id: CANONICAL_SHARED_ID })],
      catalog: snapshotOf(
        [entryOf()],
        stateOf({
          origins: [
            {
              machineId: MACHINE_ID,
              repoKey: REPO_KEY,
              localId: CANONICAL_SHARED_ID,
              sharedId: CANONICAL_SHARED_ID,
            },
          ],
        }),
      ),
    }),
  );
  strictEqual(view.repo.length, 1);
  deepStrictEqual(view.ambiguousIds, []);
});

it("reads no-sync for current source and each common origin without hiding local repo data", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "effective-no-sync-")));
  roots.push(home);
  mkdirSync(join(home, ".config/agent-collection"), { recursive: true });
  writeFileSync(
    join(home, ".config/agent-collection/config.json"),
    JSON.stringify(personalTokenConfigDocument()),
  );
  const loaded = loadCollectionConfig({ home, io: collectionFileIo });
  if (!loaded.ok) throw new Error(loaded.reason);
  const destination = loaded.config.destinations.find(
    (item) => item.id === "personal",
  );
  if (!destination) throw new Error("missing personal");
  ok(
    (
      await writeGeneration(
        { home },
        {
          destinationId: "personal",
          policyHash: destination.policyHash,
          catalogCommit: TIP,
          catalog: snapshotOf([entryOf()], stateOf(), [], "personal"),
        },
      )
    ).ok,
  );
  const read = () =>
    loadEffectiveLearnings({
      home,
      cwd: home,
      repoKey: REPO_KEY,
      machineId: MACHINE_ID,
      runGit: () => ({ ok: true, stdout: `https://${REPO_KEY}.git` }),
      readLocalRepo: () => [localEntry()],
      readLocalCommon: () => [
        localEntry({ id: "L-0000000000fa", repos: [REPO_KEY, OTHER_REPO] }),
      ],
    });
  strictEqual(read().sharedApplied, true);
  strictEqual(read().common.length, 1);
  writeFileSync(
    collectionNoSyncPath(home),
    JSON.stringify({ version: 1, repos: [OTHER_REPO] }),
  );
  strictEqual(read().sharedApplied, true);
  strictEqual(read().common.length, 0);
  writeFileSync(
    collectionNoSyncPath(home),
    JSON.stringify({ version: 1, repos: [REPO_KEY] }),
  );
  strictEqual(read().sharedApplied, false);
  strictEqual(read().repo[0]?.source, "local");
  writeFileSync(collectionNoSyncPath(home), "{broken");
  strictEqual(read().route.kind, "blocked");
  strictEqual(read().repo[0]?.source, "local");
});
