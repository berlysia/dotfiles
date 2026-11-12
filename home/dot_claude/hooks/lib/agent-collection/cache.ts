// 受信した catalog の cache。J3 が 1 世代の型を所有し、J6 はこの型だけを読む。
// 内包する catalog は J1 の CatalogSnapshot（形は変えない）。
//
// - 内容は宛先ごとの `generations/<generationId>/` に、catalog branch と同じ
//   相対パスで書く。完成してから `current.json` を原子的に差し替える。
// - 中断・破損・上限超過では旧世代を消さない（current.json を触らない）。
// - 読むときも parseCatalogTree を通し、対応の崩れた世代を有効値にしない。
// - 最後に成功した受信と失敗理由を status.json に残す。
import { createHash, randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  serializeCatalogEntry,
  serializeCatalogState,
  type CatalogSnapshot,
} from "./catalog-format.ts";
import {
  LEARNINGS_CATALOG_STATE_PATH,
  destinationPaths,
  learningsCatalogEntryPath,
  learningsCatalogReceiptPath,
} from "./paths.ts";
import {
  parseCatalogTree,
  validateCatalogConsistency,
  type CatalogTreeError,
} from "./remote-tree.ts";
import {
  CATALOG_MAX_BYTES,
  DESTINATION_ID_PATTERN,
  LEARNINGS_CATALOG_BRANCH,
  POLICY_HASH_PATTERN,
  SOURCE_COMMIT_PATTERN,
  TIMESTAMP_PATTERN,
  type CollectionReceipt,
  type RemoteTreeRecord,
} from "./types.ts";
export const CACHE_VERSION = 1 as const;
const MANIFEST_NAME = "manifest.json";
const POINTER_NAME = "current.json";
const STATUS_NAME = "status.json";
const GENERATION_ID_PATTERN = /^[0-9a-f]{32}$/;

/** cache が保持する 1 世代。J6 はこの型を読み取りに使う。 */
export type CacheGeneration = {
  version: typeof CACHE_VERSION;
  generationId: string;
  destinationId: string;
  policyHash: string;
  /** 取得した catalog commit。 */
  catalogCommit: string;
  /** 取得時刻（秒までの UTC）。 */
  receivedAt: string;
  catalog: CatalogSnapshot;
};

export type ReceiveStatus = {
  version: typeof CACHE_VERSION;
  lastSuccess: {
    generationId: string;
    catalogCommit: string;
    receivedAt: string;
  } | null;
  lastFailure: { at: string; reason: string } | null;
};

type CacheManifest = {
  version: typeof CACHE_VERSION;
  generationId: string;
  destinationId: string;
  policyHash: string;
  catalogCommit: string;
  receivedAt: string;
  files: readonly string[];
};

/** cache の読み書き境界。テストは rename 直前で止める wrapper を差し込む。 */
export type CacheFsKind =
  | "missing"
  | "file"
  | "symlink"
  | "directory"
  | "other";

export type CacheFs = {
  lstatKind: (path: string) => Promise<CacheFsKind>;
  mkdir: (path: string) => Promise<void>;
  readFile: (path: string) => Promise<Uint8Array>;
  writeFile: (path: string, data: Uint8Array | string) => Promise<void>;
  readdir: (path: string) => Promise<string[]>;
  rename: (from: string, to: string) => Promise<void>;
  remove: (path: string) => Promise<void>;
  syncFile: (path: string) => Promise<void>;
  syncDir: (path: string) => Promise<void>;
};

export const nodeCacheFs: CacheFs = {
  lstatKind: async (path) => {
    try {
      const stats = await lstat(path);
      if (stats.isSymbolicLink()) return "symlink";
      if (stats.isDirectory()) return "directory";
      if (stats.isFile()) return "file";
      return "other";
    } catch (error) {
      // 存在しない場合だけ missing。EACCES/EIO/ENOTDIR 等を missing に潰さない。
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" ? "missing" : "other";
    }
  },
  mkdir: async (path) => {
    await mkdir(path, { recursive: true, mode: 0o700 });
  },
  readFile: async (path) => readFile(path),
  writeFile: async (path, data) => {
    await writeFile(path, data, { mode: 0o600 });
  },
  readdir: async (path) => readdir(path),
  rename: async (from, to) => {
    await rename(from, to);
  },
  remove: async (path) => {
    await rm(path, { recursive: true, force: true });
  },
  syncFile: async (path) => {
    const handle = await open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  syncDir: async (path) => {
    try {
      const handle = await open(path, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      // ディレクトリの fsync を許さない環境（一部の FS / Windows）だけを許容し、
      // 実際の I/O 失敗は握り潰さない。
      // ディレクトリ fsync が未対応の platform だけを許容する。EPERM/EBADF などは
      // 実際の失敗として扱い、握り潰さない。
      const code = (error as NodeJS.ErrnoException).code;
      if (
        code === "EINVAL" ||
        code === "ENOTSUP" ||
        code === "EISDIR" ||
        code === "ENOSYS"
      )
        return;
      throw error;
    }
  },
};

export type CacheDeps = {
  home: string;
  fs?: CacheFs;
  now?: () => Date;
};

const fsOf = (deps: CacheDeps): CacheFs => deps.fs ?? nodeCacheFs;
const nowOf = (deps: CacheDeps): (() => Date) => deps.now ?? (() => new Date());

/** ISO 文字列を秒までの UTC に落とす（TIMESTAMP_PATTERN に合わせる）。 */
export function timestampOf(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function generationIdFor(
  destinationId: string,
  policyHash: string,
  catalogCommit: string,
): string {
  return createHash("sha256")
    .update(`${destinationId}\n${policyHash}\n${catalogCommit}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

function canonicalReceipt(receipt: CollectionReceipt): Record<string, unknown> {
  if (receipt.outcome === "accepted")
    return {
      outcome: receipt.outcome,
      eventId: receipt.eventId,
      sharedId: receipt.sharedId,
      revision: receipt.revision,
    };
  if (receipt.outcome === "conflict")
    return {
      outcome: receipt.outcome,
      eventId: receipt.eventId,
      expected:
        receipt.expected.kind === "revision"
          ? { kind: "revision", value: receipt.expected.value }
          : receipt.expected.kind === "after-event"
            ? { kind: "after-event", eventId: receipt.expected.eventId }
            : { kind: "absent" },
      currentRevision: receipt.currentRevision,
    };
  if (receipt.outcome === "deferred")
    return {
      outcome: receipt.outcome,
      eventId: receipt.eventId,
      missingEventId: receipt.missingEventId,
    };
  return receipt.reason === "merged-id"
    ? {
        outcome: receipt.outcome,
        eventId: receipt.eventId,
        reason: receipt.reason,
        canonicalId: receipt.canonicalId,
      }
    : {
        outcome: receipt.outcome,
        eventId: receipt.eventId,
        reason: receipt.reason,
      };
}

type CatalogFiles = Map<string, Uint8Array>;

function catalogFiles(catalog: CatalogSnapshot): CatalogFiles | null {
  const files: CatalogFiles = new Map();
  for (const entry of catalog.entries) {
    const path = learningsCatalogEntryPath(entry.sharedId);
    if (!path.ok) return null;
    files.set(path.path, Buffer.from(serializeCatalogEntry(entry), "utf8"));
  }
  for (const receipt of catalog.receipts) {
    const path = learningsCatalogReceiptPath(receipt.eventId);
    if (!path.ok) return null;
    files.set(
      path.path,
      Buffer.from(`${JSON.stringify(canonicalReceipt(receipt))}\n`, "utf8"),
    );
  }
  files.set(
    LEARNINGS_CATALOG_STATE_PATH,
    Buffer.from(serializeCatalogState(catalog.state), "utf8"),
  );
  return files;
}

async function writeAtomic(
  fs: CacheFs,
  path: string,
  text: string,
): Promise<void> {
  const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
  await fs.writeFile(tmp, text);
  await fs.syncFile(tmp);
  await fs.rename(tmp, path);
  await fs.syncDir(dirname(path));
}

export type CacheWriteFailure =
  | "invalid-input"
  | "mismatch"
  | "inconsistent"
  | "oversize"
  | "io";

export type CacheWriteResult =
  | {
      ok: true;
      generation: CacheGeneration;
      statusRecorded: boolean;
      /** pointer の rename 後 fsync まで確認できたか。 */
      pointerDurable: boolean;
    }
  | { ok: false; reason: CacheWriteFailure };

export type WriteGenerationInput = {
  destinationId: string;
  policyHash: string;
  catalogCommit: string;
  catalog: CatalogSnapshot;
};

type ChainMode = "existing" | "creatable";

/**
 * home から対象ディレクトリまでの各 component を検査する。途中の symlink や
 * 通常ファイルは、葉の lstat では見えない escape になるので拒否する。
 * mode "creatable" は、まだ存在しない component 以降を新規作成してよい。
 */
async function chainProblem(
  fs: CacheFs,
  home: string,
  target: string,
  mode: ChainMode,
): Promise<string | null> {
  const rel = relative(home, target);
  if (rel === "") return null;
  if (rel.startsWith("..") || isAbsolute(rel)) return "outside-home";
  let current = home;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    const kind = await fs.lstatKind(current);
    if (kind === "directory") continue;
    if (kind === "missing")
      return mode === "creatable" ? null : "missing-component";
    return "unsafe-component";
  }
  return null;
}

type PointerSwap = "failed" | "committed" | "committed-unsynced";

/**
 * current.json を原子的に差し替える。rename 後が commit point で、その後の
 * directory fsync 失敗は「差し替え済み・耐久未確認」として区別する。
 */
async function swapPointer(
  fs: CacheFs,
  cacheDir: string,
  text: string,
): Promise<PointerSwap> {
  const target = join(cacheDir, POINTER_NAME);
  const tmp = `${target}.tmp-${randomBytes(6).toString("hex")}`;
  try {
    await fs.writeFile(tmp, text);
    await fs.syncFile(tmp);
  } catch {
    await fs.remove(tmp).catch(() => undefined);
    return "failed";
  }
  try {
    await fs.rename(tmp, target);
  } catch {
    await fs.remove(tmp).catch(() => undefined);
    return "failed";
  }
  try {
    await fs.syncDir(cacheDir);
  } catch {
    return "committed-unsynced";
  }
  return "committed";
}

type ReuseCheck =
  | { ok: true; receivedAt: string }
  | { ok: false; reason: "absent" | "corrupt" };

/**
 * 既存の世代を再利用してよいか検査する。receivedAt は世代ごとに変わるので
 * 比較に含めず、不変の内容（宛先・policy・commit・ファイル bytes）だけを見る。
 * symlink や中身の差し替えは再利用しない。
 */
async function reusableGeneration(
  fs: CacheFs,
  target: string,
  manifest: CacheManifest,
  files: CatalogFiles,
): Promise<ReuseCheck> {
  const kind = await fs.lstatKind(target);
  if (kind === "missing") return { ok: false, reason: "absent" };
  if (kind !== "directory") return { ok: false, reason: "corrupt" };
  const manifestPath = join(target, MANIFEST_NAME);
  if ((await fs.lstatKind(manifestPath)) !== "file")
    return { ok: false, reason: "corrupt" };
  let stored: CacheManifest | null;
  try {
    stored = parseManifest(
      Buffer.from(await fs.readFile(manifestPath)).toString("utf8"),
    );
  } catch {
    stored = null;
  }
  if (stored === null) return { ok: false, reason: "corrupt" };
  if (
    stored.generationId !== manifest.generationId ||
    stored.destinationId !== manifest.destinationId ||
    stored.policyHash !== manifest.policyHash ||
    stored.catalogCommit !== manifest.catalogCommit ||
    stored.files.length !== manifest.files.length ||
    stored.files.some((name, index) => name !== manifest.files[index])
  )
    return { ok: false, reason: "corrupt" };
  for (const [path, bytes] of files) {
    const full = join(target, path);
    if ((await chainProblem(fs, target, dirname(full), "existing")) !== null)
      return { ok: false, reason: "corrupt" };
    if ((await fs.lstatKind(full)) !== "file")
      return { ok: false, reason: "corrupt" };
    let storedBytes: Uint8Array;
    try {
      storedBytes = await fs.readFile(full);
    } catch {
      return { ok: false, reason: "corrupt" };
    }
    if (!Buffer.from(storedBytes).equals(Buffer.from(bytes)))
      return { ok: false, reason: "corrupt" };
  }
  return { ok: true, receivedAt: stored.receivedAt };
}

/**
 * 検証済み aggregate を新しい世代として書く。完成した内容だけを参照させ、
 * 途中で失敗したら current.json を触らずに旧世代を残す。
 */
export async function writeGeneration(
  deps: CacheDeps,
  input: WriteGenerationInput,
): Promise<CacheWriteResult> {
  const fs = fsOf(deps);
  const now = nowOf(deps);
  if (
    !DESTINATION_ID_PATTERN.test(input.destinationId) ||
    !POLICY_HASH_PATTERN.test(input.policyHash) ||
    !SOURCE_COMMIT_PATTERN.test(input.catalogCommit)
  )
    return { ok: false, reason: "invalid-input" };
  if (
    input.catalog.destinationId !== input.destinationId ||
    input.catalog.tip !== input.catalogCommit
  )
    return { ok: false, reason: "mismatch" };
  const consistency = validateCatalogConsistency(input.catalog);
  if (!consistency.ok) return { ok: false, reason: "inconsistent" };
  const files = catalogFiles(input.catalog);
  if (files === null) return { ok: false, reason: "invalid-input" };
  // 上限超過は永続化も pointer 公開もしない（旧 cache をそのまま使える状態に保つ）。
  let totalInputBytes = 0;
  for (const bytes of files.values()) totalInputBytes += bytes.byteLength;
  if (totalInputBytes > CATALOG_MAX_BYTES)
    return { ok: false, reason: "oversize" };

  const paths = destinationPaths(deps.home, input.destinationId);
  if (!paths.ok) return { ok: false, reason: "invalid-input" };
  const cacheDir = paths.paths.cache;
  const generationsDir = join(cacheDir, "generations");
  const receivedAt = timestampOf(now());
  if (!TIMESTAMP_PATTERN.test(receivedAt))
    return { ok: false, reason: "invalid-input" };
  const generationId = generationIdFor(
    input.destinationId,
    input.policyHash,
    input.catalogCommit,
  );
  const manifest: CacheManifest = {
    version: CACHE_VERSION,
    generationId,
    destinationId: input.destinationId,
    policyHash: input.policyHash,
    catalogCommit: input.catalogCommit,
    receivedAt,
    files: [...files.keys()].sort(),
  };
  const target = join(generationsDir, generationId);
  const tmp = join(
    cacheDir,
    `tmp-${generationId}-${randomBytes(6).toString("hex")}`,
  );
  let storedReceivedAt = receivedAt;

  try {
    if ((await chainProblem(fs, deps.home, cacheDir, "creatable")) !== null)
      return { ok: false, reason: "io" };
    await fs.mkdir(cacheDir);
    // cache root までの各 component が symlink なら、その先へは書かない。
    if ((await chainProblem(fs, deps.home, cacheDir, "existing")) !== null)
      return { ok: false, reason: "io" };
    await fs.mkdir(generationsDir);
    if (
      (await chainProblem(fs, deps.home, generationsDir, "existing")) !== null
    )
      return { ok: false, reason: "io" };

    const existing = await reusableGeneration(fs, target, manifest, files);
    if (existing.ok) {
      // 中断後の再実行や同時実行。完成済みの同じ内容をそのまま使う。
      storedReceivedAt = existing.receivedAt;
    } else if (existing.reason === "corrupt") {
      return { ok: false, reason: "io" };
    } else {
      await fs.mkdir(tmp);
      for (const [path, bytes] of files) {
        const full = join(tmp, path);
        await fs.mkdir(dirname(full));
        await fs.writeFile(full, bytes);
        await fs.syncFile(full);
      }
      const manifestPath = join(tmp, MANIFEST_NAME);
      await fs.writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);
      await fs.syncFile(manifestPath);
      await fs.syncDir(tmp);
      try {
        await fs.rename(tmp, target);
      } catch {
        // 競合して先に置かれた世代を検証してから使う。違えば上書きしない。
        const raced = await reusableGeneration(fs, target, manifest, files);
        if (!raced.ok) throw new Error("generation-exists");
        storedReceivedAt = raced.receivedAt;
        await fs.remove(tmp);
      }
      await fs.syncDir(generationsDir);
    }
  } catch {
    await fs.remove(tmp).catch(() => undefined);
    return { ok: false, reason: "io" };
  }

  const generation: CacheGeneration = {
    version: CACHE_VERSION,
    generationId,
    destinationId: input.destinationId,
    policyHash: input.policyHash,
    catalogCommit: input.catalogCommit,
    receivedAt: storedReceivedAt,
    catalog: input.catalog,
  };
  const swapped = await swapPointer(
    fs,
    cacheDir,
    `${JSON.stringify({ version: CACHE_VERSION, generationId })}\n`,
  );
  if (swapped === "failed") {
    // pointer が commit point。差し替え前の失敗では旧世代を残す。
    return { ok: false, reason: "io" };
  }
  let statusRecorded = true;
  try {
    const previous = await readStatus(deps, input.destinationId);
    const status: ReceiveStatus = {
      version: CACHE_VERSION,
      lastSuccess: {
        generationId,
        catalogCommit: input.catalogCommit,
        receivedAt: storedReceivedAt,
      },
      lastFailure: previous.lastFailure,
    };
    await writeAtomic(
      fs,
      join(cacheDir, STATUS_NAME),
      `${JSON.stringify(status)}\n`,
    );
  } catch {
    // pointer 更新後なので受信そのものは成功。status が古いだけとして扱う。
    statusRecorded = false;
  }
  return {
    ok: true,
    generation,
    statusRecorded,
    pointerDurable: swapped === "committed",
  };
}

export type CacheReadFailure = "missing" | "invalid" | "policy-mismatch" | "io";

export type CacheReadResult =
  | { ok: true; generation: CacheGeneration }
  | { ok: false; reason: CacheReadFailure };

type PointerRead =
  | { kind: "ok"; generationId: string }
  | { kind: "missing" }
  | { kind: "invalid" };

async function readPointer(
  fs: CacheFs,
  cacheDir: string,
): Promise<PointerRead> {
  let text: string;
  try {
    text = Buffer.from(
      await fs.readFile(join(cacheDir, POINTER_NAME)),
    ).toString("utf8");
  } catch {
    return { kind: "missing" };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null)
      return { kind: "invalid" };
    const record = parsed as Record<string, unknown>;
    if (record["version"] !== CACHE_VERSION) return { kind: "invalid" };
    const generationId = record["generationId"];
    if (
      typeof generationId !== "string" ||
      !GENERATION_ID_PATTERN.test(generationId)
    )
      return { kind: "invalid" };
    return { kind: "ok", generationId };
  } catch {
    return { kind: "invalid" };
  }
}

function parseManifest(text: string): CacheManifest | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return null;
  const record = parsed as Record<string, unknown>;
  if (record["version"] !== CACHE_VERSION) return null;
  const generationId = record["generationId"];
  const destinationId = record["destinationId"];
  const policyHash = record["policyHash"];
  const catalogCommit = record["catalogCommit"];
  const receivedAt = record["receivedAt"];
  const files = record["files"];
  if (
    typeof generationId !== "string" ||
    !GENERATION_ID_PATTERN.test(generationId)
  )
    return null;
  if (
    typeof destinationId !== "string" ||
    !DESTINATION_ID_PATTERN.test(destinationId)
  )
    return null;
  if (typeof policyHash !== "string" || !POLICY_HASH_PATTERN.test(policyHash))
    return null;
  if (
    typeof catalogCommit !== "string" ||
    !SOURCE_COMMIT_PATTERN.test(catalogCommit)
  )
    return null;
  if (typeof receivedAt !== "string" || !TIMESTAMP_PATTERN.test(receivedAt))
    return null;
  if (!Array.isArray(files)) return null;
  const names: string[] = [];
  for (const name of files as readonly unknown[]) {
    if (typeof name !== "string" || name === "" || name.startsWith("/"))
      return null;
    if (
      name
        .split("/")
        .some(
          (segment) => segment === "" || segment === "." || segment === "..",
        )
    )
      return null;
    names.push(name);
  }
  return {
    version: CACHE_VERSION,
    generationId,
    destinationId,
    policyHash,
    catalogCommit,
    receivedAt,
    files: names,
  };
}

/**
 * 現在の世代を読む。route policy が変わっている（policyHash が違う）場合は
 * 旧宛先 cache を使わない。
 */
export async function readGeneration(
  deps: CacheDeps,
  input: { destinationId: string; policyHash: string },
): Promise<CacheReadResult> {
  const fs = fsOf(deps);
  if (
    !DESTINATION_ID_PATTERN.test(input.destinationId) ||
    !POLICY_HASH_PATTERN.test(input.policyHash)
  )
    return { ok: false, reason: "invalid" };
  const paths = destinationPaths(deps.home, input.destinationId);
  if (!paths.ok) return { ok: false, reason: "invalid" };
  const cacheDir = paths.paths.cache;
  if ((await chainProblem(fs, deps.home, cacheDir, "existing")) !== null)
    return { ok: false, reason: "missing" };
  const pointer = await readPointer(fs, cacheDir);
  if (pointer.kind === "missing") return { ok: false, reason: "missing" };
  if (pointer.kind === "invalid") return { ok: false, reason: "invalid" };
  const generationDir = join(cacheDir, "generations", pointer.generationId);
  if ((await chainProblem(fs, deps.home, generationDir, "existing")) !== null)
    return { ok: false, reason: "invalid" };
  if (
    (await chainProblem(
      fs,
      deps.home,
      join(generationDir, "learnings"),
      "existing",
    )) !== null
  )
    return { ok: false, reason: "invalid" };

  const manifestPath = join(generationDir, MANIFEST_NAME);
  if ((await fs.lstatKind(manifestPath)) !== "file")
    return { ok: false, reason: "invalid" };
  let manifest: CacheManifest | null;
  try {
    manifest = parseManifest(
      Buffer.from(await fs.readFile(manifestPath)).toString("utf8"),
    );
  } catch {
    return { ok: false, reason: "missing" };
  }
  if (manifest === null) return { ok: false, reason: "invalid" };
  if (
    manifest.generationId !== pointer.generationId ||
    manifest.destinationId !== input.destinationId
  )
    return { ok: false, reason: "invalid" };
  if (manifest.policyHash !== input.policyHash)
    return { ok: false, reason: "policy-mismatch" };

  const records: RemoteTreeRecord[] = [];
  let totalBytes = 0;
  try {
    for (const name of manifest.files) {
      const full = join(generationDir, name);
      if (
        (await chainProblem(fs, deps.home, dirname(full), "existing")) !== null
      )
        return { ok: false, reason: "invalid" };
      // symlink を辿って cache の外を読まない。
      if ((await fs.lstatKind(full)) !== "file")
        return { ok: false, reason: "invalid" };
      const bytes = await fs.readFile(full);
      totalBytes += bytes.byteLength;
      if (totalBytes > CATALOG_MAX_BYTES)
        return { ok: false, reason: "invalid" };
      records.push({
        path: name,
        mode: "100644",
        bytes: new Uint8Array(bytes),
      });
    }
  } catch {
    return { ok: false, reason: "invalid" };
  }

  const parsed = parseCatalogTree({
    destinationId: input.destinationId,
    ref: LEARNINGS_CATALOG_BRANCH,
    tip: manifest.catalogCommit,
    records,
  });
  if (!parsed.ok) return { ok: false, reason: "invalid" };
  if (parsed.snapshot.tip !== manifest.catalogCommit)
    return { ok: false, reason: "invalid" };
  return {
    ok: true,
    generation: {
      version: CACHE_VERSION,
      generationId: manifest.generationId,
      destinationId: manifest.destinationId,
      policyHash: manifest.policyHash,
      catalogCommit: manifest.catalogCommit,
      receivedAt: manifest.receivedAt,
      catalog: parsed.snapshot,
    },
  };
}

const emptyStatus = (): ReceiveStatus => ({
  version: CACHE_VERSION,
  lastSuccess: null,
  lastFailure: null,
});

/** status.json を読む。壊れていても空の status として扱い、既存 cache は消さない。 */
export async function readStatus(
  deps: CacheDeps,
  destinationId: string,
): Promise<ReceiveStatus> {
  const fs = fsOf(deps);
  const paths = destinationPaths(deps.home, destinationId);
  if (!paths.ok) return emptyStatus();
  const statusPath = join(paths.paths.cache, STATUS_NAME);
  if (
    (await chainProblem(fs, deps.home, paths.paths.cache, "existing")) !== null
  )
    return emptyStatus();
  let text: string;
  try {
    if ((await fs.lstatKind(statusPath)) !== "file") return emptyStatus();
    text = Buffer.from(await fs.readFile(statusPath)).toString("utf8");
  } catch {
    return emptyStatus();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyStatus();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return emptyStatus();
  const record = parsed as Record<string, unknown>;
  if (record["version"] !== CACHE_VERSION) return emptyStatus();
  const success = record["lastSuccess"];
  const failure = record["lastFailure"];
  const status = emptyStatus();
  if (
    typeof success === "object" &&
    success !== null &&
    !Array.isArray(success)
  ) {
    const inner = success as Record<string, unknown>;
    const generationId = inner["generationId"];
    const catalogCommit = inner["catalogCommit"];
    const receivedAt = inner["receivedAt"];
    if (
      typeof generationId === "string" &&
      GENERATION_ID_PATTERN.test(generationId) &&
      typeof catalogCommit === "string" &&
      SOURCE_COMMIT_PATTERN.test(catalogCommit) &&
      typeof receivedAt === "string" &&
      TIMESTAMP_PATTERN.test(receivedAt)
    )
      status.lastSuccess = { generationId, catalogCommit, receivedAt };
  }
  if (
    typeof failure === "object" &&
    failure !== null &&
    !Array.isArray(failure)
  ) {
    const inner = failure as Record<string, unknown>;
    const at = inner["at"];
    const reason = inner["reason"];
    if (
      typeof at === "string" &&
      TIMESTAMP_PATTERN.test(at) &&
      typeof reason === "string" &&
      reason !== ""
    )
      status.lastFailure = { at, reason: reason.slice(0, 200) };
  }
  return status;
}

/**
 * 失敗理由を残す。成功の記録（lastSuccess）は消さない。書けなくても受信の
 * 判定は変えない（cache の内容とは別の記録）。
 */
export async function recordReceiveFailure(
  deps: CacheDeps,
  input: { destinationId: string; reason: string },
): Promise<void> {
  const fs = fsOf(deps);
  const now = nowOf(deps);
  const paths = destinationPaths(deps.home, input.destinationId);
  if (!paths.ok) return;
  const cacheDir = paths.paths.cache;
  const previous = await readStatus(deps, input.destinationId);
  const status: ReceiveStatus = {
    version: CACHE_VERSION,
    lastSuccess: previous.lastSuccess,
    lastFailure: { at: timestampOf(now()), reason: input.reason.slice(0, 200) },
  };
  try {
    await fs.mkdir(cacheDir);
    await writeAtomic(
      fs,
      join(cacheDir, STATUS_NAME),
      `${JSON.stringify(status)}\n`,
    );
  } catch {
    // 状態の記録に失敗しても cache の内容は変えない。
  }
}

/** テスト用に世代ディレクトリを列挙する（生成物の確認）。 */
export async function listGenerations(
  deps: CacheDeps,
  destinationId: string,
): Promise<string[]> {
  const fs = fsOf(deps);
  const paths = destinationPaths(deps.home, destinationId);
  if (!paths.ok) return [];
  try {
    const names = await fs.readdir(join(paths.paths.cache, "generations"));
    return names.sort();
  } catch {
    return [];
  }
}

export type { CatalogTreeError };
