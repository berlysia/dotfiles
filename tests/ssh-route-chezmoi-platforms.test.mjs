// Which platforms get ssh-route's files and scripts, applied with chezmoi into a
// scratch destination (tests/lib/ssh-route-chezmoi-fixture.mjs).
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  applyFixture,
  checkPlacement,
  DESKTOP,
  MODES,
  opts,
} from "./lib/ssh-route-chezmoi-fixture.mjs";

describe("deploying ssh-route to the other platforms", opts, () => {
  test("ssh-route-chezmoi: a WSL host gets the route with the signer and its unit", (t) => {
    const f = applyFixture(...MODES.wsl);
    t.after(f.cleanup);
    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    checkPlacement(f, "wsl");
    assert.equal(f.launchctlCalls().length, 0);
    // What keys ssh imports from gh-auth comes along.
    assert.ok(f.exists(".local/share/gh-auth/lib/onepassword.ts"));
  });

  test("ssh-route-chezmoi: other platforms render and deploy as before", (t) => {
    for (const [name, platform, data, sshCommand] of [
      ["a desktop Mac", "darwin", DESKTOP, "ssh"],
      ["a Mac that is not private", "darwin", { mac_role: "server" }, "ssh"],
      ["a Linux host", "linux", {}, "ssh"],
      ["Windows", "windows", {}, "C:/Windows/System32/OpenSSH/ssh.exe"],
    ]) {
      const f = applyFixture(platform, data);
      t.after(f.cleanup);
      assert.equal(f.apply().status, 0, name);
      // A second apply: a switch that depends on deployed files would show now.
      assert.equal(f.apply().status, 0, name);
      checkPlacement(f, "none");
      assert.equal(f.exists(".config/ssh-route"), false, name);
      assert.equal(f.launchctlCalls().length, 0, name);
      assert.equal(f.sshCommand(), sshCommand, name);
      assert.equal(f.exists("systemctl.log"), false, name);
    }
  });
});
