import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "..");
const scriptTemplate = join(
  repoRoot,
  "home/.chezmoiscripts/run_onchange_update-settings-json.sh.tmpl",
);
const externalNames = [
  "chrome-extensions",
  "first-reader",
  "socratic-tutor",
  "visual-explainer",
  "figure-docs",
];
const hidden = "user-invocable-only";

const rendered = (() => {
  const result = spawnSync(
    "chezmoi",
    ["execute-template", "--source", repoRoot],
    { input: readFileSync(scriptTemplate, "utf8"), encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
})();

// 32 keys the app wrote at runtime, none of them in the template.
const existingOverrides = Object.fromEntries(
  Array.from({ length: 32 }, (_, i) => [`existing-skill-${i}`, hidden]),
);

// The rendered script runs in a throwaway HOME (set only in the child env) so
// the real ~/.claude/settings.json is never touched.
function runScript(existing) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "settings-merge-")));
  try {
    mkdirSync(join(home, ".claude"));
    const target = join(home, ".claude/settings.json");
    writeFileSync(target, JSON.stringify(existing));
    const scriptPath = join(home, "update.sh");
    writeFileSync(scriptPath, rendered);
    const run = () =>
      spawnSync("bash", [scriptPath], {
        env: { ...process.env, HOME: home },
        encoding: "utf8",
        timeout: 20000,
      });
    const first = run();
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const afterFirst = readFileSync(target, "utf8");
    const second = run();
    assert.equal(second.status, 0, second.stdout + second.stderr);
    return {
      config: JSON.parse(afterFirst),
      afterFirst,
      afterSecond: readFileSync(target, "utf8"),
      secondStdout: second.stdout,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const fixture = {
  skillOverrides: { ...existingOverrides, "chrome-extensions": "off" },
  enabledPlugins: { "foo@bar": true },
  appRuntimeKey: { keep: true },
  language: "english",
  permissions: { allow: ["Bash(stale:*)"] },
};

test("skillOverrides keeps existing keys, adds the template keys, template wins", () => {
  const { config } = runScript(fixture);
  for (const [key, value] of Object.entries(existingOverrides)) {
    assert.equal(config.skillOverrides[key], value, key);
  }
  for (const name of externalNames) {
    assert.equal(config.skillOverrides[name], hidden, name);
  }
  assert.equal(Object.keys(config.skillOverrides).length, 32 + 5);
});

test("other keys keep the previous behavior", () => {
  const { config } = runScript(fixture);
  assert.deepEqual(config.enabledPlugins, { "foo@bar": true });
  assert.deepEqual(config.appRuntimeKey, { keep: true });
  assert.equal(config.language, "japanese");
  assert.ok(!config.permissions.allow.includes("Bash(stale:*)"));
});

test("second run changes nothing", () => {
  const { afterFirst, afterSecond, secondStdout } = runScript(fixture);
  assert.equal(afterSecond, afterFirst);
  assert.match(secondStdout, /No changes/);
});

test("missing skillOverrides in the existing file yields the template keys", () => {
  const { config } = runScript({ enabledPlugins: {} });
  assert.deepEqual(
    Object.keys(config.skillOverrides).sort(),
    [...externalNames].sort(),
  );
});
