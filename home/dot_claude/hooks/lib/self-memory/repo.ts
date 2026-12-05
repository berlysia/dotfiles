import { lstatSync } from "node:fs";
import { join } from "node:path";
import { getHomeDir } from "../path-utils.ts";
import {
  ENTRY_PATH_PATTERN,
  MAX_ENTRY_BYTES,
  parseEntry,
  type SelfEntry,
} from "./entry.ts";
import { gitWithin, spawnGit, type Deadline, type RunGitFn } from "./git.ts";

// clone の `refs/heads/main` に commit 済みの tree だけを読む。作業ツリーは読まない。
// ローカルの main が origin/main の祖先（または同じ）でなければ読まない。
// エージェントが clone に直接 commit しても、索引に混ぜられないようにするため

export const REPO_SLUG = "berlysia/self-memory";

export const defaultCloneDir = (): string =>
  join(getHomeDir(), ".local", "share", "self-memory");

export type ReadResult =
  | { ok: true; entries: SelfEntry[]; invalid: number; skipped: number }
  | {
      ok: false;
      reason: "no-clone" | "local-ahead" | "git-failed" | "deadline";
    };

export type RepoDeps = {
  cloneDir: string;
  runGit?: RunGitFn | undefined;
  now?: (() => number) | undefined;
};

export function hasClone(cloneDir: string): boolean {
  try {
    const dir = lstatSync(cloneDir);
    if (!dir.isDirectory()) return false;
    return lstatSync(join(cloneDir, ".git")).isDirectory();
  } catch {
    return false;
  }
}

export function isMainPublished(deps: RepoDeps, deadline: Deadline): boolean {
  const result = gitWithin(
    deps.runGit ?? spawnGit,
    deadline,
    [
      "merge-base",
      "--is-ancestor",
      "refs/heads/main",
      "refs/remotes/origin/main",
    ],
    { cwd: deps.cloneDir },
    deps.now,
  );
  return result.ok;
}

type TreeItem = { mode: string; sha: string; size: number; id: string };

function parseTree(out: Buffer): TreeItem[] {
  const items: TreeItem[] = [];
  for (const record of out.toString("utf8").split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, , sha, size] = record.slice(0, tab).trim().split(/\s+/);
    const path = record.slice(tab + 1);
    const m = ENTRY_PATH_PATTERN.exec(path);
    if (m === null || mode === undefined || sha === undefined) continue;
    items.push({
      mode,
      sha,
      size: size === "-" || size === undefined ? -1 : Number(size),
      id: m[1] as string,
    });
  }
  return items;
}

// `git cat-file --batch` の出力を順に切り出す
function parseBatch(out: Buffer, count: number): (Buffer | null)[] {
  const blobs: (Buffer | null)[] = [];
  let offset = 0;
  for (let i = 0; i < count; i++) {
    const nl = out.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = out.subarray(offset, nl).toString("utf8").split(" ");
    offset = nl + 1;
    if (header[1] !== "blob") {
      blobs.push(null);
      continue;
    }
    const size = Number(header[2]);
    blobs.push(out.subarray(offset, offset + size));
    offset += size + 1;
  }
  return blobs;
}

export function readCommittedEntries(
  deps: RepoDeps,
  deadline: Deadline,
): ReadResult {
  if (!hasClone(deps.cloneDir)) return { ok: false, reason: "no-clone" };
  const run = deps.runGit ?? spawnGit;
  const now = deps.now ?? Date.now;
  if (now() >= deadline.at) return { ok: false, reason: "deadline" };
  if (!isMainPublished(deps, deadline))
    return {
      ok: false,
      reason: now() >= deadline.at ? "deadline" : "local-ahead",
    };
  const tree = gitWithin(
    run,
    deadline,
    [
      "ls-tree",
      "-z",
      "-r",
      "-l",
      "--full-tree",
      "refs/heads/main",
      "--",
      "entries/",
    ],
    { cwd: deps.cloneDir },
    now,
  );
  if (!tree.ok)
    return {
      ok: false,
      reason: now() >= deadline.at ? "deadline" : "git-failed",
    };
  const items = parseTree(tree.stdout);
  let invalid = 0;
  let skipped = 0;
  const readable: TreeItem[] = [];
  for (const item of items) {
    // symlink と submodule は読まない
    if (item.mode !== "100644") {
      skipped += 1;
      continue;
    }
    if (item.size < 0 || item.size > MAX_ENTRY_BYTES) {
      invalid += 1;
      continue;
    }
    readable.push(item);
  }
  const entries: SelfEntry[] = [];
  if (readable.length > 0) {
    const batch = gitWithin(
      run,
      deadline,
      ["cat-file", "--batch"],
      {
        cwd: deps.cloneDir,
        input: readable.map((item) => `${item.sha}\n`).join(""),
      },
      now,
    );
    if (!batch.ok)
      return {
        ok: false,
        reason: now() >= deadline.at ? "deadline" : "git-failed",
      };
    const blobs = parseBatch(batch.stdout, readable.length);
    for (const [i, item] of readable.entries()) {
      const blob = blobs[i];
      if (blob === undefined || blob === null) {
        invalid += 1;
        continue;
      }
      const checked = parseEntry(item.id, blob.toString("utf8"));
      if (checked.ok) entries.push(checked.entry);
      else invalid += 1;
    }
  }
  return { ok: true, entries, invalid, skipped };
}
