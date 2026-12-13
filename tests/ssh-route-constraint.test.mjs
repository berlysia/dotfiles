// keys ssh unlock on a Mac: the key goes into the agent with a destination
// constraint (-H, -h github.com), and a signing probe proves the constraint
// holds before the key is left there. The harness (real OpenSSH behind
// wrappers, a fake op) is in tests/lib/ssh-route-unlock-fixture.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { shareSrc } from "./lib/ssh-route-seam.mjs";
import { AGENT_REFUSED, opts, setup } from "./lib/ssh-route-unlock-fixture.mjs";

describe("ssh-route-constraint", opts, () => {
  test("ssh-route-constraint: a constrained load passes -H and -h and survives the probe", async (t) => {
    const ctx = setup(t);
    const r = await ctx.unlock();
    assert.equal(r.status, 0, r.err + r.out);
    const loads = ctx.loads();
    assert.equal(loads.length, 1, loads.join("\n"));
    const m = /^-q -t 27000 -H (\S+) -h github\.com -$/.exec(loads[0]);
    assert.ok(m, loads[0]);
    assert.equal(
      fs.realpathSync(m[1]),
      fs.realpathSync(path.join(ctx.share, "github_known_hosts")),
    );
    assert.deepEqual(ctx.heldIds(), [ctx.key.id]);
    assert.deepEqual(ctx.probeFiles(), []);
    assert.ok(ctx.log("ssh-keygen.log").some((l) => l.startsWith("-Y sign")));
    // The real agent does refuse to sign with the loaded key.
    const probe = path.join(ctx.root, "probe.pub");
    fs.copyFileSync(`${ctx.key.file}.pub`, probe);
    const sign = spawnSync(
      "/usr/bin/ssh-keygen",
      ["-Y", "sign", "-n", "check", "-f", probe],
      { env: { SSH_AUTH_SOCK: ctx.fixedSock }, input: "x\n", encoding: "utf8" },
    );
    assert.notEqual(sign.status, 0);
    assert.ok(sign.stderr.includes(AGENT_REFUSED), sign.stderr);
  });

  test("ssh-route-constraint: a failed constrained load clears the agent and never retries plain", async (t) => {
    const ctx = setup(t);
    const r = await ctx.unlock([], { FAKE_ADD_FAIL: "1" });
    assert.equal(r.status, 4, r.err);
    assert.equal(ctx.loads().length, 1);
    assert.deepEqual(ctx.heldIds(), []);
  });

  describe("a key that can sign, or an unclear probe, is removed", () => {
    for (const [name, env, code] of [
      ["the wrapper drops -H and -h", { FAKE_ADD_DROP: "1" }, 4],
      [
        "the probe fails with another message",
        { FAKE_KEYGEN_MODE: "other" },
        4,
      ],
      ["the key vanishes before the probe", { FAKE_KEYGEN_MODE: "vanish" }, 4],
      ["SIGINT arrives during the probe", { FAKE_KEYGEN_MODE: "sigint" }, 130],
      ["SIGHUP arrives during the probe", { FAKE_KEYGEN_MODE: "sighup" }, 129],
    ]) {
      test(name, async (t) => {
        const ctx = setup(t);
        const r = await ctx.unlock([], env);
        assert.equal(r.status, code, r.err);
        assert.deepEqual(ctx.heldIds(), []);
        assert.deepEqual(ctx.probeFiles(), []);
      });
    }
  });

  test("ssh-route-hostkeys: any other line stops unlock before op runs", async (t) => {
    const good = fs.readFileSync(
      path.join(shareSrc, "ssh-route/github_known_hosts"),
      "utf8",
    );
    const [first, ...rest] = good.trimEnd().split("\n");
    const variants = {
      comment: `# note\n${good}`,
      "cert-authority": `@cert-authority github.com ssh-ed25519 AAAA\n${good}`,
      "two hosts": `${first.replace("github.com", "github.com,gitlab.example")}\n${rest.join("\n")}\n`,
      wildcard: `${first.replace("github.com", "*.github.com")}\n${rest.join("\n")}\n`,
      hashed: `${first.replace("github.com", "|1|salt|hash")}\n${rest.join("\n")}\n`,
      unreadable: null,
    };
    for (const [name, text] of Object.entries(variants)) {
      const ctx = setup(t, { ownShare: true });
      const file = path.join(ctx.share, "github_known_hosts");
      if (text === null) fs.rmSync(file);
      else fs.writeFileSync(file, text);
      const r = await ctx.unlock();
      assert.equal(r.status, 2, `${name}: ${r.err}`);
      assert.deepEqual(ctx.log("calls"), [], name);
      assert.deepEqual(ctx.loads(), [], name);
      assert.match(r.err, /ssh-route\.md/, name);
    }
  });

  test("ssh-route-constraint: --lifetime reaches -t on the Mac path", async (t) => {
    for (const [minutes, seconds] of [
      ["5", "300"],
      ["1440", "86400"],
    ]) {
      const ctx = setup(t);
      const r = await ctx.unlock(["--lifetime", minutes]);
      assert.equal(r.status, 0, r.err);
      assert.match(ctx.loads()[0], new RegExp(`^-q -t ${seconds} `));
    }
    for (const bad of ["0", "1441", "a"]) {
      const ctx = setup(t);
      const r = await ctx.unlock(["--lifetime", bad]);
      assert.equal(r.status, 64, r.err);
      assert.deepEqual(ctx.log("calls"), []);
    }
  });

  test("ssh-route-constraint: Linux keeps the plain load", async (t) => {
    const ctx = setup(t, { os: "linux" });
    const r = await ctx.unlock();
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(ctx.loads(), ["-q -t 27000 -"]);
    assert.ok(!ctx.log("ssh-keygen.log").some((l) => l.startsWith("-Y")));
    assert.deepEqual(ctx.heldIds(), [ctx.key.id]);
  });
});

// The wording is the only proof of the constraint, so a change of it has to
// reach the document people read when unlock stops.
test("ssh-route-constraint: the refusal wording is documented", () => {
  const source = fs.readFileSync(
    path.join(shareSrc, "ssh-route/sshk.ts"),
    "utf8",
  );
  const wording = /AGENT_REFUSED = "([^"]+)"/.exec(source)?.[1];
  assert.equal(wording, AGENT_REFUSED);
  const doc = fs.readFileSync(
    path.join(import.meta.dirname, "../docs/ssh-route.md"),
    "utf8",
  );
  assert.ok(doc.includes(`\`${wording}\``), wording);
});
