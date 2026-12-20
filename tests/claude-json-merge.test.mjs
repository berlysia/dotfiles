import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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
  "home/.chezmoiscripts/run_onchange_update-claude-json.sh.tmpl",
);
const managedServers = [
  "agent-knowledge",
  "chrome-devtools",
  "excalidraw",
  "playwright",
];

// macOS chezmoi has no kernel.osrelease, and the template reads it on linux,
// so pin it instead of inheriting whatever the host reports. is_private_machine
// is pinned too: on a private machine with the torifune checkout the template
// adds a torifune server (tests/torifune-device-chezmoi.test.mjs covers that).
function render(os, osrelease = "") {
  const result = spawnSync(
    "chezmoi",
    [
      "execute-template",
      "--source",
      repoRoot,
      "--override-data",
      JSON.stringify({
        chezmoi: { os, kernel: { osrelease } },
        is_private_machine: false,
      }),
    ],
    { input: readFileSync(scriptTemplate, "utf8"), encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

// Run the rendered script twice against a throwaway HOME so the real
// ~/.claude.json is never touched.
function runScript(script, existing) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "claude-json-merge-")));
  try {
    const target = join(home, ".claude.json");
    if (existing !== undefined) writeFileSync(target, JSON.stringify(existing));
    const scriptPath = join(home, "update.sh");
    writeFileSync(scriptPath, script);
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
    const afterSecond = readFileSync(target, "utf8");
    return {
      config: JSON.parse(afterFirst),
      afterFirst,
      afterSecond,
      secondStdout: second.stdout,
    };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const rendered = new Map(["darwin", "linux"].map((os) => [os, render(os)]));

for (const os of rendered.keys()) {
  test(`template on ${os} defines exactly the managed servers`, () => {
    const script = rendered.get(os);
    const body = script.slice(
      script.indexOf("TEMPLATE_CONTENT=$(cat << EOF"),
      script.indexOf("\nEOF\n"),
    );
    assert.ok(body.includes('"mcpServers"'), "heredoc was not extracted");
    assert.doesNotMatch(body, /drawio/i);
    const { config } = runScript(script, undefined);
    assert.deepEqual(Object.keys(config.mcpServers).sort(), managedServers);
  });
}

const script = rendered.get("linux");

test("merge drops retired servers, keeps user servers, and is idempotent", () => {
  const stale = { type: "stdio", command: "bunx", args: ["@drawio/mcp@1"] };
  const { config, afterFirst, afterSecond, secondStdout } = runScript(script, {
    mcpServers: {
      drawio: stale,
      excalidraw: { type: "http", url: "old" },
      "chrome-devtools": { command: "old" },
      context7: { type: "sse", url: "old" },
      readability: { type: "sse", url: "old" },
      foo: { command: "foo" },
    },
    projects: { "/x": { keep: true } },
  });
  assert.deepEqual(
    Object.keys(config.mcpServers).sort(),
    [...managedServers, "foo"].sort(),
  );
  assert.deepEqual(config.mcpServers.foo, { command: "foo" });
  assert.deepEqual(config.projects, { "/x": { keep: true } });
  assert.equal(afterSecond, afterFirst);
  assert.match(secondStdout, /No changes/);
});

test("preferredNotifChannel is ghostty only on WSL", () => {
  const channel = (text) =>
    /"preferredNotifChannel": ("[a-z_]+")/.exec(text)?.[1];
  assert.equal(channel(script), '"terminal_bell"');
  assert.equal(
    channel(render("linux", "6.6.87.2-microsoft-standard-WSL2")),
    '"ghostty"',
  );
  assert.equal(channel(rendered.get("darwin")), '"terminal_bell"');
});

test("merge creates the managed servers when mcpServers is missing", () => {
  const { config } = runScript(script, { projects: {} });
  assert.deepEqual(Object.keys(config.mcpServers).sort(), managedServers);
});

test("merge still removes vibe_kanban", () => {
  const { config } = runScript(script, {
    mcpServers: { vibe_kanban: { command: "x" } },
  });
  assert.equal("vibe_kanban" in config.mcpServers, false);
});
