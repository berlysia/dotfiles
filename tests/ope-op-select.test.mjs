// Drives ope/opr/opl/opri from functions.sh under sh, bash and zsh with fake
// `op`, `op.exe`, `script` and `uname` on PATH. The fakes log every call to
// $LOG; HOME is isolated. OPE_OP picks which 1Password CLI the functions use.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const funcs = path.join(repo, "home/dot_shell_common/functions.sh");

const hasZsh = spawnSync("sh", ["-c", "command -v zsh"]).status === 0;
const SHELLS = [
  ["sh", ["-c"]],
  ["bash", ["--noprofile", "--norc", "-c"]],
  ...(hasZsh ? [["zsh", ["-f", "-c"]]] : []),
];

const FAKE_OP = `#!/bin/sh
echo "op $*" >> "$LOG"
case "$1" in
  whoami) exit "\${FAKE_OP_WHOAMI:-0}" ;;
  signin) exit 0 ;;
  inject) in=$(cat); echo "op-stdin: $in" >> "$LOG"; printf '%s\\n' "$in" ;;
  run)
    shift
    while [ "$1" != "--" ]; do
      case "$1" in
        --env-file=*)
          f=\${1#--env-file=}
          while IFS= read -r l || [ -n "$l" ]; do
            [ -n "$l" ] && export "$l"
          done < "$f" ;;
      esac
      shift
    done
    shift
    exec "$@" ;;
esac
`;

const FAKE_EXE = `#!/bin/sh
echo "op.exe $*" >> "$LOG"
case "$1" in
  --version) exit "\${FAKE_EXE_VERSION:-0}" ;;
  inject)
    n=$(grep -c '^op.exe inject' "$LOG")
    in=$(cat)
    [ "\${FAKE_EXE_FAIL_ON:-0}" = "$n" ] && exit 1
    if [ -n "\${FAKE_EXE_CRLF:-}" ]; then
      printf '%s\\n' "$in" | awk '{printf "%s\\r\\n", $0}'
    else
      printf '%s\\n' "$in"
    fi ;;
  *) exit 99 ;;
esac
`;

const FAKE_SCRIPT = `#!/bin/sh
echo "script $*" >> "$LOG"
echo "script-A=\${A-unset}" >> "$LOG"
`;

function setup(files = { ".env": "A=1\n" }) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "ope-op-select-")),
  );
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const proj = path.join(root, "proj");
  for (const d of [home, bin, proj]) fs.mkdirSync(d);
  const fakes = {
    op: FAKE_OP,
    "op.exe": FAKE_EXE,
    script: FAKE_SCRIPT,
    uname: "#!/bin/sh\necho Linux\n",
  };
  for (const [name, body] of Object.entries(fakes)) {
    fs.writeFileSync(path.join(bin, name), body, { mode: 0o755 });
  }
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(proj, name), body);
  }
  const log = path.join(root, "log");
  fs.writeFileSync(log, "");
  const env = (extra) => ({
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    SHELL: "/bin/sh",
    LOG: log,
    FUNCS: funcs,
    REC: path.join(root, "rec"),
    MARK: path.join(root, "mark"),
    RAN: path.join(root, "ran"),
    ...extra,
  });
  return {
    root,
    proj,
    env,
    log: () => fs.readFileSync(log, "utf8"),
    rec: () => {
      try {
        return fs.readFileSync(path.join(root, "rec"), "utf8");
      } catch {
        return null;
      }
    },
    exists: (name) => fs.existsSync(path.join(root, name)),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

// Runs `script` after sourcing functions.sh, in every available shell, in
// parallel. `check` receives the result and the shell name.
async function inEveryShell(files, extraEnv, script, check) {
  await Promise.all(
    SHELLS.map(async ([shell, args]) => {
      const s = setup(files);
      try {
        const res = await new Promise((resolve) => {
          const child = spawn(shell, [...args, `. "$FUNCS"\n${script}`], {
            cwd: s.proj,
            env: s.env(extraEnv),
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d) => (stdout += d));
          child.stderr.on("data", (d) => (stderr += d));
          child.on("close", (status) => resolve({ status, stdout, stderr }));
        });
        await check({ ...res, s, shell });
      } finally {
        s.cleanup();
      }
    }),
  );
}

describe("OPE_OP selection", { concurrency: true }, () => {
  // Characterization of the unmodified behaviour: the exact calls the fake op
  // receives. These hold for OPE_OP unset, empty and "op".
  for (const [label, extra] of [
    ["unset", {}],
    ["empty", { OPE_OP: "" }],
    ["op", { OPE_OP: "op" }],
  ]) {
    test(`op unchanged (${label}): signin when not signed in`, async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        { ...extra, FAKE_OP_WHOAMI: "1" },
        "opr printenv A",
        ({ s, shell, stdout, status }) => {
          assert.equal(status, 0, shell);
          assert.equal(stdout, "1\n", shell);
          assert.equal(
            s.log(),
            `op whoami\nop signin\nop run --env-file=${s.proj}/.env -- printenv A\n`,
            shell,
          );
        },
      );
    });

    test(`op unchanged (${label}): one env file`, async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        extra,
        "opr printenv A",
        ({ s, shell, stdout }) => {
          assert.equal(stdout, "1\n", shell);
          assert.equal(
            s.log(),
            `op whoami\nop run --env-file=${s.proj}/.env -- printenv A\n`,
            shell,
          );
        },
      );
    });

    test(`op unchanged (${label}): two env files`, async () => {
      await inEveryShell(
        { ".env": "A=1\n", ".env.local": "A=2\n" },
        extra,
        "opr printenv A",
        ({ s, shell, stdout }) => {
          assert.equal(stdout, "2\n", shell);
          assert.equal(
            s.log(),
            `op whoami\nop run --env-file=${s.proj}/.env --env-file=${s.proj}/.env.local -- printenv A\n`,
            shell,
          );
        },
      );
    });

    test(`op unchanged (${label}): load path`, async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        extra,
        "opl",
        ({ s, shell, status }) => {
          assert.equal(status, 0, shell);
          assert.equal(s.log(), "op whoami\nop inject\nop-stdin: A=1\n", shell);
        },
      );
    });

    test(`op unchanged (${label}): -i path`, async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        extra,
        "opri printenv A",
        ({ s, shell }) => {
          const cmd = 'script -q /dev/null -c /bin/sh -i -c "printenv A"';
          assert.equal(
            s.log(),
            `op whoami\nop run --env-file=${s.proj}/.env -- ${cmd}\n${cmd}\nscript-A=1\n`,
            shell,
          );
        },
      );
    });
  }

  test("invalid OPE_OP: every path returns 2 and calls nothing", async () => {
    for (const script of ["opr printenv A", "opl", "opri printenv A"]) {
      await inEveryShell(
        { ".env": "A=1\n" },
        { OPE_OP: "OP" },
        `${script}; echo "rc=$?"`,
        ({ s, shell, stdout, stderr }) => {
          assert.match(stdout, /rc=2\n$/, `${shell} ${script}`);
          assert.match(stderr, /must be "op" or "op.exe"/, shell);
          assert.equal(s.log(), "", `${shell} ${script}`);
        },
      );
    }
  });

  test("op.exe: --version failing returns 2 without falling back to op", async () => {
    await inEveryShell(
      { ".env": "A=1\n" },
      { OPE_OP: "op.exe", FAKE_EXE_VERSION: "1" },
      'opr printenv A; echo "rc=$?"',
      ({ s, shell, stdout, stderr }) => {
        assert.match(stdout, /rc=2\n$/, shell);
        assert.match(stderr, /cannot run here/, shell);
        assert.equal(s.log(), "op.exe --version\n", shell);
      },
    );
  });
});

describe("OPE_OP=op.exe", { concurrency: true }, () => {
  const exe = { OPE_OP: "op.exe" };

  test("two env files: later file wins, inject called once per file in order", async () => {
    await inEveryShell(
      { ".env": "A=1\nB=1\n", ".env.local": "A=2\n" },
      exe,
      "opr sh -c 'echo $A$B'",
      ({ s, shell, stdout, stderr, status }) => {
        assert.equal(status, 0, shell);
        assert.equal(stdout, "21\n", shell);
        assert.match(stderr, /not masked/, shell);
        assert.equal(
          s.log(),
          "op.exe --version\nop.exe inject\nop.exe inject\n",
          shell,
        );
      },
    );
  });

  test("CR is stripped, one warning line, only --version and inject are called", async () => {
    await inEveryShell(
      { ".env": "A=secret\n" },
      { ...exe, FAKE_EXE_CRLF: "1" },
      "opr printenv A",
      ({ s, shell, stdout, stderr }) => {
        assert.equal(stdout, "secret\n", shell);
        assert.equal(
          stderr.split("\n").filter((l) => l.includes("not masked")).length,
          1,
          shell,
        );
        assert.equal(
          s.log(),
          "op.exe --version\nop.exe inject\n",
          `${shell}: no op, no whoami/signin/run`,
        );
      },
    );
  });

  test("the value is not evaluated by the shell", async () => {
    await inEveryShell(
      { ".env": "A=a b$HOME;echo x\n" },
      exe,
      "opr printenv A",
      ({ shell, stdout }) => {
        assert.equal(stdout, "a b$HOME;echo x\n", shell);
      },
    );
  });

  test("the calling shell's environment is not changed", async () => {
    await inEveryShell(
      { ".env": "A=secret\n" },
      exe,
      "opr sh -c 'echo $A'; echo \"after=${A-unset}\"",
      ({ shell, stdout }) => {
        assert.equal(stdout, "secret\nafter=unset\n", shell);
      },
    );
  });

  test("a failing inject (first or second file) returns non-zero and starts nothing", async () => {
    for (const failOn of ["1", "2"]) {
      await inEveryShell(
        { ".env": "A=1\n", ".env.local": "A=2\n" },
        { ...exe, FAKE_EXE_FAIL_ON: failOn },
        'opr sh -c \'echo ran >> "$RAN"\'; echo "rc=$?"',
        ({ s, shell, stdout }) => {
          assert.match(stdout, /rc=1\n$/, `${shell} fail on ${failOn}`);
          assert.equal(s.exists("ran"), false, shell);
        },
      );
    }
  });

  test("-i runs script from the same subshell with the value and warns", async () => {
    await inEveryShell(
      { ".env": "A=secret\n" },
      exe,
      "opri printenv A",
      ({ s, shell, stderr }) => {
        assert.match(stderr, /not masked/, shell);
        assert.equal(
          s.log(),
          "op.exe --version\nop.exe inject\n" +
            'script -q /dev/null -c /bin/sh -i -c "printenv A"\nscript-A=secret\n',
          shell,
        );
      },
    );
  });

  test("a multi-line value is rejected without echoing its content", async () => {
    await inEveryShell(
      { ".env": "A=line1\nline2-secret\n" },
      exe,
      'opr sh -c \'echo ran >> "$RAN"\'; echo "rc=$?"',
      ({ s, shell, stdout, stderr }) => {
        assert.match(stdout, /rc=2\n$/, shell);
        assert.equal(s.exists("ran"), false, shell);
        assert.ok(!stderr.includes("line2-secret"), shell);
        assert.ok(!stderr.includes("line1"), shell);
      },
    );
  });

  test("an invalid name is rejected without echoing its value", async () => {
    await inEveryShell(
      { ".env": "1BAD=topsecret\n" },
      exe,
      'opr sh -c \'echo ran >> "$RAN"\'; echo "rc=$?"',
      ({ s, shell, stdout, stderr }) => {
        assert.match(stdout, /rc=2\n$/, shell);
        assert.equal(s.exists("ran"), false, shell);
        assert.ok(!stderr.includes("topsecret"), shell);
      },
    );
  });

  test("blank lines and comments are skipped", async () => {
    await inEveryShell(
      { ".env": "# note\n\nA=1\n" },
      exe,
      "opr printenv A",
      ({ shell, stdout }) => {
        assert.equal(stdout, "1\n", shell);
      },
    );
  });

  test("load path strips CR before sourcing", async () => {
    await inEveryShell(
      { ".env": 'A=secret\nprintf \'%s\' "$A" > "$REC"\n' },
      { ...exe, FAKE_EXE_CRLF: "1" },
      "opl",
      ({ s, shell, status }) => {
        assert.equal(status, 0, shell);
        assert.equal(s.rec(), "secret", shell);
        assert.equal(s.log(), "op.exe --version\nop.exe inject\n", shell);
      },
    );
  });

  test("the value never appears in the process list while the command runs", async () => {
    // One shell is enough: the argv construction is the same in all of them.
    const s = setup({ ".env": "A=psvaluemarker\n" });
    try {
      const child = spawn("sh", ["-c", `. "$FUNCS"\nopr sleep 1`], {
        cwd: s.proj,
        env: s.env(exe),
        stdio: "ignore",
      });
      const done = new Promise((resolve) => child.on("close", resolve));
      let seenSleep = false;
      let leaked = false;
      for (let i = 0; i < 40 && !seenSleep; i++) {
        const ps = spawnSync("ps", ["-eo", "args="], { encoding: "utf8" });
        if (ps.stdout.includes("psvaluemarker")) leaked = true;
        seenSleep = /^sleep 1$/m.test(ps.stdout);
        if (!seenSleep) await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(seenSleep, "the command was observed running");
      assert.equal(leaked, false);
      await done;
    } finally {
      s.cleanup();
    }
  });
});

// Load path: it sources the inject output, so the shell evaluates the values.
// That is the existing behaviour for `op`; op.exe must give the same result.
describe("load path: op and op.exe agree", { concurrency: true }, () => {
  const record = 'printf \'%s\' "$A" > "$REC"\n';
  const cases = [
    ["space and $HOME", `A=a b$HOME\n${record}`],
    ["command substitution", `A=$(touch "$MARK")\n${record}`],
    ["backtick", `A=\`touch "$MARK"\`\n${record}`],
  ];
  for (const [label, content] of cases) {
    test(`${label}`, async () => {
      const outcomes = {};
      await Promise.all(
        SHELLS.flatMap(([shell]) =>
          [
            ["op", {}],
            ["op.exe", { OPE_OP: "op.exe" }],
            ["op.exe-crlf", { OPE_OP: "op.exe", FAKE_EXE_CRLF: "1" }],
          ].map(async ([which, extra]) => {
            await inEveryShellOne(shell, { ".env": content }, extra, (r) => {
              outcomes[`${shell}/${which}`] = {
                rec: r.s.rec(),
                marker: r.s.exists("mark"),
              };
            });
          }),
        ),
      );
      for (const [shell] of SHELLS) {
        assert.deepEqual(
          outcomes[`${shell}/op.exe`],
          outcomes[`${shell}/op`],
          `${shell}: op.exe matches op`,
        );
        assert.deepEqual(
          outcomes[`${shell}/op.exe-crlf`],
          outcomes[`${shell}/op`],
          `${shell}: op.exe with CRLF output matches op`,
        );
      }
    });
  }
});

async function inEveryShellOne(shell, files, extraEnv, check) {
  const args = SHELLS.find(([n]) => n === shell)[1];
  const s = setup(files);
  try {
    await new Promise((resolve) => {
      const child = spawn(shell, [...args, `. "$FUNCS"\nopl`], {
        cwd: s.proj,
        env: s.env(extraEnv),
        stdio: "ignore",
      });
      child.on("close", resolve);
    });
    await check({ s });
  } finally {
    s.cleanup();
  }
}
