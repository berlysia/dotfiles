// ローカル設定の読み取り。受理は全体か無し（部分適用しない）。
// 壊れた設定・未知 version・重複・symlink・token 混入は「送信停止」として理由付きで返し、
// 空の設定として握り潰さない。remote から設定を取得することもしない。
// destination は保存先、routes は source→destination の対応であり、両者を混同しない。
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
  isCanonicalHost,
  parseCanonicalOwner,
  parseCanonicalRepo,
} from "./origin.ts";
import { collectionConfigPath } from "./paths.ts";
import {
  CONFIG_VERSION,
  DEFAULT_PERSONAL_OWNER,
  DESTINATION_ID_PATTERN,
  LEGACY_PERSONAL_FEEDBACK_PROFILE,
  PERSONAL_DESTINATION_ID,
  PERSONAL_FEEDBACK_REPO,
  type AuthProfile,
  type CollectionConfig,
  type CollectionIo,
  type ConfigRoute,
  type Destination,
} from "./types.ts";

/** 設定ファイルに書ける destination（policyHash は読み込み時に派生する）。 */
export type DestinationFields = Omit<Destination, "policyHash">;

export type CollectionConfigError =
  | "config-symlink"
  | "config-unreadable"
  | "invalid-json"
  | "invalid-shape"
  | "unsupported-version"
  | "invalid-destination-id"
  | "duplicate-destination-id"
  | "invalid-repo"
  | "invalid-auth-profile"
  | "missing-auth-profile"
  | "missing-route-destination"
  | "duplicate-route"
  | "invalid-route"
  | "secret-in-config"
  | "invalid-learnings-enabled";

export type LoadCollectionConfigResult =
  | { ok: true; config: CollectionConfig; source: "file" | "builtin" }
  | { ok: false; reason: CollectionConfigError };

export type ConfigDeps = {
  home: string;
  io: Pick<CollectionIo, "fileKind" | "readText">;
};

const CONFIG_KEYS = [
  "version",
  "learningsEnabled",
  "destinations",
  "authProfiles",
  "routes",
] as const;
const DESTINATION_KEYS = [
  "id",
  "feedbackRepo",
  "learningsRepo",
  "authProfile",
] as const;
const ROUTE_KEYS = ["sourceRepo", "sourceOwner", "destination"] as const;
const PROFILE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,38})$/;
const TOKEN_ENV_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fail = (
  reason: CollectionConfigError,
): { ok: false; reason: CollectionConfigError } => ({ ok: false, reason });

function hasUnknownKey(value: JsonObject, allowed: readonly string[]): boolean {
  return Object.keys(value).some((key) => !allowed.includes(key));
}

// tokenEnv は「値を置かない場所」の名前なので除外する。値らしき名前だけを弾く。
function isSecretKey(key: string): boolean {
  if (key === "tokenEnv") return false;
  return /token|secret|password|credential|api[-_]?key/i.test(key);
}

function containsSecret(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsSecret);
  if (!isObject(value)) return false;
  return Object.entries(value).some(
    ([key, inner]) => isSecretKey(key) || containsSecret(inner),
  );
}

function personalDestinationFields(): DestinationFields {
  return {
    id: PERSONAL_DESTINATION_ID,
    feedbackRepo: PERSONAL_FEEDBACK_REPO,
    learningsRepo: null,
    authProfile: LEGACY_PERSONAL_FEEDBACK_PROFILE,
  };
}

const LEGACY_PROFILE: AuthProfile = { kind: "legacy-personal-feedback" };

export type PolicyScope = {
  learningsEnabled: boolean;
  personalSource: "builtin" | "explicit";
  authProfiles: Readonly<Record<string, AuthProfile>>;
  routes: readonly ConfigRoute[];
};

// route の順序は policy の意味を持たない（同じ対応集合なら同じ hash）。
function canonicalRoute(route: ConfigRoute): JsonObject {
  return route.kind === "sourceRepo"
    ? {
        kind: "sourceRepo",
        sourceRepo: route.sourceRepo,
        destinationId: route.destinationId,
      }
    : {
        kind: "sourceOwner",
        sourceOwner: route.sourceOwner,
        destinationId: route.destinationId,
      };
}

function canonicalRoutes(routes: readonly ConfigRoute[]): JsonObject[] {
  return routes.map(canonicalRoute).sort((left, right) => {
    const a = JSON.stringify(left);
    const b = JSON.stringify(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * profile のうち policy の意味を持つ値だけを射影する。kind を必ず含めるので、
 * 同じ host/login でも kind が違えば別 policy として hash が変わる。
 */
function canonicalAuthProfile(profile: AuthProfile): JsonObject {
  switch (profile.kind) {
    case "token-env":
      return {
        kind: profile.kind,
        host: profile.host,
        expectedLogin: profile.expectedLogin,
        tokenEnv: profile.tokenEnv,
      };
    case "ghtkn":
      return {
        kind: profile.kind,
        host: profile.host,
        expectedLogin: profile.expectedLogin,
      };
    case "legacy-personal-feedback":
      return { kind: profile.kind };
  }
}

/**
 * 送信判定に関係する値だけから policy hash を作る。
 * destination 自身に加えて、routes・learningsEnabled・profile・personal の種別を含めるので、
 * route policy が変われば旧 cache は使われない。ファイルの整形や route の順序では変わらない。
 */
export function computePolicyHash(
  scope: PolicyScope,
  destination: DestinationFields,
): string {
  const profile = scope.authProfiles[destination.authProfile];
  const projection = {
    version: CONFIG_VERSION,
    destination: {
      id: destination.id,
      feedbackRepo: destination.feedbackRepo,
      learningsRepo: destination.learningsRepo,
      authProfile: destination.authProfile,
    },
    authProfile: profile === undefined ? null : canonicalAuthProfile(profile),
    learningsEnabled: scope.learningsEnabled,
    personalSource: scope.personalSource,
    defaultOwner: DEFAULT_PERSONAL_OWNER,
    routes: canonicalRoutes(scope.routes),
  };
  return createHash("sha256")
    .update(JSON.stringify(projection), "utf8")
    .digest("hex");
}

function finalize(
  scopeBase: Omit<PolicyScope, "authProfiles">,
  authProfiles: Readonly<Record<string, AuthProfile>>,
  destinations: readonly DestinationFields[],
): CollectionConfig {
  const scope: PolicyScope = { ...scopeBase, authProfiles };
  const withHash: Destination[] = destinations.map((destination) => ({
    ...destination,
    policyHash: computePolicyHash(scope, destination),
  }));
  return {
    version: CONFIG_VERSION,
    learningsEnabled: scope.learningsEnabled,
    personalSource: scope.personalSource,
    authProfiles,
    destinations: withHash,
    routes: scope.routes,
  };
}

/** ファイル設定が無いときの互換動作（組み込み personal feedback だけ）。 */
export function builtinCollectionConfig(): CollectionConfig {
  return finalize(
    { learningsEnabled: false, personalSource: "builtin", routes: [] },
    { [LEGACY_PERSONAL_FEEDBACK_PROFILE]: LEGACY_PROFILE },
    [personalDestinationFields()],
  );
}

function parseRepoField(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (typeof raw !== "string") return { ok: false };
  const parsed = parseCanonicalRepo(raw);
  return parsed.ok
    ? { ok: true, value: parsed.value.canonical }
    : { ok: false };
}

function parseProfile(
  name: string,
  value: unknown,
):
  | { ok: true; profile: AuthProfile }
  | { ok: false; reason: CollectionConfigError } {
  if (
    !PROFILE_NAME_PATTERN.test(name) ||
    name === LEGACY_PERSONAL_FEEDBACK_PROFILE
  )
    return fail("invalid-auth-profile");
  if (!isObject(value)) return fail("invalid-auth-profile");
  const kind = value["kind"];
  if (kind === "ghtkn") {
    // ghtkn はローカルの github.com agent 専用なので host を固定し、余分な key を許さない。
    if (hasUnknownKey(value, ["kind", "host", "expectedLogin"]))
      return fail("invalid-auth-profile");
    const ghtknHostRaw = value["host"];
    const ghtknLoginRaw = value["expectedLogin"];
    if (typeof ghtknHostRaw !== "string" || typeof ghtknLoginRaw !== "string")
      return fail("invalid-auth-profile");
    const ghtknHost = ghtknHostRaw.toLowerCase();
    if (ghtknHost !== "github.com") return fail("invalid-auth-profile");
    if (!LOGIN_PATTERN.test(ghtknLoginRaw)) return fail("invalid-auth-profile");
    return {
      ok: true,
      profile: {
        kind: "ghtkn",
        host: ghtknHost,
        expectedLogin: ghtknLoginRaw.toLowerCase(),
      },
    };
  }
  if (kind !== "token-env") return fail("invalid-auth-profile");
  if (hasUnknownKey(value, ["kind", "host", "expectedLogin", "tokenEnv"]))
    return fail("invalid-auth-profile");
  const hostRaw = value["host"];
  const loginRaw = value["expectedLogin"];
  const tokenEnvRaw = value["tokenEnv"];
  if (
    typeof hostRaw !== "string" ||
    typeof loginRaw !== "string" ||
    typeof tokenEnvRaw !== "string"
  )
    return fail("invalid-auth-profile");
  const host = hostRaw.toLowerCase();
  if (!isCanonicalHost(host)) return fail("invalid-auth-profile");
  if (!LOGIN_PATTERN.test(loginRaw)) return fail("invalid-auth-profile");
  if (!TOKEN_ENV_PATTERN.test(tokenEnvRaw)) return fail("invalid-auth-profile");
  return {
    ok: true,
    profile: {
      kind: "token-env",
      host,
      expectedLogin: loginRaw.toLowerCase(),
      tokenEnv: tokenEnvRaw,
    },
  };
}

function parseAuthProfiles(
  raw: unknown,
):
  | { ok: true; profiles: Record<string, AuthProfile> }
  | { ok: false; reason: CollectionConfigError } {
  if (raw === undefined) return { ok: true, profiles: {} };
  if (!isObject(raw)) return fail("invalid-auth-profile");
  const profiles: Record<string, AuthProfile> = {};
  for (const [name, value] of Object.entries(raw)) {
    const parsed = parseProfile(name, value);
    if (!parsed.ok) return parsed;
    profiles[name] = parsed.profile;
  }
  return { ok: true, profiles };
}

function parseDestinations(
  raw: unknown,
  authProfiles: Readonly<Record<string, AuthProfile>>,
):
  | { ok: true; destinations: DestinationFields[]; explicitPersonal: boolean }
  | { ok: false; reason: CollectionConfigError } {
  if (raw === undefined)
    return { ok: true, destinations: [], explicitPersonal: false };
  if (!Array.isArray(raw)) return fail("invalid-shape");
  const destinations: DestinationFields[] = [];
  const ids = new Set<string>();
  let explicitPersonal = false;
  for (const entry of raw) {
    if (!isObject(entry)) return fail("invalid-shape");
    if (hasUnknownKey(entry, DESTINATION_KEYS)) return fail("invalid-shape");
    const id = entry["id"];
    const authProfile = entry["authProfile"];
    if (typeof id !== "string") return fail("invalid-destination-id");
    if (!DESTINATION_ID_PATTERN.test(id)) return fail("invalid-destination-id");
    if (ids.has(id)) return fail("duplicate-destination-id");
    if (typeof authProfile !== "string") return fail("invalid-auth-profile");
    const feedback = parseRepoField(entry["feedbackRepo"]);
    const learnings = parseRepoField(entry["learningsRepo"]);
    if (!feedback.ok || !learnings.ok) return fail("invalid-repo");
    if (feedback.value === null && learnings.value === null)
      return fail("invalid-shape");
    if (!Object.hasOwn(authProfiles, authProfile))
      return fail("missing-auth-profile");
    const profile = authProfiles[authProfile];
    // legacy は組み込み personal 専用。明示宛先は token-env と ghtkn だけを使える。
    if (profile === undefined || profile.kind === "legacy-personal-feedback")
      return fail("invalid-auth-profile");
    // personal は 1 つだけ明示でき、組み込みの既定を置き換える。
    if (id === PERSONAL_DESTINATION_ID) {
      if (explicitPersonal) return fail("duplicate-destination-id");
      explicitPersonal = true;
    }
    ids.add(id);
    destinations.push({
      id,
      feedbackRepo: feedback.value,
      learningsRepo: learnings.value,
      authProfile,
    });
  }
  return { ok: true, destinations, explicitPersonal };
}

function parseRoutes(
  raw: unknown,
  destinationIds: ReadonlySet<string>,
):
  | { ok: true; routes: ConfigRoute[] }
  | { ok: false; reason: CollectionConfigError } {
  if (raw === undefined) return { ok: true, routes: [] };
  if (!Array.isArray(raw)) return fail("invalid-route");
  const routes: ConfigRoute[] = [];
  const sourceRepos = new Set<string>();
  const sourceOwners = new Set<string>();
  for (const entry of raw) {
    if (!isObject(entry)) return fail("invalid-route");
    if (hasUnknownKey(entry, ROUTE_KEYS)) return fail("invalid-route");
    const destinationId = entry["destination"];
    if (typeof destinationId !== "string") return fail("invalid-route");
    if (!DESTINATION_ID_PATTERN.test(destinationId))
      return fail("invalid-route");
    if (!destinationIds.has(destinationId))
      return fail("missing-route-destination");
    const sourceRepoRaw = entry["sourceRepo"];
    const sourceOwnerRaw = entry["sourceOwner"];
    const hasRepo = sourceRepoRaw !== undefined;
    const hasOwner = sourceOwnerRaw !== undefined;
    // ちょうど 1 種類だけを指定する（両方や無指定は曖昧）。
    if (hasRepo === hasOwner) return fail("invalid-route");
    if (hasRepo) {
      if (typeof sourceRepoRaw !== "string") return fail("invalid-route");
      const parsed = parseCanonicalRepo(sourceRepoRaw);
      if (!parsed.ok) return fail("invalid-route");
      if (sourceRepos.has(parsed.value.canonical))
        return fail("duplicate-route");
      sourceRepos.add(parsed.value.canonical);
      routes.push({
        kind: "sourceRepo",
        sourceRepo: parsed.value.canonical,
        destinationId,
      });
    } else {
      if (typeof sourceOwnerRaw !== "string") return fail("invalid-route");
      const parsed = parseCanonicalOwner(sourceOwnerRaw);
      if (!parsed.ok) return fail("invalid-route");
      if (sourceOwners.has(parsed.canonical)) return fail("duplicate-route");
      sourceOwners.add(parsed.canonical);
      routes.push({
        kind: "sourceOwner",
        sourceOwner: parsed.canonical,
        destinationId,
      });
    }
  }
  return { ok: true, routes };
}

/** 検証済みの設定値（object）から CollectionConfig を作る。組み込み personal を常に含む。 */
export function parseCollectionConfig(
  raw: unknown,
):
  | { ok: true; config: CollectionConfig }
  | { ok: false; reason: CollectionConfigError } {
  if (!isObject(raw)) return fail("invalid-shape");
  if (containsSecret(raw)) return fail("secret-in-config");
  if (hasUnknownKey(raw, CONFIG_KEYS)) return fail("invalid-shape");

  const version = raw["version"];
  if (typeof version !== "number") return fail("invalid-shape");
  if (version !== CONFIG_VERSION) return fail("unsupported-version");

  const learningsEnabledRaw = raw["learningsEnabled"];
  if (
    learningsEnabledRaw !== undefined &&
    typeof learningsEnabledRaw !== "boolean"
  )
    return fail("invalid-learnings-enabled");
  const learningsEnabled = learningsEnabledRaw === true;

  const profiles = parseAuthProfiles(raw["authProfiles"]);
  if (!profiles.ok) return profiles;
  const authProfiles: Readonly<Record<string, AuthProfile>> = {
    [LEGACY_PERSONAL_FEEDBACK_PROFILE]: LEGACY_PROFILE,
    ...profiles.profiles,
  };

  const destinations = parseDestinations(raw["destinations"], authProfiles);
  if (!destinations.ok) return destinations;
  const all = destinations.explicitPersonal
    ? destinations.destinations
    : [personalDestinationFields(), ...destinations.destinations];
  const destinationIds = new Set(all.map((entry) => entry.id));

  const routes = parseRoutes(raw["routes"], destinationIds);
  if (!routes.ok) return routes;

  return {
    ok: true,
    config: finalize(
      {
        learningsEnabled,
        personalSource: destinations.explicitPersonal ? "explicit" : "builtin",
        routes: routes.routes,
      },
      authProfiles,
      all,
    ),
  };
}

/**
 * ~/.config/agent-collection/config.json を読む。ファイルが無ければ組み込み設定。
 * symlink の設定は送信停止（remote から設定を取得しない方針の一部）。
 */
export function loadCollectionConfig(
  deps: ConfigDeps,
): LoadCollectionConfigResult {
  const path = collectionConfigPath(deps.home);
  const kind = deps.io.fileKind(path);
  if (kind === "missing")
    return { ok: true, config: builtinCollectionConfig(), source: "builtin" };
  if (kind === "symlink") return fail("config-symlink");
  if (kind !== "file") return fail("config-unreadable");
  const read = deps.io.readText(path);
  if (!read.ok) return fail("config-unreadable");
  let raw: unknown;
  try {
    raw = JSON.parse(read.text);
  } catch {
    return fail("invalid-json");
  }
  const parsed = parseCollectionConfig(raw);
  if (!parsed.ok) return parsed;
  return { ok: true, config: parsed.config, source: "file" };
}

/** ローカルだけで管理する、通信を止める元 repo の一覧。設定の宛先とは独立する。 */
export function collectionNoSyncPath(home: string): string {
  return join(dirname(collectionConfigPath(home)), "no-sync.json");
}

/** 不在は absent、不正・読取不能は invalid。一部だけを受理しない。 */
export function loadNoSyncState(
  deps: ConfigDeps & { repoKey: string | null },
): "absent" | "enabled" | "invalid" {
  const path = collectionNoSyncPath(deps.home);
  try {
    // repo 内の marker や remote の設定は読まない。親の symlink も受理しない。
    for (const parent of [dirname(dirname(path)), dirname(path)]) {
      const kind = deps.io.fileKind(parent);
      if (kind === "symlink" || kind === "file") return "invalid";
    }
    const kind = deps.io.fileKind(path);
    if (kind === "missing") return "absent";
    if (kind !== "file") return "invalid";
    const read = deps.io.readText(path);
    if (!read.ok || Buffer.byteLength(read.text, "utf8") > 64 * 1024)
      return "invalid";
    const raw: unknown = JSON.parse(read.text);
    if (
      !isObject(raw) ||
      hasUnknownKey(raw, ["version", "repos"]) ||
      raw["version"] !== 1 ||
      !Array.isArray(raw["repos"])
    )
      return "invalid";
    const repos = new Set<string>();
    for (const value of raw["repos"]) {
      if (typeof value !== "string") return "invalid";
      const parsed = parseCanonicalRepo(value);
      if (!parsed.ok || parsed.value.canonical !== value || repos.has(value))
        return "invalid";
      repos.add(value);
    }
    return deps.repoKey !== null && repos.has(deps.repoKey)
      ? "enabled"
      : "absent";
  } catch {
    return "invalid";
  }
}
