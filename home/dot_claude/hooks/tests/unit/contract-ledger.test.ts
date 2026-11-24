import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

type FileText = { path: string; text: string };
function problems(ledger: string, files: FileText[], readme: string): string[] {
  const errors: string[] = [];
  const contracts: { id: string; heavy: boolean; refs: string[] }[] = [];
  const ids = new Set<string>();
  const refs: { path: string; title: string }[] = [];
  let prefix = "";
  let section = "";
  let current: (typeof contracts)[number] | undefined;
  const contractSection =
    /(?:^|\n)## 契約のテスト\n([\s\S]*?)(?=\n## |$)/.exec(readme)?.[1] ?? "";
  const exceptions = contractSection.match(/heavy の例外: ([^\n]*)/)?.[1] ?? "";
  for (const [i, line] of ledger.split("\n").entries()) {
    const area = /^## ([A-Z]+): \S/.exec(line);
    if (area) {
      prefix = area[1] ?? "";
      section = "";
      current = undefined;
      continue;
    }
    if (line.startsWith("### ")) {
      section = line.slice(4);
      current = undefined;
      continue;
    }
    if (!line || (section !== "Contracts" && section !== "Retired")) continue;
    const contract = /^- ([A-Z]+-[1-9][0-9]*): (\S.*?)$/.exec(line);
    if (contract && contract[1]?.startsWith(`${prefix}-`)) {
      const id = contract[1];
      if (ids.has(id)) errors.push(`duplicate ID: ${id}`);
      ids.add(id);
      if (section === "Contracts") {
        current = { id, heavy: line.endsWith(" (heavy)"), refs: [] };
        contracts.push(current);
        if (current.heavy && !exceptions.split(/[^A-Z0-9-]+/).includes(id))
          errors.push(`heavy exception missing: ${id}`);
      }
      continue;
    }
    const ref =
      /^  - ((?:unit|heavy|perf)\/[a-z0-9-]+\.test\.ts) > (contract ([A-Z]+-[1-9][0-9]*): \S.*)$/.exec(
        line,
      );
    if (section === "Contracts" && ref && current) {
      const path = ref[1] ?? "";
      const title = ref[2] ?? "";
      if (ref[3] !== current.id) errors.push(`wrong ID: ${i + 1}: ${line}`);
      current.refs.push(path);
      refs.push({ path, title });
      continue;
    }
    errors.push(`invalid ledger line ${i + 1}: ${line}`);
  }
  if (!contracts.length) errors.push("zero contracts");
  for (const c of contracts) {
    if (!c.refs.length) errors.push(`no references: ${c.id}`);
    if (!c.heavy && !c.refs.some((r) => r.startsWith("unit/")))
      errors.push(`no unit reference: ${c.id}`);
  }
  const marks: { path: string; title: string }[] = [];
  for (const file of files) {
    const valid = [
      ...file.text.matchAll(
        /\b(?:it|test)\(\s*"(contract [A-Z]+-[1-9][0-9]*: [^"\n]+)"\s*,/g,
      ),
    ];
    for (const match of valid)
      marks.push({ path: file.path, title: match[1] ?? "" });
    for (const occurrence of file.text.matchAll(/contract [A-Z]+-/g)) {
      if (
        !valid.some(
          (match) =>
            match.index! + match[0].indexOf("contract ") === occurrence.index,
        )
      ) {
        const line = file.text.slice(0, occurrence.index).split("\n").length;
        errors.push(`invalid mark: ${file.path}:${line}`);
      }
    }
  }
  for (const [name, list] of [
    ["ledger", refs],
    ["tests", marks],
  ] as const) {
    const seen = new Set<string>();
    for (const item of list) {
      if (seen.has(item.title))
        errors.push(`duplicate title ${name}: ${item.title}`);
      seen.add(item.title);
    }
  }
  for (const r of refs)
    if (!marks.some((m) => m.path === r.path && m.title === r.title))
      errors.push(`missing mark: ${r.path} > ${r.title}`);
  for (const m of marks)
    if (!refs.some((r) => r.path === m.path && r.title === m.title))
      errors.push(`unlisted mark: ${m.path} > ${m.title}`);
  return errors;
}

const ledger = `## DW: Document Workflow\n### Contracts\n- DW-1: x\n  - unit/a.test.ts > contract DW-1: a\n  - unit/a.test.ts > contract DW-1: b\n- DW-2: y\n  - unit/a.test.ts > contract DW-2: c\n`;
const files = [
  {
    path: "unit/a.test.ts",
    text: 'it("contract DW-1: a", () => {});\nit("contract DW-1: b", () => {});\nit("contract DW-2: c", () => {});',
  },
];
const readme = "## 契約のテスト\nheavy の例外: DW-19\n";
it("detects ledger drift on synthetic inputs", () => {
  deepStrictEqual(problems(ledger, files, readme), []);
  strictEqual(
    problems(
      ledger.replace("  - unit/a.test.ts > contract DW-1: b\n", ""),
      files,
      readme,
    ).filter((s) => s.startsWith("unlisted mark")).length,
    1,
  );
  const renamed = problems(
    ledger,
    [{ ...files[0]!, text: files[0]!.text.replace("DW-1: a", "DW-1: z") }],
    readme,
  );
  strictEqual(renamed.filter((s) => s.startsWith("missing mark")).length, 1);
  strictEqual(renamed.filter((s) => s.startsWith("unlisted mark")).length, 1);
  ok(
    problems(ledger + "### Retired\n- DW-1: old\n", files, readme).some((s) =>
      s.startsWith("duplicate ID"),
    ),
  );
  ok(
    problems(ledger.replace("DW-1: x", "DW-1: x (heavy)"), files, readme).some(
      (s) => s.startsWith("heavy exception missing"),
    ),
  );
  const heavy =
    "## DW: x\n### Contracts\n- DW-19: x\n  - heavy/x.test.ts > contract DW-19: a\n";
  const hf = [{ path: "heavy/x.test.ts", text: 'it("contract DW-19: a", f);' }];
  ok(
    problems(heavy, hf, readme).some((s) => s.startsWith("no unit reference")),
  );
  ok(
    !problems(heavy.replace("x\n  -", "x (heavy)\n  -"), hf, readme).some((s) =>
      s.startsWith("no unit reference"),
    ),
  );
  ok(
    problems(ledger + "- DW-1 bad\n", files, readme).some((s) =>
      s.startsWith("invalid ledger"),
    ),
  );
  ok(
    problems(
      ledger,
      [...files, { path: "unit/b.test.ts", text: "it(`contract DW-1: x`, f)" }],
      readme,
    ).some((s) => s.startsWith("invalid mark")),
  );
  ok(
    problems(ledger + "- DW-99: x\n", files, readme).some(
      (s) => s === "no references: DW-99",
    ),
  );
  ok(
    problems("## DW: x\n### Contracts\n", [], readme).includes(
      "zero contracts",
    ),
  );
  ok(
    problems(
      ledger.replace("contract DW-1: a", "contract DW-2: a"),
      files,
      readme,
    ).some((s) => s.startsWith("wrong ID")),
  );
  ok(
    problems(
      ledger + "  - unit/a.test.ts > contract DW-2: c\n",
      files,
      readme,
    ).some((s) => s.startsWith("duplicate title ledger")),
  );
  ok(
    problems(
      ledger,
      [{ ...files[0]!, text: files[0]!.text + '\nit("contract DW-2: c", f);' }],
      readme,
    ).some((s) => s.startsWith("duplicate title tests")),
  );
  ok(
    problems(
      ledger,
      [
        ...files,
        { path: "unit/b.test.ts", text: 'it("contract DW-1: x" + suffix, f)' },
      ],
      readme,
    ).some((s) => s.startsWith("invalid mark")),
  );
});

it("keeps the real ledger and test marks in sync", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const actual = ["unit", "heavy", "perf"].flatMap((suite) =>
    readdirSync(join(root, suite))
      .filter(
        (name) =>
          name.endsWith(".test.ts") && name !== "contract-ledger.test.ts",
      )
      .map((name) => ({
        path: `${suite}/${name}`,
        text: readFileSync(join(root, suite, name), "utf8"),
      })),
  );
  strictEqual(
    problems(
      readFileSync(join(root, "CONTRACTS.md"), "utf8"),
      actual,
      readFileSync(join(root, "README_TESTING.md"), "utf8"),
    ).join("\n"),
    "",
  );
});
