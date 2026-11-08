import { deepStrictEqual } from "node:assert";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Hooks and CLIs run with the opened repository as cwd. Plain `bun` there
// executes a preload from that repository's bunfig.toml and loads its .env,
// so every launch in a launch-configuration file must carry these flags or
// use the chezmoi template that holds them. Install scripts are excluded on
// purpose: they run in a fixed directory and rely on its bunfig.toml.
const REQUIRED = ["--config=/dev/null", "--no-env-file", "--no-install"];
const TEMPLATE = 'includeTemplate "bun-runtime"';
// Subcommands that do not run a script, and what follows `bun` when it is a
// value or a test (`command -v bun >/dev/null`, `[ -n "$bun_bin" ]`,
// `bun = "1.4.4"`, `pnpm | bun | npm`), or a permission pattern (`bun run *)`).
const NOT_A_LAUNCH =
  /^(?:(?:install|add|remove|update|test|pm|x|outdated|upgrade)\b|--version|-v\b|[=\]>|&;)]|2>|run \*\))/;

export function missingFlagLines(
  path: string,
  text: string,
): readonly string[] {
  const problems: string[] = [];
  text.split("\n").forEach((line, index) => {
    if (/^\s*(#|\/\/)/.test(line)) return;
    for (const match of line.matchAll(
      /(?:^|[\s"'`;|&(=])(?:bun|"\$bun_bin")\s+(\S.*)$/g,
    )) {
      const rest = match[1] ?? "";
      if (NOT_A_LAUNCH.test(rest)) continue;
      if (line.includes(TEMPLATE)) continue;
      if (REQUIRED.every((flag) => line.includes(flag))) continue;
      problems.push(`${path}:${index + 1}`);
    }
  });
  return problems;
}

function launchConfigFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const rel = relative(root, path);
      if (
        name === "node_modules" ||
        name === "tests" ||
        name === ".chezmoiscripts" ||
        name === ".chezmoitemplates"
      )
        continue;
      if (statSync(path).isDirectory()) walk(path);
      else if (
        /\.(json|json\.tmpl|sh|sh\.tmpl|toml|toml\.tmpl)$/.test(name) ||
        name.startsWith("executable_")
      )
        found.push(rel);
    }
  };
  walk(join(root, "home"));
  return found.sort();
}

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

test("every bun launch in launch-configuration files ignores cwd config", () => {
  const problems = launchConfigFiles(repoRoot).flatMap((rel) =>
    missingFlagLines(rel, readFileSync(join(repoRoot, rel), "utf8")),
  );
  deepStrictEqual(problems, []);
});

test("detects a bare launch and accepts the safe forms", () => {
  deepStrictEqual(missingFlagLines("a", 'exec bun run --silent "$HOME/x.ts"'), [
    "a:1",
  ]);
  deepStrictEqual(
    missingFlagLines("a", '"command": "bun /home/u/.claude/hooks/x.ts"'),
    ["a:1"],
  );
  deepStrictEqual(missingFlagLines("a", '"$bun_bin" "$impl"'), ["a:1"]);
  deepStrictEqual(
    missingFlagLines(
      "a",
      'exec bun --config=/dev/null --no-env-file --no-install run --silent "$HOME/x.ts"',
    ),
    [],
  );
  deepStrictEqual(
    missingFlagLines(
      "a",
      '"command": "{{ includeTemplate "bun-runtime" . | trim }} /x.ts"',
    ),
    [],
  );
  deepStrictEqual(
    missingFlagLines(
      "a",
      "bun install --frozen-lockfile\n# bun reads bunfig.toml\ncommand -v bun >/dev/null",
    ),
    [],
  );
});
