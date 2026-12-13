import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const homeSrc = path.join(import.meta.dirname, "../home");
const hasChezmoi = spawnSync("chezmoi", ["--version"]).status === 0;
const uid = process.getuid?.() ?? 0;
const LABELS = ["readability", "context7", "drawio"].map(
  (name) => `com.berlysia.mcp-${name}`,
);
const SERVER = { is_private_machine: true, mac_role: "server" };
const DESKTOP = { is_private_machine: true, mac_role: "desktop" };

function tempDir(t) {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "mcp-launchd-")),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function render(root, template, data) {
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
      JSON.stringify({
        chezmoi: { os: "darwin", homeDir: "/home/test" },
        mcp: { shared_mode: true },
        ...data,
      }),
    ],
    {
      input: fs.readFileSync(path.join(homeSrc, template), "utf8"),
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

// launchctl keeps each loaded job as a file. curl reports a port healthy while
// either domain has its job loaded, as a job left in the wrong domain would be.
function reload(t, data, loadedIn, { again = false, editPlist } = {}) {
  const root = tempDir(t);
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(root, "Library/LaunchAgents"), { recursive: true });
  for (const label of LABELS) {
    fs.writeFileSync(
      path.join(root, `Library/LaunchAgents/${label}.plist`),
      "fixture",
    );
    if (loadedIn) {
      fs.mkdirSync(path.join(root, `jobs/${loadedIn}/${uid}`), {
        recursive: true,
      });
      fs.writeFileSync(path.join(root, `jobs/${loadedIn}/${uid}/${label}`), "");
    }
  }
  const fake = (name, body) =>
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, {
      mode: 0o755,
    });
  fake("sleep", "exit 0");
  fake(
    "curl",
    `case "$*" in
*:18101/*) name=readability ;;
*:18102/*) name=context7 ;;
*:18103/*) name=drawio ;;
*) exit 64 ;;
esac
[ -n "$(find "$HOME/jobs" -name "com.berlysia.mcp-$name" 2>/dev/null)" ]`,
  );
  fake(
    "launchctl",
    `echo "$*" >> "$HOME/log"
case "$1" in
print) [ -e "$HOME/jobs/$2" ] || exit 113 ;;
bootout) rm "$HOME/jobs/$2" 2>/dev/null || exit 3 ;;
bootstrap) label=\${3##*/}; mkdir -p "$HOME/jobs/$2"; : > "$HOME/jobs/$2/\${label%.plist}" ;;
esac`,
  );
  const script = render(
    root,
    ".chezmoiscripts/run_after_reload-mcp-launchd.sh.tmpl",
    data,
  );
  const run = () => {
    const result = spawnSync("bash", ["-c", script], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr);
    const log = path.join(root, "log");
    const calls = fs.readFileSync(log, "utf8").split("\n");
    fs.rmSync(log);
    return calls
      .filter((call) => call.startsWith("bootstrap "))
      .map((call) => path.basename(call, ".plist"));
  };
  const first = run();
  if (editPlist)
    fs.writeFileSync(
      path.join(root, `Library/LaunchAgents/${editPlist}.plist`),
      "edited",
    );
  const second = again ? run() : undefined;
  const jobs = (domain) => {
    const dir = path.join(root, `jobs/${domain}/${uid}`);
    return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
  };
  return { gui: jobs("gui"), user: jobs("user"), first, second };
}

for (const [name, data, domain, other] of [
  ["a private server Mac", SERVER, "user", "gui"],
  ["a desktop Mac", DESKTOP, "gui", "user"],
]) {
  for (const loadedIn of [undefined, other]) {
    test(
      `${name} runs the MCP jobs in ${domain} (loaded before: ${loadedIn ?? "none"})`,
      { skip: !hasChezmoi },
      (t) => {
        const jobs = reload(t, data, loadedIn);
        assert.deepEqual(jobs[other], []);
        assert.deepEqual(jobs[domain], [...LABELS].sort());
      },
    );
  }
}

test(
  "healthy jobs are loaded once when nothing is recorded, then only when their plist changes",
  { skip: !hasChezmoi },
  (t) => {
    const { first, second } = reload(t, SERVER, "user", {
      again: true,
      editPlist: LABELS[1],
    });
    assert.deepEqual(first, LABELS);
    assert.deepEqual(second, [LABELS[1]]);
  },
);

test(
  "the MCP plists are limited to a Background session only on a server Mac",
  { skip: !hasChezmoi || spawnSync("jq", ["--version"]).status !== 0 },
  (t) => {
    const root = tempDir(t);
    for (const label of LABELS) {
      const template = `Library/LaunchAgents/${label}.plist.tmpl`;
      const background =
        /<key>LimitLoadToSessionType<\/key>\s*<string>Background<\/string>/;
      assert.match(render(root, template, SERVER), background);
      assert.doesNotMatch(render(root, template, DESKTOP), background);
    }
  },
);

test(
  "the MCP servers accept connections from this machine only",
  { skip: !hasChezmoi || spawnSync("jq", ["--version"]).status !== 0 },
  (t) => {
    // Without --host supergateway listens on every interface, and these
    // servers ask for no key.
    const root = tempDir(t);
    for (const label of LABELS) {
      const plist = render(
        root,
        `Library/LaunchAgents/${label}.plist.tmpl`,
        SERVER,
      );
      assert.match(
        plist,
        /<string>--host<\/string>\s*<string>127\.0\.0\.1<\/string>/,
        label,
      );
    }
  },
);
