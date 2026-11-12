// 送信前の宛先検証。認証源は 2 つだけ。
// - legacy-personal-feedback: 組み込み personal の feedback 専用。現行 gh-auth の
//   対象 repo による認証選択と private/berlysia owner/ADMIN 検査を維持する。
// - token-env: 明示 profile・新規 learnings・会社宛先。選択した環境変数の値だけを
//   GH_TOKEN（Enterprise は GH_ENTERPRISE_TOKEN）へ渡し、他 profile へ fallback しない。
// token と本文は戻り値に含めない（理由コードだけを返す）。
import { parseCanonicalRepo, type OriginRef } from "./origin.ts";
import {
  LEGACY_PERSONAL_FEEDBACK_PROFILE,
  PERSONAL_DESTINATION_ID,
  PERSONAL_FEEDBACK_REPO,
  type Channel,
  type CollectionConfig,
  type DestinationRef,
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

export type AuthDeps = {
  home: string;
  parentEnv: Readonly<Record<string, string | undefined>>;
  runGh: (call: AuthGhCall) => Promise<AuthGhOutcome>;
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
  const env: Record<string, string> = {
    HOME: deps.home,
    ...pick(deps.parentEnv, TOKEN_ENV_INHERIT),
    GH_HOST: profile.host,
    GH_PROMPT_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  env[tokenEnvName(profile.host)] = token;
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

async function verifyTokenEnv(
  deps: AuthDeps,
  profile: TokenEnvAuthProfile,
  repo: OriginRef,
): Promise<AuthVerification> {
  if (repo.host !== profile.host) return { ok: false, reason: "host-mismatch" };
  const raw = deps.parentEnv[profile.tokenEnv];
  const token = typeof raw === "string" ? raw.trim() : "";
  // 資格情報が無ければ停止し、legacy 経路や別 profile へ fallback しない。
  if (token === "") return { ok: false, reason: "missing-credentials" };
  const env = tokenEnvironment(deps, profile, token);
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
  if (profile.kind === "legacy-personal-feedback")
    return verifyLegacy(deps, input, repo.value);
  return verifyTokenEnv(deps, profile, repo.value);
}
