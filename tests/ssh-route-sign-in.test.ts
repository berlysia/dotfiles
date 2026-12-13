// sign-in-mode prints the one word git-ssh-route branches on: "app" when the
// 1Password app on this Mac's screen answers for a person who is there, and
// "terminal" for every other case, including a launchd domain file that
// cannot be read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { seamShare } from "./lib/ssh-route-seam.mjs";

const FAKE_IOREG = `#!/bin/sh
case "$*" in
  *Root*) echo '"IOConsoleLocked" = No' ;;
  *IOHIDSystem*) echo '"HIDIdleTime" = 1000000000' ;;
esac
exit 0
`;
const FAKE_LAUNCHCTL = `#!/bin/sh
[ "$1" = managername ] && { echo Aqua; exit 0; }
exit 64
`;

// A Mac copy of the sources, an isolated HOME and PATH of fakes.
function mac(t: { after: (fn: () => void) => void }, domain: string | null) {
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/si-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "h");
  const bin = path.join(root, "b");
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  const share = seamShare(path.join(root, "share"), { os: "darwin" });
  const dir = path.join(home, ".config", "gh-auth");
  fs.mkdirSync(dir, { recursive: true });
  if (domain !== null)
    fs.writeFileSync(path.join(dir, "launchd-domain"), domain);
  fs.writeFileSync(path.join(bin, "ioreg"), FAKE_IOREG, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "launchctl"), FAKE_LAUNCHCTL, {
    mode: 0o755,
  });
  const run = (extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [path.join(share, "sign-in-mode.ts")], {
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...extra },
      encoding: "utf8",
      timeout: 10_000,
    });
  return { run };
}

test("ssh-route-sign-in: sign-in-mode prints one word", (t) => {
  const inUse = mac(t, "user").run();
  assert.equal(inUse.status, 0, inUse.stderr);
  assert.equal(inUse.stdout, "app\n");

  const overSsh = mac(t, "user").run({
    SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22",
  });
  assert.equal(overSsh.stdout, "terminal\n");

  for (const domain of [null, "", "bogus"]) {
    const r = mac(t, domain).run({ SSH_CONNECTION: "1.2.3.4 1 5.6.7.8 22" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "terminal\n", String(domain));
  }
});
