import { isValidRepoKey } from "../../repo-key.ts";

export type LearningEntry = {
  id: string; // /^L-[0-9a-f]{12}$/
  title: string;
  body: string;
  seen: number;
  repos: string[]; // 各要素が isValidRepoKey
  updated: string; // UTC 秒までの時刻 /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/（日付だけの値は読み込みで T00:00:00Z に直す）
  extra: Array<[string, string]>;
};
export type LearningsFile = {
  format: number;
  key: string;
  readOnly: boolean;
  entries: LearningEntry[];
};
export type Parsed =
  | { ok: true; value: LearningsFile }
  | { ok: false; reason: string };

export const COMMON_KEY = "common";
export const RETIRED_KEY = "retired";

const HEADER = /^<!-- agent-learnings format: (\d+); key: (\S+) -->$/;
const ID_PATTERN = /^L-[0-9a-f]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const SRC_WITH_RANGE = /^[0-9a-f]{8}@(\d+)-(\d+)$/;
const SRC_PLAIN = /^[0-9a-f]{8}$/;
const WHY_MAX = 200;

// 現在書き出す形式の版。1 も読み書きできるが、書き出しは常にこの版
export const CURRENT_FORMAT = 2;

// Date を秒までの UTC 時刻にする（updated に書く値）
export function timestampOf(now: Date): string {
  return now.toISOString().replace(/\.\d+Z$/, "Z");
}

// 日付だけなら、その日の T00:00:00Z に直す。秒までの時刻はそのまま。どちらでもなければ null
export function normalizeUpdated(value: string): string | null {
  if (DATE_PATTERN.test(value)) return `${value}T00:00:00Z`;
  if (TIMESTAMP_PATTERN.test(value)) return value;
  return null;
}

// meta 行の区切り "; " と HTML コメントの終わりを壊さない 1 行にする
export function sanitizeWhy(raw: string): string {
  return raw
    .replace(/\s*[\r\n]+\s*/g, " ")
    .replaceAll("; ", "、")
    .replaceAll("<!--", "")
    .replaceAll("-->", "")
    .slice(0, WHY_MAX);
}

export type SrcRef = {
  session: string;
  range: { start: number; end: number } | null;
};

// 2 つの形以外は null（出典なし）
export function parseSrc(value: string): SrcRef | null {
  if (SRC_PLAIN.test(value)) return { session: value, range: null };
  const m = SRC_WITH_RANGE.exec(value);
  if (!m) return null;
  return {
    session: value.slice(0, 8),
    range: { start: Number(m[1]), end: Number(m[2]) },
  };
}

// session id の先頭 8 桁が 16 進でなければ（書いても読めない）undefined
export function makeSrc(
  sessionId: string,
  range: { start: number; end: number } | null,
): string | undefined {
  const session = sessionId.slice(0, 8);
  if (!SRC_PLAIN.test(session)) return undefined;
  return formatSrc({ session, range });
}

export function formatSrc(ref: SrcRef): string {
  return ref.range === null
    ? ref.session
    : `${ref.session}@${ref.range.start}-${ref.range.end}`;
}

// 見出しか本文を変えたときに消す、根拠と見直しの印
export const PROVENANCE_KEYS = [
  "src",
  "why",
  "checked",
  "doubt",
  "dup",
] as const;

export function setExtra(
  entry: LearningEntry,
  key: string,
  value: string | null,
): void {
  entry.extra = entry.extra.filter(([k]) => k !== key);
  if (value !== null && value !== "") entry.extra.push([key, value]);
}

export function getExtra(
  entry: LearningEntry,
  key: string,
): string | undefined {
  return entry.extra.find(([k]) => k === key)?.[1];
}
const EXTRA_KEY = /^[A-Za-z][A-Za-z0-9_-]*$/;

// ---- 期限（extra の `until: YYYY-MM-DD`）-----------------------------------------
//
// 期限の判定はこの節の関数 1 か所に置く。注入・表示・LLM への入力はすべて activeEntries を通す

const UNTIL_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// 形が合い、暦に存在する日付（2026-02-30 や 2026-13-40 は偽）
export function isValidUntilDate(value: string): boolean {
  if (!UNTIL_PATTERN.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}

// ローカル日付（YYYY-MM-DD）。now が不正な Date なら null
export function localDateOf(now: Date): string | null {
  if (Number.isNaN(now.getTime())) return null;
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  return `${pad(now.getFullYear(), 4)}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export type UntilState =
  | { kind: "none" }
  | { kind: "valid"; date: string }
  // 形が不正・空・存在しない日付・`until` が 2 つ以上。期限切れとして扱う（注入を止める側に倒す）
  | { kind: "invalid" };

export function untilStateOf(entry: LearningEntry): UntilState {
  const values = entry.extra.filter(([k]) => k === "until");
  if (values.length === 0) return { kind: "none" };
  const only = values[0]?.[1] ?? "";
  if (values.length > 1 || !isValidUntilDate(only)) return { kind: "invalid" };
  return { kind: "valid", date: only };
}

// 期限は当日を含む（ローカル日付で today > until のとき期限切れ）。
// 不正な until は期限切れ。now が不正なら until を持つ項目は期限切れ
export function isExpired(entry: LearningEntry, now: Date): boolean {
  const state = untilStateOf(entry);
  if (state.kind === "none") return false;
  if (state.kind === "invalid") return true;
  const today = localDateOf(now);
  return today === null || today > state.date;
}

export function activeEntries(file: LearningsFile, now: Date): LearningsFile {
  return { ...file, entries: file.entries.filter((e) => !isExpired(e, now)) };
}

export function expiredEntries(
  file: LearningsFile,
  now: Date,
): LearningEntry[] {
  return file.entries.filter((e) => isExpired(e, now));
}

type EntriesResult =
  | { ok: true; entries: LearningEntry[] }
  | { ok: false; reason: string };

function parseMeta(
  inner: string,
):
  | { ok: true; entry: Omit<LearningEntry, "title" | "body"> }
  | { ok: false; reason: string } {
  const fields = new Map<string, string>();
  const extra: Array<[string, string]> = [];
  for (const part of inner.split("; ")) {
    const at = part.indexOf(": ");
    if (at < 0) return { ok: false, reason: "meta field" };
    const name = part.slice(0, at);
    const value = part.slice(at + 2);
    if (!EXTRA_KEY.test(name)) return { ok: false, reason: "meta key" };
    if (
      name === "id" ||
      name === "seen" ||
      name === "repos" ||
      name === "updated"
    ) {
      if (fields.has(name)) return { ok: false, reason: "duplicate meta key" };
      fields.set(name, value);
    } else {
      extra.push([name, value]);
    }
  }
  const id = fields.get("id");
  const seen = fields.get("seen");
  const repos = fields.get("repos");
  const updated = fields.get("updated");
  if (id === undefined || !ID_PATTERN.test(id))
    return { ok: false, reason: "meta id" };
  if (seen === undefined || !/^\d+$/.test(seen))
    return { ok: false, reason: "meta seen" };
  const normalized = updated === undefined ? null : normalizeUpdated(updated);
  if (normalized === null) return { ok: false, reason: "meta updated" };
  if (repos === undefined) return { ok: false, reason: "meta repos" };
  const repoList = repos === "" ? [] : repos.split(",");
  if (!repoList.every(isValidRepoKey))
    return { ok: false, reason: "meta repos key" };
  return {
    ok: true,
    entry: {
      id,
      seen: Number(seen),
      repos: repoList,
      updated: normalized,
      extra,
    },
  };
}

// lines[3] が空行であることは呼び出し側で確かめ済み。lines[4] 以降が項目の繰り返し
function parseEntries(lines: readonly string[]): EntriesResult {
  const entries: LearningEntry[] = [];
  let i = 4;
  while (i < lines.length) {
    const heading = /^## (.+)$/.exec(lines[i] ?? "");
    if (!heading) return { ok: false, reason: "heading" };
    const metaLine = /^<!-- (.*) -->$/.exec(lines[i + 1] ?? "");
    if (!metaLine) return { ok: false, reason: "meta line" };
    const meta = parseMeta(metaLine[1] ?? "");
    if (!meta.ok) return meta;
    const body = lines[i + 2];
    if (body === undefined || body === "" || body.startsWith("## "))
      return { ok: false, reason: "body" };
    entries.push({ ...meta.entry, title: heading[1] ?? "", body });
    const next = i + 3;
    if (next === lines.length) break;
    if (lines[next] !== "" || next + 1 >= lines.length)
      return { ok: false, reason: "separator" };
    i = next + 1;
  }
  return { ok: true, entries };
}

export function parseLearningsFile(text: string): Parsed {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const header = HEADER.exec(lines[0] ?? "");
  if (!header) {
    return {
      ok: true,
      value: { format: 0, key: "", readOnly: true, entries: [] },
    };
  }
  const format = Number(header[1]);
  const key = header[2] ?? "";
  if (key !== COMMON_KEY && key !== RETIRED_KEY && !isValidRepoKey(key))
    return { ok: false, reason: "header key" };

  let entries: LearningEntry[] = [];
  let problem: string | null = null;
  if (lines[1] !== "" || lines[2] !== `# Learnings: ${key}`) {
    problem = "title line";
  } else if (lines.length > 3) {
    if (lines[3] !== "") {
      problem = "blank line";
    } else {
      const parsed = parseEntries(lines);
      if (parsed.ok) entries = parsed.entries;
      else problem = parsed.reason;
    }
  }
  if (format !== 1 && format !== CURRENT_FORMAT)
    return { ok: true, value: { format, key, readOnly: true, entries } };
  if (problem !== null) return { ok: false, reason: problem };
  return { ok: true, value: { format, key, readOnly: false, entries } };
}

export function serializeLearningsFile(file: LearningsFile): string {
  const lines = [
    `<!-- agent-learnings format: ${CURRENT_FORMAT}; key: ${file.key} -->`,
    "",
    `# Learnings: ${file.key}`,
  ];
  for (const entry of file.entries) {
    const meta = [
      `id: ${entry.id}`,
      `seen: ${entry.seen}`,
      `repos: ${entry.repos.join(",")}`,
      `updated: ${entry.updated}`,
      ...entry.extra.map(
        ([k, v]) => `${k}: ${k === "why" ? sanitizeWhy(v) : v}`,
      ),
    ].join("; ");
    lines.push("", `## ${entry.title}`, `<!-- ${meta} -->`, entry.body);
  }
  return `${lines.join("\n")}\n`;
}
