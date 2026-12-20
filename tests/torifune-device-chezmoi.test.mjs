// The torifune device daemon reaches only private machines that have the torifune checkout,
// its dependencies and mise's global node, and no torifune setup of its own. These tests render
// the service files, hooks and MCP settings; tests/torifune-device-scripts.test.mjs runs the
// enable and restart scripts.
import assert from "node:assert/strict";
import test from "node:test";
import {
  opts,
  PLIST,
  UNIT,
  ENABLE,
  CLAUDE_HOOKS,
  CODEX_HOOKS,
  AGY_HOOKS,
  CLAUDE_JSON,
  CODEX_CONFIG,
  AGY_MCP,
  HOOK_EVENTS,
  UUID,
  data,
  renderRaw,
  render,
  withHome,
  expectedId,
  torifuneCommands,
} from "./lib/torifune-device.mjs";

// ---- gate -------------------------------------------------------------------

const SERVICE_SIDE = [
  ["Library/LaunchAgents/com.berlysia.torifune-device.plist", "darwin"],
  [".config/systemd/user/torifune-device.service", "linux"],
  [".chezmoiscripts/enable-torifune-device.sh", null],
  [".chezmoiscripts/20-restart-torifune-device.sh", null],
];

function ignoredLines(root, d) {
  return render(".chezmoiignore", root, d)
    .split("\n")
    .map((line) => line.trim());
}

for (const [name, homeOptions, dataOverrides] of [
  ["not private", {}, { is_private_machine: false }],
  ["no torifune.ts", { checkout: false }, {}],
  ["no node_modules", { deps: false }, {}],
  ["no global node", { node: false }, {}],
  ["a torifune setup manifest", { setup: true }, {}],
]) {
  for (const osName of ["darwin", "linux"]) {
    test(`${osName} with ${name}: nothing torifune is deployed`, opts, () =>
      withHome(homeOptions, (root) => {
        const d = data(osName, dataOverrides);
        const ignored = ignoredLines(root, d);
        for (const [target] of SERVICE_SIDE)
          assert.ok(ignored.includes(target), target);
        for (const file of [CLAUDE_HOOKS, CODEX_HOOKS, AGY_HOOKS, AGY_MCP]) {
          const text = render(file, root, d);
          assert.doesNotMatch(text, /torifune/, file);
          JSON.parse(text);
        }
        assert.doesNotMatch(render(CLAUDE_JSON, root, d), /torifune/);
        assert.doesNotMatch(render(CODEX_CONFIG, root, d, ""), /torifune/);
      }),
    );
  }
}

test("a quoted is_private_machine stops the render", opts, () =>
  withHome({}, (root) => {
    const result = renderRaw(
      PLIST,
      root,
      data("darwin", { is_private_machine: "false" }),
    );
    assert.notEqual(result.status, 0);
  }),
);

test("each OS ignores the other OS's service file only", opts, () =>
  withHome({}, (root) => {
    for (const osName of ["darwin", "linux"]) {
      const ignored = ignoredLines(root, data(osName));
      for (const [target, only] of SERVICE_SIDE)
        assert.equal(
          ignored.includes(target),
          only !== null && only !== osName,
          `${osName} ${target}`,
        );
    }
  }),
);

// ---- service ------------------------------------------------------------------

test(
  "the plist runs the checkout with the device home and restarts on failure",
  opts,
  () =>
    withHome({}, (root) => {
      const plist = render(PLIST, root, data("darwin"));
      const args = [...plist.matchAll(/<string>([^<]*)<\/string>/g)].map(
        (m) => m[1],
      );
      const start = args.indexOf(
        `${root}/.local/share/mise/installs/node/global/bin/node`,
      );
      assert.ok(start >= 0, plist);
      assert.deepEqual(args.slice(start, start + 4), [
        `${root}/.local/share/mise/installs/node/global/bin/node`,
        `${root}/workspace/torifune/packages/device/torifune.ts`,
        "device",
        "serve",
      ]);
      assert.match(
        plist,
        /<key>Label<\/key>\s*<string>com\.berlysia\.torifune-device<\/string>/,
      );
      assert.match(
        plist,
        new RegExp(
          `<key>TORIFUNE_DEVICE_HOME</key>\\s*<string>${root}/\\.local/state/torifune/device</string>`,
        ),
      );
      assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
      assert.match(
        plist,
        /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/,
      );
      assert.match(plist, /<key>RunAtLoad<\/key>\s*<true\/>/);
    }),
);

test(
  "the unit runs the checkout with the device home and restarts on failure",
  opts,
  () =>
    withHome({}, (root) => {
      const unit = render(UNIT, root, data("linux"));
      assert.match(
        unit,
        new RegExp(
          `^ExecStart=${root}/\\.local/share/mise/installs/node/global/bin/node ${root}/workspace/torifune/packages/device/torifune\\.ts device serve$`,
          "m",
        ),
      );
      assert.match(
        unit,
        /^Environment=TORIFUNE_DEVICE_HOME=%h\/\.local\/state\/torifune\/device$/m,
      );
      assert.match(unit, /^Restart=on-failure$/m);
      assert.match(unit, /^RestartSec=5$/m);
      assert.match(unit, /^WantedBy=default\.target$/m);
    }),
);

// ---- hooks, IDs, MCP ------------------------------------------------------------

const CODEX_CONTEXT_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "SubagentStart",
];

test("the three harnesses get the torifune hooks with per-kind IDs", opts, () =>
  withHome({}, (root) => {
    const d = data("darwin");
    const claude = JSON.parse(render(CLAUDE_HOOKS, root, d));
    const codex = JSON.parse(render(CODEX_HOOKS, root, d));
    const agy = JSON.parse(render(AGY_HOOKS, root, d));
    const prefix = `TORIFUNE_DEVICE_HOME='${root}/.local/state/torifune/device' '${root}/.local/share/mise/installs/node/global/bin/node' '${root}/workspace/torifune/packages/device/torifune.ts' device hook`;
    for (const [label, hooks, kind] of [
      ["claude", claude, "claude"],
      ["codex", codex.hooks, "codex"],
    ]) {
      for (const event of HOOK_EVENTS) {
        const entries = (hooks[event] ?? []).flatMap(
          (group) => group.hooks ?? [],
        );
        const mine = entries.filter((h) => h.command?.includes("device hook"));
        assert.equal(mine.length, 1, `${label} ${event}`);
        assert.equal(mine[0].command, `${prefix} '${expectedId(kind)}'`);
        // Codex warns at startup when a hook that cannot add context carries the limit.
        if (label === "codex")
          assert.equal(
            mine[0].additionalContextLimit,
            CODEX_CONTEXT_EVENTS.includes(event) ? 0 : undefined,
            event,
          );
      }
    }
    const agyEntries = agy.torifune?.PreInvocation ?? [];
    assert.equal(agyEntries.length, 1);
    assert.equal(agyEntries[0].command, `${prefix} '${expectedId("agy")}'`);
    const ids = new Set([
      expectedId("claude"),
      expectedId("codex"),
      expectedId("agy"),
    ]);
    assert.equal(ids.size, 3);
    for (const id of ids) assert.match(id, UUID);
    assert.equal(torifuneCommands(claude).length, HOOK_EVENTS.length);
  }),
);

test("the enable script registers the same IDs the hooks use", opts, () =>
  withHome({}, (root) => {
    const script = render(ENABLE, root, data("darwin"));
    for (const kind of ["claude", "codex", "agy"])
      assert.ok(script.includes(expectedId(kind)), kind);
  }),
);

test("the three harnesses get the torifune MCP on the device home", opts, () =>
  withHome({}, (root) => {
    const d = data("darwin");
    const deviceHome = `${root}/.local/state/torifune/device`;
    const mcpPath = `${root}/workspace/torifune/packages/device/device-mcp.ts`;
    const node = `${root}/.local/share/mise/installs/node/global/bin/node`;
    const agy = JSON.parse(render(AGY_MCP, root, d)).mcpServers.torifune;
    assert.deepEqual(agy, {
      command: node,
      args: [mcpPath],
      env: { TORIFUNE_DEVICE_HOME: deviceHome },
    });
    const claudeScript = render(CLAUDE_JSON, root, d);
    assert.ok(claudeScript.includes(mcpPath));
    assert.ok(claudeScript.includes(deviceHome));
    const codex = render(CODEX_CONFIG, root, d, "");
    assert.match(codex, /\[mcp_servers\.torifune\]/);
    assert.ok(codex.includes(mcpPath));
    assert.ok(codex.includes(deviceHome));
    assert.match(codex, /\[mcp_servers\.playwright\]/);
    assert.match(codex, /\[mcp_servers\.agent-knowledge\]/);
  }),
);
