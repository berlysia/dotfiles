// plan-6 T1: 有効ビュー。local / pending / catalog / tombstone を一つの規則で合成する。
//
// - 入力は J1〜J4 の共通型だけ。learnings 実装（本文の文法・trigger 照合）は呼出側が
//   注入する（この層から lib/agent-learnings を import しない。J1 の契約と同じ向き）。
// - 合成順: pending withdraw > 確定 tombstone > pending put > 共有正本 > 未共有ローカル。
// - pending は targetSharedId が null でも、sourceEntry を catalog の origins に照合して
//   対象の共有 ID を決める（通常の J2 event は null で届く）。
// - alias は解決してから tombstone を検査し、二重表示を作らない。
// - 共有由来の entry は返すだけで、ローカルの store へ書き戻さない。
// - routed 以外（local-only / blocked）では共有 cache も pending も読まない。
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import {
  parseCatalogSnapshot,
  resolveCatalogAlias,
  type CatalogSnapshot,
} from "./catalog-format.ts";
import { CACHE_VERSION, type CacheGeneration } from "./cache.ts";
import { loadCollectionConfig, loadNoSyncState } from "./config.ts";
import { parseCollectionEvent } from "./events.ts";
import { parseCanonicalRepo, readSourceOrigin } from "./origin.ts";
import { destinationPaths } from "./paths.ts";
import { resolveDestination, type NoSyncState } from "./routes.ts";
import type { EntryReference } from "./entry-reference.ts";
import type { RunGit } from "../run-git.ts";
import { parseCatalogTree } from "./remote-tree.ts";
import {
  CATALOG_MAX_BYTES,
  type CollectionConfig,
  DEFAULT_PERSONAL_OWNER,
  DESTINATION_ID_PATTERN,
  LEARNINGS_CATALOG_BRANCH,
  PERSONAL_DESTINATION_ID,
  POLICY_HASH_PATTERN,
  SHARED_ID_PATTERN,
  SOURCE_COMMIT_PATTERN,
  TIMESTAMP_PATTERN,
  type CollectionEvent,
  type CollectionIo,
  type RemoteTreeRecord,
  type RouteDecision,
} from "./types.ts";

/** learnings 実装から注入される、ローカル 1 件の素の値。 */
export type EffectiveLocalEntry = {
  /** ローカルの期限だけを保持。共有 event/catalog の形式には含めない。 */
  until?: string;
  id: string;
  title: string;
  body: string;
  seen: number;
  updated: string;
  on: string | null;
  src: string | null;
  why: string | null;
  repos: readonly string[];
};

export type EffectiveEntrySource = "local" | "shared" | "shared-pending";

export type EffectiveViewEntry = {
  entry: EffectiveLocalEntry;
  source: EffectiveEntrySource;
  /** 共有由来だけが持つ。local は null。 */
  reference: EntryReference | null;
  /** 共有の正本 revision。pending put は暫定の次 revision。local は null。 */
  revision: number | null;
};

export type EffectiveSuppressedReason =
  | "pending-withdraw"
  | "tombstone"
  | "alias-cycle"
  | "shared-origin"
  | "foreign-source"
  | "unknown-pending-target";

export type EffectiveSuppressed = {
  id: string;
  reference: EntryReference | null;
  reason: EffectiveSuppressedReason;
};

/**
 * 共有の材料をどこまで読めたか。ok 以外は共有分を出さない（fail closed）。
 * ローカルの注入はこの値に関係なく続く。
 */
export type EffectiveSharedState =
  | "not-routed"
  | "ok"
  | "cache-missing"
  | "cache-invalid"
  | "cache-policy-mismatch"
  | "cache-io"
  | "input-mismatch"
  | "pending-unreadable"
  | "pending-invalid";

export type EffectiveView = {
  route: RouteDecision;
  /** 共有正本・pending を合成に使えたか。routed 以外は常に false。 */
  sharedApplied: boolean;
  shared: EffectiveSharedState;
  repo: readonly EffectiveViewEntry[];
  common: readonly EffectiveViewEntry[];
  /** 注入記録に残す共有 ID → 宛先つき参照。 */
  refs: ReadonlyMap<string, EntryReference>;
  /** ローカル ID と共有 ID が同じで参照を決められない ID（明示の宛先が要る）。 */
  ambiguousIds: readonly string[];
  suppressed: readonly EffectiveSuppressed[];
};

/** pending の読取結果。壊れているときは共有データを出さない（後退を防ぐ）。 */
export type EffectivePendingRead =
  | { kind: "ok"; events: readonly CollectionEvent[] }
  | { kind: "unreadable" }
  | { kind: "invalid" };

export type EffectiveViewInput = {
  /** 省略不可。view は「どの source を、どの宛先の規則で読むか」を引数で受ける。 */
  route: RouteDecision;
  sourceRepo: string | null;
  repoKey: string;
  /** 永続化済みの machine ID。読めない場合（null）は同一 origin とみなさない。 */
  machineId: string | null;
  destinationId: string | null;
  localRepo: readonly EffectiveLocalEntry[] | null;
  localCommon: readonly EffectiveLocalEntry[] | null;
  pending: EffectivePendingRead;
  catalog: CatalogSnapshot | null;
  shared: EffectiveSharedState;
  /**
   * 現在の repo の分類先（通信の可否とは別）。routed でないときも common の由来を
   * 照合するために使う。決まらない（blocked / 不明）は null。
   */
  classifiedDestinationId: string | null;
  /**
   * 由来（repoKey）から現在の設定での宛先 ID を引く。決まらない・別宛先は null。
   * 純粋関数に I/O を持たせないため、設定の読取は呼出側から注入する。
   */
  repoDestination: (repoKey: string) => string | null;
};

const canonicalOf = (
  aliases: CatalogSnapshot["state"]["aliases"],
  sharedId: string,
): string | null => resolveCatalogAlias(aliases, sharedId);

const catalogEntryOf = (
  entry: CatalogSnapshot["entries"][number],
): EffectiveLocalEntry => ({
  id: entry.sharedId,
  title: entry.title,
  body: entry.body,
  seen: 0,
  updated: entry.updated ?? "1970-01-01T00:00:00Z",
  on: entry.on,
  src: entry.src,
  why: entry.why,
  repos: [entry.sourceRepo],
});

/**
 * 純粋な合成。I/O を持たず、routed 以外・catalog の宛先違い・pending の読取失敗では
 * 共有の材料を一切使わない。会社と個人が同じ ID を持っていても、内容を上書きせず
 * 両方を別の由来として残す。
 */
export function readEffectiveLearnings(
  input: EffectiveViewInput,
): EffectiveView {
  const decision = input.route;
  const routedDestination =
    decision.kind === "routed" ? decision.destination : null;
  const routeSourceRepo =
    decision.kind === "routed" ? decision.sourceRepo : null;
  // 呼出側の引数が route と食い違うなら、共有は使わない（黙って他 repo の内容を出さない）。
  const bound =
    routedDestination !== null &&
    routeSourceRepo !== null &&
    input.sourceRepo === routeSourceRepo &&
    input.repoKey === routeSourceRepo &&
    input.destinationId === routedDestination.id;
  const destinationId =
    bound && routedDestination !== null ? routedDestination.id : null;
  const policyHash =
    bound && routedDestination !== null ? routedDestination.policyHash : null;
  // 宛先が食い違う catalog は、ID が同じでも会社・個人の内容を漏らすので使わない。
  const catalog =
    destinationId !== null &&
    input.catalog !== null &&
    input.catalog.destinationId === destinationId
      ? input.catalog
      : null;
  const sharedApplied =
    bound &&
    destinationId !== null &&
    policyHash !== null &&
    catalog !== null &&
    input.shared === "ok" &&
    input.pending.kind === "ok";
  const shared: EffectiveSharedState = sharedApplied
    ? "ok"
    : input.shared !== "ok"
      ? input.shared
      : !bound
        ? "input-mismatch"
        : input.pending.kind === "invalid"
          ? "pending-invalid"
          : input.pending.kind === "unreadable"
            ? "pending-unreadable"
            : "cache-invalid";
  // 以降の合成で参照する source repo（route と一致した時だけ共有を混ぜる）。
  const sourceRepo = bound ? routeSourceRepo : null;
  const suppressed: EffectiveSuppressed[] = [];
  const refs = new Map<string, EntryReference>();
  const repo: EffectiveViewEntry[] = [];
  const common: EffectiveViewEntry[] = [];

  const aliases = catalog?.state.aliases ?? [];
  const tombs = new Set(
    (catalog?.state.tombstones ?? []).map((stone) => stone.sharedId),
  );
  const acceptedEvents = new Set(
    (catalog?.receipts ?? []).flatMap((receipt) =>
      receipt.outcome === "accepted" ? [receipt.eventId] : [],
    ),
  );

  // 正本の revision は entry の値だけを使う（一覧に無い ID は revision 不明）。
  const revisions = new Map<string, number>();
  for (const entry of catalog?.entries ?? [])
    revisions.set(entry.sharedId, entry.revision);

  // ---- 共有: pending と正本を 1 つの canonical ID ごとにまとめる ------------
  const pendingWithdraw = new Map<string, CollectionEvent>();
  const pendingPut = new Map<string, CollectionEvent>();
  if (
    sharedApplied &&
    destinationId !== null &&
    catalog !== null &&
    policyHash !== null
  ) {
    const originTargets = new Map<string, string>();
    if (input.machineId !== null) {
      for (const origin of catalog?.state.origins ?? []) {
        if (origin.machineId !== input.machineId) continue;
        if (origin.repoKey !== input.repoKey) continue;
        originTargets.set(origin.localId, origin.sharedId);
      }
    }
    for (const event of input.pending.kind === "ok"
      ? input.pending.events
      : []) {
      if (event.destination !== destinationId) continue;
      // 別 repo の pending を、同じ会社宛先というだけでこの repo に出さない。
      if (event.sourceEntry.repoKey !== input.repoKey) continue;
      if (event.policyHash !== policyHash) continue;
      // sourceEntry の machine ID が読めない・違う端末のものは、この端末の項目として扱わない。
      if (input.machineId === null) continue;
      if (event.sourceEntry.machineId !== input.machineId) continue;
      // 受理済み receipt のある pending は正本に反映済み（重複表示しない）。
      if (acceptedEvents.has(event.eventId)) continue;
      // J2 の通常 event は targetSharedId が null。sourceEntry から決める。
      const target =
        event.targetSharedId ??
        originTargets.get(event.sourceEntry.localId) ??
        null;
      if (target === null || !SHARED_ID_PATTERN.test(target)) {
        suppressed.push({
          id: event.eventId,
          reference: null,
          reason: "unknown-pending-target",
        });
        continue;
      }
      const canonical = canonicalOf(aliases, target);
      if (canonical === null) {
        suppressed.push({
          id: target,
          reference: { destinationId, id: target },
          reason: "alias-cycle",
        });
        continue;
      }
      if (event.kind === "withdraw") {
        const current = pendingWithdraw.get(canonical);
        if (current === undefined || current.sequence < event.sequence)
          pendingWithdraw.set(canonical, event);
        continue;
      }
      if (event.kind === "put") {
        const current = pendingPut.get(canonical);
        if (current === undefined || current.sequence < event.sequence)
          pendingPut.set(canonical, event);
      }
      // restore は現 revision の明示操作なので、読み取りでは復活させない。
    }
  }

  if (
    sharedApplied &&
    destinationId !== null &&
    catalog !== null &&
    policyHash !== null
  ) {
    const canonicalEntries = new Map<string, EffectiveLocalEntry>();
    for (const entry of catalog.entries) {
      if (sourceRepo !== null && entry.sourceRepo !== sourceRepo) {
        // 別 source の共有 entry は、この repo の注入に混ぜない。
        continue;
      }
      const canonical = canonicalOf(aliases, entry.sharedId);
      if (canonical === null) {
        suppressed.push({
          id: entry.sharedId,
          reference: { destinationId, id: entry.sharedId },
          reason: "alias-cycle",
        });
        continue;
      }
      if (!canonicalEntries.has(canonical))
        canonicalEntries.set(canonical, catalogEntryOf(entry));
    }

    const ids = new Set<string>([
      ...canonicalEntries.keys(),
      ...pendingWithdraw.keys(),
      ...pendingPut.keys(),
    ]);
    for (const id of [...ids].sort()) {
      const reference: EntryReference = { destinationId, id };
      if (pendingWithdraw.has(id)) {
        suppressed.push({ id, reference, reason: "pending-withdraw" });
        continue;
      }
      if (tombs.has(id)) {
        suppressed.push({ id, reference, reason: "tombstone" });
        continue;
      }
      const put = pendingPut.get(id);
      if (put !== undefined && put.kind === "put") {
        const currentRevision = revisions.get(id) ?? null;
        repo.push({
          entry: {
            id,
            title: put.payload.title,
            body: put.payload.body,
            seen: 0,
            updated: put.payload.updated,
            on: put.payload.on,
            src: put.payload.src,
            why: put.payload.why,
            repos: sourceRepo === null ? [] : [sourceRepo],
          },
          source: "shared-pending",
          reference,
          revision: pendingRevision(put.expected, currentRevision),
        });
        refs.set(id, reference);
        continue;
      }
      const canonicalEntry = canonicalEntries.get(id);
      if (canonicalEntry === undefined) continue;
      repo.push({
        entry: canonicalEntry,
        source: "shared",
        reference,
        revision: revisions.get(id) ?? null,
      });
      refs.set(id, reference);
    }
  }

  // ---- ローカル: 共有へ昇格済みの写しは二重表示しない ----------------------
  // 同一 origin の判定は machineId・repoKey・localId の 3 つ揃ったときだけ行う。
  // machine ID が読めない hook では、同一性を推測しない（別端末の写しを消さない）。
  const originShared = new Map<string, string>();
  if (sharedApplied && input.machineId !== null) {
    for (const origin of catalog?.state.origins ?? []) {
      if (origin.machineId !== input.machineId) continue;
      if (origin.repoKey !== input.repoKey) continue;
      originShared.set(origin.localId, origin.sharedId);
    }
  }
  const localIds = new Set<string>();
  for (const entry of input.localRepo ?? []) {
    const sharedId = originShared.get(entry.id);
    if (sharedId !== undefined) {
      const canonical =
        catalog === null ? sharedId : canonicalOf(aliases, sharedId);
      if (canonical === null) {
        suppressed.push({
          id: entry.id,
          reference:
            destinationId === null ? null : { destinationId, id: sharedId },
          reason: "alias-cycle",
        });
        continue;
      }
      suppressed.push({
        id: entry.id,
        reference:
          destinationId === null ? null : { destinationId, id: canonical },
        reason: "shared-origin",
      });
      continue;
    }
    localIds.add(entry.id);
    repo.push({ entry, source: "local", reference: null, revision: null });
  }

  // ---- common: 由来を現在の設定の宛先で照合する（明示 global は維持） ------
  for (const entry of input.localCommon ?? []) {
    const allowed = commonEntryAllowed({
      entry,
      routedDestinationId: destinationId,
      classifiedDestinationId: input.classifiedDestinationId,
      repoDestination: input.repoDestination,
    });
    if (!allowed) {
      suppressed.push({
        id: entry.id,
        reference: null,
        reason: "foreign-source",
      });
      continue;
    }
    localIds.add(entry.id);
    common.push({ entry, source: "local", reference: null, revision: null });
  }

  const ambiguousIds = [...refs.keys()].filter((id) => localIds.has(id)).sort();
  return {
    route: input.route,
    sharedApplied,
    shared,
    repo,
    common,
    refs,
    ambiguousIds,
    suppressed,
  };
}

/**
 * common の 1 件を注入してよいか。由来（repos）が空の明示 global は常に残す。
 * 由来を持つものは、全由来が現在の設定・no-sync で同じ宛先に解決するときだけ残す。
 * 宛先が決まらない（blocked / local-only）・混在・不明は共有の文脈へ混ぜない。
 */
function commonEntryAllowed(input: {
  entry: EffectiveLocalEntry;
  routedDestinationId: string | null;
  classifiedDestinationId: string | null;
  repoDestination: (repoKey: string) => string | null;
}): boolean {
  if (input.entry.repos.length === 0) return true;
  // routed なら route の宛先、そうでなければ現在の repo の分類先へ照合する
  // （学びの通信が無効でも、同じ宛先に解決する由来だけはローカルで読む）。
  const target = input.routedDestinationId ?? input.classifiedDestinationId;
  if (target === null) return false;
  return input.entry.repos.every((repoKey) => {
    const resolved = input.repoDestination(repoKey);
    return resolved !== null && resolved === target;
  });
}

/**
 * repoKey の分類先（通信の可否とは別）。routed の優先順位（sourceRepo 完全一致 >
 * sourceOwner 一致 > 既定 personal）だけを使い、learningsRepo の有無や
 * learningsEnabled では変えない。設定が不正・no-sync は分類しない。
 */
function classifyRepoDestination(
  config: CollectionConfig,
  repoKey: string,
  noSync: NoSyncState,
): string | null {
  if (noSync !== "absent") return null;
  const parsed = parseCanonicalRepo(repoKey);
  if (!parsed.ok) return null;
  const source = parsed.value;
  const owner = `${source.host}/${source.owner}`;
  const destinationExists = (id: string): boolean =>
    config.destinations.some((destination) => destination.id === id);
  const exact = config.routes.filter(
    (route) =>
      route.kind === "sourceRepo" && route.sourceRepo === source.canonical,
  );
  if (exact.length > 1) return null;
  const exactRoute = exact[0];
  if (exactRoute !== undefined) {
    return destinationExists(exactRoute.destinationId)
      ? exactRoute.destinationId
      : null;
  }
  const owners = config.routes.filter(
    (route) => route.kind === "sourceOwner" && route.sourceOwner === owner,
  );
  if (owners.length > 1) return null;
  const ownerRoute = owners[0];
  if (ownerRoute !== undefined) {
    return destinationExists(ownerRoute.destinationId)
      ? ownerRoute.destinationId
      : null;
  }
  if (
    owner === DEFAULT_PERSONAL_OWNER &&
    destinationExists(PERSONAL_DESTINATION_ID)
  )
    return PERSONAL_DESTINATION_ID;
  return null;
}

// pending put が名乗る revision。正本の現 revision が分かる場合はその次、
// 分からない（未共有の新規）場合は 1。表示用で、正本の revision は書き換えない。
function pendingRevision(
  expected: CollectionEvent["expected"],
  currentRevision: number | null,
): number {
  const next = currentRevision === null ? 1 : currentRevision + 1;
  if (expected.kind === "revision") return expected.value;
  return next;
}

// ---- I/O: 設定・origin・cache・pending の読取 ---------------------------------

const MAX_CONFIG_BYTES = 64 * 1024;
const GENERATION_ID_PATTERN = /^[0-9a-f]{32}$/;

type FileState = "missing" | "file" | "other";

const fileState = (path: string): FileState => {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return "other";
    return stat.isFile() ? "file" : "other";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? "missing"
      : "other";
  }
};

const readPlainFile = (path: string, maxBytes: number): Uint8Array | null => {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    if (stat.size > maxBytes) return null;
    return readFileSync(path);
  } catch {
    return null;
  }
};

const parseJsonText = (bytes: Uint8Array): unknown => {
  try {
    return JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    return null;
  }
};

export const collectionFileIo: Pick<CollectionIo, "fileKind" | "readText"> = {
  fileKind: (path) => {
    const state = fileState(path);
    if (state === "file") return "file";
    if (state === "missing") return "missing";
    try {
      return lstatSync(path).isSymbolicLink() ? "symlink" : "other";
    } catch {
      return "other";
    }
  },
  readText: (path) => {
    const state = fileState(path);
    if (state === "missing") return { ok: false, reason: "missing" };
    if (state !== "file") return { ok: false, reason: "unreadable" };
    const bytes = readPlainFile(path, MAX_CONFIG_BYTES);
    if (bytes === null) return { ok: false, reason: "too-large" };
    return { ok: true, text: Buffer.from(bytes).toString("utf8") };
  },
};

/**
 * home から対象までの各 component を lstat で検査する。途中の symlink を辿って
 * cache の外を読まない（J3 の readGeneration と同じ規則）。
 */
function pathChainPlain(home: string, target: string): boolean {
  const rel = relative(home, target);
  if (rel === "" || isAbsolute(rel) || rel.startsWith("..")) return false;
  let at = home;
  for (const segment of rel.split("/")) {
    at = join(at, segment);
    let isDirectory = false;
    try {
      const stat = lstatSync(at);
      isDirectory = stat.isDirectory() && !stat.isSymbolicLink();
    } catch {
      return false;
    }
    if (!isDirectory) return false;
  }
  return true;
}

export type CachedCatalogFailure =
  | "missing"
  | "invalid"
  | "policy-mismatch"
  | "io";

export type CachedCatalogRead =
  | { ok: true; generation: CacheGeneration }
  | { ok: false; reason: CachedCatalogFailure };

type CacheManifestFields = {
  generationId: string;
  destinationId: string;
  policyHash: string;
  catalogCommit: string;
  receivedAt: string;
  files: readonly string[];
};

const parseManifestFields = (raw: unknown): CacheManifestFields | null => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return null;
  const record = raw as Record<string, unknown>;
  const { generationId, destinationId, policyHash, catalogCommit, receivedAt } =
    record;
  const files = record["files"];
  if (record["version"] !== CACHE_VERSION) return null;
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
    generationId,
    destinationId,
    policyHash,
    catalogCommit,
    receivedAt,
    files: names,
  };
};

/**
 * J3 が書いた cache を同期で読む。hook は同期に動くのでここに同期の入口を置くが、
 * 保存形式・検証は J3 の readGeneration / parseCatalogTree をそのまま使う
 * （独自の世代形式も別の検証も作らない）。policyHash が違えば旧宛先 cache は使わない。
 */
export function readCachedGeneration(input: {
  home: string;
  destinationId: string;
  policyHash: string;
}): CachedCatalogRead {
  if (
    !DESTINATION_ID_PATTERN.test(input.destinationId) ||
    !POLICY_HASH_PATTERN.test(input.policyHash)
  )
    return { ok: false, reason: "invalid" };
  const paths = destinationPaths(input.home, input.destinationId);
  if (!paths.ok) return { ok: false, reason: "invalid" };
  const cacheDir = paths.paths.cache;
  if (fileState(cacheDir) === "missing")
    return { ok: false, reason: "missing" };
  if (!pathChainPlain(input.home, cacheDir))
    return { ok: false, reason: "invalid" };

  const pointerPath = join(cacheDir, "current.json");
  const pointerState = fileState(pointerPath);
  if (pointerState === "missing") return { ok: false, reason: "missing" };
  if (pointerState !== "file") return { ok: false, reason: "invalid" };
  const pointerBytes = readPlainFile(pointerPath, MAX_CONFIG_BYTES);
  if (pointerBytes === null) return { ok: false, reason: "io" };
  const pointer = parseJsonText(pointerBytes);
  if (typeof pointer !== "object" || pointer === null || Array.isArray(pointer))
    return { ok: false, reason: "invalid" };
  const pointerRecord = pointer as Record<string, unknown>;
  const generationId = pointerRecord["generationId"];
  if (pointerRecord["version"] !== CACHE_VERSION)
    return { ok: false, reason: "invalid" };
  if (
    typeof generationId !== "string" ||
    !GENERATION_ID_PATTERN.test(generationId)
  )
    return { ok: false, reason: "invalid" };

  const generationDir = join(cacheDir, "generations", generationId);
  if (!pathChainPlain(input.home, generationDir))
    return { ok: false, reason: "invalid" };

  const manifestPath = join(generationDir, "manifest.json");
  if (fileState(manifestPath) !== "file")
    return { ok: false, reason: "invalid" };
  const manifestBytes = readPlainFile(manifestPath, MAX_CONFIG_BYTES);
  if (manifestBytes === null) return { ok: false, reason: "io" };
  const manifest = parseManifestFields(parseJsonText(manifestBytes));
  if (manifest === null) return { ok: false, reason: "invalid" };
  if (manifest.generationId !== generationId)
    return { ok: false, reason: "invalid" };
  if (manifest.destinationId !== input.destinationId)
    return { ok: false, reason: "invalid" };
  if (manifest.policyHash !== input.policyHash)
    return { ok: false, reason: "policy-mismatch" };

  const records: RemoteTreeRecord[] = [];
  let totalBytes = 0;
  for (const name of manifest.files) {
    const full = join(generationDir, name);
    if (!pathChainPlain(input.home, join(full, "..")))
      return { ok: false, reason: "invalid" };
    if (fileState(full) !== "file") return { ok: false, reason: "invalid" };
    const bytes = readPlainFile(full, CATALOG_MAX_BYTES);
    if (bytes === null) return { ok: false, reason: "invalid" };
    totalBytes += bytes.byteLength;
    if (totalBytes > CATALOG_MAX_BYTES) return { ok: false, reason: "invalid" };
    records.push({ path: name, mode: "100644", bytes: new Uint8Array(bytes) });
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
  if (parsed.snapshot.destinationId !== input.destinationId)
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

/**
 * 宛先の outbox pending を全部読む。200 件で切り落とすと、後ろにある withdraw が
 * 見えず古い共有状態が復活するので切り落とさない。1 件でも読めない・形が壊れて
 * いるなら共有データは出さない（fail closed。ローカルの注入は続く）。
 */
export function readDestinationPending(input: {
  home: string;
  destinationId: string;
  policyHash: string;
}): EffectivePendingRead {
  if (!DESTINATION_ID_PATTERN.test(input.destinationId))
    return { kind: "invalid" };
  const paths = destinationPaths(input.home, input.destinationId);
  if (!paths.ok) return { kind: "invalid" };
  if (fileState(paths.paths.pending) === "missing")
    return { kind: "ok", events: [] };
  if (!pathChainPlain(input.home, paths.paths.pending))
    return { kind: "invalid" };
  let names: string[];
  try {
    names = readdirSync(paths.paths.pending);
  } catch {
    return { kind: "unreadable" };
  }
  const events: CollectionEvent[] = [];
  for (const name of names.sort()) {
    const match = /^([0-9a-f-]{36})\.json$/.exec(name);
    if (match === null) continue;
    const eventId = match[1] ?? "";
    const file = join(paths.paths.pending, name);
    if (fileState(file) !== "file") return { kind: "invalid" };
    const bytes = readPlainFile(file, 16 * 1024 * 1024);
    if (bytes === null) return { kind: "unreadable" };
    const parsed = parsePendingEvent(bytes);
    if (parsed === null) return { kind: "invalid" };
    if (parsed.eventId !== eventId) return { kind: "invalid" };
    if (parsed.destination !== input.destinationId) return { kind: "invalid" };
    if (parsed.policyHash !== input.policyHash) continue;
    events.push(parsed);
  }
  return { kind: "ok", events };
}

const parsePendingEvent = (bytes: Uint8Array): CollectionEvent | null => {
  // 形の検証は J1 の parseCollectionEvent に任せる（独自形式を作らない）。
  const parsed = parseCollectionEvent(Buffer.from(bytes).toString("utf8"));
  if (!parsed.ok) return null;
  return parsed.event;
};

export type EffectiveViewDeps = {
  home: string;
  cwd: string;
  repoKey: string;
  /** 永続化済み machine ID（読めなければ null）。hook では作らない。 */
  machineId: string | null;
  /** 読み取り専用の git。import 時に通信・プロセス起動はしない。 */
  runGit: RunGit;
  /** learnings 層が注入するローカル repo の読取。 */
  readLocalRepo: () => readonly EffectiveLocalEntry[] | null;
  /** learnings 層が注入する common の読取。 */
  readLocalCommon: () => readonly EffectiveLocalEntry[] | null;
  /** 明示の no-sync 判定（未指定は absent）。 */
  noSync?: NoSyncState;
};

const safeLocal = (
  read: () => readonly EffectiveLocalEntry[] | null,
): readonly EffectiveLocalEntry[] | null => {
  try {
    return read();
  } catch {
    return null;
  }
};

/**
 * hook から使う入口。設定・origin・route・cache・pending・ローカルを同じ規則で合成する。
 * route は毎回引き直すので、宛先が変わった後に古い cache から注入しない。
 * 失敗は local-only へ畳み、ローカルの読取を止めない（blocked も注入を止めない）。
 */
export function loadEffectiveLearnings(deps: EffectiveViewDeps): EffectiveView {
  const localRepo = safeLocal(deps.readLocalRepo);
  const localCommon = safeLocal(deps.readLocalCommon);
  const noSync =
    deps.noSync ??
    loadNoSyncState({
      home: deps.home,
      repoKey: deps.repoKey,
      io: collectionFileIo,
    });

  let route: RouteDecision;
  const loaded = loadCollectionConfig({
    home: deps.home,
    io: collectionFileIo,
  });
  if (!loaded.ok) {
    route = { kind: "blocked", reason: "invalid-config" };
  } else {
    try {
      const origin = readSourceOrigin({ runGit: deps.runGit, cwd: deps.cwd });
      route = resolveDestination({
        channel: "learnings",
        origin,
        config: loaded,
        noSync,
      });
    } catch {
      route = { kind: "blocked", reason: "unknown-origin" };
    }
  }

  const repoDestinationFor = (repoKey: string): string | null => {
    if (!loaded.ok) return null;
    try {
      return classifyRepoDestination(
        loaded.config,
        repoKey,
        deps.noSync ??
          loadNoSyncState({
            home: deps.home,
            repoKey,
            io: collectionFileIo,
          }),
      );
    } catch {
      return null;
    }
  };
  const classifiedDestinationId = repoDestinationFor(deps.repoKey);

  const base: EffectiveViewInput = {
    route,
    sourceRepo: null,
    repoKey: deps.repoKey,
    machineId: deps.machineId,
    destinationId: null,
    localRepo,
    localCommon,
    pending: { kind: "ok", events: [] },
    catalog: null,
    shared: "not-routed",
    classifiedDestinationId,
    repoDestination: repoDestinationFor,
  };
  if (route.kind !== "routed") return readEffectiveLearnings(base);

  const destinationId = route.destination.id;
  const cached = readCachedGeneration({
    home: deps.home,
    destinationId,
    policyHash: route.destination.policyHash,
  });
  const pending = readDestinationPending({
    home: deps.home,
    destinationId,
    policyHash: route.destination.policyHash,
  });
  const shared: EffectiveSharedState =
    pending.kind !== "ok"
      ? pending.kind === "invalid"
        ? "pending-invalid"
        : "pending-unreadable"
      : cached.ok
        ? "ok"
        : cached.reason === "missing"
          ? "cache-missing"
          : cached.reason === "policy-mismatch"
            ? "cache-policy-mismatch"
            : cached.reason === "io"
              ? "cache-io"
              : "cache-invalid";
  return readEffectiveLearnings({
    ...base,
    sourceRepo: route.sourceRepo,
    destinationId,
    pending,
    catalog: cached.ok ? cached.generation.catalog : null,
    shared,
  });
}
