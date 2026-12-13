// casm web and hub units (stage 5) reach only the private Linux machines, and
// run the deployed casm wrapper. The ignore list is rendered with `chezmoi
// execute-template` against the real source tree; the home is never touched.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const homeSrc = path.join(import.meta.dirname, "../home");
const hasChezmoi =
  spawnSync("chezmoi", ["--version"], { stdio: "ignore" }).status === 0;
const opts = { skip: !hasChezmoi && "needs chezmoi" };
const UNITS = [
  ".config/systemd/user/casm-web.service",
  ".config/systemd/user/casm-hub.service",
];

function renderIgnore(data) {
  return render(".chezmoiignore", data)
    .split("\n")
    .map((line) => line.trim());
}

function render(file, data) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "casm-units-")),
  );
  try {
    const config = path.join(root, "chezmoi.json");
    fs.writeFileSync(config, "{}");
    const result = spawnSync(
      "chezmoi",
      [
        "execute-template",
        "--source",
        homeSrc,
        "--config",
        config,
        "--override-data",
        JSON.stringify(data),
      ],
      {
        input: fs.readFileSync(path.join(homeSrc, file), "utf8"),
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
    return result.stdout;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const linux = { os: "linux", kernel: { osrelease: "6.1.0-generic" } };
for (const [name, data, deployed] of [
  ["private Linux", { chezmoi: linux, is_private_machine: true }, true],
  ["other Linux", { chezmoi: linux, is_private_machine: false }, false],
  ["Linux without the flag", { chezmoi: linux }, false],
  [
    "private macOS",
    { chezmoi: { os: "darwin" }, is_private_machine: true },
    false,
  ],
]) {
  test(
    `casm units on ${name}: ${deployed ? "deployed" : "ignored"}`,
    opts,
    () => {
      const ignored = renderIgnore(data);
      for (const unit of UNITS)
        assert.equal(ignored.includes(unit), !deployed, unit);
    },
  );
}

test("the units run the casm wrapper and are not enabled by apply", () => {
  for (const [file, command] of [
    ["casm-web.service", "casm web"],
    ["casm-hub.service", "casm hub run"],
  ]) {
    const text = fs.readFileSync(
      path.join(homeSrc, "dot_config/systemd/user", file),
      "utf8",
    );
    assert.match(
      text,
      new RegExp(`^ExecStart=%h/\\.local/bin/${command}$`, "m"),
    );
    assert.match(text, /^Restart=on-failure$/m);
    assert.match(text, /^WantedBy=default\.target$/m);
  }
  // A hub restart must not kill the thread turns it started.
  const hub = fs.readFileSync(
    path.join(homeSrc, "dot_config/systemd/user/casm-hub.service"),
    "utf8",
  );
  assert.match(hub, /^KillMode=process$/m);
  assert.match(
    fs.readFileSync(path.join(homeSrc, PLISTS[1]), "utf8"),
    /<key>AbandonProcessGroup<\/key>\s*<true\/>/,
  );
  // Apply never enables or starts them. Only the casm dependency installer
  // names them: it restarts a casm web that is already running.
  const scripts = path.join(homeSrc, ".chezmoiscripts");
  const installer = "run_after_10-install-casm-deps.sh.tmpl";
  for (const script of fs.readdirSync(scripts)) {
    const text = fs.readFileSync(path.join(scripts, script), "utf8");
    if (script !== installer) {
      assert.doesNotMatch(text, /casm-(web|hub)/, script);
      continue;
    }
    const calls = text
      .split("\n")
      .filter((line) => !/^\s*(#|log )/.test(line))
      .join("\n")
      .match(/^\s*(?:if !? ?)?(?:systemctl|launchctl) .*$/gm);
    assert.deepEqual(
      calls.map((line) => line.trim().replace(/^if (! )?|; then$/g, "")),
      [
        "systemctl --user is-active --quiet casm-web.service 2>/dev/null",
        "systemctl --user try-restart casm-web.service",
        "systemctl --user is-active --quiet casm-hub.service 2>/dev/null",
        'launchctl print "$domain/com.berlysia.casm-web" >/dev/null 2>&1',
        'launchctl kickstart -k "$domain/com.berlysia.casm-web"',
        'launchctl print "$domain/com.berlysia.casm-hub" >/dev/null 2>&1',
      ],
    );
  }
});

const PLISTS = ["web", "hub"].map(
  (kind) => `Library/LaunchAgents/com.berlysia.casm-${kind}.plist.tmpl`,
);
for (const [name, data, deployed] of [
  [
    "private macOS",
    {
      chezmoi: { os: "darwin", homeDir: "/Users/u" },
      is_private_machine: true,
    },
    true,
  ],
  [
    "other macOS",
    {
      chezmoi: { os: "darwin", homeDir: "/Users/u" },
      is_private_machine: false,
    },
    false,
  ],
  [
    "private Linux",
    { chezmoi: { ...linux, homeDir: "/home/u" }, is_private_machine: true },
    false,
  ],
]) {
  test(
    `casm launch agents on ${name}: ${deployed ? "rendered, disabled" : "empty"}`,
    opts,
    () => {
      for (const plist of PLISTS) {
        const text = render(plist, data);
        if (!deployed) {
          assert.equal(text.trim(), "", plist);
          continue;
        }
        assert.match(text, /^<\?xml/);
        assert.match(text, /<string>\/Users\/u\/\.local\/bin\/casm<\/string>/);
        assert.match(text, /<key>Disabled<\/key>\s*<true\/>/);
        assert.match(text, /<key>SuccessfulExit<\/key>\s*<false\/>/);
      }
    },
  );
}

for (const [mac_role, domain] of [
  ["server", "user"],
  ["desktop", "gui"],
]) {
  test(
    `casm launch agents on a private ${mac_role} Mac belong to the ${domain} domain`,
    opts,
    () => {
      const data = {
        chezmoi: { os: "darwin", homeDir: "/Users/u" },
        is_private_machine: true,
        mac_role,
      };
      for (const plist of PLISTS) {
        const background =
          /<key>LimitLoadToSessionType<\/key>\s*<string>Background<\/string>/;
        assert.equal(background.test(render(plist, data)), domain === "user");
      }
      const script = render(
        ".chezmoiscripts/run_after_10-install-casm-deps.sh.tmpl",
        data,
      );
      assert.ok(script.includes(`domain="${domain}/$(id -u)"`), script);
    },
  );
}
