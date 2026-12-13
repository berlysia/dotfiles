// git-ssh-route on a Mac, run from copies of the sources whose seam lines say
// "Darwin" (tests/lib/ssh-route-seam.mjs). The fakes and the shared scratch live in
// tests/lib/ssh-route-mac-fixture.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { spawnSync } from "node:child_process";
import {
  gitFixture,
  gitHost,
  needsAgent,
  ORIGINAL,
} from "./lib/ssh-route-mac-fixture.mjs";

describe("git-ssh-route on a Mac", needsAgent, () => {
  test("ssh-route-mac: only github.com uses the fixed agent", (t) => {
    for (const host of ["github.com", "GITHUB.COM"]) {
      const f = gitFixture(t);
      f.startFixed(true);
      const r = f.run(gitHost, {
        FAKE_G_HOSTNAME: host,
        SSH_AUTH_SOCK: ORIGINAL,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(f.sshSock(), f.fixedSock);
      const args = f.sshArgs();
      assert.ok(args.includes("IdentityAgent=SSH_AUTH_SOCK"), args.join("|"));
      assert.ok(args.includes("AddKeysToAgent=no"), args.join("|"));
      assert.deepEqual(args.slice(-4), gitHost);
      assert.equal(f.bunRuns(), 0, "a held key needs no sign-in decision");
    }
    for (const [name, env, extra] of [
      ["another host", { FAKE_G_HOSTNAME: "gitlab.example" }, []],
      ["ssh.github.com", { FAKE_G_HOSTNAME: "ssh.github.com" }, []],
      ["ssh -G fails", { FAKE_G_FAIL: "1" }, []],
      ["ssh -G times out", { FAKE_TIMEOUT_ON: "g" }, []],
    ]) {
      const f = gitFixture(t);
      f.startFixed(true);
      const r = f.run([...extra, ...gitHost], {
        ...env,
        SSH_AUTH_SOCK: ORIGINAL,
      });
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      assert.deepEqual(f.sshArgs(), ["-F", f.cfg, ...gitHost], name);
      assert.equal(f.sshSock(), ORIGINAL, name);
    }
    const f = gitFixture(t);
    f.startFixed(true);
    const withG = f.run(["-G", ...gitHost], { SSH_AUTH_SOCK: ORIGINAL });
    assert.equal(withG.status, 0, withG.stderr);
    const calls = fs
      .readFileSync(path.join(f.log, "ssh.all"), "utf8")
      .split("\n")
      .filter(Boolean);
    assert.equal(
      calls.length,
      1,
      "-G goes straight through, without an ssh -G of its own",
    );
  });

  test("ssh-route-mac: ssh is run from the OpenSSH directory, not from PATH", (t) => {
    // Every launch path: the -G check, a pass-through, and the fixed agent.
    const runs = [
      ["with a key", true, { FAKE_G_HOSTNAME: "github.com" }, gitHost],
      ["another host", true, { FAKE_G_HOSTNAME: "gitlab.example" }, gitHost],
      ["-G given", true, {}, ["-G", ...gitHost]],
      ["app verdict", false, { FAKE_MODE: "app" }, gitHost],
      ["terminal verdict", false, { FAKE_MODE: "terminal" }, gitHost],
    ];
    for (const [name, withKey, env, args] of runs) {
      const f = gitFixture(t);
      f.startFixed(withKey);
      const r = f.run(args, env);
      assert.equal(r.status, 0, `${name}: ${r.stderr}`);
      assert.equal(f.pathSshRuns(), "", `${name}: the PATH ssh ran`);
      assert.ok(f.sshArgs() !== null || name === "-G given", name);
    }
  });

  test("ssh-route-mac: the route library comes from HOME only", (t) => {
    const f = gitFixture(t);
    f.startFixed(true);
    const marker = path.join(f.root, "sourced");
    const evil = path.join(f.root, "evil.sh");
    fs.writeFileSync(evil, `touch ${marker}\n`);
    const r = f.run(gitHost, { SSH_ROUTE_LIB: evil });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.existsSync(marker), false);
  });

  test("ssh-route-mac: IdentityAgent and AddKeysToAgent are overridden", (t) => {
    const f = gitFixture(t);
    f.startFixed(true);
    const r = f.run(gitHost);
    assert.equal(r.status, 0, r.stderr);
    // The real ssh resolves what the recorded arguments mean under the test's
    // own configuration (-F), which sets both to something else.
    const resolved = spawnSync("/usr/bin/ssh", ["-G", ...f.sshArgs()], {
      encoding: "utf8",
    });
    assert.equal(resolved.status, 0, resolved.stderr);
    const value = (name) =>
      resolved.stdout
        .split("\n")
        .find((l) => l.startsWith(`${name} `))
        ?.slice(name.length + 1);
    // ssh takes the agent from the environment, which names the fixed socket.
    assert.equal(value("identityagent"), "SSH_AUTH_SOCK");
    assert.equal(f.sshSock(), f.fixedSock);
    assert.equal(value("addkeystoagent"), "false");
  });

  describe("without a key", () => {
    const emptyKinds = [
      ["an empty agent", (f) => f.startFixed(false)],
      ["no socket", () => {}],
    ];
    for (const [kind, prepare] of emptyKinds) {
      test(`ssh-route-mac: without a key (${kind}) the desk keeps 1Password and SSH fails with a hint`, (t) => {
        // The desk keeps 1Password: arguments and environment stay as they were.
        const app = gitFixture(t);
        prepare(app);
        const a = app.run(gitHost, {
          FAKE_MODE: "app",
          FAKE_EXIT: "255",
          SSH_AUTH_SOCK: ORIGINAL,
        });
        assert.equal(a.status, 255);
        assert.deepEqual(app.sshArgs(), ["-F", app.cfg, ...gitHost]);
        assert.equal(app.sshSock(), ORIGINAL);
        assert.equal(a.stderr, "");

        // A terminal: the fixed socket, and one hint line after a 255.
        const term = gitFixture(t);
        prepare(term);
        const b = term.run(gitHost, {
          FAKE_MODE: "terminal",
          FAKE_EXIT: "255",
          SSH_AUTH_SOCK: ORIGINAL,
        });
        assert.equal(b.status, 255);
        assert.equal(term.sshSock(), term.fixedSock);
        const lines = b.stderr.split("\n").filter(Boolean);
        assert.equal(lines.length, 1, b.stderr);
        assert.match(lines[0], /keys ssh unlock/);
        assert.doesNotMatch(lines[0], /systemctl/);

        for (const code of ["0", "1"]) {
          const quiet = gitFixture(t);
          prepare(quiet);
          const r = quiet.run(gitHost, {
            FAKE_MODE: "terminal",
            FAKE_EXIT: code,
          });
          assert.equal(r.status, Number(code));
          assert.equal(r.stderr, "", `exit ${code}`);
        }

        // Anything but a clear "app" counts as a terminal.
        for (const [name, env, opts] of [
          ["another word", { FAKE_MODE: "maybe" }, {}],
          ["bun fails", { FAKE_BUN_FAIL: "1" }, {}],
          ["the decision times out", { FAKE_TIMEOUT_ON: "mode" }, {}],
          ["bun is missing", {}, { bun: false }],
        ]) {
          const f = gitFixture(t, opts);
          prepare(f);
          const r = f.run(gitHost, {
            ...env,
            FAKE_EXIT: "255",
            SSH_AUTH_SOCK: ORIGINAL,
          });
          assert.equal(r.status, 255, name);
          assert.equal(f.sshSock(), f.fixedSock, name);
          assert.equal(r.stderr.split("\n").filter(Boolean).length, 1, name);
        }
      });
    }
  });

  test("ssh-route-mac: a network failure with a key gives no hint", (t) => {
    const f = gitFixture(t);
    f.startFixed(true);
    const r = f.run(gitHost, { FAKE_EXIT: "255" });
    assert.equal(r.status, 255);
    assert.equal(r.stderr, "");
  });
});
