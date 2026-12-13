// Chooses the unit test files that a set of staged paths can affect.
//
// Pure: file contents come in through `readFile`, and nothing here starts git or
// a process. unit tests run with git forbidden (CLAUDE_TEST_FORBID_GIT), so the
// staged list is produced by scripts/hooks/pre-commit and handed in.
//
// Why a selection that fails is reported as over-limit and not as "run
// everything": the commit hook would then spend a minute on a broken selector,
// and CI's `Tests (unit)` is the check that runs the whole suite anyway.
import { posix } from "node:path";

export const DEFAULT_LIMIT = 10;

// A change to any of these can alter every test, so no subset is trustworthy.
// The preload and everything it imports (the git shim, for one) are added by
// closureOf() below.
const GLOBAL_INPUTS = [
  "scripts/run-unit-tests.mjs",
  "scripts/select-related-tests.mjs",
  "scripts/os-only-tests.mjs",
  "scripts/run-tests.mjs",
  "scripts/test-suites.mjs",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
];
const PRELOAD = "home/dot_claude/hooks/tests/preload-test-env.mjs";

const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const IMPORT_PATTERN =
  /\bimport\s*(?:[^'"()]*?\bfrom\s*)?["']([^"']+)["']|\bexport\s+[^'"();]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
const MISSING_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);

/** Paths in `git diff --cached --name-status -z` output, renames and copies included. */
export function parseNameStatusZ(output) {
  const tokens = output.split("\0");
  if (tokens.at(-1) === "") tokens.pop();
  const paths = [];
  for (let i = 0; i < tokens.length;) {
    const status = tokens[i++];
    const width = /^[RC]/.test(status) ? 2 : 1;
    const taken = tokens.slice(i, i + width);
    if (taken.length < width || taken.some((path) => path === "")) {
      throw new Error(`malformed --name-status -z record at "${status}"`);
    }
    paths.push(...taken);
    i += width;
  }
  return paths;
}

function importedPaths(importer, text) {
  const found = [];
  for (const match of text.matchAll(IMPORT_PATTERN)) {
    const specifier = match[1] ?? match[2] ?? match[3];
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
    const base = posix.normalize(
      posix.join(posix.dirname(importer), specifier),
    );
    const ext = posix.extname(base);
    const sources = [".ts", ".mts", ".tsx", ".mjs", ".js"];
    found.push(base);
    // TypeScript writes the emitted extension; the file on disk may be .ts.
    if (ext === ".js" || ext === ".mjs") {
      found.push(base.slice(0, -ext.length) + ".ts");
    }
    if (ext === "") {
      for (const source of sources) {
        found.push(base + source, posix.join(base, `index${source}`));
      }
    }
  }
  return found;
}

/**
 * Every path reachable from `entry` through relative imports, read from the
 * working tree. A path that does not exist (a deleted source) stays in the set
 * so that staging its deletion still matches; any other read error is thrown.
 */
export function closureOf(entry, readFile) {
  const reached = new Set([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.pop();
    if (!SOURCE_EXTENSIONS.test(current)) continue;
    let text;
    try {
      text = readFile(current);
    } catch (error) {
      if (MISSING_CODES.has(error?.code)) continue;
      throw error;
    }
    for (const next of importedPaths(current, text)) {
      if (reached.has(next)) continue;
      reached.add(next);
      queue.push(next);
    }
  }
  return reached;
}

function overLimit(limit, reason, extra = {}) {
  return { kind: "over-limit", limit, reason, ...extra };
}

/**
 * @param {object} input
 * @param {string} input.nameStatusZ `git diff --cached --name-status -z` output
 * @param {string[]} input.testFiles candidate test files, repo-relative
 * @param {(path: string) => string} input.readFile working-tree reader
 * @param {string} input.platform
 * @param {Record<string, {os: string[], reason: string}>} input.osOnly
 * @param {number} [input.limit]
 * @returns one of run | none | os-excluded | over-limit
 */
export function selectRelatedTests({
  nameStatusZ,
  testFiles,
  readFile,
  platform,
  osOnly,
  slowOn = {},
  runSlow = false,
  limit = DEFAULT_LIMIT,
}) {
  try {
    const changed = new Set(
      parseNameStatusZ(nameStatusZ).map((path) => posix.normalize(path)),
    );
    if (changed.size === 0) return { kind: "none" };

    const globalInputs = new Set(GLOBAL_INPUTS);
    for (const path of closureOf(PRELOAD, readFile)) globalInputs.add(path);
    const globalHit = [...changed].find((path) => globalInputs.has(path));
    if (globalHit) {
      return overLimit(limit, `${globalHit} affects every test file`, {
        path: globalHit,
      });
    }

    const basenames = [...changed].map((path) => posix.basename(path));
    const selected = [];
    for (const file of testFiles.map((name) => posix.normalize(name))) {
      const rules = [];
      if (changed.has(file)) rules.push("a");
      const reached = closureOf(file, readFile);
      reached.delete(file);
      if ([...reached].some((path) => changed.has(path))) rules.push("b");
      const body = readFile(file);
      if (basenames.some((name) => body.includes(name))) rules.push("c");
      if (rules.length > 0) selected.push({ file, rules });
    }

    const excluded = [];
    const runnable = selected.filter(({ file }) => {
      const entry = osOnly[file];
      if (entry && !entry.os.includes(platform)) {
        excluded.push({ file, os: entry.os, reason: entry.reason, platform });
        return false;
      }
      if (!runSlow && slowOn[file]?.platforms.includes(platform)) {
        excluded.push({
          file,
          reason: `slow on ${platform}`,
          platform,
          slow: true,
        });
        return false;
      }
      return true;
    });

    if (runnable.length === 0) {
      return excluded.length > 0
        ? { kind: "os-excluded", excluded }
        : { kind: "none" };
    }
    if (runnable.length > limit) {
      return overLimit(limit, `${runnable.length} test files are related`, {
        count: runnable.length,
        excluded,
      });
    }
    return {
      kind: "run",
      files: runnable.map(({ file }) => file),
      onlyByBasename: runnable
        .filter(({ rules }) => rules.length === 1 && rules[0] === "c")
        .map(({ file }) => file),
      excluded,
    };
  } catch (error) {
    return overLimit(limit, `selection failed: ${error?.message ?? error}`, {
      failed: true,
    });
  }
}
