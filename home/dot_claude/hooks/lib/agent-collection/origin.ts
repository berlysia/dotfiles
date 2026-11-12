// origin の厳密な読み取り。既存 repo-key.ts の緩い正規化は repoKey 生成の互換の
// ために残し、送信許可の判定にはこちらを使う（緩い正規化を許可へ流用しない）。
import type { RunGit } from "../run-git.ts";

export type OriginRef = {
  host: string;
  owner: string;
  repo: string;
  /** host/owner/repo の正規形（小文字）。 */
  canonical: string;
};

export type SourceOriginError =
  | "no-origin"
  | "ambiguous-origin"
  | "invalid-origin"
  | "git-error";

export type SourceOrigin =
  | { ok: true; value: OriginRef }
  | { ok: false; reason: SourceOriginError };

export type OriginParse =
  | { ok: true; value: OriginRef }
  | { ok: false; reason: "invalid-origin" };

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
// ドットを持つ host だけを許す。短い alias（gh:owner/repo）は曖昧なので拒否する。
const HOST_PATTERN = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
const OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,38})$/;
const REPO_PATTERN = /^[a-z0-9._-]{1,100}$/;
const USER_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,38})$/i;
const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\//i;
const SCP_PATTERN = /^(?:([^@/:]+)@)?([^@/:]+):(.+)$/;

const invalid: Extract<OriginParse, { ok: false }> = {
  ok: false,
  reason: "invalid-origin",
};

export function isCanonicalHost(host: string): boolean {
  return HOST_PATTERN.test(host);
}

function isOwner(owner: string): boolean {
  return (
    OWNER_PATTERN.test(owner) && !owner.includes("..") && !owner.endsWith(".")
  );
}

function isRepoName(repo: string): boolean {
  return (
    REPO_PATTERN.test(repo) &&
    repo !== "." &&
    repo !== ".." &&
    !repo.includes("..") &&
    !repo.endsWith(".")
  );
}

function splitRepoPath(path: string): [string, string] | null {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path;
  if (trimmed === "") return null;
  const segments = trimmed.split("/");
  if (segments.length !== 2) return null;
  const owner = segments[0] ?? "";
  const repo = segments[1] ?? "";
  if (owner === "" || repo === "") return null;
  return [owner, repo];
}

function buildRef(hostRaw: string, pathRaw: string): OriginParse {
  const host = hostRaw.toLowerCase();
  if (!isCanonicalHost(host)) return invalid;
  const segments = splitRepoPath(pathRaw);
  if (segments === null) return invalid;
  const owner = segments[0].toLowerCase();
  const repo = segments[1].toLowerCase().replace(/\.git$/, "");
  if (!isOwner(owner) || !isRepoName(repo)) return invalid;
  return {
    ok: true,
    value: { host, owner, repo, canonical: `${host}/${owner}/${repo}` },
  };
}

/**
 * remote.origin.url の 1 行を厳密に正規化する。
 * 受け付けるのは https / ssh URL と scp 形式だけ。file URL・URL credential・
 * query・fragment・追加の path 階層・明示 port・ドット無し host は拒否する。
 */
export function parseOriginUrl(raw: string): OriginParse {
  const input = raw.trim();
  if (input === "" || /[\s\\]/.test(input)) return invalid;
  if (input.includes("?") || input.includes("#")) return invalid;
  if (input.includes("%")) return invalid;

  const scheme = SCHEME_PATTERN.exec(input);
  if (scheme !== null) {
    const name = (scheme[1] ?? "").toLowerCase();
    if (name !== "https" && name !== "ssh") return invalid;
    const prefix = scheme[0] ?? "";
    const rest = input.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash <= 0) return invalid;
    const authority = rest.slice(0, slash);
    const path = rest.slice(slash + 1);
    let hostPart = authority;
    if (authority.includes("@")) {
      // HTTPS の userinfo（https://token@github.com/...）は credential そのもの。
      // 例外なく拒否する。ssh 形式だけ user（git 等）を許す。
      if (name !== "ssh") return invalid;
      const at = authority.lastIndexOf("@");
      const user = authority.slice(0, at);
      if (user === "" || user.includes(":") || !USER_PATTERN.test(user))
        return invalid;
      hostPart = authority.slice(at + 1);
    }
    // 残った ":" は port か credential の残骸。どちらも曖昧なので拒否する。
    if (hostPart.includes(":")) return invalid;
    return buildRef(hostPart, path);
  }

  const scp = SCP_PATTERN.exec(input);
  if (scp === null) return invalid;
  const user = scp[1];
  if (user !== undefined && (user.includes(":") || !USER_PATTERN.test(user)))
    return invalid;
  return buildRef(scp[2] ?? "", scp[3] ?? "");
}

/** 設定に書く正規形（host/owner/repo）の検査。 */
export function parseCanonicalRepo(value: string): OriginParse {
  if (value !== value.trim() || value === "") return invalid;
  if (value.includes("://") || value.includes("@") || value.includes(":"))
    return invalid;
  const segments = value.split("/");
  if (segments.length !== 3) return invalid;
  const host = (segments[0] ?? "").toLowerCase();
  const owner = (segments[1] ?? "").toLowerCase();
  const repo = (segments[2] ?? "").toLowerCase();
  if (!isCanonicalHost(host) || !isOwner(owner) || !isRepoName(repo))
    return invalid;
  // 設定は正規形だけを受ける（origin 側で吸収する .git は設定には書かせない）。
  if (repo.endsWith(".git")) return invalid;
  return {
    ok: true,
    value: { host, owner, repo, canonical: `${host}/${owner}/${repo}` },
  };
}

/** 設定に書く owner の正規形（host/owner）。 */
export type OwnerParse =
  | { ok: true; host: string; owner: string; canonical: string }
  | { ok: false; reason: "invalid-origin" };

export function parseCanonicalOwner(value: string): OwnerParse {
  if (value !== value.trim() || value === "") return invalid;
  if (value.includes("://") || value.includes("@") || value.includes(":"))
    return invalid;
  const segments = value.split("/");
  if (segments.length !== 2) return invalid;
  const host = (segments[0] ?? "").toLowerCase();
  const owner = (segments[1] ?? "").toLowerCase();
  if (!isCanonicalHost(host) || !isOwner(owner)) return invalid;
  return { ok: true, host, owner, canonical: `${host}/${owner}` };
}

export type OriginDeps = { runGit: RunGit; cwd: string };

/**
 * `git config --get-all remote.origin.url` の結果だけを見る。
 * upstream は見ない。複数の値は同じ repo なら可、異なれば ambiguous。
 * 空の結果を「宛先なし」として握り潰さず、理由付きで返す。
 */
export function readSourceOrigin(deps: OriginDeps): SourceOrigin {
  const result = deps.runGit(
    ["config", "--get-all", "remote.origin.url"],
    deps.cwd,
  );
  if (!result.ok)
    return {
      ok: false,
      reason: result.status === 1 ? "no-origin" : "git-error",
    };
  const lines = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (lines.length === 0) return { ok: false, reason: "no-origin" };
  const canonicals = new Set<string>();
  let first: OriginRef | null = null;
  for (const line of lines) {
    const parsed = parseOriginUrl(line);
    if (!parsed.ok) return parsed;
    canonicals.add(parsed.value.canonical);
    first ??= parsed.value;
  }
  if (canonicals.size > 1) return { ok: false, reason: "ambiguous-origin" };
  if (first === null) return { ok: false, reason: "no-origin" };
  return { ok: true, value: first };
}
