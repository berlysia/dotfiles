// readDueIndex alone reads files; the other functions are pure. This file is
// the canonical index-line grammar. Deploy a parser for a new format before
// writing that format: older parsers count unrecognized candidate lines as invalid.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";

export const FAILED_LINE = "[due] docs/plans/due.md を読めなかった";
export type DueIndexRead =
  | { kind: "absent" }
  | { kind: "failed" }
  | { kind: "text"; text: string };
export type DueEntry = { date: string; file: string };
const MAX_BYTES = 65_536;

export function readDueIndex(root: string): DueIndexRead {
  try {
    const rootReal = realpathSync(root);
    let dirReal = rootReal;
    for (const dir of ["docs", "plans"]) {
      dirReal = realpathSync(join(dirReal, dir));
      const inside = relative(rootReal, dirReal);
      if (inside.startsWith("..") || isAbsolute(inside))
        return { kind: "failed" };
    }
    const path = join(dirReal, "due.md");
    if (!lstatSync(path).isFile()) return { kind: "failed" };
    const fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_BYTES) return { kind: "failed" };
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let size = 0;
      while (size < buffer.length) {
        const count = readSync(fd, buffer, size, buffer.length - size, null);
        if (count === 0) break;
        size += count;
      }
      return size > MAX_BYTES
        ? { kind: "failed" }
        : { kind: "text", text: buffer.toString("utf8", 0, size) };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    return {
      kind:
        error instanceof Error && "code" in error && error.code === "ENOENT"
          ? "absent"
          : "failed",
    };
  }
}

export function parseDueIndex(text: string): {
  entries: DueEntry[];
  invalid: number;
} {
  const entries: DueEntry[] = [];
  let invalid = 0;
  for (const line of text
    .replace(/^\ufeff/, "")
    .split("\n")
    .map((value) => value.replace(/\r$/, ""))) {
    if (!/^- \d{4}-\d{2}-\d{2} \[/.test(line)) continue;
    if ([...line].length > 300) {
      invalid++;
      continue;
    }
    const match =
      /^- (\d{4}-\d{2}-\d{2}) \[([^\]\r\n]+)\]\(([A-Za-z0-9][A-Za-z0-9_.-]{0,96}\.md)(?:#([^\s)]*))?\)$/.exec(
        line,
      );
    if (
      !match ||
      [...(match[2] ?? "")].length > 60 ||
      [...(match[4] ?? "")].length > 200
    ) {
      invalid++;
      continue;
    }
    const date = match[1] ?? "";
    const [y, m, d] = date.split("-").map(Number) as [number, number, number];
    const calendar = new Date(Date.UTC(y, m - 1, d));
    if (
      calendar.getUTCFullYear() !== y ||
      calendar.getUTCMonth() !== m - 1 ||
      calendar.getUTCDate() !== d
    ) {
      invalid++;
      continue;
    }
    entries.push({ date, file: match[3] ?? "" });
  }
  return { entries, invalid };
}

export function buildDueNotice(
  entries: readonly DueEntry[],
  invalid: number,
  today: string,
): string | null {
  const due = entries
    .filter(({ date }) => date <= today)
    .sort((a, b) =>
      a.date < b.date
        ? -1
        : a.date > b.date
          ? 1
          : a.file < b.file
            ? -1
            : a.file > b.file
              ? 1
              : 0,
    );
  if (due.length === 0)
    return invalid > 0
      ? `[due] docs/plans/due.md に読めない行 ${invalid} 件。→ 行形式を修正するか、hooks の版を確認する`
      : null;
  const items = due
    .slice(0, 3)
    .map(({ date, file }) => `${date} ${file}`)
    .join("、");
  return `[due] 期日を過ぎた残件 ${due.length} 件: ${items}${due.length > 3 ? `（他 ${due.length - 3} 件）` : ""}。${invalid > 0 ? `形の誤り ${invalid} 件。` : ""}→ 挙げたファイルの、期日の印のある節を読む`;
}

export function localToday(now: Date): string {
  return `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}
