import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = (path) =>
  readFileSync(new URL(`../home/${path}`, import.meta.url), "utf8");

test("Windows tailnet apply prefers mise over a legacy system node", () => {
  const script = source(
    ".chezmoiscripts/run_after_30-apply-tailnet-ssh-windows.ps1.tmpl",
  );
  assert.match(
    script,
    /if \(Get-Command mise .*\{\s*& mise exec node -- node \$helper apply\s*\} elseif \(Get-Command node /,
  );
  assert.match(script, /exit \$LASTEXITCODE/);
});

test("winget uses the exact lazygit ID and keeps native output out of the success count", () => {
  assert.ok(
    source(".chezmoidata/packages.yaml").includes('"JesseDuffield.lazygit"'),
  );
  const script = source(
    ".chezmoiscripts/run_install-packages-1-windows.ps1.tmpl",
  );
  const installs = script
    .split("\n")
    .filter((line) => line.includes("winget install "));
  assert.ok(installs.length);
  for (const line of installs) assert.match(line, /\| Out-Host$/);
});

test("Windows does not receive the Unix-only octorus tool", () => {
  assert.doesNotMatch(
    source("dot_config/mise/conf.d/host-toolchains.toml"),
    /cargo:octorus/,
  );
  const template = source("dot_config/mise/conf.d/octorus.toml.tmpl");
  assert.match(
    template,
    /if or \(eq .chezmoi.os "linux"\) \(eq .chezmoi.os "darwin"\)[\s\S]*"cargo:octorus" = "latest"/,
  );
});
