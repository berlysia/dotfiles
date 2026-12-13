import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const source = path.join(
  import.meta.dirname,
  "../home/dot_shell_common/mcp_launchd.sh",
);
const uid = process.getuid?.() ?? 0;
const LABELS = ["readability", "context7", "drawio"].map(
  (name) => `com.berlysia.mcp-${name}`,
);
const shells = ["bash", "zsh"].filter(
  (shell) => spawnSync(shell, ["-c", ":"]).status === 0,
);

// Sources the snippet with a launchctl that keeps each loaded job as a file.
function start(t, shell, { session, loaded = [], failBootstrap = false }) {
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "mcp-shell-")),
  );
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of ["bin", "jobs", "Library/LaunchAgents"])
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  if (session !== undefined)
    for (const label of LABELS)
      fs.writeFileSync(
        path.join(home, `Library/LaunchAgents/${label}.plist`),
        session,
      );
  for (const label of loaded)
    fs.writeFileSync(path.join(home, "jobs", label), "");
  fs.writeFileSync(
    path.join(home, "bin/launchctl"),
    `#!/bin/sh
echo "$*" >> "$HOME/log"
case "$1" in
print) [ -e "$HOME/jobs/\${2##*/}" ] || exit 113 ;;
bootstrap) ${failBootstrap ? "echo broken >&2; exit 5" : 'n=${3##*/}; : > "$HOME/jobs/${n%.plist}"'} ;;
esac
`,
    { mode: 0o755 },
  );
  const result = spawnSync(shell, ["-c", `. "${source}"`], {
    encoding: "utf8",
    env: { HOME: home, PATH: `${home}/bin:/usr/bin:/bin` },
  });
  const log = path.join(home, "log");
  const calls = fs.existsSync(log)
    ? fs.readFileSync(log, "utf8").trim().split("\n")
    : [];
  return {
    calls,
    stdout: result.stdout,
    stderr: result.stderr,
    bootstrapped: calls
      .filter((call) => call.startsWith(`bootstrap user/${uid} `))
      .map((call) => path.basename(call, ".plist")),
  };
}

const BACKGROUND = "<string>Background</string>";

for (const shell of shells) {
  test(`${shell}: registers only the MCP jobs launchd does not know`, (t) => {
    const r = start(t, shell, { session: BACKGROUND, loaded: [LABELS[0]] });
    assert.deepEqual(r.bootstrapped, LABELS.slice(1));
    assert.equal(r.stdout, "");
  });

  test(`${shell}: says nothing when every job is registered`, (t) => {
    const r = start(t, shell, { session: BACKGROUND, loaded: LABELS });
    assert.deepEqual(r.bootstrapped, []);
    assert.equal(r.stderr, "");
  });

  test(`${shell}: never calls launchctl without a Background plist`, (t) => {
    for (const session of [undefined, "<plist/>"]) {
      const r = start(t, shell, { session });
      assert.deepEqual(r.calls, []);
      assert.equal(r.stderr, "");
    }
  });

  test(`${shell}: a failed registration names the recovery command`, (t) => {
    const r = start(t, shell, { session: BACKGROUND, failBootstrap: true });
    assert.match(r.stderr, /mcp-readability.*chezmoi apply.*broken/);
  });
}
