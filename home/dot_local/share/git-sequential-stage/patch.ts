// Pure parsing and selection for git-sequential-stage. No git, no I/O, so the
// unit suite (which may not start git) can cover it.

export type Hunk = {
  /** The `@@ -a,b +c,d @@ ...` line. */
  header: string;
  /** Body lines (" ", "+", "-", "\\" prefixed), without trailing newlines. */
  lines: string[];
};

export type FileDiff = {
  /** The `diff --git` line. */
  gitLine: string;
  /** Extended header lines between `diff --git` and `---` (index, mode, rename ...). */
  extended: string[];
  /** `--- ` and `+++ ` lines, or null when the diff has none (binary, mode only, pure rename). */
  minus: string | null;
  plus: string | null;
  /** Lines of a `GIT binary patch` or `Binary files ... differ` section. */
  binaryLines: string[];
  oldPath: string | null;
  newPath: string | null;
  isNew: boolean;
  isDeleted: boolean;
  isRename: boolean;
  isBinary: boolean;
  oldMode: string | null;
  newMode: string | null;
  hunks: Hunk[];
};

export class SpecError extends Error {}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Decodes a C-style quoted path as git writes it (core.quotePath). */
export function unquoteCPath(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  const bytes: number[] = [];
  const enc = new TextEncoder();
  for (let i = 1; i < raw.length; i++) {
    const ch = raw[i] ?? "";
    if (ch === '"') break;
    if (ch !== "\\") {
      bytes.push(...enc.encode(ch));
      continue;
    }
    const next = raw[++i] ?? "\\";
    if (next >= "0" && next <= "7") {
      bytes.push(Number.parseInt(raw.slice(i, i + 3), 8));
      i += 2;
      continue;
    }
    const map: Record<string, number> = {
      a: 7,
      b: 8,
      t: 9,
      n: 10,
      v: 11,
      f: 12,
      r: 13,
      '"': 34,
      "\\": 92,
    };
    bytes.push(map[next] ?? next.charCodeAt(0));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Path from a `--- a/x` / `+++ b/x` line; null for /dev/null. */
function pathFromMarker(line: string): string | null {
  let rest = line.slice(4);
  // git appends a tab only for paths with spaces in some modes; strip that one tab.
  if (!rest.startsWith('"') && rest.endsWith("\t")) rest = rest.slice(0, -1);
  if (rest === "/dev/null") return null;
  const path = unquoteCPath(rest);
  return stripPrefix(path);
}

function stripPrefix(path: string): string {
  const slash = path.indexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

/** Paths from `diff --git a/x b/y` when no other line names them. */
function pathsFromGitLine(line: string): [string, string] | null {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const end = findQuoteEnd(rest, 0);
    const a = unquoteCPath(rest.slice(0, end + 1));
    const b = rest.slice(end + 2);
    return [stripPrefix(a), stripPrefix(unquoteCPath(b))];
  }
  // Unquoted: both halves are the same length when the path did not change.
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === " ") {
    const a = stripPrefix(rest.slice(0, half));
    const b = stripPrefix(rest.slice(half + 1));
    if (a === b) return [a, b];
  }
  const split = rest.lastIndexOf(" b/");
  if (split < 0) return null;
  return [
    stripPrefix(rest.slice(0, split)),
    stripPrefix(rest.slice(split + 1)),
  ];
}

function findQuoteEnd(s: string, start: number): number {
  for (let i = start + 1; i < s.length; i++) {
    if (s[i] === "\\") i++;
    else if (s[i] === '"') return i;
  }
  return s.length - 1;
}

export function parsePatch(text: string): FileDiff[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  // Reads past the end as "" so the loops below need no index checks.
  const L = (k: number): string => lines[k] ?? "";
  const files: FileDiff[] = [];
  let i = 0;
  while (i < lines.length && !L(i).startsWith("diff --git ")) i++;
  while (i < lines.length) {
    const file: FileDiff = {
      gitLine: L(i),
      extended: [],
      minus: null,
      plus: null,
      binaryLines: [],
      oldPath: null,
      newPath: null,
      isNew: false,
      isDeleted: false,
      isRename: false,
      isBinary: false,
      oldMode: null,
      newMode: null,
      hunks: [],
    };
    i++;
    let renameFrom: string | null = null;
    let renameTo: string | null = null;
    // Extended header.
    while (i < lines.length && !L(i).startsWith("diff --git ")) {
      const line = L(i);
      if (line.startsWith("--- ") || line.startsWith("@@ ")) break;
      if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        file.isBinary = true;
        while (i < lines.length && !L(i).startsWith("diff --git ")) {
          file.binaryLines.push(L(i));
          i++;
        }
        break;
      }
      file.extended.push(line);
      if (line.startsWith("new file mode ")) {
        file.isNew = true;
        file.newMode = line.slice("new file mode ".length);
      } else if (line.startsWith("deleted file mode ")) {
        file.isDeleted = true;
        file.oldMode = line.slice("deleted file mode ".length);
      } else if (line.startsWith("old mode ")) {
        file.oldMode = line.slice("old mode ".length);
      } else if (line.startsWith("new mode ")) {
        file.newMode = line.slice("new mode ".length);
      } else if (line.startsWith("rename from ")) {
        renameFrom = unquoteCPath(line.slice("rename from ".length));
      } else if (line.startsWith("rename to ")) {
        renameTo = unquoteCPath(line.slice("rename to ".length));
      }
      i++;
    }
    if (i < lines.length && L(i).startsWith("--- ")) {
      file.minus = L(i);
      file.plus = lines[i + 1] ?? null;
      if (!file.plus?.startsWith("+++ ")) {
        throw new SpecError(`malformed patch: no +++ line after ${file.minus}`);
      }
      file.oldPath = pathFromMarker(file.minus);
      file.newPath = pathFromMarker(file.plus);
      i += 2;
    }
    // Hunks.
    while (i < lines.length && L(i).startsWith("@@ ")) {
      const header = L(i);
      const m = HUNK_HEADER.exec(header);
      if (!m) throw new SpecError(`malformed hunk header: ${header}`);
      const [, , oldCount, , newCount] = m;
      let oldLeft = oldCount === undefined ? 1 : Number(oldCount);
      let newLeft = newCount === undefined ? 1 : Number(newCount);
      const body: string[] = [];
      i++;
      while (i < lines.length && (oldLeft > 0 || newLeft > 0)) {
        const line = L(i);
        const tag = line[0] ?? " "; // an empty line is a context line whose space was stripped
        if (tag === " ") {
          oldLeft--;
          newLeft--;
        } else if (tag === "-") oldLeft--;
        else if (tag === "+") newLeft--;
        else if (tag !== "\\") break;
        body.push(line);
        i++;
      }
      while (i < lines.length && L(i).startsWith("\\")) {
        body.push(L(i));
        i++;
      }
      if (oldLeft > 0 || newLeft > 0) {
        throw new SpecError(
          `malformed patch: hunk is shorter than its header: ${header}`,
        );
      }
      file.hunks.push({ header, lines: body });
    }
    if (file.minus === null) {
      const paths = pathsFromGitLine(file.gitLine);
      file.oldPath = file.isNew ? null : (renameFrom ?? paths?.[0] ?? null);
      file.newPath = file.isDeleted ? null : (renameTo ?? paths?.[1] ?? null);
    }
    if (renameFrom !== null && renameTo !== null) {
      file.isRename = true;
      file.oldPath = renameFrom;
      file.newPath = renameTo;
    }
    // Anything else before the next file (e.g. a trailing signature) is ignored.
    while (i < lines.length && !L(i).startsWith("diff --git ")) i++;
    files.push(file);
  }
  return files;
}

/** The path a user names a file diff by: the new path, or the old one for a deletion. */
export function displayPath(file: FileDiff): string {
  return (file.newPath ?? file.oldPath) as string;
}

export function countHunks(files: FileDiff[]): string[] {
  return files
    .map((f) => {
      const n =
        f.isBinary || f.hunks.length === 0 ? "*" : String(f.hunks.length);
      return `${displayPath(f)}: ${n}`;
    })
    .sort();
}

export type Selection = {
  file: FileDiff;
  /** 0-based hunk indexes in ascending order, or "all". */
  hunks: number[] | "all";
};

/** Parses `path:1,3` / `path:*`. The path may itself contain ':'. */
export function parseSpec(spec: string): {
  path: string;
  hunks: number[] | "all";
} {
  const colon = spec.lastIndexOf(":");
  if (colon <= 0)
    throw new SpecError(`invalid -hunk "${spec}": expected <path>:<n,m|*>`);
  const path = spec.slice(0, colon);
  const list = spec.slice(colon + 1);
  if (list === "*") return { path, hunks: "all" };
  const hunks: number[] = [];
  for (const part of list.split(",")) {
    if (!/^[1-9]\d*$/.test(part)) {
      throw new SpecError(
        `invalid -hunk "${spec}": "${part}" is not a hunk number (1-based)`,
      );
    }
    hunks.push(Number(part));
  }
  return { path, hunks };
}

export function selectHunks(files: FileDiff[], specs: string[]): Selection[] {
  const byPath = new Map<string, FileDiff>();
  for (const f of files) {
    if (f.newPath !== null) byPath.set(f.newPath, f);
    if (f.oldPath !== null && !byPath.has(f.oldPath)) byPath.set(f.oldPath, f);
  }
  const chosen = new Map<FileDiff, Set<number> | "all">();
  const order: FileDiff[] = [];
  for (const spec of specs) {
    const { path, hunks } = parseSpec(spec);
    const file = byPath.get(path);
    if (!file) throw new SpecError(`"${path}" is not in the patch`);
    if (!chosen.has(file)) order.push(file);
    const prev = chosen.get(file);
    if (hunks === "all") {
      if (prev !== undefined)
        throw new SpecError(`"${path}" is given more than once`);
      chosen.set(file, "all");
      continue;
    }
    if (file.isBinary || file.hunks.length === 0) {
      throw new SpecError(`"${path}" has no text hunks; use "${path}:*"`);
    }
    if (prev === "all")
      throw new SpecError(`"${path}" is given more than once`);
    const set = prev ?? new Set<number>();
    for (const n of hunks) {
      if (n > file.hunks.length) {
        throw new SpecError(
          `"${path}" has ${file.hunks.length} hunk(s); ${n} is out of range`,
        );
      }
      if (set.has(n - 1))
        throw new SpecError(`hunk ${n} of "${path}" is given more than once`);
      set.add(n - 1);
    }
    chosen.set(file, set);
  }
  return order.map((file) => {
    const c = chosen.get(file) as Set<number> | "all";
    return { file, hunks: c === "all" ? "all" : [...c].sort((a, b) => a - b) };
  });
}

/** Index facts the header depends on, read from the index the patch goes to. */
export type IndexState = {
  /** Mode of the path in the index, or null when absent or only intent-to-add. */
  modeOf(path: string): string | null;
};

/**
 * One patch for `git apply --cached` holding the given hunks of one file.
 * The header follows the index: a rename header only while the old path is
 * there and the new one is not, mode lines only while the mode differs.
 */
export function buildPatch(
  file: FileDiff,
  hunks: Hunk[],
  index: IndexState,
): string {
  const out: string[] = [];
  const renamePending =
    file.isRename &&
    file.oldPath !== null &&
    file.newPath !== null &&
    index.modeOf(file.oldPath) !== null &&
    index.modeOf(file.newPath) === null;
  if (file.isNew || file.isDeleted || renamePending) {
    out.push(file.gitLine, ...file.extended);
    if (file.minus && file.plus) out.push(file.minus, file.plus);
  } else {
    // A plain modification of the new path.
    const path = file.newPath as string;
    // Only files with hunks get here, and those always have a +++ line.
    if (file.plus === null) throw new SpecError(`"${path}" has no +++ line`);
    const b = file.plus.slice(4);
    const a = b.startsWith('"') ? `"a/${b.slice(3)}` : `a/${b.slice(2)}`;
    out.push(`diff --git ${a} ${b}`);
    const current = index.modeOf(path);
    if (file.newMode !== null && current !== null && current !== file.newMode) {
      out.push(`old mode ${current}`, `new mode ${file.newMode}`);
    }
    out.push(`--- ${a}`, `+++ ${b}`);
  }
  for (const h of hunks) out.push(h.header, ...h.lines);
  return `${out.join("\n")}\n`;
}
