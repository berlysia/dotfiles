import { lstatSync, readFileSync } from "node:fs";
import {
  basename,
  dirname,
  join,
  relative,
  resolve,
  isAbsolute,
} from "node:path";
import type { Stats } from "node:fs";
import {
  loadCollectionConfig,
  loadNoSyncState,
  type LoadCollectionConfigResult,
} from "../agent-collection/config.ts";
import {
  parseCanonicalRepo,
  parseOriginUrl,
  readSourceOrigin,
  type SourceOrigin,
} from "../agent-collection/origin.ts";
import { resolveDestination } from "../agent-collection/routes.ts";
import {
  resolveAuthToken,
  tokenEnvironment,
  verifyDestination,
  type AuthDeps,
  type AuthFailure,
} from "../agent-collection/auth.ts";
import { runGhtkn } from "../agent-collection/ghtkn.ts";
import {
  PERSONAL_DESTINATION_ID,
  PERSONAL_FEEDBACK_REPO,
  type CollectionConfig,
  type CollectionIo,
  type Destination,
  type DestinationRef,
  type GhtknAuthProfile,
  type TokenEnvAuthProfile,
} from "../agent-collection/types.ts";
import type { RunGit } from "../run-git.ts";
import { DAY_MS, FEEDBACK_OWNER, PUBLIC_REPO } from "./constants.ts";
import type {
  FeedbackDeps,
  FeedbackDestinationStamp,
  FeedbackHoldReason,
  RedirectCheckTerm,
} from "./deps.ts";
import type { FeedbackItemV1 } from "./item.ts";
import {
  openGh,
  type FeedbackDestination,
  type FeedbackIssue,
  type GhDeps,
  type GhEnvironmentCheck,
  type GhResult,
} from "./gh.ts";
import { classifyIssue } from "./issue-body.ts";
import { isFeedbackId } from "./item.ts";
import {
  destinationArea,
  feedbackAreaRoot,
  legacyArea,
  openSpool,
  type LocalPlace,
} from "./spool.ts";

type FeedbackErrorCode = Extract<GhResult<never>, { ok: false }>["error"];

const PUBLIC_FORGE_HOSTS = new Set([
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
]);

export function redirectCheckTerms(
  url: string,
  cwd: string,
): RedirectCheckTerm[] {
  const parsed = parseOriginUrl(url);
  if (!parsed.ok) return [];
  const terms: RedirectCheckTerm[] = [
    { kind: "origin-host", value: url, bounded: true },
    { kind: "cwd-path", value: cwd, bounded: true },
  ];
  // A public forge's host names no company, and dotfiles feedback often has
  // to mention it, so only a private host is a term on its own.
  if (!PUBLIC_FORGE_HOSTS.has(parsed.value.host.toLowerCase()))
    terms.push({
      kind: "origin-host",
      value: parsed.value.host,
      bounded: false,
    });
  for (const [kind, value] of [
    ["repo", parsed.value.repo],
    ["owner", parsed.value.owner],
    ["cwd-name", basename(cwd)],
  ] as const)
    if (value.length >= 4) terms.push({ kind, value, bounded: false });
  return terms;
}

const compactCheck = (text: string) =>
  text.replace(/[-_.\s]/g, "").toLowerCase();
export function checkRedirectContent(
  fields: Pick<FeedbackItemV1, "title" | "target" | "body">,
  terms: readonly RedirectCheckTerm[],
): {
  field: "title" | "target" | "body";
  kind: RedirectCheckTerm["kind"];
} | null {
  for (const field of ["title", "target", "body"] as const) {
    for (const term of terms) {
      if (!term.bounded) {
        if (compactCheck(fields[field]).includes(compactCheck(term.value)))
          return { field, kind: term.kind };
        continue;
      }
      const text = fields[field].toLowerCase();
      const needle = term.value.toLowerCase();
      let start = 0;
      for (;;) {
        const index = text.indexOf(needle, start);
        if (index < 0) break;
        if (
          !/[a-z0-9]/i.test(text[index - 1] ?? "") &&
          !/[a-z0-9]/i.test(text[index + needle.length] ?? "")
        )
          return { field, kind: term.kind };
        start = index + 1;
      }
    }
  }
  return null;
}

export type RedirectPathDeps = {
  runChezmoi(): Promise<string | null>;
  realpath(path: string): Promise<string>;
  lstat(path: string): Promise<Pick<Stats, "isDirectory" | "isFile">>;
  exists(path: string): Promise<boolean>;
};

export async function resolveFeedbackRedirect(input: {
  home: string;
  cwd: string;
  target: string;
  paths: RedirectPathDeps;
}): Promise<string | null> {
  const { paths } = input;
  let source: string | null = null;
  try {
    source = await paths.runChezmoi();
  } catch {
    /* 配置元を読めないときも既定の checkout を調べる。 */
  }
  try {
    const candidates = [
      ...(source ? [dirname(source.trim())] : []),
      join(input.home, ".local/share/chezmoi"),
    ];
    let checkout: string | null = null;
    for (const candidate of candidates) {
      if (
        isAbsolute(candidate) &&
        (await paths.exists(join(candidate, ".chezmoiroot"))) &&
        (await paths.lstat(join(candidate, ".chezmoiroot"))).isFile()
      ) {
        checkout = await paths.realpath(candidate);
        break;
      }
    }
    if (checkout === null) return null;
    const target = await paths.realpath(resolve(input.cwd, input.target));
    const rel = relative(checkout, target);
    if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
    const stat = await paths.lstat(target);
    if (!stat.isFile() && !stat.isDirectory()) return null;
    let directory = stat.isDirectory() ? target : dirname(target);
    while (directory !== checkout) {
      if (await paths.exists(join(directory, ".git"))) return null;
      directory = dirname(directory);
    }
    return checkout;
  } catch {
    return null;
  }
}

export type TargetDeps = Pick<
  FeedbackDeps,
  | "root"
  | "home"
  | "repo"
  | "runGh"
  | "fs"
  | "uid"
  | "now"
  | "pid"
  | "randomBytes"
  | "isPidAlive"
  | "getPidStartTime"
> & {
  // 1 回の実行の中で宛先の確認を使い回す。無ければ resolveTarget が自分の分を作る。
  ensureDestination?: () => Promise<GhResult<void>>;
  // 明示された宛先。無いときは従来の個人用 root と repo だけを見る。
  scope?: FeedbackScope;
};
export type ResolvedTarget =
  | { kind: "issue"; issue: FeedbackIssue }
  | { kind: "local"; id: string; place: LocalPlace }
  | { kind: "invalid"; reason: string }
  | { kind: "not-found" }
  | { kind: "ambiguous"; numbers: number[] }
  | {
      kind: "gh-failed";
      error: FeedbackErrorCode;
      message: string;
      hint: string;
    };

const ISSUE_NUMBER = /^#([1-9]\d*)$/;
const LIST_HINT = "一覧で見つからない。`#番号` で指定する";
const CONFIG_MAX_BYTES = 64 * 1024;

// ---- 宛先の解決（plan-5 T2） ---------------------------------------------------
//
// 保存先（destination）と source（どの repo の feedback か）は別物として扱う。
// 判定は J1 の loadCollectionConfig / readSourceOrigin / resolveDestination に任せ、
// ここでは「どの領域と repo を使うか」と「書き込み前の確認」だけを組み立てる。

/** config.json を読むための実 fs。import 時には何もしない。 */
export function feedbackConfigIo(): Pick<
  CollectionIo,
  "fileKind" | "readText"
> {
  return {
    fileKind: (path) => {
      try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) return "symlink";
        return stat.isFile() ? "file" : "other";
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT" ? "missing" : "other";
      }
    },
    readText: (path) => {
      try {
        if (lstatSync(path).size > CONFIG_MAX_BYTES)
          return { ok: false, reason: "too-large" };
        return { ok: true, text: readFileSync(path, "utf8") };
      } catch {
        return { ok: false, reason: "unreadable" };
      }
    },
  };
}

export type FeedbackScope = {
  /** gh の呼び出し先・creator・公開先。 */
  destination: FeedbackDestination;
  /** pending/held/failed/sent を置く領域。 */
  area: FeedbackAreaKind;
  /** その領域の spool root。 */
  root: string;
  /** 宛先の検証に使う設定（legacy も組み込み設定を持つ）。 */
  config: CollectionConfig;
  /** token-env の資格情報を読む環境。値は保存しない。 */
  parentEnv: Readonly<Record<string, string | undefined>>;
};

// FeedbackArea は spool の型なので、ここでは同じ形をそのまま使う。
type FeedbackAreaKind = NonNullable<Parameters<typeof feedbackAreaRoot>[1]>;

export type ScopeInput = {
  root: string;
  config: CollectionConfig;
  destination: FeedbackDestination;
  parentEnv?: Readonly<Record<string, string | undefined>>;
};

export type ScopeResult =
  | { ok: true; scope: FeedbackScope }
  | { ok: false; reason: "invalid-destination-id" };

/** 設定の destination を、gh と spool が使う形に写す。保存先が無ければ null。 */
export function destinationOfConfig(
  config: CollectionConfig,
  entry: Destination,
): FeedbackDestination | null {
  const repo = entry.feedbackRepo;
  if (repo === null) return null;
  const parsed = parseCanonicalRepo(repo);
  if (!parsed.ok) return null;
  const profile = config.authProfiles[entry.authProfile];
  const legacy = profile?.kind === "legacy-personal-feedback";
  // creator は認証済みの actor。org の repo では owner と一致しない。
  // token-env も ghtkn も、gh の資格情報から決まる本人（expectedLogin）が actor。
  // どちらでもない（legacy 以外の未知の kind）だけ owner を使う。
  const actor = legacy
    ? FEEDBACK_OWNER
    : profile?.kind === "token-env" || profile?.kind === "ghtkn"
      ? profile.expectedLogin
      : parsed.value.owner;
  return {
    id: entry.id,
    host: parsed.value.host,
    owner: parsed.value.owner,
    apiRepo: `${parsed.value.owner}/${parsed.value.repo}`,
    canonicalRepo: parsed.value.canonical,
    authProfile: entry.authProfile,
    policyHash: entry.policyHash,
    actor,
    legacy,
    // J1 の設定 schema に公開先は無い。明示宛先から公開へは昇格しない。
    publicRepo: legacy ? PUBLIC_REPO : null,
  };
}

/**
 * 宛先の領域と root を決める。組み込み personal（設定ファイルが無い端末）だけが
 * 従来の legacy root を使い、それ以外は destinations/<id>/ に分ける。
 */
export function scopeFor(input: ScopeInput): ScopeResult {
  const legacy =
    input.destination.legacy && input.config.personalSource === "builtin";
  const area: FeedbackAreaKind = legacy
    ? legacyArea
    : destinationArea({
        id: input.destination.id,
        policyHash: input.destination.policyHash,
      });
  const root = feedbackAreaRoot(input.root, area);
  if (!root.ok) return { ok: false, reason: root.reason };
  return {
    ok: true,
    scope: {
      destination: input.destination,
      area,
      root: root.root,
      config: input.config,
      parentEnv: input.parentEnv ?? {},
    },
  };
}

export type FeedbackRouteReading = {
  config: LoadCollectionConfigResult;
  origin: SourceOrigin;
};

/** cwd の origin と設定を読む。通信しない。 */
export function readFeedbackRoute(input: {
  home: string;
  cwd: string;
  runGit?: RunGit;
  io?: Pick<CollectionIo, "fileKind" | "readText">;
}): FeedbackRouteReading {
  const config = loadCollectionConfig({
    home: input.home,
    io: input.io ?? feedbackConfigIo(),
  });
  // route を読めない（git が無い・引数が無い）場合も「origin 不明」として扱う。
  const runGit: RunGit = input.runGit ?? (() => ({ ok: false, status: null }));
  return { config, origin: readSourceOrigin({ runGit, cwd: input.cwd }) };
}

export type FeedbackRouting =
  | { kind: "routed"; scope: FeedbackScope; sourceRepo: string }
  | {
      kind: "held";
      reason: FeedbackHoldReason;
      detail: string;
      redirectable: boolean;
    };

const HELD_DETAIL: Record<string, string> = {
  "no-sync": "no-sync が有効",
  "no-origin": "origin が無い",
  "git-error": "origin を読めない",
  "invalid-origin": "origin の形が正しくない",
  unmatched: "この origin に対応する宛先が無い",
  disabled: "学びの通信は無効（feedback には影響しない）",
  "invalid-config": "設定を受理できない",
  "ambiguous-origin": "origin が一意でない",
  "unknown-origin": "origin を読めない",
};

/** 新しい send の宛先。決められないものは保留の理由にして、個人宛へ流さない。 */
export function resolveFeedbackSendRoute(input: {
  root: string;
  home: string;
  cwd: string;
  runGit?: RunGit;
  parentEnv?: Readonly<Record<string, string | undefined>>;
  io?: Pick<CollectionIo, "fileKind" | "readText">;
}): FeedbackRouting {
  const reading = readFeedbackRoute(input);
  const noSync = loadNoSyncState({
    home: input.home,
    repoKey: reading.origin.ok ? reading.origin.value.canonical : null,
    io: input.io ?? feedbackConfigIo(),
  });
  const decision = resolveDestination({
    channel: "feedback",
    origin: reading.origin,
    config: reading.config,
    noSync,
  });
  if (decision.kind === "routed") {
    const config = reading.config.ok ? reading.config.config : null;
    const entry =
      config === null
        ? undefined
        : config.destinations.find(
            (destination) => destination.id === decision.destination.id,
          );
    const destination =
      config === null || entry === undefined
        ? null
        : destinationOfConfig(config, entry);
    if (
      config !== null &&
      destination !== null &&
      destination.canonicalRepo === decision.destination.repo
    ) {
      const scope = scopeFor({
        root: input.root,
        config,
        destination,
        ...(input.parentEnv === undefined
          ? {}
          : { parentEnv: input.parentEnv }),
      });
      if (scope.ok)
        return {
          kind: "routed",
          scope: scope.scope,
          sourceRepo: decision.sourceRepo,
        };
    }
    return {
      kind: "held",
      reason: "destination-unverified",
      detail: "宛先の設定を読めない",
      redirectable: false,
    };
  }
  // origin を読めない・一意でない send は推測せず保留にする（個人宛と決めつけない）。
  // 由来を復元できないものは source-unknown、それ以外は宛先の方針の問題として残す。
  const heldReason: FeedbackHoldReason = !reading.origin.ok
    ? "source-unknown"
    : decision.kind === "local-only" && decision.reason === "no-sync"
      ? "policy-conflict"
      : "destination-unverified";
  const detail = reading.origin.ok
    ? (HELD_DETAIL[decision.reason] ?? decision.reason)
    : (HELD_DETAIL[reading.origin.reason] ?? reading.origin.reason);
  const origin = reading.origin;
  const redirectable =
    origin.ok &&
    reading.config.ok &&
    noSync === "absent" &&
    decision.kind === "local-only" &&
    decision.reason === "unmatched" &&
    !reading.config.config.routes.some((route) =>
      route.kind === "sourceRepo"
        ? route.sourceRepo === origin.value.canonical
        : route.sourceOwner === `${origin.value.host}/${origin.value.owner}`,
    );
  return { kind: "held", reason: heldReason, detail, redirectable };
}

export type ScopeLookup =
  | { kind: "found"; scope: FeedbackScope }
  | { kind: "unknown"; id: string }
  | { kind: "unsupported"; id: string }
  | { kind: "blocked"; reason: string };

/** `--destination <id>` の解決。指定の無い `#番号` を別 repo へ探しに行かないために使う。 */
export function lookupFeedbackScope(input: {
  root: string;
  home: string;
  destinationId: string;
  parentEnv?: Readonly<Record<string, string | undefined>>;
  io?: Pick<CollectionIo, "fileKind" | "readText">;
}): ScopeLookup {
  const loaded = loadCollectionConfig({
    home: input.home,
    io: input.io ?? feedbackConfigIo(),
  });
  if (!loaded.ok) return { kind: "blocked", reason: loaded.reason };
  const entry = loaded.config.destinations.find(
    (destination) => destination.id === input.destinationId,
  );
  if (entry === undefined) return { kind: "unknown", id: input.destinationId };
  const destination = destinationOfConfig(loaded.config, entry);
  if (destination === null) return { kind: "unsupported", id: entry.id };
  const scope = scopeFor({
    root: input.root,
    config: loaded.config,
    destination,
    ...(input.parentEnv === undefined ? {} : { parentEnv: input.parentEnv }),
  });
  return scope.ok
    ? { kind: "found", scope: scope.scope }
    : { kind: "blocked", reason: scope.reason };
}

/** 設定にある feedback 宛先をすべて開く（status/list 用）。 */
export function feedbackScopes(input: {
  root: string;
  config: CollectionConfig;
  parentEnv?: Readonly<Record<string, string | undefined>>;
}): FeedbackScope[] {
  const scopes: FeedbackScope[] = [];
  for (const entry of input.config.destinations) {
    const destination = destinationOfConfig(input.config, entry);
    if (destination === null) continue;
    const scope = scopeFor({
      root: input.root,
      config: input.config,
      destination,
      ...(input.parentEnv === undefined ? {} : { parentEnv: input.parentEnv }),
    });
    if (scope.ok) scopes.push(scope.scope);
  }
  return scopes;
}

/** 設定と、その設定が指す feedback 宛先の一覧を読む（status/list 用）。 */
export function readFeedbackScopes(input: {
  root: string;
  home: string;
  parentEnv?: Readonly<Record<string, string | undefined>>;
  io?: Pick<CollectionIo, "fileKind" | "readText">;
}): { config: LoadCollectionConfigResult; scopes: FeedbackScope[] } {
  const config = loadCollectionConfig({
    home: input.home,
    io: input.io ?? feedbackConfigIo(),
  });
  if (!config.ok) return { config, scopes: [] };
  return {
    config,
    scopes: feedbackScopes({
      root: input.root,
      config: config.config,
      ...(input.parentEnv === undefined ? {} : { parentEnv: input.parentEnv }),
    }),
  };
}

// 資格情報の失敗は、そのまま記録できる固定の code へ写す。unlock のような
// 利用者の操作が要る種類なので、auth や other に潰さず区別を残す。
function authFailureCode(reason: AuthFailure): FeedbackErrorCode {
  switch (reason) {
    case "network":
      return "network";
    case "gh-missing":
      return "gh-missing";
    case "not-private":
    case "owner-mismatch":
      return "not-private";
    case "credentials-locked":
    case "credentials-agent-down":
    case "credentials-unavailable":
      return reason;
    case "authentication":
    case "missing-credentials":
    case "identity-mismatch":
    case "missing-profile":
    case "unsupported-profile":
    case "host-mismatch":
      return "auth";
    default:
      return "other";
  }
}

/**
 * 1 回の実行の中で、宛先の検証と gh の環境に同じ AuthDeps を使う。ghtkn の結果は
 * AuthDeps 単位で覚えられるので、同じ instance を渡すことで起動は 1 回になる。
 * deps（実行ごとに 1 つ）と宛先の組で覚えるので、別の実行へは持ち越さない。
 */
const resolverDepsByRun = new WeakMap<object, Map<string, AuthDeps>>();

function resolverDepsKey(scope: FeedbackScope): string {
  return [
    scope.destination.id,
    scope.destination.authProfile,
    scope.destination.policyHash,
  ].join("\u0000");
}

/**
 * 宛先 1 つのための AuthDeps。ghtkn の起動は共通層の I/O module（runGhtkn）に
 * 閉じてあり、ここは本物を注入するだけ。token は戻り値にだけ入れ、保存しない。
 */
export function resolverDepsFor(
  deps: Pick<FeedbackDeps, "home" | "runGh">,
  scope: FeedbackScope,
): AuthDeps {
  let byScope = resolverDepsByRun.get(deps);
  if (byScope === undefined) {
    byScope = new Map<string, AuthDeps>();
    resolverDepsByRun.set(deps, byScope);
  }
  const key = resolverDepsKey(scope);
  const existing = byScope.get(key);
  if (existing !== undefined) return existing;
  const created: AuthDeps = {
    home: deps.home,
    parentEnv: scope.parentEnv,
    runGh: (call) =>
      deps
        .runGh(call.argv, { timeoutMs: call.timeoutMs, env: call.env })
        .then((value) => ({ ...value, timedOut: value.timedOut === true })),
    runGhtkn,
  };
  byScope.set(key, created);
  return created;
}

/**
 * 書き込み前の宛先検証。legacy は gh.ts の従来検査に任せ、明示宛先だけ
 * J1 の verifyDestination を通す。理由コードだけを返し、token は含めない。
 */
export async function verifyScope(
  scope: FeedbackScope,
  deps: Pick<FeedbackDeps, "home" | "runGh">,
): Promise<GhResult<void>> {
  const destination = scope.destination;
  const ref: DestinationRef = {
    id: destination.id,
    repo: destination.canonicalRepo,
    authProfile: destination.authProfile,
    policyHash: destination.policyHash,
  };
  // legacy 認証は「未設定の組み込み personal の固定 repo」だけ。それ以外は J1 に判定させる
  // （明示設定で legacy 経路を開けない）。
  if (
    destination.legacy &&
    (destination.canonicalRepo !== PERSONAL_FEEDBACK_REPO ||
      scope.area.kind !== "legacy")
  )
    return {
      ok: false,
      error: "auth",
      permanent: false,
      message: "unsupported-profile",
    };
  // 環境（scopeEnvironment）と同じ AuthDeps を渡す。ghtkn の起動は実行あたり 1 回。
  const result = await verifyDestination(resolverDepsFor(deps, scope), {
    channel: "feedback",
    destination: ref,
    config: scope.config,
  });
  return result.ok
    ? { ok: true, value: undefined }
    : {
        ok: false,
        error: authFailureCode(result.reason),
        permanent: false,
        message: result.reason,
      };
}

/**
 * 明示宛先の gh 環境。token-env は選択した変数の値だけを、ghtkn は受け取った token
 * だけを GH_TOKEN 系へ渡し、host を固定する。値は戻り値にだけ入れ、保存もログ出力も
 * しない。資格情報を用意できなければ理由コードを返し、gh を起動しない。
 * この関数は gh を呼ぶ直前にだけ呼ばれる（呼ばない実行では ghtkn も起動しない）。
 */
export function scopeEnvironment(
  scope: FeedbackScope,
  deps: Pick<FeedbackDeps, "home" | "runGh">,
): GhEnvironmentCheck {
  const profile = scope.config.authProfiles[scope.destination.authProfile];
  if (profile === undefined)
    return { ok: false, error: "auth", message: "missing-profile" };
  // 認証源は token-env と ghtkn だけ。legacy は gh-auth wrapper に任せるので、
  // ここで token を決めない（明示宛先としても開かない）。
  if (profile.kind !== "token-env" && profile.kind !== "ghtkn")
    return { ok: false, error: "auth", message: "unsupported-profile" };
  if (profile.host !== scope.destination.host)
    return { ok: false, error: "auth", message: "host-mismatch" };
  const resolved = resolveAuthToken(resolverDepsFor(deps, scope), profile);
  if (!resolved.ok)
    return {
      ok: false,
      error: authFailureCode(resolved.reason),
      message: resolved.reason,
    };
  return {
    ok: true,
    env: tokenEnvironment(
      { home: deps.home, parentEnv: scope.parentEnv },
      // tokenEnvironment が見るのは host だけ。ghtkn は親環境の token 変数を
      // 持たないので空の名前を渡し、値を読ませない（値は上の resolved だけ）。
      tokenEnvironmentProfile(profile),
      resolved.token,
    ),
  };
}

/** token-env と ghtkn の共通部分（host）だけを持つ、環境づくり用の写し。 */
function tokenEnvironmentProfile(
  profile: TokenEnvAuthProfile | GhtknAuthProfile,
): TokenEnvAuthProfile {
  return {
    kind: "token-env",
    host: profile.host,
    expectedLogin: profile.expectedLogin,
    tokenEnv: "",
  };
}

// legacy 認証は組み込み personal の固定 repo だけに使う（J1 の制限を写したもの）。
function isBuiltinPersonal(scope: FeedbackScope): boolean {
  return (
    scope.destination.legacy &&
    scope.destination.canonicalRepo === PERSONAL_FEEDBACK_REPO &&
    scope.area.kind === "legacy"
  );
}

/** gh 呼び出しへ宛先を渡す。legacy（または未指定）は従来の個人用 repo のまま。 */
export function ghDepsFor(
  deps: Pick<FeedbackDeps, "home" | "repo" | "runGh">,
  scope: FeedbackScope | undefined,
): GhDeps {
  if (scope === undefined)
    return { home: deps.home, repo: deps.repo, runGh: deps.runGh };
  if (isBuiltinPersonal(scope))
    return { home: deps.home, repo: deps.repo, runGh: deps.runGh };
  // verify と environment は同じ AuthDeps を共有するので、ghtkn の起動は実行で 1 回。
  return {
    home: deps.home,
    repo: deps.repo,
    runGh: deps.runGh,
    destination: scope.destination,
    verify: () => verifyScope(scope, deps),
    environment: () => scopeEnvironment(scope, deps),
  };
}

export type ItemRouteCheck =
  | { kind: "send" }
  | { kind: "hold"; reason: FeedbackHoldReason };

/**
 * pending 1 件の由来（source.repoKey）を、今のローカル設定で引き直す。
 * cwd では補わない。宛先を決められない・変わった項目は送らずに保留にする。
 */
export function checkItemRoute(input: {
  item: FeedbackItemV1;
  /** item に付いていた宛先の印（旧形式は null）。 */
  destination: FeedbackDestinationStamp | null;
  /** 送ろうとしている領域の宛先（legacy は undefined）。 */
  scope: FeedbackScope | undefined;
  home: string;
  io?: Pick<CollectionIo, "fileKind" | "readText">;
}): ItemRouteCheck {
  const repoKey = input.item.source.repoKey;
  if (repoKey === null) return { kind: "hold", reason: "source-unknown" };
  const parsed = parseCanonicalRepo(repoKey);
  if (!parsed.ok) return { kind: "hold", reason: "source-unknown" };
  const config = loadCollectionConfig({
    home: input.home,
    io: input.io ?? feedbackConfigIo(),
  });
  const decision = resolveDestination({
    channel: "feedback",
    origin: { ok: true, value: parsed.value },
    config,
    noSync: loadNoSyncState({
      home: input.home,
      repoKey: parsed.value.canonical,
      io: input.io ?? feedbackConfigIo(),
    }),
  });
  const blockedReason: FeedbackHoldReason =
    decision.kind === "blocked" ||
    (decision.kind === "local-only" && decision.reason === "disabled")
      ? "destination-unverified"
      : "policy-conflict";
  if (input.scope === undefined) {
    // 旧 root は個人用だけを送る。承認後の封筒は現在の personal の印と照合する。
    const personal =
      config.ok &&
      config.config.personalSource === "builtin" &&
      decision.kind === "routed" &&
      decision.destination.id === PERSONAL_DESTINATION_ID &&
      decision.destination.repo === PERSONAL_FEEDBACK_REPO;
    const stampMatches =
      input.destination === null ||
      (decision.kind === "routed" &&
        input.destination.id === decision.destination.id &&
        input.destination.policyHash === decision.destination.policyHash &&
        input.item.source.host === "redacted");
    return personal && stampMatches
      ? { kind: "send" }
      : { kind: "hold", reason: blockedReason };
  }
  if (decision.kind !== "routed")
    return { kind: "hold", reason: blockedReason };
  if (decision.destination.id !== input.scope.destination.id)
    return { kind: "hold", reason: "policy-conflict" };
  // API に使う宛先（repo・認証・policyHash）が今の設定と一致しているか。
  // 同じ id でも repo や profile が変わっていれば、古い scope では送らない。
  const current = config.ok
    ? config.config.destinations.find(
        (entry) => entry.id === input.scope?.destination.id,
      )
    : undefined;
  if (!config.ok || current === undefined)
    return { kind: "hold", reason: "destination-unverified" };
  const mapped = destinationOfConfig(config.config, current);
  if (
    mapped === null ||
    mapped.canonicalRepo !== input.scope.destination.canonicalRepo ||
    mapped.authProfile !== input.scope.destination.authProfile ||
    mapped.policyHash !== input.scope.destination.policyHash
  )
    return { kind: "hold", reason: "policy-conflict" };
  // 印は「書いたときの設定」。今の route と同じでなければ送らない。
  if (input.destination === null)
    return { kind: "hold", reason: "policy-conflict" };
  if (input.destination.id !== decision.destination.id)
    return { kind: "hold", reason: "policy-conflict" };
  if (input.destination.policyHash !== decision.destination.policyHash)
    return { kind: "hold", reason: "policy-conflict" };
  return { kind: "send" };
}

/** Issue を引く repo と creator。actor は認証済みの主体で owner ではない。 */
export function ghTarget(
  deps: { repo: string },
  scope: FeedbackScope | undefined,
): { repo: string; actor: string } {
  return scope === undefined
    ? { repo: deps.repo, actor: FEEDBACK_OWNER }
    : { repo: scope.destination.apiRepo, actor: scope.destination.actor };
}

export function scopeRoot(
  deps: { root: string },
  scope: FeedbackScope | undefined,
): string {
  return scope === undefined ? deps.root : scope.root;
}

export function scopeArea(scope: FeedbackScope | undefined): FeedbackAreaKind {
  return scope === undefined ? legacyArea : scope.area;
}

// 手元の形の id の時刻部分。月が 13 のような実在しない日時は null。
function idTime(id: string): Date | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-/.exec(id);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const date = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d &&
    date.getUTCHours() === h &&
    date.getUTCMinutes() === mi &&
    date.getUTCSeconds() === s
    ? date
    : null;
}

// 対象の issue（読めない版も含む）で、マーカーの id が一致するか。
// 書き込み主体は宛先の actor（org の宛先では owner と別）。
const matches = (issue: FeedbackIssue, id: string, actor: string) =>
  classifyIssue(issue, actor).kind !== "not-target" &&
  issue.marker.status !== "unreadable" &&
  issue.marker.id === id;

// 最初の呼び出しで checkDestination を行い、結果を覚えて以後は同じ結果を返す。
export function withEnsuredDestination<T extends TargetDeps>(deps: T): T {
  if (deps.ensureDestination) return deps;
  let checked: Promise<GhResult<void>> | null = null;
  return {
    ...deps,
    ensureDestination: () =>
      (checked ??= openGh(ghDepsFor(deps, deps.scope)).checkDestination()),
  };
}

export async function resolveTarget(
  arg: string,
  deps: TargetDeps,
): Promise<ResolvedTarget> {
  const gh = openGh(ghDepsFor(deps, deps.scope));
  const target = ghTarget(deps, deps.scope);
  const { ensureDestination } = withEnsuredDestination(deps);
  // private repo に触れる 2 か所の直前で宛先を確かめる。手元の件を返す経路では確かめない。
  const destinationFailure = async (): Promise<ResolvedTarget | null> => {
    const checked = await ensureDestination!();
    return checked.ok
      ? null
      : {
          kind: "gh-failed",
          error: checked.error,
          message: checked.message,
          hint: "",
        };
  };
  const number = ISSUE_NUMBER.exec(arg)?.[1];
  if (number !== undefined) {
    const failure = await destinationFailure();
    if (failure) return failure;
    // 指定の宛先（無ければ従来の個人用）の repo だけを読む。別 repo を探さない。
    const viewed = await gh.viewFeedbackIssue(Number(number));
    return viewed.ok
      ? { kind: "issue", issue: viewed.value }
      : {
          kind: "gh-failed",
          error: viewed.error,
          message: viewed.message,
          hint: "",
        };
  }
  if (!isFeedbackId(arg))
    return { kind: "invalid", reason: "対象は #番号 か id で指定する" };
  const time = arg.startsWith("vm-") ? null : idTime(arg);
  if (!arg.startsWith("vm-") && time === null)
    return { kind: "invalid", reason: "id の日時が正しくない" };

  const spool = await openSpool(
    scopeRoot(deps, deps.scope),
    deps,
    scopeArea(deps.scope),
  );
  const place = await spool.findLocal(arg);
  if (place) return { kind: "local", id: arg, place };

  const failure = await destinationFailure();
  if (failure) return failure;

  const sent = await spool.findSent(arg);
  if (sent !== null) {
    const viewed = await gh.viewFeedbackIssue(sent);
    if (viewed.ok && matches(viewed.value, arg, target.actor))
      return { kind: "issue", issue: viewed.value };
    // 404・PR・他の人・対象外・id の不一致は、その番号を使わず一覧に進む。
  }

  // issue は id の時刻より後に作られ、since は更新時刻で絞るので 1 日前から引けば取りこぼさない。
  const since =
    time === null
      ? undefined
      : new Date(time.getTime() - DAY_MS)
          .toISOString()
          .replace(/\.\d{3}Z$/, "Z");
  const listed = await gh.listFeedbackIssues({
    repo: target.repo,
    state: "all",
    creator: target.actor,
    ...(since === undefined ? {} : { since }),
  });
  if (!listed.ok)
    return {
      kind: "gh-failed",
      error: listed.error,
      message: listed.message,
      hint: LIST_HINT,
    };
  const found = listed.value.filter((issue) =>
    matches(issue, arg, target.actor),
  );
  if (found.length === 0) return { kind: "not-found" };
  if (found.length > 1)
    return {
      kind: "ambiguous",
      numbers: found.map((i) => i.number).sort((a, b) => a - b),
    };
  return { kind: "issue", issue: found[0]! };
}
