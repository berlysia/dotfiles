import { createHash } from "node:crypto";

// Keep identical rules to home/dot_claude/hooks/lib/repo-key.ts (verified by parity test).
// core/ remains pure and avoids node:path by using POSIX path helpers.
const KEY_PATTERN = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._~-]*)+$/;
const KEY_MAX = 200;

export function isValidRepoKey(key: string): boolean {
  return key.length <= KEY_MAX && KEY_PATTERN.test(key);
}

const sha8 = (s: string): string =>
  createHash("sha256").update(s).digest("hex").slice(0, 8);

function posixDirname(p: string): string {
  if (p.length === 0) return ".";
  const stripped = p.replace(/\/+$/, "");
  if (stripped.length === 0) return "/";
  const idx = stripped.lastIndexOf("/");
  if (idx === -1) return ".";
  if (idx === 0) return "/";
  return stripped.slice(0, idx).replace(/\/+$/, "") || "/";
}

function posixBasename(p: string): string {
  if (p.length === 0) return "";
  const stripped = p.replace(/\/+$/, "");
  if (stripped.length === 0) return "";
  const idx = stripped.lastIndexOf("/");
  return idx === -1 ? stripped : stripped.slice(idx + 1);
}

export function normalizeOriginUrl(url: string): string | null {
  let s = url.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(s);
  if (!/^[a-z]+:\/\//i.test(s) && scp) {
    s = `${scp[1]}/${scp[2]}`;
  } else {
    s = s.replace(/^[a-z]+:\/\//i, "").replace(/^[^@/]*@/, "");
    s = s.replace(/^([^/:]+):\d*(?=\/)/, "$1");
  }
  s = s
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
  return isValidRepoKey(s) ? s : null;
}

export function localRepoKey(commonDirRealpath: string): string {
  const raw = posixBasename(posixDirname(commonDirRealpath))
    .normalize("NFKC")
    .toLowerCase();
  const name =
    raw.replace(/[^a-z0-9._-]+/g, "-").replace(/^[-._]+|[-._]+$/g, "") ||
    "repo";
  return `local/${name}-${sha8(commonDirRealpath)}`;
}

export function keyToFileName(key: string): string {
  const slug = key
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^\.+/, "")
    .slice(0, 80)
    .replace(/\.+$/, "");
  return `${slug}.${sha8(key)}.md`;
}

export function keyToRepoSlug(key: string): string {
  const fileName = keyToFileName(key);
  return fileName.endsWith(".md") ? fileName.slice(0, -3) : fileName;
}

export function deriveRepoKeyFromGitOutputs(
  commonDirRealpath: string,
  originUrlOrNull: string | null,
): string | null {
  const trimmedCommon = commonDirRealpath.trim();
  if (trimmedCommon === "") return null;
  const fromOrigin =
    originUrlOrNull !== null ? normalizeOriginUrl(originUrlOrNull) : null;
  if (fromOrigin !== null) return fromOrigin;
  const local = localRepoKey(trimmedCommon);
  return isValidRepoKey(local) ? local : null;
}
