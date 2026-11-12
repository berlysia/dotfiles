// 宛先を固定した Git 配送。J1 の CollectionGitTransport を実装する。
//
// - 対象 remote は「検証済みの宛先 ID → repo URL」の対応から引く。要求の
//   destinationId だけで選び、要求から URL を受け取らない（別 repo の origin を
//   書き換えないため、source repo には一切触れない）。
// - 宛先ごとに専用の bare object store（paths.git）を持ち、他の宛先と object を
//   共有しない。既存 default branch は更新しない（ref は catalog か inbox だけ）。
// - checkout せず object だけを読む。hooks/filters/config の実行を無効化し、
//   シェル文字列を組み立てない（argv 配列だけを渡す）。
// - 認証は選択した profile の環境だけを使う。global/system の git 設定と
//   credential helper は読ませない。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { destinationPaths } from "./paths.ts";
import {
  CATALOG_MAX_BYTES,
  DESTINATION_ID_PATTERN,
  LEARNINGS_CATALOG_BRANCH,
  LEARNINGS_INBOX_BRANCH_PREFIX,
  SOURCE_COMMIT_PATTERN,
  UUID_PATTERN,
  type CollectionGitTransport,
  type GitTransportError,
  type GitTransportOutcome,
  type PublishTreeRequest,
  type PublishTreeResult,
  type ListInboxesRequest,
  type ListInboxesResult,
  type GitTransportOperation,
  type ReadRefRequest,
  type ReadRefResult,
  type ReadTreeRequest,
  type ReadTreeResult,
  type RemoteTreeRecord,
} from "./types.ts";

export type TransportGitCall = {
  argv: readonly string[];
  env: Readonly<Record<string, string>>;
  cwd: string;
  timeoutMs: number;
  maxBuffer: number;
  input?: string | Uint8Array;
};

export type TransportGitResult = {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  spawnError?: string;
  timedOut: boolean;
};

/** 配送が使う git 実行の境界。テストは実 git を一時 bare repo に対して走らせる。 */
export type TransportRunGit = (
  call: TransportGitCall,
) => Promise<TransportGitResult>;

/** 認証は選択した profile の token だけを使う。argv ではなく env 経由で渡す。 */
export type GitTransportCredential = {
  /** この credential を使ってよい host。remote の https host と一致しなければ送らない。 */
  host: string;
  username: string;
  token: string;
};

/**
 * 宛先の credential を引いた結果。失敗は理由コードだけを返す（token を持たない）。
 * 理由は呼出側の表示にだけ使い、git へは渡さない。
 */
export type GitTransportCredentialResult =
  | { ok: true; credential: GitTransportCredential }
  | { ok: false; reason: string };

/**
 * 宛先 ID ごとの credential。関数を渡した場合は、その宛先を初めて必要とした
 * ときにだけ呼び、結果（成否とも）をプロセスの残りで使い回す。token の取得を
 * 配送の直前まで遅らせ、使わない宛先のために credential を用意しない。
 */
export type GitTransportCredentialSource =
  | Readonly<Record<string, GitTransportCredential>>
  | ((destinationId: string) => GitTransportCredentialResult);

export type GitTransportOptions = {
  /** ローカルデータの root を決める home。 */
  home: string;
  /** 検証済み設定の destinationId → remote URL。ここに無い宛先は送らない。 */
  remotes: Readonly<Record<string, string>>;
  /** 選択した profile の環境。許可リストの変数だけを子プロセスへ渡す。 */
  env?: Readonly<Record<string, string>>;
  /** 宛先 ID ごとの credential。別の宛先へは流用しない。 */
  credentials?: GitTransportCredentialSource;
  /** 一時的なローカル bare repo を remote にするテスト用の口（既定は禁止）。 */
  allowLocalRemotes?: boolean;
  identity?: { name: string; email: string };
  runGit?: TransportRunGit;
  now?: () => Date;
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_IDENTITY = {
  name: "agent-collection",
  email: "agent-collection@localhost",
} as const;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

// どの呼び出しでも実行させない設定。key は -c で渡し、シェルを介さない。
const HARDENING_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.safecrlf=false",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "tag.gpgsign=false",
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "fetch.recurseSubmodules=false",
  "-c",
  "submodule.recurse=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "credential.helper=",
  "-c",
  // 認証付き呼び出しを別 host へ転送させない。
  "http.followRedirects=false",
  "-c",
  "advice.detachedHead=false",
] as const;

const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_LITERAL_PATHSPECS: "1",
  GCM_INTERACTIVE: "never",
};

// 子プロセスへ渡してよい環境変数。親の任意の変数（GH_TOKEN 等）は引き継がない。
const ENV_ALLOW = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
] as const;

// 本番の remote は正規の HTTPS 形だけを許す（file/ssh/git/ext や credential 付き URL は拒否）。
const HTTPS_REMOTE =
  /^https:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)\/([A-Za-z0-9](?:[A-Za-z0-9._-]{0,38}))\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?$/;

const AUTH_FAILURE_PATTERN =
  /authentication failed|could not read (?:Username|Password)|terminal prompts disabled|HTTP 40[13]|permission denied|access denied|invalid username or password/i;

/**
 * 実 git を起動する既定の runner。stdout はバイナリのまま返し（blob を
 * そのまま読むため）、stderr だけ文字列にする。
 */
export function createTransportRunGit(): TransportRunGit {
  return (call) =>
    new Promise<TransportGitResult>((resolve) => {
      let settled = false;
      const finish = (result: TransportGitResult): void => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const child = spawn("git", [...call.argv], {
        cwd: call.cwd,
        env: call.env,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: call.timeoutMs,
        killSignal: "SIGTERM",
      });
      const chunks: Buffer[] = [];
      let total = 0;
      let overflow = false;
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > call.maxBuffer) {
          overflow = true;
          child.kill("SIGKILL");
          return;
        }
        chunks.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.stdin.on("error", () => {
        // 早期終了した git への書き込み失敗は、終了コードで判定する。
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        finish({
          code: null,
          stdout: Buffer.concat(chunks),
          stderr,
          ...(error.code === undefined ? {} : { spawnError: error.code }),
          timedOut: false,
        });
      });
      child.on("close", (code, signal) => {
        finish({
          code: overflow ? null : code,
          stdout: Buffer.concat(chunks),
          stderr: overflow ? `${stderr}\noutput-too-large` : stderr,
          timedOut: signal === "SIGTERM",
        });
      });
      if (call.input === undefined) child.stdin.end();
      else child.stdin.end(call.input);
    });
}

type TransportContext = {
  home: string;
  remotes: Readonly<Record<string, string>>;
  credentials: GitTransportCredentialSource | undefined;
  /** 関数で渡された credential の結果（成否とも）。宛先ごとに 1 回だけ引く。 */
  credentialResults: Map<string, GitTransportCredentialResult>;
  allowLocalRemotes: boolean;
  env: Record<string, string>;
  identity: { name: string; email: string };
  now: () => Date;
  runGit: TransportRunGit;
  timeoutMs: number;
};

type Failure = { ok: false; error: GitTransportError };

const ioError = (
  operation: GitTransportOperation,
  reason: string,
): GitTransportError => ({ kind: "io", operation, reason });

const fail = (error: GitTransportError): Failure => ({ ok: false, error });

function gitErrorOf(
  operation: GitTransportOperation,
  result: TransportGitResult,
): GitTransportError {
  if (result.spawnError === "ENOENT") return ioError(operation, "git-missing");
  if (AUTH_FAILURE_PATTERN.test(result.stderr)) return { kind: "auth" };
  // 失敗理由は固定の code に寄せる（stderr の末尾をそのまま外へ出さない）。
  return ioError(operation, "git-failed");
}

/** 環境変数で http の資格情報だけを渡す（argv に token を載せない）。 */
function credentialEnv(
  credential: GitTransportCredential | undefined,
): Record<string, string> {
  if (credential === undefined) return {};
  const encodable = /^[\x20-\x7e]+$/;
  if (!encodable.test(credential.username) || !encodable.test(credential.token))
    return {};
  const basic = Buffer.from(
    `${credential.username}:${credential.token}`,
    "utf8",
  ).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

function transportEnv(
  provided: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOW) {
    const value = provided?.[key];
    if (value !== undefined && value !== "") env[key] = value;
  }
  return env;
}

function refProblem(ref: string): string | null {
  if (ref === LEARNINGS_CATALOG_BRANCH) return null;
  if (
    ref.startsWith(LEARNINGS_INBOX_BRANCH_PREFIX) &&
    UUID_PATTERN.test(ref.slice(LEARNINGS_INBOX_BRANCH_PREFIX.length))
  )
    return null;
  return "unknown-ref";
}

function pathProblem(path: string): string | null {
  if (path === "") return "empty-path";
  if (path.startsWith("/")) return "absolute-path";
  if (path.includes("\\")) return "backslash-path";
  if (path.includes("\0")) return "nul-path";
  if (path.length > 512) return "too-long-path";
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..")
      return "path-escape";
  }
  return null;
}

function recordProblem(record: RemoteTreeRecord): string | null {
  const pathIssue = pathProblem(record.path);
  if (pathIssue !== null) return pathIssue;
  if (record.mode !== "100644" && record.mode !== "100755")
    return `mode-${record.mode}`;
  return null;
}

function duplicatePathProblem(
  records: readonly RemoteTreeRecord[],
): string | null {
  const seen = new Set<string>();
  for (const record of records) {
    if (seen.has(record.path)) return record.path;
    seen.add(record.path);
  }
  return null;
}

function totalBytes(records: readonly RemoteTreeRecord[]): number {
  return records.reduce((sum, record) => sum + record.bytes.byteLength, 0);
}

function contextOf(options: GitTransportOptions): TransportContext {
  return {
    home: options.home,
    remotes: options.remotes,
    credentials: options.credentials,
    credentialResults: new Map<string, GitTransportCredentialResult>(),
    allowLocalRemotes: options.allowLocalRemotes === true,
    env: { ...transportEnv(options.env), ...GIT_ENV },
    identity: options.identity ?? {
      name: DEFAULT_IDENTITY.name,
      email: DEFAULT_IDENTITY.email,
    },
    now: options.now ?? (() => new Date()),
    runGit: options.runGit ?? createTransportRunGit(),
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  };
}

type CallExtra = {
  input?: string | Uint8Array;
  env?: Record<string, string>;
  maxBuffer?: number;
};

function callOf(
  context: TransportContext,
  argv: readonly string[],
  cwd: string,
  extra: CallExtra = {},
): TransportGitCall {
  return {
    argv: [...HARDENING_ARGS, ...argv],
    env: { ...context.env, ...extra.env },
    cwd,
    timeoutMs: context.timeoutMs,
    maxBuffer: extra.maxBuffer ?? MAX_OUTPUT_BYTES,
    ...(extra.input === undefined ? {} : { input: extra.input }),
  };
}

async function run(
  context: TransportContext,
  argv: readonly string[],
  cwd: string,
  extra: CallExtra = {},
): Promise<TransportGitResult> {
  return context.runGit(callOf(context, argv, cwd, extra));
}

type RemoteAccess =
  | { ok: true; url: string; credential: GitTransportCredential | undefined }
  | Failure;

/**
 * 宛先の credential を引く。値の対応表なら 1 回で決まり、関数なら初回だけ呼んで
 * 結果（成否とも）を覚える。覚えた失敗も返すので、同じ宛先で何度試しても
 * token の取得は 1 回だけになる。資格情報の無い宛先は undefined。
 */
function credentialFor(
  context: TransportContext,
  destinationId: string,
): GitTransportCredentialResult | undefined {
  const source = context.credentials;
  if (source === undefined) return undefined;
  if (typeof source !== "function") {
    const configured = source[destinationId];
    return configured === undefined
      ? undefined
      : { ok: true, credential: configured };
  }
  const cached = context.credentialResults.get(destinationId);
  if (cached !== undefined) return cached;
  let result: GitTransportCredentialResult;
  try {
    result = source(destinationId);
  } catch {
    // 取得の例外は理由コードへ寄せる（例外文は token を含み得るので持ち出さない）。
    result = { ok: false, reason: "credentials-unavailable" };
  }
  context.credentialResults.set(destinationId, result);
  return result;
}

/**
 * 宛先の remote URL と credential を決める。URL は正規の HTTPS か、明示された
 * ローカル seam だけ。credential は同じ宛先の同じ host にだけ結び付け、
 * 不一致は auth として停止する（別宛先の資格情報へ fallback しない）。
 * credential を関数で渡された場合も、git を起動するこの時点で初めて引く。
 */
async function remoteAccess(
  context: TransportContext,
  operation: GitTransportOperation,
  destinationId: string,
): Promise<RemoteAccess> {
  const url = context.remotes[destinationId];
  if (typeof url !== "string" || url === "")
    return fail(ioError(operation, "unknown-destination"));
  const https = HTTPS_REMOTE.exec(url);
  const localSeam =
    context.allowLocalRemotes &&
    url.startsWith("/") &&
    !url.includes("..") &&
    !url.includes("\0");
  if (https === null && !localSeam)
    return fail(ioError(operation, "unsafe-remote"));
  const resolved = credentialFor(context, destinationId);
  if (resolved === undefined) return { ok: true, url, credential: undefined };
  // 資格情報を用意できなかった宛先は、git を 1 つも起動せずに auth で止める。
  if (!resolved.ok) return fail({ kind: "auth" });
  // ローカル seam（テストの bare repo）には host が無いので、資格情報は付けない。
  // https の URL にだけ結び付ける（別 host へ送らない・送り先の無い所へも置かない）。
  if (https === null) return { ok: true, url, credential: undefined };
  const host = (https[1] ?? "").toLowerCase();
  if (resolved.credential.host.toLowerCase() !== host)
    return fail({ kind: "auth" });
  return { ok: true, url, credential: resolved.credential };
}

function withCredential(
  context: TransportContext,
  credential: GitTransportCredential | undefined,
): TransportContext {
  if (credential === undefined) return context;
  return { ...context, env: { ...context.env, ...credentialEnv(credential) } };
}

async function remoteTip(
  context: TransportContext,
  operation: GitTransportOperation,
  url: string,
  ref: string,
  cwd: string,
): Promise<{ ok: true; tip: string | null } | Failure> {
  const result = await run(
    context,
    ["ls-remote", "--heads", url, `refs/heads/${ref}`],
    cwd,
  );
  if (result.code !== 0) return fail(gitErrorOf(operation, result));
  for (const line of result.stdout.toString("utf8").split("\n")) {
    const [tip, name] = line.split("\t");
    if (name === `refs/heads/${ref}` && tip !== undefined) {
      if (!SOURCE_COMMIT_PATTERN.test(tip))
        return fail(ioError(operation, "invalid-remote-tip"));
      return { ok: true, tip };
    }
  }
  return { ok: true, tip: null };
}

/** 1 回の process で扱う inbox 端末の上限。push できる人が branch を増やしても膨らませない。 */
export const MAX_LISTED_INBOXES = 64;
/** ls-remote の出力の上限。2 台の運用に対して十分大きく、branch の大量作成で膨らむのを止める。 */
const MAX_INBOX_LIST_BYTES = 1024 * 1024;

type InboxListing =
  | { ok: true; value: ListInboxesResult }
  | { ok: false; reason: string };

/**
 * ls-remote の出力から inbox の端末を取り出す。名前の検証は refname 全体に当てる
 * （prefix + UUID の完全一致だけを採る）。形の合わない branch は名前を持ち出さず
 * 件数だけ数える。SHA の形が壊れた行は、readRef と同じく出力全体を信じない。
 */
function parseInboxListing(stdout: Buffer): InboxListing {
  if (stdout.length > MAX_INBOX_LIST_BYTES)
    return { ok: false, reason: "inbox-list-too-large" };
  const machines = new Set<string>();
  let ignored = 0;
  for (const line of stdout.toString("utf8").split("\n")) {
    if (line === "") continue;
    const tab = line.indexOf("\t");
    const tip = tab < 0 ? line : line.slice(0, tab);
    if (!SOURCE_COMMIT_PATTERN.test(tip))
      return { ok: false, reason: "invalid-remote-tip" };
    const name = line.slice(tab + 1);
    const prefix = `refs/heads/${LEARNINGS_INBOX_BRANCH_PREFIX}`;
    const machine = name.startsWith(prefix) ? name.slice(prefix.length) : null;
    if (machine === null || !UUID_PATTERN.test(machine)) {
      ignored += 1;
      continue;
    }
    machines.add(machine);
    if (machines.size > MAX_LISTED_INBOXES)
      return { ok: false, reason: "too-many-inboxes" };
  }
  return {
    ok: true,
    value: { machines: [...machines].sort(), ignored },
  };
}

// 宛先 store は自分で作った bare repo だが、local config は攻撃者が差し替え得る。
// credential を redirect する url.*/credential.*、外部ファイルを読む include、
// 外部コマンドを起動する core.sshCommand などを 1 つでも含めば信じない。
const STORE_CONFIG_KEYS = new Set([
  "repositoryformatversion",
  "filemode",
  "bare",
  "logallrefupdates",
  "ignorecase",
  "precomposeunicode",
]);

function storeConfigProblem(text: string): string | null {
  let section = "";
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    if (line.startsWith("[")) {
      const inner = line.replace(/^\[/, "").replace(/\]$/, "").trim();
      // subsection（[core "x"] 等）と未知 section は受けない。
      if (inner.includes('"')) return "unsafe-section";
      section = inner.toLowerCase();
      if (section !== "core") return "unsafe-section";
      continue;
    }
    if (section !== "core") return "unsafe-section";
    const key = (line.split("=")[0] ?? "").trim().toLowerCase();
    if (!STORE_CONFIG_KEYS.has(key)) return "unsafe-key";
  }
  return null;
}

async function storeConfigIssue(storeDir: string): Promise<string | null> {
  let text: string;
  try {
    text = await readFile(join(storeDir, "config"), "utf8");
  } catch {
    return "missing-config";
  }
  return storeConfigProblem(text);
}

/** home から store までの各 component が symlink でないことを確かめる。 */
async function storePathIssue(
  home: string,
  target: string,
): Promise<string | null> {
  const rel = relative(home, target);
  if (rel === "") return null;
  if (rel.startsWith("..") || isAbsolute(rel)) return "outside-home";
  let current = home;
  for (const segment of rel.split(sep)) {
    current = join(current, segment);
    try {
      const stats = await lstat(current);
      if (stats.isSymbolicLink()) return "symlink-component";
      if (!stats.isDirectory()) return "not-directory";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return "unreadable";
    }
  }
  return null;
}

async function ensureStore(
  context: TransportContext,
  operation: GitTransportOperation,
  destinationId: string,
): Promise<{ ok: true; dir: string } | Failure> {
  const paths = destinationPaths(context.home, destinationId);
  if (!paths.ok) return fail(ioError(operation, "invalid-destination-id"));
  const root = paths.paths.root;
  const dir = paths.paths.git;
  if ((await storePathIssue(context.home, dir)) !== null)
    return fail(ioError(operation, "unsafe-local-config"));
  try {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch {
    return fail(ioError(operation, "store-create-failed"));
  }
  // 親の symlink と差し替えられた local config は、git を起動する前に拒否する。
  if ((await storePathIssue(context.home, dir)) !== null)
    return fail(ioError(operation, "unsafe-local-config"));
  const configIssue = await storeConfigIssue(dir);
  if (configIssue !== null && configIssue !== "missing-config")
    return fail(ioError(operation, "unsafe-local-config"));
  if (configIssue === "missing-config") {
    const init = await run(context, ["init", "--bare", "--quiet", dir], root);
    if (init.code !== 0) return fail(gitErrorOf(operation, init));
    // init 後に残る config が危険なら止める（存在しない config 自体は危険ではない）。
    const after = await storeConfigIssue(dir);
    if (after !== null && after !== "missing-config")
      return fail(ioError(operation, "unsafe-local-config"));
  }
  return { ok: true, dir };
}

async function fetchRef(
  context: TransportContext,
  operation: "readTree" | "publishTree",
  store: string,
  url: string,
  ref: string,
): Promise<{ ok: true; tip: string | null } | Failure> {
  const result = await run(
    context,
    [
      "fetch",
      "--no-tags",
      "--quiet",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      url,
      `+refs/heads/${ref}:refs/collection/state/${ref}`,
    ],
    store,
  );
  if (result.code !== 0) {
    if (
      /couldn't find remote ref|could not find remote ref/i.test(result.stderr)
    )
      return { ok: true, tip: null };
    return fail(gitErrorOf(operation, result));
  }
  const tip = await resolveRef(context, store, `refs/collection/state/${ref}`);
  if (!tip.ok) return tip;
  return { ok: true, tip: tip.value };
}

async function resolveRef(
  context: TransportContext,
  store: string,
  ref: string,
): Promise<{ ok: true; value: string | null } | Failure> {
  const result = await run(
    context,
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    store,
  );
  if (result.code !== 0) return { ok: true, value: null };
  const value = result.stdout.toString("utf8").trim();
  return { ok: true, value: value === "" ? null : value };
}

type TreeEntry = {
  path: string;
  mode: string;
  type: string;
  oid: string;
  size: number;
};

type TreeListing = { ok: true; entries: TreeEntry[] } | Failure;

async function listTree(
  context: TransportContext,
  operation: "readTree",
  store: string,
  tip: string,
): Promise<TreeListing> {
  const result = await run(
    context,
    ["ls-tree", "-r", "-z", "-l", "--full-tree", tip],
    store,
  );
  if (result.code !== 0) return fail(gitErrorOf(operation, result));
  const entries: TreeEntry[] = [];
  const text = result.stdout.toString("utf8");
  for (const chunk of text.split("\0")) {
    if (chunk === "") continue;
    const tab = chunk.indexOf("\t");
    if (tab <= 0) return fail(ioError(operation, "unparsable-ls-tree"));
    const meta = chunk.slice(0, tab).split(/\s+/);
    const path = chunk.slice(tab + 1);
    const mode = meta[0];
    const type = meta[1];
    const oid = meta[2];
    const size = meta[3];
    if (
      mode === undefined ||
      type === undefined ||
      oid === undefined ||
      size === undefined
    )
      return fail(ioError(operation, "unparsable-ls-tree"));
    // blob 以外（submodule の gitlink 等）はサイズが "-" になる。サイズ 0 として
    // 読み、type/mode の検査で拒否する。
    const sizeValue = size === "-" ? 0 : Number(size);
    if (!Number.isSafeInteger(sizeValue) || sizeValue < 0)
      return fail(ioError(operation, "unparsable-ls-tree"));
    entries.push({ path, mode, type, oid, size: sizeValue });
  }
  return { ok: true, entries };
}

async function readBlobs(
  context: TransportContext,
  store: string,
  entries: readonly TreeEntry[],
): Promise<{ ok: true; blobs: Buffer[] } | Failure> {
  if (entries.length === 0) return { ok: true, blobs: [] };
  const input = `${entries.map((entry) => entry.oid).join("\n")}\n`;
  const result = await run(context, ["cat-file", "--batch"], store, { input });
  if (result.code !== 0) return fail(gitErrorOf("readTree", result));
  const output = result.stdout;
  const blobs: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const headerEnd = output.indexOf(0x0a, offset);
    if (headerEnd < 0) return fail(ioError("readTree", "truncated-batch"));
    const header = output.subarray(offset, headerEnd).toString("utf8");
    const parts = header.split(" ");
    if (parts[1] !== "blob" || parts[2] !== String(entry.size))
      return fail(ioError("readTree", "batch-mismatch"));
    const start = headerEnd + 1;
    const end = start + entry.size;
    if (end > output.length)
      return fail(ioError("readTree", "truncated-batch"));
    blobs.push(output.subarray(start, end));
    offset = end + 1;
  }
  return { ok: true, blobs };
}

type PendingFile = { path: string; mode: "100644" | "100755"; oid: string };

type TreeNode = {
  files: Map<string, { mode: string; oid: string }>;
  dirs: Map<string, TreeNode>;
};

function emptyNode(): TreeNode {
  return { files: new Map(), dirs: new Map() };
}

function insertFile(root: TreeNode, file: PendingFile): void {
  const segments = file.path.split("/");
  let node = root;
  for (const segment of segments.slice(0, -1)) {
    const existing = node.dirs.get(segment);
    if (existing === undefined) {
      const created = emptyNode();
      node.dirs.set(segment, created);
      node = created;
    } else {
      node = existing;
    }
  }
  const name = segments[segments.length - 1] ?? "";
  node.files.set(name, { mode: file.mode, oid: file.oid });
}

async function writeTreeNode(
  context: TransportContext,
  store: string,
  node: TreeNode,
): Promise<{ ok: true; oid: string } | Failure> {
  const lines: string[] = [];
  for (const name of [...node.dirs.keys()].sort()) {
    const child = node.dirs.get(name);
    if (child === undefined) continue;
    const written = await writeTreeNode(context, store, child);
    if (!written.ok) return written;
    lines.push(`040000 tree ${written.oid}\t${name}\0`);
  }
  for (const name of [...node.files.keys()].sort()) {
    const file = node.files.get(name);
    if (file === undefined) continue;
    lines.push(`${file.mode} blob ${file.oid}\t${name}\0`);
  }
  const result = await run(context, ["mktree", "-z"], store, {
    input: lines.join(""),
  });
  if (result.code !== 0) return fail(gitErrorOf("publishTree", result));
  const oid = result.stdout.toString("utf8").trim();
  if (!SOURCE_COMMIT_PATTERN.test(oid))
    return fail(ioError("publishTree", "unparsable-mktree"));
  return { ok: true, oid };
}

function messageProblem(message: string): string | null {
  if (message.trim() === "") return "empty-message";
  if (message.includes("\0")) return "nul-in-message";
  if (Buffer.byteLength(message, "utf8") > 4096) return "message-too-long";
  return null;
}

/**
 * remote tip の object だけを前提に、blob → tree → commit を組み立てる。
 * 未送信のローカル commit 履歴は参照しない（対象外の本文を持ち込まない）。
 */
async function writeLocalCommit(
  context: TransportContext,
  store: string,
  request: PublishTreeRequest,
): Promise<{ ok: true; value: { commit: string } } | Failure> {
  const tmp = join(store, "collection-tmp", randomBytes(8).toString("hex"));
  try {
    await mkdir(tmp, { recursive: true, mode: 0o700 });
    const files = request.records.map((record, index) => ({
      path: join(tmp, `${index}.blob`),
      record,
    }));
    for (const file of files)
      await writeFile(file.path, file.record.bytes, { mode: 0o600 });
    const hashed = await run(
      context,
      [
        "hash-object",
        "-w",
        "--no-filters",
        "--",
        ...files.map((file) => file.path),
      ],
      store,
    );
    if (hashed.code !== 0) return fail(gitErrorOf("publishTree", hashed));
    const oids = hashed.stdout
      .toString("utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    if (oids.length !== files.length)
      return fail(ioError("publishTree", "hash-object-count"));

    const root = emptyNode();
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      const oid = oids[index];
      if (file === undefined) continue;
      if (oid === undefined || !SOURCE_COMMIT_PATTERN.test(oid))
        return fail(ioError("publishTree", "unparsable-hash-object"));
      insertFile(root, { path: file.record.path, mode: file.record.mode, oid });
    }
    const tree = await writeTreeNode(context, store, root);
    if (!tree.ok) return tree;

    // author/committer は設定から読まず、明示の identity と取得時刻を使う。
    const stamp = context.now().toISOString();
    const commit = await run(
      context,
      [
        "commit-tree",
        tree.oid,
        ...(request.expectedTip === null ? [] : ["-p", request.expectedTip]),
        "-F",
        "-",
      ],
      store,
      {
        input: `${request.message}\n`,
        env: {
          GIT_AUTHOR_NAME: context.identity.name,
          GIT_AUTHOR_EMAIL: context.identity.email,
          GIT_AUTHOR_DATE: stamp,
          GIT_COMMITTER_NAME: context.identity.name,
          GIT_COMMITTER_EMAIL: context.identity.email,
          GIT_COMMITTER_DATE: stamp,
        },
      },
    );
    if (commit.code !== 0) return fail(gitErrorOf("publishTree", commit));
    const oid = commit.stdout.toString("utf8").trim();
    if (!SOURCE_COMMIT_PATTERN.test(oid))
      return fail(ioError("publishTree", "unparsable-commit-tree"));
    return { ok: true, value: { commit: oid } };
  } catch {
    return fail(ioError("publishTree", "local-object-write"));
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 実装本体。readRef/readTree/publishTree だけを公開し、それ以外の下位処理は
 * 内部に閉じる（呼出側が plumbing を直接叩かない）。
 */
export function createGitTransport(
  options: GitTransportOptions,
): CollectionGitTransport {
  const context = contextOf(options);

  const readRef = async (
    request: ReadRefRequest,
  ): Promise<GitTransportOutcome<ReadRefResult>> => {
    if (!DESTINATION_ID_PATTERN.test(request.destinationId))
      return fail(ioError("readRef", "invalid-destination-id"));
    const refIssue = refProblem(request.ref);
    if (refIssue !== null) return fail(ioError("readRef", refIssue));
    const access = await remoteAccess(
      context,
      "readRef",
      request.destinationId,
    );
    if (!access.ok) return access;
    const scoped = withCredential(context, access.credential);
    const store = await ensureStore(scoped, "readRef", request.destinationId);
    if (!store.ok) return store;
    const tip = await remoteTip(
      scoped,
      "readRef",
      access.url,
      request.ref,
      store.dir,
    );
    if (!tip.ok) return tip;
    return { ok: true, value: { ref: request.ref, tip: tip.tip } };
  };

  const listInboxes = async (
    request: ListInboxesRequest,
  ): Promise<GitTransportOutcome<ListInboxesResult>> => {
    if (!DESTINATION_ID_PATTERN.test(request.destinationId))
      return fail(ioError("listInboxes", "invalid-destination-id"));
    const access = await remoteAccess(
      context,
      "listInboxes",
      request.destinationId,
    );
    if (!access.ok) return access;
    const scoped = withCredential(context, access.credential);
    const store = await ensureStore(
      scoped,
      "listInboxes",
      request.destinationId,
    );
    if (!store.ok) return store;
    const result = await run(
      scoped,
      [
        "ls-remote",
        "--heads",
        access.url,
        `refs/heads/${LEARNINGS_INBOX_BRANCH_PREFIX}*`,
      ],
      store.dir,
      { maxBuffer: MAX_INBOX_LIST_BYTES },
    );
    if (result.code === null && result.stderr.includes("output-too-large"))
      return fail(ioError("listInboxes", "inbox-list-too-large"));
    if (result.code !== 0) return fail(gitErrorOf("listInboxes", result));
    const listing = parseInboxListing(result.stdout);
    if (!listing.ok) return fail(ioError("listInboxes", listing.reason));
    return { ok: true, value: listing.value };
  };

  const readTree = async (
    request: ReadTreeRequest,
  ): Promise<GitTransportOutcome<ReadTreeResult>> => {
    if (!DESTINATION_ID_PATTERN.test(request.destinationId))
      return fail(ioError("readTree", "invalid-destination-id"));
    const refIssue = refProblem(request.ref);
    if (refIssue !== null) return fail(ioError("readTree", refIssue));
    if (!SOURCE_COMMIT_PATTERN.test(request.tip))
      return fail(ioError("readTree", "invalid-tip"));
    if (!Number.isSafeInteger(request.maxBytes) || request.maxBytes <= 0)
      return fail(ioError("readTree", "invalid-max-bytes"));
    const access = await remoteAccess(
      context,
      "readTree",
      request.destinationId,
    );
    if (!access.ok) return access;
    const scoped = withCredential(context, access.credential);
    const url = access.url;
    const store = await ensureStore(scoped, "readTree", request.destinationId);
    if (!store.ok) return store;

    const current = await remoteTip(
      scoped,
      "readTree",
      url,
      request.ref,
      store.dir,
    );
    if (!current.ok) return current;
    if (current.tip === null)
      return fail({ kind: "missing-ref", ref: request.ref });
    if (current.tip !== request.tip)
      return fail({
        kind: "conflict",
        ref: request.ref,
        expectedTip: request.tip,
        actualTip: current.tip,
      });

    const fetched = await fetchRef(
      scoped,
      "readTree",
      store.dir,
      url,
      request.ref,
    );
    if (!fetched.ok) return fetched;
    if (fetched.tip === null)
      return fail({ kind: "missing-ref", ref: request.ref });
    if (fetched.tip !== request.tip)
      return fail({
        kind: "conflict",
        ref: request.ref,
        expectedTip: request.tip,
        actualTip: fetched.tip,
      });

    const listing = await listTree(scoped, "readTree", store.dir, request.tip);
    if (!listing.ok) return listing;

    const records: RemoteTreeRecord[] = [];
    const accepted: TreeEntry[] = [];
    let bytes = 0;
    for (const entry of listing.entries) {
      const pathIssue = pathProblem(entry.path);
      if (pathIssue !== null)
        return fail({
          kind: "invalid-tree",
          path: entry.path,
          reason: pathIssue,
        });
      if (entry.type !== "blob")
        return fail({
          kind: "invalid-tree",
          path: entry.path,
          reason: `type-${entry.type}`,
        });
      if (entry.mode !== "100644" && entry.mode !== "100755")
        return fail({
          kind: "invalid-tree",
          path: entry.path,
          reason: `mode-${entry.mode}`,
        });
      bytes += entry.size;
      if (bytes > request.maxBytes)
        return fail({
          kind: "capacity-exceeded",
          limit: request.maxBytes,
          actual: bytes,
        });
      accepted.push(entry);
    }

    const blobs = await readBlobs(scoped, store.dir, accepted);
    if (!blobs.ok) return blobs;
    accepted.forEach((entry, index) => {
      const bytesOf = blobs.blobs[index] ?? Buffer.alloc(0);
      records.push({
        path: entry.path,
        mode: entry.mode === "100755" ? "100755" : "100644",
        bytes: new Uint8Array(bytesOf),
      });
    });
    return { ok: true, value: { ref: request.ref, tip: request.tip, records } };
  };

  const publishTree = async (
    request: PublishTreeRequest,
  ): Promise<GitTransportOutcome<PublishTreeResult>> => {
    if (!DESTINATION_ID_PATTERN.test(request.destinationId))
      return fail(ioError("publishTree", "invalid-destination-id"));
    const refIssue = refProblem(request.ref);
    if (refIssue !== null) return fail(ioError("publishTree", refIssue));
    if (
      request.expectedTip !== null &&
      !SOURCE_COMMIT_PATTERN.test(request.expectedTip)
    )
      return fail(ioError("publishTree", "invalid-expected-tip"));
    const messageIssue = messageProblem(request.message);
    if (messageIssue !== null)
      return fail(ioError("publishTree", messageIssue));
    for (const record of request.records) {
      const issue = recordProblem(record);
      if (issue !== null)
        return fail({ kind: "invalid-tree", path: record.path, reason: issue });
    }
    const duplicate = duplicatePathProblem(request.records);
    if (duplicate !== null)
      return fail({
        kind: "invalid-tree",
        path: duplicate,
        reason: "duplicate",
      });
    const bytes = totalBytes(request.records);
    if (bytes > CATALOG_MAX_BYTES)
      return fail({
        kind: "capacity-exceeded",
        limit: CATALOG_MAX_BYTES,
        actual: bytes,
      });

    const access = await remoteAccess(
      context,
      "publishTree",
      request.destinationId,
    );
    if (!access.ok) return access;
    const scoped = withCredential(context, access.credential);
    const url = access.url;
    const store = await ensureStore(
      scoped,
      "publishTree",
      request.destinationId,
    );
    if (!store.ok) return store;

    // 公開の前提 tip を先に確認し、違えば何も書かない。
    const current = await remoteTip(
      scoped,
      "publishTree",
      url,
      request.ref,
      store.dir,
    );
    if (!current.ok) return current;
    if (current.tip !== request.expectedTip)
      return fail({
        kind: "conflict",
        ref: request.ref,
        expectedTip: request.expectedTip,
        actualTip: current.tip ?? "",
      });

    // parent を作るには remote tip の object が要る。未送信のローカル履歴は使わず、
    // remote tip の object だけを取り込んで tree を組み直す。
    if (request.expectedTip !== null) {
      const fetched = await fetchRef(
        scoped,
        "publishTree",
        store.dir,
        url,
        request.ref,
      );
      if (!fetched.ok) return fetched;
      if (fetched.tip !== request.expectedTip)
        return fail({
          kind: "conflict",
          ref: request.ref,
          expectedTip: request.expectedTip,
          actualTip: fetched.tip ?? "",
        });
    }

    const local = await writeLocalCommit(scoped, store.dir, request);
    if (!local.ok) return local;
    const commitOid = local.value.commit;
    // push は credential を伴い得るので、直前にもう一度だけ local config を確認する。
    if ((await storeConfigIssue(store.dir)) !== null)
      return fail(ioError("publishTree", "unsafe-local-config"));

    const pushed = await run(
      scoped,
      [
        "push",
        "--porcelain",
        "--no-verify",
        "--no-follow-tags",
        // 直前に確認した tip を lease にして CAS で公開する。生成 commit は
        // expectedTip の直子なので、成功しても履歴を書き換えない。
        `--force-with-lease=refs/heads/${request.ref}:${request.expectedTip ?? ""}`,
        url,
        `${commitOid}:refs/heads/${request.ref}`,
      ],
      store.dir,
    );
    // 応答を失った場合に備え、push の成否ではなく remote の tip で確定する。
    const confirmed = await remoteTip(
      scoped,
      "publishTree",
      url,
      request.ref,
      store.dir,
    );
    if (!confirmed.ok) return confirmed;
    if (confirmed.tip === commitOid)
      return { ok: true, value: { ref: request.ref, tip: commitOid } };
    if (pushed.spawnError === "ENOENT")
      return fail(ioError("publishTree", "git-missing"));
    if (AUTH_FAILURE_PATTERN.test(pushed.stderr)) return fail({ kind: "auth" });
    if (confirmed.tip !== request.expectedTip)
      return fail({
        kind: "conflict",
        ref: request.ref,
        expectedTip: request.expectedTip,
        actualTip: confirmed.tip ?? "",
      });
    return fail({
      kind: "not-fast-forward",
      ref: request.ref,
      baseTip: request.expectedTip ?? commitOid,
      newTip: commitOid,
    });
  };

  return { readRef, listInboxes, readTree, publishTree };
}
