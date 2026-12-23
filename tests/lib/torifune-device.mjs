// Shared by tests/torifune-device-*.test.mjs. Templates are rendered with
// `chezmoi execute-template` against the real source tree and a throwaway HOME that holds
// whichever of the five torifune-device-enabled conditions a test wants.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repo = path.join(import.meta.dirname, "..", "..");
const homeSrc = path.join(repo, "home");
const hasChezmoi =
  spawnSync("chezmoi", ["--version"], { stdio: "ignore" }).status === 0;
export const opts = { skip: !hasChezmoi && "needs chezmoi" };

export const PLIST =
  "Library/LaunchAgents/com.berlysia.torifune-device.plist.tmpl";
export const UNIT = "dot_config/systemd/user/torifune-device.service.tmpl";
export const ENABLE =
  ".chezmoiscripts/run_after_enable-torifune-device.sh.tmpl";
export const RESTART =
  ".chezmoiscripts/run_onchange_after_20-restart-torifune-device.sh.tmpl";
export const CLAUDE_HOOKS = "dot_claude/.settings.hooks.json.tmpl";
export const CODEX_HOOKS = "dot_codex/hooks.json.tmpl";
export const AGY_HOOKS = "dot_gemini/config/hooks.json.tmpl";
export const CLAUDE_JSON =
  ".chezmoiscripts/run_onchange_update-claude-json.sh.tmpl";
export const CODEX_CONFIG = "dot_codex/modify_private_config.toml";
export const AGY_MCP = "dot_gemini/config/mcp_config.json.tmpl";
export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "SessionEnd",
  "SubagentStart",
  "SubagentStop",
];
export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What `setup install --harness none` leaves: the service is setup's, the hooks are not. */
export const SETUP_SERVICE_ONLY = JSON.stringify(
  { version: 1, adapters: {}, state: "installed" },
  null,
  2,
);
export const SETUP_WITH_HOOKS = JSON.stringify(
  { version: 1, adapters: { claude: { id: "x" } }, state: "installed" },
  null,
  2,
);

/**
 * A throwaway HOME holding whichever of the five gate conditions are wanted.
 * `setup` is the manifest text, or false for no manifest.
 */
function makeHome({
  checkout = true,
  deps = true,
  node = true,
  setup = false,
  deviceHomeMode,
} = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "tfdev-")),
  );
  const put = (rel, content = "", mode = 0o644) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode });
  };
  if (checkout) put("workspace/torifune/packages/device/torifune.ts");
  if (checkout) put("workspace/torifune/packages/device/device-mcp.ts");
  if (deps)
    fs.mkdirSync(path.join(root, "workspace/torifune/node_modules"), {
      recursive: true,
    });
  if (node)
    put(
      ".local/share/mise/installs/node/global/bin/node",
      "#!/bin/sh\n",
      0o755,
    );
  if (setup !== false)
    put(".local/share/torifune/local-setup/manifest.json", setup);
  if (deviceHomeMode !== undefined) {
    const dir = path.join(root, ".local/state/torifune/device");
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, deviceHomeMode);
  }
  return root;
}

export function env(root, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: root,
    XDG_CONFIG_HOME: path.join(root, ".config"),
    XDG_DATA_HOME: path.join(root, ".local/share"),
    XDG_CACHE_HOME: path.join(root, ".cache"),
    XDG_STATE_HOME: path.join(root, ".local/state"),
    ...extra,
  };
}

export function data(osName, overrides = {}) {
  return {
    chezmoi: {
      os: osName,
      hostname: "testhost",
      ...(osName === "linux" ? { kernel: { osrelease: "6.1.0-generic" } } : {}),
    },
    is_private_machine: true,
    mac_role: "desktop",
    agent_vm: false,
    cloud_dev: "",
    ...overrides,
  };
}

function chezmoiArgs(root, extra) {
  const config = path.join(root, ".chezmoi-test.json");
  fs.writeFileSync(config, "{}");
  return [
    "execute-template",
    "--source",
    homeSrc,
    "--config",
    config,
    ...extra,
  ];
}

/** Render one source file; returns { status, stdout, stderr }. */
export function renderRaw(file, root, d, stdin) {
  const template = fs.readFileSync(path.join(homeSrc, file), "utf8");
  const extra = ["--override-data", JSON.stringify(d)];
  const result =
    stdin === undefined
      ? spawnSync("chezmoi", chezmoiArgs(root, extra), {
          input: template,
          encoding: "utf8",
          env: env(root),
        })
      : spawnSync(
          "chezmoi",
          chezmoiArgs(root, [...extra, "--with-stdin", template]),
          {
            input: stdin,
            encoding: "utf8",
            env: env(root),
          },
        );
  return result;
}

export function render(file, root, d, stdin) {
  const result = renderRaw(file, root, d, stdin);
  assert.equal(result.status, 0, `${file}: ${result.stderr}`);
  return result.stdout;
}

export function withHome(options, fn) {
  const root = makeHome(options);
  try {
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export function expectedId(kind) {
  const hex = createHash("sha256")
    .update(`torifune-adapter/v1/testhost/${kind}`)
    .digest("hex")
    .slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function torifuneCommands(json) {
  return JSON.stringify(json).match(/device hook '([0-9a-f-]+)'/g) ?? [];
}
