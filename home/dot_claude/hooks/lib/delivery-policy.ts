/**
 * Shared by the delivery-policy CLI, its recording hook and the guard: the
 * ledger of how far an agent may take finished work per repo, the question
 * that records an answer, and the pure decision whether a PR may be merged.
 *
 * Imports only node builtins on purpose. Everything this module imports is
 * code the merge decision runs on, so each import widens PROTECTED_PATHS (a PR
 * touching one of those files is never merged by the wrapper itself).
 */

import { execFile, execFileSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  fsyncSync,
  writeSync,
  type Stats,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

export type Scope =
  | "commit"
  | "push"
  | "pr"
  | "merge"
  | "merge-checks-optional"
  | "direct"
  | "local";
export const SCOPES: readonly Scope[] = [
  "commit",
  "push",
  "pr",
  "merge",
  "merge-checks-optional",
  "direct",
  "local",
];

export function isScope(value: unknown): value is Scope {
  return (
    typeof value === "string" && (SCOPES as readonly string[]).includes(value)
  );
}

// --- locations -------------------------------------------------------------

/** Relative to the passwd home. Never derived from an env var an agent can set. */
export const LEDGER_DIR_RELATIVE = ".claude/state/delivery-policy";

export function ledgerDir(home: string): string {
  return join(home, LEDGER_DIR_RELATIVE);
}

export function ledgerPath(home: string): string {
  return join(ledgerDir(home), "ledger.jsonl");
}

export function waitsPath(home: string): string {
  return join(ledgerDir(home), "waits.json");
}

const LEDGER_DIRECTORY_PARTS = [".claude", "state", "delivery-policy"];
const MAX_LEDGER_BYTES = 16 * 1024 * 1024;
const MAX_LOCK_BYTES = 1024;
const activeLedgerLocks = new WeakMap<object, string>();

export interface LedgerWriteLock {
  readonly home: string;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function maybeLstat(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw new Error(
      `could not inspect delivery-policy state: ${String(error)}`,
      {
        cause: error,
      },
    );
  }
}

function assertOwnedDirectory(
  path: string,
  label: string,
  privateDirectory = false,
): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error(`${label} is not a regular directory`);
  if (process.getuid && stat.uid !== process.getuid())
    throw new Error(`${label} is not owned by the current user`);
  if (privateDirectory && (stat.mode & 0o022) !== 0)
    throw new Error(`${label} is writable by another user`);
}

function assertOwnedRegularFile(
  stat: Stats,
  label: string,
  maxBytes: number,
): void {
  if (stat.isSymbolicLink() || !stat.isFile())
    throw new Error(`${label} is not a regular file`);
  if (process.getuid && stat.uid !== process.getuid())
    throw new Error(`${label} is not owned by the current user`);
  if (stat.nlink !== 1) throw new Error(`${label} has unexpected hard links`);
  if ((stat.mode & 0o022) !== 0)
    throw new Error(`${label} is writable by another user`);
  if (stat.size > maxBytes) throw new Error(`${label} exceeds its size limit`);
}

function normalizedHome(home: string): string {
  if (!isAbsolute(home) || resolve(home) !== home)
    throw new Error("delivery-policy home must be a normalized absolute path");
  return home;
}

/** Validate the fixed state path and create only its known directory components. */
function ensureLedgerDirectory(home: string, create: boolean): boolean {
  normalizedHome(home);
  const homeStat = maybeLstat(home);
  if (homeStat === null) {
    if (create) throw new Error("delivery-policy home does not exist");
    return false;
  }
  assertOwnedDirectory(home, "delivery-policy home");
  let current = home;
  for (const [index, part] of LEDGER_DIRECTORY_PARTS.entries()) {
    current = join(current, part);
    const stat = maybeLstat(current);
    if (stat === null) {
      if (!create) return false;
      mkdirSync(current, { mode: 0o700 });
    }
    assertOwnedDirectory(
      current,
      "delivery-policy state directory",
      index === LEDGER_DIRECTORY_PARTS.length - 1,
    );
  }
  return true;
}

function writeAll(fd: number, bytes: Buffer): void {
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset);
    if (written <= 0) throw new Error("delivery-policy write made no progress");
    offset += written;
  }
}

function releaseLedgerLock(path: string, fd: number, identity: Stats): void {
  closeSync(fd);
  const current = maybeLstat(path);
  if (
    current === null ||
    current.isSymbolicLink() ||
    current.dev !== identity.dev ||
    current.ino !== identity.ino
  )
    throw new Error("delivery-policy writer lock changed while held");
  unlinkSync(path);
}

/**
 * Serialize all ledger and Codex request writes. A lock left by a crashed
 * process is never stolen: verify that no writer is active, then remove it
 * manually before retrying.
 */
export function withLedgerWriteLock<T>(
  home: string,
  action: (lock: LedgerWriteLock) => T,
): T {
  const fixedHome = normalizedHome(home);
  ensureLedgerDirectory(fixedHome, true);
  const path = join(ledgerDir(fixedHome), ".write-lock");
  let fd: number;
  try {
    fd = openSync(
      path,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (errorCode(error) === "EEXIST") {
      const current = maybeLstat(path);
      if (current !== null)
        assertOwnedRegularFile(
          current,
          "delivery-policy writer lock",
          MAX_LOCK_BYTES,
        );
      throw new Error(
        "delivery-policy writer lock exists; verify no writer is active and remove a stale lock manually before retrying",
      );
    }
    throw new Error(
      `could not create delivery-policy writer lock: ${String(error)}`,
      {
        cause: error,
      },
    );
  }
  let identity: Stats | null = null;
  try {
    identity = fstatSync(fd);
    assertOwnedRegularFile(
      identity,
      "delivery-policy writer lock",
      MAX_LOCK_BYTES,
    );
    writeAll(
      fd,
      Buffer.from(`${process.pid} ${new Date().toISOString()}\n`, "utf8"),
    );
    fsyncSync(fd);
  } catch (error) {
    let cleanupError: unknown;
    try {
      closeSync(fd);
      const created = maybeLstat(path);
      if (
        identity &&
        created &&
        !created.isSymbolicLink() &&
        created.dev === identity.dev &&
        created.ino === identity.ino
      )
        unlinkSync(path);
    } catch (failure) {
      cleanupError = failure;
    }
    if (cleanupError !== undefined)
      throw new AggregateError(
        [error, cleanupError],
        "delivery-policy writer lock initialization and cleanup failed",
      );
    throw new Error(
      `could not initialize delivery-policy writer lock: ${String(error)}`,
      {
        cause: error,
      },
    );
  }

  const lock: LedgerWriteLock = Object.freeze({ home: fixedHome });
  activeLedgerLocks.set(lock, fixedHome);
  let result!: T;
  let actionFailed = false;
  let actionError: unknown;
  try {
    result = action(lock);
  } catch (error) {
    actionFailed = true;
    actionError = error;
  }
  activeLedgerLocks.delete(lock);
  try {
    releaseLedgerLock(path, fd, identity);
  } catch (releaseError) {
    if (actionFailed)
      throw new AggregateError(
        [actionError, releaseError],
        "delivery-policy action failed and its writer lock could not be released",
      );
    throw new Error(
      `could not release delivery-policy writer lock: ${String(releaseError)}`,
      {
        cause: releaseError,
      },
    );
  }
  if (actionFailed)
    throw new Error(
      `delivery-policy locked action failed: ${String(actionError)}`,
      {
        cause: actionError,
      },
    );
  return result;
}

// --- passwd home -----------------------------------------------------------

function runTool(file: string, args: string[]): string | null {
  try {
    return execFileSync(file, args, {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
      env: { PATH: "/usr/bin:/bin" },
    });
  } catch {
    return null;
  }
}

/**
 * The home directory of the current uid from the passwd database, or null.
 * bun's os.userInfo() and os.homedir() both return $HOME, so neither can be
 * used where an agent-set HOME must not move a path. There is deliberately no
 * fallback to them: a caller that gets null refuses to proceed.
 */
export function passwdHome(
  run: (file: string, args: string[]) => string | null = runTool,
): string | null {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  let home: string | null = null;
  if (process.platform === "darwin") {
    const found = run("/usr/bin/dscl", [
      ".",
      "-search",
      "/Users",
      "UniqueID",
      String(uid),
    ]);
    const user = found?.trim().split(/\s+/)[0];
    if (user && /^[A-Za-z0-9._-]+$/.test(user)) {
      const read = run("/usr/bin/dscl", [
        ".",
        "-read",
        `/Users/${user}`,
        "NFSHomeDirectory",
      ]);
      home = read?.replace(/^NFSHomeDirectory:\s*/, "").trim() ?? null;
    }
  } else {
    const entry =
      run("/usr/bin/getent", ["passwd", String(uid)]) ??
      run("/bin/getent", ["passwd", String(uid)]);
    home = entry?.trim().split("\n")[0]?.split(":")[5] ?? null;
  }
  return home !== null && home.startsWith("/") && home.length > 1 ? home : null;
}

// --- ledger ----------------------------------------------------------------

export interface LedgerRecord {
  v: 1;
  repo: string;
  scope: Scope;
  at: string;
}

export interface InvalidLine {
  /** Physical line of the file (1-based, blank lines counted). */
  line: number;
  reason: "json" | "version" | "shape";
}

export interface Ledger {
  /** Last valid record per repo, by append order only. */
  latest: Map<string, LedgerRecord>;
  invalid: InvalidLine[];
  /** Set when the file exists but cannot be read; treated like an invalid line. */
  readError?: string;
}

/** Append while a caller already holds the shared delivery-policy write lock. */
export function appendLedgerUnderLock(
  home: string,
  record: { repo: string; scope: Scope; at: string },
  lock: LedgerWriteLock,
): void {
  const fixedHome = normalizedHome(home);
  if (activeLedgerLocks.get(lock) !== fixedHome || lock.home !== fixedHome)
    throw new Error("delivery-policy ledger write requires its active lock");
  ensureLedgerDirectory(fixedHome, true);
  if (!record.repo || !isScope(record.scope) || typeof record.at !== "string")
    throw new Error("invalid delivery-policy ledger record");

  const fd = openSync(
    ledgerPath(fixedHome),
    fsConstants.O_WRONLY |
      fsConstants.O_APPEND |
      fsConstants.O_CREAT |
      fsConstants.O_NOFOLLOW |
      fsConstants.O_NONBLOCK,
    0o600,
  );
  try {
    assertOwnedRegularFile(
      fstatSync(fd),
      "delivery-policy ledger",
      MAX_LEDGER_BYTES,
    );
    writeAll(
      fd,
      Buffer.from(`\n${JSON.stringify({ v: 1, ...record })}`, "utf8"),
    );
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Append with O_APPEND and the newline first, so a crash cannot extend a
 * truncated tail into another record. Claude and Codex writers share a lock.
 */
export function appendLedger(
  home: string,
  record: { repo: string; scope: Scope; at: string },
): void {
  withLedgerWriteLock(home, (lock) =>
    appendLedgerUnderLock(home, record, lock),
  );
}

function classifyLine(line: string): LedgerRecord | InvalidLine["reason"] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return "json";
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "shape";
  }
  const o = parsed as Record<string, unknown>;
  if (o.v !== 1) return "version";
  if (
    typeof o.repo !== "string" ||
    o.repo === "" ||
    !isScope(o.scope) ||
    typeof o.at !== "string"
  ) {
    return "shape";
  }
  return { v: 1, repo: o.repo, scope: o.scope, at: o.at };
}

/**
 * Order is the only thing trusted: `at` is for display, so a clock that
 * jumped never invalidates a line. A line that is not understood is reported,
 * never skipped silently: skipping could resurrect an older `merge` that the
 * unreadable line had narrowed.
 */
export function parseLedger(text: string): Ledger {
  const latest = new Map<string, LedgerRecord>();
  const invalid: InvalidLine[] = [];
  text.split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    const result = classifyLine(line);
    if (typeof result === "string") {
      invalid.push({ line: index + 1, reason: result });
      return;
    }
    latest.set(result.repo, result);
  });
  return { latest, invalid };
}

/** Read a bounded snapshot without following symlinks or accepting hard links. */
export function readLedgerSnapshot(home: string): Buffer {
  const fixedHome = normalizedHome(home);
  if (!ensureLedgerDirectory(fixedHome, false)) return Buffer.alloc(0);
  const path = ledgerPath(fixedHome);
  const before = maybeLstat(path);
  if (before === null) return Buffer.alloc(0);
  assertOwnedRegularFile(before, "delivery-policy ledger", MAX_LEDGER_BYTES);
  const fd = openSync(
    path,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    assertOwnedRegularFile(stat, "delivery-policy ledger", MAX_LEDGER_BYTES);
    if (stat.dev !== before.dev || stat.ino !== before.ino)
      throw new Error("delivery-policy ledger changed while opening");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0)
        throw new Error("delivery-policy ledger changed while reading");
      offset += count;
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function readLedger(home: string): Ledger {
  try {
    return parseLedger(readLedgerSnapshot(home).toString("utf8"));
  } catch (error) {
    return {
      latest: new Map(),
      invalid: [],
      readError: errorCode(error) ?? String(error),
    };
  }
}

// --- question --------------------------------------------------------------

export const DELIVERY_POLICY_QUESTION_PREFIX = "Delivery policy の記録";
const DELIVERY_POLICY_HEADER = "Delivery";
const DELIVERY_POLICY_METHOD_HEADER = "Merge 方法";
const MERGE_WARNING =
  "merge を選ぶと、この repo では agent が自分の PR を、確認なしで default branch に merge する";
const NO_CHECK_NOTE =
  "方法が via-pr のとき、必須の check がない repo では merge せず人間に戻す";

/** The reach question's answers; `merge` is refined by the method question. */
export const REACH_LABELS = ["commit", "push", "pr", "merge"] as const;
export type ReachLabel = (typeof REACH_LABELS)[number];
/** The method question's answers; they matter only when the reach is `merge`. */
export const METHOD_LABELS = [
  "via-pr",
  "via-pr-checks-optional",
  "no-pr",
  "local",
] as const;
export type MethodLabel = (typeof METHOD_LABELS)[number];

export interface DeliveryPolicyQuestion {
  question: string;
  header: string;
  multiSelect: false;
  options: Array<{ label: string; description: string }>;
}

const REACH_DESCRIPTIONS: Record<ReachLabel, string> = {
  commit: "commit まで。push も PR も作らない",
  push: "作業ブランチを push して止まる。PR は作らない",
  pr: "PR を作るところまで。merge は人間",
  merge: "merge まで進める。方法は次の質問で選ぶ",
};

/** Also the description of the `merge-checks-optional` scope in Codex. */
export const CHECKS_OPTIONAL_DESCRIPTION =
  "必須 check がなくても、PR を作って agent が merge する。付いている check が失敗していれば止まる。CI のない repo や CI が起動しなかった PR では、何も検査せずに merge する。CI の成功を必ず確かめたい repo では、必須 check を設定して必須 check を待つ方（via-pr）を選ぶ";

const METHOD_DESCRIPTIONS: Record<MethodLabel, string> = {
  "via-pr":
    "PR を作り、CI が通ったら agent が merge する。到達点が merge のときだけ効く",
  "via-pr-checks-optional": `${CHECKS_OPTIONAL_DESCRIPTION}。到達点が merge のときだけ効く`,
  "no-pr":
    "PR を作らず default branch へ直接 push する（direct）。merge 前に CI で確認できない。PR や必須 check のルールがある branch では停止して人間に戻す。到達点が merge の場合のみ有効",
  local:
    "push も PR もせず、作業をローカルの統合先へ fast-forward して止まる。push は人が後で行う。到達点が merge のときだけ効く",
};

const MERGE_DESCRIPTION_ORG_EXCLUDED =
  "この org では PR の merge と direct は使えない（deliveryPolicyOrgs に無い）。次の質問で local だけ選べる";

/**
 * Whether a recorded scope changes the default branch on GitHub (the two merge
 * scopes and `direct`): those are offered only where `mergeAllowedFor` holds.
 */
export function scopeNeedsMergeAllowed(scope: Scope): boolean {
  return scopeMergesPr(scope) || scope === "direct";
}

/** The scopes under which `delivery-policy merge` may merge a PR. */
function scopeMergesPr(scope: Scope | undefined): boolean {
  return scope === "merge" || scope === "merge-checks-optional";
}

/**
 * The two questions depend on the repo, the remote URL and whether the repo's
 * owner allows merges (deliveryPolicyOrgs) alone, so a hook can rebuild them.
 */
export function buildDeliveryPolicyQuestion(
  repo: string,
  remoteUrl: string,
  mergeAllowed = true,
): DeliveryPolicyQuestion[] {
  // A repo of an org not in deliveryPolicyOrgs: `merge` stays as the way to
  // `local`, and the method question offers nothing that pushes.
  const reachDescriptions: Record<ReachLabel, string> = mergeAllowed
    ? REACH_DESCRIPTIONS
    : { ...REACH_DESCRIPTIONS, merge: MERGE_DESCRIPTION_ORG_EXCLUDED };
  const methods: readonly MethodLabel[] = mergeAllowed
    ? METHOD_LABELS
    : ["local"];
  return [
    {
      question: `${DELIVERY_POLICY_QUESTION_PREFIX}: ${repo}（${remoteUrl}）で、作業をどこまで進めるか。${MERGE_WARNING}。${NO_CHECK_NOTE}。`,
      header: DELIVERY_POLICY_HEADER,
      multiSelect: false,
      options: REACH_LABELS.map((label) => ({
        label,
        description: reachDescriptions[label],
      })),
    },
    {
      question: `${DELIVERY_POLICY_QUESTION_PREFIX}（merge の方法）: ${repo} で merge まで進めるとき、PR を経由するか。上の質問で merge 以外を選んだ場合、この答えは使われない。`,
      header: DELIVERY_POLICY_METHOD_HEADER,
      multiSelect: false,
      options: methods.map((label) => ({
        label,
        description: METHOD_DESCRIPTIONS[label],
      })),
    },
  ];
}

/**
 * The single scope two answers stand for, or null when either is not a label
 * of its own question. The method refines only the reach `merge`; it does not
 * widen any other reach.
 */
export function scopeFromAnswers(
  reach: unknown,
  method: unknown,
): Scope | null {
  if (
    typeof reach !== "string" ||
    typeof method !== "string" ||
    !(REACH_LABELS as readonly string[]).includes(reach) ||
    !(METHOD_LABELS as readonly string[]).includes(method)
  ) {
    return null;
  }
  if (reach === "merge" && method === "via-pr-checks-optional") {
    return "merge-checks-optional";
  }
  if (reach === "merge" && method === "no-pr") return "direct";
  if (reach === "merge" && method === "local") return "local";
  return reach as Scope;
}

/**
 * Loose on purpose: a false positive in the guard only refuses a question a
 * model should not have written by hand. Total: any input yields a boolean.
 */
export function isDeliveryPolicyQuestion(questions: unknown): boolean {
  try {
    if (!Array.isArray(questions)) return false;
    return questions.some((q: unknown) => {
      if (typeof q !== "object" || q === null) return false;
      const text = (q as { question?: unknown }).question;
      return (
        typeof text === "string" &&
        text.startsWith(DELIVERY_POLICY_QUESTION_PREFIX)
      );
    });
  } catch {
    return false;
  }
}

// --- gh --------------------------------------------------------------------

export interface GhResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface GhOptions {
  /** Per-call limit in ms; defaults to 30 s. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Extra environment for this call only (the merge's GH_AUTH_CALLER). */
  env?: Readonly<Record<string, string>>;
}

export type Gh = (args: string[], options?: GhOptions) => Promise<GhResult>;

/** gh bound to a working directory; the repo gh resolves comes from that directory's git config. */
// The gh wrapper (gh-auth) by absolute path where it is deployed (Linux), so a
// hook child with a PATH from before mise put the wrapper first still gets the
// token picked for the target. Elsewhere the wrapper is not deployed and gh
// is looked up on PATH as before.
// The home comes from the passwd database (not HOME, which an agent can set).
export function ghCommand(home: string | null = passwdHome()): string {
  if (home === null) return "gh";
  const wrapper = join(home, ".local", "share", "gh-auth", "bin", "gh");
  return existsSync(wrapper) ? wrapper : "gh";
}

export function createGh(cwd: string, home: string | null = passwdHome()): Gh {
  const gh = ghCommand(home);
  return (args, options) =>
    new Promise((resolvePromise) => {
      execFile(
        gh,
        args,
        {
          cwd,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          // execFile throws ERR_OUT_OF_RANGE for a non-integer timeout.
          timeout: Math.max(1, Math.floor(options?.timeoutMs ?? 30_000)),
          signal: options?.signal,
          env: {
            ...process.env,
            GH_PROMPT_DISABLED: "1",
            GH_NO_UPDATE_NOTIFIER: "1",
            NO_COLOR: "1",
            ...options?.env,
          },
        },
        (error, stdout, stderr) => {
          const code = (error as { code?: unknown } | null)?.code;
          resolvePromise({
            status: error === null ? 0 : typeof code === "number" ? code : null,
            stdout,
            stderr,
            ...(error !== null && error.killed && !options?.signal?.aborted
              ? { timedOut: true }
              : {}),
          });
        },
      );
    });
}

// --- orgs whose repos may be merged or landed -------------------------------

/**
 * The orgs the user declared in gh-auth's orgs.json under `deliveryPolicyOrgs`
 * whose repos `merge` and `land` may integrate. Only names also in `orgs`
 * count: gh-auth gives the org token (and honours delivery-policy's marks)
 * only to those. Read here rather than imported from gh-auth: this module
 * imports only node builtins. Any problem leaves `orgs` empty (closed).
 */
export interface DeliveryPolicyOrgs {
  orgs: readonly string[];
  /** Why a declared name does not count; shown in the 30 reason. */
  notes: readonly string[];
}

export const NO_DELIVERY_POLICY_ORGS: DeliveryPolicyOrgs = {
  orgs: [],
  notes: [],
};

/** Relative to the passwd home; the user edits it, never an agent. */
export const GH_AUTH_ORGS_RELATIVE = ".config/gh-auth/orgs.json";

function isOrgNameList(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((name) => typeof name === "string" && name.length > 0)
  );
}

export function parseDeliveryPolicyOrgs(
  text: string,
  file: string,
): DeliveryPolicyOrgs {
  const closed = (why: string): DeliveryPolicyOrgs => ({
    orgs: [],
    notes: [`${file}: ${why}`],
  });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return closed("not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return closed("not an object");
  }
  const { orgs, deliveryPolicyOrgs } = raw as Record<string, unknown>;
  if (deliveryPolicyOrgs === undefined) return NO_DELIVERY_POLICY_ORGS;
  if (!isOrgNameList(deliveryPolicyOrgs)) {
    return closed('"deliveryPolicyOrgs" must be an array of non-empty strings');
  }
  if (deliveryPolicyOrgs.some((name) => name !== name.toLowerCase())) {
    return closed('"deliveryPolicyOrgs" must be lowercase');
  }
  if (!isOrgNameList(orgs)) {
    return closed('"orgs" must be an array of org names');
  }
  const notes: string[] = [];
  const counted: string[] = [];
  for (const name of deliveryPolicyOrgs) {
    if (orgs.includes(name)) counted.push(name);
    else
      notes.push(`${file}: ${name} is in deliveryPolicyOrgs but not in orgs`);
  }
  return { orgs: counted, notes };
}

export function readDeliveryPolicyOrgs(home: string): DeliveryPolicyOrgs {
  const file = join(home, GH_AUTH_ORGS_RELATIVE);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    if (code === "ENOENT") return NO_DELIVERY_POLICY_ORGS;
    return { orgs: [], notes: [`${file}: cannot read (${code})`] };
  }
  return parseDeliveryPolicyOrgs(text, file);
}

/**
 * Whether `merge` and `direct` may be offered and used for the repo: a repo
 * of a person, or of a declared org. The viewer check for a person's repo
 * stays in `ownerStopReason`; the question does not know the viewer.
 */
export function mergeAllowedFor(
  repo: Pick<RepoInfo, "ownerLogin" | "isInOrganization">,
  declared: DeliveryPolicyOrgs,
): boolean {
  return !repo.isInOrganization || declared.orgs.includes(repo.ownerLogin);
}

const RERECORD = "record pr or below with ~/.local/bin/delivery-policy ask";

/** The owner rows shared by `merge` and `land`: null lets the call through. */
export function ownerStopReason(
  viewer: string,
  repo: Pick<RepoInfo, "ownerLogin" | "isInOrganization">,
  declared: DeliveryPolicyOrgs,
): string | null {
  if (!repo.isInOrganization) {
    return viewer.toLowerCase() === repo.ownerLogin
      ? null
      : `viewer is not the repo owner; ${RERECORD}`;
  }
  if (declared.orgs.includes(repo.ownerLogin)) return null;
  const notes =
    declared.notes.length > 0 ? ` (${declared.notes.join("; ")})` : "";
  return `${repo.ownerLogin} is not in deliveryPolicyOrgs (and orgs) of ~/${GH_AUTH_ORGS_RELATIVE}; ask the user to add it there, or ${RERECORD}${notes}`;
}

export interface RepoInfo {
  /** Lowercased. */
  nameWithOwner: string;
  /** Lowercased. */
  ownerLogin: string;
  isInOrganization: boolean;
  defaultBranch: string;
  url: string;
}

export type RepoResolution =
  | { ok: true; repo: RepoInfo }
  | { ok: false; reason: string };

export async function resolveRepo(gh: Gh): Promise<RepoResolution> {
  const result = await gh([
    "repo",
    "view",
    "--json",
    "nameWithOwner,owner,isInOrganization,defaultBranchRef,url",
  ]);
  if (result.status !== 0) {
    return {
      ok: false,
      reason: `gh repo view failed: ${result.stderr.trim().slice(0, 200)}`,
    };
  }
  try {
    const o = JSON.parse(result.stdout) as {
      nameWithOwner?: unknown;
      owner?: { login?: unknown } | null;
      isInOrganization?: unknown;
      defaultBranchRef?: { name?: unknown } | null;
      url?: unknown;
    };
    if (
      typeof o.nameWithOwner !== "string" ||
      !o.nameWithOwner.includes("/") ||
      typeof o.owner?.login !== "string" ||
      typeof o.isInOrganization !== "boolean" ||
      typeof o.defaultBranchRef?.name !== "string" ||
      typeof o.url !== "string"
    ) {
      return { ok: false, reason: "gh repo view answered an unexpected shape" };
    }
    return {
      ok: true,
      repo: {
        nameWithOwner: o.nameWithOwner.toLowerCase(),
        ownerLogin: o.owner.login.toLowerCase(),
        isInOrganization: o.isInOrganization,
        defaultBranch: o.defaultBranchRef.name,
        url: o.url,
      },
    };
  } catch {
    return { ok: false, reason: "gh repo view did not answer JSON" };
  }
}

// --- required checks -------------------------------------------------------

export interface RequiredContext {
  context: string;
  integrationId?: number;
}

export interface CheckRun {
  name: string;
  /** GraphQL enum, any case; compared upper-cased. */
  status: string;
  conclusion: string | null;
  appId: number | null;
}

/**
 * Union of the ruleset's and the classic protection's required contexts.
 * `classic` is null when that protection does not exist (404). For one
 * context, an entry pinned to an app replaces the unpinned one; two entries
 * pinned to different apps both stay, which no single app can satisfy, so
 * the merge is refused rather than guessed.
 */
export function mergeRequiredContexts(
  ruleset: readonly RequiredContext[],
  classic: readonly RequiredContext[] | null,
): RequiredContext[] {
  const byContext = new Map<string, RequiredContext[]>();
  for (const entry of [...ruleset, ...(classic ?? [])]) {
    byContext.set(entry.context, [
      ...(byContext.get(entry.context) ?? []),
      entry,
    ]);
  }
  const merged: RequiredContext[] = [];
  for (const [context, entries] of byContext) {
    const ids = new Set<number>();
    for (const e of entries) {
      if (e.integrationId !== undefined) ids.add(e.integrationId);
    }
    if (ids.size === 0) merged.push({ context });
    else
      for (const integrationId of ids) merged.push({ context, integrationId });
  }
  return merged;
}

type CheckOutcome = "pass" | "pending" | "fail";

const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

function classifyCheckRun(run: CheckRun): CheckOutcome {
  if (run.conclusion === null || run.status.toUpperCase() !== "COMPLETED") {
    return "pending";
  }
  return PASSING_CONCLUSIONS.has(run.conclusion.toUpperCase())
    ? "pass"
    : "fail";
}

/** One entry of GraphQL `status.contexts`: the latest status per context name. */
export interface StatusContext {
  context: string;
  state: string;
  /** `creator.__typename`, or "" when GitHub gave none. */
  creatorType: string;
}

// Only a Bot creator is counted: the agent's gh token is an OAuth App token,
// so a status it writes has a User creator. Counting every status would let it
// satisfy a required context by posting `success` itself.
const COUNTED_CREATOR_TYPE = "Bot";

function classifyStatusState(state: string): CheckOutcome {
  switch (state.toUpperCase()) {
    case "SUCCESS":
      return "pass";
    case "FAILURE":
    case "ERROR":
      return "fail";
    default:
      return "pending";
  }
}

interface ContextOutcome {
  outcome: CheckOutcome;
  /** Set only when the outcome is pending. */
  reason: string;
}

function outcomeOfContext(
  required: RequiredContext,
  runs: readonly CheckRun[],
  statuses: readonly StatusContext[],
): ContextOutcome {
  const name = required.context;
  const matchingRuns = runs.filter(
    (r) =>
      r.name === name &&
      (required.integrationId === undefined ||
        r.appId === required.integrationId),
  );
  // A status carries no app id, so it cannot satisfy a context pinned to an app.
  const namedStatuses = statuses.filter((s) => s.context === name);
  const pinned = required.integrationId !== undefined;
  const countedStatuses = pinned
    ? []
    : namedStatuses.filter((s) => s.creatorType === COUNTED_CREATOR_TYPE);

  const outcomes = [
    ...matchingRuns.map(classifyCheckRun),
    ...countedStatuses.map((s) => classifyStatusState(s.state)),
  ];
  if (outcomes.includes("fail")) return { outcome: "fail", reason: "" };
  if (outcomes.includes("pending")) {
    return {
      outcome: "pending",
      reason: `required check ${name} is not finished`,
    };
  }
  if (outcomes.length > 0) return { outcome: "pass", reason: "" };

  const reason =
    pinned && namedStatuses.length > 0
      ? `required check ${name} is pinned to app ${required.integrationId}; a commit status does not count`
      : namedStatuses.length > 0
        ? `required check ${name} has only a commit status from a non-Bot creator, which does not count`
        : `required check ${name} has not been reported`;
  return { outcome: "pending", reason };
}

// --- protected paths -------------------------------------------------------

/**
 * Repo paths whose change a PR may not carry into an automatic merge: what
 * the guard, the recorder and the CLI run on, and how they are registered or
 * delivered. A trailing "/" is a prefix, "*" a glob (not crossing "/"),
 * anything else an exact path. The import-closure test fails when one of the
 * three entry points imports a file that none of these match.
 */
export const PROTECTED_PATHS: readonly string[] = [
  ".github/",
  "home/dot_claude/hooks/lib/delivery-policy.ts",
  "home/dot_claude/hooks/lib/delivery-policy-codex.ts",
  "home/dot_claude/hooks/implementations/delivery-policy-recorder.ts",
  "home/dot_claude/hooks/cli/delivery-policy.ts",
  "home/dot_local/bin/executable_delivery-policy",
  "home/dot_claude/hooks/implementations/document-workflow-guard.ts",
  "home/dot_claude/hooks/implementations/agy-approval-recorder.ts",
  "home/dot_gemini/config/hooks.json.tmpl",
  "home/dot_claude/hooks/cli/workflow.ts",
  "home/dot_local/bin/executable_workflow-cli",
  "home/dot_claude/hooks/lib/workflow-handoff.ts",
  "home/dot_claude/hooks/lib/workflow-handoff-claude.ts",
  "home/dot_claude/hooks/lib/workflow-handoff-codex.ts",
  "home/dot_claude/hooks/lib/workflow-observation.ts",
  "home/dot_claude/hooks/lib/workflow-observation-io.ts",
  "home/dot_claude/hooks/executable_run-guard.sh",
  "home/dot_claude/.settings.permissions.json",
  "home/dot_claude/.settings.hooks.json.tmpl",
  "home/dot_claude/.settings.base.json.tmpl",
  "home/.chezmoiscripts/run_onchange_update-settings-json.sh.tmpl",
  "home/dot_claude/package.json",
  "home/dot_claude/bun.lock",
  "home/.chezmoiscripts/",
  "home/.chezmoiignore",
  "home/.chezmoitemplates/",
  "home/.chezmoiexternal*",
  "mods/",
  // gh credentials: what picks, holds and unlocks the tokens, and the cap on
  // how long an agent stays unlocked. Every human-facing command, including
  // the future revoke-old, is a subcommand of `keys gh`, so keys covers them all.
  "home/dot_local/share/gh-auth/",
  "home/dot_config/ghtkn/",
  "home/dot_config/gh-auth/",
  "home/dot_config/systemd/user/ghtkn-agent.service.tmpl",
  "home/dot_config/systemd/user/ghtkn-agent.service.d/",
  "home/dot_config/systemd/user/gh-org-agent.service.tmpl",
  "home/dot_config/systemd/user/gh-org-agent.service.d/",
  "home/dot_config/systemd/user/gh-pat-agent.service.tmpl",
  "home/dot_config/systemd/user/gh-pat-agent.service.d/",
  "home/dot_local/bin/executable_keys",
  // ssh credentials: keys ssh and the code that loads the keys into the agent.
  "home/dot_local/share/ssh-route/",
  "home/dot_shell_common/gh_auth_unlock.sh",
  "home/dot_config/mise/conf.d/gh-auth.toml",
  // Issues the one-time approval value the gh wrapper accepts.
  "home/dot_claude/hooks/implementations/gh-approval-mark.ts",
  // Imported (transitively) by the guard, the recorder or the CLI.
  "home/dot_claude/hooks/lib/ask-user-question-input.ts",
  "home/dot_claude/hooks/lib/bash-parser.ts",
  "home/dot_claude/hooks/lib/command-parsing.ts",
  "home/dot_claude/hooks/lib/context-helpers.ts",
  "home/dot_claude/hooks/lib/design-baseline.ts",
  "home/dot_claude/hooks/lib/deny-input.ts",
  "home/dot_claude/hooks/lib/document-hash.ts",
  "home/dot_claude/hooks/lib/guarded-tools.ts",
  "home/dot_claude/hooks/lib/heredoc-data.ts",
  "home/dot_claude/hooks/lib/linear-match.ts",
  "home/dot_claude/hooks/lib/path-containment.ts",
  "home/dot_claude/hooks/lib/path-utils.ts",
  "home/dot_claude/hooks/lib/project-root.ts",
  "home/dot_claude/hooks/lib/redact-secrets.ts",
  "home/dot_claude/hooks/lib/round-extension-log.ts",
  "home/dot_claude/hooks/lib/sanitize-display.ts",
  "home/dot_claude/hooks/lib/shared-tmp.ts",
  "home/dot_claude/hooks/lib/temp-roots.ts",
  "home/dot_claude/hooks/lib/test-evidence.ts",
  "home/dot_claude/hooks/lib/workflow-approval-record.ts",
  "home/dot_claude/hooks/lib/workflow-approval.ts",
  "home/dot_claude/hooks/lib/workflow-casm-gate.ts",
  "home/dot_claude/hooks/lib/workflow-casm-names.ts",
  "home/dot_claude/hooks/lib/workflow-codex.ts",
  "home/dot_claude/hooks/lib/workflow-audit-log.ts",
  "home/dot_claude/hooks/lib/workflow-files.ts",
  "home/dot_claude/hooks/lib/workflow-fs.ts",
  "home/dot_claude/hooks/lib/workflow-gate.ts",
  "home/dot_claude/hooks/lib/workflow-marker.ts",
  "home/dot_claude/hooks/lib/workflow-paths.ts",
  "home/dot_claude/hooks/lib/workflow-resolve.ts",
  "home/dot_claude/hooks/lib/workflow-review-core.ts",
  "home/dot_claude/hooks/lib/workflow-review-meta.ts",
  "home/dot_claude/hooks/types/project-types.ts",
  "home/dot_claude/hooks/types/tool-schemas.ts",
];

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${escaped}$`);
}

export function isProtectedPath(path: string): boolean {
  return PROTECTED_PATHS.some((entry) => {
    if (entry.endsWith("/")) return path.startsWith(entry);
    if (entry.includes("*")) return globToRegExp(entry).test(path);
    return path === entry;
  });
}

// --- guarded home paths ----------------------------------------------------

/**
 * Paths under the passwd home that an agent may not write: the ledger, the
 * code that decides, and the config the wrapper's bun and the CLI read even
 * with a pinned cwd and env (global bunfig, mise, bare-package resolution).
 * A trailing "/" means everything below it. The guard and the permissions deny
 * list both derive from this one list.
 */
export const GUARDED_HOME_PATHS: readonly string[] = [
  ".claude/state/delivery-policy/",
  ".claude/hooks/",
  ".local/bin/delivery-policy",
  ".claude/settings.json",
  ".bunfig.toml",
  ".config/.bunfig.toml",
  ".config/mise/",
  ".local/share/mise/",
  ".claude/node_modules/",
  "node_modules/",
  ".claude/package.json",
  ".claude/tsconfig.json",
  // gh credentials (the deployed side of the gh-auth entries in PROTECTED_PATHS).
  ".local/share/gh-auth/",
  ".config/ghtkn/",
  ".config/gh-auth/",
  ".config/systemd/user/ghtkn-agent.service",
  ".config/systemd/user/ghtkn-agent.service.d/",
  ".config/systemd/user/gh-org-agent.service",
  ".config/systemd/user/gh-org-agent.service.d/",
  ".config/systemd/user/gh-pat-agent.service",
  ".config/systemd/user/gh-pat-agent.service.d/",
  ".local/bin/keys",
  ".local/share/ssh-route/",
  // Retired names: a person may still type them by habit, so nothing may be
  // planted there (chezmoi removes the old files through .chezmoiremove).
  ".local/bin/ghk",
  ".local/bin/sshk",
  ".shell_common/gh_auth_unlock.sh",
];

// Edit(...) alone covers Write: Claude Code never consults Write(...) rules
// (see permission-rule-names.ts) and warns about them at startup.
export function guardedHomeDenyRules(): string[] {
  return GUARDED_HOME_PATHS.map((path) => {
    const pattern = path.endsWith("/") ? `~/${path}**` : `~/${path}`;
    return `Edit(${pattern})`;
  });
}

const LEDGER_DIR_MARK = ".claude/state/delivery-policy";
const WRAPPER_MARK = ".local/bin/delivery-policy";
// orgs.json there holds deliveryPolicyOrgs, which widens where merge and
// land may integrate; Edit is denied by the settings, Bash is refused here.
// The string test is the same level as the ledger's, not proof against
// obfuscation.
const GH_AUTH_CONFIG_MARK = ".config/gh-auth/";
const GH_AUTH_CONFIG_REASON =
  "~/.config/gh-auth/ (orgs.json, config.json) is edited only by the user: it decides which orgs get the org token and where delivery-policy may merge. Ask the user to make the change.";
const SHELL_METACHARACTERS = /[;&|><`\n\r]|\$\(/;
const LAND_SHAPE = /^land [0-9a-f]{40}$/;
const INTEGRATE_SHAPE = /^integrate [0-9a-f]{40}(?: [A-Za-z0-9._/-]+)?$/;
/**
 * The trailing `--repo-dir=<absolute path>` every subcommand takes. The guard
 * and the CLI share it, so what the guard lets through is what the CLI reads.
 * The characters are an allowlist: no quote, space, glob, `~` or anything
 * else the shell would expand or split.
 */
const REPO_DIR_SUFFIX = /^(.+) --repo-dir=(\/[A-Za-z0-9._/@+-]*)$/;
export const REPO_DIR_FLAG = "--repo-dir=";

/** The directory of a `--repo-dir=` argument, or null when it is malformed. */
export function parseRepoDirArg(arg: string): string | null {
  return REPO_DIR_SUFFIX.exec(`x ${arg}`)?.[2] ?? null;
}

const MERGE_FOREGROUND_REASON =
  "`delivery-policy merge`, `wait` and `wait-unlock` can outlast a foreground Bash call. Start it again with `run_in_background: true`; it then runs across turns and a notification arrives when it finishes. Do not poll the output file.";

/**
 * Why a Bash command must be refused because it names the ledger or the
 * wrapper, or null. Only the exact forms `<wrapper> show`, `<wrapper> ask`,
 * `<wrapper> sync`,
 * `<wrapper> land <40 hex>`, `<wrapper> merge <N>` and `<wrapper> wait <N>`
 * pass, the last two only in the background (`land` reads a few things and
 * waits for no check, so it does not need the background), each optionally
 * followed by one `--repo-dir=<absolute path>`:
 * the allow rule for the wrapper skips the permission classifier, so
 * anything else that reaches it is stopped here.
 */
export function namesDeliveryPolicyPath(command: string): boolean {
  return (
    command.includes(LEDGER_DIR_MARK) ||
    command.includes(WRAPPER_MARK) ||
    command.includes(GH_AUTH_CONFIG_MARK)
  );
}

export function judgeDeliveryPolicyBash(
  command: string,
  home: string,
  runInBackground: boolean,
): string | null {
  if (command.includes(GH_AUTH_CONFIG_MARK)) return GH_AUTH_CONFIG_REASON;
  if (!command.includes(LEDGER_DIR_MARK) && !command.includes(WRAPPER_MARK)) {
    return null;
  }
  const trimmed = command.trim();
  if (!SHELL_METACHARACTERS.test(trimmed)) {
    for (const wrapper of [`~/${WRAPPER_MARK}`, `${home}/${WRAPPER_MARK}`]) {
      const given = trimmed.startsWith(`${wrapper} `)
        ? trimmed.slice(wrapper.length + 1)
        : null;
      const rest =
        given === null ? null : (REPO_DIR_SUFFIX.exec(given)?.[1] ?? given);
      if (rest === "show" || rest === "ask" || rest === "sync") {
        return null;
      }
      if (rest !== null && LAND_SHAPE.test(rest)) return null;
      if (rest !== null && INTEGRATE_SHAPE.test(rest)) return null;
      // The flag is a cutoff guard, not a permission: the shape above has
      // already cleared the command, only its wait needs the background.
      if (
        rest === "wait-unlock" ||
        /^(merge|wait) [1-9][0-9]*$/.test(rest ?? "")
      ) {
        return runInBackground ? null : MERGE_FOREGROUND_REASON;
      }
    }
  }
  return "The delivery-policy ledger and wrapper are changed only by the user's answers and by chezmoi. A command that names them is allowed only as exactly `~/.local/bin/delivery-policy show`, `ask`, `sync`, `land <40 hex sha>`, `integrate <40 hex sha> [branch]`, `merge <PR number>`, `wait <PR number>` or `wait-unlock`, with no redirection, chaining or extra arguments. For a repo other than the session's, append `--repo-dir=<absolute path of its worktree>` (letters, digits and ._/@+- only) instead of `cd`.";
}

// --- land decision ---------------------------------------------------------

/**
 * `land <sha>` judges whether the agent may start one `git push` of <sha> to
 * the default branch. Each function below is one step of that judgement; the
 * CLI calls them in order, reading only what the steps before allowed, and
 * the first step that stops ends the call. Nothing here starts a process.
 */
export type LandVerdict =
  | { kind: "ok" }
  | { kind: "stop"; code: 20 | 30 | 40; reason: string };

const LAND_OK: LandVerdict = { kind: "ok" };

function landStop(code: 20 | 30 | 40, reason: string): LandVerdict {
  return { kind: "stop", code, reason };
}

/** A readable ledger whose latest line for the repo is `direct`. */
export function decideLandLedger(
  ledger: Ledger,
  repo: Pick<RepoInfo, "nameWithOwner">,
): LandVerdict {
  if (ledger.readError !== undefined) {
    return landStop(40, `ledger cannot be read (${ledger.readError})`);
  }
  if (ledger.invalid.length > 0) {
    return landStop(40, "ledger has invalid lines");
  }
  const scope = ledger.latest.get(repo.nameWithOwner)?.scope;
  if (scope !== "direct") {
    return landStop(20, `scope is ${scope ?? "unrecorded"}, not direct`);
  }
  return LAND_OK;
}

/** The same owner and organization conditions as `merge`. */
export function decideLandOwner(
  viewer: string,
  repo: Pick<RepoInfo, "ownerLogin" | "isInOrganization">,
  declared: DeliveryPolicyOrgs = NO_DELIVERY_POLICY_ORGS,
): LandVerdict {
  const reason = ownerStopReason(viewer, repo, declared);
  return reason === null ? LAND_OK : landStop(30, reason);
}

const SAFE_BRANCH_NAME = /^[A-Za-z0-9._/-]+$/;

export function decideIntegrateLedger(
  ledger: Ledger,
  repo: string,
): LandVerdict {
  if (ledger.readError !== undefined || ledger.invalid.length > 0)
    return landStop(40, "ledger cannot be read or has invalid lines");
  const scope = ledger.latest.get(repo)?.scope;
  return scope === "local"
    ? LAND_OK
    : landStop(20, `scope is ${scope ?? "unrecorded"}, not local`);
}

export function judgeIntegrateTarget(
  explicit: string | undefined,
  configured: string | undefined,
  validRef: boolean,
): LandVerdict | { kind: "ok"; target: string } {
  const target = explicit ?? configured;
  if (target === undefined)
    return landStop(20, "integration target is not configured");
  if (!SAFE_BRANCH_NAME.test(target) || target.startsWith("-") || !validRef)
    return landStop(40, "invalid integration target");
  return { kind: "ok", target };
}

export function judgeIntegrateRefs(
  localExists: boolean,
  originExists: boolean,
  targetAncestor: boolean,
  shaAncestor: boolean,
): LandVerdict | { kind: "already" } {
  if (localExists && shaAncestor) return { kind: "already" };
  if (!localExists && !originExists)
    return landStop(30, "integration target does not exist");
  return targetAncestor
    ? LAND_OK
    : landStop(30, "integration is not fast-forward");
}

export function judgeIntegrateHead(
  sha: string,
  head: string,
  current: string | undefined,
  target: string,
): LandVerdict {
  if (sha !== head) return landStop(30, "sha does not match HEAD");
  if (current === target) return landStop(30, "HEAD is the integration target");
  return LAND_OK;
}

export function judgeIntegrateWorktree(clean: boolean): LandVerdict {
  return clean ? LAND_OK : landStop(30, "integration worktree is dirty");
}

/** The default branch name goes into API paths and into the push line. */
export function judgeLandBranchName(name: string): LandVerdict {
  return SAFE_BRANCH_NAME.test(name)
    ? LAND_OK
    : landStop(
        40,
        "the default branch name has characters outside [A-Za-z0-9._/-]",
      );
}

export interface RuleJudgement {
  verdict: LandVerdict;
  /** A linear-history rule applies, so the commits to land may hold no merge commit. */
  linear: boolean;
}

// Rule types a direct push may pass: the content of the push cannot fail them,
// except linear history, which judgeLandDiff checks. Every other type, known
// or not, stops: a rule that cannot be shown to hold must not be crossed with
// a bypass permission.
const PASSABLE_RULE_TYPES: ReadonlySet<string> = new Set([
  "deletion",
  "non_fast_forward",
  "required_linear_history",
]);

/** The `type` of every rule of the ruleset API, all pages. */
export function judgeBranchRules(types: readonly string[]): RuleJudgement {
  for (const type of types) {
    if (!PASSABLE_RULE_TYPES.has(type)) {
      return {
        verdict: landStop(30, `the branch has a ${type} rule`),
        linear: false,
      };
    }
  }
  return {
    verdict: LAND_OK,
    linear: types.includes("required_linear_history"),
  };
}

const CLASSIC_BLOCKING_KEYS = [
  "required_pull_request_reviews",
  "required_status_checks",
  "restrictions",
] as const;
const CLASSIC_FLAG_KEYS = [
  "required_signatures",
  "required_conversation_resolution",
  "lock_branch",
] as const;
const CLASSIC_PASSING_KEYS = [
  "url",
  "enforce_admins",
  "allow_force_pushes",
  "allow_deletions",
  "block_creations",
  "allow_fork_syncing",
] as const;

function flagEnabled(value: unknown): boolean | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const enabled = (value as { enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? enabled : null;
}

/**
 * The body of a 200 from the classic protection API. A body that is not an
 * object, has a key this function does not know, or has a flag in a shape it
 * cannot read is 40: an unknown rule is not let through.
 */
export function judgeClassicProtection(body: unknown): RuleJudgement {
  const unreadable = (reason: string): RuleJudgement => ({
    verdict: landStop(40, reason),
    linear: false,
  });
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return unreadable("the branch protection answered an unexpected shape");
  }
  const o = body as Record<string, unknown>;
  const known = new Set<string>([
    ...CLASSIC_BLOCKING_KEYS,
    ...CLASSIC_FLAG_KEYS,
    ...CLASSIC_PASSING_KEYS,
    "required_linear_history",
  ]);
  if (Object.keys(o).some((key) => !known.has(key))) {
    return unreadable("the branch protection has a key this CLI does not know");
  }
  const flags = new Map<string, boolean>();
  for (const key of [...CLASSIC_FLAG_KEYS, "required_linear_history"]) {
    if (!(key in o)) continue;
    const enabled = flagEnabled(o[key]);
    if (enabled === null) {
      return unreadable(`the branch protection has an unreadable ${key}`);
    }
    flags.set(key, enabled);
  }
  for (const key of CLASSIC_BLOCKING_KEYS) {
    if (key in o) {
      return {
        verdict: landStop(30, `the branch protection requires ${key}`),
        linear: false,
      };
    }
  }
  for (const key of CLASSIC_FLAG_KEYS) {
    if (flags.get(key) === true) {
      return {
        verdict: landStop(30, `the branch protection enables ${key}`),
        linear: false,
      };
    }
  }
  return {
    verdict: LAND_OK,
    linear: flags.get("required_linear_history") === true,
  };
}

export interface PushUrl {
  /** What `git remote get-url --push origin` printed, unchanged. */
  url: string;
  /** Lowercased owner/name. */
  repo: string;
}

const GITHUB_PUSH_URL_FORMS: readonly RegExp[] = [
  /^https:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/,
  /^git@github\.com:([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/,
  /^ssh:\/\/git@github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/,
];

/**
 * Exactly one line in one of three GitHub forms. The URL is not echoed in a
 * reason, so a credential inside it cannot reach the output.
 */
export function parsePushUrl(
  stdout: string,
): { ok: true; value: PushUrl } | { ok: false; reason: string } {
  const text = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (text === "" || text.includes("\n") || text.includes("\r")) {
    return { ok: false, reason: "the origin push URL is not a single line" };
  }
  for (const form of GITHUB_PUSH_URL_FORMS) {
    const match = form.exec(text);
    if (match) {
      return {
        ok: true,
        value: { url: text, repo: `${match[1]}/${match[2]}`.toLowerCase() },
      };
    }
  }
  return {
    ok: false,
    reason: "the origin push URL is not one of the accepted GitHub forms",
  };
}

/** The URL must name the repo the other steps judged. */
export function judgePushUrlRepo(
  url: PushUrl,
  repo: Pick<RepoInfo, "nameWithOwner">,
): LandVerdict {
  return url.repo === repo.nameWithOwner
    ? LAND_OK
    : landStop(30, "the origin push URL names another repository");
}

/** <sha> is the checked-out commit, on a branch that is not the default. */
export function judgeLandHead(args: {
  sha: string;
  headSha: string;
  /** null when HEAD points to no branch. */
  branch: string | null;
  defaultBranch: string;
}): LandVerdict {
  if (args.sha !== args.headSha) {
    return landStop(30, "the sha is not the commit checked out in this repo");
  }
  if (args.branch === null) return landStop(30, "HEAD points to no branch");
  if (args.branch === args.defaultBranch) {
    return landStop(30, "HEAD is the default branch");
  }
  return LAND_OK;
}

export const LAND_STALE_HINT =
  "run git fetch, rebase onto the default branch, run the tests, then run land again";

/**
 * `ancestor` is the exit-0 answer of `git merge-base --is-ancestor <head> <sha>`.
 * The sha is no descendant of the head when it is the same commit, older, or
 * on another line.
 */
export function judgeLandAncestry(args: {
  sha: string;
  remoteHead: string;
  ancestor: boolean;
}): LandVerdict {
  if (args.sha === args.remoteHead) {
    return landStop(
      30,
      `the sha is the default branch head already; ${LAND_STALE_HINT}`,
    );
  }
  if (!args.ancestor) {
    return landStop(
      30,
      `the sha does not descend from the default branch head; ${LAND_STALE_HINT}`,
    );
  }
  return LAND_OK;
}

/** The history and the paths of the commits to land. */
export function judgeLandDiff(args: {
  linear: boolean;
  hasMergeCommit: boolean;
  paths: readonly string[];
}): LandVerdict {
  if (args.linear && args.hasMergeCommit) {
    return landStop(
      30,
      "the branch requires linear history and the commits to land include a merge commit",
    );
  }
  const protectedPaths = args.paths.filter(isProtectedPath);
  if (protectedPaths.length > 0) {
    return landStop(
      30,
      `the commits to land touch protected paths: ${protectedPaths.join(", ")}`,
    );
  }
  return LAND_OK;
}

/**
 * git rewrites a URL again at push time. `config` is the exit status and
 * output of `git config --get-regexp` over the two rewrite keys: exit 1 means
 * no rule, and a rule whose value is a prefix of the checked URL could send
 * the push elsewhere.
 */
export function judgeUrlRewrites(
  config: { status: number | null; stdout: string },
  url: string,
): LandVerdict {
  if (config.status === 1) return LAND_OK;
  if (config.status !== 0) {
    return landStop(40, "git config could not be read for URL rewrite rules");
  }
  for (const line of config.stdout.split("\n")) {
    if (line === "") continue;
    const space = line.indexOf(" ");
    const value = space === -1 ? "" : line.slice(space + 1);
    if (url.startsWith(value)) {
      return landStop(
        40,
        "a git url.<base>.insteadOf or pushInsteadOf rule matches the origin push URL",
      );
    }
  }
  return LAND_OK;
}

/**
 * The line the agent starts unchanged. The two flags keep the push to the one
 * ref whatever the git config says. The URL is the checked one, not the name
 * `origin`, which can be re-pointed after the judgement. With `repoDir` the
 * caller's directory is another repo, which does not hold the commit.
 */
export function buildLandPushLine(
  url: string,
  sha: string,
  defaultBranch: string,
  repoDir?: string,
): string {
  return `${gitIn(repoDir)} push --no-follow-tags --recurse-submodules=no ${url} ${sha}:refs/heads/${defaultBranch}`;
}

/** `git`, or `git -C <dir>` when the command is about a `--repo-dir` repo. */
export function gitIn(repoDir: string | undefined): string {
  return repoDir === undefined ? "git" : `git -C ${repoDir}`;
}

// --- merge decision --------------------------------------------------------

export interface PrInfo {
  state: string;
  /** Lowercased login. */
  author: string;
  /** Lowercased nameWithOwner. */
  baseRepository: string;
  baseRefName: string;
  headRefName: string;
  isCrossRepository: boolean;
  changedFiles: number;
  mergeStateStatus: string;
}

export interface ChangedFile {
  path: string;
  previousPath?: string;
}

export interface MergeState {
  ledger: Ledger;
  repo: RepoInfo;
  /** Lowercased login of `gh api user`. */
  viewer: string;
  pr: PrInfo;
  /** The orgs whose repos may be merged; absent means none. */
  deliveryPolicyOrgs?: DeliveryPolicyOrgs;
  files: readonly ChangedFile[];
  requiredContexts: readonly RequiredContext[];
  checkRuns: readonly CheckRun[];
  statusContexts: readonly StatusContext[];
  /**
   * Milliseconds since the `merge` call started. Absent counts as 0, so a
   * caller that forgets it waits instead of merging early.
   */
  elapsedMs?: number;
}

export type StopCode = 20 | 30 | 33 | 40;

/** What `wait` judges: the PR and its checks, no ledger, owner or file list. */
export interface WaitState {
  repo: RepoInfo;
  pr: PrInfo;
  requiredContexts: readonly RequiredContext[];
  checkRuns: readonly CheckRun[];
  statusContexts: readonly StatusContext[];
}

export type MergeDecision =
  | { kind: "merge" }
  /**
   * Every condition holds but the PR touches protected paths: the CLI never
   * merges it. The caller prints the command for the user's permission prompt.
   */
  | { kind: "confirm"; paths: string[] }
  | { kind: "wait"; reason: string }
  | { kind: "stop"; code: StopCode; reason: string };

function stop(code: StopCode, reason: string): MergeDecision {
  return { kind: "stop", code, reason };
}

/** Rows 1 and 2 of the table, usable before any GitHub state is fetched. */
export function decideLedger(
  ledger: Ledger,
  repo: Pick<RepoInfo, "nameWithOwner">,
): MergeDecision {
  if (ledger.readError !== undefined) {
    return stop(40, `ledger cannot be read (${ledger.readError})`);
  }
  if (ledger.invalid.length > 0) {
    return stop(40, "ledger has invalid lines");
  }
  const scope = ledger.latest.get(repo.nameWithOwner)?.scope;
  if (!scopeMergesPr(scope)) {
    return stop(20, `scope is ${scope ?? "unrecorded"}, not merge`);
  }
  return { kind: "merge" };
}

export type WaitDecision =
  | { kind: "ready" }
  | { kind: "wait"; reason: string }
  | { kind: "stop"; code: 30 | 33; reason: string };

type CheckVerdict =
  | { kind: "passed" }
  | { kind: "wait"; reason: string }
  | { kind: "stop"; code: 30 | 33; reason: string };

/** The required-check rows shared by `merge` and `wait`: none, failed, pending. */
function judgeRequiredChecks(
  state: Pick<MergeState, "requiredContexts" | "checkRuns" | "statusContexts">,
): CheckVerdict {
  if (state.requiredContexts.length === 0) {
    return {
      kind: "stop",
      code: 30,
      reason: "no required checks are configured",
    };
  }
  const outcomes = state.requiredContexts.map((required) => ({
    required,
    ...outcomeOfContext(required, state.checkRuns, state.statusContexts),
  }));
  const failed = outcomes.find((o) => o.outcome === "fail");
  if (failed) {
    return {
      kind: "stop",
      code: 33,
      reason: `required check ${failed.required.context} failed`,
    };
  }
  const pending = outcomes.find((o) => o.outcome === "pending");
  if (pending) return { kind: "wait", reason: pending.reason };
  return { kind: "passed" };
}

/**
 * How long a PR with no required check waits before it may be merged. Right
 * after a push no check is registered yet, which reads the same as a repo
 * without CI; the first workflow run was registered within 4 s in 29 of 29 PRs.
 */
export const UNREQUIRED_CHECKS_SETTLE_MS = 30_000;

/**
 * Stands in for judgeRequiredChecks under `merge-checks-optional` when nothing
 * is required. Reads the checks themselves, not mergeStateStatus: that value
 * is not known to leave CLEAN while an optional check still runs. Every commit
 * status counts whoever created it, since here a status can only hold a merge
 * back. The settle wait applies even when a check is reported, because a fast
 * one can appear before the others are registered.
 */
function judgeReportedChecks(
  state: Pick<MergeState, "checkRuns" | "statusContexts" | "elapsedMs">,
): CheckVerdict {
  const reported = [
    ...state.checkRuns.map((run) => ({
      name: run.name,
      outcome: classifyCheckRun(run),
    })),
    ...state.statusContexts.map((status) => ({
      name: status.context,
      outcome: classifyStatusState(status.state),
    })),
  ];
  const failed = reported.find((r) => r.outcome === "fail");
  if (failed) {
    // Not 33: that code starts the procedure for a failed required check.
    return {
      kind: "stop",
      code: 30,
      reason: `check ${failed.name} failed (no check is required)`,
    };
  }
  const pending = reported.find((r) => r.outcome === "pending");
  if (pending) {
    return { kind: "wait", reason: `check ${pending.name} is not finished` };
  }
  if ((state.elapsedMs ?? 0) < UNREQUIRED_CHECKS_SETTLE_MS) {
    return {
      kind: "wait",
      reason: `no check is required; waiting ${UNREQUIRED_CHECKS_SETTLE_MS / 1000}s for checks to be registered`,
    };
  }
  return { kind: "passed" };
}

/**
 * `wait` never merges and never reads the ledger, so this takes no ledger and
 * none of the merge-only gates (owner, author, base, mergeStateStatus).
 */
export function decideWait(state: WaitState): WaitDecision {
  if (state.pr.state !== "OPEN") {
    return { kind: "stop", code: 30, reason: `PR state is ${state.pr.state}` };
  }
  const verdict = judgeRequiredChecks(state);
  return verdict.kind === "passed" ? { kind: "ready" } : verdict;
}

/**
 * The order of the checks is the contract: the first row that applies is the
 * answer (a failure is reported before waiting for a pending check). A
 * protected path is judged last: it replaces the merge, so the checks and the
 * merge state are decided first and the user is asked only about a head that
 * is ready.
 */
export function decideMerge(state: MergeState): MergeDecision {
  const { repo, pr, viewer } = state;
  const ledgerDecision = decideLedger(state.ledger, repo);
  if (ledgerDecision.kind !== "merge") return ledgerDecision;

  const ownerReason = ownerStopReason(
    viewer,
    repo,
    state.deliveryPolicyOrgs ?? NO_DELIVERY_POLICY_ORGS,
  );
  if (ownerReason !== null) return stop(30, ownerReason);
  if (pr.author !== viewer.toLowerCase()) {
    return stop(
      30,
      `PR author ${pr.author} is not the viewer ${viewer.toLowerCase()}`,
    );
  }
  if (pr.state !== "OPEN") return stop(30, `PR state is ${pr.state}`);
  if (pr.baseRepository !== repo.nameWithOwner) {
    return stop(30, `PR base repository is ${pr.baseRepository}`);
  }
  if (pr.baseRefName !== repo.defaultBranch) {
    return stop(30, `PR base is ${pr.baseRefName}, not the default branch`);
  }
  if (pr.headRefName === repo.defaultBranch) {
    return stop(30, "PR head is the default branch");
  }
  if (pr.isCrossRepository) return stop(30, "PR comes from a fork");
  if (pr.mergeStateStatus === "DIRTY") {
    return stop(
      30,
      "mergeStateStatus is DIRTY; merge or rebase the base branch to resolve conflicts",
    );
  }

  const checksOptional =
    state.ledger.latest.get(repo.nameWithOwner)?.scope ===
    "merge-checks-optional";
  const verdict =
    checksOptional && state.requiredContexts.length === 0
      ? judgeReportedChecks(state)
      : judgeRequiredChecks(state);
  if (verdict.kind !== "passed") return verdict;

  if (pr.mergeStateStatus === "UNKNOWN") {
    return { kind: "wait", reason: "mergeStateStatus is UNKNOWN" };
  }
  if (pr.mergeStateStatus === "UNSTABLE") {
    const outcomes = [
      ...state.checkRuns.map(classifyCheckRun),
      ...state.statusContexts.map((status) =>
        classifyStatusState(status.state),
      ),
    ];
    if (!outcomes.includes("fail") && outcomes.includes("pending")) {
      return {
        kind: "wait",
        reason: "mergeStateStatus is UNSTABLE while checks are pending",
      };
    }
  }
  if (pr.mergeStateStatus !== "CLEAN") {
    return stop(30, `mergeStateStatus is ${pr.mergeStateStatus}`);
  }

  const protectedPaths = new Set<string>();
  for (const file of state.files) {
    for (const path of [file.path, file.previousPath]) {
      if (path !== undefined && isProtectedPath(path)) protectedPaths.add(path);
    }
  }
  if (protectedPaths.size > 0) {
    return { kind: "confirm", paths: [...protectedPaths] };
  }
  return { kind: "merge" };
}
