import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const cli = join(root, "home/dot_local/bin/executable_rc-sync");
const template = join(
  root,
  "home/.chezmoiscripts/run_before_migrate-rc-config.sh.tmpl",
);
function fixture(t) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "rc-sync-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, "bin"),
    config = join(home, "rc"),
    log = join(home, "calls");
  mkdirSync(bin);
  mkdirSync(config);
  const stub = (name, body) =>
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  stub(
    "systemctl",
    `echo "$*" >> "$LOG"\nif [[ "$2" == is-active ]]; then [[ "\${UNIT:-active}" != error ]] || exit 1; echo "\${UNIT:-active}"; fi`,
  );
  stub(
    "codex",
    `[[ "\${DAEMON:-running}" != error ]] || exit 1\nprintf '{"status":"%s"}\\n' "\${DAEMON:-running}"`,
  );
  stub("loginctl", `echo "\${LINGER:-yes}"`);
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local/share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    PATH: `${bin}:/usr/bin:/bin`,
    USER: "tester",
    RC_CONFIG_DIR: config,
    LOG: log,
  };
  const run = (args = [], extra = {}) =>
    spawnSync(cli, args, { env: { ...env, ...extra }, encoding: "utf8" });
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  const projects = (s = "a /a\nb /b\n") =>
    writeFileSync(join(config, "claude-projects"), s);
  const marker = () => writeFileSync(join(config, "codex"), "");
  const wants = (name) => {
    const dir = join(home, ".config/systemd/user/default.target.wants");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), "");
  };
  const settings = (value) => {
    const dir = join(home, ".codex/app-server-daemon");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ remoteControlEnabled: value }),
    );
  };
  return {
    home,
    env,
    config,
    run,
    calls,
    projects,
    marker,
    wants,
    settings,
    stub,
  };
}

test("sync reconciles Claude and Codex services", (t) => {
  const f = fixture(t);
  f.projects();
  f.marker();
  f.wants("claude-rc@c.service");
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  for (const line of [
    "disable --now claude-rc@c.service",
    ...[
      "claude-rc@a.service",
      "claude-rc@b.service",
      "codex-rc.service",
    ].flatMap((u) => [`enable ${u}`, `reset-failed ${u}`, `start ${u}`]),
  ])
    assert.ok(f.calls().includes(line), line);
});
test("fail closed before systemctl", (t) => {
  for (const scenario of ["old", "both", "reserved", "missing"]) {
    const f = fixture(t);
    f.projects(scenario === "reserved" ? "codex /x\n" : undefined);
    if (scenario === "old" || scenario === "both") {
      const dir = join(f.home, ".config/claude-rc");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "projects"), "old");
    }
    const r = f.run(scenario === "missing" ? ["restart", "codex"] : []);
    assert.equal(r.status, 1, scenario);
    assert.equal(f.calls(), "");
    if (scenario === "both") {
      assert.ok(r.stderr.includes("claude-rc/projects"));
      assert.ok(r.stderr.includes("claude-projects"));
    }
  }
});
test("restart targets and queues own cgroup last", (t) => {
  for (const enabled of [false, true]) {
    const f = fixture(t);
    f.projects();
    if (enabled) f.marker();
    const cgroup = join(f.home, "cgroup");
    writeFileSync(cgroup, "0::/user.slice/codex-rc.service\n");
    const r = f.run(["restart"], { RC_SYNC_CGROUP_FILE: cgroup });
    assert.equal(r.status, 0, r.stderr);
    assert.match(f.calls(), /restart claude-rc@a.service claude-rc@b.service/);
    if (enabled)
      assert.match(f.calls(), /restart --no-block codex-rc.service\n$/);
    else assert.doesNotMatch(f.calls(), /codex-rc/);
  }
  const f = fixture(t);
  f.marker();
  assert.equal(f.run(["restart", "codex"]).status, 0);
  assert.match(f.calls(), /restart codex-rc.service/);
});
test("unmanaged status and disable", (t) => {
  const f = fixture(t);
  f.wants("codex-rc.service");
  for (const daemon of ["running", "stopped", "error"]) {
    const r = f.run(["status"], { UNIT: "failed", DAEMON: daemon });
    assert.equal(r.status, 0);
    assert.match(
      r.stdout,
      /not managed.*~\/.config\/rc\/codex.*remote control/,
    );
    assert.doesNotMatch(r.stdout, /restart codex/);
  }
  assert.equal(f.run().status, 0);
  assert.match(f.calls(), /disable --now codex-rc.service/);
});
test("managed status truth table", (t) => {
  for (const [unit, daemon, setting, expected] of [
    ["active", "running", true, false],
    ["inactive", "running", true, true],
    ["failed", "running", true, true],
    ["error", "running", true, true],
    ["active", "stopped", true, true],
    ["active", "error", true, true],
    ["active", "running", false, true],
    ["active", "running", null, true],
  ]) {
    const f = fixture(t);
    f.marker();
    if (setting !== null) f.settings(setting);
    const r = f.run(["status"], { UNIT: unit, DAEMON: daemon });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(
      r.stdout.includes("rc-sync restart codex"),
      expected,
      r.stdout,
    );
    assert.ok(r.stdout.includes(`unit=${unit === "error" ? "unknown" : unit}`));
    assert.ok(
      r.stdout.includes(`daemon=${daemon === "error" ? "unknown" : daemon}`),
    );
    assert.ok(
      r.stdout.includes(
        `remoteControlEnabled=${setting === null ? "unknown" : setting}`,
      ),
    );
  }
});
test("help is side effect free and explains marker and risks", (t) => {
  for (const args of [
    ["--help"],
    ["-h"],
    ["status", "--help"],
    ["restart", "--help"],
  ]) {
    const f = fixture(t);
    const r = f.run(args);
    assert.equal(r.status, 0);
    assert.equal(r.stderr, "");
    assert.match(r.stdout, /Usage:/);
    assert.match(r.stdout, /~\/.config\/rc\/codex/);
    assert.match(r.stdout, /remote control settings/);
    assert.match(r.stdout, /Windows/);
    assert.match(r.stdout, /connection state/);
    assert.match(r.stdout, /disable-remote-control/);
    assert.equal(f.calls(), "");
  }
});
test("linger warning does not change success", (t) => {
  const f = fixture(t);
  f.projects();
  const r = f.run([], { LINGER: "no" });
  assert.equal(r.status, 0);
  assert.match(r.stderr, /loginctl enable-linger/);
});
test("migration preserves contents, conflicts, and failures", (t) => {
  // The template emits the script only on Linux; render it as Linux so every
  // OS checks the same script instead of an empty one.
  const rendered = spawnSync(
    "chezmoi",
    ["execute-template", "--override-data", '{"chezmoi":{"os":"linux"}}'],
    {
      input: readFileSync(template, "utf8"),
      encoding: "utf8",
    },
  );
  assert.equal(rendered.status, 0, rendered.stderr);
  for (const scenario of ["old", "both", "none", "failure"]) {
    const f = fixture(t),
      oldDir = join(f.home, ".config/claude-rc"),
      newDir = join(f.home, ".config/rc");
    if (scenario !== "none") {
      mkdirSync(oldDir, { recursive: true });
      writeFileSync(join(oldDir, "projects"), "original\n");
    }
    if (scenario === "both") {
      mkdirSync(newDir, { recursive: true });
      writeFileSync(join(newDir, "claude-projects"), "new\n");
    }
    if (scenario === "failure") f.stub("mkdir", "exit 1");
    const r = spawnSync("bash", [], {
      input: rendered.stdout,
      encoding: "utf8",
      env: f.env,
    });
    assert.equal(r.status, 0, r.stderr);
    if (scenario === "old") {
      assert.equal(
        readFileSync(join(newDir, "claude-projects"), "utf8"),
        "original\n",
      );
      assert.equal(existsSync(oldDir), false);
    }
    if (scenario === "both") {
      assert.equal(
        readFileSync(join(oldDir, "projects"), "utf8"),
        "original\n",
      );
      assert.equal(
        readFileSync(join(newDir, "claude-projects"), "utf8"),
        "new\n",
      );
      assert.match(r.stderr, /WARNING/);
    }
    if (scenario === "none") assert.equal(existsSync(newDir), false);
    if (scenario === "failure") {
      assert.match(r.stderr, /WARNING/);
      assert.ok(existsSync(join(oldDir, "projects")));
    }
  }
});
