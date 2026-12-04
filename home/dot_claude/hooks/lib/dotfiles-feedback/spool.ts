import { constants } from "node:fs";
import { dirname, join } from "node:path";
import type {
  FeedbackArea,
  FeedbackDeps,
  FeedbackDestinationStamp,
  FeedbackFs,
  FeedbackHoldReason,
  FeedbackRedirect,
} from "./deps.ts";
import {
  hasSourceRepoKey,
  isDestinationStamp,
  isFeedbackId,
  parseStoredFeedback,
  sameFeedbackItem,
  serializeStored,
  storedVersion,
  type FeedbackItemV1,
} from "./item.ts";
import { hasCode, unlinkIfPresent } from "./lock.ts";
import { privateOriginHost } from "./redirect-terms.ts";
import { atomicWrite, openRetry, type RetryDeps } from "./retry.ts";
import {
  DESTINATION_ID_PATTERN,
  PERSONAL_DESTINATION_ID,
} from "../agent-collection/types.ts";
import {
  CACHE_TEMP_RANDOM_BYTES,
  CLAIM_STALE_MS,
  DAY_MS,
  FAILED_RETENTION_MS,
  FEEDBACK_DESTINATIONS_DIR,
  MACHINE_NAME_PATTERN,
  MAX_SENT_LINES,
  MAX_HELD,
  MAX_PENDING_PER_ORIGIN,
  MAX_VM_FAILED_ITEMS,
  MAX_VM_UNSUPPORTED_ITEMS,
  SCHEMA_VERSION,
  VM_ID_PATTERN,
} from "./constants.ts";

export type SpoolDeps = Omit<RetryDeps, "fs"> &
  Pick<FeedbackDeps, "uid"> & {
    fs: Pick<
      FeedbackFs,
      | "open"
      | "readFile"
      | "rename"
      | "link"
      | "unlink"
      | "lstat"
      | "mkdir"
      | "readdir"
      | "rmdir"
      | "utimes"
    >;
  };
export type ClaimedItem = { id: string; nonce: string };
export type Spool = Awaited<ReturnType<typeof openSpool>>;

// ---- plan-5 T1: 宛先ごとの領域 ----------------------------------------------
// 旧 root 直下は既存個人用の legacy 領域としてそのまま読む。宛先は root の下の
// destinations/<id>/ に分け、pending/held/failed/sent/state を共有しない。

export type AreaRoot =
  | { ok: true; root: string }
  | { ok: false; reason: "invalid-destination-id" };

export const legacyArea: FeedbackArea = { kind: "legacy" };

export function destinationArea(
  destination: FeedbackDestinationStamp,
): FeedbackArea {
  return { kind: "destination", destination };
}

// 同じ id で repo を変えても領域は id だけで決まる（旧状態を保留し、新旧を暗黙に共用しない）。
// どの route の item かは封筒の policyHash で見分ける。
export function feedbackAreaRoot(root: string, area: FeedbackArea): AreaRoot {
  if (area.kind === "legacy") return { ok: true, root };
  const id = area.destination.id;
  if (!DESTINATION_ID_PATTERN.test(id))
    return { ok: false, reason: "invalid-destination-id" };
  return { ok: true, root: join(root, FEEDBACK_DESTINATIONS_DIR, id) };
}

export type SentEntry = {
  id: string;
  issue: number;
  at: string;
  destination: FeedbackDestinationStamp | null;
};

// 保留の書き込み結果。exists は中身が同じで既にある、conflict は同じ id の別の中身がある。
export type HoldWrite = "written" | "exists" | "conflict" | "full";

// 宛先の領域を開くときは、新しく足した名前空間の親（legacy の base root と destinations/）を
// 先に検査する。symlink を辿って外側にディレクトリを作らない・書き込まない。
function namespaceParents(root: string, area: FeedbackArea): string[] {
  if (area.kind === "legacy") return [];
  const destinationsDir = dirname(root);
  return [dirname(destinationsDir), destinationsDir];
}

// 領域と置き場所の対応。宛先の封筒を別の領域や旧領域へ書かないための検査に使う。
function areaMatchesRoot(root: string, area: FeedbackArea): boolean {
  const segments = root.split(/[\\/]/).filter((part) => part !== "");
  const last = segments[segments.length - 1] ?? "";
  const parent = segments[segments.length - 2] ?? "";
  return area.kind === "legacy"
    ? parent !== FEEDBACK_DESTINATIONS_DIR
    : parent === FEEDBACK_DESTINATIONS_DIR && last === area.destination.id;
}
export type VmFailedReason = "invalid" | "unsupported-version";
export type VmFailedWrite = "written" | "exists" | "full";
export type VmFailedFound = { machine: string; path: string; text: string };

// VM の分の pending/ が枠に満ちている。呼び出し側が文言ではなく型で見分ける。
export class PendingFullError extends Error {
  constructor() {
    super("dotfiles-feedback: pending full");
    this.name = "PendingFullError";
  }
}
export type LocalPlace = "pending" | "sending" | "held" | "failed";
export type LocalEntry = {
  id: string;
  place: LocalPlace;
  title: string | null;
  reason?: string;
  daysUntilDeleted?: number;
};
// flush.lock の解放関数。掃除は flush と並べないので、持っている印として受ける。
// 偽の関数を渡せば呼べるため、lock を持つ証明ではなく呼び出し側の取り違えを防ぐ補助である。
export type FlushLockHeld = () => Promise<void>;

// failed/ 直下の vm- で始まる名前のうち、machine ごとのディレクトリだけ。
// flush で恒久的に失敗した VM 由来の件は failed/vm-<hex>.json というファイルで、これはディレクトリではない。
function isVmDirName(name: string): boolean {
  return (
    name.startsWith("vm-") &&
    !(name.endsWith(".json") && VM_ID_PATTERN.test(name.slice(0, -5)))
  );
}

export async function openSpool(
  root: string,
  deps: SpoolDeps,
  area: FeedbackArea = legacyArea,
) {
  const { fs } = deps;
  // 開く前に、宛先と置き場所の取り違えを止める（安全でないパスへは 1 件も書かない）。
  if (area.kind === "destination" && !isDestinationStamp(area.destination))
    throw new Error("dotfiles-feedback: invalid destination");
  if (!areaMatchesRoot(root, area))
    throw new Error("dotfiles-feedback: destination area mismatch");
  const directories = [
    // 宛先の領域では、追加した親（base root と destinations/）から順に検査する。
    // 既存のものはすべて検査し終えるまで 1 つも作らない。
    ...namespaceParents(root, area),
    root,
    ...["pending", "held", "sending", "failed", "state"].map((name) =>
      join(root, name),
    ),
  ];
  async function safeDirectory(path: string): Promise<boolean> {
    try {
      const stat = await fs.lstat(path);
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        stat.uid !== deps.uid ||
        (stat.mode & 0o077) !== 0
      )
        throw new Error("dotfiles-feedback: unsafe spool directory");
      return true;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return false;
      console.error("dotfiles-feedback: directory validation failed");
      throw error;
    }
  }
  // Validate every existing directory before creating any missing directory.
  const missing: string[] = [];
  for (const path of directories)
    if (!(await safeDirectory(path))) missing.push(path);
  if (!missing.includes(join(root, "failed"))) {
    for (const name of await fs.readdir(join(root, "failed"))) {
      if (isVmDirName(name)) await safeDirectory(join(root, "failed", name));
    }
  }
  for (const path of missing) {
    await fs.mkdir(path, { mode: 0o700, recursive: true });
    await safeDirectory(path);
  }
  const retry = openRetry(root, deps);
  const nonce = () =>
    Buffer.from(deps.randomBytes(CACHE_TEMP_RANDOM_BYTES)).toString("hex");
  const check = (id: string) => {
    if (!isFeedbackId(id)) throw new Error("dotfiles-feedback: invalid id");
  };
  // 旧領域では、承認済みの差し替えに使う personal の封筒だけを許す。
  function stampFor(
    destination: FeedbackDestinationStamp | undefined,
  ): FeedbackDestinationStamp | null {
    if (area.kind === "legacy") {
      if (
        destination !== undefined &&
        (!isDestinationStamp(destination) ||
          destination.id !== PERSONAL_DESTINATION_ID)
      )
        throw new Error("dotfiles-feedback: destination on legacy area");
      return destination ?? null;
    }
    if (destination === undefined)
      throw new Error("dotfiles-feedback: destination required");
    if (!isDestinationStamp(destination))
      throw new Error("dotfiles-feedback: invalid destination");
    if (destination.id !== area.destination.id)
      throw new Error("dotfiles-feedback: destination mismatch");
    return destination;
  }
  const itemPath = (dir: string, id: string) => {
    check(id);
    return join(root, dir, `${id}.json`);
  };
  const claimPath = (claimed: ClaimedItem) => {
    check(claimed.id);
    if (!/^[0-9a-f]+$/.test(claimed.nonce))
      throw new Error("dotfiles-feedback: invalid nonce");
    return join(root, "sending", `${claimed.id}.${claimed.nonce}.json`);
  };
  const filenameId = (name: string) => {
    const id = name.endsWith(".json") ? name.slice(0, -5) : "";
    return isFeedbackId(id) ? id : null;
  };
  const claimedName = (name: string): ClaimedItem | null => {
    const match = /^(.*)\.([0-9a-f]+)\.json$/.exec(name);
    return match && isFeedbackId(match[1] ?? "")
      ? { id: match[1]!, nonce: match[2]! }
      : null;
  };
  async function exists(path: string) {
    try {
      await fs.lstat(path);
      return true;
    } catch (error) {
      if (hasCode(error, "ENOENT")) return false;
      console.error("dotfiles-feedback: stat failed");
      throw error;
    }
  }
  async function move(from: string, to: string, id: string) {
    await fs.rename(from, to);
    await retry.reset(id);
  }
  async function fail(from: string, id: string, reason: string) {
    const item = await fs.readFile(from, "utf8");
    await atomicWrite(
      itemPath("failed", id),
      JSON.stringify({ reason, item }),
      deps,
    );
    await unlinkIfPresent(from, fs);
    await retry.reset(id);
  }
  // 送らない保留。包みには元の本文（封筒や VM の名乗りを含む）をそのまま入れ、
  // 写しを書き終えるまで元ファイルを消さない。満杯なら何も動かさず full を返す
  // （期限つきの failed/ へ読み替えない）。
  async function placeHeld(
    from: string | null,
    id: string,
    text: string,
    reason: FeedbackHoldReason,
    redirect?: FeedbackRedirect,
  ): Promise<HoldWrite> {
    const target = itemPath("held", id);
    const existing = await readOrNull(target);
    if (existing !== null) {
      const current = unwrapHeld(existing);
      if (current.reason !== reason || current.text !== text) return "conflict";
      if (redirect !== undefined) {
        const wrapped = JSON.parse(existing) as {
          redirect?: FeedbackRedirect;
        };
        if (JSON.stringify(wrapped.redirect) !== JSON.stringify(redirect))
          return "conflict";
      }
      // 同じ中身が既に保留にあるなら、pending 側の写しだけを片付ける（保留は 1 件のまま）。
      if (from !== null) await unlinkIfPresent(from, fs);
      return "exists";
    }
    if ((await heldCount()) >= MAX_HELD) return "full";
    await atomicWrite(
      target,
      JSON.stringify({ reason, item: text, ...(redirect ? { redirect } : {}) }),
      deps,
    );
    // 写しを書き終えてから元を消す。ここで落ちても保留は残り、元も残る。
    if (from !== null) await unlinkIfPresent(from, fs);
    await retry.reset(id);
    return "written";
  }
  async function heldCount() {
    return (await fs.readdir(join(root, "held"))).filter(
      (name) => filenameId(name) !== null,
    ).length;
  }
  // failed/ 直下と failed/vm-*/ の件を、(場所の相対パス, id) で列挙する。
  async function failedFiles(): Promise<
    { path: string; id: string; vm: boolean }[]
  > {
    const out: { path: string; id: string; vm: boolean }[] = [];
    for (const name of await fs.readdir(join(root, "failed"))) {
      const id = filenameId(name);
      if (id) out.push({ path: join(root, "failed", name), id, vm: false });
      else if (
        isVmDirName(name) &&
        (await safeDirectory(join(root, "failed", name)))
      )
        for (const inner of await fs.readdir(join(root, "failed", name))) {
          const innerId = filenameId(inner);
          if (innerId)
            out.push({
              path: join(root, "failed", name, inner),
              id: innerId,
              vm: true,
            });
        }
    }
    return out;
  }
  // 包み { reason, item } の reason。読めなければ undefined。
  const reasonOf = (text: string | null): string | undefined => {
    if (text === null) return undefined;
    try {
      const wrapped = JSON.parse(text) as { reason?: unknown } | null;
      return typeof wrapped?.reason === "string" ? wrapped.reason : undefined;
    } catch {
      return undefined;
    }
  };
  const vmFailedCounts = new Map<
    string,
    { invalid: number; "unsupported-version": number }
  >();
  async function readOrNull(path: string): Promise<string | null> {
    try {
      return await fs.readFile(path, "utf8");
    } catch (error) {
      if (hasCode(error, "ENOENT")) return null;
      throw error;
    }
  }
  // held/ は「裸の item（版による保留）」と「{ reason, item } の包み（送らない保留）」の両方がある。
  const unwrapHeld = (
    text: string,
  ): { text: string; reason: FeedbackHoldReason | undefined } => {
    try {
      const wrapped = JSON.parse(text) as {
        reason?: unknown;
        item?: unknown;
      } | null;
      if (
        wrapped &&
        typeof wrapped.item === "string" &&
        (wrapped.reason === "source-unknown" ||
          wrapped.reason === "policy-conflict" ||
          wrapped.reason === "destination-unverified" ||
          wrapped.reason === "dotfiles-redirect-review" ||
          wrapped.reason === "unsupported-version")
      )
        return { text: wrapped.item, reason: wrapped.reason };
    } catch {
      /* 包みでないものは裸の item として読む。 */
    }
    return { text, reason: undefined };
  };
  // 領域に結び付いた spool では、封筒の宛先が今の宛先と完全一致する pending だけを送る。
  async function claimablePending(path: string): Promise<boolean> {
    if (area.kind !== "destination") return true;
    const text = await readOrNull(path);
    if (text === null) return true;
    const stored = parseStoredFeedback(unwrapHeld(text).text);
    return (
      stored.kind === "envelope" &&
      stored.destination.id === area.destination.id &&
      stored.destination.policyHash === area.destination.policyHash
    );
  }
  async function readSentEntries(): Promise<SentEntry[]> {
    const text = await readOrNull(join(root, "sent.jsonl"));
    if (text === null) return [];
    const entries: SentEntry[] = [];
    for (const line of text.split("\n")) {
      try {
        const entry = JSON.parse(line) as {
          v?: number;
          id?: string;
          issue?: number;
          at?: string;
          destination?: unknown;
        } | null;
        if (
          entry?.v !== 1 ||
          typeof entry.id !== "string" ||
          !isFeedbackId(entry.id) ||
          !Number.isSafeInteger(entry.issue) ||
          (entry.issue ?? 0) <= 0 ||
          typeof entry.at !== "string"
        )
          continue;
        // 宛先欄の形が違う行は、宛先不明（null）として読む。番号は失わない。
        entries.push({
          id: entry.id,
          issue: entry.issue ?? 0,
          at: entry.at,
          destination: isDestinationStamp(entry.destination)
            ? entry.destination
            : null,
        });
      } catch {
        /* 形の合わない行は飛ばす。 */
      }
    }
    return entries;
  }
  async function readStored(
    id: string,
    place: LocalPlace,
  ): Promise<
    | {
        kind: "ok";
        item: FeedbackItemV1;
        destination: FeedbackDestinationStamp | null;
      }
    | { kind: "unreadable" }
  > {
    check(id);
    let path: string | undefined;
    if (place === "sending") {
      const name = (await fs.readdir(join(root, "sending"))).find(
        (entry) => claimedName(entry)?.id === id,
      );
      path = name === undefined ? undefined : join(root, "sending", name);
    } else if (place === "failed")
      path = (await failedFiles()).find((entry) => entry.id === id)?.path;
    else path = itemPath(place, id);
    const text = path === undefined ? null : await readOrNull(path);
    if (text === null) return { kind: "unreadable" };
    let json = text;
    if (place === "failed") {
      try {
        const wrapped = JSON.parse(text) as { item?: unknown } | null;
        if (typeof wrapped?.item !== "string") return { kind: "unreadable" };
        json = wrapped.item;
      } catch {
        return { kind: "unreadable" };
      }
    }
    const stored = parseStoredFeedback(unwrapHeld(json).text);
    if (stored.kind === "item")
      return { kind: "ok", item: stored.item, destination: null };
    return stored.kind === "envelope"
      ? { kind: "ok", item: stored.item, destination: stored.destination }
      : { kind: "unreadable" };
  }
  const titleOf = (json: string): string | null => {
    const stored = parseStoredFeedback(unwrapHeld(json).text);
    return stored.kind === "item" || stored.kind === "envelope"
      ? stored.item.title
      : null;
  };
  // except と完全に一致するパスのファイルは数えない（--retry が取り込み直している自分のファイル）。
  async function hasIdExcept(id: string, except?: string): Promise<boolean> {
    check(id);
    const counts = async (path: string) =>
      path !== except && (await exists(path));
    for (const dir of ["pending", "held", "failed"])
      if (await counts(itemPath(dir, id))) return true;
    if (
      (await fs.readdir(join(root, "sending"))).some(
        (name) => claimedName(name)?.id === id,
      )
    )
      return true;
    for (const name of await fs.readdir(join(root, "failed"))) {
      if (
        isVmDirName(name) &&
        (await safeDirectory(join(root, "failed", name))) &&
        (await counts(join(root, "failed", name, `${id}.json`)))
      )
        return true;
    }
    let sent: string;
    try {
      sent = await fs.readFile(join(root, "sent.jsonl"), "utf8");
    } catch (error) {
      if (hasCode(error, "ENOENT")) return false;
      console.error("dotfiles-feedback: sent read failed");
      throw error;
    }
    return sent.split("\n").some((line) => {
      try {
        const entry = JSON.parse(line) as {
          v?: number;
          id?: string;
          issue?: number;
          at?: string;
        } | null;
        return (
          !!entry &&
          entry.v === 1 &&
          entry.id === id &&
          Number.isSafeInteger(entry.issue) &&
          (entry.issue ?? 0) > 0 &&
          typeof entry.at === "string" &&
          Number.isFinite(Date.parse(entry.at))
        );
      } catch {
        return false;
      }
    });
  }
  return {
    root,
    async countLocal(): Promise<{
      unsent: number;
      failed: number;
      held: number;
      failedVmUnsupported: number;
    }> {
      const count = async (dir: string, claimed = false) =>
        (await fs.readdir(join(root, dir))).filter((name) =>
          claimed ? claimedName(name) !== null : filenameId(name) !== null,
        ).length;
      const failed = await failedFiles();
      // 取り込み直しの途中で落ちた孤児（pending/ などにも同じ id がある件）は、CLI の更新で取り込める件に数えない。
      let failedVmUnsupported = 0;
      for (const entry of failed)
        if (
          entry.vm &&
          reasonOf(await readOrNull(entry.path)) === "unsupported-version" &&
          !(await hasIdExcept(entry.id, entry.path))
        )
          failedVmUnsupported++;
      return {
        unsent: (await count("pending")) + (await count("sending", true)),
        failed: failed.length,
        held: await count("held"),
        failedVmUnsupported,
      };
    },
    // 今の宛先では送れない pending（旧 route の封筒・無印の旧 item）の件数。status 用。
    async countForeignPending(): Promise<number> {
      if (area.kind !== "destination") return 0;
      let count = 0;
      for (const name of await fs.readdir(join(root, "pending"))) {
        const id = filenameId(name);
        if (id === null) continue;
        if (!(await claimablePending(itemPath("pending", id)))) count++;
      }
      return count;
    },
    async listLocal(now: Date): Promise<LocalEntry[]> {
      const entries: LocalEntry[] = [];
      for (const dir of ["pending", "sending", "held"] as const)
        for (const name of (await fs.readdir(join(root, dir))).sort()) {
          const id =
            dir === "sending" ? claimedName(name)?.id : filenameId(name);
          if (!id) continue;
          const text = await readOrNull(join(root, dir, name));
          if (text === null) continue;
          const reason = dir === "held" ? unwrapHeld(text).reason : undefined;
          entries.push({
            id,
            place: dir,
            title: titleOf(text),
            ...(reason === undefined ? {} : { reason }),
          });
        }
      for (const { path, id } of await failedFiles()) {
        const text = await readOrNull(path);
        if (text === null) continue;
        let title: string | null = null;
        let reason: string | undefined;
        try {
          const wrapped = JSON.parse(text) as {
            reason?: unknown;
            item?: unknown;
          } | null;
          if (typeof wrapped?.item === "string") title = titleOf(wrapped.item);
          if (typeof wrapped?.reason === "string") reason = wrapped.reason;
        } catch {
          /* 壊れた件は title なしで id だけ出す。 */
        }
        const mtime = (await fs.lstat(path)).mtimeMs;
        entries.push({
          id,
          place: "failed",
          title,
          ...(reason === undefined ? {} : { reason }),
          daysUntilDeleted: Math.max(
            0,
            Math.floor((mtime + FAILED_RETENTION_MS - now.getTime()) / DAY_MS),
          ),
        });
      }
      return entries;
    },
    async findLocal(id: string): Promise<LocalPlace | null> {
      check(id);
      for (const dir of ["pending", "held"] as const)
        if (await exists(itemPath(dir, id))) return dir;
      if (
        (await fs.readdir(join(root, "sending"))).some(
          (name) => claimedName(name)?.id === id,
        )
      )
        return "sending";
      return (await failedFiles()).some((entry) => entry.id === id)
        ? "failed"
        : null;
    },
    // show 用。failed/ は { reason, item } の包みを開いて件を返す。読めなければ unreadable。
    // 封筒の宛先も返す（送信前の policy 再評価と、旧形式の区別に使う）。
    readStored,
    async readRedirectHeld(id: string): Promise<{
      item: FeedbackItemV1;
      redirect: FeedbackRedirect;
    } | null> {
      check(id);
      const text = await readOrNull(itemPath("held", id));
      if (text === null) return null;
      try {
        const wrapped = JSON.parse(text) as {
          reason?: string;
          item?: string;
          redirect?: FeedbackRedirect;
        } | null;
        if (
          wrapped?.reason !== "dotfiles-redirect-review" ||
          typeof wrapped.item !== "string"
        )
          return null;
        const redirect = wrapped.redirect;
        if (
          !redirect ||
          typeof redirect.checkout !== "string" ||
          !redirect.checkout.startsWith("/") ||
          !Array.isArray(redirect.check) ||
          redirect.check.length < 3
        )
          return null;
        if (
          !redirect.check.every(
            (term) =>
              term &&
              ["origin-host", "owner", "repo", "cwd-path", "cwd-name"].includes(
                term.kind,
              ) &&
              typeof term.value === "string" &&
              term.value.length > 0 &&
              typeof term.bounded === "boolean",
          )
        )
          return null;
        const origins = redirect.check.filter(
          (term) => term.kind === "origin-host" && term.bounded,
        );
        if (
          origins.length === 0 ||
          !redirect.check.some(
            (term) => term.kind === "cwd-path" && term.bounded,
          )
        )
          return null;
        // The writer adds a host term only for a private host (a public
        // forge's host names no company); ask for exactly the terms it adds.
        for (const origin of origins) {
          const host = privateOriginHost(origin.value);
          if (
            host !== null &&
            !redirect.check.some(
              (term) =>
                term.kind === "origin-host" &&
                !term.bounded &&
                term.value.toLowerCase() === host,
            )
          )
            return null;
        }
        const item = JSON.parse(wrapped.item) as FeedbackItemV1 | null;
        if (!item || item.id !== id) return null;
        return { item, redirect };
      } catch {
        return null;
      }
    },
    async dropHeld(id: string): Promise<void> {
      check(id);
      await unlinkIfPresent(itemPath("held", id), fs);
    },
    async readLocal(
      id: string,
      place: LocalPlace,
    ): Promise<{ kind: "ok"; item: FeedbackItemV1 } | { kind: "unreadable" }> {
      const stored = await readStored(id, place);
      return stored.kind === "ok"
        ? { kind: "ok", item: stored.item }
        : { kind: "unreadable" };
    },
    // sent.jsonl の各行。封筒と同じく、宛先が分かる行だけ destination を持つ（旧形式は null）。
    readSent: readSentEntries,
    // 同じ番号でも宛先が違えば別の Issue。呼び出し側は宛先の領域の spool で引く。
    async findSent(id: string): Promise<number | null> {
      check(id);
      let found: number | null = null;
      for (const entry of await readSentEntries())
        if (entry.id === id) found = entry.issue;
      return found;
    },
    // mtime は moveToFailed が書いた時刻。30 日ちょうどは残し、それより古いものを消す。
    async pruneFailed(now: Date, _flushLockHeld: FlushLockHeld): Promise<void> {
      for (const { path, vm } of await failedFiles()) {
        try {
          // CLI を更新すれば取り込める件は、30 日で消さない（spec K4）。
          if (vm && reasonOf(await readOrNull(path)) === "unsupported-version")
            continue;
          if (
            now.getTime() - (await fs.lstat(path)).mtimeMs >
            FAILED_RETENTION_MS
          )
            await unlinkIfPresent(path, fs);
        } catch (error) {
          // 並走する drop や flush --retry が先に消したものは飛ばす。
          if (!hasCode(error, "ENOENT")) throw error;
        }
      }
      // machine ごとに増える空のディレクトリを、走査し続けないために消す。
      for (const name of await fs.readdir(join(root, "failed"))) {
        if (!isVmDirName(name)) continue;
        const dir = join(root, "failed", name);
        try {
          const stat = await fs.lstat(dir);
          if (
            stat.isDirectory() &&
            !stat.isSymbolicLink() &&
            (await fs.readdir(dir)).length === 0
          )
            await fs.rmdir(dir);
        } catch (error) {
          // 並走の取り込みが書いた、または消した場合は残す。
          if (!hasCode(error, "ENOENT") && !hasCode(error, "ENOTEMPTY"))
            throw error;
        }
      }
    },
    async truncateSent(_flushLockHeld: FlushLockHeld): Promise<void> {
      const path = join(root, "sent.jsonl");
      const text = await readOrNull(path);
      if (text === null) return;
      const lines = text.split("\n").filter((line) => line !== "");
      if (lines.length <= MAX_SENT_LINES) return;
      await atomicWrite(
        path,
        `${lines.slice(-MAX_SENT_LINES).join("\n")}\n`,
        deps,
      );
    },
    // 宛先解決済みの item だけを封筒で書く。destination を渡さない書き出しは legacy の裸の item。
    async writePending(
      item: FeedbackItemV1,
      options: {
        origin: "local" | "vm";
        destination?: FeedbackDestinationStamp;
      },
    ): Promise<void> {
      const { origin } = options;
      check(item.id);
      const destination = stampFor(options.destination);
      let count = 0;
      for (const name of await fs.readdir(join(root, "pending"))) {
        const id = filenameId(name);
        if (id && (id.startsWith("vm-") ? "vm" : "local") === origin) count++;
      }
      if (count >= MAX_PENDING_PER_ORIGIN) throw new PendingFullError();
      if ((item.id.startsWith("vm-") ? "vm" : "local") !== origin)
        throw new Error("dotfiles-feedback: origin mismatch");
      await atomicWrite(
        itemPath("pending", item.id),
        serializeStored(item, destination),
        deps,
      );
    },
    // 取り込んだ VM の件を、通らなかった理由つきで failed/vm-<machine>/ に写す。
    // wrapped は呼び出し側が作った包み { reason, item, at } の文字列。理由ごとの枠は machine ごと。
    async writeVmFailed(
      machine: string,
      id: string,
      wrapped: string,
      reason: VmFailedReason,
    ): Promise<VmFailedWrite> {
      if (!MACHINE_NAME_PATTERN.test(machine))
        throw new Error("dotfiles-feedback: invalid machine");
      if (!VM_ID_PATTERN.test(id))
        throw new Error("dotfiles-feedback: invalid id");
      const dir = join(root, "failed", `vm-${machine}`);
      const ensureDir = async () => {
        if (!(await safeDirectory(dir))) {
          await fs.mkdir(dir, { mode: 0o700, recursive: true });
          await safeDirectory(dir);
        }
      };
      await ensureDir();
      const target = join(dir, `${id}.json`);
      if (await exists(target)) return "exists";
      // 枠の数え直しは machine ごとに最初の 1 回だけ。同じ spool で何件も写すとき、毎回全件を読まない。
      let counts = vmFailedCounts.get(machine);
      if (!counts) {
        counts = { invalid: 0, "unsupported-version": 0 };
        for (const name of await fs.readdir(dir)) {
          if (filenameId(name) === null) continue;
          const existing = reasonOf(await readOrNull(join(dir, name)));
          counts[existing === "unsupported-version" ? existing : "invalid"]++;
        }
        vmFailedCounts.set(machine, counts);
      }
      if (
        counts[reason] >=
        (reason === "invalid" ? MAX_VM_FAILED_ITEMS : MAX_VM_UNSUPPORTED_ITEMS)
      )
        return "full";
      try {
        await atomicWrite(target, wrapped, deps);
      } catch (error) {
        // 作った直後に pruneFailed が空のディレクトリを消した場合だけ、作り直して 1 回書く。
        if (!hasCode(error, "ENOENT")) throw error;
        await ensureDir();
        await atomicWrite(target, wrapped, deps);
      }
      counts[reason]++;
      return "written";
    },
    // failed/vm-*/ を一覧から探す。id から組み立てたパスを直接開かない。
    async findVmFailed(id: string): Promise<VmFailedFound | null> {
      if (!VM_ID_PATTERN.test(id)) return null;
      for (const name of await fs.readdir(join(root, "failed"))) {
        if (!isVmDirName(name)) continue;
        const dir = join(root, "failed", name);
        try {
          const stat = await fs.lstat(dir);
          if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
          if (!(await fs.readdir(dir)).includes(`${id}.json`)) continue;
          const path = join(dir, `${id}.json`);
          const text = await readOrNull(path);
          if (text !== null)
            return { machine: name.slice("vm-".length), path, text };
        } catch (error) {
          // 並走の掃除が空のディレクトリを消した。
          if (!hasCode(error, "ENOENT")) throw error;
        }
      }
      return null;
    },
    // 版による保留だけを、読める版になった時点で pending へ戻す。
    // source-unknown / policy-conflict / destination-unverified の保留は、人が明示するまで戻さない。
    async sortPending(): Promise<void> {
      for (const directory of ["held", "pending"] as const) {
        let keptHeld = 0;
        for (const name of (await fs.readdir(join(root, directory))).sort()) {
          const id = filenameId(name);
          if (!id) continue;
          const path = itemPath(directory, id);
          const contents = await fs.readFile(path, "utf8");
          const held = unwrapHeld(contents);
          // 包みの保留（由来不明・方針衝突・名乗りのみ・未知の封筒）は自動で戻さない。
          if (directory === "held" && held.reason !== undefined) continue;
          const version = storedVersion(parseStoredFeedback(held.text));
          if (version === null) continue;
          if (directory === "held" && version === SCHEMA_VERSION)
            await move(path, itemPath("pending", id), id);
          else if (directory === "held" && ++keptHeld > MAX_HELD)
            await fail(path, id, "unsupported-version");
          if (directory === "pending" && version > SCHEMA_VERSION) {
            if ((await heldCount()) >= MAX_HELD)
              await fail(path, id, "unsupported-version");
            else await move(path, itemPath("held", id), id);
          }
        }
      }
    },
    async hasId(id: string, options?: { except?: string }): Promise<boolean> {
      return hasIdExcept(id, options?.except);
    },
    async claim(id: string): Promise<ClaimedItem | null> {
      const from = itemPath("pending", id);
      // 旧 route の封筒や無印の item を、今の宛先の送信として扱わない。
      if (!(await claimablePending(from))) return null;
      const claimed = { id, nonce: nonce() };
      try {
        await fs.utimes(from, deps.now(), deps.now());
        await fs.rename(from, claimPath(claimed));
        return claimed;
      } catch {
        return null;
      }
    },
    async stillClaimed(claimed: ClaimedItem): Promise<boolean> {
      return exists(claimPath(claimed));
    },
    async reclaimStale(now: Date): Promise<void> {
      for (const name of await fs.readdir(join(root, "sending"))) {
        const claimed = claimedName(name);
        if (!claimed) continue;
        const from = claimPath(claimed);
        try {
          if (now.getTime() - (await fs.lstat(from)).mtimeMs > CLAIM_STALE_MS)
            await fs.rename(from, itemPath("pending", claimed.id));
        } catch (error) {
          if (!hasCode(error, "ENOENT")) {
            console.error("dotfiles-feedback: reclaim failed");
            throw error;
          }
        }
      }
    },
    async markSent(
      claimed: ClaimedItem,
      issueNumber: number,
      destination?: FeedbackDestinationStamp,
    ): Promise<void> {
      const from = claimPath(claimed);
      if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0)
        throw new Error("dotfiles-feedback: invalid issue number");
      const stamp = stampFor(destination);
      const handle = await fs.open(
        join(root, "sent.jsonl"),
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_APPEND |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await handle.write(
          `${JSON.stringify({
            v: 1,
            id: claimed.id,
            issue: issueNumber,
            at: deps.now().toISOString(),
            ...(stamp === null ? {} : { destination: stamp }),
          })}\n`,
        );
      } finally {
        await handle.close();
      }
      await unlinkIfPresent(from, fs);
      await retry.reset(claimed.id);
    },
    async moveToFailed(
      value: ClaimedItem | string,
      reason: string,
    ): Promise<void> {
      await fail(
        typeof value === "string"
          ? itemPath("pending", value)
          : claimPath(value),
        typeof value === "string" ? value : value.id,
        reason,
      );
    },
    async retryFailed(id: string): Promise<void> {
      const from = itemPath("failed", id);
      const value = JSON.parse(await fs.readFile(from, "utf8")) as {
        item?: string;
      } | null;
      if (!value || typeof value.item !== "string")
        throw new Error("dotfiles-feedback: invalid failed item");
      await atomicWrite(itemPath("pending", id), value.item, deps);
      await unlinkIfPresent(from, fs);
    },
    // 移送で片付けるのは、動かした pending の 1 件だけ（held/failed/sent には触れない）。
    async dropPending(id: string): Promise<void> {
      check(id);
      await unlinkIfPresent(itemPath("pending", id), fs);
    },
    async drop(id: string): Promise<void> {
      check(id);
      for (const dir of ["pending", "held", "failed"])
        await unlinkIfPresent(itemPath(dir, id), fs);
      for (const name of await fs.readdir(join(root, "sending")))
        if (claimedName(name)?.id === id)
          await unlinkIfPresent(join(root, "sending", name), fs);
      for (const name of await fs.readdir(join(root, "failed")))
        if (
          isVmDirName(name) &&
          (await safeDirectory(join(root, "failed", name)))
        )
          await unlinkIfPresent(join(root, "failed", name, `${id}.json`), fs);
      await retry.reset(id);
    },
    async holdClaimed(
      claimed: ClaimedItem,
      reason?: FeedbackHoldReason,
    ): Promise<void> {
      if (reason !== undefined) {
        const from = claimPath(claimed);
        const written = await placeHeld(
          from,
          claimed.id,
          await fs.readFile(from, "utf8"),
          reason,
        );
        // 既に同じ保留があるなら確保中の写しだけを片付ける。別の中身なら触らない。
        if (written === "exists") await unlinkIfPresent(from, fs);
        return;
      }
      if ((await heldCount()) >= MAX_HELD)
        await fail(claimPath(claimed), claimed.id, "unsupported-version");
      else
        await move(
          claimPath(claimed),
          itemPath("held", claimed.id),
          claimed.id,
        );
    },
    // 由来や宛先を確かめられない item を、送らない状態で残す。何度呼んでも増えない。
    async hold(
      id: string,
      reason: FeedbackHoldReason,
    ): Promise<"held" | "exists" | "conflict" | "full" | "missing"> {
      check(id);
      const from = itemPath("pending", id);
      const text = await readOrNull(from);
      if (text === null)
        return (await exists(itemPath("held", id))) ? "exists" : "missing";
      const written = await placeHeld(from, id, text, reason);
      return written === "written" ? "held" : written;
    },
    // pending を経ずに届いた 1 件（VM の取り込み）を、元のバイト列のまま残す。
    // 封筒も名乗りも書き換えない。同じ id に別の中身があれば conflict で触らない。
    async holdRaw(
      id: string,
      text: string,
      reason: FeedbackHoldReason,
      redirect?: FeedbackRedirect,
    ): Promise<HoldWrite> {
      check(id);
      return placeHeld(null, id, text, reason, redirect);
    },
  };
}

// ---- plan-5 T1: 旧領域からの明示の移送 ---------------------------------------
// 旧 queue を新しい設定へ自動で移さない。呼び出し側（migrate --apply）が明示した
// 1 件だけを「宛先の領域へ書く → 旧領域の pending を消す」の順で動かす。
// 宛先側に同じ id があっても、中身と宛先が完全に一致する移送済みの pending でなければ
// 旧領域を消さない（ID 衝突で本文を失わない）。
export type RelocateOutcome =
  | "planned"
  | "moved"
  | "already-migrated"
  | "conflict"
  | "pending-full"
  | "missing"
  | "source-unknown"
  | "invalid-destination";

export async function relocatePending(input: {
  from: Spool;
  to: Spool;
  destination: FeedbackDestinationStamp;
  id: string;
  apply: boolean;
}): Promise<RelocateOutcome> {
  if (!isDestinationStamp(input.destination)) return "invalid-destination";
  const stored = await input.from.readStored(input.id, "pending");
  if (stored.kind !== "ok") return "missing";
  // 由来が無い・正規形でない項目は、どの宛先のものか決められない。cwd でも補わない。
  if (!hasSourceRepoKey(stored.item)) return "source-unknown";
  // 元の封筒が別の宛先を指しているなら、この移送の対象ではない。
  if (
    stored.destination !== null &&
    stored.destination.id !== input.destination.id
  )
    return "conflict";
  const existing = await input.to.readStored(input.id, "pending");
  if (existing.kind === "ok") {
    const migrated =
      existing.destination !== null &&
      existing.destination.id === input.destination.id &&
      existing.destination.policyHash === input.destination.policyHash &&
      sameFeedbackItem(existing.item, stored.item);
    if (!migrated) return "conflict";
    // 前回、宛先へ書けた後に旧領域を消せなかった場合。移送済みの pending だけを片付ける。
    if (input.apply) await input.from.dropPending(input.id);
    return "already-migrated";
  }
  // pending 以外（sending/held/failed）や送信済みに同じ id があれば ID 衝突として触らない。
  if (await input.to.hasId(input.id)) return "conflict";
  if (!input.apply) return "planned";
  try {
    await input.to.writePending(stored.item, {
      origin: input.id.startsWith("vm-") ? "vm" : "local",
      destination: input.destination,
    });
  } catch (error) {
    if (error instanceof PendingFullError) return "pending-full";
    throw error;
  }
  // 宛先へ書き終えてから旧領域の pending を消す。ここで落ちたら次回は already-migrated になる。
  await input.from.dropPending(input.id);
  return "moved";
}
