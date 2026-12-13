// Renders home/.chezmoiignore through chezmoi for a Linux host, a macOS host
// and an agent-vm, and checks which gh credential targets each one deploys.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after, before, describe } from "node:test";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";

const repoIgnore = path.join(import.meta.dirname, "../home/.chezmoiignore");

// Every target this work adds. When a later task adds a target, add it here.
const TARGETS = [
  ".config/gh-auth/config.json",
  ".config/gh-auth/launchd-domain",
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
  ".local/share/gh-auth/lifetime.ts",
  ".local/share/gh-auth/lib/config.ts",
  ".local/share/gh-auth/bin/gh",
  ".local/share/gh-auth/route.ts",
  ".local/bin/keys",
  ".shell_common/gh_auth_unlock.sh",
  ".shell_common/keyring_health.sh",
  ...["ghtkn", "org", "pat"].map(
    (kind) => `Library/LaunchAgents/com.berlysia.gh-auth.${kind}-agent.plist`,
  ),
];
// The agent-vm allowlist keeps .shell_common/** and chezmoi lets an exclude
// win over an ignore, so these reach the VM; they stay inert there because
// ~/.config/gh-auth/config.json does not.
const VM_SHELL_FILES = new Set([
  ".shell_common/gh_auth_unlock.sh",
  ".shell_common/keyring_health.sh",
]);
const darwinOnly = (target) =>
  target.startsWith("Library/") || target === ".config/gh-auth/launchd-domain";

const hasChezmoi =
  spawnSync("chezmoi", ["--version"], { stdio: "ignore" }).status === 0;
const processChecks = {
  skip:
    !hasChezmoi ||
    (process.env.GH_AUTH_LAUNCHD_PROCESS_TESTS !== "1" &&
      "test:heavy runs apply checks outside the unit time budget"),
};

function sourceName(target) {
  return target
    .split("/")
    .map((part) => (part.startsWith(".") ? `dot_${part.slice(1)}` : part))
    .join("/");
}

// .chezmoiignore calls includeTemplate, so the temporary source needs the
// templates it names.
function copyIgnoreTemplates(src) {
  fs.cpSync(
    path.join(path.dirname(repoIgnore), ".chezmoitemplates"),
    path.join(src, ".chezmoitemplates"),
    { recursive: true },
  );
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
    copyIgnoreTemplates(src);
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
    const got = managed({
      chezmoi: { os: "linux", kernel: { osrelease: "6.1.0" } },
    });
    for (const target of TARGETS)
      assert.equal(got.has(target), !darwinOnly(target), target);
  },
);

test(
  "a macOS host deploys gh-auth and plists without systemd units",
  { skip: !hasChezmoi },
  () => {
    const got = managed({ chezmoi: { os: "darwin" } });
    for (const target of TARGETS)
      assert.equal(
        got.has(target),
        !target.startsWith(".config/systemd/"),
        target,
      );
  },
);

test(
  "Windows deploys none of the gh-auth targets",
  { skip: !hasChezmoi },
  () => {
    const got = managed({ chezmoi: { os: "windows" } });
    for (const target of TARGETS) assert.equal(got.has(target), false, target);
  },
);

test(
  "an agent-vm deploys only the two inert shell files",
  { skip: !hasChezmoi },
  () => {
    const got = managed({
      chezmoi: { os: "linux", kernel: { osrelease: "6.1.0" } },
      agent_vm: true,
    });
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
function render(
  template,
  minutes = 450,
  platform = "linux",
  changedFile,
  data = {},
  failure,
) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-render-")),
  );
  try {
    const src = path.join(root, "src");
    for (const rel of [
      template,
      // Every run script includes this partial.
      ".chezmoitemplates/script-path.sh",
      ".chezmoitemplates/gh-auth-launchd-domain",
      "dot_config/mise/conf.d/gh-auth.toml",
      "dot_config/systemd/user/ghtkn-agent.service.tmpl",
      "dot_config/systemd/user/gh-org-agent.service.tmpl",
      "dot_config/systemd/user/gh-pat-agent.service.tmpl",
      "dot_local/share/gh-auth/agent.ts",
      "dot_local/share/gh-auth/lib/agent-client.ts",
      "dot_local/share/gh-auth/lifetime.ts",
      ...["ghtkn", "org", "pat"].map(
        (kind) =>
          `Library/LaunchAgents/com.berlysia.gh-auth.${kind}-agent.plist.tmpl`,
      ),
    ]) {
      fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
      fs.copyFileSync(path.join(homeSrc, rel), path.join(src, rel));
    }
    if (changedFile)
      fs.appendFileSync(path.join(src, changedFile), "\n# hash fixture\n");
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
        JSON.stringify({
          chezmoi: { os: platform, homeDir: "/home/test" },
          ...data,
        }),
      ],
      {
        input: fs.readFileSync(path.join(src, template), "utf8"),
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: root },
      },
    );
    if (failure) {
      assert.notEqual(result.status, 0, result.stdout);
      assert.match(result.stderr, failure);
      return "";
    }
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("deny covers the supervisor and every deployed launchd plist", () => {
  const permissions = JSON.parse(
    fs.readFileSync(
      path.join(homeSrc, "dot_claude/.settings.permissions.json"),
      "utf8",
    ),
  );
  for (const file of [
    "~/.local/share/gh-auth/lifetime.ts",
    ...["ghtkn", "org", "pat"].map(
      (kind) =>
        `~/Library/LaunchAgents/com.berlysia.gh-auth.${kind}-agent.plist`,
    ),
  ])
    assert.ok(permissions.deny.includes(`Edit(${file})`), file);
});

const darwinRestart =
  ".chezmoiscripts/run_onchange_after_restart-gh-auth-launchd.sh.tmpl";
for (const rel of [
  "dot_config/mise/conf.d/gh-auth.toml",
  "dot_local/share/gh-auth/lifetime.ts",
  "dot_local/share/gh-auth/agent.ts",
  "dot_local/share/gh-auth/lib/agent-client.ts",
  ...["ghtkn", "org", "pat"].map(
    (kind) =>
      `Library/LaunchAgents/com.berlysia.gh-auth.${kind}-agent.plist.tmpl`,
  ),
]) {
  test(`darwin restart hash tracks ${rel}`, { skip: !hasChezmoi }, () => {
    assert.notEqual(
      render(darwinRestart, 450, "darwin"),
      render(darwinRestart, 450, "darwin", rel),
    );
  });
}
test(
  "darwin restart hash tracks config and is stable",
  { skip: !hasChezmoi },
  () => {
    const a = render(darwinRestart, 450, "darwin");
    assert.equal(render(darwinRestart, 450, "darwin"), a);
    assert.notEqual(render(darwinRestart, 2, "darwin"), a);
  },
);

function isolatedApply(t, platform, agentVm = false, restart = false) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-launchd-apply-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const src = path.join(root, "src");
  const dst = path.join(root, "home");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.mkdirSync(dst);
  for (const target of TARGETS) {
    const source = sourceName(target);
    const template = `${source}.tmpl`;
    const actual = fs.existsSync(path.join(homeSrc, template))
      ? template
      : source;
    const output = path.join(src, actual);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    if (fs.existsSync(path.join(homeSrc, actual)))
      fs.copyFileSync(path.join(homeSrc, actual), output);
    else fs.writeFileSync(output, "fixture\n");
  }
  fs.copyFileSync(repoIgnore, path.join(src, ".chezmoiignore"));
  copyIgnoreTemplates(src);
  for (const script of restart
    ? [
        "run_after_reload-gh-auth-launchd.sh.tmpl",
        "run_onchange_after_restart-gh-auth-launchd.sh.tmpl",
      ]
    : []) {
    fs.mkdirSync(path.join(src, ".chezmoiscripts"), { recursive: true });
    fs.copyFileSync(
      path.join(homeSrc, ".chezmoiscripts", script),
      path.join(src, ".chezmoiscripts", script),
    );
  }
  fs.mkdirSync(path.join(src, "dot_local/share/gh-auth/lib"), {
    recursive: true,
  });
  fs.copyFileSync(
    path.join(homeSrc, "dot_local/share/gh-auth/lib/agent-client.ts"),
    path.join(src, "dot_local/share/gh-auth/lib/agent-client.ts"),
  );
  writeFakeBin(
    path.join(bin, "launchctl"),
    // Every gui job starts loaded; the jobs of each domain are files, so a
    // bootout ends the scripts' wait at once.
    `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/launchctl.log"
case "$1" in
print) [ -e "$HOME/jobs/$2" ] || exit 113 ;;
bootout) rm "$HOME/jobs/$2" ;;
bootstrap) label=\${3##*/}; mkdir -p "$HOME/jobs/$2"; : > "$HOME/jobs/$2/\${label%.plist}" ;;
esac
exit 0
`,
  );
  // Even an accidental Linux service call stays inside the fixture.
  writeFakeBin(path.join(bin, "systemctl"), "#!/bin/sh\nexit 99\n");
  const guiJobs = path.join(dst, `jobs/gui/${process.getuid()}`);
  fs.mkdirSync(guiJobs, { recursive: true });
  for (const kind of ["ghtkn", "org", "pat"])
    fs.writeFileSync(
      path.join(guiJobs, `com.berlysia.gh-auth.${kind}-agent`),
      "",
    );
  const config = path.join(root, "chezmoi.json");
  fs.writeFileSync(config, "{}");
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dst,
    TMPDIR: root,
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_STATE_HOME: path.join(root, "state"),
    XDG_CACHE_HOME: path.join(root, "cache"),
    XDG_DATA_HOME: path.join(root, "data"),
  };
  const apply = (data = {}) => {
    const result = spawnSync(
      "chezmoi",
      [
        "apply",
        "--source",
        src,
        "--destination",
        dst,
        "--config",
        config,
        "--override-data",
        JSON.stringify({
          chezmoi: { os: platform, homeDir: dst },
          agent_vm: agentVm,
          ...data,
        }),
      ],
      { env, encoding: "utf8", timeout: 5000 },
    );
    assert.equal(result.status, 0, result.stderr);
  };
  return { src, dst, apply };
}

for (const [platform, agentVm] of [
  ["darwin", false],
  ["linux", false],
  ["linux", true],
  ["windows", false],
]) {
  describe(
    `isolated apply: ${platform}, agent-vm=${agentVm}`,
    processChecks,
    () => {
      let f;
      const cleanups = [];
      before(() => {
        f = isolatedApply(
          { after: (fn) => cleanups.push(fn) },
          platform,
          agentVm,
        );
      });
      after(() => {
        for (const cleanup of cleanups) cleanup();
      });
      test("deploys exactly the platform targets", () => {
        f.apply();
        for (const target of TARGETS) {
          const expected = agentVm
            ? VM_SHELL_FILES.has(target)
            : platform === "windows"
              ? false
              : platform === "darwin"
                ? !target.startsWith(".config/systemd/")
                : !darwinOnly(target);
          assert.equal(
            fs.existsSync(path.join(f.dst, target)),
            expected,
            target,
          );
        }
      });
    },
  );
}

describe("onchange apply", processChecks, () => {
  let f;
  let first;
  const cleanups = [];
  before(() => {
    f = isolatedApply(
      { after: (fn) => cleanups.push(fn) },
      "darwin",
      false,
      true,
    );
  });
  after(() => {
    for (const cleanup of cleanups) cleanup();
  });
  const calls = () =>
    fs
      .readFileSync(path.join(f.dst, "launchctl.log"), "utf8")
      .trim()
      .split("\n")
      .filter((line) => !line.startsWith("print "));
  test("initial apply re-bootstraps all three loaded jobs", () => {
    f.apply();
    first = calls();
    assert.equal(first.length, 6);
    for (const [i, kind] of ["ghtkn", "org", "pat"].entries()) {
      assert.match(
        first[i * 2],
        new RegExp(
          `^bootout gui/\\d+/com\\.berlysia\\.gh-auth\\.${kind}-agent$`,
        ),
      );
      assert.match(
        first[i * 2 + 1],
        new RegExp(
          `^bootstrap gui/\\d+ .*com\\.berlysia\\.gh-auth\\.${kind}-agent\\.plist$`,
        ),
      );
    }
  });
  test("unchanged hashes do not re-bootstrap", () => {
    f.apply();
    assert.deepEqual(calls(), first);
  });
  test("changed config re-bootstraps all three again", () => {
    const config = path.join(f.src, "dot_config/gh-auth/config.json");
    const value = JSON.parse(fs.readFileSync(config, "utf8"));
    value.agentLifetimeMinutes = 2;
    fs.writeFileSync(config, JSON.stringify(value));
    f.apply();
    assert.deepEqual(calls(), [...first, ...first]);
  });
});

describe(
  "a private server Mac moves the jobs between domains",
  processChecks,
  () => {
    let f;
    const cleanups = [];
    before(() => {
      f = isolatedApply(
        { after: (fn) => cleanups.push(fn) },
        "darwin",
        false,
        true,
      );
    });
    after(() => {
      for (const cleanup of cleanups) cleanup();
    });
    const uid = process.getuid();
    const take = () => {
      const log = path.join(f.dst, "launchctl.log");
      const lines = fs.readFileSync(log, "utf8").trim().split("\n");
      fs.writeFileSync(log, "");
      return lines;
    };
    const jobs = (domain) => {
      const dir = path.join(f.dst, `jobs/${domain}/${uid}`);
      return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
    };
    const value = () =>
      fs.readFileSync(
        path.join(f.dst, ".config/gh-auth/launchd-domain"),
        "utf8",
      );
    const changes = (lines) =>
      lines.filter((line) => !line.startsWith("print "));
    // Every job of the old domain is gone before its new one starts.
    const assertMoved = (lines, from, to) => {
      for (const kind of ["ghtkn", "org", "pat"]) {
        const label = `com.berlysia.gh-auth.${kind}-agent`;
        const out = lines.indexOf(`bootout ${from}/${uid}/${label}`);
        const gone = lines.indexOf(`print ${from}/${uid}/${label}`, out);
        const start = lines.findIndex(
          (line) =>
            line.startsWith(`bootstrap ${to}/${uid} `) && line.includes(label),
        );
        assert.ok(out >= 0 && out < gone && gone < start, lines.join("\n"));
      }
      assert.equal(
        lines.some((line) => line.startsWith(`bootstrap ${from}/`)),
        false,
      );
      assert.deepEqual([jobs(from), jobs(to)], [0, 3]);
    };
    test("true: gui jobs leave, then user jobs start", () => {
      f.apply({ is_private_machine: true, mac_role: "server" });
      assert.equal(value(), "user\n");
      assertMoved(take(), "gui", "user");
    });
    test("true again: nothing changes", () => {
      f.apply({ is_private_machine: true, mac_role: "server" });
      assert.deepEqual(changes(take()), []);
    });
    test("back to false: user jobs leave, then gui jobs start", () => {
      f.apply({ is_private_machine: false, mac_role: "server" });
      assert.equal(value(), "gui\n");
      assertMoved(take(), "user", "gui");
    });
    test("unset is the same as false", () => {
      f.apply();
      assert.equal(value(), "gui\n");
      assert.deepEqual(changes(take()), []);
    });
  },
);

// Runs the rendered reload script against a launchctl that answers by rule.
function runReload(t, data, rules) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-launchd-rules-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(root, "Library/LaunchAgents"), { recursive: true });
  fs.writeFileSync(
    path.join(
      root,
      "Library/LaunchAgents/com.berlysia.gh-auth.org-agent.plist",
    ),
    "fixture",
  );
  writeFakeBin(path.join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  writeFakeBin(
    path.join(bin, "launchctl"),
    `#!/bin/sh\necho "$*" >> "$HOME/log"\ncase "$*" in\n${rules}\n*) exit 64 ;;\nesac\n`,
  );
  const script = render(
    ".chezmoiscripts/run_after_reload-gh-auth-launchd.sh.tmpl",
    450,
    "darwin",
    undefined,
    data,
  );
  const result = spawnSync("bash", ["-c", script], {
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root },
    encoding: "utf8",
    timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs
    .readFileSync(path.join(root, "log"), "utf8")
    .trim()
    .split("\n");
  return { stderr: result.stderr, calls };
}

for (const [from, data] of [
  ["gui", { is_private_machine: true, mac_role: "server" }],
  ["user", { is_private_machine: false, mac_role: "server" }],
]) {
  test(
    `darwin reload starts nothing while the ${from} job stays or is unclear`,
    { skip: !hasChezmoi },
    (t) => {
      for (const rc of [0, 1]) {
        const r = runReload(
          t,
          data,
          `"print ${from}/"*) exit ${rc} ;;\n"bootout ${from}/"*) exit 0 ;;`,
        );
        assert.equal(
          r.calls.some((line) => line.startsWith("bootstrap ")),
          false,
        );
        assert.match(r.stderr, /WARNING.*org-agent.*chezmoi apply/);
      }
    },
  );
}

test(
  "darwin reload without a GUI session says how to register the gui job",
  { skip: !hasChezmoi },
  (t) => {
    const r = runReload(
      t,
      {},
      `"print user/"*) exit 113 ;;\n"print gui/"*) exit 125 ;;\n"bootstrap gui/"*) exit 125 ;;`,
    );
    assert.match(r.stderr, /no GUI session.*log in/);
  },
);

for (const [data, domain] of [
  [{ is_private_machine: true, mac_role: "server" }, "user"],
  [{ is_private_machine: true, mac_role: "desktop" }, "gui"],
  [{ is_private_machine: true }, "gui"],
  [{ is_private_machine: false, mac_role: "server" }, "gui"],
  [{ mac_role: "server" }, "gui"],
]) {
  test(
    `${JSON.stringify(data)} runs the agents in ${domain}`,
    { skip: !hasChezmoi },
    () => {
      const template = "dot_config/gh-auth/launchd-domain.tmpl";
      const value = render(template, 450, "darwin", undefined, data);
      assert.equal(value.trim(), domain);
    },
  );
}

for (const bad of ["yes", "true", 1, null]) {
  test(
    `is_private_machine = ${JSON.stringify(bad)} stops every launchd template`,
    { skip: !hasChezmoi },
    () => {
      for (const template of [
        "dot_config/gh-auth/launchd-domain.tmpl",
        "Library/LaunchAgents/com.berlysia.gh-auth.org-agent.plist.tmpl",
        ".chezmoiscripts/run_after_reload-gh-auth-launchd.sh.tmpl",
        darwinRestart,
      ])
        render(
          template,
          450,
          "darwin",
          undefined,
          { is_private_machine: bad },
          /is_private_machine must be true or false/,
        );
    },
  );
}

test("darwin reload only bootstraps missing jobs", processChecks, (t) => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-launchd-reload-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(root, "Library/LaunchAgents"), { recursive: true });
  for (const kind of ["ghtkn", "org", "pat"])
    fs.writeFileSync(
      path.join(
        root,
        `Library/LaunchAgents/com.berlysia.gh-auth.${kind}-agent.plist`,
      ),
      "fixture",
    );
  fs.writeFileSync(
    path.join(bin, "launchctl"),
    `#!/bin/sh
echo "$*" >> "$HOME/log"
if [ "$1" = print ]; then
  case "$2" in user/* | */com.berlysia.gh-auth.org-agent) exit 113 ;; *) exit 0 ;; esac
fi
[ "$1" = bootstrap ]
`,
    { mode: 0o755 },
  );
  const script = render(
    ".chezmoiscripts/run_after_reload-gh-auth-launchd.sh.tmpl",
    450,
    "darwin",
  );
  const result = spawnSync("bash", ["-c", script], {
    env: {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: root,
      XDG_CONFIG_HOME: root,
      XDG_STATE_HOME: root,
      XDG_DATA_HOME: root,
      XDG_CACHE_HOME: root,
    },
    encoding: "utf8",
    timeout: 1000,
  });
  assert.equal(result.status, 0, result.stderr);
  const calls = fs
    .readFileSync(path.join(root, "log"), "utf8")
    .trim()
    .split("\n");
  assert.equal(calls.filter((line) => line.startsWith("bootstrap ")).length, 1);
  assert.match(
    calls.find((line) => line.startsWith("bootstrap ")),
    /com\.berlysia\.gh-auth\.org-agent\.plist$/,
  );
  assert.equal(
    calls.some((line) => line.startsWith("bootout ")),
    false,
  );
});

for (const kind of ["ghtkn", "org", "pat"]) {
  test(
    `darwin ${kind} plist enforces core limits and launches only the supervisor`,
    { skip: !hasChezmoi },
    () => {
      const template = `Library/LaunchAgents/com.berlysia.gh-auth.${kind}-agent.plist.tmpl`;
      const xml = render(template, 450, "darwin");
      const parsed = spawnSync(
        "python3",
        [
          "-c",
          "import json,plistlib,sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))",
        ],
        { input: xml, encoding: "utf8", timeout: 1000 },
      );
      assert.equal(parsed.status, 0, parsed.stderr);
      const plist = JSON.parse(parsed.stdout);
      assert.equal(plist.Label, `com.berlysia.gh-auth.${kind}-agent`);
      assert.deepEqual(plist.ProgramArguments, [
        "/home/test/.local/share/mise/shims/bun",
        "/home/test/.local/share/gh-auth/lifetime.ts",
        kind,
      ]);
      assert.deepEqual(plist.HardResourceLimits, { Core: 0 });
      assert.deepEqual(plist.SoftResourceLimits, { Core: 0 });
      assert.equal(plist.KeepAlive, true);
      assert.equal(plist.RunAtLoad, true);
      assert.equal("AbandonProcessGroup" in plist, false);
      // launchd's default wait on bootout is shorter than the supervisor's
      // 10 s grace, so without this a child that ignores SIGTERM outlives the
      // job (seen on macOS 26.6.2, 2026-11-10).
      assert.equal(plist.ExitTimeOut, 30);
      assert.deepEqual(Object.keys(plist.EnvironmentVariables).sort(), [
        "HOME",
        "PATH",
      ]);
      assert.equal(plist.EnvironmentVariables.HOME, "/home/test");
      assert.equal(
        plist.StandardOutPath,
        `/home/test/Library/Logs/gh-auth-${kind}.log`,
      );
      assert.equal(plist.StandardErrorPath, plist.StandardOutPath);
      if (
        spawnSync("plutil", ["-help"], { stdio: "ignore", timeout: 1000 })
          .status === 0
      ) {
        const lint = spawnSync("plutil", ["-lint", "-"], {
          input: xml,
          encoding: "utf8",
          timeout: 1000,
        });
        assert.equal(lint.status, 0, lint.stderr + lint.stdout);
      }
      assert.equal(render(template, 450, "linux"), "");
      assert.equal("LimitLoadToSessionType" in plist, false);
      const withData = (data) =>
        render(template, 450, "darwin", undefined, data);
      assert.equal(
        withData({ is_private_machine: false, mac_role: "server" }),
        xml,
      );
      // The one added key is the whole difference on a private Mac.
      const added =
        "    <key>LimitLoadToSessionType</key>\n    <string>Background</string>\n";
      const privateXml = withData({
        is_private_machine: true,
        mac_role: "server",
      });
      assert.ok(privateXml.includes(added));
      assert.equal(privateXml.replace(added, ""), xml);
      assert.equal(
        render(template, 450, "linux", undefined, {
          is_private_machine: true,
          mac_role: "server",
        }),
        "",
      );
    },
  );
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

// A source path as chezmoi names its target: attribute prefixes dropped,
// dot_ turned into a dot, the .tmpl suffix removed.
function targetOf(relative) {
  return relative
    .split("/")
    .map((segment) => {
      let name = segment.replace(/\.tmpl$/, "");
      for (;;) {
        const next = name.replace(/^(executable_|private_|create_)/, "");
        if (next === name) break;
        name = next;
      }
      return name.replace(/^dot_/, ".");
    })
    .join("/");
}

function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(file) : [file];
  });
}

test("gh-auth-chezmoi: the ssh-route plist and every deployed ssh-route file are denied to Edit", () => {
  const permissions = JSON.parse(
    fs.readFileSync(
      path.join(homeSrc, "dot_claude/.settings.permissions.json"),
      "utf8",
    ),
  );
  const patterns = permissions.deny
    .filter((entry) => entry.startsWith("Edit(") && entry.endsWith(")"))
    .map((entry) => entry.slice(5, -1));
  const denied = (target) =>
    patterns.some((pattern) =>
      pattern.endsWith("/**")
        ? target.startsWith(pattern.slice(0, -2))
        : pattern === target,
    );
  const sources = [
    ...filesUnder(path.join(homeSrc, "dot_local/share/ssh-route")),
    ...filesUnder(path.join(homeSrc, "dot_config/private_ssh-route")),
    path.join(homeSrc, "dot_local/bin/executable_git-ssh-route"),
    path.join(homeSrc, "dot_local/bin/executable_git-sign-route"),
    path.join(homeSrc, "dot_config/systemd/user/ssh-route-agent.service"),
    path.join(
      homeSrc,
      "Library/LaunchAgents/com.berlysia.ssh-route.agent.plist.tmpl",
    ),
  ];
  for (const source of sources) {
    const target = `~/${targetOf(path.relative(homeSrc, source))}`;
    assert.ok(denied(target), `${target} is not denied to Edit`);
  }
});
