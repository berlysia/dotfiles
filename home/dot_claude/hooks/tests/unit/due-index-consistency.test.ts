import { deepStrictEqual, ok } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseDueIndex } from "../../lib/due-notice.ts";

function consistencyErrors(
  files: ReadonlyMap<string, string>,
  index: string,
): string[] {
  const errors: string[] = [];
  const { entries, invalid } = parseDueIndex(index);
  if (invalid) errors.push(`形の誤り: ${invalid}`);
  const balance = new Map<string, number>();
  const add = (key: string, delta: number) =>
    balance.set(key, (balance.get(key) ?? 0) + delta);
  for (const [file, text] of files) {
    if (file === "due.md" || !file.endsWith(".md") || file.includes("/"))
      continue;
    let fence: { char: string; length: number } | null = null;
    let heading = false;
    for (const line of text.replace(/^\ufeff/, "").split(/\r?\n/)) {
      const edge = /^(`{3,}|~{3,})(.*)$/.exec(line);
      if (edge) {
        const run = edge[1] ?? "";
        if (!fence) fence = { char: run[0] ?? "", length: run.length };
        else if (
          run[0] === fence.char &&
          run.length >= fence.length &&
          !(edge[2] ?? "").trim()
        )
          fence = null;
        heading = false;
        continue;
      }
      if (fence) continue;
      const marker = /^<!-- due: (\d{4}-\d{2}-\d{2}) -->$/.exec(line.trim());
      if (heading && marker) add(`${file} ${marker[1]}`, 1);
      // oxfmt inserts a blank line after a heading, so blank lines keep the
      // heading in scope; the first non-blank line decides.
      if (heading && line.trim() === "") continue;
      heading = /^#{1,6}(?:\s|$)/.test(line);
    }
  }
  for (const { date, file } of entries) {
    if (!files.has(file)) errors.push(`ファイルがない: ${file}`);
    add(`${file} ${date}`, -1);
  }
  for (const [key, count] of balance) {
    if (count > 0) errors.push(`索引にない: ${key} (${count})`);
    if (count < 0) errors.push(`印がない: ${key} (${-count})`);
  }
  return errors;
}
const marker = "# Work\n<!-- due: 2026-12-06 -->\n";
const index = "- 2026-12-06 [Work](a.md)";

test("fixture: matching marker and index", () =>
  deepStrictEqual(consistencyErrors(new Map([["a.md", marker]]), index), []));
test("fixture: missing index, marker, file and changed dates", () => {
  ok(
    consistencyErrors(new Map([["a.md", marker]]), "").some((e) =>
      e.includes("索引にない: a.md 2026-12-06"),
    ),
  );
  ok(
    consistencyErrors(new Map([["a.md", ""]]), index).some((e) =>
      e.includes("印がない"),
    ),
  );
  ok(
    consistencyErrors(new Map(), index).some((e) =>
      e.includes("ファイルがない: a.md"),
    ),
  );
  const changed = consistencyErrors(
    new Map([["a.md", marker]]),
    index.replace("12-06", "12-07"),
  );
  ok(changed.some((e) => e.includes("索引にない")));
  ok(changed.some((e) => e.includes("印がない")));
});
test("fixture: fences and intervening body lines do not mark sections", () => {
  for (const fence of ["```", "~~~"])
    deepStrictEqual(
      consistencyErrors(
        new Map([
          [
            "a.md",
            `${fence}\n${marker}${fence}\n# Open\nbody\n<!-- due: 2026-12-06 -->`,
          ],
        ]),
        "",
      ),
      [],
    );
});
test("fixture: blank lines between heading and marker still mark the section", () =>
  deepStrictEqual(
    consistencyErrors(
      new Map([["a.md", "# Work\n\n\n<!-- due: 2026-12-06 -->\nbody\n"]]),
      index,
    ),
    [],
  ));
test("fixture: multiset preserves duplicate markers", () =>
  ok(
    consistencyErrors(new Map([["a.md", marker + marker]]), index).some((e) =>
      e.includes("索引にない"),
    ),
  ));
test("fixture: malformed calendar line fails validation", () =>
  ok(
    consistencyErrors(
      new Map([["a.md", ""]]),
      "- 2026-02-30 [x](a.md)",
    ).includes("形の誤り: 1"),
  ));

test("real: dotfiles index matches every marker", () => {
  const root = fileURLToPath(new URL("../../../../../", import.meta.url));
  const dir = join(root, "docs/plans");
  const files = new Map(
    readdirSync(dir)
      .filter((file) => file.endsWith(".md") && file !== "due.md")
      .map((file) => [file, readFileSync(join(dir, file), "utf8")]),
  );
  deepStrictEqual(
    consistencyErrors(files, readFileSync(join(dir, "due.md"), "utf8")),
    [],
  );
});
