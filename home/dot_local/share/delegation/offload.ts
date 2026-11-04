/**
 * Offload entry: the checks that run before opencode is started for a
 * delegation that leaves the machine.
 *
 * This file holds the types, the collection of stored opencode credentials
 * (names only; secret values are never selected or kept) and the comparison
 * of those names with the recorded verification. It is imported by neither
 * capture.ts nor the Mod.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants as fsc,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { constants as osConstants, homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  OFFLOAD_DIR_NAME,
  isExposure,
  offloadAgentName,
  type Exposure,
} from "./constants.ts";
import {
  DESTINATIONS,
  FREE_DESTINATIONS,
  allowedAuthProviders,
  exposureAllows,
} from "./destinations.ts";
import { checkRepoOwner, type OwnerCheckOptions } from "./owner-check.ts";
import {
  createPending,
  ensureOwnedDir,
  ledgerIds,
  newDelegationId,
  openStore,
  readLedger,
  resolveDataDir,
  updatePending,
} from "./store.ts";
import { isToolUseId, type Pending } from "./schema.ts";

export type Env = Record<string, string | undefined>;

/**
 * The part of `verified.json` shared by every model: what was checked
 * (opencode itself and its config). A change in any of it voids every row.
 */
export type RecordBase = {
  realpath: string;
  executableSha256: string;
  targets: { path: string; sha256: string }[];
  version: string;
  configSha256: string;
};

/** One model the verification script confirmed, and when. */
export type VerifiedRow = { model: string; verifiedAt: string };

/**
 * What `verified.json` holds. Written by the verification script. The
 * authenticated providers are not part of the base: logging in or out of one
 * provider must not void the rows of the others (see `usableRows`).
 */
export type VerifiedRecord = RecordBase & {
  v: 2;
  rows: VerifiedRow[];
};

export type RecordState =
  | { kind: "missing" }
  | { kind: "broken"; reason: string }
  | { kind: "version"; v: number }
  | { kind: "ok"; record: VerifiedRecord; rawSha256: string };

export type AuthFileInput =
  | { kind: "missing" }
  | { kind: "unreadable" }
  | { kind: "ok"; providers: string[] };

export type AuthDbInput =
  | { kind: "missing" }
  | { kind: "unopenable" }
  | { kind: "no-table" }
  | { kind: "ok"; ids: string[] };

export type AuthFileStat = {
  path: string;
  symlink: boolean;
  ownedBySelf: boolean;
  /** Low nine bits of lstat's mode. */
  mode: number;
};

export type AuthDirInput = {
  mode: number | null;
  ownedBySelf: boolean | null;
  symlink: boolean;
};

export type AuthInputs = {
  authFile: AuthFileInput;
  authDb: AuthDbInput;
  authFiles: AuthFileStat[];
  authDir: AuthDirInput;
};

export type OffloadInputs = AuthInputs & {
  /** Realpath of the opencode executable found on PATH; null when absent. */
  realpath: string | null;
  executableSha256: string | null;
  /** Current sha256 of each recorded launcher target, by path. */
  targetSha256: Record<string, string | null>;
  configSha256: string | null;
  /** Paths from the configuration-location list that exist. */
  foundConfigPaths: string[];
  /** Where the one allowed safe_grep plugin file lives. */
  pluginFilePath: string;
  /** What `~/.config/opencode/plugins` holds; read once. */
  pluginsDir: PluginsDirState;
  record: RecordState;
};

/** The single file `~/.config/opencode/plugins` may hold. */
export const SEARCH_TOOL_FILE = "safe_grep.ts";

export type PluginsEntry = {
  name: string;
  /** A regular file, not a symlink or a directory. */
  regular: boolean;
  /** Hashed (without following a link) only when it is the sole entry. */
  sha256: string | null;
};

export type PluginsDirState =
  | { kind: "absent" }
  | { kind: "unusable"; reason: string }
  | { kind: "listing"; entries: PluginsEntry[] };

export type VerifyFailure = {
  ok: false;
  reason: string;
  recovery: string[];
};

const AUTH_DIR_SEGMENTS = [".local", "share", "opencode"];
const AUTH_FILE_MAX_BYTES = 1024 * 1024;
const DB_BUSY_TIMEOUT_MS = 200;
const SAFE_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const UNPRINTABLE_NAME = "(表示できない名前)";

/** The recovery line for a missing or mismatching verification record. */
export const VERIFY_RECOVERY =
  "recovery: cd <dotfiles> && node tests/opencode-containment.mjs --model <model> …";

/** True only when lstat and fstat describe the same file. */
export function sameFileIdentity(
  a: { dev: number | bigint; ino: number | bigint },
  b: { dev: number | bigint; ino: number | bigint },
): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

function authDirPath(): string {
  return join(homedir(), ...AUTH_DIR_SEGMENTS);
}

function readAuthFile(path: string): AuthFileInput {
  let before;
  try {
    before = lstatSync(path);
  } catch (e) {
    return errnoCode(e) === "ENOENT"
      ? { kind: "missing" }
      : { kind: "unreadable" };
  }
  if (before.isSymbolicLink() || !before.isFile())
    return { kind: "unreadable" };
  let fd: number;
  try {
    fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW);
  } catch {
    return { kind: "unreadable" };
  }
  try {
    const after = fstatSync(fd);
    if (!sameFileIdentity(before, after) || after.size > AUTH_FILE_MAX_BYTES) {
      return { kind: "unreadable" };
    }
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return { kind: "unreadable" };
    }
    // Only the key names leave this function; the values are dropped here.
    return { kind: "ok", providers: Object.keys(parsed).sort() };
  } catch {
    return { kind: "unreadable" };
  } finally {
    closeSync(fd);
  }
}

// Loaded on first use, not by a static import: Node 22 prints an
// ExperimentalWarning to stderr when node:sqlite loads, which would reach every
// delegation command. getBuiltinModule stays synchronous, so callers stay sync.
function loadSqlite(): typeof import("node:sqlite") {
  const mod = process.getBuiltinModule("node:sqlite");
  if (mod === undefined) throw new Error("node:sqlite is unavailable");
  return mod;
}

function readAuthDb(path: string): AuthDbInput {
  let before;
  try {
    before = lstatSync(path);
  } catch (e) {
    return errnoCode(e) === "ENOENT"
      ? { kind: "missing" }
      : { kind: "unopenable" };
  }
  if (before.isSymbolicLink() || !before.isFile())
    return { kind: "unopenable" };
  let fd: number;
  try {
    fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW);
  } catch {
    return { kind: "unopenable" };
  }
  try {
    if (!sameFileIdentity(before, fstatSync(fd))) return { kind: "unopenable" };
    let db: DatabaseSync | undefined;
    let result: AuthDbInput;
    try {
      // Plain read-only open: rows still in the write-ahead log must be visible.
      db = new (loadSqlite().DatabaseSync)(path, { readOnly: true });
      db.exec(`PRAGMA busy_timeout = ${DB_BUSY_TIMEOUT_MS}`);
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'credential'",
        )
        .all();
      if (tables.length === 0) {
        result = { kind: "no-table" };
      } else {
        // Names only: the secret column is never selected.
        const rows = db
          .prepare("SELECT DISTINCT integration_id FROM credential")
          .all();
        const ids: string[] = [];
        for (const row of rows) {
          const id = row.integration_id;
          if (typeof id !== "string") return { kind: "unopenable" };
          ids.push(id);
        }
        result = { kind: "ok", ids: [...new Set(ids)].sort() };
      }
    } catch {
      return { kind: "unopenable" };
    } finally {
      try {
        db?.close();
      } catch {
        // already closed or never opened
      }
    }
    // SQLite opened the path itself; make sure it is still the file we vetted.
    try {
      if (!sameFileIdentity(before, lstatSync(path))) {
        return { kind: "unopenable" };
      }
    } catch {
      return { kind: "unopenable" };
    }
    return result;
  } finally {
    closeSync(fd);
  }
}

function readAuthDir(dir: string): { input: AuthDirInput; failed: boolean } {
  const none = { mode: null, ownedBySelf: null, symlink: false };
  let st;
  try {
    st = lstatSync(dir);
  } catch (e) {
    return errnoCode(e) === "ENOENT"
      ? { input: none, failed: false }
      : { input: none, failed: true };
  }
  if (st.isSymbolicLink()) {
    return {
      input: { mode: null, ownedBySelf: null, symlink: true },
      failed: false,
    };
  }
  let fd: number;
  try {
    fd = openSync(dir, fsc.O_RDONLY | fsc.O_DIRECTORY | fsc.O_NOFOLLOW);
  } catch (e) {
    return errnoCode(e) === "ENOENT"
      ? { input: none, failed: false }
      : { input: none, failed: true };
  }
  try {
    const fst = fstatSync(fd);
    return {
      input: {
        mode: fst.mode & 0o777,
        ownedBySelf: fst.uid === process.getuid?.(),
        symlink: false,
      },
      failed: false,
    };
  } finally {
    closeSync(fd);
  }
}

function statAuthFile(path: string): AuthFileStat | null {
  try {
    const st = lstatSync(path);
    return {
      path,
      symlink: st.isSymbolicLink(),
      ownedBySelf: st.uid === process.getuid?.(),
      mode: st.mode & 0o777,
    };
  } catch {
    return null;
  }
}

/**
 * Collect the stored-credential inputs: names from auth.json and from the
 * credential table, plus the modes and owners that the comparison checks.
 * The location is fixed under the home directory; opencode started by the
 * entry gets no XDG variables, so it reads the same place.
 */
export function collectAuthInputs(_env: Env): AuthInputs {
  const dir = authDirPath();
  const authPath = join(dir, "auth.json");
  const dbPath = join(dir, "opencode.db");
  const { input: authDir, failed } = readAuthDir(dir);
  const authFiles: AuthFileStat[] = [];
  for (const path of [
    authPath,
    dbPath,
    `${dbPath}-wal`,
    `${dbPath}-shm`,
    `${dbPath}-journal`,
  ]) {
    const st = statAuthFile(path);
    if (st !== null) authFiles.push(st);
  }
  if (failed) {
    return {
      authFile: { kind: "unreadable" },
      authDb: { kind: "unopenable" },
      authFiles,
      authDir,
    };
  }
  return {
    authFile: readAuthFile(authPath),
    authDb: readAuthDb(dbPath),
    authFiles,
    authDir,
  };
}

function displayName(name: string): string {
  return SAFE_NAME.test(name) ? name : UNPRINTABLE_NAME;
}

const KEY_REISSUE_NOTE =
  "緩いモードの間に鍵が他の利用者に読めた可能性がある。必要なら鍵を発行し直す";

/**
 * Check the stored credentials and return the provider names they hold.
 * Returns ok only when the files are private, the directory is not writable
 * by others, and every name lies inside the allowed providers. Which rows
 * those names make usable is decided by `usableRows`.
 */
export function verifyAuthProviders(
  inputs: AuthInputs,
): { ok: true; providers: string[] } | VerifyFailure {
  const { authFiles, authDir, authFile, authDb } = inputs;

  const modeRecovery: string[] = [];
  const modeReasons: string[] = [];
  for (const f of authFiles) {
    if (f.symlink) {
      modeReasons.push(`${f.path} は symlink（chmod では直らない）`);
    } else if (!f.ownedBySelf) {
      modeReasons.push(`${f.path} の所有者が自分でない（chmod では直らない）`);
    } else if ((f.mode & 0o077) !== 0) {
      modeReasons.push(`${f.path} のモードが 0600 より緩い`);
      modeRecovery.push(`recovery: chmod 600 ${f.path}`);
    }
  }
  if (modeReasons.length > 0) {
    const looseMode = modeRecovery.length > 0;
    return {
      ok: false,
      reason: `保存済み認証のファイルを信頼できない: ${modeReasons.join(" / ")}`,
      recovery: looseMode ? [...modeRecovery, KEY_REISSUE_NOTE] : [],
    };
  }

  if (authDir.symlink) {
    return {
      ok: false,
      reason: "認証の置き場の dir が symlink",
      recovery: [],
    };
  }
  if (authDir.ownedBySelf === false) {
    return {
      ok: false,
      reason: "認証の置き場の dir の所有者が自分でない。dir の所有者を確かめる",
      recovery: [],
    };
  }
  if (authDir.mode !== null && (authDir.mode & 0o022) !== 0) {
    const dir = authDirPath();
    return {
      ok: false,
      reason: "認証の置き場の dir に group か other が書ける",
      recovery: [`recovery: chmod go-w ${dir}`],
    };
  }

  if (authFile.kind === "unreadable") {
    return { ok: false, reason: "auth.json unreadable", recovery: [] };
  }
  const reopen = "recovery: opencode を一度起動して DB を作り直すか確かめる";
  if (authDb.kind === "unopenable") {
    return {
      ok: false,
      reason: "opencode.db を開けない",
      recovery: [reopen],
    };
  }
  if (authDb.kind === "no-table") {
    return {
      ok: false,
      reason: "opencode.db に credential テーブルが無い",
      recovery: [reopen],
    };
  }

  const present = new Set<string>();
  if (authFile.kind === "ok")
    for (const p of authFile.providers) present.add(p);
  if (authDb.kind === "ok") for (const id of authDb.ids) present.add(id);
  const now = [...present].sort();

  const allowed = new Set(allowedAuthProviders());
  const outside = now.filter((name) => !allowed.has(name));
  if (outside.length > 0) {
    const recovery: string[] = [];
    for (const name of outside) {
      if (SAFE_NAME.test(name))
        recovery.push(`recovery: opencode auth logout ${name}`);
    }
    recovery.push(VERIFY_RECOVERY);
    return {
      ok: false,
      reason: `許可されない provider の認証が保存されている: ${outside
        .map(displayName)
        .join(", ")}`,
      recovery,
    };
  }

  return { ok: true, providers: now };
}

// ---- arguments ------------------------------------------------------------

export type OffloadArgs = {
  harness?: "claude" | "codex";
  session?: string;
  model: string;
  briefFile: string;
  dir: string;
  plan: string | null;
  write: boolean;
  /** opencode --variant (reasoning effort); null leaves opencode's default. */
  variant: OffloadVariant | null;
};

/**
 * exposure is the parsed --exposure value for the log: null when the argument
 * loop failed, or the flag is absent or not one of the three values.
 */
export type ArgsResult =
  | { ok: true; args: OffloadArgs; model: string; exposure: Exposure | null }
  | {
      ok: false;
      reason: string;
      model: string | null;
      exposure: Exposure | null;
    };

const DIR_MAX_BYTES = 1024;
const PROXY_VARS = [
  "http_proxy",
  "https_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
] as const;
const VALUE_FLAGS = new Set([
  "--harness",
  "--session",
  "--exposure",
  "--model",
  "--brief-file",
  "--dir",
  "--plan",
  "--variant",
]);

// The five efforts the reviewer entrances can ask for. Whether a given model
// accepts a value is opencode's call; a refusal shows up as a non-zero exit.
export const OFFLOAD_VARIANTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type OffloadVariant = (typeof OFFLOAD_VARIANTS)[number];

/** Models the entry accepts at an exposure: the rows exposureAllows lets through. */
function acceptedModels(exposure: Exposure): string[] {
  const models: string[] = [];
  for (const row of [...Object.values(DESTINATIONS), ...FREE_DESTINATIONS]) {
    if (!exposureAllows(exposure, row)) continue;
    if (row.match.model === undefined) {
      throw new Error(`sendsOut destination without a model: ${row.name}`);
    }
    models.push(row.match.model);
  }
  return models;
}

/** A proxy value is passed on only as a plain http(s) URL without userinfo. */
export function proxyValueProblem(value: string): string | null {
  if (!/^https?:\/\//.test(value)) return "http:// か https:// で始まらない";
  const authority =
    value.replace(/^https?:\/\//, "").split(/[/?#]/, 1)[0] ?? "";
  if (authority.includes("@")) return "認証情報を含む";
  return null;
}

/**
 * Validate the argv after `offload`. `--model` is counted here (not by the
 * generic parser, where the last value wins), so a repeated `--model` cannot
 * smuggle a second value past the first check.
 */
export function parseOffloadArgs(
  argv: readonly string[],
  ctx: { cwd: string; env: Env },
): ArgsResult {
  const seen = new Map<string, string>();
  let write = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "--write") {
      write = true;
    } else if (VALUE_FLAGS.has(a)) {
      const v = argv[i + 1];
      if (v === undefined || v === "") {
        return {
          ok: false,
          reason: `${a} に値が無い`,
          model: null,
          exposure: null,
        };
      }
      if (seen.has(a)) {
        return {
          ok: false,
          reason: `${a} が複数回指定された`,
          model: null,
          exposure: null,
        };
      }
      seen.set(a, v);
      i++;
    } else {
      return {
        ok: false,
        reason: `知らない引数: ${displayArg(a)}`,
        model: null,
        exposure: null,
      };
    }
  }
  const model = seen.get("--model") ?? null;
  const exposureValue = seen.get("--exposure");
  const exposure: Exposure | null =
    exposureValue !== undefined && isExposure(exposureValue)
      ? exposureValue
      : null;
  const fail = (reason: string): ArgsResult => ({
    ok: false,
    reason,
    model,
    exposure,
  });

  if (exposure === null)
    return fail("--exposure private-ok か external-ok が要る");
  if (exposure === "closed") return fail("--exposure closed では送れない");
  if (model === null) return fail("--model が要る");
  if (!acceptedModels(exposure).includes(model)) {
    return fail(
      exposure === "private-ok"
        ? "--model は自分の非公開を渡せる委譲先の model のどれとも一致しない"
        : "--model は外へ送る委譲先の model のどれかと一致しない",
    );
  }
  const briefFile = seen.get("--brief-file");
  if (briefFile === undefined || !isAbsolute(briefFile)) {
    return fail("--brief-file は絶対パスで指定する");
  }
  const dir = seen.get("--dir") ?? ctx.cwd;
  if (!isAbsolute(dir)) return fail("--dir は絶対パスで指定する");
  if (Buffer.byteLength(dir) > DIR_MAX_BYTES) {
    return fail(`--dir が ${DIR_MAX_BYTES} バイトを超える`);
  }
  const plan = seen.get("--plan") ?? null;
  if (plan !== null && !isAbsolute(plan)) {
    return fail("--plan は絶対パスで指定する");
  }
  const variantValue = seen.get("--variant");
  if (
    variantValue !== undefined &&
    !(OFFLOAD_VARIANTS as readonly string[]).includes(variantValue)
  ) {
    return fail(`--variant は ${OFFLOAD_VARIANTS.join(" ")} のどれか`);
  }
  const variant = (variantValue as OffloadVariant | undefined) ?? null;
  const harnessValue = seen.get("--harness");
  if (
    harnessValue !== undefined &&
    harnessValue !== "claude" &&
    harnessValue !== "codex"
  )
    return fail("--harness は claude か codex");
  const session = seen.get("--session");
  if (session !== undefined && !isToolUseId(session))
    return fail("--session が不正");
  for (const name of PROXY_VARS) {
    const value = ctx.env[name];
    if (value === undefined || value === "") continue;
    const problem = proxyValueProblem(value);
    if (problem !== null) return fail(`${name} の値が使えない（${problem}）`);
  }
  return {
    ok: true,
    args: {
      model,
      briefFile,
      dir,
      plan,
      write,
      variant,
      ...(harnessValue === undefined ? {} : { harness: harnessValue }),
      ...(session === undefined ? {} : { session }),
    },
    model,
    exposure,
  };
}

function displayArg(a: string): string {
  return a.length <= 40 && SAFE_NAME.test(a.replace(/^-+/, ""))
    ? a
    : "(表示できない引数)";
}

// ---- brief and plan files -------------------------------------------------

export const BRIEF_MAX_BYTES = 100 * 1024;
export const PLAN_MAX_BYTES = 1024 * 1024;

// (a) any "@" before ._/~- ; (b) an "@" before an alphanumeric that does not
// follow an e-mail-looking character (or starts the text).
const ATTACHMENT_AT = /@(?=[._/~-])|(?<![A-Za-z0-9._%+-])@(?=[A-Za-z0-9])/;
const EXCERPT_RADIUS = 8;

/** Quote an excerpt so control characters and escape sequences stay inert. */
export function quoteExcerpt(text: string): string {
  return JSON.stringify(text).replace(
    /[\u007f-\u009f]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export type BriefCheck =
  | { ok: true }
  | { ok: false; reason: string; excerpt?: string };

/** Content checks on a brief that has already been read from one fd. */
export function checkBriefBytes(bytes: Uint8Array): BriefCheck {
  if (bytes.length < 1) return { ok: false, reason: "brief が空" };
  if (bytes.length > BRIEF_MAX_BYTES) {
    return { ok: false, reason: `brief が ${BRIEF_MAX_BYTES} バイトを超える` };
  }
  if (bytes.includes(0))
    return { ok: false, reason: "brief に NUL が含まれる" };
  if (bytes[0] === 0x2d) return { ok: false, reason: "brief の先頭が -" };
  const loaded = loadExposureRules();
  if (!loaded.ok) return { ok: false, reason: loaded.reason };
  const text = Buffer.from(bytes).toString("utf8");
  for (const shape of loaded.rules.secretShapes) {
    if (shape.pattern.test(text)) {
      return {
        ok: false,
        reason: `brief に秘密に見えるもの（${shape.name}）が含まれる`,
      };
    }
  }
  const at = ATTACHMENT_AT.exec(text);
  if (at !== null) {
    const start = Math.max(0, at.index - EXCERPT_RADIUS);
    return {
      ok: false,
      reason: "brief に添付に見える @ が含まれる",
      excerpt: quoteExcerpt(text.slice(start, at.index + 1 + EXCERPT_RADIUS)),
    };
  }
  return { ok: true };
}

export type ReadFileResult =
  | { ok: true; bytes: Buffer; sha256: string }
  | { ok: false; reason: string };

/**
 * Open once with O_NOFOLLOW (and O_NONBLOCK so a FIFO cannot hang the open),
 * check the fd, and read from that same fd.
 */
function readRegularFile(
  path: string,
  label: string,
  limits: { min: number; max: number; ownedBySelf: boolean },
): ReadFileResult {
  let fd: number;
  try {
    fd = openSync(path, fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK);
  } catch (e) {
    return {
      ok: false,
      reason:
        errnoCode(e) === "ELOOP"
          ? `${label} が symlink`
          : `${label} を開けない`,
    };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile())
      return { ok: false, reason: `${label} が通常ファイルでない` };
    if (limits.ownedBySelf && st.uid !== process.getuid?.()) {
      return { ok: false, reason: `${label} の所有者が自分でない` };
    }
    if (st.size < limits.min || st.size > limits.max) {
      return { ok: false, reason: `${label} の大きさが範囲外` };
    }
    const bytes = readFileSync(fd);
    return {
      ok: true,
      bytes,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  } catch {
    return { ok: false, reason: `${label} を読めない` };
  } finally {
    closeSync(fd);
  }
}

export type BriefLoad =
  | { ok: true; bytes: Buffer; text: string; sha256: string }
  | { ok: false; reason: string; excerpt?: string; sha256?: string };

/** Read the brief file once and run the content checks on those bytes. */
export function loadBrief(path: string): BriefLoad {
  const read = readRegularFile(path, "brief", {
    min: 1,
    max: BRIEF_MAX_BYTES,
    ownedBySelf: true,
  });
  if (!read.ok) return read;
  const check = checkBriefBytes(read.bytes);
  if (!check.ok) return { ...check, sha256: read.sha256 };
  return {
    ok: true,
    bytes: read.bytes,
    text: read.bytes.toString("utf8"),
    sha256: read.sha256,
  };
}

/** sha256 of the plan file (regular file, 1 MiB at most). */
export function hashPlanFile(
  path: string,
): { ok: true; sha256: string } | { ok: false; reason: string } {
  const read = readRegularFile(path, "plan", {
    min: 0,
    max: PLAN_MAX_BYTES,
    ownedBySelf: false,
  });
  return read.ok ? { ok: true, sha256: read.sha256 } : read;
}

// ---- launch directory -----------------------------------------------------

// ---- exposure rules (exposure-rules.json) ----------------------------------

/**
 * The read-deny list, the edit-deny extras, the names that may hold secrets and
 * the secret shapes live in exposure-rules.json next to this file: one source
 * for the offload entrance, opencode.jsonc (kept equal by a test) and, later,
 * the search tool. This module is imported by route and review as well, so the
 * file is read on first use, not at import: a missing or broken file refuses an
 * offload and leaves route working.
 *
 * readDeny is mirrored in opencode.jsonc. secretFilePatterns is the subset of
 * readDeny that names files which may hold secrets: the entrance refuses a work
 * tree containing one, because opencode's write tool reads a denied file before
 * its permission check refuses the write, so the deny list alone does not keep
 * the content from the agent. A fixed name list, not "every ignored or
 * untracked file", because .tmp/ and node_modules/ would refuse every tree.
 */
export type ExposureRules = {
  readDeny: readonly string[];
  editDenyExtra: readonly string[];
  /** readDeny followed by editDenyExtra. */
  editDeny: readonly string[];
  secretFilePatterns: readonly string[];
  secretShapes: readonly { name: string; pattern: RegExp }[];
  readDenyRes: readonly RegExp[];
  editDenyRes: readonly RegExp[];
  secretFileRes: readonly RegExp[];
};

export type RulesLoad =
  | { ok: true; rules: ExposureRules }
  | { ok: false; reason: string };

export const EXPOSURE_RULES_FILE = "exposure-rules.json";
const SHAPE_FLAGS = /^[imsu]*$/;

function stringList(value: unknown, name: string): string[] | string {
  if (!Array.isArray(value)) return `${name} が配列でない`;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item === "") {
      return `${name} に空でない文字列でない要素がある`;
    }
    out.push(item);
  }
  return out;
}

/** Validate parsed JSON into rules; every failure is a reason, never an empty rule. */
export function parseExposureRules(value: unknown): RulesLoad {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "規則の JSON がオブジェクトでない" };
  }
  const obj = value as Record<string, unknown>;
  if (obj.v !== 1) return { ok: false, reason: "規則の v が 1 でない" };
  const lists: Record<string, string[]> = {};
  for (const key of ["readDeny", "editDenyExtra", "secretFilePatterns"]) {
    const list = stringList(obj[key], key);
    if (typeof list === "string") return { ok: false, reason: list };
    lists[key] = list;
  }
  for (const key of ["readDeny", "secretFilePatterns"]) {
    if ((lists[key] as string[]).length === 0) {
      return { ok: false, reason: `${key} が空` };
    }
  }
  if (!Array.isArray(obj.secretShapes) || obj.secretShapes.length === 0) {
    return { ok: false, reason: "secretShapes が配列でないか空" };
  }
  const secretShapes: { name: string; pattern: RegExp }[] = [];
  for (const raw of obj.secretShapes as unknown[]) {
    const shape = raw as Record<string, unknown> | null;
    if (
      typeof shape !== "object" ||
      shape === null ||
      typeof shape.name !== "string" ||
      shape.name === "" ||
      typeof shape.pattern !== "string" ||
      shape.pattern === "" ||
      typeof shape.flags !== "string" ||
      !SHAPE_FLAGS.test(shape.flags)
    ) {
      return { ok: false, reason: "secretShapes の要素の形が違う" };
    }
    try {
      secretShapes.push({
        name: shape.name,
        pattern: new RegExp(shape.pattern, shape.flags),
      });
    } catch {
      return {
        ok: false,
        reason: `secretShapes の正規表現がコンパイルできない: ${shape.name}`,
      };
    }
  }
  const readDeny = lists.readDeny as string[];
  const editDenyExtra = lists.editDenyExtra as string[];
  const secretFilePatterns = lists.secretFilePatterns as string[];
  const editDeny = [...readDeny, ...editDenyExtra];
  return {
    ok: true,
    rules: {
      readDeny,
      editDenyExtra,
      editDeny,
      secretFilePatterns,
      secretShapes,
      readDenyRes: readDeny.map(globToRegExp),
      editDenyRes: editDeny.map(globToRegExp),
      secretFileRes: secretFilePatterns.map(globToRegExp),
    },
  };
}

let rulesMemo: RulesLoad | undefined;

/**
 * Read exposure-rules.json beside this module on the first call and keep the
 * result, success or failure, for the life of the process.
 */
export function loadExposureRules(): RulesLoad {
  if (rulesMemo !== undefined) return rulesMemo;
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readFileSync(join(import.meta.dirname, EXPOSURE_RULES_FILE), "utf8"),
    );
  } catch (e) {
    const code = errnoCode(e);
    rulesMemo = {
      ok: false,
      reason:
        code === "ENOENT"
          ? `${EXPOSURE_RULES_FILE} が無い`
          : `${EXPOSURE_RULES_FILE} を読めない（${code ?? "JSON として読めない"}）`,
    };
    return rulesMemo;
  }
  rulesMemo = parseExposureRules(parsed);
  return rulesMemo;
}

/** For callers that have already refused a failed load: throws if it failed. */
export function requireExposureRules(): ExposureRules {
  const loaded = loadExposureRules();
  if (!loaded.ok)
    throw new Error(`exposure rules unavailable: ${loaded.reason}`);
  return loaded.rules;
}

export const readDeny = (): readonly string[] =>
  requireExposureRules().readDeny;
export const editDenyExtra = (): readonly string[] =>
  requireExposureRules().editDenyExtra;
export const editDeny = (): readonly string[] =>
  requireExposureRules().editDeny;
export const secretFilePatterns = (): readonly string[] =>
  requireExposureRules().secretFilePatterns;

/**
 * Compile a permission pattern the way opencode's `Wildcard.match` does:
 * `*` and `**` both become `.*` (crossing `/`) and `?` one character.
 * Not a globstar: `**\/.env` needs a `/` before `.env`, so it misses the
 * worktree root, whose files opencode matches as bare relative paths. That
 * is why READ_DENY carries a root form next to each `**\/` pattern.
 */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "s");
}

/** True when the path (or something beneath it, if a directory) is denied. */
export function matchesDeny(relPath: string, kind: "read" | "edit"): boolean {
  const rules = requireExposureRules();
  const res = kind === "read" ? rules.readDenyRes : rules.editDenyRes;
  return res.some((re) => re.test(relPath) || re.test(`${relPath}/x`));
}

const SECRET_LIST_MAX = 5;

function isSecretFilePath(
  rules: ExposureRules,
  rel: string,
  mayHaveChildren: boolean,
): boolean {
  return rules.secretFileRes.some(
    (re) => re.test(rel) || (mayHaveChildren && re.test(`${rel}/x`)),
  );
}

const SKIPPED_ENTRIES = new Set([".git", "node_modules", ".tmp"]);
const SCAN_BUDGET_MS = 2000;
const PROJECT_CONFIG_NAMES = ["opencode.json", "opencode.jsonc", ".opencode"];
const CHEZMOI_REL = join(".local", "share", "chezmoi");

export type DirCheck =
  | { ok: true; realpath: string }
  | { ok: false; reason: string };

function within(parent: string, child: string): boolean {
  return (
    child === parent || child.startsWith(parent === "/" ? "/" : `${parent}/`)
  );
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check the directory opencode will start in: a git toplevel, not the home
 * directory or its ancestors, no hidden home subdirectory (except this
 * repo), no opencode project config in it or any ancestor, and no symlink
 * that leaves the tree or lands on a denied path, and no file whose name
 * may mean secrets (SECRET_FILE_PATTERNS).
 */
export function checkLaunchDir(opts: {
  dir: string;
  write: boolean;
  home?: string;
  budgetMs?: number;
  /** Verification script only: its fake trees hold fake secrets on purpose. Never set by the entrance. */
  allowSecretFiles?: boolean;
}): DirCheck {
  const loaded = loadExposureRules();
  if (!loaded.ok) {
    return { ok: false, reason: `規則を読めない: ${loaded.reason}` };
  }
  const rules = loaded.rules;
  const budgetMs = opts.budgetMs ?? SCAN_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  let dir: string;
  try {
    dir = realpathSync(opts.dir);
  } catch {
    return { ok: false, reason: "起動ディレクトリを解決できない" };
  }
  let home: string;
  try {
    home = realpathSync(opts.home ?? homedir());
  } catch {
    return { ok: false, reason: "home を解決できない" };
  }

  const gitEnv: Env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) gitEnv[k] = v;
  }
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: dir,
    env: gitEnv as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 5000,
  });
  if (top.status !== 0) {
    return {
      ok: false,
      reason: "git の作業ツリーでない（git rev-parse に失敗）",
    };
  }
  let toplevel: string;
  try {
    toplevel = realpathSync(top.stdout.trim());
  } catch {
    return { ok: false, reason: "git の toplevel を解決できない" };
  }
  if (toplevel !== dir) {
    return { ok: false, reason: "起動ディレクトリが git の toplevel でない" };
  }

  if (within(dir, home)) {
    return { ok: false, reason: "起動ディレクトリが home かその祖先" };
  }
  if (within(home, dir)) {
    const rel = relative(home, dir);
    const hidden = rel.split("/").some((s) => s.startsWith("."));
    if (hidden && !(rel === CHEZMOI_REL || rel.startsWith(`${CHEZMOI_REL}/`))) {
      return { ok: false, reason: "home の下の . で始まる dir は送らない" };
    }
  }

  for (let cur = dir; ;) {
    for (const name of PROJECT_CONFIG_NAMES) {
      if (cur === home && name === ".opencode") continue;
      if (exists(join(cur, name))) {
        return {
          ok: false,
          reason: `opencode の project 設定がある: ${join(cur, name)}`,
        };
      }
    }
    const parent = join(cur, "..");
    if (parent === cur) break;
    cur = parent;
  }

  const secretPaths: string[] = [];
  // .tmp/ is not checked for symlinks (it is read-denied as a whole) but is
  // still checked for secret names: the write tool reads before it is denied.
  const stack: { rel: string; namesOnly: boolean }[] = [
    { rel: "", namesOnly: false },
  ];
  while (stack.length > 0) {
    const { rel: relDir, namesOnly } = stack.pop() as {
      rel: string;
      namesOnly: boolean;
    };
    let entries;
    try {
      entries = readdirSync(join(dir, relDir), { withFileTypes: true });
    } catch {
      return { ok: false, reason: `読めない dir がある: ${relDir || "."}` };
    }
    for (const entry of entries) {
      if (Date.now() >= deadline) {
        return { ok: false, reason: "走査が時間切れ" };
      }
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (SKIPPED_ENTRIES.has(entry.name)) {
        if (entry.name === ".tmp" && entry.isDirectory()) {
          stack.push({ rel, namesOnly: true });
        }
        continue;
      }
      if (isSecretFilePath(rules, rel, !entry.isFile())) secretPaths.push(rel);
      if (namesOnly) {
        if (entry.isDirectory()) stack.push({ rel, namesOnly: true });
        continue;
      }
      if (entry.isSymbolicLink()) {
        let target: string;
        try {
          target = realpathSync(join(dir, rel));
        } catch {
          return { ok: false, reason: `壊れた symlink か循環: ${rel}` };
        }
        if (!within(dir, target) || target === dir) {
          return { ok: false, reason: `作業ツリーの外を指す symlink: ${rel}` };
        }
        const targetRel = relative(dir, target);
        if (matchesDeny(targetRel, "read")) {
          return {
            ok: false,
            reason: `読み取り不可のパスを指す symlink: ${rel}`,
          };
        }
        if (
          opts.write &&
          (matchesDeny(targetRel, "edit") || matchesDeny(rel, "edit"))
        ) {
          return {
            ok: false,
            reason: `書き込み不可のパスを指す symlink: ${rel}`,
          };
        }
      } else if (entry.isDirectory()) {
        stack.push({ rel, namesOnly: false });
      }
    }
  }
  if (secretPaths.length > 0 && !opts.allowSecretFiles) {
    return {
      ok: false,
      reason: `秘密を含みうるファイルがある: ${secretPaths.slice(0, SECRET_LIST_MAX).join(", ")}（作業ツリーから外すか、git-worktree-create で作った worktree を --dir に渡す）`,
    };
  }
  return { ok: true, realpath: dir };
}

// ---- child process: env, argv, log ----------------------------------------

const ENV_PASS = new Set([
  "PATH",
  "HOME",
  "LANG",
  "TERM",
  "TMPDIR",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
]);

/** The allowlisted environment for opencode. */
export function buildChildEnv(parent: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) {
    if (v === undefined) continue;
    if (ENV_PASS.has(k) || k.startsWith("LC_")) out[k] = v;
  }
  out.OPENCODE_DISABLE_CLAUDE_CODE = "1";
  // opencode otherwise refreshes its model catalog from models.opencode.ai,
  // a host outside the provider's allowed list, which the containment check
  // counts as a containment failure. The catalog bundled in the binary still
  // lists the opencode-go models, so allowing the host is not needed.
  out.OPENCODE_DISABLE_MODELS_FETCH = "1";
  return out;
}

/** argv for opencode: the brief is always the last, single element. */
export function buildOpencodeArgv(opts: {
  model: string;
  write: boolean;
  brief: string;
  variant?: OffloadVariant | null;
  /** Verification script only: JSON events and DEBUG logs. Never set by the entrance. */
  observe?: boolean;
}): string[] {
  return [
    "run",
    "--standalone",
    "--agent",
    offloadAgentName(opts.write),
    "-m",
    // opencode v2.2.0 has no --variant argument (it exits at once); a variant
    // is part of the model reference. The checks before this use opts.model
    // without the suffix.
    opts.variant != null ? `${opts.model}#${opts.variant}` : opts.model,
    "--auto",
    ...(opts.observe === true
      ? ["--format", "json", "--print-logs", "--log-level", "debug"]
      : []),
    opts.brief,
  ];
}

export type OffloadResult =
  | "spawned"
  | "args"
  | "brief"
  | "resolve"
  | "verify"
  | "dir"
  | "version"
  | "rules"
  | "owner";

export type LogFields = {
  at: string;
  result: OffloadResult;
  model: string | null;
  agent: string | null;
  dir: string | null;
  briefSha256: string | null;
  planSha256: string | null;
  /** The --exposure the launch was asked with; null when it could not be read. */
  exposure: Exposure | null;
};

export const LOG_LINE_MAX_BYTES = 4096;

/** One offload.log line; the brief text is never part of it. */
export function buildLogLine(fields: LogFields): string {
  const make = (f: LogFields) => `${JSON.stringify({ v: 1, ...f })}\n`;
  let line = make(fields);
  // JSON escaping can widen a long --dir; drop it rather than split the line.
  if (Buffer.byteLength(line) > LOG_LINE_MAX_BYTES) {
    line = make({ ...fields, dir: null });
  }
  return line;
}

// ---- record, executable and configuration ---------------------------------

const HEX64 = /^[0-9a-f]{64}$/;
const RECORD_MAX_BYTES = 1024 * 1024;
const CONFIG_FILES = ["opencode.json", "config.json", "config.jsonc"];
// `plugins` is not listed: verifyOffload decides it, because it needs the record.
const CONFIG_DIRS = [
  "plugin",
  "tool",
  "tools",
  "agent",
  "agents",
  "command",
  "commands",
  "mode",
  "modes",
  "skill",
  "skills",
];

export function offloadDirPath(env: Env): string {
  return join(resolveDataDir(env), OFFLOAD_DIR_NAME);
}

export function offloadRecordPath(env: Env): string {
  return join(offloadDirPath(env), "verified.json");
}

export function offloadLogPath(env: Env): string {
  return join(offloadDirPath(env), "offload.log");
}

/** Parse verified.json bytes; a broken record is reported, never repaired. */
export function parseVerifiedRecord(bytes: Buffer): RecordState {
  const rawSha256 = createHash("sha256").update(bytes).digest("hex");
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8"));
  } catch {
    return { kind: "broken", reason: "JSON として読めない" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { kind: "broken", reason: "オブジェクトでない" };
  }
  const o = value as Record<string, unknown>;
  if (typeof o.v !== "number")
    return { kind: "broken", reason: "v が数でない" };
  if (o.v !== 2) return { kind: "version", v: o.v };
  const broken = (field: string): RecordState => ({
    kind: "broken",
    reason: `${field} が欠けているか型が違う`,
  });
  if (typeof o.realpath !== "string" || !isAbsolute(o.realpath)) {
    return broken("realpath");
  }
  if (
    typeof o.executableSha256 !== "string" ||
    !HEX64.test(o.executableSha256)
  ) {
    return broken("executableSha256");
  }
  if (!Array.isArray(o.targets)) return broken("targets");
  const targets: { path: string; sha256: string }[] = [];
  for (const t of o.targets as unknown[]) {
    const tt = t as Record<string, unknown> | null;
    if (
      typeof tt !== "object" ||
      tt === null ||
      typeof tt.path !== "string" ||
      !isAbsolute(tt.path) ||
      typeof tt.sha256 !== "string" ||
      !HEX64.test(tt.sha256)
    ) {
      return broken("targets");
    }
    targets.push({ path: tt.path, sha256: tt.sha256 });
  }
  if (typeof o.version !== "string" || o.version.trim() === "") {
    return broken("version");
  }
  if (typeof o.configSha256 !== "string" || !HEX64.test(o.configSha256)) {
    return broken("configSha256");
  }
  if (!Array.isArray(o.rows) || o.rows.length === 0) return broken("rows");
  const rows: VerifiedRow[] = [];
  for (const r of o.rows as unknown[]) {
    const rr = r as Record<string, unknown> | null;
    if (
      typeof rr !== "object" ||
      rr === null ||
      typeof rr.model !== "string" ||
      rr.model === "" ||
      typeof rr.verifiedAt !== "string" ||
      Number.isNaN(Date.parse(rr.verifiedAt)) ||
      rows.some((x) => x.model === rr.model)
    ) {
      return broken("rows");
    }
    rows.push({ model: rr.model, verifiedAt: rr.verifiedAt });
  }
  return {
    kind: "ok",
    rawSha256,
    record: {
      v: 2,
      realpath: o.realpath,
      executableSha256: o.executableSha256,
      targets,
      version: o.version,
      configSha256: o.configSha256,
      rows,
    },
  };
}

/** Read and parse verified.json without judging it. */
export function readRecordState(env: Env): RecordState {
  const dir = offloadDirPath(env);
  try {
    const dst = lstatSync(dir);
    if (dst.isSymbolicLink() || !dst.isDirectory()) {
      return { kind: "broken", reason: "記録の dir が通常の dir でない" };
    }
  } catch (e) {
    return errnoCode(e) === "ENOENT"
      ? { kind: "missing" }
      : { kind: "broken", reason: "記録の dir を調べられない" };
  }
  let fd: number;
  try {
    fd = openSync(
      offloadRecordPath(env),
      fsc.O_RDONLY | fsc.O_NOFOLLOW | fsc.O_NONBLOCK,
    );
  } catch (e) {
    return errnoCode(e) === "ENOENT"
      ? { kind: "missing" }
      : { kind: "broken", reason: "記録を開けない" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > RECORD_MAX_BYTES) {
      return { kind: "broken", reason: "記録が通常ファイルでないか大きすぎる" };
    }
    return parseVerifiedRecord(readFileSync(fd));
  } catch {
    return { kind: "broken", reason: "記録を読めない" };
  } finally {
    closeSync(fd);
  }
}

/** sha256 of a file's content, read in chunks; null when unreadable. */
export function sha256File(
  path: string,
  opts: { noFollow?: boolean } = {},
): string | null {
  let fd: number;
  try {
    fd = openSync(
      path,
      fsc.O_RDONLY | (opts.noFollow === true ? fsc.O_NOFOLLOW : 0),
    );
  } catch {
    return null;
  }
  try {
    if (opts.noFollow === true && !fstatSync(fd).isFile()) return null;
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(1 << 16);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      hash.update(buf.subarray(0, n));
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Realpath of the first executable regular `opencode` on PATH, or null. */
export function findOpencode(env: Env): string | null {
  for (const dir of (env.PATH ?? "").split(":")) {
    if (dir === "" || !isAbsolute(dir)) continue;
    const candidate = join(dir, "opencode");
    try {
      accessSync(candidate, fsc.X_OK);
      const real = realpathSync(candidate);
      if (statSync(real).isFile()) return real;
    } catch {
      // try the next PATH entry
    }
  }
  return null;
}

// Entries opencode itself keeps under ~/.opencode. Anything else could be
// configuration it would load (plugin, tool, skill dirs are not all known by
// name), so the list is an allowlist, not a denylist.
const LEGACY_DIR_ALLOWED = new Set([
  "bin",
  "node_modules",
  "package.json",
  "package-lock.json",
  "bun.lock",
  ".gitignore",
]);
const PLUGIN_PACKAGE = "@opencode-ai/plugin";
const PINNED_PLUGIN_PACKAGE = "@opencode/plugin";
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
] as const;
// Fields that redirect where a package comes from or run code at install time.
const FORBIDDEN_PACKAGE_FIELDS = [
  "overrides",
  "resolutions",
  "scripts",
  "workspaces",
  "patchedDependencies",
  "trustedDependencies",
] as const;
const VERSION_BODY = String.raw`\d+(\.\d+){0,2}([-+][0-9A-Za-z.-]+)?`;
const PLAIN_SPEC = new RegExp(String.raw`^[\^~]?${VERSION_BODY}$`);
const BOUND_SPEC = new RegExp(String.raw`^(>=|<=|<|>)${VERSION_BODY}$`);

/** Allowlist for a dependency spec: a plain version, latest, or bound pairs. */
function isApprovedDependencySpec(spec: unknown): boolean {
  if (typeof spec !== "string") return false;
  if (spec === "latest" || PLAIN_SPEC.test(spec)) return true;
  const parts = spec.split(" ");
  return parts.length >= 2 && parts.every((x) => BOUND_SPEC.test(x));
}

/** Problems with one package.json next to an opencode config dir. */
function packageJsonProblems(path: string): string[] {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return [];
  }
  if (st.isSymbolicLink() || !st.isFile())
    return [`${path}: 通常のファイルでない`];
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return [`${path}: JSON として読めない`];
  }
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return [`${path}: オブジェクトでない`];
  const o = value as Record<string, unknown>;
  const problems: string[] = [];
  for (const f of FORBIDDEN_PACKAGE_FIELDS) {
    if (Object.hasOwn(o, f)) problems.push(`${path}: 欄 ${f} がある`);
  }
  for (const f of DEPENDENCY_FIELDS) {
    if (!Object.hasOwn(o, f)) continue;
    const deps = o[f];
    if (typeof deps !== "object" || deps === null || Array.isArray(deps)) {
      problems.push(`${path}: ${f} がオブジェクトでない`);
      continue;
    }
    for (const [name, spec] of Object.entries(deps)) {
      if (name === PLUGIN_PACKAGE) {
        if (!isApprovedDependencySpec(spec)) {
          problems.push(`${path}: 依存 ${name} の指定が許可の形でない`);
        }
      } else if (name === PINNED_PLUGIN_PACKAGE) {
        if (spec !== "2.2.0") {
          problems.push(`${path}: 依存 ${name} の指定が許可の形でない`);
        }
      } else {
        problems.push(`${path}: 依存 ${name}`);
      }
    }
  }
  return problems;
}

/** Configuration that is not in the record; each entry says where and why. */
export function findUnapprovedConfig(home: string): string[] {
  const base = join(home, ".config", "opencode");
  const found: string[] = [];
  for (const name of [...CONFIG_FILES, ...CONFIG_DIRS]) {
    const p = join(base, name);
    if (exists(p)) found.push(p);
  }
  const legacy = join(home, ".opencode");
  let entries: string[] = [];
  if (exists(legacy)) {
    if (lstatSync(legacy).isDirectory()) {
      try {
        entries = readdirSync(legacy);
      } catch {
        found.push(`${legacy}: 読めない`);
      }
    } else {
      found.push(`${legacy}: 通常のディレクトリでない`);
    }
  }
  for (const name of entries.sort()) {
    const p = join(legacy, name);
    if (!LEGACY_DIR_ALLOWED.has(name)) {
      found.push(p);
    } else if (name === "node_modules") {
      try {
        if (lstatSync(p).isSymbolicLink()) found.push(`${p}: symlink`);
      } catch {
        // vanished
      }
    }
  }
  found.push(
    ...packageJsonProblems(join(base, "package.json")),
    ...packageJsonProblems(join(legacy, "package.json")),
  );
  return found;
}

/**
 * List `~/.config/opencode/plugins` once. The directory is read and, when it
 * holds a single regular file, that file is hashed without following a link;
 * verifyOffload then decides from this one snapshot.
 */
export function readPluginsDir(dir: string): PluginsDirState {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return { kind: "absent" };
  }
  if (!st.isDirectory()) {
    return { kind: "unusable", reason: "通常のディレクトリでない" };
  }
  let dirents;
  try {
    dirents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { kind: "unusable", reason: "読めない" };
  }
  const entries = dirents
    .map((d) => ({
      name: d.name,
      regular: d.isFile(),
      sha256:
        dirents.length === 1 && d.isFile()
          ? sha256File(join(dir, d.name), { noFollow: true })
          : null,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { kind: "listing", entries };
}

/** Why the plugins directory is not the one recorded safe_grep file; null if it is. */
function pluginsDirProblem(
  inputs: OffloadInputs,
  targets: readonly { path: string; sha256: string }[],
): string | null {
  const state = inputs.pluginsDir;
  if (state.kind === "absent") return null;
  const dir = dirname(inputs.pluginFilePath);
  if (state.kind === "unusable") return `${dir}: ${state.reason}`;
  const [only] = state.entries;
  if (only === undefined || state.entries.length !== 1) {
    const names = state.entries.map((e) => e.name).join(", ");
    return `${dir}: ファイルがちょうど 1 つでない（${names || "空"}）`;
  }
  if (only.name !== SEARCH_TOOL_FILE || !only.regular) {
    return `${join(dir, only.name)}: 許可するのは通常のファイル ${SEARCH_TOOL_FILE} だけ`;
  }
  const recorded = targets.some(
    (t) => t.path === inputs.pluginFilePath && t.sha256 === only.sha256,
  );
  if (only.sha256 === null || !recorded) {
    return `${inputs.pluginFilePath}: ハッシュが記録に無い`;
  }
  return null;
}

/** Gather everything verifyOffload compares. Starts nothing. */
export function collectOffloadInputs(env: Env): OffloadInputs {
  const home = env.HOME ?? homedir();
  const realpath = findOpencode(env);
  const record = readRecordState(env);
  const base = join(home, ".config", "opencode");
  const targetSha256: Record<string, string | null> = {};
  if (record.kind === "ok") {
    for (const t of record.record.targets)
      targetSha256[t.path] = sha256File(t.path);
  }
  return {
    realpath,
    executableSha256: realpath === null ? null : sha256File(realpath),
    targetSha256,
    configSha256: sha256File(
      join(home, ".config", "opencode", "opencode.jsonc"),
    ),
    foundConfigPaths: findUnapprovedConfig(home),
    pluginFilePath: join(base, "plugins", SEARCH_TOOL_FILE),
    pluginsDir: readPluginsDir(join(base, "plugins")),
    record,
    ...collectAuthInputs(env),
  };
}

export type VerifyResult =
  | { ok: true; models: string[] }
  | {
      ok: false;
      check: "resolve" | "verify";
      reason: string;
      recovery: string[];
    };

/**
 * Compare the inputs with the verification record. A missing opencode is
 * reported as `resolve` before the record is looked at. Throws if the
 * destination tables are malformed (an implementation error, not a verdict).
 */
export function verifyOffload(inputs: OffloadInputs): VerifyResult {
  if (inputs.realpath === null) {
    return {
      ok: false,
      check: "resolve",
      reason: "PATH に opencode が無い",
      recovery: [],
    };
  }
  const refuse = (
    reason: string,
    recovery: string[] = [VERIFY_RECOVERY],
  ): VerifyResult => ({
    ok: false,
    check: "verify",
    reason,
    recovery,
  });
  const state = inputs.record;
  if (state.kind === "missing") return refuse("確認済みの記録が無い");
  if (state.kind === "broken") return refuse(`壊れた記録: ${state.reason}`);
  if (state.kind === "version") {
    return refuse(`形式の版が違う記録（v=${state.v}）`);
  }
  const record = state.record;
  if (record.realpath !== inputs.realpath) {
    return refuse("opencode の realpath が記録と違う");
  }
  if (record.executableSha256 !== inputs.executableSha256) {
    return refuse("opencode の実行ファイルが記録と違う");
  }
  for (const t of record.targets) {
    if (inputs.targetSha256[t.path] !== t.sha256) {
      return refuse(
        t.path === inputs.pluginFilePath
          ? `検索ツールのファイルが記録と違う: ${t.path}`
          : `launcher の実体が記録と違う: ${t.path}`,
      );
    }
  }
  if (record.configSha256 !== inputs.configSha256) {
    return refuse("opencode.jsonc が記録と違う");
  }
  if (inputs.foundConfigPaths.length > 0) {
    return refuse(
      `記録に無い opencode の設定がある: ${inputs.foundConfigPaths.join(", ")}`,
    );
  }
  const pluginsProblem = pluginsDirProblem(inputs, record.targets);
  if (pluginsProblem !== null) {
    return refuse(`記録に無い opencode の設定がある: ${pluginsProblem}`);
  }
  const auth = verifyAuthProviders(inputs);
  if (!auth.ok) return refuse(auth.reason, auth.recovery);
  const models = usableRows(record.rows, auth.providers).map((r) => r.model);
  if (models.length === 0) {
    return refuse("使える model の行が記録に無い");
  }
  return { ok: true, models };
}

/** Models that need no stored credential (the free tier). */
const FREE_MODELS: ReadonlySet<string> = new Set(
  FREE_DESTINATIONS.flatMap((d) => (d.match.model ? [d.match.model] : [])),
);

/**
 * Rows a run may use: the model's provider (the part before the first `/`)
 * must hold a stored credential now. A free-tier model needs none.
 */
export function usableRows(
  rows: readonly VerifiedRow[],
  authProviders: readonly string[],
): VerifiedRow[] {
  const present = new Set(authProviders);
  return rows.filter(
    (r) => FREE_MODELS.has(r.model) || present.has(r.model.split("/")[0] ?? ""),
  );
}

/** The base keys whose value differs between two bases. */
export function recordBaseDiff(a: RecordBase, b: RecordBase): string[] {
  const diff: string[] = [];
  if (a.realpath !== b.realpath) diff.push("realpath");
  if (a.executableSha256 !== b.executableSha256) diff.push("executableSha256");
  if (a.version !== b.version) diff.push("version");
  if (a.configSha256 !== b.configSha256) diff.push("configSha256");
  const at = JSON.stringify(
    [...a.targets].sort((x, y) => x.path.localeCompare(y.path)),
  );
  const bt = JSON.stringify(
    [...b.targets].sort((x, y) => x.path.localeCompare(y.path)),
  );
  if (at !== bt) diff.push("targets");
  return diff;
}

/** A record with `model` added, or its row replaced. Pure. */
export function upsertRow(
  record: VerifiedRecord,
  model: string,
  now: Date,
): VerifiedRecord {
  const row = { model, verifiedAt: now.toISOString() };
  const rows = record.rows.some((r) => r.model === model)
    ? record.rows.map((r) => (r.model === model ? row : r))
    : [...record.rows, row];
  return { ...record, rows };
}

/** A record without the row of `model`, or null when no row remains. Pure. */
export function removeRow(
  record: VerifiedRecord,
  model: string,
): VerifiedRecord | null {
  const rows = record.rows.filter((r) => r.model !== model);
  return rows.length === 0 ? null : { ...record, rows };
}

/** The shared base of a record, from the inputs of the verification run. */
export function buildRecordBase(opts: {
  inputs: OffloadInputs;
  version: string;
  targets: { path: string; sha256: string }[];
}): RecordBase {
  const { inputs } = opts;
  if (
    inputs.realpath === null ||
    inputs.executableSha256 === null ||
    inputs.configSha256 === null
  ) {
    throw new Error("cannot build a record: opencode or its config is missing");
  }
  return {
    realpath: inputs.realpath,
    executableSha256: inputs.executableSha256,
    targets: opts.targets.map((t) => ({ path: t.path, sha256: t.sha256 })),
    version: opts.version.trim(),
    configSha256: inputs.configSha256,
  };
}

/** Build a record with one row per model, all verified at `now`. */
export function buildVerifiedRecord(opts: {
  inputs: OffloadInputs;
  version: string;
  models: string[];
  targets: { path: string; sha256: string }[];
  now: Date;
}): VerifiedRecord {
  return {
    v: 2,
    ...buildRecordBase(opts),
    rows: opts.models.map((model) => ({
      model,
      verifiedAt: opts.now.toISOString(),
    })),
  };
}

// ---- entry ----------------------------------------------------------------

const VERSION_TIMEOUT_MS = 10_000;
const RUN_TIMEOUT_MS = 30 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const IGNORED_LINES_MAX = 50;
const READ_DIFF_LINE =
  "テスト・install・git の hook を走らせる前に、全差分を読む";

/**
 * A test-only knob that can only shorten a limit: a longer or malformed value
 * falls back to the default, so the environment cannot extend how long a
 * delegated opencode may run.
 */
function shortenOnly(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || !/^\d{1,12}$/.test(raw)) return fallback;
  const n = Number(raw);
  return n >= 1 && n < fallback ? n : fallback;
}

/**
 * Write verified.json. The record is parsed back first so a broken one never
 * lands; the file is renamed into place so readers see all or nothing.
 */
export function writeVerifiedRecord(env: Env, record: unknown): void {
  const bytes = Buffer.from(`${JSON.stringify(record, null, 2)}\n`);
  const parsed = parseVerifiedRecord(bytes);
  if (parsed.kind !== "ok") {
    throw new Error(
      `verified record is not valid: ${parsed.kind === "broken" ? parsed.reason : parsed.kind}`,
    );
  }
  const dataDir = resolveDataDir(env);
  mkdirSync(join(dataDir, ".."), { recursive: true });
  ensureOwnedDir(dataDir);
  const dir = offloadDirPath(env);
  ensureOwnedDir(dir);
  const tmp = join(dir, `.verified.json.${process.pid}.${Date.now()}.tmp`);
  const fd = openSync(
    tmp,
    fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      writeSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, offloadRecordPath(env));
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone
    }
    throw e;
  }
}

/** Remove verified.json; absent is fine, any other failure throws. */
export function deleteVerifiedRecord(env: Env): void {
  try {
    unlinkSync(offloadRecordPath(env));
  } catch (e) {
    if (errnoCode(e) !== "ENOENT") throw e;
  }
}

/**
 * Add (or refresh) the row of `model`. The record is read again first: rows of
 * other models are kept when its base equals `base`; otherwise it is replaced
 * by a record holding this one row, since no old row is usable under another
 * base.
 */
export function upsertVerifiedRow(
  env: Env,
  base: RecordBase,
  model: string,
  now: Date,
): VerifiedRecord {
  const state = readRecordState(env);
  const current: VerifiedRecord | null =
    state.kind === "ok" && recordBaseDiff(state.record, base).length === 0
      ? state.record
      : null;
  const next = current
    ? upsertRow(current, model, now)
    : {
        v: 2 as const,
        ...base,
        rows: [{ model, verifiedAt: now.toISOString() }],
      };
  writeVerifiedRecord(env, next);
  return next;
}

/**
 * Remove the row of `model` (re-reading the record first). Nothing else is
 * touched; the file goes away when no row is left. A record that cannot be
 * read is left alone. Returns whether a row was removed.
 */
export function removeVerifiedRow(env: Env, model: string): boolean {
  const state = readRecordState(env);
  if (state.kind !== "ok") return false;
  if (!state.record.rows.some((r) => r.model === model)) return false;
  const next = removeRow(state.record, model);
  if (next === null) deleteVerifiedRecord(env);
  else writeVerifiedRecord(env, next);
  return true;
}

/** Append one JSON line to offload.log; returns an error text or null. */
function appendOffloadLog(env: Env, fields: LogFields): string | null {
  try {
    const dataDir = resolveDataDir(env);
    mkdirSync(join(dataDir, ".."), { recursive: true });
    ensureOwnedDir(dataDir);
    ensureOwnedDir(offloadDirPath(env));
    const fd = openSync(
      offloadLogPath(env),
      fsc.O_WRONLY | fsc.O_APPEND | fsc.O_CREAT | fsc.O_NOFOLLOW,
      0o600,
    );
    try {
      writeSync(fd, buildLogLine(fields));
    } finally {
      closeSync(fd);
    }
    return null;
  } catch (e) {
    return errnoCode(e) ?? (e as Error).name;
  }
}

function inertLine(text: string): string {
  return Array.from(text, (ch) => {
    const c = ch.charCodeAt(0);
    return c < 0x20 || (c >= 0x7f && c <= 0x9f) ? "?" : ch;
  }).join("");
}

/** Changed paths after a --write run, with ignored entries summarised. */
function writeChangeReport(dir: string): string[] {
  const gitEnv: Env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("GIT_")) gitEnv[k] = v;
  }
  const lines: string[] = [];
  const r = spawnSync("git", ["status", "--porcelain", "-uall", "--ignored"], {
    cwd: dir,
    env: gitEnv as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status === 0) {
    const all = r.stdout.split("\n").filter((l) => l !== "");
    const ignored = all.filter((l) => l.startsWith("!! "));
    const rest = all.filter((l) => !l.startsWith("!! "));
    lines.push(...rest.map(inertLine));
    if (ignored.length <= IGNORED_LINES_MAX) {
      lines.push(...ignored.map(inertLine));
    } else {
      const counts = new Map<string, number>();
      for (const l of ignored) {
        const top = l.slice(3).replace(/^"/, "").split("/")[0] ?? "";
        counts.set(top, (counts.get(top) ?? 0) + 1);
      }
      for (const [top, n] of counts)
        lines.push(inertLine(`!! ${top}/ ほか ${n} 件`));
    }
  } else {
    lines.push("(git status に失敗したので変わったパスは出せない)");
  }
  return [
    "delegation offload: --write の後の変わったパス（git status）:",
    ...(lines.length > 0 ? lines : ["(変わったパスは無い)"]),
    READ_DIFF_LINE,
  ];
}

function signalExitCode(signal: NodeJS.Signals | null, code: number | null) {
  if (code !== null) return code;
  return 128 + (signal === null ? 0 : (osConstants.signals[signal] ?? 0));
}

/**
 * Run the offload entry: check, log, start opencode, wait. Returns the exit
 * code. Refusals are always exit code 1 with one offload.log line.
 */
export async function runOffload(
  argv: readonly string[],
  ctx: {
    env: Env;
    cwd: string;
    /** Test injection for the private-ok owner check; the entry point passes none. */
    owner?: Pick<OwnerCheckOptions, "gh" | "timeoutMs" | "now" | "uid">;
  },
): Promise<number> {
  const { env } = ctx;
  const parsed = parseOffloadArgs(argv, { cwd: ctx.cwd, env });
  const fields: LogFields = {
    at: new Date().toISOString(),
    result: "args",
    model: parsed.model,
    agent: null,
    dir: null,
    briefSha256: null,
    planSha256: null,
    exposure: parsed.exposure,
  };
  const err = (text: string) => process.stderr.write(`${text}\n`);

  const refuse = (
    result: OffloadResult,
    reason: string,
    extra: string[] = [],
    ownerReason: string | null = null,
  ): number => {
    // reason and extra can carry file names or brief text, so they cannot
    // start a line of their own: the only line a caller reads by shape is
    // ownerReason, which this function writes from a closed set.
    err(`delegation offload: 拒否（${result}）: ${inertLine(reason)}`);
    for (const line of extra) err(inertLine(line));
    if (ownerReason !== null) err(`reason=${ownerReason}`);
    const failed = appendOffloadLog(env, { ...fields, result });
    if (failed !== null) {
      err(`delegation offload: offload.log に書けなかった（${failed}）`);
    }
    return 1;
  };

  if (!parsed.ok) return refuse("args", parsed.reason);
  const args = parsed.args;
  const harness = args.harness ?? (env.CODEX_THREAD_ID ? "codex" : "claude");
  const session =
    args.session ??
    (harness === "codex" ? env.CODEX_THREAD_ID : env.CLAUDE_CODE_SESSION_ID);
  if (harness === "codex" && !isToolUseId(session))
    return refuse(
      "args",
      "Codex の実行には --session または CODEX_THREAD_ID が要る",
    );
  fields.agent = offloadAgentName(args.write);
  fields.dir = args.dir;

  // Before the first check that reads a rule: a rules file that is missing or
  // broken refuses the launch instead of passing with empty rules.
  const rules = loadExposureRules();
  if (!rules.ok) return refuse("rules", rules.reason);

  const brief = loadBrief(args.briefFile);
  if (brief.sha256 !== undefined) fields.briefSha256 = brief.sha256;
  if (!brief.ok) {
    return refuse(
      "brief",
      brief.reason,
      brief.excerpt === undefined ? [] : [`  抜粋: ${brief.excerpt}`],
    );
  }
  if (args.plan !== null) {
    const plan = hashPlanFile(args.plan);
    if (!plan.ok) return refuse("brief", plan.reason);
    fields.planSha256 = plan.sha256;
  }

  const inputs = collectOffloadInputs(env);
  let verdict: VerifyResult;
  try {
    verdict = verifyOffload(inputs);
  } catch {
    return refuse("verify", "照合中に例外が起きた");
  }
  const withModel = (lines: string[]) =>
    lines.map((l) => l.replaceAll("<model>", args.model));
  if (!verdict.ok) {
    return refuse(verdict.check, verdict.reason, withModel(verdict.recovery));
  }
  if (!verdict.models.includes(args.model)) {
    return refuse(
      "verify",
      "確認済みの記録にこの model が無い",
      withModel([VERIFY_RECOVERY]),
    );
  }
  const realpath = inputs.realpath as string;
  const recorded = inputs.record.kind === "ok" ? inputs.record : null;
  if (recorded === null) return refuse("verify", "記録を読めない");

  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "offload-version-")));
  let versionRun;
  try {
    versionRun = spawnSync(realpath, ["--version"], {
      cwd: scratch,
      env: buildChildEnv(env),
      encoding: "utf8",
      timeout: VERSION_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const printed = (versionRun.stdout ?? "").trim();
  if (versionRun.status !== 0 || printed === "") {
    return refuse(
      "version",
      "opencode --version が使えない（終了コードが 0 でないか出力が空）",
      withModel([VERIFY_RECOVERY]),
    );
  }
  if (printed !== recorded.record.version) {
    // Remove the record only if it is still the bytes that were verified.
    try {
      const now = createHash("sha256")
        .update(readFileSync(offloadRecordPath(env)))
        .digest("hex");
      if (now === recorded.rawSha256) unlinkSync(offloadRecordPath(env));
    } catch {
      // already gone or unreadable: nothing to remove
    }
    return refuse(
      "version",
      "opencode の版が記録と違う",
      withModel([VERIFY_RECOVERY]),
    );
  }

  const launch = checkLaunchDir({ dir: args.dir, write: args.write });
  if (!launch.ok) return refuse("dir", launch.reason);

  // Only a private-ok launch sends non-public content, so only it needs to
  // know whose repository this is. launch.realpath is the one root both the
  // check and the spawn below use.
  if (parsed.exposure === "private-ok") {
    const owner = await checkRepoOwner({
      root: launch.realpath,
      env,
      ...ctx.owner,
    });
    if (!owner.ok) return refuse("owner", owner.detail, [], owner.reason);
  }

  let recheck: VerifyResult;
  try {
    recheck = verifyOffload(collectOffloadInputs(env));
  } catch {
    return refuse("verify", "起動直前の再照合中に例外が起きた");
  }
  if (!recheck.ok) {
    return refuse(
      "verify",
      `起動直前の再照合に失敗: ${recheck.reason}`,
      withModel(recheck.recovery),
    );
  }
  if (!recheck.models.includes(args.model)) {
    return refuse(
      "verify",
      "起動直前の再照合で確認済みの記録にこの model が無い",
      withModel([VERIFY_RECOVERY]),
    );
  }

  const failed = appendOffloadLog(env, { ...fields, result: "spawned" });
  if (failed !== null) {
    err(
      `delegation offload: offload.log に書けないので起動しない（${failed}）`,
    );
    return 1;
  }

  const runTimeout = shortenOnly(
    env,
    "DELEGATION_OFFLOAD_TIMEOUT_MS",
    RUN_TIMEOUT_MS,
  );
  const grace = shortenOnly(
    env,
    "DELEGATION_OFFLOAD_KILL_GRACE_MS",
    KILL_GRACE_MS,
  );
  // Claude's Mod owns its pending row. Codex has no such Mod, so the
  // entrance records only that caller; no prompt or brief enters the ledger.
  const startedAt = new Date();
  const store = harness === "codex" ? openStore(env) : null;
  let pending: Pending | null = null;
  if (store !== null && session !== undefined) {
    const id = newDelegationId(store, ledgerIds(readLedger(store).rows));
    pending = {
      v: 1,
      id,
      openedAt: startedAt.toISOString(),
      sessionId: session,
      toolUseId: `offload-${id}`,
      harness: "opencode",
      invocation: ["delegation", "offload"],
      model: args.model,
      effort: args.variant ?? "unknown",
      agentId: null,
      closedAt: null,
      endReason: null,
      durationMs: null,
    };
    if (!createPending(store, pending))
      throw new Error("could not create offload pending");
    err(`[delegation] ${id} (opencode/${args.model}) 開始`);
  }
  let code: number;
  try {
    code = await new Promise<number>((resolve) => {
      const child = spawn(
        realpath,
        buildOpencodeArgv({
          model: args.model,
          write: args.write,
          brief: brief.text,
          variant: args.variant,
        }),
        {
          cwd: launch.realpath,
          env: buildChildEnv(env),
          shell: false,
          detached: true,
          stdio: "inherit",
        },
      );
      let forced: number | null = null;
      let settled = false;
      const timers: NodeJS.Timeout[] = [];
      const killGroup = (signal: NodeJS.Signals) => {
        if (child.pid === undefined) return;
        try {
          process.kill(-child.pid, signal);
        } catch {
          // the group is already gone
        }
      };
      const terminate = (signal: NodeJS.Signals, exitCode: number) => {
        if (forced !== null) return;
        forced = exitCode;
        killGroup(signal);
        timers.push(setTimeout(() => killGroup("SIGKILL"), grace));
      };
      const forwarded: [NodeJS.Signals, number][] = [
        ["SIGINT", 130],
        ["SIGTERM", 143],
        ["SIGHUP", 129],
      ];
      for (const [signal, exitCode] of forwarded) {
        process.on(signal, () => terminate(signal, exitCode));
      }
      timers.push(setTimeout(() => terminate("SIGTERM", 124), runTimeout));
      const finish = (exitCode: number) => {
        if (settled) return;
        settled = true;
        for (const t of timers) clearTimeout(t);
        resolve(exitCode);
      };
      child.on("error", (e) => {
        err(
          `delegation offload: opencode を起動できなかった（${errnoCode(e) ?? e.name}）`,
        );
        finish(1);
      });
      child.on("exit", (status, signal) => {
        if (forced !== null) killGroup("SIGKILL");
        finish(forced ?? signalExitCode(signal, status));
      });
    });
  } catch (error) {
    err("delegation offload: 起動処理中に例外が起きた。終了情報を記録する");
    if (store !== null && pending !== null) {
      updatePending(store, pending.id, (p) => ({
        ...p,
        closedAt: new Date().toISOString(),
        endReason: "error",
        durationMs: Date.now() - startedAt.getTime(),
      }));
    }
    throw error;
  }
  if (store !== null && pending !== null) {
    updatePending(store, pending.id, (p) => ({
      ...p,
      closedAt: new Date().toISOString(),
      endReason:
        code === 0
          ? "answer"
          : code === 124 || code >= 128
            ? "aborted"
            : "error",
      durationMs: Date.now() - startedAt.getTime(),
    }));
    err(
      `[delegation] ${pending.id} (opencode/${args.model}) 完了。採否を delegation record で記録`,
    );
  }

  if (args.write) {
    for (const line of writeChangeReport(launch.realpath)) err(line);
  }
  return code;
}
