import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ENTRY_KINDS,
  formatEntry,
  parseEntry,
  type EntryKind,
  type SelfEntry,
} from "./entry.ts";
import { spawnGit, type RunGitFn } from "./git.ts";
import { REPO_SLUG, hasClone } from "./repo.ts";

// 提案（PR）を作る。書く経路はここだけで、clone の作業ツリーは触らない。
// push は PR を閉じても消えないので、生活の事情に当たる語の検査は git・gh を呼ぶ前に行う

// 部分一致で当てる語。作業の語に当たりやすい 1〜2 字の語（夫・妻・薬・ローン・診断）は入れない
export const LIFE_DETAIL_WORDS: readonly string[] = [
  "通院",
  "病院",
  "病名",
  "診断結果",
  "服薬",
  "持病",
  "家族",
  "子ども",
  "子供",
  "配偶者",
  "夫婦",
  "恋人",
  "収入",
  "年収",
  "借金",
  "住宅ローン",
  "住所",
  "自宅",
  "最寄り駅",
];

const AWAI_ID = /^awai-[a-z0-9-]{1,58}$/;
const FORBIDDEN_CHARS =
  /[\r\n\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const BRANCH = /^self-memory\/[a-z0-9-]+$/;

export type ProposeInput = {
  kind?: string | undefined;
  title?: string | undefined;
  body?: string | undefined;
  source?: string | undefined;
  since?: string | undefined;
  origin?: string | undefined;
  id?: string | undefined;
  viaApi: boolean;
};

export type RunGhFn = (args: readonly string[]) => {
  ok: boolean;
  stdout: string;
  stderr: string;
};

export const spawnGh: RunGhFn = (args) => {
  const result = spawnSync("gh", [...args], {
    encoding: "utf8",
    timeout: 60_000,
    shell: false,
  });
  return {
    ok: result.status === 0 && result.error === undefined,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
};

export type ProposeDeps = {
  cloneDir: string;
  runGit?: RunGitFn | undefined;
  runGh?: RunGhFn | undefined;
  today?: (() => string) | undefined;
  randomHex?: (() => string) | undefined;
};

export type ProposeResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

const fail = (exitCode: number, message: string): ProposeResult => ({
  exitCode,
  stdout: "",
  stderr: `self-memory propose: ${message}\n`,
});

export function localToday(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function findLifeDetailWord(values: readonly string[]): string | null {
  for (const value of values) {
    const compact = value.replace(/\s+/g, "");
    for (const word of LIFE_DETAIL_WORDS)
      if (compact.includes(word)) return word;
  }
  return null;
}

// 入力を正規化して entry にする。git・gh は呼ばない
export function buildEntry(
  input: ProposeInput,
  deps: Pick<ProposeDeps, "today" | "randomHex">,
): { ok: true; entry: SelfEntry } | { ok: false; message: string } {
  const raw: Record<string, string | undefined> = {
    kind: input.kind,
    title: input.title,
    body: input.body,
    source: input.source,
    since: input.since,
    origin: input.origin,
    id: input.id,
  };
  const value: Record<string, string> = {};
  for (const [key, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    const normalized = v.normalize("NFKC").trim();
    if (FORBIDDEN_CHARS.test(normalized))
      return {
        ok: false,
        message: `--${key} に改行・制御文字・ゼロ幅文字は使えない`,
      };
    value[key] = normalized;
  }
  for (const key of ["kind", "title", "body", "source"])
    if (value[key] === undefined || value[key] === "")
      return { ok: false, message: `--${key} が要る` };
  const kind = value["kind"] as string;
  if (!(ENTRY_KINDS as readonly string[]).includes(kind))
    return {
      ok: false,
      message: `--kind は ${ENTRY_KINDS.join("・")} のどれか`,
    };
  const origin = value["origin"] ?? "user";
  if (origin !== "user" && origin !== "awai")
    return { ok: false, message: "--origin は awai だけを受ける" };
  let id: string;
  if (origin === "awai") {
    const given = value["id"];
    if (given === undefined || !AWAI_ID.test(given))
      return {
        ok: false,
        message: "--origin awai には --id awai-<awai の項目 id> が要る",
      };
    id = given;
  } else {
    if (value["id"] !== undefined)
      return { ok: false, message: "--id は --origin awai のときだけ受ける" };
    const day = (deps.today ?? localToday)().replaceAll("-", "");
    const hex = (deps.randomHex ?? (() => randomBytes(3).toString("hex")))();
    id = `${kind}-${day}-${hex}`;
  }
  const entry: SelfEntry = {
    id,
    kind: kind as EntryKind,
    title: value["title"] as string,
    body: value["body"] as string,
    source: value["source"] as string,
    since: value["since"] ?? (deps.today ?? localToday)(),
    origin,
  };
  const checked = parseEntry(id, formatEntry(entry));
  if (!checked.ok)
    return { ok: false, message: `entry の形に合わない（${checked.reason}）` };
  const word = findLifeDetailWord([
    entry.id,
    entry.title,
    entry.body,
    entry.source,
  ]);
  if (word !== null)
    return {
      ok: false,
      message: `生活の事情に当たる語（${word}）を含むので提案しない`,
    };
  return { ok: true, entry };
}

const prBody = (entry: SelfEntry): string =>
  [
    `kind: ${entry.kind}`,
    `origin: ${entry.origin}`,
    "",
    "マージすると、self-memory pull の後の索引に出ます。生活の事情が含まれていれば閉じてください。",
  ].join("\n");

function createPr(
  gh: RunGhFn,
  entry: SelfEntry,
  branch: string,
): string | null {
  const pr = gh([
    "api",
    "-X",
    "POST",
    `repos/${REPO_SLUG}/pulls`,
    "-f",
    `title=self-memory: ${entry.title}`,
    "-f",
    `head=${branch}`,
    "-f",
    "base=main",
    "-f",
    `body=${prBody(entry)}`,
    "--jq",
    ".html_url",
  ]);
  return pr.ok ? pr.stdout.trim() : null;
}

const done = (url: string): ProposeResult => ({
  exitCode: 0,
  stdout: `${url}\nマージ後に self-memory pull で索引に出る\n`,
  stderr: "",
});

function proposeViaApi(entry: SelfEntry, gh: RunGhFn): ProposeResult {
  const branch = `self-memory/${entry.id}`;
  const path = `entries/${entry.id}.md`;
  const main = gh([
    "api",
    `repos/${REPO_SLUG}/git/ref/heads/main`,
    "--jq",
    ".object.sha",
  ]);
  if (!main.ok) return fail(1, "main の commit を読めない");
  const existing = gh(["api", `repos/${REPO_SLUG}/contents/${path}?ref=main`]);
  if (existing.ok) return fail(3, `同じ id の entry がある（${entry.id}）`);
  if (!existing.stderr.includes("404"))
    return fail(1, "既存の entry を確かめられない");
  // ref は作成だけ。既存の ref を更新（PATCH）しない
  const ref = gh([
    "api",
    "-X",
    "POST",
    `repos/${REPO_SLUG}/git/refs`,
    "-f",
    `ref=refs/heads/${branch}`,
    "-f",
    `sha=${main.stdout.trim()}`,
  ]);
  if (!ref.ok) return fail(1, `branch を作れない（${branch}）`);
  const put = gh([
    "api",
    "-X",
    "PUT",
    `repos/${REPO_SLUG}/contents/${path}`,
    "-f",
    `message=self-memory: add ${entry.id}`,
    "-f",
    `content=${Buffer.from(formatEntry(entry), "utf8").toString("base64")}`,
    "-f",
    `branch=${branch}`,
  ]);
  if (!put.ok) return fail(1, "entry を書けない");
  const url = createPr(gh, entry, branch);
  return url === null ? fail(1, "PR を作れない") : done(url);
}

function proposeLocal(
  entry: SelfEntry,
  deps: ProposeDeps,
  gh: RunGhFn,
): ProposeResult {
  if (!hasClone(deps.cloneDir))
    return fail(1, "clone が無い。クラウドでは --via-api を使う");
  const run = deps.runGit ?? spawnGit;
  const git = (args: readonly string[], cwd = deps.cloneDir) =>
    run(args, { cwd, timeoutMs: 30_000, env: "network" });
  const branch = `self-memory/${entry.id}`;
  if (
    !git([
      "fetch",
      "--quiet",
      "origin",
      // fetch の refspec が無い clone でも origin/main を更新する
      "+refs/heads/main:refs/remotes/origin/main",
    ]).ok
  )
    return fail(1, "origin の main を取れない");
  if (
    git(["cat-file", "-e", `refs/remotes/origin/main:entries/${entry.id}.md`])
      .ok
  )
    return fail(3, `同じ id の entry がある（${entry.id}）`);
  git(["worktree", "prune"]);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "self-memory-propose-")));
  const worktree = join(dir, "wt");
  try {
    if (
      !git([
        "worktree",
        "add",
        "--quiet",
        "--detach",
        worktree,
        "refs/remotes/origin/main",
      ]).ok
    )
      return fail(1, "一時の worktree を作れない");
    mkdirSync(join(worktree, "entries"), { recursive: true });
    writeFileSync(
      join(worktree, "entries", `${entry.id}.md`),
      formatEntry(entry),
      { flag: "wx" },
    );
    if (!git(["add", "--", `entries/${entry.id}.md`], worktree).ok)
      return fail(1, "entry を stage できない");
    if (
      !git(
        ["commit", "--quiet", "-m", `self-memory: add ${entry.id}`],
        worktree,
      ).ok
    )
      return fail(1, "commit できない");
    // force は付けない。同じ名前の branch が残っていれば失敗する
    if (
      !git(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], worktree)
        .ok
    )
      return fail(1, `push できない（${branch}）`);
    const url = createPr(gh, entry, branch);
    return url === null
      ? fail(1, `push はした（${branch}）が PR を作れない`)
      : done(url);
  } finally {
    git(["worktree", "remove", "--force", worktree]);
    git(["worktree", "prune"]);
    rmSync(dir, { recursive: true, force: true });
  }
}

export function propose(input: ProposeInput, deps: ProposeDeps): ProposeResult {
  const built = buildEntry(input, deps);
  if (!built.ok) return fail(2, built.message);
  const entry = built.entry;
  if (!BRANCH.test(`self-memory/${entry.id}`))
    return fail(2, "branch 名を作れない");
  const gh = deps.runGh ?? spawnGh;
  return input.viaApi
    ? proposeViaApi(entry, gh)
    : proposeLocal(entry, deps, gh);
}
