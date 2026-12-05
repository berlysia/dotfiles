// self-memory の entry（`entries/<id>.md`）の形と検査。I/O を持たない。
// 形は private リポジトリの README の「entry の形式」節と同じ（schema 1）。awai も同じ形で書く。
// kind は利用者についての事実だけ（接し方・活動・関心）。仕事の考え方は global の CLAUDE.md と rules に置く

export const ENTRY_KINDS = ["interaction", "activity", "interest"] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];
export const ENTRY_ORIGINS = ["user", "awai"] as const;
export type EntryOrigin = (typeof ENTRY_ORIGINS)[number];

export type SelfEntry = {
  id: string;
  kind: EntryKind;
  title: string;
  since: string;
  source: string;
  origin: EntryOrigin;
  body: string;
};

export const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ENTRY_PATH_PATTERN = /^entries\/([a-z0-9][a-z0-9-]{0,63})\.md$/;
export const MAX_ENTRY_BYTES = 16 * 1024;
export const MAX_TITLE_CHARS = 80;
export const MAX_SOURCE_CHARS = 200;
export const MAX_BODY_CHARS = 600;

const chars = (text: string): number => [...text].length;

export function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

export type EntryCheck =
  | { ok: true; entry: SelfEntry }
  | { ok: false; reason: string };

// frontmatter は 1 行の `key: value` だけ。重複したキーは不正、知らないキーは無視する
export function parseEntry(fileId: string, text: string): EntryCheck {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n"))
    return { ok: false, reason: "frontmatter がない" };
  const end = normalized.indexOf("\n---\n", 3);
  const endAtEof = normalized.endsWith("\n---") ? normalized.length - 4 : -1;
  const close = end >= 0 ? end : endAtEof;
  if (close < 0) return { ok: false, reason: "frontmatter が閉じていない" };
  const fields = new Map<string, string>();
  for (const line of normalized.slice(4, close).split("\n")) {
    if (line.trim() === "") continue;
    const m = /^([a-z_]+):(?: (.*))?$/.exec(line);
    if (m === null) return { ok: false, reason: "frontmatter の行の形" };
    const key = m[1] as string;
    if (fields.has(key)) return { ok: false, reason: "重複したキー" };
    fields.set(key, (m[2] ?? "").trim());
  }
  const body = end >= 0 ? normalized.slice(close + 5).trim() : "";
  return checkFields(fileId, fields, body);
}

function checkFields(
  fileId: string,
  fields: ReadonlyMap<string, string>,
  body: string,
): EntryCheck {
  if (fields.get("schema") !== "1") return { ok: false, reason: "schema" };
  const id = fields.get("id") ?? "";
  if (!ID_PATTERN.test(id) || id !== fileId) return { ok: false, reason: "id" };
  const kind = fields.get("kind") ?? "";
  if (!(ENTRY_KINDS as readonly string[]).includes(kind))
    return { ok: false, reason: "kind" };
  const title = fields.get("title") ?? "";
  if (chars(title) < 1 || chars(title) > MAX_TITLE_CHARS)
    return { ok: false, reason: "title" };
  const since = fields.get("since") ?? "";
  if (!isValidDate(since)) return { ok: false, reason: "since" };
  const source = fields.get("source") ?? "";
  if (chars(source) < 1 || chars(source) > MAX_SOURCE_CHARS)
    return { ok: false, reason: "source" };
  const origin = fields.get("origin") ?? "user";
  if (!(ENTRY_ORIGINS as readonly string[]).includes(origin))
    return { ok: false, reason: "origin" };
  if (chars(body) < 1 || chars(body) > MAX_BODY_CHARS)
    return { ok: false, reason: "body" };
  return {
    ok: true,
    entry: {
      id,
      kind: kind as EntryKind,
      title,
      since,
      source,
      origin: origin as EntryOrigin,
      body,
    },
  };
}

export function formatEntry(entry: SelfEntry): string {
  return [
    "---",
    "schema: 1",
    `id: ${entry.id}`,
    `kind: ${entry.kind}`,
    `title: ${entry.title}`,
    `since: ${entry.since}`,
    `source: ${entry.source}`,
    `origin: ${entry.origin}`,
    "---",
    "",
    entry.body,
    "",
  ].join("\n");
}
