import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const script = resolve(
  import.meta.dirname,
  "../.github/scripts/validate-json-templates.sh",
);
function validate(files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "json-templates-")));
  try {
    mkdirSync(join(dir, "home"));
    writeFileSync(join(dir, "data.json"), '{"data":{}}');
    for (const [name, body] of Object.entries(files))
      writeFileSync(join(dir, "home", name), body);
    return spawnSync("bash", [script, "data.json"], {
      cwd: dir,
      encoding: "utf8",
      timeout: 20000,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("JSON validator renders ordinary and modify templates with the home source", () => {
  const result = validate({
    "ordinary.json.tmpl": '{"ordinary":true}',
    "asset.json": '{"included":true}',
    "modify_config.json.tmpl":
      '{{`{{/* chezmoi:modify-template */}}{{ if ne .chezmoi.stdin "" }}{{ fail "expected empty input" }}{{ end }}{{ include "asset.json" }}`}}',
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /All JSON templates are valid/);
});

test("JSON validator reports JSON parse errors for every invalid template", () => {
  const result = validate({
    "a.json.tmpl": "{broken",
    "b.json.tmpl": "{also broken",
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /Found 2 invalid template/);
  assert.match(result.stdout + result.stderr, /parse error/);
});

test("JSON validator rejects rendering errors even when JSON output would be empty", () => {
  const result = validate({ "bad.json.tmpl": '{{ fail "render-failed" }}' });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /render-failed/);
});

test("JSON validator rejects errors in the modify pass", () => {
  const result = validate({
    "modify_bad.json.tmpl":
      '{{`{{/* chezmoi:modify-template */}}{{ fail "modify-failed" }}`}}',
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout + result.stderr, /modify-failed/);
});

test("JSON validator rejects empty output and multiple JSON documents", () => {
  for (const body of ["", "{} {}"]) {
    const result = validate({ "invalid.json.tmpl": body });
    assert.equal(result.status, 1);
    assert.match(result.stdout + result.stderr, /Found 1 invalid template/);
  }
});
