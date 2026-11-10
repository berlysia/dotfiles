// Renders home/.chezmoiignore through chezmoi for a Linux host, a macOS host
// and an agent-vm, and checks which gh credential targets each one deploys.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const repoIgnore = path.join(import.meta.dirname, "../home/.chezmoiignore");

// Every target this work adds. When a later task adds a target, add it here.
const TARGETS = [
  ".config/gh-auth/config.json",
  ".config/gh-auth/orgs.json",
  ".config/ghtkn/ghtkn.yaml",
  ".config/mise/conf.d/gh-auth.toml",
  ".config/systemd/user/ghtkn-agent.service",
  ".config/systemd/user/ghtkn-agent.service.d/override.conf",
  ".config/systemd/user/gh-org-agent.service",
  ".config/systemd/user/gh-org-agent.service.d/override.conf",
  ".config/systemd/user/gh-pat-agent.service",
  ".config/systemd/user/gh-pat-agent.service.d/override.conf",
  ".local/share/gh-auth/agent.ts",
  ".local/share/gh-auth/lib/config.ts",
  ".local/share/gh-auth/bin/gh",
  ".local/share/gh-auth/route.ts",
  ".local/bin/ghk",
  ".shell_common/gh_auth_unlock.sh",
  ".shell_common/keyring_health.sh",
];
// The agent-vm allowlist keeps .shell_common/** and chezmoi lets an exclude
// win over an ignore, so these reach the VM; they stay inert there because
// ~/.config/gh-auth/config.json does not.
const VM_SHELL_FILES = new Set([
  ".shell_common/gh_auth_unlock.sh",
  ".shell_common/keyring_health.sh",
]);

const hasChezmoi =
  spawnSync("chezmoi", ["--version"], { stdio: "ignore" }).status === 0;

function sourceName(target) {
  return target
    .split("/")
    .map((part) => (part.startsWith(".") ? `dot_${part.slice(1)}` : part))
    .join("/");
}

function managed(overrideData) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-chezmoi-")),
  );
  try {
    const src = path.join(root, "src");
    const dst = path.join(root, "dst");
    fs.mkdirSync(dst, { recursive: true });
    for (const target of TARGETS) {
      const file = path.join(src, sourceName(target));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "x\n");
    }
    fs.copyFileSync(repoIgnore, path.join(src, ".chezmoiignore"));
    const config = path.join(root, "chezmoi.json");
    fs.writeFileSync(config, "{}");
    const result = spawnSync(
      "chezmoi",
      [
        "managed",
        "--include=files",
        "--source",
        src,
        "--destination",
        dst,
        "--config",
        config,
        "--override-data",
        JSON.stringify(overrideData),
      ],
      {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH,
          HOME: root,
          XDG_CONFIG_HOME: path.join(root, "config"),
          XDG_DATA_HOME: path.join(root, "data"),
          XDG_CACHE_HOME: path.join(root, "cache"),
          XDG_STATE_HOME: path.join(root, "state"),
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return new Set(result.stdout.split("\n").filter(Boolean));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test(
  "a Linux host deploys every gh credential target",
  { skip: !hasChezmoi },
  () => {
    const got = managed({ chezmoi: { os: "linux" } });
    for (const target of TARGETS) assert.ok(got.has(target), target);
  },
);

test("a macOS host deploys none of them", { skip: !hasChezmoi }, () => {
  const got = managed({ chezmoi: { os: "darwin" } });
  for (const target of TARGETS) assert.ok(!got.has(target), target);
});

test(
  "an agent-vm deploys only the two inert shell files",
  { skip: !hasChezmoi },
  () => {
    const got = managed({ chezmoi: { os: "linux" }, agent_vm: true });
    for (const target of TARGETS) {
      assert.equal(got.has(target), VM_SHELL_FILES.has(target), target);
    }
  },
);

const homeSrc = path.join(import.meta.dirname, "../home");

test("home/.chezmoiremove lists the three deleted wrappers", () => {
  const lines = fs
    .readFileSync(path.join(homeSrc, ".chezmoiremove"), "utf8")
    .split("\n");
  for (const old of [
    ".local/bin/ghtkn-unlock",
    ".local/bin/gh-unlock-org",
    ".local/bin/gh-auth-login-org",
  ]) {
    assert.ok(lines.includes(old), old);
  }
});

// Renders a template from a copy of the needed sources, with config.json's
// lifetime replaced, so N's single home is what the units and the restart hash read.
function render(template, minutes = 450) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-render-")),
  );
  try {
    const src = path.join(root, "src");
    for (const rel of [
      template,
      "dot_config/mise/conf.d/gh-auth.toml",
      "dot_config/systemd/user/ghtkn-agent.service.tmpl",
      "dot_config/systemd/user/gh-org-agent.service.tmpl",
      "dot_config/systemd/user/gh-pat-agent.service.tmpl",
      "dot_local/share/gh-auth/agent.ts",
      "dot_local/share/gh-auth/lib/agent-client.ts",
    ]) {
      fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
      fs.copyFileSync(path.join(homeSrc, rel), path.join(src, rel));
    }
    const config = JSON.parse(
      fs.readFileSync(
        path.join(homeSrc, "dot_config/gh-auth/config.json"),
        "utf8",
      ),
    );
    config.agentLifetimeMinutes = minutes;
    fs.mkdirSync(path.join(src, "dot_config/gh-auth"), { recursive: true });
    fs.writeFileSync(
      path.join(src, "dot_config/gh-auth/config.json"),
      JSON.stringify(config, null, 2),
    );
    const chezmoiConfig = path.join(root, "chezmoi.json");
    fs.writeFileSync(chezmoiConfig, "{}");
    const result = spawnSync(
      "chezmoi",
      [
        "execute-template",
        "--source",
        src,
        "--config",
        chezmoiConfig,
        "--override-data",
        JSON.stringify({ chezmoi: { os: "linux" } }),
      ],
      {
        input: fs.readFileSync(path.join(src, template), "utf8"),
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: root },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the org unit takes N from config.json", { skip: !hasChezmoi }, () => {
  const unit = render("dot_config/systemd/user/gh-org-agent.service.tmpl");
  assert.match(unit, /^RuntimeMaxSec=450min$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^LimitCORE=0$/m);
  assert.match(unit, /^Environment=GH_AUTH_AGENT_KIND=org$/m);
});

test("the pat unit takes N from config.json", { skip: !hasChezmoi }, () => {
  const unit = render("dot_config/systemd/user/gh-pat-agent.service.tmpl");
  assert.match(unit, /^RuntimeMaxSec=450min$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^LimitCORE=0$/m);
  assert.match(unit, /^Environment=GH_AUTH_AGENT_KIND=pat$/m);
});

test(
  "the reload script enables all three agents",
  { skip: !hasChezmoi },
  () => {
    const script = render(
      ".chezmoiscripts/run_after_reload-gh-auth-units.sh.tmpl",
    );
    assert.match(
      script,
      /^units=\(ghtkn-agent\.service gh-org-agent\.service gh-pat-agent\.service\)$/m,
    );
    assert.match(script, /systemctl --user enable --now "\$\{units\[@\]\}"/);
  },
);

test("the ghtkn unit takes N from config.json", { skip: !hasChezmoi }, () => {
  const unit = render("dot_config/systemd/user/ghtkn-agent.service.tmpl");
  assert.match(unit, /^RuntimeMaxSec=450min$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^LimitCORE=0$/m);
  assert.match(
    render("dot_config/systemd/user/ghtkn-agent.service.tmpl", 2),
    /^RuntimeMaxSec=2min$/m,
  );
});

test(
  "the restart script changes when N changes and only then",
  { skip: !hasChezmoi },
  () => {
    const script =
      ".chezmoiscripts/run_onchange_after_restart-gh-auth-agents.sh.tmpl";
    const a = render(script);
    assert.equal(render(script), a);
    assert.notEqual(render(script, 2), a);
    assert.match(
      a,
      /^units=\(ghtkn-agent\.service gh-org-agent\.service gh-pat-agent\.service\)$/m,
    );
    assert.match(a, /^# gh-pat-agent\.service\.tmpl: [a-f0-9]{64}$/m);
  },
);

test("ghtkn is pinned to an exact version with its publish date", () => {
  const toml = fs.readFileSync(
    path.join(homeSrc, "dot_config/mise/conf.d/gh-auth.toml"),
    "utf8",
  );
  assert.match(toml, /^# v\d+\.\d+\.\d+ published \d{4}-\d{2}-\d{2}$/m);
  assert.match(toml, /^"aqua:suzuki-shunsuke\/ghtkn" = "\d+\.\d+\.\d+"$/m);
});

test(
  "the orgs skeleton is created once and never overwrites edits",
  { skip: !hasChezmoi },
  () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-create-")),
    );
    try {
      const src = path.join(root, "src");
      const dst = path.join(root, "dst");
      const config = path.join(root, "chezmoi.json");
      fs.mkdirSync(path.join(src, "dot_config/gh-auth"), { recursive: true });
      fs.mkdirSync(dst);
      fs.writeFileSync(config, "{}");
      fs.copyFileSync(
        path.join(homeSrc, "dot_config/gh-auth/create_orgs.json"),
        path.join(src, "dot_config/gh-auth/create_orgs.json"),
      );
      const args = [
        "apply",
        "--source",
        src,
        "--destination",
        dst,
        "--config",
        config,
      ];
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        XDG_CONFIG_HOME: path.join(root, "config"),
        XDG_CACHE_HOME: path.join(root, "cache"),
        XDG_DATA_HOME: path.join(root, "data"),
        XDG_STATE_HOME: path.join(root, "state"),
      };
      const first = spawnSync("chezmoi", args, { encoding: "utf8", env });
      assert.equal(first.status, 0, first.stderr);
      const target = path.join(dst, ".config/gh-auth/orgs.json");
      assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).orgs, null);
      const edited = JSON.stringify({ orgs: ["dwango"] });
      fs.writeFileSync(target, edited);
      const second = spawnSync("chezmoi", args, { encoding: "utf8", env });
      assert.equal(second.status, 0, second.stderr);
      assert.equal(fs.readFileSync(target, "utf8"), edited);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
