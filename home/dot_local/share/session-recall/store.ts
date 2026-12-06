// corpus の全端末分を FTS5（trigram）の索引に入れ、探して読む。
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CorpusLine } from "./corpus.ts";
import { HARNESSES, type Harness } from "./extract.ts";
import { ensurePrivateDir, NAME_RE, type Paths } from "./paths.ts";

export type Row = {
  machine: string;
  harness: Harness;
  session: string;
  n: number;
  ts: string;
  cwd: string | null;
  role: "user" | "assistant";
  text: string;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS docs (
  id INTEGER PRIMARY KEY,
  machine TEXT NOT NULL, harness TEXT NOT NULL, session TEXT NOT NULL,
  n INTEGER NOT NULL, ts TEXT NOT NULL, cwd TEXT, role TEXT NOT NULL, text TEXT NOT NULL,
  UNIQUE (machine, harness, session, n)
);
CREATE INDEX IF NOT EXISTS docs_ts ON docs (ts);
CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
  text, content='docs', content_rowid='id', tokenize='trigram'
);
CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN
  INSERT INTO fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN
  INSERT INTO fts(fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY, machine TEXT NOT NULL, harness TEXT NOT NULL,
  session TEXT NOT NULL, offset INTEGER NOT NULL
);
`;

export function openStore(paths: Paths): DatabaseSync {
  ensurePrivateDir(paths.data);
  const db = new DatabaseSync(paths.index);
  chmodSync(paths.index, 0o600);
  db.exec("PRAGMA busy_timeout = 15000");
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  return db;
}

type CorpusFile = {
  rel: string;
  path: string;
  machine: string;
  harness: Harness;
  session: string;
  size: number;
  mtimeMs: number;
};

function realDir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}
function names(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** corpus の中の通常ファイルの *.jsonl。symlink や名前の合わないものは見ない。 */
export function corpusFiles(paths: Paths): CorpusFile[] {
  const out: CorpusFile[] = [];
  if (!realDir(paths.corpus)) return out;
  for (const machine of names(paths.corpus)) {
    if (!NAME_RE.test(machine) || !realDir(join(paths.corpus, machine)))
      continue;
    for (const harness of HARNESSES) {
      const dir = join(paths.corpus, machine, harness);
      if (!realDir(dir)) continue;
      for (const name of names(dir)) {
        if (!name.endsWith(".jsonl")) continue;
        const session = name.slice(0, -".jsonl".length);
        if (!NAME_RE.test(session)) continue;
        const path = join(dir, name);
        let st;
        try {
          st = lstatSync(path);
        } catch {
          continue;
        }
        if (!st.isFile() || st.isSymbolicLink()) continue;
        out.push({
          rel: `${machine}/${harness}/${name}`,
          path,
          machine,
          harness,
          session,
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      }
    }
  }
  return out;
}

function readFrom(path: string, start: number, size: number): Buffer {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function parseCorpusLine(line: string): CorpusLine | null {
  try {
    const v = JSON.parse(line) as Partial<CorpusLine>;
    if (
      typeof v.n !== "number" ||
      !Number.isSafeInteger(v.n) ||
      typeof v.ts !== "string" ||
      (v.role !== "user" && v.role !== "assistant") ||
      typeof v.text !== "string"
    )
      return null;
    return {
      n: v.n,
      ts: v.ts,
      role: v.role,
      cwd: typeof v.cwd === "string" ? v.cwd : null,
      text: v.text,
    };
  } catch {
    return null;
  }
}

/**
 * corpus を索引へ取り込む。1 つの書き込みトランザクションの中で取り込み位置を読むので、
 * 同時に走っても同じ行を 2 度入れない。消えたファイルの行は索引からも消す。
 */
export function ingest(db: DatabaseSync, paths: Paths): number {
  const files = corpusFiles(paths);
  let added = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    const known = new Map(
      (
        db.prepare("SELECT path, offset FROM files").all() as {
          path: string;
          offset: number;
        }[]
      ).map((r) => [r.path, r.offset]),
    );
    const removeSession = db.prepare(
      "DELETE FROM docs WHERE machine = ? AND harness = ? AND session = ?",
    );
    const insert = db.prepare(
      "INSERT OR IGNORE INTO docs (machine, harness, session, n, ts, cwd, role, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const upsert = db.prepare(
      "INSERT INTO files (path, machine, harness, session, offset) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET offset = excluded.offset",
    );
    const seen = new Set<string>();
    for (const file of files) {
      seen.add(file.rel);
      let offset = known.get(file.rel) ?? 0;
      if (file.size === offset) continue;
      if (file.size < offset) {
        removeSession.run(file.machine, file.harness, file.session);
        offset = 0;
      }
      const data = readFrom(file.path, offset, file.size);
      const last = data.lastIndexOf(0x0a);
      if (last < 0) continue;
      for (const line of data.subarray(0, last).toString("utf8").split("\n")) {
        const row = parseCorpusLine(line);
        if (row === null) continue;
        const result = insert.run(
          file.machine,
          file.harness,
          file.session,
          row.n,
          row.ts,
          row.cwd,
          row.role,
          row.text,
        );
        added += Number(result.changes);
      }
      upsert.run(
        file.rel,
        file.machine,
        file.harness,
        file.session,
        offset + last + 1,
      );
    }
    const deleteFile = db.prepare("DELETE FROM files WHERE path = ?");
    for (const rel of known.keys()) {
      if (seen.has(rel)) continue;
      const [machine, harness, name] = rel.split("/");
      if (machine && harness && name)
        removeSession.run(machine, harness, name.slice(0, -".jsonl".length));
      deleteFile.run(rel);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return added;
}

export type SearchOptions = {
  harness?: Harness;
  machine?: string;
  since?: string;
  limit?: number;
};

const likeEscape = (term: string) => term.replace(/[\\%_]/g, (c) => `\\${c}`);

/** 3 文字以上の語は FTS（trigram）、2 文字以下は LIKE。全部の語を含む発言を新しい順に。 */
export function search(
  db: DatabaseSync,
  query: string,
  options: SearchOptions = {},
): Row[] {
  const terms = query.split(/\s+/).filter((t) => t !== "");
  if (terms.length === 0) return [];
  const where: string[] = [];
  const params: (string | number)[] = [];
  const long = terms.filter((t) => Array.from(t).length >= 3);
  const short = terms.filter((t) => Array.from(t).length < 3);
  if (long.length > 0) {
    where.push("d.id IN (SELECT rowid FROM fts WHERE fts MATCH ?)");
    params.push(long.map((t) => `"${t.replaceAll('"', '""')}"`).join(" "));
  }
  for (const t of short) {
    where.push("d.text LIKE ? ESCAPE '\\'");
    params.push(`%${likeEscape(t)}%`);
  }
  if (options.harness) {
    where.push("d.harness = ?");
    params.push(options.harness);
  }
  if (options.machine) {
    where.push("d.machine = ?");
    params.push(options.machine);
  }
  if (options.since) {
    where.push("d.ts >= ?");
    params.push(options.since);
  }
  params.push(options.limit ?? 10);
  return db
    .prepare(
      `SELECT machine, harness, session, n, ts, cwd, role, text FROM docs d WHERE ${where.join(" AND ")} ORDER BY d.ts DESC, d.n DESC LIMIT ?`,
    )
    .all(...params) as Row[];
}

/** 発言 n の前後 around 発言。n が無ければ先頭から。セッションが無ければ null。 */
export function readSession(
  db: DatabaseSync,
  machine: string,
  session: string,
  n: number | null,
  around: number,
): Row[] | null {
  const exists = db
    .prepare("SELECT 1 FROM docs WHERE machine = ? AND session = ? LIMIT 1")
    .get(machine, session);
  if (exists === undefined) return null;
  const from = n === null ? 1 : Math.max(1, n - around);
  const to = n === null ? 1 + 2 * around : n + around;
  return db
    .prepare(
      "SELECT machine, harness, session, n, ts, cwd, role, text FROM docs WHERE machine = ? AND session = ? AND n BETWEEN ? AND ? ORDER BY n",
    )
    .all(machine, session, from, to) as Row[];
}

/** 端末ごとの最後の取り込み（corpus のファイルの最新の mtime）。 */
export function lastIngest(paths: Paths): Map<string, number> {
  const latest = new Map<string, number>();
  for (const file of corpusFiles(paths))
    latest.set(
      file.machine,
      Math.max(latest.get(file.machine) ?? 0, file.mtimeMs),
    );
  return latest;
}
