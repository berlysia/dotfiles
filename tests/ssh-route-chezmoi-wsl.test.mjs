// ssh-route on WSL: the key list and the enable script, applied with chezmoi into
// a scratch destination (tests/lib/ssh-route-chezmoi-fixture.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import { applyFixture, opts } from "./lib/ssh-route-chezmoi-fixture.mjs";

describe("ssh-route on WSL", opts, () => {
  test("the key list is private, and an existing one is never overwritten", (t) => {
    const f = applyFixture("wsl");
    t.after(f.cleanup);
    assert.equal(f.apply().status, 0);
    const dir = path.join(f.dst, ".config/ssh-route");
    const keys = path.join(dir, "keys");
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(keys).mode & 0o777, 0o600);
    const lines = fs.readFileSync(keys, "utf8").split("\n").filter(Boolean);
    assert.ok(lines.length > 0 && lines.every((line) => line.startsWith("#")));
    const mine = "ssh-ed25519 AAAAC3Nza-fixture me@example.com\n";
    fs.writeFileSync(keys, mine);
    assert.equal(f.apply().status, 0);
    assert.equal(fs.readFileSync(keys, "utf8"), mine);
  });

  test("the enable script stays quiet once git already uses the dispatcher", (t) => {
    const f = applyFixture("wsl");
    t.after(f.cleanup);
    assert.equal(f.apply().status, 0);
    // The second apply switches git over, and the script runs after the gitconfig is written.
    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(f.sshCommand(), `${f.dst}/.local/bin/git-ssh-route`);
    assert.ok(!result.stdout.includes("run chezmoi apply once more"));
  });

  test("without a systemd user instance the enable script warns and exits 0", (t) => {
    const f = applyFixture("wsl");
    t.after(f.cleanup);
    writeFakeBin(path.join(f.root, "bin", "systemctl"), "#!/bin/sh\nexit 1\n");
    const result = f.apply();
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stderr,
      /\[ssh-route\] WARNING: no systemd user instance/,
    );
  });
});
