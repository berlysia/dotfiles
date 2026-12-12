import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { isSafeSessionId } from "../../session-id.ts";
import type { RunGit } from "../../run-git.ts";
import {
  memoryResult,
  learningReadFailure,
  sharedReadReason,
  type MemoryPhase,
  type MemoryRead,
  type MemoryReason,
  type MemoryResult,
} from "../../memory-result.ts";
import {
  COMMON_KEY,
  getExtra,
  isExpired,
  untilStateOf,
  type LearningEntry,
  type Parsed,
} from "./learnings-file.ts";
import { validateBody, validateTitle } from "./entry-text.ts";
import { recordInjections } from "./metrics-log.ts";
import { renderSituation } from "./render.ts";
import { resolveRepoKey } from "../../repo-key.ts";
import { matchTriggers } from "./triggers.ts";
import {
  loadEffectiveLearnings,
  type EffectiveLocalEntry,
  type EffectiveViewEntry,
} from "../../agent-collection/effective-view.ts";
import {
  formatEntryReference,
  type EntryReference,
} from "../../agent-collection/entry-reference.ts";
import {
  checkPathContainment,
  machineIdPath,
} from "../../agent-collection/journal.ts";
import { UUID_PATTERN } from "../../agent-collection/types.ts";
import {
  appendCache,
  appendInjected,
  hasControlChars,
  isValidAgentId,
  MAX_CACHE_LINES,
  readCache,
  readInjected,
  type SceneCacheEntry,
  type SceneReader,
} from "./scene-state.ts";
import {
  selectInjectable,
  type Candidate,
  type InjectionKind,
  SESSION_MAX_BYTES,
  SESSION_MAX_ITEMS,
} from "./select.ts";
import { readLearnings } from "./store.ts";
import type { Situation } from "./triggers.ts";

// 場面の注入の組み立て（Claude と Codex の入口が共有する）。入口ごとに違うのは
// 入力の形・state の置き場・situations の作り方だけで、ここは選んで描いて記録するところまで持つ

// 有効ビューの 1 件を、注入の候補（trigger 照合と描画）が使う形にしたもの。
// fileKey は trigger の文法（common の path 制限）を決めるだけで、保存先ではない。
export type EffectiveInjectionEntry = {
  entry: LearningEntry;
  fileKey: string;
  reference: EntryReference | null;
};

export type EffectiveInjection = {
  repo: readonly EffectiveInjectionEntry[];
  common: readonly EffectiveInjectionEntry[];
  /** 注入記録に残す共有 ID → 宛先つき参照。 */
  references: ReadonlyMap<string, EntryReference>;
  /** ローカル ID と衝突していて参照を決められない ID。 */
  ambiguous: ReadonlySet<string>;
  /** ローカルの repo / common を読めたか（読めないときは共有分だけを出す）。 */
  localRepoReadable: boolean;
  localCommonReadable: boolean;
  /** 同じ読取で確定した状態だけを保持する。本文や注入記録には渡さない。 */
  readResults?: readonly MemoryResult[];
};

const learningResult = (
  scope: "repo" | "common" | "shared",
  phase: MemoryPhase,
  reason: MemoryReason,
  partial = false,
): MemoryResult =>
  memoryResult({
    source: "learnings",
    scope,
    phase,
    method: "hook",
    reason,
    external: scope === "shared" ? true : null,
    ...(partial ? { partial: true } : {}),
  });

const localReadResult = (
  read: Parsed,
  scope: "repo" | "common",
): MemoryResult => {
  if (!read.ok) {
    return learningResult(scope, "pre", learningReadFailure(read.reason));
  }
  return learningResult(
    scope,
    "pre",
    read.value.readOnly
      ? "invalid-data"
      : read.value.entries.length === 0
        ? "no-match"
        : "ok",
  );
};

const scopeOf = (item: EffectiveInjectionEntry): "repo" | "common" | "shared" =>
  item.reference !== null
    ? "shared"
    : item.fileKey === COMMON_KEY
      ? "common"
      : "repo";

/** 選択・描画で既に確定した件数から、範囲ごとの取得結果を作る。再読取はしない。 */
export function injectionResults(
  injection: EffectiveInjection,
  input: {
    phase: MemoryPhase;
    matching: readonly EffectiveInjectionEntry[];
    shown: readonly EffectiveInjectionEntry[];
    unseen?: readonly EffectiveInjectionEntry[];
    allowUrl: boolean;
  },
): MemoryResult[] {
  const base = injection.readResults ?? [
    learningResult(
      "repo",
      input.phase,
      injection.localRepoReadable ? "ok" : "store-unreadable",
    ),
    learningResult(
      "common",
      input.phase,
      injection.localCommonReadable ? "ok" : "store-unreadable",
    ),
    ...([...injection.repo, ...injection.common].some(
      (item) => item.reference !== null,
    )
      ? [learningResult("shared", input.phase, "ok")]
      : []),
  ];
  return base.map((result) => {
    const scoped = (items: readonly EffectiveInjectionEntry[]) =>
      items.filter((item) => scopeOf(item) === result.scope);
    if (result.reason === "invalid-data" && scoped(input.shown).length > 0)
      return { ...result, phase: input.phase, status: "partial" };
    if (result.status === "unavailable" || result.status === "suppressed")
      return { ...result, phase: input.phase };
    const matching = scoped(input.matching);
    const shown = scoped(input.shown);
    const unseen = input.unseen === undefined ? matching : scoped(input.unseen);
    const invalid = matching.some(
      ({ entry }) =>
        !validateTitle(entry.title, { allowUrl: input.allowUrl }).ok ||
        !validateBody(entry.body, { allowUrl: input.allowUrl }).ok,
    );
    const reason: MemoryReason = invalid
      ? "invalid-data"
      : matching.length === 0
        ? "no-match"
        : shown.length === 0 || shown.length < unseen.length
          ? input.unseen !== undefined && unseen.length === 0
            ? "seen"
            : "limit"
          : "ok";
    return learningResult(
      result.scope as "repo" | "common" | "shared",
      input.phase,
      reason,
      shown.length > 0 && (reason === "invalid-data" || reason === "limit"),
    );
  });
}

const toLocalEntry = (entry: LearningEntry): EffectiveLocalEntry => ({
  id: entry.id,
  title: entry.title,
  body: entry.body,
  seen: entry.seen,
  updated: entry.updated,
  on: getExtra(entry, "on") ?? null,
  src: getExtra(entry, "src") ?? null,
  why: getExtra(entry, "why") ?? null,
  repos: entry.repos,
  ...(untilStateOf(entry).kind === "none"
    ? {}
    : {
        until:
          untilStateOf(entry).kind === "valid"
            ? (getExtra(entry, "until") ?? "")
            : "",
      }),
});

const toLearningEntry = (viewEntry: EffectiveViewEntry): LearningEntry => {
  const { entry } = viewEntry;
  const extra: Array<[string, string]> = [];
  if (entry.until !== undefined) extra.push(["until", entry.until]);
  if (entry.on !== null) extra.push(["on", entry.on]);
  if (entry.src !== null) extra.push(["src", entry.src]);
  if (entry.why !== null) extra.push(["why", entry.why]);
  return {
    id: entry.id,
    title: entry.title,
    body: entry.body,
    seen: entry.seen,
    updated: entry.updated,
    repos: [...entry.repos],
    extra,
  };
};

// 永続化済みの machine ID を読むだけ（hook では作らない・書かない）。
// 読めないときは null。同一 origin の判定は machineId が揃ったときだけ行う。
const readPersistedMachineId = (store: string): string | null => {
  const path = machineIdPath(store);
  // 途中の symlink（.state など）も拒否する。無い場合と読めない場合は null。
  const contained = checkPathContainment(store, path);
  if (!contained.ok) return null;
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 64) return null;
      const value = readFileSync(fd, "utf8").trim();
      return UUID_PATTERN.test(value) ? value : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
};

/**
 * Claude / Codex の全自動読取が共有する入口。設定・origin・route・cache・pending・
 * ローカルを同じ規則で合成する。cache が読めないときは共有分だけが落ち、
 * ローカルの注入はそのまま続く（hook は通信しない）。
 */
export function loadEffectiveInjection(input: {
  home: string;
  store: string;
  cwd: string;
  repoKey: string;
  runGit: RunGit;
}): EffectiveInjection {
  const repoRead = readLearnings(input.store, input.repoKey);
  const commonRead = readLearnings(input.store, COMMON_KEY);
  const localRepo = repoRead.ok
    ? repoRead.value.entries.map(toLocalEntry)
    : null;
  const localCommon = commonRead.ok
    ? commonRead.value.entries.map(toLocalEntry)
    : null;
  const view = loadEffectiveLearnings({
    home: input.home,
    cwd: input.cwd,
    repoKey: input.repoKey,
    machineId: readPersistedMachineId(input.store),
    runGit: input.runGit,
    readLocalRepo: () => localRepo,
    readLocalCommon: () => localCommon,
  });
  return {
    repo: view.repo.map((item) => ({
      entry: toLearningEntry(item),
      fileKey: input.repoKey,
      reference: item.reference,
    })),
    common: view.common.map((item) => ({
      entry: toLearningEntry(item),
      fileKey: COMMON_KEY,
      reference: item.reference,
    })),
    references: view.refs,
    ambiguous: new Set(view.ambiguousIds),
    localRepoReadable: localRepo !== null,
    localCommonReadable: localCommon !== null,
    readResults: [
      localReadResult(repoRead, "repo"),
      ...(commonRead.ok &&
      !commonRead.value.readOnly &&
      view.common.length === 0 &&
      view.suppressed.some((item) => item.reason === "foreign-source")
        ? [learningResult("common", "pre", "policy")]
        : [localReadResult(commonRead, "common")]),
      ...(view.route.kind === "routed"
        ? [learningResult("shared", "pre", sharedReadReason(view.shared))]
        : []),
    ],
  };
}

// 有効ビューを渡さない呼出し（既存のテスト・道具）は、従来どおりローカルの
// store だけを読む。共有 cache も設定も読まないので、ここから通信は起きない。
function localInjection(store: string, repoKey: string): EffectiveInjection {
  const repoRead = readLearnings(store, repoKey);
  const commonRead = readLearnings(store, COMMON_KEY);
  return {
    repo:
      repoRead.ok === false
        ? []
        : repoRead.value.entries.map((entry) => ({
            entry,
            fileKey: repoKey,
            reference: null,
          })),
    common:
      commonRead.ok === false
        ? []
        : commonRead.value.entries.map((entry) => ({
            entry,
            fileKey: COMMON_KEY,
            reference: null,
          })),
    references: new Map(),
    ambiguous: new Set(),
    localRepoReadable: repoRead.ok,
    localCommonReadable: commonRead.ok,
    readResults: [
      localReadResult(repoRead, "repo"),
      localReadResult(commonRead, "common"),
    ],
  };
}

/**
 * SessionStart の記録に渡す宛先つき参照。既存の log writer の items.ref に渡す。
 * Claude の入口と、J7a が接続する Codex CLI の入口が同じ対応を使う。
 */
export function sessionInjectionReferences(
  injection: EffectiveInjection,
): ReadonlyArray<{ id: string; ref: string }> {
  const rows: Array<{ id: string; ref: string }> = [];
  for (const item of injection.repo) {
    if (item.reference === null) continue;
    if (injection.ambiguous.has(item.entry.id)) continue;
    rows.push({
      id: item.entry.id,
      ref: formatEntryReference(item.reference),
    });
  }
  return rows;
}

export type InjectSceneInput = {
  stateDir: string;
  store: string;
  cwd: string;
  sessionId: string;
  agent: string;
  reader: SceneReader;
  kind: InjectionKind;
  // cwd の toplevel から場面を作る。空配列は「何も出さない」
  situations: (toplevel: string) => Situation[];
  hint: string | null;
  runGit: RunGit;
  now: Date;
  // cwd がこれらと重なるとき（同じ・上・下）は注入しない。空なら検査しない
  protectedPaths: readonly string[];
  // 有効ビューの読取。省略時はローカルの store だけを読む（view を持たない呼出しの互換）。
  // 入口（Claude の pre/path/fail・Codex・SessionStart）は必ず指定する
  effective?: (input: {
    repoKey: string;
    cwd: string;
  }) => EffectiveInjection | null;
};

// 候補の同一性は、共有由来なら宛先つき参照（`<destinationId>:<id>`）で持つ。
// ローカル ID と共有 ID が同じでも、別の項目として選べるようにするため。
const injectionCandidates = (
  injection: EffectiveInjection,
  situations: readonly Situation[],
  now: Date,
): Candidate[] => {
  const candidates: Candidate[] = [];
  for (const item of [...injection.repo, ...injection.common]) {
    if (isExpired(item.entry, now)) continue;
    for (const situation of situations) {
      const trigger = matchTriggers(item.entry, item.fileKey, situation);
      if (trigger === null) continue;
      // ローカル ID と共有 ID が衝突した項目は、自動の注入では出さない。
      // どちらの項目か明示の宛先が決まるまで、裸の ID で出さない
      // （後の feedback を別 entry に付けない）。
      if (injection.ambiguous.has(item.entry.id)) continue;
      const reference =
        item.reference === null
          ? undefined
          : formatEntryReference(item.reference);
      candidates.push({
        entry: item.entry,
        fileKey: item.fileKey,
        trigger,
        ...(reference === undefined ? {} : { key: reference, ref: reference }),
      });
      break;
    }
  }
  return candidates;
};

// toplevel はセッション内でキャッシュする。有効ビューの入口では repoKey と origin を読み直す。
// 起動する git は rev-parse と resolveRepoKey が使う読み取りのサブコマンドだけ
// （status や diff のような作業ツリーを触るものは使わない）。timeout・fsmonitor 無効・
// GIT_OPTIONAL_LOCKS・stdin を閉じる、は runGit（createRunGit）の側が持つ
function resolveRepo(
  cwd: string,
  runGit: RunGit,
): Omit<SceneCacheEntry, "cwd"> | null {
  const top = runGit(["rev-parse", "--show-toplevel"], cwd);
  if (!top.ok || !isAbsolute(top.stdout)) return null;
  const repoKey = resolveRepoKey(cwd, runGit);
  return repoKey === null ? null : { repoKey, toplevel: top.stdout };
}

// まだ無いパスは、最も近い既存の親を realpath し、無い区間をその後ろにつなぐ。
// 親そのもので比べると、`~/.codex/other` のような無関係の cwd まで弾いてしまう
function realpathAllowMissing(path: string): string {
  const missing: string[] = [];
  let at = path;
  for (;;) {
    try {
      return join(realpathSync(at), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = dirname(at);
      if (parent === at) throw error;
      missing.push(basename(at));
      at = parent;
    }
  }
}

const isInside = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return (
    rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel))
  );
};

// 解決に失敗したら true（= 注入しない）
function overlapsProtected(cwd: string, protectedPaths: readonly string[]) {
  try {
    const real = realpathSync(cwd);
    return protectedPaths.some((path) => {
      const protectedReal = realpathAllowMissing(path);
      return isInside(real, protectedReal) || isInside(protectedReal, real);
    });
  } catch {
    return true;
  }
}

// 描いた文を返す。null は「何も出さない」で、state・store・git のどれが失敗してもここへ畳む
// （hook は何も止めない）
export function injectScene(input: InjectSceneInput): string | null {
  return injectSceneDetailed(input).text;
}

export function injectSceneDetailed(
  input: InjectSceneInput,
): MemoryRead<string | null> {
  const phase: MemoryPhase = input.kind === "path" ? "path" : "pre";
  const stopped = (reason: MemoryReason): MemoryRead<string | null> => ({
    text: null,
    results: [learningResult("repo", phase, reason)],
  });
  let gitFailed = false;
  const runGit: RunGit = (args, cwd) => {
    const result = input.runGit(args, cwd);
    if (!result.ok) gitFailed = true;
    return result;
  };
  try {
    if (!isSafeSessionId(input.sessionId) || !isValidAgentId(input.agent))
      return stopped("policy");
    if (!isAbsolute(input.cwd) || hasControlChars(input.cwd))
      return stopped("unknown-scope");
    if (
      input.protectedPaths.length > 0 &&
      overlapsProtected(input.cwd, input.protectedPaths)
    )
      return stopped("protected");
    if (!existsSync(join(input.store, ".git"))) return stopped("no-clone");

    const { stateDir, store, sessionId, agent, kind } = input;
    const cache = readCache(stateDir, sessionId);
    if (cache === null) return stopped("store-unreadable");
    let repo: Omit<SceneCacheEntry, "cwd"> | null =
      [...cache.entries].reverse().find((e) => e.cwd === input.cwd) ?? null;
    if (repo === null) {
      if (cache.lineCount >= MAX_CACHE_LINES) return stopped("limit");
      repo = resolveRepo(input.cwd, runGit);
      if (repo === null)
        return stopped(gitFailed ? "git-failed" : "unknown-scope");
      const entry = { cwd: input.cwd, ...repo };
      if (!appendCache(stateDir, sessionId, entry))
        return stopped("store-unreadable");
    }

    // 有効ビューを使う入口では source identity も再確認する。toplevel だけを
    // 再利用し、origin の変更後に古い repo のローカル本文を注入しない。
    if (
      input.effective &&
      cache.entries.some((entry) => entry.cwd === input.cwd)
    ) {
      const currentKey = resolveRepoKey(input.cwd, runGit);
      if (currentKey === null)
        return stopped(gitFailed ? "git-failed" : "unknown-scope");
      if (currentKey !== repo.repoKey) {
        repo = { ...repo, repoKey: currentKey };
        if (!appendCache(stateDir, sessionId, { cwd: input.cwd, ...repo }))
          return stopped("store-unreadable");
      }
    }

    const situations = input.situations(repo.toplevel);
    if (situations.length === 0) return stopped("no-match");

    const injection = input.effective
      ? input.effective({ repoKey: repo.repoKey, cwd: input.cwd })
      : localInjection(store, repo.repoKey);
    if (injection === null) return stopped("policy");
    const candidates = injectionCandidates(injection, situations, input.now);
    const entriesFor = (items: readonly Candidate[]) =>
      [...injection.repo, ...injection.common].filter((item) =>
        items.some(
          (candidate) =>
            candidate.entry === item.entry &&
            candidate.fileKey === item.fileKey &&
            candidate.ref ===
              (item.reference === null
                ? undefined
                : formatEntryReference(item.reference)),
        ),
      );
    const matching = entriesFor(candidates);
    const detailed = (
      text: string | null,
      shown: readonly EffectiveInjectionEntry[],
      unseen?: readonly EffectiveInjectionEntry[],
    ): MemoryRead<string | null> => ({
      text,
      results: injectionResults(injection, {
        phase,
        matching,
        shown,
        ...(unseen === undefined ? {} : { unseen }),
        allowUrl: false,
      }),
    });
    if (candidates.length === 0) return detailed(null, []);

    const injected = readInjected(stateDir, sessionId);
    if (injected === null) return stopped("store-unreadable");
    const blocking: readonly InjectionKind[] =
      kind === "fail" ? ["fail"] : ["pre", "path"];
    const already = new Set(
      injected.records
        .filter(
          (record) => record.agent === agent && blocking.includes(record.kind),
        )
        .map((record) => record.ref ?? record.id),
    );
    const unseen = entriesFor(
      candidates.filter(
        (candidate) =>
          !already.has(candidate.key ?? candidate.ref ?? candidate.entry.id),
      ),
    );
    const { selected, remainingBytes } = selectInjectable({
      candidates,
      injected,
      kind,
      agent,
    });
    const rendered = renderSituation(
      selected,
      kind,
      remainingBytes,
      input.hint,
    );
    if (rendered.text === null) {
      // 全体の件数・バイト枠を使い切ったときは、既出より上限を優先する。
      const remaining =
        injected.totalCount >= SESSION_MAX_ITEMS ||
        injected.totalBytes >= SESSION_MAX_BYTES
          ? matching
          : unseen;
      return detailed(null, [], remaining);
    }

    // 文を返す前に記録する。書けなければ出さない（上限と重複抑止が外れるより、出さない方を選ぶ）
    // 同じ ID の候補が複数選ばれた場合は、どちらの参照か決められないので書かない
    // （ローカルと共有が同じ ID を持つとき、feedback を別 entry に付けない）。
    const idCounts = new Map<string, number>();
    for (const candidate of selected)
      idCounts.set(
        candidate.entry.id,
        (idCounts.get(candidate.entry.id) ?? 0) + 1,
      );
    const refById = new Map<string, string>();
    for (const candidate of selected) {
      if (candidate.ref === undefined) continue;
      if ((idCounts.get(candidate.entry.id) ?? 0) !== 1) continue;
      refById.set(candidate.entry.id, candidate.ref);
    }
    for (const item of rendered.items) {
      // 共有由来の項目は、宛先と canonical ID の対応も残す（後の feedback が
      // 別 entry に付かないようにする）。ローカル ID と衝突する ID は参照を書かない。
      const referenceText = refById.get(item.id);
      const reference =
        referenceText === undefined
          ? undefined
          : injection.references.get(item.id);
      const record =
        reference === undefined || referenceText === undefined
          ? { agent, id: item.id, kind, bytes: item.bytes }
          : {
              agent,
              id: item.id,
              kind,
              bytes: item.bytes,
              ref: referenceText,
            };
      if (!appendInjected(stateDir, sessionId, record))
        return stopped("store-unreadable");
    }
    // 記録は指標で安全の仕組みではない。書けなくても文は返す
    recordInjections(store, {
      at: input.now,
      repoKey: repo.repoKey,
      kind,
      items: rendered.items.map((item) => {
        const ref = refById.get(item.id);
        return ref === undefined ? item : { ...item, ref };
      }),
      reader: input.reader,
    });
    return detailed(
      rendered.text,
      entriesFor(
        selected.filter((candidate) =>
          rendered.items.some((item) => item.id === candidate.entry.id),
        ),
      ),
      unseen,
    );
  } catch {
    return stopped("store-unreadable");
  }
}
