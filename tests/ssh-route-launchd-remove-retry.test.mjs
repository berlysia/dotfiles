// Taking ssh-route off a Mac that leaves the server role when launchd refuses or
// the job is already gone: the removal script of the chezmoi source, applied into a scratch destination with a fake launchctl
// (tests/lib/ssh-route-chezmoi-fixture.mjs). The real launchd and the real home
// are never reached.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import {
  applyFixture,
  DESKTOP,
  filesUnder,
  opts,
  SERVER,
} from "./lib/ssh-route-chezmoi-fixture.mjs";

const PLIST = "Library/LaunchAgents/com.berlysia.ssh-route.agent.plist";
// Written by the fakes, not by the deploy.
const ARTIFACTS = new Set(["launchctl.log", "job", "systemctl.log"]);
const bootouts = (f) =>
  f.launchctlCalls().filter((c) => c.startsWith("bootout"));
const filesOf = (f) => filesUnder(f.dst).filter((file) => !ARTIFACTS.has(file));

// A server Mac applied once (git still uses ssh), then keys written.
function serverMac(t) {
  const f = applyFixture("darwin", SERVER);
  t.after(f.cleanup);
  assert.equal(f.apply().status, 0);
  fs.writeFileSync(path.join(f.dst, ".config/ssh-route/keys"), "mine\n");
  return f;
}

describe("ssh-route-launchd removal that has to be retried", opts, () => {
  test("ssh-route-launchd: a failed bootout leaves every file and the next apply finishes", (t) => {
    const f = serverMac(t);
    const files = filesOf(f);
    const failed = f.apply(DESKTOP, { FAKE_BOOTOUT_FAIL: "1" });
    assert.equal(failed.status, 0, failed.stderr);
    assert.match(failed.stderr, /WARNING: could not bootout/);
    assert.deepEqual(
      filesOf(f).filter((file) => file !== ".gitconfig"),
      files.filter((file) => file !== ".gitconfig"),
    );
    assert.ok(f.exists(PLIST));
    const again = f.apply(DESKTOP);
    assert.equal(again.status, 0, again.stderr);
    assert.equal(f.exists(PLIST), false);
    assert.equal(f.exists(".local/bin/git-ssh-route"), false);
    assert.equal(f.exists(".config/ssh-route/keys"), true);
  });

  test("ssh-route-launchd: a job that is not registered is not booted out", (t) => {
    const f = serverMac(t);
    // The state after a restart without a GUI login: print and bootout both fail.
    const served = bootouts(f).length;
    const r = f.apply(DESKTOP, {
      FAKE_PRINT_FAIL: "1",
      FAKE_BOOTOUT_FAIL: "1",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(bootouts(f).length, served);
    assert.doesNotMatch(r.stderr, /WARNING/);
    assert.equal(f.exists(PLIST), false);
    assert.equal(f.exists(".local/share/ssh-route/sshk.ts"), false);
  });
});
