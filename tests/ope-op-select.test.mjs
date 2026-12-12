// Drives ope/opr/opl/opri from functions.sh under sh, bash and zsh with fake
// `op`, `op.exe`, `script`, `uname` and `herdr-client-ssh` on PATH. The fakes log every call to
// $LOG; HOME is isolated. OPE_OP picks which 1Password CLI the functions use.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const repo = path.join(import.meta.dirname, "..");
const shellCommon = path.join(repo, "home/dot_shell_common");
const funcs = path.join(shellCommon, "functions.sh");
// Every variable that marks an AI session for the automatic choice.
const AI_VARS = [
  "CLAUDECODE",
  "CODEX_SANDBOX",
  "GEMINI_CLI",
  "CURSOR_AGENT",
  "AI_AGENT",
  "ANTIGRAVITY_AGENT",
];

// Each case starts up to three shells; bound the total instead of running
// every case at once and starving the one-second timeout probe.
const processConcurrencyOptions = { concurrency: 2 };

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
[ -n "\${FAKE_EXE_INTEROP_LOG:-}" ] && printf '%s\n' "\${WSL_INTEROP:-}" >> "$FAKE_EXE_INTEROP_LOG"
case "$1" in
  --version)
    [ -n "\${FAKE_EXE_HANG:-}" ] && exec sleep 30
    exit "\${FAKE_EXE_VERSION:-0}" ;;
  inject)
    n=$(grep -c '^op.exe inject' "$LOG")
    in=$(cat)
    [ "\${FAKE_EXE_FAIL_ON:-0}" = "$n" ] && exit 1
    # Like the real inject, which resolves every reference in its input, a
    # reference-looking word fails even inside a comment.
    case "$in" in *broken-reference*) echo "invalid secret reference" >&2; exit 1 ;; esac
    if [ -n "\${FAKE_EXE_RECORD_MARKER:-}" ]; then
      first=\${in%%'
'*}
      printf '%s\\n' "\${first%A=fixture-reference}" >> "$MARK"
    fi
    if [ "\${FAKE_EXE_REPLACE+x}" = x ]; then
      # Preserve the input framing, replacing just the synthetic reference.
      remaining=$in
      in=
      while [ "\${remaining#*fixture-reference}" != "$remaining" ]; do
        in=$in\${remaining%%fixture-reference*}$FAKE_EXE_REPLACE
        remaining=\${remaining#*fixture-reference}
      done
      in=$in$remaining
    fi
    if [ -n "\${FAKE_EXE_CRLF:-}" ]; then
      printf '%s\\n' "$in" | awk '{printf "%s\\r\\n", $0}'
    else
      printf '%s\\n' "$in"
    fi ;;
  *) exit 99 ;;
esac
`;

// The line the automatic choice prints when it picks op while op.exe is on PATH.
const linuxNotice = (why) =>
  `ope: using the Linux op, chosen automatically (${why}); set OPE_OP=op.exe to use op.exe\n`;

const FAKE_SCRIPT = `#!/bin/sh
echo "script $*" >> "$LOG"
echo "script-A=\${A-unset}" >> "$LOG"
`;

function setup(files = { ".env": "A=1\n" }, { exe = true } = {}) {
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
    // Prints FAKE_HERDR_SSH as the attached Herdr client's SSH_CONNECTION,
    // or FAKE_HERDR_INTEROP for --interop.
    "herdr-client-ssh":
      '#!/bin/sh\necho "herdr-client-ssh" >> "$HERDR_LOG"\nif [ "${1:-}" = --interop ]; then\n  [ -n "${FAKE_HERDR_INTEROP:-}" ] || exit 1\n  printf \'%s\\n\' "$FAKE_HERDR_INTEROP"\n  exit 0\nfi\n[ "${FAKE_HERDR_STATUS:-0}" = 0 ] || exit "$FAKE_HERDR_STATUS"\nprintf \'%s\\n\' "${FAKE_HERDR_SSH:-}"\n',
  };
  if (!exe) delete fakes["op.exe"];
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
    // The automatic choice reads these; a case that needs one sets it in extra.
    SSH_CONNECTION: "",
    HERDR_ENV: "",
    HC_TERMINAL_SOCKET: "",
    HC_TERMINAL_ID: "",
    FAKE_HERDR_INTEROP: "",
    HERDR_LOG: path.join(root, "herdr-log"),
    ...Object.fromEntries(AI_VARS.map((v) => [v, ""])),
    SHELL_COMMON: shellCommon,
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
async function inEveryShell(files, extraEnv, script, check, opts) {
  await Promise.all(
    SHELLS.map(async ([shell, args]) => {
      const s = setup(files, opts);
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

describe("OPE_OP selection", processConcurrencyOptions, () => {
  // Characterization of the unmodified behaviour: the exact calls the fake op
  // receives. These hold for OPE_OP unset and empty (no op.exe on PATH, so the
  // automatic choice is op) and for an explicit "op" (op.exe present).
  for (const [label, extra, opts] of [
    ["unset", {}, { exe: false }],
    ["empty", { OPE_OP: "" }, { exe: false }],
    ["op", { OPE_OP: "op" }, {}],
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
        opts,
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
        opts,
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
        opts,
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
        opts,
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
        opts,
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

describe(
  "automatic choice (OPE_OP unset or empty)",
  processConcurrencyOptions,
  () => {
    const opOnly = (s) =>
      `op whoami\nop run --env-file=${s.proj}/.env -- printenv A\n`;
    const unsetAndEmpty = [
      ["unset", {}],
      ["empty", { OPE_OP: "" }],
    ];
    const countLines = (text, needle) =>
      text.split("\n").filter((l) => l.includes(needle)).length;

    for (const [label, extra] of unsetAndEmpty) {
      test(`${label}: a working op.exe is chosen, with the two warning lines`, async () => {
        await inEveryShell(
          { ".env": "A=1\n" },
          extra,
          "opr printenv A",
          ({ s, shell, stdout, stderr, status }) => {
            assert.equal(status, 0, shell);
            assert.equal(stdout, "1\n", shell);
            assert.equal(s.log(), "op.exe --version\nop.exe inject\n", shell);
            assert.equal(countLines(stderr, "not masked"), 1, shell);
            assert.equal(countLines(stderr, "chosen automatically"), 1, shell);
            assert.match(stderr, /OPE_OP=op to use the Linux CLI/, shell);
            assert.match(
              stderr,
              /ope: using op\.exe, chosen automatically \(not over SSH\)/,
              shell,
            );
          },
        );
      });

      test(`${label}: SSH_CONNECTION set chooses op and never starts op.exe`, async () => {
        await inEveryShell(
          { ".env": "A=1\n" },
          { ...extra, SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" },
          "opr printenv A",
          ({ s, shell, stdout, stderr }) => {
            assert.equal(stdout, "1\n", shell);
            assert.equal(s.log(), opOnly(s), shell);
            assert.equal(stderr, linuxNotice("SSH from 10.0.0.1"), shell);
          },
        );
      });
    }

    describe("in a Herdr pane the attached client decides", () => {
      const remote = "10.0.0.1 1 10.0.0.2 22";
      test("a local client chooses op.exe though the pane has SSH_CONNECTION", async () => {
        await inEveryShell(
          { ".env": "A=1\n" },
          { HERDR_ENV: "1", SSH_CONNECTION: remote, FAKE_HERDR_SSH: "" },
          "opr printenv A",
          ({ s, shell, stdout, stderr }) => {
            assert.equal(stdout, "1\n", shell);
            assert.match(
              stderr,
              /op\.exe, chosen automatically \(Herdr client on this PC\)/,
              shell,
            );
            assert.equal(s.log(), "op.exe --version\nop.exe inject\n", shell);
          },
        );
      });

      test("a client over SSH chooses op though the pane has none", async () => {
        await inEveryShell(
          { ".env": "A=1\n" },
          { HERDR_ENV: "1", FAKE_HERDR_SSH: remote },
          "opr printenv A",
          ({ s, shell, stdout, stderr }) => {
            assert.equal(stdout, "1\n", shell);
            assert.equal(s.log(), opOnly(s), shell);
            assert.equal(
              stderr,
              linuxNotice("Herdr client over SSH from 10.0.0.1"),
              shell,
            );
          },
        );
      });

      test("when the client cannot be told, the pane's own value stays", async () => {
        await inEveryShell(
          { ".env": "A=1\n" },
          { HERDR_ENV: "1", SSH_CONNECTION: remote, FAKE_HERDR_STATUS: "1" },
          "opr printenv A",
          ({ s, shell, stdout }) => {
            assert.equal(stdout, "1\n", shell);
            assert.equal(s.log(), opOnly(s), shell);
            assert.equal(
              fs.readFileSync(path.join(s.root, "herdr-log"), "utf8"),
              "herdr-client-ssh\n",
              shell,
            );
          },
        );
      });

      test("HC_TERMINAL_SOCKET and HC_TERMINAL_ID also consult herdr-client-ssh", async () => {
        await inEveryShell(
          { ".env": "A=1\n" },
          {
            HC_TERMINAL_SOCKET: "/run/hc/default.sock",
            SSH_CONNECTION: remote,
            FAKE_HERDR_SSH: "",
          },
          "opr printenv A",
          ({ s, shell, stdout, stderr }) => {
            assert.equal(stdout, "1\n", shell);
            assert.match(
              stderr,
              /op\.exe, chosen automatically \(Herdr client on this PC\)/,
              shell,
            );
            assert.equal(s.log(), "op.exe --version\nop.exe inject\n", shell);
          },
        );
        await inEveryShell(
          { ".env": "A=1\n" },
          { HC_TERMINAL_ID: "t1x", FAKE_HERDR_SSH: remote },
          "opr printenv A",
          ({ s, shell, stdout, stderr }) => {
            assert.equal(stdout, "1\n", shell);
            assert.equal(s.log(), opOnly(s), shell);
            assert.equal(
              stderr,
              linuxNotice("Herdr client over SSH from 10.0.0.1"),
              shell,
            );
          },
        );
      });

      const isWsl =
        fs.existsSync("/proc/sys/fs/binfmt_misc/WSLInterop") ||
        fs.existsSync("/proc/sys/fs/binfmt_misc/WSLInterop-late");
      test(
        "passes herdr-client-ssh --interop to op.exe without mutating shell WSL_INTEROP",
        { skip: !isWsl },
        async (t) => {
          const sockDir = fs.realpathSync(
            fs.mkdtempSync(path.join(os.tmpdir(), "ope-interop-sock-")),
          );
          const sockPath = path.join(sockDir, "client.sock");
          const server = net.createServer();
          await new Promise((r) => server.listen(sockPath, r));
          t.after(() => {
            server.close();
            fs.rmSync(sockDir, { recursive: true, force: true });
          });
          await inEveryShell(
            { ".env": "A=1\n" },
            {
              HC_TERMINAL_ID: "t1x",
              WSL_INTEROP: "/run/WSL/session0_interop",
              FAKE_HERDR_SSH: "",
              FAKE_HERDR_INTEROP: sockPath,
            },
            'interop_log="$HOME/exe-interop"; FAKE_EXE_INTEROP_LOG="$interop_log" opr printenv A && printf "SHELL_INTEROP=%s\n" "${WSL_INTEROP:-}"',
            ({ s, shell, stdout }) => {
              assert.equal(
                stdout,
                "1\nSHELL_INTEROP=/run/WSL/session0_interop\n",
                shell,
              );
              const recorded = fs
                .readFileSync(path.join(s.root, "home/exe-interop"), "utf8")
                .trim()
                .split("\n");
              assert.deepEqual(recorded, [sockPath, sockPath], shell);
            },
          );
        },
      );

      test("outside Herdr the helper is never started", async () => {
        await inEveryShell(
          { ".env": "A=1\n" },
          { FAKE_HERDR_SSH: remote },
          "opr printenv A",
          ({ s, shell }) => {
            assert.equal(s.log(), "op.exe --version\nop.exe inject\n", shell);
            assert.ok(!s.exists("herdr-log"), shell);
          },
        );
      });
    });

    for (const name of AI_VARS) {
      test(`${name} set chooses op and never starts op.exe`, async () => {
        await inEveryShell(
          { ".env": "A=1\n" },
          { [name]: "x" },
          "opr printenv A",
          ({ s, shell, stdout, stderr }) => {
            assert.equal(stdout, "1\n", shell);
            assert.equal(s.log(), opOnly(s), shell);
            assert.equal(stderr, linuxNotice("AI session"), shell);
          },
        );
      });
    }

    test("ANTIGRAVITY_AGENT=1 chooses op even when SHELL_COMMON lacks is_human.sh", async () => {
      const empty = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "ope-no-is-human-")),
      );
      try {
        await inEveryShell(
          { ".env": "A=1\n" },
          { SHELL_COMMON: empty, ANTIGRAVITY_AGENT: "1" },
          "opr printenv A",
          ({ s, shell, stdout, stderr }) => {
            assert.equal(stdout, "1\n", shell);
            assert.equal(s.log(), opOnly(s), shell);
            assert.equal(stderr, linuxNotice("AI session"), shell);
          },
        );
      } finally {
        fs.rmSync(empty, { recursive: true, force: true });
      }
    });

    test("op.exe --version failing falls back to op: op's exit code, the choice is shown", async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        { FAKE_EXE_VERSION: "1" },
        "opr sh -c 'exit 7'; echo \"rc=$?\"",
        ({ s, shell, stdout, stderr }) => {
          assert.match(stdout, /rc=7\n$/, shell);
          assert.equal(
            s.log(),
            `op.exe --version\nop whoami\nop run --env-file=${s.proj}/.env -- sh -c exit 7\n`,
            shell,
          );
          assert.equal(
            stderr,
            linuxNotice("not over SSH, op.exe does not start"),
            shell,
          );
        },
      );
    });

    test("op.exe missing from PATH: op with the usual arguments, empty stderr", async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        {},
        "opr printenv A",
        ({ s, shell, stdout, stderr }) => {
          assert.equal(stdout, "1\n", shell);
          assert.equal(s.log(), opOnly(s), shell);
          assert.equal(stderr, "", shell);
        },
        { exe: false },
      );
    });

    test("a hanging op.exe --version is cut off by the limit and op is used", async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        { FAKE_EXE_HANG: "1", OPE_OP_PROBE_TIMEOUT: "1" },
        "opr printenv A",
        ({ s, shell, stdout, stderr }) => {
          assert.equal(stdout, "1\n", shell);
          assert.equal(
            s.log(),
            `op.exe --version\nop whoami\nop run --env-file=${s.proj}/.env -- printenv A\n`,
            shell,
          );
          assert.equal(
            stderr,
            linuxNotice("not over SSH, op.exe does not start"),
            shell,
          );
        },
      );
    });

    test("without time_limit.sh the probe runs unlimited and op.exe is still chosen", async () => {
      const empty = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "ope-no-tl-")),
      );
      try {
        await inEveryShell(
          { ".env": "A=1\n" },
          { SHELL_COMMON: empty },
          "opr printenv A",
          ({ s, shell, stdout }) => {
            assert.equal(stdout, "1\n", shell);
            assert.equal(s.log(), "op.exe --version\nop.exe inject\n", shell);
          },
        );
      } finally {
        fs.rmSync(empty, { recursive: true, force: true });
      }
    });

    test("OPE_OP=op skips op.exe even when it works", async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        { OPE_OP: "op" },
        "opr printenv A",
        ({ s, shell }) => {
          assert.equal(s.log(), opOnly(s), shell);
        },
      );
    });

    test("OPE_OP=op.exe follows the explicit choice over SSH, without the automatic line", async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        { OPE_OP: "op.exe", SSH_CONNECTION: "10.0.0.1 1 10.0.0.2 22" },
        "opr printenv A",
        ({ s, shell, stdout, stderr }) => {
          assert.equal(stdout, "1\n", shell);
          assert.equal(s.log(), "op.exe --version\nop.exe inject\n", shell);
          assert.equal(countLines(stderr, "not masked"), 1, shell);
          assert.equal(countLines(stderr, "chosen automatically"), 0, shell);
        },
      );
    });

    test("the automatic mark is decided again on every call", async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        {},
        'opr printenv A 2>/dev/null; OPE_OP=op.exe opr printenv A 2>"$REC"',
        ({ s, shell }) => {
          assert.match(s.rec(), /not masked/, shell);
          assert.ok(!s.rec().includes("chosen automatically"), shell);
        },
      );
    });

    test("load path prints only the choice; -i path also warns about masking", async () => {
      await inEveryShell(
        { ".env": "A=1\n" },
        {},
        "opl",
        ({ shell, stderr }) => {
          assert.ok(!stderr.includes("not masked"), shell);
          assert.equal(
            countLines(stderr, "using op.exe, chosen automatically"),
            1,
            shell,
          );
        },
      );
      await inEveryShell(
        { ".env": "A=1\n" },
        {},
        "opri printenv A",
        ({ shell, stderr }) => {
          assert.equal(countLines(stderr, "not masked"), 1, shell);
          assert.equal(countLines(stderr, "chosen automatically"), 1, shell);
        },
      );
    });

    test("unsupported input points to OPE_OP=op with either selection", async () => {
      const script = 'opr sh -c \'echo ran >> "$RAN"\'; echo "rc=$?"';
      const files = { ".env": "A=line1\nline2-secret\n" };
      await inEveryShell(files, {}, script, ({ s, shell, stdout, stderr }) => {
        assert.match(stdout, /rc=2\n$/, shell);
        assert.equal(s.exists("ran"), false, shell);
        assert.match(stderr, /invalid line/, shell);
        assert.equal(countLines(stderr, "chosen automatically"), 1, shell);
        assert.ok(
          stderr.split("\n").some((l) => /^ope: .*OPE_OP=op\b/.test(l)),
          shell,
        );
        assert.ok(!stderr.includes("line2-secret"), shell);
      });
      await inEveryShell(
        files,
        { OPE_OP: "op.exe" },
        script,
        ({ shell, stdout, stderr }) => {
          assert.match(stdout, /rc=2\n$/, shell);
          assert.match(stderr, /invalid line/, shell);
          assert.match(stderr, /set OPE_OP=op for this syntax/, shell);
          assert.equal(countLines(stderr, "chosen automatically"), 0, shell);
        },
      );
    });
  },
);

describe("OPE_OP=op.exe", processConcurrencyOptions, () => {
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

  test("comment lines are not sent to inject, as op run ignores them in an env file", async () => {
    await inEveryShell(
      { ".env": "# see broken-reference\nA=1\n  # broken-reference again\n" },
      exe,
      "opr printenv A",
      ({ shell, stdout, stderr, status }) => {
        assert.equal(status, 0, `${shell}: ${stderr}`);
        assert.equal(stdout, "1\n", shell);
      },
    );
  });

  test("an invalid line keeps its line number when comments come before it", async () => {
    await inEveryShell(
      { ".env": "# note\nA=1\n1BAD=x\n" },
      exe,
      "opr true",
      ({ shell, stderr, status }) => {
        assert.equal(status, 2, shell);
        assert.match(stderr, /env file 1 has an invalid line at line 3/, shell);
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
      { ".env": "A=fixture-reference\n" },
      { ...exe, FAKE_EXE_REPLACE: "a b$HOME;echo x" },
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

  for (const crlf of ["", "1"]) {
    test(`expanded values keep continuation lines and trailing newlines (CRLF=${Boolean(crlf)})`, async () => {
      const multiline = "first\n\n# second\nFOO=bar\nbGluZQ==\n\n";
      await inEveryShell(
        { ".env": "A=fixture-reference\nB=after\nC=fixture-reference" },
        { ...exe, FAKE_EXE_REPLACE: multiline, FAKE_EXE_CRLF: crlf },
        `opr sh -c 'printf "%s|%s|%s|%s." "$A" "$B" "\${FOO-unset}" "$C"'`,
        ({ shell, status, stdout }) => {
          assert.equal(status, 0, shell);
          assert.equal(stdout, `${multiline}|after|unset|${multiline}.`, shell);
        },
      );
    });
  }

  test("quotes and outer whitespace are normalized", async () => {
    await inEveryShell(
      { ".env": ` A = " padded " \nB = '$HOME # literal'\n C = \nD = plain` },
      exe,
      `opr sh -c 'printf "%s|%s|%s|%s" "$A" "$B" "\${C-unset}" "$D"'`,
      ({ shell, status, stdout }) => {
        assert.equal(status, 0, shell);
        assert.equal(stdout, " padded |$HOME # literal||plain", shell);
      },
    );
  });

  for (const [syntax, input] of [
    ["variable expansion", "B=fixture $HOME"],
    ["escape", "B=fixture\\#literal"],
    ["multiline quotation", 'B="fixture\nline"'],
    ["inline comment", "B=fixture # note"],
    ["export prefix", "export B=fixture"],
  ]) {
    test(`unsupported ${syntax} is rejected before either file is injected`, async () => {
      await inEveryShell(
        { ".env": "A=1\n", ".env.local": `# note\n${input}\n` },
        exe,
        "opr true",
        ({ s, shell, status, stderr }) => {
          assert.equal(status, 2, shell);
          assert.equal(s.log(), "op.exe --version\n", shell);
          assert.match(
            stderr,
            /env file 2 has an invalid line at line 2/,
            shell,
          );
          assert.match(stderr, /OPE_OP=op/, shell);
          assert.doesNotMatch(stderr, /fixture/, shell);
        },
      );
    });
  }

  test("each invocation frames assignments with a fresh marker", async () => {
    await inEveryShell(
      { ".env": "A=fixture-reference\n" },
      { ...exe, FAKE_EXE_RECORD_MARKER: "1" },
      "opr true && opr true",
      ({ s, shell, status }) => {
        assert.equal(status, 0, shell);
        const markers = fs
          .readFileSync(path.join(s.root, "mark"), "utf8")
          .trimEnd()
          .split("\n");
        assert.equal(markers.length, 2, shell);
        assert.ok(
          markers.every((marker) => marker.length >= 32),
          shell,
        );
        assert.notEqual(markers[0], markers[1], shell);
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
    // Hold the fixture until inspection finishes, instead of racing a one-second sleep.
    const marker = `secret-${randomUUID()}`;
    const s = setup({ ".env": `A=${marker}\n` });
    const hold = path.join(s.root, "bin", "hold");
    fs.writeFileSync(
      hold,
      '#!/bin/sh\nprintf "%s" "$$" > "$RAN"\nwhile [ ! -f "$REC" ]; do sleep 0.02; done\n',
      { mode: 0o755 },
    );
    const child = spawn("sh", ["-c", `. "$FUNCS"\nopr hold`], {
      cwd: s.proj,
      env: s.env(exe),
      stdio: "ignore",
    });
    const done = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    try {
      for (let i = 0; i < 200 && !s.exists("ran"); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(s.exists("ran"), "the fixture reported its PID");
      const pid = fs.readFileSync(path.join(s.root, "ran"), "utf8");
      assert.match(pid, /^\d+$/);
      const ps = spawnSync("ps", ["-p", pid, "-o", "args="], {
        encoding: "utf8",
      });
      assert.equal(ps.status, 0, ps.error?.message ?? ps.stderr);
      assert.ok(ps.stdout.includes(hold), ps.stdout);
      const all = spawnSync("ps", ["-eo", "args="], { encoding: "utf8" });
      assert.equal(all.status, 0, all.error?.message ?? all.stderr);
      assert.equal(all.stdout.includes(marker), false);
    } finally {
      fs.writeFileSync(path.join(s.root, "rec"), "release");
      if (!s.exists("ran")) child.kill("SIGKILL");
      await done;
      s.cleanup();
    }
  });
});

// Load path: it sources the inject output, so the shell evaluates the values.
// That is the existing behaviour for `op`; op.exe must give the same result.
describe("load path: op and op.exe agree", processConcurrencyOptions, () => {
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
            ["op", { OPE_OP: "op" }],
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
