import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const required = [
  "scripts/run-unit-tests.mjs",
  "scripts/select-related-tests.mjs",
  "scripts/os-only-tests.mjs",
  "scripts/run-tests.mjs",
  "scripts/test-suites.mjs",
  "home/dot_claude/hooks/tests/**/*.mjs",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  "tests/**",
  "scripts/hooks/**",
];

function pullRequestPaths(yaml) {
  const section = yaml.match(
    /^  pull_request:\n([\s\S]*?)(?=^  \w|$(?![\s\S]))/m,
  );
  assert.ok(section, "pull_request section missing");
  const paths = section[1].match(/^    paths:\n((?:^      .*\n)*)/m);
  assert.ok(paths, "pull_request.paths missing");
  return [...paths[1].matchAll(/^      - "([^"]+)"$/gm)].map(
    (match) => match[1],
  );
}

function missingPaths(paths) {
  return required.filter((path) => !paths.includes(path));
}

const yaml = readFileSync(
  new URL("../.github/workflows/ci-typescript.yml", import.meta.url),
  "utf8",
);

test("pull request paths cover unit test inputs", () => {
  assert.deepEqual(missingPaths(pullRequestPaths(yaml)), []);
});

test("reports a missing bunfig.toml", () => {
  assert.deepEqual(
    missingPaths(
      pullRequestPaths(yaml).filter((path) => path !== "bunfig.toml"),
    ),
    ["bunfig.toml"],
  );
});
