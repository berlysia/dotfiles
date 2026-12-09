// この端末の記録から本文を取り出し、corpus/<machine>/<harness>/<session>.jsonl に足す。
// 変わった（大きさか mtime が違う）ファイルだけを読み、末尾の改行の無い行は次回に回す。
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  type Harness,
  type LineResult,
  parseClaudeLine,
  parseCodexLine,
} from "./extract.ts";
import { ensurePrivateDir, NAME_RE, type Paths } from "./paths.ts";

/** corpus の 1 行。n は 1 から始まる通し番号。 */
export type CorpusLine = {
  n: number;
  ts: string;
  role: "user" | "assistant";
  cwd: string | null;
  text: string;
};

type FileState = {
  size: number;
  mtimeMs: number;
  offset: number;
  sessionId: string | null;
  cwd: string | null;
  n: number;
  /** subagent の rollout など、取らないと決めたファイル。 */
  ignored: boolean;
};
/** parser は読み方の版。SOURCES の parser と違えば、各ファイルを最初から読み直す。無ければ 1。 */
type HarnessState = {
  v: 1;
  parser?: number;
  files: Record<string, FileState>;
};

const CHUNK = 4 * 1024 * 1024;

function isRegularFile(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}
function isRealDir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}
function list(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** `~/.claude/projects/<dir>/<session>.jsonl`（subagents/ の下は読まない）。 */
function claudeSources(home: string): string[] {
  const root = join(home, ".claude", "projects");
  if (!isRealDir(root)) return [];
  const files: string[] = [];
  for (const project of list(root)) {
    const dir = join(root, project);
    if (!isRealDir(dir)) continue;
    for (const name of list(dir))
      if (name.endsWith(".jsonl") && isRegularFile(join(dir, name)))
        files.push(join(dir, name));
  }
  return files;
}

/** `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`。 */
function codexSources(home: string): string[] {
  const root = join(home, ".codex", "sessions");
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (!isRealDir(dir)) return;
    for (const name of list(dir)) {
      const path = join(dir, name);
      if (depth < 3) walk(path, depth + 1);
      else if (
        name.startsWith("rollout-") &&
        name.endsWith(".jsonl") &&
        isRegularFile(path)
      )
        files.push(path);
    }
  };
  walk(root, 0);
  return files;
}

/**
 * parser は読み方を変えて拾う行が変わったときに上げる。上げると、前の版で末尾まで読んだ記録も読み直す。
 * codex の 2 は、発言を event_msg の item_completed から読む版。
 */
export const SOURCES: Record<
  Harness,
  {
    list: (home: string) => string[];
    parse: (line: string) => LineResult;
    parser: number;
  }
> = {
  claude: { list: claudeSources, parse: parseClaudeLine, parser: 1 },
  codex: { list: codexSources, parse: parseCodexLine, parser: 2 },
};

function statePath(paths: Paths, harness: Harness): string {
  return join(paths.state, `${harness}.json`);
}

function readState(paths: Paths, harness: Harness): HarnessState {
  try {
    const raw = JSON.parse(readFileSync(statePath(paths, harness), "utf8")) as
      | HarnessState
      | undefined;
    if (raw?.v === 1 && typeof raw.files === "object" && raw.files !== null)
      return raw;
  } catch {
    // 初回
  }
  return { v: 1, files: {} };
}

function writeState(paths: Paths, harness: Harness, state: HarnessState) {
  ensurePrivateDir(paths.state);
  const file = statePath(paths, harness);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
}

/** start から完全な行だけを読む。返す end は最後の改行の直後。 */
function readCompleteLines(
  path: string,
  start: number,
  size: number,
  onLine: (line: string) => void,
): number {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    let position = start;
    let consumed = start;
    let carry = Buffer.alloc(0);
    while (position < size) {
      const length = Math.min(CHUNK, size - position);
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, position);
      if (read === 0) break;
      position += read;
      let data = Buffer.concat([carry, buffer.subarray(0, read)]);
      let newline = data.indexOf(0x0a);
      while (newline >= 0) {
        onLine(data.subarray(0, newline).toString("utf8"));
        consumed += newline + 1;
        data = data.subarray(newline + 1);
        newline = data.indexOf(0x0a);
      }
      carry = data;
    }
    return consumed;
  } finally {
    closeSync(fd);
  }
}

export type IndexLocalResult = { files: number; utterances: number };

/** この端末の記録を corpus へ取り込む。 */
export function indexLocal(
  paths: Paths,
  machine: string,
  sources: typeof SOURCES = SOURCES,
): IndexLocalResult {
  let files = 0;
  let utterances = 0;
  for (const harness of Object.keys(sources) as Harness[]) {
    const source = sources[harness];
    const read = readState(paths, harness);
    const stale = (read.parser ?? 1) !== source.parser;
    const state: HarnessState = stale
      ? { v: 1, parser: source.parser, files: {} }
      : read;
    const outDir = join(paths.corpus, machine, harness);
    let dirty = stale;
    for (const path of source.list(paths.home)) {
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (!st.isFile() || st.isSymbolicLink()) continue;
      const prev = state.files[path];
      if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs)
        continue;
      if (prev?.ignored) {
        state.files[path] = { ...prev, size: st.size, mtimeMs: st.mtimeMs };
        dirty = true;
        continue;
      }
      // 小さくなったら作り直された記録として最初から読む。
      const restart = prev === undefined || st.size < prev.offset;
      const fileState: FileState = restart
        ? {
            size: 0,
            mtimeMs: 0,
            offset: 0,
            sessionId: harness === "claude" ? basename(path, ".jsonl") : null,
            cwd: null,
            n: 0,
            ignored: false,
          }
        : { ...prev };
      if (fileState.sessionId !== null && !NAME_RE.test(fileState.sessionId))
        fileState.ignored = true;
      const lines: CorpusLine[] = [];
      let truncate = restart;
      try {
        fileState.offset = readCompleteLines(
          path,
          fileState.offset,
          st.size,
          (line) => {
            if (fileState.ignored) return;
            const result = source.parse(line);
            if (result.kind === "meta") {
              if (fileState.sessionId === null) {
                fileState.sessionId = result.sessionId;
                fileState.cwd = result.cwd;
                if (result.subagent || !NAME_RE.test(result.sessionId))
                  fileState.ignored = true;
              }
              return;
            }
            if (result.kind !== "utterance" || fileState.sessionId === null)
              return;
            const u = result.utterance;
            if (u.cwd !== null) fileState.cwd = u.cwd;
            fileState.n += 1;
            lines.push({
              n: fileState.n,
              ts: u.ts,
              role: u.role,
              cwd: u.cwd ?? fileState.cwd,
              text: u.text,
            });
          },
        );
      } catch {
        continue;
      }
      fileState.size = st.size;
      fileState.mtimeMs = st.mtimeMs;
      state.files[path] = fileState;
      dirty = true;
      if (fileState.ignored || fileState.sessionId === null) continue;
      if (lines.length === 0 && !truncate) continue;
      ensurePrivateDir(outDir);
      const out = join(outDir, `${fileState.sessionId}.jsonl`);
      const body = lines.map((l) => `${JSON.stringify(l)}\n`).join("");
      if (truncate) writeFileSync(out, body, { mode: 0o600 });
      else appendFileSync(out, body, { mode: 0o600 });
      truncate = false;
      files += 1;
      utterances += lines.length;
    }
    if (dirty) writeState(paths, harness, state);
  }
  return { files, utterances };
}
