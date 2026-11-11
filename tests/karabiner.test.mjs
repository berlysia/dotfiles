import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const source = join(import.meta.dirname, "../home");
const base = "dot_config/private_karabiner/";
const managed = JSON.parse(
  readFileSync(
    join(
      source,
      base,
      "assets/private_complex_modifications/iterm2_ime_switch.json",
    ),
    "utf8",
  ),
).rules;
function render(input) {
  const template = spawnSync(
    "chezmoi",
    [
      "--source",
      source,
      "execute-template",
      "--file",
      join(source, base, "modify_private_karabiner.json.tmpl"),
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.equal(template.status, 0, template.stderr);
  const result = spawnSync(
    "chezmoi",
    ["--source", source, "execute-template", "--with-stdin", template.stdout],
    { input, encoding: "utf8", timeout: 10000 },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("Karabiner initializes IME rules and converges on repeated apply", () => {
  const output = render("");
  assert.deepEqual(output.profiles[0].complex_modifications.rules, managed);
  assert.equal(output.profiles[0].selected, true);
  assert.deepEqual(render(JSON.stringify(output)), output);
});

test("Karabiner updates managed rules while preserving custom settings and inactive profiles", () => {
  const custom = { description: "custom", manipulators: [] };
  const old = { ...managed[0], manipulators: [] };
  const inactive = {
    name: "other",
    selected: false,
    complex_modifications: { rules: [old] },
  };
  const input = {
    global: { show_in_menu_bar: false },
    profiles: [
      {
        name: "mine",
        selected: true,
        devices: [{ ignore: true }],
        complex_modifications: {
          parameters: { custom: 123 },
          rules: [custom, old, old],
        },
      },
      inactive,
    ],
  };
  const output = render(JSON.stringify(input));
  assert.deepEqual(output.global, input.global);
  assert.deepEqual(output.profiles[1], inactive);
  assert.deepEqual(output.profiles[0].devices, input.profiles[0].devices);
  assert.deepEqual(output.profiles[0].complex_modifications, {
    parameters: { custom: 123 },
    rules: [custom, ...managed],
  });
  assert.deepEqual(render(JSON.stringify(output)), output);
});

test("Karabiner refuses malformed input", () => {
  assert.throws(() => render("{broken"));
  assert.throws(() => render("[]"));
});
