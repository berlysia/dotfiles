// keys ssh unlock on a Mac: the sign-in method follows gh-auth's chooseSignIn,
// and no 1Password session outlives unlock. The harness is in
// tests/lib/ssh-route-unlock-fixture.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { shareSrc } from "./lib/ssh-route-seam.mjs";
import { opts, setup } from "./lib/ssh-route-unlock-fixture.mjs";

describe("ssh-route-launchd (keys ssh unlock sign-in on a Mac)", opts, () => {
  test("ssh-route-launchd: sign-in follows chooseSignIn and stops on a bad domain file", async (t) => {
    const over = setup(t);
    const a = await over.unlock();
    assert.equal(a.status, 0, a.err);
    const listEnv = fs.readFileSync(
      path.join(over.state, "op-env-item"),
      "utf8",
    );
    assert.match(listEnv, /^OP_BIOMETRIC_UNLOCK_ENABLED=false$/m);

    const desk = setup(t);
    const b = await desk.unlock([], {
      SSH_CONNECTION: undefined,
      FAKE_MANAGER: "Aqua",
    });
    assert.equal(b.status, 0, b.err);
    const deskEnv = fs.readFileSync(
      path.join(desk.state, "op-env-item"),
      "utf8",
    );
    assert.doesNotMatch(deskEnv, /^OP_BIOMETRIC_UNLOCK_ENABLED=/m);

    for (const bad of [null, "", "bogus"]) {
      const ctx = setup(t, { domain: bad });
      const r = await ctx.unlock();
      assert.equal(r.status, 2, `${bad}: ${r.err}`);
      assert.deepEqual(ctx.calls(), [], String(bad));
    }
  });

  test("ssh-route-launchd: no 1Password session outlives unlock", async (t) => {
    const secret = "s3cr3t-session-value";
    for (const [name, env, ok] of [
      ["success", {}, true],
      ["a failed key load", { FAKE_ADD_FAIL: "1" }, false],
      ["^C while the key is read", { FAKE_OP_READ_INT: "1" }, false],
      ["a hangup while the key is read", { FAKE_OP_READ_HUP: "1" }, false],
    ]) {
      const ctx = setup(t);
      // The real keys wrapper, with a gh-auth directory that holds no keys-gh.sh.
      const bin = path.join(ctx.root, "keysbin");
      fs.mkdirSync(bin);
      fs.copyFileSync(
        path.join(shareSrc, "../bin/executable_keys"),
        path.join(bin, "keys"),
      );
      fs.chmodSync(path.join(bin, "keys"), 0o755);
      const ghDir = path.join(ctx.home, ".local/share/gh-auth");
      fs.rmSync(ghDir);
      fs.mkdirSync(path.join(ghDir, "lib"), { recursive: true });
      fs.copyFileSync(
        path.join(shareSrc, "gh-auth/lib/flock.pl"),
        path.join(ghDir, "lib/flock.pl"),
      );
      const tmp = path.join(ctx.root, "t");
      fs.mkdirSync(tmp);
      const r = await ctx.keys(
        "unlock",
        [],
        { ...env, FAKE_OP_SIGNIN: "1", TMPDIR: tmp, XDG_RUNTIME_DIR: ctx.xdg },
        { entry: path.join(bin, "keys") },
      );
      // keys also runs a gh stage that is absent here, so its status says
      // nothing; the agent shows what the ssh stage did.
      assert.deepEqual(
        ctx.heldIds(),
        ok ? [ctx.key.id] : [],
        `${name}: ${r.err}${r.out}`,
      );
      const leaked = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(file);
          else if (entry.isFile() && file !== path.join(ctx.state, "calls")) {
            const text = fs.readFileSync(file, "utf8");
            if (text.includes(secret) && !file.startsWith(ctx.state))
              leaked.push(file);
          }
        }
      };
      for (const dir of [ctx.home, tmp, ctx.xdg]) walk(dir);
      assert.deepEqual(leaked, [], name);
      assert.ok(!r.out.includes(secret) && !r.err.includes(secret), name);
      for (const file of ["ssh-add.env", "ssh-keygen.env", "launchctl-env"]) {
        const f = path.join(ctx.state, file);
        // Without a record the check below would pass on nothing.
        assert.ok(
          fs.existsSync(f) ||
            (!ok && file === "ssh-keygen.env") ||
            file === "launchctl-env",
          `${name}: ${file} was not recorded`,
        );
        if (fs.existsSync(f))
          assert.ok(
            !fs.readFileSync(f, "utf8").includes(secret),
            `${name} ${file}`,
          );
      }
      assert.deepEqual(
        fs.readdirSync(tmp),
        [],
        `${name}: the handoff directory is removed`,
      );
    }
  });
});
