// Runs ~/.local/bin/keys (`bash <source>`; the source has no exec bit) as a
// process, against fake keys-gh.sh / keys-ssh.sh under a fake HOME. Each fake
// logs its name, arguments and whether stdin is a terminal, and exits with a
// code taken from FAKE_GH_EXIT / FAKE_SSH_EXIT. HOME is isolated.
import { terminal } from "./terminal-fixture.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const entry = path.join(repo, "home/dot_local/bin/executable_keys");
const scriptBin = spawnSync("sh", ["-c", "command -v script"], {
  encoding: "utf8",
}).stdout.trim();
const concurrency = { concurrency: true };

const fake = (name) => `#!/bin/bash
if [ -t 0 ]; then tty=tty; else tty=notty; fi
printf '%s %s [%s]\\n' ${name} "$*" "$tty" >> "$FAKE_STATE/calls"
s=\${KEYS_OP_SESSION_FILE:-none}
if [ "$s" != none ] && [ -d "\${s%/*}" ]; then sd=dir; else sd=nodir; fi
c=\${KEYS_OP_CHOICE_FILE:-none}
if [ "$c" != none ] && [ -d "\${c%/*}" ]; then cd_=dir; else cd_=nodir; fi
printf '%s %s %s %s %s\\n' ${name} "$s" "$sd" "$c" "$cd_" >> "$FAKE_STATE/handoff"
exit "\${FAKE_${name.toUpperCase()}_EXIT:-0}"
`;
const GH_REL = ".local/share/gh-auth/keys-gh.sh";
const SSH_REL = ".local/share/ssh-route/keys-ssh.sh";
const NO_SSH_NOTE = "ssh-route is not set up on this host";
const SKIPPED = "ssh skipped (not set up on this host)";

function fixture(t, { gh = true, ssh = true } = {}) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "keys-test-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  const state = path.join(root, "state");
  const home = path.join(root, "home");
  for (const dir of [bin, state, home]) fs.mkdirSync(dir);
  for (const [on, rel, name] of [
    [gh, GH_REL, "gh"],
    [ssh, SSH_REL, "ssh"],
  ]) {
    if (!on) continue;
    const file = path.join(home, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, fake(name)); // no exec bit, like the deployed file
  }
  // Decoys: the retired entries and a same-named script on PATH must never run.
  for (const name of ["ghk", "sshk", "keys-gh.sh", "keys-ssh.sh"]) {
    fs.writeFileSync(
      path.join(bin, name),
      `#!/bin/bash\necho decoy-${name} >> "$FAKE_STATE/calls"\n`,
      { mode: 0o755 },
    );
  }
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: home,
    FAKE_STATE: state,
  };
  const calls = () => {
    try {
      return fs.readFileSync(path.join(state, "calls"), "utf8");
    } catch {
      return "";
    }
  };
  const callList = () => calls().trimEnd().split("\n").filter(Boolean);
  const run = (args, extra = {}) => {
    const r = spawnSync("bash", [entry, ...args], {
      encoding: "utf8",
      env: { ...env, ...extra },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ...r, lines: r.stderr.trimEnd().split("\n") };
  };
  return { env, calls, callList, run, home, state };
}

const lastLine = (r) => r.lines[r.lines.length - 1];

describe("keys gh / keys ssh dispatch", concurrency, () => {
  test("keys gh passes its arguments through", (t) => {
    const f = fixture(t);
    const r = f.run(["gh", "unlock", "mine", "--manual"], {
      FAKE_GH_EXIT: "7",
    });
    assert.equal(r.status, 7);
    assert.deepEqual(f.callList(), ["gh unlock mine --manual [notty]"]);
  });

  test("keys gh --help reaches the body, not the keys usage", (t) => {
    const f = fixture(t);
    const r = f.run(["gh", "--help"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.callList(), ["gh --help [notty]"]);
    assert.equal(r.stdout, "");
  });

  test("keys ssh passes its arguments through", (t) => {
    const f = fixture(t);
    f.run(["ssh", "wait", "--timeout", "5"]);
    assert.deepEqual(f.callList(), ["ssh wait --timeout 5 [notty]"]);
  });

  for (const args of [["unlock"], ["--help"]]) {
    test(`keys ssh ${args[0]} without keys-ssh.sh exits 2 and runs nothing`, (t) => {
      const f = fixture(t, { ssh: false });
      const r = f.run(["ssh", ...args]);
      assert.equal(r.status, 2);
      assert.match(r.stderr, new RegExp(NO_SSH_NOTE));
      assert.equal(f.calls(), "");
    });
  }

  test("a directory at the keys-ssh.sh path counts as missing (-f)", (t) => {
    const f = fixture(t, { ssh: false });
    fs.mkdirSync(path.join(f.home, SSH_REL), { recursive: true });
    const r = f.run(["ssh", "unlock"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, new RegExp(NO_SSH_NOTE));
    const u = f.run(["unlock"]);
    assert.equal(lastLine(u), `keys: ${SKIPPED}; gh ok`);
  });

  test("keys gh without keys-gh.sh exits 2", (t) => {
    const f = fixture(t, { gh: false });
    const r = f.run(["gh", "unlock", "mine"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /keys gh: gh-auth is not set up on this host/);
    assert.equal(f.calls(), "");
  });

  test("PATH decoys are never run", (t) => {
    const f = fixture(t);
    const r = f.run(["gh", "status"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.callList(), ["gh status [notty]"]);
    f.run(["unlock"]);
    f.run(["lock"]);
    f.run(["status"]);
    assert.ok(!f.calls().includes("decoy"), f.calls());
  });

  test("HOME unset fails and runs nothing", (t) => {
    const f = fixture(t);
    const env = { ...f.env };
    delete env.HOME;
    const r = spawnSync("bash", [entry, "gh", "status"], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /HOME is not set/);
    assert.equal(f.calls(), "");
  });
});

describe("keys unlock runs ssh then gh", concurrency, () => {
  test("both succeed", (t) => {
    const f = fixture(t);
    const r = f.run(["unlock"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.callList(), ["ssh unlock [notty]", "gh unlock [notty]"]);
    assert.equal(lastLine(r), "keys: ssh ok; gh ok");
  });

  test("--lifetime goes to ssh only", (t) => {
    const f = fixture(t);
    const r = f.run(["unlock", "--lifetime", "600"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.callList(), [
      "ssh unlock --lifetime 600 [notty]",
      "gh unlock [notty]",
    ]);
  });

  test("repeated --lifetime passes through verbatim", (t) => {
    const f = fixture(t);
    f.run(["unlock", "--lifetime", "5", "--lifetime", "7"]);
    assert.equal(
      f.callList()[0],
      "ssh unlock --lifetime 5 --lifetime 7 [notty]",
    );
  });

  test("a bare trailing --lifetime is a usage error, nothing runs", (t) => {
    for (const opts of [{}, { ssh: false }]) {
      const f = fixture(t, opts);
      const r = f.run(["unlock", "--lifetime"]);
      assert.equal(r.status, 64);
      assert.match(r.stderr, /Usage: keys/);
      assert.equal(f.calls(), "");
    }
  });
});

describe("keys unlock exit codes", concurrency, () => {
  const cases = [
    [4, 0, 4, "keys: ssh exit 4; gh ok"],
    [0, 3, 3, "keys: ssh ok; gh exit 3"],
    [4, 3, 4, "keys: ssh exit 4; gh exit 3"],
    [5, 5, 5, "keys: ssh exit 5; gh exit 5"],
  ];
  for (const [ssh, gh, code, summary] of cases) {
    test(`ssh ${ssh}, gh ${gh} -> ${code}`, (t) => {
      const f = fixture(t);
      const r = f.run(["unlock"], {
        FAKE_SSH_EXIT: String(ssh),
        FAKE_GH_EXIT: String(gh),
      });
      assert.equal(r.status, code);
      assert.equal(lastLine(r), summary);
      assert.equal(f.callList().length, 2);
    });
  }

  for (const rc of [64, 130, 143]) {
    test(`ssh ${rc} stops before gh, without a summary`, (t) => {
      const f = fixture(t);
      const r = f.run(["unlock"], { FAKE_SSH_EXIT: String(rc) });
      assert.equal(r.status, rc);
      assert.deepEqual(f.callList(), ["ssh unlock [notty]"]);
      assert.ok(
        !r.lines.some((line) => line.startsWith("keys: ssh")),
        r.stderr,
      );
    });
  }

  test("without keys-ssh.sh the ssh stage is skipped", (t) => {
    const f = fixture(t, { ssh: false });
    const ok = f.run(["unlock"]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(lastLine(ok), `keys: ${SKIPPED}; gh ok`);
    const f2 = fixture(t, { ssh: false });
    const bad = f2.run(["unlock"], { FAKE_GH_EXIT: "4" });
    assert.equal(bad.status, 4);
    assert.equal(lastLine(bad), `keys: ${SKIPPED}; gh exit 4`);
    assert.deepEqual(f2.callList(), ["gh unlock [notty]"]);
  });

  test("without keys-ssh.sh --lifetime is ignored with a note", (t) => {
    const f = fixture(t, { ssh: false });
    const r = f.run(["unlock", "--lifetime", "0"]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(
      r.stderr,
      /keys: --lifetime applies to ssh only; ignored on this host/,
    );
    assert.deepEqual(f.callList(), ["gh unlock [notty]"]);
  });

  test("without keys-gh.sh the gh stage fails with 2", (t) => {
    const f = fixture(t, { gh: false });
    const r = f.run(["unlock"]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /gh-auth is not set up on this host/);
    assert.equal(lastLine(r), "keys: ssh ok; gh exit 2");
    assert.deepEqual(f.callList(), ["ssh unlock [notty]"]);
  });
});

describe(
  "keys unlock hands one 1Password signin and CLI choice to both stages",
  concurrency,
  () => {
    const handoff = (f) =>
      fs
        .readFileSync(path.join(f.state, "handoff"), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => line.split(" "));

    test("both stages get the same session and choice files in a private directory, removed at the end", (t) => {
      const f = fixture(t);
      const run = path.join(f.home, "run");
      fs.mkdirSync(run, { mode: 0o700 });
      const r = f.run(["unlock"], { XDG_RUNTIME_DIR: run, FAKE_SSH_EXIT: "4" });
      assert.equal(r.status, 4, r.stderr);
      const [ssh, gh] = handoff(f);
      assert.equal(ssh[0], "ssh");
      assert.equal(gh[0], "gh");
      assert.equal(ssh[1], gh[1]);
      assert.ok(ssh[1].startsWith(`${run}/keys-op.`), ssh[1]);
      assert.ok(ssh[1].endsWith("/session"), ssh[1]);
      assert.equal(ssh[2], "dir");
      assert.equal(ssh[3], gh[3]);
      assert.equal(path.dirname(ssh[3]), path.dirname(ssh[1]));
      assert.ok(ssh[3].endsWith("/choice"), ssh[3]);
      assert.equal(ssh[4], "dir");
      assert.deepEqual(fs.readdirSync(run), []);
    });

    test("files already named by the caller are passed on and left alone", (t) => {
      const f = fixture(t);
      const run = path.join(f.home, "run");
      const given = path.join(f.home, "given");
      fs.mkdirSync(run, { mode: 0o700 });
      fs.mkdirSync(given);
      const r = f.run(["unlock"], {
        XDG_RUNTIME_DIR: run,
        KEYS_OP_SESSION_FILE: `${given}/session`,
        KEYS_OP_CHOICE_FILE: `${given}/choice`,
      });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(
        handoff(f).map((h) => [h[1], h[3]]),
        [
          [`${given}/session`, `${given}/choice`],
          [`${given}/session`, `${given}/choice`],
        ],
      );
      assert.ok(fs.existsSync(given));
      assert.deepEqual(fs.readdirSync(run), []);
    });

    test("when only one handoff file is pre-set, the other is created and cleaned up", (t) => {
      const f1 = fixture(t);
      const run1 = path.join(f1.home, "run");
      const given1 = path.join(f1.home, "given");
      fs.mkdirSync(run1, { mode: 0o700 });
      fs.mkdirSync(given1);
      const r1 = f1.run(["unlock"], {
        XDG_RUNTIME_DIR: run1,
        KEYS_OP_SESSION_FILE: `${given1}/session`,
      });
      assert.equal(r1.status, 0, r1.stderr);
      const [ssh1, gh1] = handoff(f1);
      assert.equal(ssh1[1], `${given1}/session`);
      assert.equal(gh1[1], `${given1}/session`);
      assert.equal(ssh1[3], gh1[3]);
      assert.ok(ssh1[3].startsWith(`${run1}/keys-op.`), ssh1[3]);
      assert.ok(ssh1[3].endsWith("/choice"), ssh1[3]);
      assert.equal(ssh1[4], "dir");
      assert.ok(fs.existsSync(given1));
      assert.deepEqual(fs.readdirSync(run1), []);

      const f2 = fixture(t);
      const run2 = path.join(f2.home, "run");
      const given2 = path.join(f2.home, "given");
      fs.mkdirSync(run2, { mode: 0o700 });
      fs.mkdirSync(given2);
      const r2 = f2.run(["unlock"], {
        XDG_RUNTIME_DIR: run2,
        KEYS_OP_CHOICE_FILE: `${given2}/choice`,
      });
      assert.equal(r2.status, 0, r2.stderr);
      const [ssh2, gh2] = handoff(f2);
      assert.equal(ssh2[1], gh2[1]);
      assert.ok(ssh2[1].startsWith(`${run2}/keys-op.`), ssh2[1]);
      assert.ok(ssh2[1].endsWith("/session"), ssh2[1]);
      assert.equal(ssh2[2], "dir");
      assert.equal(ssh2[3], `${given2}/choice`);
      assert.equal(gh2[3], `${given2}/choice`);
      assert.ok(fs.existsSync(given2));
      assert.deepEqual(fs.readdirSync(run2), []);
    });

    for (const sub of ["lock", "status"]) {
      test(`${sub} makes no handoff`, (t) => {
        const f = fixture(t);
        f.run([sub]);
        assert.deepEqual(
          handoff(f).map((h) => [h[1], h[3]]),
          [
            ["none", "none"],
            ["none", "none"],
          ],
        );
      });
    }
  },
);

describe("keys lock and keys status", concurrency, () => {
  test("lock runs both and exits with the first failure", (t) => {
    const f = fixture(t);
    const r = f.run(["lock"], { FAKE_SSH_EXIT: "4" });
    assert.equal(r.status, 4);
    assert.deepEqual(f.callList(), ["ssh lock [notty]", "gh lock [notty]"]);
    assert.equal(lastLine(r), "keys: ssh exit 4; gh ok");
  });

  test("lock still runs gh after ssh 130", (t) => {
    const f = fixture(t);
    const r = f.run(["lock"], { FAKE_SSH_EXIT: "130" });
    assert.equal(r.status, 130);
    assert.equal(f.callList().length, 2);
  });

  test("lock without keys-ssh.sh skips ssh", (t) => {
    const f = fixture(t, { ssh: false });
    const r = f.run(["lock"]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.callList(), ["gh lock [notty]"]);
    assert.equal(lastLine(r), `keys: ${SKIPPED}; gh ok`);
  });

  test("status runs both and always exits 0", (t) => {
    const f = fixture(t);
    const r = f.run(["status"], { FAKE_SSH_EXIT: "3", FAKE_GH_EXIT: "5" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.callList(), ["ssh status [notty]", "gh status [notty]"]);
  });

  test("status without keys-ssh.sh calls gh only", (t) => {
    const f = fixture(t, { ssh: false });
    const r = f.run(["status"], { FAKE_GH_EXIT: "5" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.callList(), ["gh status [notty]"]);
  });
});

describe("keys argument handling", concurrency, () => {
  for (const args of [
    [],
    ["foo"],
    ["lock", "extra"],
    ["status", "extra"],
    ["unlock", "extra"],
    ["unlock", "--lifetime", "5", "extra"],
  ]) {
    test(`keys ${args.join(" ")} is a usage error`, (t) => {
      const f = fixture(t);
      const r = f.run(args);
      assert.equal(r.status, 64);
      assert.match(r.stderr, /^keys: /);
      assert.match(r.stderr, /Usage: keys/);
      assert.equal(f.calls(), "");
    });
  }

  for (const args of [
    ["--help"],
    ["-h"],
    ["unlock", "--help"],
    ["lock", "--help"],
    ["status", "--help"],
    ["unlock", "--lifetime", "5", "--help"],
  ]) {
    test(`keys ${args.join(" ")} prints usage`, (t) => {
      const f = fixture(t);
      const r = f.run(args);
      assert.equal(r.status, 0, r.stderr);
      for (const word of ["gh", "ssh", "unlock", "lock", "status"]) {
        assert.match(r.stdout, new RegExp(`\\b${word}\\b`));
      }
      assert.equal(f.calls(), "");
    });
  }
});

test(
  "keys leaves the terminal to the bodies",
  { skip: !scriptBin && "needs script" },
  (t) => {
    const f = fixture(t);
    const q = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
    const [cmd, args] = terminal(
      `bash ${q(entry)} unlock </dev/tty >/dev/null 2>&1`,
      scriptBin,
    );
    // script wants its own stdin open; the child sees the pty as stdin.
    const r = spawnSync(cmd, args, {
      encoding: "utf8",
      env: f.env,
      input: "",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(f.callList(), ["ssh unlock [tty]", "gh unlock [tty]"]);
  },
);
