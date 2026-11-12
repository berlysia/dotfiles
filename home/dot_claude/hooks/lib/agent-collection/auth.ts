// 送信前の宛先検証。認証源は 3 つだけ。
// - legacy-personal-feedback: 組み込み personal の feedback 専用。現行 gh-auth の
//   対象 repo による認証選択と private/berlysia owner/ADMIN 検査を維持する。
// - token-env: 明示 profile・新規 learnings・会社宛先。選択した環境変数の値だけを
//   GH_TOKEN（Enterprise は GH_ENTERPRISE_TOKEN）へ渡し、他 profile へ fallback しない。
// - ghtkn: ローカルの `ghtkn get`（GitHub App user token を持つ agent）から受け取る。
//   受け取った値は token-env と同じ検査にだけ使い、選択した GH_TOKEN として渡す。
// token と本文は戻り値に含めない（理由コードだけを返す）。
import { parseCanonicalRepo, type OriginRef } from "./origin.ts";
import {
  LEGACY_PERSONAL_FEEDBACK_PROFILE,
  PERSONAL_DESTINATION_ID,
  PERSONAL_FEEDBACK_REPO,
  type AuthProfile,
  type Channel,
  type CollectionConfig,
  type DestinationRef,
  type GhtknAuthProfile,
  type TokenAuthProfile,
  type TokenEnvAuthProfile,
} from "./types.ts";

export type WritePermission = "WRITE" | "MAINTAIN" | "ADMIN";
export type ViewerPermission = WritePermission | "TRIAGE" | "READ" | "NONE";

export type AuthFailure =
  | "missing-profile"
  | "unsupported-profile"
  | "missing-credentials"
  | "host-mismatch"
  | "identity-mismatch"
  | "not-private"
  | "owner-mismatch"
  | "insufficient-permission"
  | "authentication"
  | "network"
  | "gh-missing"
  | "credentials-locked"
  | "credentials-agent-down"
  | "credentials-unavailable"
  | "malformed";

export type AuthVerification =
  | { ok: true; login: string; permission: WritePermission }
  | { ok: false; reason: AuthFailure };

export type AuthGhCall = {
  argv: readonly string[];
  env: Record<string, string>;
  timeoutMs: number;
};

export type AuthGhOutcome = {
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError?: string;
  timedOut: boolean;
};

/**
 * `ghtkn get` の 1 回分の入力。起動する module（ghtkn.ts）が env の許可リストと
 * timeout を持つので、ここでは引き渡す値だけを定める。
 */
export type AuthGhtknCall = {
  home: string;
  parentEnv: Readonly<Record<string, string | undefined>>;
  /** 打ち切りまでの時間。省略時は ghtkn.ts の既定（2000 ms）。テストが短くするためにある。 */
  timeoutMs?: number;
};

export type AuthGhtknOutcome = {
  code: number | null;
  stdout: string;
  stderr: string;
  spawnError?: string;
  timedOut: boolean;
};

export type AuthDeps = {
  home: string;
  parentEnv: Readonly<Record<string, string | undefined>>;
  runGh: (call: AuthGhCall) => Promise<AuthGhOutcome>;
  /**
   * ghtkn の起動。実装（ghtkn.ts の runGhtkn）は呼出側が注入する。
   * この層はプロセスを起動しないので既定値を持たず、未注入なら ghtkn を使わない。
   */
  runGhtkn?: (call: AuthGhtknCall) => AuthGhtknOutcome;
  timeoutMs?: number;
};

export type VerifyDestinationInput = {
  /** legacy 認証は feedback でしか使わない（learnings は明示 profile だけ）。 */
  channel: Channel;
  destination: DestinationRef;
  config: CollectionConfig;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const WRITE_PERMISSIONS: readonly string[] = ["WRITE", "MAINTAIN", "ADMIN"];

// dotfiles-feedback/gh.ts の ghEnvironment と同じ許可リストを写したもの
// （feedback 実装を import しないため）。変える場合は両方を同時に直す。
const LEGACY_ENV_INHERIT = [
  "PATH",
  "LANG",
  "LC_ALL",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "HTTPS_PROXY",
  "NO_PROXY",
] as const;

// token-env 経路で親から引き継ぐ変数。GH/GITHUB の token 変数はここに無いので
// 継承しない（GH_TOKEN / GH_ENTERPRISE_TOKEN は選択した値だけを入れる）。
const TOKEN_ENV_INHERIT = [
  "PATH",
  "LANG",
  "LC_ALL",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
] as const;

const REPO_VIEW_JSON = "isPrivate,owner,viewerPermission";
const REPO_VIEW_TAIL = ["--json", REPO_VIEW_JSON] as const;

export function isWritePermission(value: string): value is WritePermission {
  return WRITE_PERMISSIONS.includes(value);
}

/** Enterprise かどうかで渡す変数名が変わる。 */
export function tokenEnvName(host: string): "GH_TOKEN" | "GH_ENTERPRISE_TOKEN" {
  return host === "github.com" ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN";
}

function pick(
  parentEnv: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = parentEnv[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** legacy 経路の環境。gh-auth wrapper に認証の選択を任せる（token を渡さない）。 */
export function legacyEnvironment(
  deps: Pick<AuthDeps, "home" | "parentEnv">,
): Record<string, string> {
  return {
    HOME: deps.home,
    ...pick(deps.parentEnv, LEGACY_ENV_INHERIT),
  };
}

/**
 * token-env 経路の環境。選択した値だけを GH_TOKEN 系へ渡し、
 * cwd が別 repo でも profile.host を宛先にする（GH_HOST を常に明示）。
 */
export function tokenEnvironment(
  deps: Pick<AuthDeps, "home" | "parentEnv">,
  profile: TokenEnvAuthProfile,
  token: string,
): Record<string, string> {
  return environmentForHost(deps, profile.host, token);
}

/** profile の kind に依らず、選んだ 1 つの token だけを対応する変数へ渡す。 */
function environmentForHost(
  deps: Pick<AuthDeps, "home" | "parentEnv">,
  host: string,
  token: string,
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: deps.home,
    ...pick(deps.parentEnv, TOKEN_ENV_INHERIT),
    GH_HOST: host,
    GH_PROMPT_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  env[tokenEnvName(host)] = token;
  return env;
}

/**
 * gh の失敗を権限不足を含む固定の理由へ寄せる。
 * label 作成など追加権限が要る操作も、この分類で権限不足として返す。
 */
export function classifyAuthFailure(outcome: AuthGhOutcome): AuthFailure {
  if (outcome.spawnError === "ENOENT") return "gh-missing";
  if (outcome.timedOut) return "network";
  if (outcome.code === 4) return "authentication";
  if (/authentication|gh auth login|^gh-auth:/im.test(outcome.stderr))
    return "authentication";
  if (/could not resolve|connection|timeout|TLS|network/i.test(outcome.stderr))
    return "network";
  if (
    /HTTP 40[13]|Resource not accessible|must have admin|insufficient|not authorized|permission/i.test(
      outcome.stderr,
    )
  )
    return "insufficient-permission";
  return "malformed";
}

/** token として受理する形: 空でなく、空白を含まない 1 行の printable ASCII。 */
const TOKEN_VALUE_PATTERN = /^[\x21-\x7e]+$/;

/**
 * `ghtkn get` の失敗を固定の理由へ寄せる。stderr の分類は
 * gh-auth wrapper（home/dot_local/share/gh-auth/route.ts）と同じ文言に合わせる。
 * token らしき文字列が stderr にあっても、戻すのは理由コードだけ。
 */
export function classifyGhtknFailure(outcome: AuthGhtknOutcome): AuthFailure {
  if (outcome.spawnError === "ENOENT") return "gh-missing";
  if (outcome.timedOut) return "credentials-unavailable";
  if (/agent is locked/.test(outcome.stderr)) return "credentials-locked";
  if (/agent is not running/.test(outcome.stderr))
    return "credentials-agent-down";
  return "credentials-unavailable";
}

export type TokenResolution =
  | { ok: true; token: string }
  | { ok: false; reason: AuthFailure };

// ghtkn の結果は deps 単位で覚える（同じ deps で二度起動しない）。
// 成否とも覚えるので、locked の間に何度検証しても起動は 1 回だけ。deps が違えば
// 別 instance として引き直す（module 全体で共有する cache にはしない）。
const ghtknResolutions = new WeakMap<AuthDeps, Map<string, TokenResolution>>();

function ghtknResolutionCache(deps: AuthDeps): Map<string, TokenResolution> {
  const existing = ghtknResolutions.get(deps);
  if (existing !== undefined) return existing;
  const created = new Map<string, TokenResolution>();
  ghtknResolutions.set(deps, created);
  return created;
}

function ghtknCacheKey(profile: GhtknAuthProfile): string {
  return ["ghtkn", profile.host, profile.expectedLogin].join("\u0000");
}

function resolveTokenEnv(
  deps: AuthDeps,
  profile: TokenEnvAuthProfile,
): TokenResolution {
  const raw = deps.parentEnv[profile.tokenEnv];
  const token = typeof raw === "string" ? raw.trim() : "";
  // 資格情報が無ければ停止し、legacy 経路や別 profile へ fallback しない。
  if (token === "") return { ok: false, reason: "missing-credentials" };
  return { ok: true, token };
}

function resolveGhtkn(deps: AuthDeps): TokenResolution {
  const run = deps.runGhtkn;
  // 起動を持たない層なので、runner が無ければ ghtkn profile は使えない。
  // 別の認証源へ fallback しない（token-env への読み替えも、legacy 経路も使わない）。
  if (run === undefined) return { ok: false, reason: "unsupported-profile" };
  let outcome: AuthGhtknOutcome;
  try {
    outcome = run({ home: deps.home, parentEnv: deps.parentEnv });
  } catch {
    // runner の例外は理由コードへ寄せる。例外文は持ち出さない（token を含み得る）。
    return { ok: false, reason: "credentials-unavailable" };
  }
  if (
    outcome.spawnError !== undefined ||
    outcome.timedOut ||
    outcome.code !== 0
  )
    return { ok: false, reason: classifyGhtknFailure(outcome) };
  const token = outcome.stdout.trim();
  // 空・複数行・途中に空白を含む値は token として扱わない（そのまま gh へ渡さない）。
  if (!TOKEN_VALUE_PATTERN.test(token))
    return { ok: false, reason: "credentials-unavailable" };
  return { ok: true, token };
}

function memoizedGhtknToken(
  deps: AuthDeps,
  profile: GhtknAuthProfile,
): TokenResolution {
  const cache = ghtknResolutionCache(deps);
  const key = ghtknCacheKey(profile);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const resolution = resolveGhtkn(deps);
  cache.set(key, resolution);
  return resolution;
}

/**
 * profile から token を解決する。token-env は親環境から読み、ghtkn はローカルの
 * `ghtkn get` から受け取る。戻り値は gh へ渡すためだけのもので、理由には値を持たせない。
 * feedback や CLI も同じ deps を渡せば同じ結果（同じ起動 1 回）を共有できる。
 */
export function resolveAuthToken(
  deps: AuthDeps,
  profile: AuthProfile,
): TokenResolution {
  switch (profile.kind) {
    case "token-env":
      return resolveTokenEnv(deps, profile);
    case "ghtkn":
      return memoizedGhtknToken(deps, profile);
    case "legacy-personal-feedback":
      // legacy は gh-auth wrapper に認証の選択を任せるので、ここでは token を決めない。
      return { ok: false, reason: "unsupported-profile" };
  }
}

type RepoView = {
  isPrivate: boolean;
  owner: string;
  viewerPermission: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function repoViewOf(stdout: string): RepoView | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const isPrivate = parsed["isPrivate"];
  const viewerPermission = parsed["viewerPermission"];
  const owner = parsed["owner"];
  if (typeof isPrivate !== "boolean") return null;
  if (typeof viewerPermission !== "string") return null;
  if (!isRecord(owner)) return null;
  const login = owner["login"];
  if (typeof login !== "string" || login === "") return null;
  return { isPrivate, owner: login, viewerPermission };
}

async function callRepoView(
  deps: AuthDeps,
  env: Record<string, string>,
  repo: OriginRef,
): Promise<{ ok: true; view: RepoView } | { ok: false; reason: AuthFailure }> {
  const outcome = await deps.runGh({
    argv: ["repo", "view", repo.canonical, ...REPO_VIEW_TAIL],
    env,
    timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  });
  if (outcome.code !== 0)
    return { ok: false, reason: classifyAuthFailure(outcome) };
  const view = repoViewOf(outcome.stdout);
  if (view === null) return { ok: false, reason: "malformed" };
  return { ok: true, view };
}

async function verifyLegacy(
  deps: AuthDeps,
  input: VerifyDestinationInput,
  repo: OriginRef,
): Promise<AuthVerification> {
  // legacy 認証は「未設定の組み込み personal feedback」だけ。learnings では使わない。
  if (input.channel !== "feedback")
    return { ok: false, reason: "unsupported-profile" };
  if (input.config.personalSource !== "builtin")
    return { ok: false, reason: "unsupported-profile" };
  if (
    input.destination.id !== PERSONAL_DESTINATION_ID ||
    input.destination.authProfile !== LEGACY_PERSONAL_FEEDBACK_PROFILE ||
    repo.canonical !== PERSONAL_FEEDBACK_REPO
  )
    return { ok: false, reason: "unsupported-profile" };
  const result = await callRepoView(deps, legacyEnvironment(deps), repo);
  if (!result.ok) return { ok: false, reason: result.reason };
  const view = result.view;
  // 個人 repo の ADMIN は owner だけが持つ。本人性と owner の代わりに使う。
  if (!isWritePermission(view.viewerPermission))
    return { ok: false, reason: "insufficient-permission" };
  if (view.viewerPermission !== "ADMIN")
    return { ok: false, reason: "insufficient-permission" };
  if (!view.isPrivate) return { ok: false, reason: "not-private" };
  if (view.owner.toLowerCase() !== repo.owner)
    return { ok: false, reason: "owner-mismatch" };
  return { ok: true, login: view.owner, permission: "ADMIN" };
}

// token-env と ghtkn は token の出どころだけが違い、その後の検査は同じ。
async function verifyTokenProfile(
  deps: AuthDeps,
  profile: TokenAuthProfile,
  repo: OriginRef,
): Promise<AuthVerification> {
  if (repo.host !== profile.host) return { ok: false, reason: "host-mismatch" };
  const resolved = resolveAuthToken(deps, profile);
  // 資格情報が無ければ停止し、legacy 経路や別 profile へ fallback しない。
  // 解決に失敗した時点で gh は 1 つも起動しない。
  if (!resolved.ok) return { ok: false, reason: resolved.reason };
  const env = environmentForHost(deps, profile.host, resolved.token);
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const whoami = await deps.runGh({
    argv: ["api", "user", "--jq", ".login"],
    env,
    timeoutMs,
  });
  if (whoami.code !== 0)
    return { ok: false, reason: classifyAuthFailure(whoami) };
  const login = whoami.stdout.trim();
  if (login === "") return { ok: false, reason: "malformed" };
  if (login.toLowerCase() !== profile.expectedLogin.toLowerCase())
    return { ok: false, reason: "identity-mismatch" };

  const result = await callRepoView(deps, env, repo);
  if (!result.ok) return { ok: false, reason: result.reason };
  const view = result.view;
  if (!view.isPrivate) return { ok: false, reason: "not-private" };
  if (view.owner.toLowerCase() !== repo.owner)
    return { ok: false, reason: "owner-mismatch" };
  if (!isWritePermission(view.viewerPermission))
    return { ok: false, reason: "insufficient-permission" };
  return { ok: true, login, permission: view.viewerPermission };
}

/**
 * 宛先の実体を書き込み前に検証する。戻り値は理由コードだけを持ち、
 * token・レスポンス本文・設定の生値を含めない。
 */
export async function verifyDestination(
  deps: AuthDeps,
  input: VerifyDestinationInput,
): Promise<AuthVerification> {
  const repo = parseCanonicalRepo(input.destination.repo);
  if (!repo.ok) return { ok: false, reason: "malformed" };
  if (!Object.hasOwn(input.config.authProfiles, input.destination.authProfile))
    return { ok: false, reason: "missing-profile" };
  const profile = input.config.authProfiles[input.destination.authProfile];
  if (profile === undefined) return { ok: false, reason: "missing-profile" };
  switch (profile.kind) {
    case "legacy-personal-feedback":
      return verifyLegacy(deps, input, repo.value);
    case "token-env":
    case "ghtkn":
      return verifyTokenProfile(deps, profile, repo.value);
  }
}
