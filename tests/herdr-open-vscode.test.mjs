import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import {
  folderUri,
  protocolUrl,
  resolveHost,
  sshAuthority,
  uriPath,
  wslAuthority,
} from "../home/dot_config/herdr-app/mods/open-vscode/uri.js";

const source = join(import.meta.dirname, "../home");
const keysTemplatePath = join(
  source,
  "dot_config/herdr-app/modify_keys.json.tmpl",
);
const ignoreTemplatePath = join(source, ".chezmoiignore");

const hex = (s) => Buffer.from(s).toString("hex");

function renderKeys(os, stdin) {
  const override = JSON.stringify({ chezmoi: { os } });
  const pass1 = spawnSync(
    "chezmoi",
    [
      "--source",
      source,
      "execute-template",
      "--override-data",
      override,
      "--file",
      keysTemplatePath,
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.equal(pass1.status, 0, pass1.stderr);
  const pass2 = spawnSync(
    "chezmoi",
    [
      "--source",
      source,
      "execute-template",
      "--override-data",
      override,
      "--with-stdin",
      pass1.stdout,
    ],
    { input: stdin, encoding: "utf8", timeout: 10000 },
  );
  return pass2;
}

function renderIgnore(data) {
  const text = readFileSync(ignoreTemplatePath, "utf8");
  const result = spawnSync(
    "chezmoi",
    [
      "--source",
      source,
      "execute-template",
      "--override-data",
      JSON.stringify(data),
    ],
    { input: text, encoding: "utf8", timeout: 10000 },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

test("uriPath encodes shell-sensitive characters and preserves Windows drives", () => {
  assert.equal(
    uriPath("/a b/測試/(x)&'y"),
    "/a%20b/%E6%B8%AC%E8%A9%A6/%28x%29%26%27y",
  );
  assert.equal(uriPath("C:\\Users\\a b"), "/C:/Users/a%20b");
  assert.equal(uriPath("C:\\"), "/C:/");
  assert.equal(uriPath("c:"), "/c:/");
});

test("sshAuthority keeps lowercase hosts readable and hex-encodes others without TextEncoder", () => {
  assert.equal(sshAuthority("rick@10.0.0.2"), "ssh-remote+rick@10.0.0.2");
  assert.equal(sshAuthority("mac-mini"), "ssh-remote+mac-mini");
  assert.equal(
    sshAuthority("MacStudio"),
    `ssh-remote+${hex('{"hostName":"MacStudio"}')}`,
  );
  const original = globalThis.TextEncoder;
  delete globalThis.TextEncoder;
  try {
    assert.equal(
      sshAuthority("Mäc"),
      `ssh-remote+${hex('{"hostName":"Mäc"}')}`,
    );
  } finally {
    globalThis.TextEncoder = original;
  }
});

test("folderUri and protocolUrl support SSH, local, and built-in WSL", () => {
  assert.equal(wslAuthority("Ubuntu"), "wsl+Ubuntu");
  assert.equal(
    folderUri("/w/a b", "box"),
    "vscode-remote://ssh-remote+box/w/a%20b",
  );
  assert.equal(folderUri("/w/a b", null), "file:///w/a%20b");
  assert.equal(folderUri("C:\\w", null), "file:///C:/w");
  assert.equal(
    folderUri("/home/berlysia/a b", null, { wsl: "Ubuntu" }),
    "vscode-remote://wsl+Ubuntu/home/berlysia/a%20b",
  );
  assert.equal(
    folderUri("C:\\Users\\a", null, { wsl: "Ubuntu" }),
    "file:///C:/Users/a",
  );
  assert.equal(
    folderUri("/Users/berlysia/repo", "dravite", { wsl: "Ubuntu" }),
    "vscode-remote://ssh-remote+dravite/Users/berlysia/repo",
  );
  assert.equal(
    protocolUrl("/w", "box"),
    "vscode://vscode-remote/ssh-remote+box/w",
  );
  assert.equal(protocolUrl("C:\\w", null), "vscode://file/C:/w");
  assert.equal(
    protocolUrl("/home/berlysia/a b", null, { wsl: "Ubuntu" }),
    "vscode://vscode-remote/wsl+Ubuntu/home/berlysia/a%20b",
  );
});

test("resolveHost uses overrides first, then non-via targets", () => {
  const machines = [
    { name: "box", target: "rick@box" },
    { name: "fly", target: "fly ssh console", via: true },
  ];
  assert.equal(resolveHost("box", machines, {}), "rick@box");
  assert.equal(resolveHost("box", machines, { box: "other" }), "other");
  assert.equal(resolveHost("fly", machines, {}), null);
  assert.equal(resolveHost("gone", machines, {}), null);
});

test("modify_keys.json leaves empty input empty", () => {
  for (const os of ["windows", "darwin"]) {
    const empty = renderKeys(os, "");
    assert.equal(empty.status, 0, empty.stderr);
    assert.equal(empty.stdout, "");
    const spaces = renderKeys(os, "  \n  ");
    assert.equal(spaces.status, 0, spaces.stderr);
    assert.equal(spaces.stdout, "");
  }
});

test("modify_keys.json merges OS-specific shortcut idempotently", () => {
  const initial = JSON.stringify({
    global: { "shift-f2": "space.rename" },
    terminal: { "ctrl-shift-c": "terminal.copy" },
  });

  const win1 = renderKeys("windows", initial);
  assert.equal(win1.status, 0, win1.stderr);
  const winObj = JSON.parse(win1.stdout);
  assert.equal(winObj.global["ctrl-shift-g"], "mod.open:open-vscode");
  assert.equal(winObj.global["cmd-g"], undefined);
  assert.equal(winObj.global["shift-f2"], "space.rename");
  assert.deepEqual(winObj.terminal, { "ctrl-shift-c": "terminal.copy" });
  const win2 = renderKeys("windows", win1.stdout);
  assert.equal(win2.status, 0, win2.stderr);
  assert.deepEqual(JSON.parse(win2.stdout), winObj);

  const mac1 = renderKeys("darwin", initial);
  assert.equal(mac1.status, 0, mac1.stderr);
  const macObj = JSON.parse(mac1.stdout);
  assert.equal(macObj.global["cmd-g"], "mod.open:open-vscode");
  assert.equal(macObj.global["ctrl-shift-g"], undefined);
  assert.equal(macObj.global["shift-f2"], "space.rename");
  assert.deepEqual(macObj.terminal, { "ctrl-shift-c": "terminal.copy" });
  const mac2 = renderKeys("darwin", mac1.stdout);
  assert.equal(mac2.status, 0, mac2.stderr);
  assert.deepEqual(JSON.parse(mac2.stdout), macObj);
});

test("modify_keys.json preserves existing binding on the target key", () => {
  const input = JSON.stringify({ global: { "ctrl-shift-g": "custom.action" } });
  const res = renderKeys("windows", input);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(JSON.parse(res.stdout).global["ctrl-shift-g"], "custom.action");
});

test("modify_keys.json refuses malformed input", () => {
  for (const bad of ["{broken", "[]", '{"global":[]}']) {
    const res = renderKeys("windows", bad);
    assert.notEqual(res.status, 0, `expected failure for ${bad}`);
  }
});

test(".chezmoiignore deploys .config/herdr-app only on Windows and desktop macOS", () => {
  const base = {
    is_private_machine: true,
    agent_vm: false,
    cloud_dev: "",
  };
  assert.ok(
    !renderIgnore({ ...base, chezmoi: { os: "windows" } }).includes(
      ".config/herdr-app",
    ),
  );
  assert.ok(
    !renderIgnore({
      ...base,
      mac_role: "desktop",
      chezmoi: { os: "darwin" },
    }).includes(".config/herdr-app"),
  );
  assert.ok(
    renderIgnore({
      ...base,
      mac_role: "server",
      chezmoi: { os: "darwin" },
    }).includes(".config/herdr-app"),
  );
  assert.ok(
    renderIgnore({ ...base, chezmoi: { os: "linux" } }).includes(
      ".config/herdr-app",
    ),
  );
});
