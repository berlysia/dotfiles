import { realpathSync } from "node:fs";
import { deepStrictEqual, rejects, strictEqual } from "node:assert";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import type {
  CatalogEntry,
  CatalogSnapshot,
} from "../../lib/agent-collection/catalog-format.ts";
import {
  generationIdFor,
  listGenerations,
  nodeCacheFs,
  readGeneration,
  readStatus,
  recordReceiveFailure,
  writeGeneration,
  type CacheFs,
} from "../../lib/agent-collection/cache.ts";
import { destinationPaths } from "../../lib/agent-collection/paths.ts";
import {
  LEARNINGS_CATALOG_BRANCH,
  type CatalogState,
  type CollectionReceipt,
} from "../../lib/agent-collection/types.ts";
import {
  CANONICAL_SHARED_ID,
  POLICY_HASH,
  REPO_KEY,
  makeUuid,
} from "../support/agent-collection-fixtures.ts";

const temp = realpathSync(
  mkdtempSync(join(tmpdir(), "agent-collection-cache-")),
);
after(() => rmSync(temp, { recursive: true, force: true }));

const NOW = new Date("2026-05-05T01:02:03.456Z");
const TIP = "a".repeat(40);
const OTHER_TIP = "b".repeat(40);
const OTHER_POLICY = "f".repeat(64);

function entry(revision = 1): CatalogEntry {
  return {
    sharedId: CANONICAL_SHARED_ID,
    revision,
    sourceRepo: REPO_KEY,
    title: "見出し",
    body: "本文。",
    updated: "2026-10-15T01:02:03Z",
    src: null,
    why: null,
    on: null,
  };
}

function emptyState(): CatalogState {
  return {
    version: 1,
    origins: [],
    aliases: [],
    tombstones: [],
    processedEvents: [],
  };
}

function snapshot(tip = TIP, destinationId = "acme"): CatalogSnapshot {
  return {
    destinationId,
    ref: LEARNINGS_CATALOG_BRANCH,
    tip,
    entries: [entry()],
    state: emptyState(),
    receipts: [],
  };
}

function deps(fs?: CacheFs) {
  return {
    home: temp,
    now: () => NOW,
    ...(fs === undefined ? {} : { fs }),
  };
}

function cacheDirOf(destinationId = "acme"): string {
  const paths = destinationPaths(temp, destinationId);
  if (!paths.ok) throw new Error("bad destination id");
  return paths.paths.cache;
}

function failingFs(
  shouldFail: (from: string, to: string) => boolean,
  calls: { renames: [string, string][] } = { renames: [] },
): CacheFs {
  return {
    ...nodeCacheFs,
    rename: async (from, to) => {
      calls.renames.push([from, to]);
      if (shouldFail(from, to)) throw new Error("simulated interruption");
      await nodeCacheFs.rename(from, to);
    },
  };
}

describe("agent-collection cache", () => {
  it("検証済み世代を書き、内包する catalog をそのまま読み戻す", async () => {
    const written = await writeGeneration(deps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(),
    });
    if (!written.ok) throw new Error(`unexpected: ${written.reason}`);
    strictEqual(
      written.generation.generationId,
      generationIdFor("acme", POLICY_HASH, TIP),
    );
    strictEqual(written.generation.receivedAt, "2026-05-05T01:02:03Z");

    const read = await readGeneration(deps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
    });
    if (!read.ok) throw new Error(`unexpected: ${read.reason}`);
    strictEqual(read.generation.catalogCommit, TIP);
    deepStrictEqual(read.generation.catalog.entries, snapshot().entries);
    strictEqual(read.generation.catalog.destinationId, "acme");

    const status = await readStatus(deps(), "acme");
    strictEqual(
      status.lastSuccess?.generationId,
      written.generation.generationId,
    );
    strictEqual(status.lastSuccess?.catalogCommit, TIP);

    // 内容は宛先の cache ディレクトリの中だけに置く。
    const generations = await listGenerations(deps(), "acme");
    deepStrictEqual(generations, [written.generation.generationId]);
    strictEqual(
      cacheDirOf().startsWith(
        join(temp, ".local", "share", "agent-collection"),
      ),
      true,
    );
  });

  it("policyHash が変わった旧 cache を読まない", async () => {
    const written = await writeGeneration(deps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(),
    });
    strictEqual(written.ok, true);
    const read = await readGeneration(deps(), {
      destinationId: "acme",
      policyHash: OTHER_POLICY,
    });
    strictEqual(read.ok, false);
    if (!read.ok) strictEqual(read.reason, "policy-mismatch");
  });

  it("同じ commit の再受信は同じ世代を使い、世代を増やさない", async () => {
    const first = await writeGeneration(deps(), {
      destinationId: "personal",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "personal"),
    });
    const second = await writeGeneration(deps(), {
      destinationId: "personal",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "personal"),
    });
    if (!first.ok || !second.ok)
      throw new Error("unexpected cache write failure");
    strictEqual(first.generation.generationId, second.generation.generationId);
    deepStrictEqual(await listGenerations(deps(), "personal"), [
      first.generation.generationId,
    ]);
  });

  it("世代の差し替え前に止まっても旧世代を残す", async () => {
    const written = await writeGeneration(deps(), {
      destinationId: "stopped",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "stopped"),
    });
    if (!written.ok) throw new Error("unexpected cache write failure");

    const calls = { renames: [] as [string, string][] };
    const failing = failingFs(
      (from, to) => from.includes("tmp-") && to.includes("generations"),
      calls,
    );
    const failed = await writeGeneration(deps(failing), {
      destinationId: "stopped",
      policyHash: POLICY_HASH,
      catalogCommit: OTHER_TIP,
      catalog: snapshot(OTHER_TIP, "stopped"),
    });
    strictEqual(failed.ok, false);
    if (!failed.ok) strictEqual(failed.reason, "io");

    // 旧世代は current のまま読める。
    const read = await readGeneration(deps(), {
      destinationId: "stopped",
      policyHash: POLICY_HASH,
    });
    if (!read.ok) throw new Error(`old generation lost: ${read.reason}`);
    strictEqual(read.generation.catalogCommit, TIP);

    // 中断した一時ディレクトリは残さない。
    const generations = await listGenerations(deps(), "stopped");
    deepStrictEqual(generations, [written.generation.generationId]);
  });

  it("current の差し替えに失敗しても旧世代を指したままにする", async () => {
    const written = await writeGeneration(deps(), {
      destinationId: "pointer",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "pointer"),
    });
    if (!written.ok) throw new Error("unexpected cache write failure");

    const failing = failingFs((_from, to) => to.endsWith("current.json"));
    const failed = await writeGeneration(deps(failing), {
      destinationId: "pointer",
      policyHash: POLICY_HASH,
      catalogCommit: OTHER_TIP,
      catalog: snapshot(OTHER_TIP, "pointer"),
    });
    strictEqual(failed.ok, false);

    const read = await readGeneration(deps(), {
      destinationId: "pointer",
      policyHash: POLICY_HASH,
    });
    if (!read.ok) throw new Error(`old generation lost: ${read.reason}`);
    strictEqual(read.generation.catalogCommit, TIP);
  });

  it("壊れた世代の中身を有効値にしない", async () => {
    const written = await writeGeneration(deps(), {
      destinationId: "tampered",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "tampered"),
    });
    if (!written.ok) throw new Error("unexpected cache write failure");
    const paths = destinationPaths(temp, "tampered");
    if (!paths.ok) throw new Error("bad destination id");
    const entryPath = join(
      paths.paths.cache,
      "generations",
      written.generation.generationId,
      "learnings",
      "entries",
      `${CANONICAL_SHARED_ID}.md`,
    );
    await nodeCacheFs.writeFile(entryPath, "壊れた本文");
    const read = await readGeneration(deps(), {
      destinationId: "tampered",
      policyHash: POLICY_HASH,
    });
    strictEqual(read.ok, false);
    if (!read.ok) strictEqual(read.reason, "invalid");

    // 壊れた世代を指したままでも current.json は消さない（status で観測可能）。
    strictEqual(
      await nodeCacheFs
        .readFile(join(paths.paths.cache, "current.json"))
        .then(() => true),
      true,
    );
  });

  it("失敗理由を残し、最後の成功を消さない", async () => {
    const written = await writeGeneration(deps(), {
      destinationId: "status",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "status"),
    });
    if (!written.ok) throw new Error("unexpected cache write failure");
    await recordReceiveFailure(deps(), {
      destinationId: "status",
      reason: "capacity-exceeded: catalog 16MiB",
    });
    const status = await readStatus(deps(), "status");
    strictEqual(status.lastSuccess?.catalogCommit, TIP);
    strictEqual(status.lastFailure?.reason, "capacity-exceeded: catalog 16MiB");
    strictEqual(status.lastFailure?.at, "2026-05-05T01:02:03Z");
  });

  it("対応の崩れた aggregate は世代にしない", async () => {
    const receipt: CollectionReceipt = {
      outcome: "accepted",
      eventId: makeUuid(801),
      sharedId: CANONICAL_SHARED_ID,
      revision: 1,
    };
    const inconsistent: CatalogSnapshot = {
      ...snapshot(),
      receipts: [receipt],
    };
    const result = await writeGeneration(deps(), {
      destinationId: "inconsistent",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: { ...inconsistent, destinationId: "inconsistent" },
    });
    strictEqual(result.ok, false);
    if (!result.ok) strictEqual(result.reason, "inconsistent");
    strictEqual((await listGenerations(deps(), "inconsistent")).length, 0);
  });

  it("destination が違う aggregate をそのまま保存しない", async () => {
    const result = await writeGeneration(deps(), {
      destinationId: "acme",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "personal"),
    });
    strictEqual(result.ok, false);
    if (!result.ok) strictEqual(result.reason, "mismatch");
  });
});

describe("agent-collection cache durability and containment", () => {
  it("中断後に時刻が変わって再実行しても同じ世代を再利用し、保存済み receivedAt を保つ", async () => {
    const destinationId = "retry";
    const input = {
      destinationId,
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, destinationId),
    };
    const blocked = failingFs((_from, to) => to.endsWith("current.json"));
    const interrupted = await writeGeneration(deps(blocked), input);
    strictEqual(interrupted.ok, false);
    const later = new Date("2026-06-06T02:03:04.000Z");
    const retried = await writeGeneration(
      { home: temp, now: () => later },
      input,
    );
    if (!retried.ok) throw new Error("retry failed: " + retried.reason);
    strictEqual(retried.generation.receivedAt, "2026-05-05T01:02:03Z");
    strictEqual(retried.generation.catalogCommit, TIP);
    const stored = await readGeneration(
      { home: temp, now: () => later },
      { destinationId, policyHash: POLICY_HASH },
    );
    if (!stored.ok) throw new Error("read failed: " + stored.reason);
    strictEqual(stored.generation.receivedAt, "2026-05-05T01:02:03Z");
  });

  it("同じ tip を同時に書いても壊れず、同じ世代に収束する", async () => {
    const destinationId = "concurrent";
    const input = {
      destinationId,
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, destinationId),
    };
    const [first, second] = await Promise.all([
      writeGeneration(deps(), input),
      writeGeneration(deps(), input),
    ]);
    if (!first.ok || !second.ok) throw new Error("concurrent write failed");
    strictEqual(first.generation.generationId, second.generation.generationId);
    strictEqual(first.generation.receivedAt, second.generation.receivedAt);
    deepStrictEqual(await listGenerations(deps(), destinationId), [
      first.generation.generationId,
    ]);
    const read = await readGeneration(deps(), {
      destinationId,
      policyHash: POLICY_HASH,
    });
    if (!read.ok) throw new Error("read failed: " + read.reason);
    strictEqual(read.generation.catalogCommit, TIP);
  });

  it("既存世代の中身が壊れていたら再利用せず失敗する", async () => {
    const destinationId = "corrupt";
    const input = {
      destinationId,
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, destinationId),
    };
    const written = await writeGeneration(deps(), input);
    if (!written.ok) throw new Error("initial write failed");
    const paths = destinationPaths(temp, destinationId);
    if (!paths.ok) throw new Error("bad destination id");
    const entryPath = join(
      paths.paths.cache,
      "generations",
      written.generation.generationId,
      "learnings",
      "entries",
      CANONICAL_SHARED_ID + ".md",
    );
    await nodeCacheFs.writeFile(entryPath, "差し替えられた本文");
    const later = new Date("2026-07-07T03:04:05.000Z");
    const retried = await writeGeneration(
      { home: temp, now: () => later },
      input,
    );
    strictEqual(retried.ok, false);
  });

  it("pointer 差し替え後の status 失敗を receive 失敗として扱わない", async () => {
    const destinationId = "statusfail";
    const blocked = failingFs((_from, to) => to.endsWith("status.json"));
    const result = await writeGeneration(deps(blocked), {
      destinationId,
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, destinationId),
    });
    strictEqual(result.ok, true);
    if (!result.ok) return;
    strictEqual(result.statusRecorded, false);
    const read = await readGeneration(deps(), {
      destinationId,
      policyHash: POLICY_HASH,
    });
    if (!read.ok) throw new Error("pointer did not commit: " + read.reason);
    strictEqual(read.generation.catalogCommit, TIP);
  });

  it("16MiB を超える catalog を永続化前に拒否し、旧 cache を残す", async () => {
    const destinationId = "oversize";
    const good = await writeGeneration(deps(), {
      destinationId,
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, destinationId),
    });
    if (!good.ok) throw new Error("initial write failed");
    const big = { ...entry(), body: "x".repeat(16 * 1024 * 1024 + 1) };
    const rejected = await writeGeneration(deps(), {
      destinationId,
      policyHash: POLICY_HASH,
      catalogCommit: OTHER_TIP,
      catalog: { ...snapshot(OTHER_TIP, destinationId), entries: [big] },
    });
    strictEqual(rejected.ok, false);
    if (!rejected.ok) strictEqual(rejected.reason, "oversize");
    const read = await readGeneration(deps(), {
      destinationId,
      policyHash: POLICY_HASH,
    });
    if (!read.ok) throw new Error("old cache lost: " + read.reason);
    strictEqual(read.generation.catalogCommit, TIP);
    deepStrictEqual(await listGenerations(deps(), destinationId), [
      good.generation.generationId,
    ]);
  });
  it("cache ディレクトリや世代が symlink なら書かず・読まない", async () => {
    const victim = join(temp, "victim-dir");
    mkdirSync(victim, { recursive: true });
    const paths = destinationPaths(temp, "symlinked");
    if (!paths.ok) throw new Error("bad destination id");
    mkdirSync(dirname(paths.paths.cache), { recursive: true });
    symlinkSync(victim, paths.paths.cache);
    const written = await writeGeneration(deps(), {
      destinationId: "symlinked",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "symlinked"),
    });
    strictEqual(written.ok, false);
    deepStrictEqual(readdirSync(victim), []);
    const real = await writeGeneration(deps(), {
      destinationId: "symlink-generation",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "symlink-generation"),
    });
    if (!real.ok) throw new Error("write failed");
    const realPaths = destinationPaths(temp, "symlink-generation");
    if (!realPaths.ok) throw new Error("bad destination id");
    const generationDir = join(
      realPaths.paths.cache,
      "generations",
      real.generation.generationId,
    );
    const moved = generationDir + ".moved";
    renameSync(generationDir, moved);
    symlinkSync(moved, generationDir);
    const read = await readGeneration(deps(), {
      destinationId: "symlink-generation",
      policyHash: POLICY_HASH,
    });
    strictEqual(read.ok, false);
  });
});

describe("agent-collection cache parent containment and commit point", () => {
  it("親ディレクトリの symlink（generations / learnings）を辿らない", async () => {
    const victim = join(temp, "parent-victim");
    mkdirSync(victim, { recursive: true });
    const paths = destinationPaths(temp, "parent-symlink");
    if (!paths.ok) throw new Error("bad destination id");
    mkdirSync(paths.paths.cache, { recursive: true });
    symlinkSync(victim, join(paths.paths.cache, "generations"));
    const written = await writeGeneration(deps(), {
      destinationId: "parent-symlink",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "parent-symlink"),
    });
    strictEqual(written.ok, false);
    deepStrictEqual(readdirSync(victim), []);
    const read = await readGeneration(deps(), {
      destinationId: "parent-symlink",
      policyHash: POLICY_HASH,
    });
    strictEqual(read.ok, false);

    const real = await writeGeneration(deps(), {
      destinationId: "nested-symlink",
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, "nested-symlink"),
    });
    if (!real.ok) throw new Error("write failed");
    const realPaths = destinationPaths(temp, "nested-symlink");
    if (!realPaths.ok) throw new Error("bad destination id");
    const generationDir = join(
      realPaths.paths.cache,
      "generations",
      real.generation.generationId,
    );
    const escapeTarget = join(temp, "nested-victim");
    const movedLearnings = join(temp, "nested-moved");
    // symlink の先に「読めてしまう」完全な内容を置く（葉の lstat だけでは防げない）。
    mkdirSync(join(escapeTarget, "entries"), { recursive: true });
    mkdirSync(join(escapeTarget, "receipts"), { recursive: true });
    renameSync(join(generationDir, "learnings"), movedLearnings);
    copyFileSync(
      join(movedLearnings, "state.json"),
      join(escapeTarget, "state.json"),
    );
    copyFileSync(
      join(movedLearnings, "entries", CANONICAL_SHARED_ID + ".md"),
      join(escapeTarget, "entries", CANONICAL_SHARED_ID + ".md"),
    );
    symlinkSync(escapeTarget, join(generationDir, "learnings"));
    const nested = await readGeneration(deps(), {
      destinationId: "nested-symlink",
      policyHash: POLICY_HASH,
    });
    strictEqual(nested.ok, false);
  });

  it("lstatKind は ENOENT だけを missing とし、他の失敗を missing にしない", async () => {
    const plain = join(temp, "plain-file");
    await nodeCacheFs.writeFile(plain, "x");
    strictEqual(
      await nodeCacheFs.lstatKind(join(temp, "no-such-entry")),
      "missing",
    );
    strictEqual(await nodeCacheFs.lstatKind(join(plain, "child")), "other");
    await rejects(nodeCacheFs.syncDir(join(temp, "no-such-dir")));
  });

  it("pointer 差し替え後の directory fsync 失敗で旧 cache を残したと偽らない", async () => {
    const destinationId = "pointer-durability";
    const paths = destinationPaths(temp, destinationId);
    if (!paths.ok) throw new Error("bad destination id");
    const first = await writeGeneration(deps(), {
      destinationId,
      policyHash: POLICY_HASH,
      catalogCommit: TIP,
      catalog: snapshot(TIP, destinationId),
    });
    if (!first.ok) throw new Error("initial write failed");
    const unsynced: CacheFs = {
      ...nodeCacheFs,
      syncDir: async (path) => {
        if (path === paths.paths.cache)
          throw Object.assign(new Error("EIO"), { code: "EIO" });
        await nodeCacheFs.syncDir(path);
      },
    };
    const second = await writeGeneration(deps(unsynced), {
      destinationId,
      policyHash: POLICY_HASH,
      catalogCommit: OTHER_TIP,
      catalog: snapshot(OTHER_TIP, destinationId),
    });
    strictEqual(second.ok, true);
    if (second.ok) strictEqual(second.pointerDurable, false);
    const read = await readGeneration(deps(), {
      destinationId,
      policyHash: POLICY_HASH,
    });
    if (!read.ok)
      throw new Error("pointer changed but unreadable: " + read.reason);
    strictEqual(read.generation.catalogCommit, OTHER_TIP);
  });
});
