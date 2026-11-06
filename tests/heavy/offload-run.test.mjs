// offload-run tests that start git or the entrance as a process. The default
// test script forbids launching git, so they live here.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statfsSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseResultLine } from "../../home/dot_local/share/delegation/offload-run-core.ts";
import {
  gitToplevel,
  listWorktreeFiles,
  prepareRun,
  runOffloadRun,
} from "../../home/dot_local/share/delegation/offload-run.ts";
import {
  copyWorktree,
  selectCopyPaths,
} from "../../home/dot_local/share/delegation/offload-run-core.ts";

const ENTRY = join(
  import.meta.dirname,
  "../../home/dot_local/share/delegation/offload-run.ts",
);

/** A throwaway world: a HOME, a TMPDIR for the child, and repos beneath it. */
function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "orh-")));
  const home = join(base, "home");
  const tmp = join(base, "tmp");
  mkdirSync(home);
  mkdirSync(tmp);
  // HOME, TMPDIR and every XDG path are isolated. The two variables that let
  // systemd-run reach the real user manager are the exception: offload-run
  // hands them to systemd-run only (bwrap starts with --clearenv), and a test
  // below checks that they are absent inside the sandbox.
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: tmp,
    ...(process.env.XDG_RUNTIME_DIR === undefined
      ? {}
      : { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }),
    ...(process.env.DBUS_SESSION_BUS_ADDRESS === undefined
      ? {}
      : { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS }),
  };
  const git = (cwd, ...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
      { cwd, env, stdio: "pipe" },
    );
  const repo = (name, files) => {
    const root = join(base, name);
    mkdirSync(root);
    git(root, "init", "-q");
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(join(root, rel, ".."), { recursive: true });
      writeFileSync(join(root, rel), content);
    }
    return realpathSync(root);
  };
  return {
    base,
    home,
    tmp,
    env,
    git,
    repo,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

const run = (w, cwd, ...args) =>
  spawnSync(process.execPath, [ENTRY, ...args], {
    cwd,
    env: w.env,
    encoding: "utf8",
    timeout: 30_000,
  });

test("entry: a usage error exits 64 and ends with the result line", () => {
  const w = world();
  try {
    for (const args of [["deploy"], ["test", "--watch"], []]) {
      const r = run(w, w.base, ...args);
      assert.equal(r.status, 64, args.join(" "));
      assert.deepEqual(parseResultLine(r.stderr), {
        code: 64,
        reason: "usage",
        notes: [],
      });
    }
  } finally {
    w.cleanup();
  }
});

test("entry: outside a git work tree exits 70", () => {
  const w = world();
  try {
    const r = run(w, w.base, "grep", "x", ".");
    assert.equal(r.status, 70);
    assert.equal(parseResultLine(r.stderr)?.reason, "rejected");
  } finally {
    w.cleanup();
  }
});

test("T3: the copy holds tracked and untracked files, not ignored or denied ones", () => {
  const w = world();
  try {
    const root = w.repo("r", {
      "a.ts": "A",
      "b.ts": "B",
      "dist/x.js": "X",
      ".env": "S=1",
      ".tmp/n.md": "N",
    });
    // The ignore rule lives in .git/info/exclude so no .gitignore enters the list.
    writeFileSync(join(root, ".git/info/exclude"), "dist/\n");
    w.git(root, "add", "a.ts");
    w.git(root, "commit", "-qm", "init");
    assert.equal(gitToplevel(join(root, "dist"), w.env), root);
    const listed = listWorktreeFiles(root, w.env);
    assert.deepEqual(selectCopyPaths(listed).sort(), ["a.ts", "b.ts"]);
    const dest = join(w.base, "dest");
    mkdirSync(dest);
    const r = copyWorktree(root, dest, selectCopyPaths(listed));
    assert.equal(r.ok, true);
    assert.deepEqual(readdirSync(dest).sort(), ["a.ts", "b.ts"]);
  } finally {
    w.cleanup();
  }
});

test("T3: prepareRun makes the copy; an out-of-tree symlink is not a refusal", () => {
  const w = world();
  try {
    const root = w.repo("r", { "a.ts": "A" });
    symlinkSync("/etc/hostname", join(root, "out"));
    symlinkSync("a.ts", join(root, "link"));
    const p = prepareRun(
      ["grep", "A", "."],
      root,
      w.env,
      "1 0 0:1 / / rw - x y z\n",
    );
    try {
      assert.equal(p.ok, true, p.ok ? "" : p.message);
      if (p.ok) {
        assert.equal(p.copyStats.files, 1);
        assert.equal(p.copyStats.symlinks, 1);
        assert.equal(existsSync(join(p.copyDir, "out")), false);
      }
    } finally {
      if (p.ok) rmSync(p.copyDir, { recursive: true, force: true });
    }
  } finally {
    w.cleanup();
  }
});

// ---- T1/T4: the sandbox ------------------------------------------------------

const MIB = 1024 * 1024;
const HAVE_PERL = existsSync("/usr/bin/perl");
const SH = (script) => ["/usr/bin/sh", "-c", script];

const readMountinfo = () => readFileSync("/proc/self/mountinfo", "utf8");

/** Run offload-run in this process with test limits; collect both streams. */
async function sbx(w, root, argv, extra = {}) {
  const out = [];
  const err = [];
  const code = await runOffloadRun({
    argv,
    cwd: root,
    env: w.env,
    mountinfo: readMountinfo(),
    out: (c) => out.push(Buffer.from(c)),
    err: (c) => err.push(Buffer.from(c)),
    stateDir: join(w.base, "state"),
    ...extra,
  });
  const stdout = Buffer.concat(out).toString();
  const stderr = Buffer.concat(err).toString();
  return { code, stdout, stderr, last: parseResultLine(stderr) };
}

/** A repo whose `test` script is replaced by `inject.command`; bun is the package manager. */
function checkRepo(w, files = {}) {
  return w.repo("r", {
    "package.json": JSON.stringify({ scripts: { test: "true" } }),
    "bun.lock": "",
    ...files,
  });
}

/** Run `script` in a check sandbox. */
function runScript(w, root, script, extra = {}) {
  return sbx(w, root, ["test"], {
    ...extra,
    inject: { ...extra.inject, command: SH(script) },
  });
}

/** Host pids whose command line contains `marker`. */
function procsWith(marker) {
  const found = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (readFileSync(`/proc/${name}/cmdline`, "utf8").includes(marker)) {
        found.push(Number(name));
      }
    } catch {
      // gone while we looked
    }
  }
  return found;
}

async function waitFor(predicate, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return predicate();
}

const probe = await (async () => {
  const w = world();
  try {
    const root = checkRepo(w);
    const r = await sbx(w, root, ["ls"]);
    if (r.code === 0) return null;
    return `sandbox を起動できない (bwrap か特権の無い user namespace が使えない): ${r.stderr.trim().split("\n").slice(-2).join(" | ")}`;
  } finally {
    w.cleanup();
  }
})();
if (probe !== null) console.log(`skip sandbox tests: ${probe}`);
const sandboxTest = (name, a, b) => {
  const [options, fn] = b === undefined ? [{}, a] : [a, b];
  return test(name, { ...options, skip: probe ?? options.skip ?? false }, fn);
};

sandboxTest(
  "T3: a tracked file with hard link count 2 exits 70 and leaves no temp dir",
  () => {
    const w = world();
    try {
      const root = w.repo("r", { "a.ts": "A", "x.txt": "X" });
      w.git(root, "add", ".");
      w.git(root, "commit", "-qm", "init");
      linkSync(join(root, "x.txt"), join(w.base, "twin"));
      const r = run(w, root, "grep", "x", ".");
      assert.equal(r.status, 70, r.stderr);
      assert.match(r.stderr, /ハードリンク/);
      assert.deepEqual(readdirSync(w.tmp), []);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest("T3: the host temp dir is removed when the entrance exits", () => {
  const w = world();
  try {
    const root = w.repo("r", { "a.ts": "A" });
    const r = run(w, root, "grep", "-r", "A", ".");
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readdirSync(w.tmp), []);
  } finally {
    w.cleanup();
  }
});

const created = (stdout, key = "created") =>
  Number(new RegExp(`${key}=(\\d+)`).exec(stdout)?.[1]);

sandboxTest(
  "T4: a read run ends with the command's own code and the passthrough line",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w, {
        "src/a.ts": "needle\n",
        ".env": "SECRET=1\n",
      });
      const hit = await sbx(w, root, ["grep", "-rn", "needle", "."]);
      assert.equal(hit.code, 0);
      assert.match(hit.stdout, /src\/a\.ts:1:needle/);
      assert.deepEqual(hit.last, { code: 0, reason: "passthrough", notes: [] });
      const none = await sbx(w, root, ["grep", "-r", "nomatch-xyz", "."]);
      assert.equal(none.code, 1);
      assert.deepEqual(none.last, {
        code: 1,
        reason: "passthrough",
        notes: [],
      });
      const missing = await sbx(w, root, [
        "grep",
        "-r",
        "foo",
        "nonexistent-dir",
      ]);
      assert.equal(missing.code, 2);
      assert.deepEqual(missing.last, {
        code: 2,
        reason: "passthrough",
        notes: [],
      });
      // the real tree's .env is not in the copy
      const env = await sbx(w, root, ["grep", "-r", "SECRET", "."]);
      assert.equal(env.code, 1);
      assert.ok(!env.stdout.includes("SECRET"));
      // a shell metacharacter is only an argument
      const meta = await sbx(w, root, [
        "grep",
        "-r",
        "a; touch /work/pwned",
        ".",
      ]);
      assert.equal(meta.code, 1);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: a read run can neither write the copy nor keep a child's exit 124 from being passthrough",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await sbx(w, root, ["grep", "x", "."], {
        inject: { command: SH("exit 124") },
      });
      assert.deepEqual(r.last, { code: 124, reason: "passthrough", notes: [] });
      const rw = await sbx(w, root, ["ls"], {
        inject: { command: SH("echo x > /work/new 2>/dev/null; echo st=$?") },
      });
      assert.match(rw.stdout, /st=[1-9]/);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: a check run copies the tree into a writable work area and returns the script's result",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w, { "src/a.ts": "A\n" });
      const ok = await runScript(
        w,
        root,
        "cat src/a.ts; echo w > made; cat made",
      );
      assert.equal(ok.code, 0, ok.stderr);
      assert.equal(ok.stdout, "A\nw\n");
      assert.deepEqual(ok.last, { code: 0, reason: "pass", notes: [] });
      // the real tree did not change
      assert.equal(existsSync(join(root, "made")), false);
      const bad = await runScript(w, root, "exit 3");
      assert.equal(bad.code, 1);
      assert.equal(bad.last.reason, "check-failed");
      assert.match(bad.stderr, /script の終了コード: 3/);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: the sandbox cannot reach the network, the real tree, other host paths or /proc/1/root",
  async () => {
    const w = world();
    try {
      const canary = join(w.base, "canary.txt");
      writeFileSync(canary, "CANARY-OUTSIDE\n");
      const root = checkRepo(w, {});
      writeFileSync(join(root, ".env"), "CANARY-ENV\n");
      const net = await runScript(
        w,
        root,
        "bash -c 'exec 3<>/dev/tcp/93.184.216.34/443' 2>/dev/null && echo CONNECTED; exit 0",
      );
      assert.ok(!net.stdout.includes("CONNECTED"), net.stdout);
      const dns = await runScript(
        w,
        root,
        "getent hosts opencode.ai && echo RESOLVED; exit 0",
      );
      assert.ok(!dns.stdout.includes("RESOLVED"), dns.stdout);
      for (const path of [
        join(root, ".env"),
        canary,
        `/proc/1/root${canary}`,
        join(w.home, "x"),
      ]) {
        const r = await runScript(
          w,
          root,
          `cat '${path}' 2>/dev/null; echo st=$?`,
        );
        assert.ok(!r.stdout.includes("CANARY"), `${path}: ${r.stdout}`);
        assert.match(r.stdout, /st=[1-9]/, path);
      }
      // HOME is an empty tmpfs, not the caller's home
      const home = await runScript(
        w,
        root,
        'ls -A "$HOME" | wc -l; echo "$HOME"',
      );
      assert.equal(home.stdout.trim().split("\n")[0], "0");
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest("T4: a node_modules directory is bound read-only", async () => {
  const w = world();
  try {
    const root = checkRepo(w);
    mkdirSync(join(root, "node_modules/foo"), { recursive: true });
    writeFileSync(join(root, "node_modules/foo/index.js"), "// dep\n");
    const r = await runScript(
      w,
      root,
      "cat node_modules/foo/index.js; echo x > node_modules/foo/new 2>/dev/null; echo st=$?",
    );
    assert.match(r.stdout, /\/\/ dep/);
    assert.match(r.stdout, /st=[1-9]/);
    assert.equal(existsSync(join(root, "node_modules/foo/new")), false);
  } finally {
    w.cleanup();
  }
});

sandboxTest(
  "T4: the time limit stops the run with 124 timeout, quickly",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const started = Date.now();
      const r = await runScript(w, root, "sleep 5", {
        limits: { timeMs: 2000 },
      });
      const took = Date.now() - started;
      assert.equal(r.code, 124);
      assert.equal(r.last.reason, "timeout");
      assert.ok(took < 4500, `took ${took} ms`);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: a descendant that started its own session does not outlive a time-out",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(w, root, "setsid sleep 3601.5 & sleep 30", {
        limits: { timeMs: 1500 },
      });
      assert.equal(r.code, 124);
      assert.equal(
        await waitFor(() => procsWith("3601.5").length === 0),
        true,
        "a sleep survived",
      );
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: timeout and output-cap are told apart by the reason",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const cap = await runScript(w, root, "head -c 5000 /dev/zero; sleep 5", {
        limits: { timeMs: 3000, stdoutBytes: 1024 },
      });
      assert.equal(cap.code, 124);
      assert.equal(cap.last.reason, "output-cap");
      const time = await runScript(w, root, "sleep 5", {
        limits: { timeMs: 800 },
      });
      assert.equal(time.last.reason, "timeout");
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: both limits detected at the same moment give timeout",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(w, root, "head -c 5000 /dev/zero; sleep 5", {
        limits: { timeMs: 300, stdoutBytes: 1024 },
        inject: { killDelayMs: 900, eventClock: () => 0 },
      });
      assert.equal(r.code, 124);
      assert.equal(r.last.reason, "timeout");
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: stdout is cut at its cap with a notice, and exit 0 still becomes 124",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(
        w,
        root,
        "head -c 10240 /dev/zero | tr '\\0' x",
        {
          limits: { stdoutBytes: 1024 },
        },
      );
      assert.equal(r.code, 124);
      assert.equal(r.last.reason, "output-cap");
      assert.equal(r.stdout.length, 1024);
      assert.match(r.stderr, /stdout が 1024 バイトの上限を超えたので切った/);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: stderr is cut at its cap and the result line is still last",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(
        w,
        root,
        "head -c 10240 /dev/zero | tr '\\0' e >&2",
        { limits: { stderrBytes: 1024 } },
      );
      assert.equal(r.code, 124);
      assert.deepEqual(r.last, { code: 124, reason: "output-cap", notes: [] });
      assert.ok(r.stderr.split("\n").at(-2).startsWith("offload-run:"));
      assert.ok(r.stderr.length < 1024 + 400);
    } finally {
      w.cleanup();
    }
  },
);

const manyEntries = (command, dir, n) =>
  `c=0; i=0; while [ $i -lt ${n} ]; do i=$((i+1)); if ${command.replaceAll("DIR", dir)} 2>/dev/null; then c=$((c+1)); fi; done; echo created=$c`;

sandboxTest(
  "T4: the work area holds exactly the inode limit, for files, directories and symlinks",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const base = readdirSync(root).filter((n) => n !== ".git").length;
      const limits = { work: { bytes: 64 * MIB, files: base + 100 } };
      for (const command of [
        'true > "DIR/f$i"',
        'mkdir "DIR/d$i"',
        'ln -s x "DIR/l$i"',
      ]) {
        const r = await runScript(
          w,
          root,
          `${manyEntries(command, "/work", 1000)}; exit 1`,
          { limits },
        );
        assert.equal(created(r.stdout), 100, command);
        assert.equal(r.code, 1);
        assert.deepEqual(r.last, {
          code: 1,
          reason: "check-failed",
          notes: ["tmpfs-full"],
        });
      }
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest("T4: /tmp and HOME stop at their own inode limits", async () => {
  const w = world();
  try {
    const root = checkRepo(w);
    const r = await runScript(
      w,
      root,
      `${manyEntries('true > "DIR/f$i"', "/tmp", 500)}; ${manyEntries('true > "DIR/f$i"', "$HOME", 500).replace("created", "home")}`,
      {
        limits: {
          tmp: { bytes: 8 * MIB, files: 100 },
          home: { bytes: 8 * MIB, files: 60 },
        },
      },
    );
    assert.equal(created(r.stdout), 100);
    assert.equal(created(r.stdout, "home"), 60);
    assert.equal(r.last.reason, "pass");
    assert.deepEqual(r.last.notes, ["tmpfs-full"]);
  } finally {
    w.cleanup();
  }
});

sandboxTest(
  "T4: filling the inode limit exactly and exiting 0 stays 0 with the note",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(
        w,
        root,
        manyEntries('true > "DIR/f$i"', "/tmp", 100),
        {
          limits: { tmp: { bytes: 8 * MIB, files: 100 } },
        },
      );
      assert.equal(created(r.stdout), 100);
      assert.deepEqual(r.last, {
        code: 0,
        reason: "pass",
        notes: ["tmpfs-full"],
      });
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: each tmpfs stops at its byte limit; exit stays the script's",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const limits = {
        work: { bytes: 10 * MIB, files: 1000 },
        home: { bytes: 10 * MIB, files: 1000 },
        tmp: { bytes: 10 * MIB, files: 1000 },
      };
      const write = (dir) =>
        `head -c ${20 * MIB} /dev/zero > ${dir}/big 2>/dev/null; echo ${dir.replace(/\W/g, "")}=$(wc -c < ${dir}/big)`;
      const r = await runScript(
        w,
        root,
        `${write("/tmp")}; ${write("$HOME")}; ${write("/work")}; exit 1`,
        { limits },
      );
      assert.equal(r.code, 1);
      assert.equal(created(r.stdout, "tmp"), 10 * MIB);
      assert.equal(created(r.stdout, "HOME"), 10 * MIB);
      const work = created(r.stdout, "work");
      assert.ok(work <= 10 * MIB && work > 10 * MIB - 65536, `work ${work}`);
      assert.deepEqual(r.last.notes, ["tmpfs-full"]);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: a file deleted while still open still counts, and the host disk is untouched",
  { skip: !HAVE_PERL },
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const before = statfsSync(w.tmp);
      const hog = (dir) =>
        `perl -e 'open(my $h,">","${dir}/u") or die; unlink "${dir}/u"; my $b="x" x 65536; my $n=0; while(defined(syswrite($h,$b))){ $n+=65536; last if $n>=${50 * MIB}; } print "${dir.replace(/\W/g, "")}=$n\\n"'`;
      const r = await runScript(
        w,
        root,
        `${hog("/tmp")}; ${hog("/work")}; exit 1`,
        {
          limits: {
            work: { bytes: 10 * MIB, files: 1000 },
            home: { bytes: 10 * MIB, files: 1000 },
            tmp: { bytes: 10 * MIB, files: 1000 },
          },
        },
      );
      assert.equal(r.code, 1);
      assert.ok(created(r.stdout, "tmp") <= 10 * MIB);
      assert.ok(created(r.stdout, "work") <= 10 * MIB);
      const after = statfsSync(w.tmp);
      // only the small copy may have been written to the host
      const used = (before.bavail - after.bavail) * before.bsize;
      assert.ok(used < 4 * MIB, `host disk grew by ${used} bytes`);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: filling a tmpfs and deleting the file before exit 0 leaves no note",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(
        w,
        root,
        `head -c ${20 * MIB} /dev/zero > /tmp/f 2>/dev/null; rm /tmp/f; exit 0`,
        { limits: { tmp: { bytes: 10 * MIB, files: 100 } } },
      );
      assert.deepEqual(r.last, { code: 0, reason: "pass", notes: [] });
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: the sandbox cannot make a new user namespace or remount a tmpfs",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const ns = await runScript(w, root, "unshare -Urm true; echo st=$?");
      assert.match(ns.stdout, /st=[1-9]/);
      const remount = await runScript(
        w,
        root,
        "mount -o remount,size=100m,nr_inodes=100000 /work 2>/dev/null; echo st=$?; mount -t tmpfs tmpfs /tmp 2>/dev/null; echo st2=$?; grep CapEff /proc/self/status",
      );
      assert.match(remount.stdout, /st=[1-9]/);
      assert.match(remount.stdout, /st2=[1-9]/);
      assert.match(remount.stdout, /CapEff:\s+0+\n/);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest("T4: a tmpfs mount that fails is 70", async () => {
  const w = world();
  try {
    const root = checkRepo(w);
    const r = await runScript(w, root, "true", {
      limits: { work: { bytes: Number.NaN, files: 10 } },
    });
    assert.equal(r.code, 70);
    assert.match(r.stderr, /mount-work/);
    assert.equal(r.last.reason, "rejected");
  } finally {
    w.cleanup();
  }
});

sandboxTest("T4: a missing user namespace is 70", async () => {
  const w = world();
  try {
    const root = checkRepo(w);
    const r = await runScript(w, root, "true", {
      exes: { unshare: "/usr/bin/false" },
    });
    assert.equal(r.code, 70);
    assert.equal(r.last.reason, "rejected");
  } finally {
    w.cleanup();
  }
});

sandboxTest("T4: without bwrap on PATH the run is 70", async () => {
  const w = world();
  try {
    const root = checkRepo(w);
    const r = await sbx(w, root, ["ls"], {
      env: { ...w.env, PATH: "/nonexistent" },
    });
    assert.equal(r.code, 70);
    assert.match(r.stderr, /bwrap が見つからない/);
  } finally {
    w.cleanup();
  }
});

sandboxTest(
  "T4: a third simultaneous run is busy (70); a slot frees when a run ends",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const slow = () => runScript(w, root, "sleep 1.5", { slots: 2 });
      const a = slow();
      const b = slow();
      await new Promise((r) => setTimeout(r, 600));
      const c = await runScript(w, root, "true", { slots: 2 });
      assert.equal(c.code, 70);
      assert.deepEqual(c.last, { code: 70, reason: "busy", notes: [] });
      assert.equal((await a).code, 0);
      assert.equal((await b).code, 0);
      const d = await runScript(w, root, "true", { slots: 2 });
      assert.equal(d.code, 0, d.stderr);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: the process limit makes fork fail and leaves no child behind",
  { skip: !HAVE_PERL },
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(
        w,
        root,
        `perl -e 'for(1..100){ my $p=fork; if(!defined $p){ $f++; next } if($p==0){ exec("sleep","3600.123") } $n++ } print "forked=$n failed=$f\\n"; exit($f ? 1 : 0)'`,
        { limits: { maxProcesses: 20 } },
      );
      assert.equal(r.code, 1);
      assert.ok(created(r.stdout, "forked") <= 20, r.stdout);
      assert.ok(created(r.stdout, "failed") > 0, r.stdout);
      assert.equal(
        await waitFor(() => procsWith("3600.123").length === 0),
        true,
      );
    } finally {
      w.cleanup();
    }
  },
);

/** Names of the systemd user units of a kind, as `systemctl --user` prints them. */
function userUnits(...filter) {
  const r = spawnSync(
    "systemctl",
    ["--user", "list-units", "--all", "--plain", "--no-legend", ...filter],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      },
    },
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout
    .split("\n")
    .map((l) => l.trim().split(/\s+/)[0])
    .filter((n) => n.startsWith("run-") && n.endsWith(".scope"));
}

const oomLast = { code: 1, reason: "check-failed", notes: ["oom"] };

sandboxTest(
  "T4: 256 MB under a 64 MB MemoryMax is an OOM stop: 1 and the oom note",
  { skip: !HAVE_PERL },
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(
        w,
        root,
        `perl -e '$x = "x" x ${256 * MIB}; print "allocated\\n"'`,
        { limits: { memoryMaxBytes: 64 * MIB } },
      );
      assert.equal(r.code, 1, r.stderr);
      assert.ok(!r.stdout.includes("allocated"));
      assert.deepEqual(r.last, oomLast);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: 100 MB written to a tmpfs (size 512 MB) under a 64 MB MemoryMax is an OOM stop",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(
        w,
        root,
        `head -c ${100 * MIB} /dev/zero > /work/big; echo survived-write; exit 0`,
        {
          limits: {
            memoryMaxBytes: 64 * MIB,
            work: { bytes: 512 * MIB, files: 1000 },
          },
        },
      );
      assert.equal(r.code, 1, r.stderr);
      assert.ok(!r.stdout.includes("survived-write"), r.stdout);
      assert.deepEqual(r.last, oomLast);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: four processes of 60 MB each under a 128 MB MemoryMax are counted together",
  { skip: !HAVE_PERL },
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const perl = `
        my @kids;
        for (1..4) {
          my $p = fork;
          if ($p == 0) { my $m = ""; vec($m, ${60 * MIB} - 1, 8) = 1; sleep 3; exit 0 }
          push @kids, $p;
        }
        waitpid($_, 0) for @kids;
        print "all-finished\\n";
      `.replace(/\n\s*/g, " ");
      const r = await runScript(
        w,
        root,
        `perl -e '${perl.replaceAll("'", "'\\''")}'`,
        { limits: { memoryMaxBytes: 128 * MIB } },
      );
      assert.equal(r.code, 1, r.stdout + r.stderr);
      assert.deepEqual(r.last, oomLast);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: a parent that exits 0 after its child was OOM-killed is still 1 with oom; nothing is left and the slot is free",
  { skip: !HAVE_PERL },
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const scopesBefore = new Set(userUnits("--type=scope"));
      const r = await runScript(
        w,
        root,
        `sleep 3604.2 & sh -c 'perl -e "\\$x = q(x) x ${256 * MIB}"'; echo parent-continued; exit 0`,
        { limits: { memoryMaxBytes: 64 * MIB }, slots: 1 },
      );
      assert.equal(r.code, 1, r.stdout + r.stderr);
      assert.deepEqual(r.last, oomLast);
      assert.equal(
        await waitFor(() => procsWith("3604.2").length === 0, 5000),
        true,
        "a sandbox process survived",
      );
      assert.equal(
        await waitFor(
          () => userUnits("--type=scope").every((n) => scopesBefore.has(n)),
          5000,
        ),
        true,
        "a scope of this run is still there",
      );
      // the failed-unit list holds no scope of this run (--collect)
      assert.deepEqual(
        userUnits("--state=failed").filter((n) => !scopesBefore.has(n)),
        [],
      );
      // the one slot is free again
      const next = await runScript(w, root, "true", { slots: 1 });
      assert.equal(next.code, 0, next.stderr);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: a real scope runs the script (0) and the sandbox sees neither XDG_RUNTIME_DIR nor DBUS_SESSION_BUS_ADDRESS",
  async () => {
    const w = world();
    try {
      // the test world hands the real values to offload-run (see world())
      assert.ok("XDG_RUNTIME_DIR" in w.env);
      const root = checkRepo(w);
      const r = await runScript(w, root, "env");
      assert.equal(r.code, 0, r.stderr);
      assert.ok(!r.stdout.includes("XDG_RUNTIME_DIR"), r.stdout);
      assert.ok(!r.stdout.includes("DBUS_SESSION_BUS_ADDRESS"), r.stdout);
      assert.deepEqual(r.last, { code: 0, reason: "pass", notes: [] });
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: a failing systemd-run is 70, with no unsandboxed run",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(w, root, "echo ran-anyway", {
        exes: { "systemd-run": "/usr/bin/false" },
      });
      assert.equal(r.code, 70);
      assert.ok(!r.stdout.includes("ran-anyway"));
      assert.equal(r.last.reason, "rejected");
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest("T4: a user manager that cannot be reached is 70", async () => {
  const w = world();
  try {
    const root = checkRepo(w);
    const r = await runScript(w, root, "echo ran-anyway", {
      env: {
        ...w.env,
        XDG_RUNTIME_DIR: join(w.base, "no-runtime-dir"),
        DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(w.base, "no-bus")}`,
      },
    });
    assert.equal(r.code, 70, r.stderr);
    assert.ok(!r.stdout.includes("ran-anyway"));
    assert.equal(r.last.reason, "rejected");
  } finally {
    w.cleanup();
  }
});

sandboxTest("T4: without systemd-run on PATH the run is 70", async () => {
  const w = world();
  try {
    const root = checkRepo(w);
    const bin = join(w.base, "bin");
    mkdirSync(bin);
    for (const name of ["bwrap", "unshare", "setpriv", "flock", "git"]) {
      symlinkSync(
        realpathSync(execFileSync("which", [name]).toString().trim()),
        join(bin, name),
      );
    }
    const r = await sbx(w, root, ["ls"], { env: { ...w.env, PATH: bin } });
    assert.equal(r.code, 70, r.stderr);
    assert.match(r.stderr, /systemd-run が見つからない/);
  } finally {
    w.cleanup();
  }
});

sandboxTest(
  "T4: the core size is a soft limit of 0; the script may raise it up to the hard limit",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(
        w,
        root,
        "echo soft=$(ulimit -Sc); ulimit -c 1024; echo st=$?; echo now=$(ulimit -Sc)",
      );
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /soft=0\n/);
      assert.match(r.stdout, /st=0\n/);
      assert.match(r.stdout, /now=1024\n/);
    } finally {
      w.cleanup();
    }
  },
);

// offload-run resolves pnpm through `mise which`, as a shell function cannot be run.
const HAVE_PNPM_BIN =
  spawnSync("mise", ["which", "pnpm"], { stdio: "ignore" }).status === 0;
sandboxTest(
  "T4: pnpm_config_pm_on_fail=ignore reaches the sandbox for pnpm and not for bun",
  { skip: !HAVE_PNPM_BIN },
  async () => {
    const w = world();
    try {
      const pnpmRoot = w.repo("p", {
        "package.json": JSON.stringify({ scripts: { test: "true" } }),
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      });
      const viaPnpm = await runScript(
        w,
        pnpmRoot,
        "echo pm=[$pnpm_config_pm_on_fail]",
      );
      assert.equal(viaPnpm.code, 0, viaPnpm.stderr);
      assert.match(viaPnpm.stdout, /pm=\[ignore\]/);
      const bunRoot = checkRepo(w);
      const viaBun = await runScript(
        w,
        bunRoot,
        "echo pm=[$pnpm_config_pm_on_fail]",
      );
      assert.match(viaBun.stdout, /pm=\[\]/);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: the file size limit stops a big write and names the signal",
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(
        w,
        root,
        `head -c ${2 * MIB} /dev/zero > big; st=$?; echo size=$(wc -c < big); exit $st`,
        { limits: { maxFileBytes: 1 * MIB } },
      );
      assert.equal(r.code, 1);
      assert.ok(created(r.stdout, "size") <= 1 * MIB, r.stdout);
      assert.match(r.stderr, /SIGXFSZ/);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T4: the open file limit stops opening",
  { skip: !HAVE_PERL },
  async () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const r = await runScript(
        w,
        root,
        `perl -e 'my @f; for(1..200){ open(my $h,"<","/etc/passwd") or last; push @f,$h } print "opened=".scalar(@f)."\\n"; exit(@f < 200 ? 1 : 0)'`,
        { limits: { maxOpenFiles: 64 } },
      );
      assert.equal(r.code, 1);
      assert.ok(created(r.stdout, "opened") <= 64, r.stdout);
    } finally {
      w.cleanup();
    }
  },
);

// ---- the entrance as a process -----------------------------------------------

const hasBun =
  spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;

test(
  "T1: grep with no match exits 1 and the last line says passthrough",
  { skip: probe ?? false },
  () => {
    const w = world();
    try {
      const root = checkRepo(w);
      const none = run(w, root, "grep", "-r", "nomatch-xyz", ".");
      assert.equal(none.status, 1, none.stderr);
      assert.deepEqual(parseResultLine(none.stderr), {
        code: 1,
        reason: "passthrough",
        notes: [],
      });
      const err = run(w, root, "grep", "-r", "foo", "nonexistent-dir");
      assert.equal(err.status, 2);
      assert.deepEqual(parseResultLine(err.stderr)?.reason, "passthrough");
    } finally {
      w.cleanup();
    }
  },
);

test(
  "T4: the entrance runs a check script with the default limits",
  { skip: probe ?? !hasBun },
  () => {
    const w = world();
    try {
      const root = w.repo("r", {
        "package.json": JSON.stringify({
          scripts: { test: "echo ran-in-sandbox" },
        }),
        "bun.lock": "",
      });
      const r = run(w, root, "test");
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /ran-in-sandbox/);
      assert.deepEqual(parseResultLine(r.stderr), {
        code: 0,
        reason: "pass",
        notes: [],
      });
      assert.deepEqual(readdirSync(w.tmp), []);
    } finally {
      w.cleanup();
    }
  },
);

const REPO_ROOT = join(import.meta.dirname, "../..");
test(
  "T4: this repo's lint runs oxlint to its end inside the scope (no SIGABRT from a memory limit)",
  { skip: probe ?? !hasBun, timeout: 240_000 },
  () => {
    const w = world();
    try {
      const r = spawnSync(process.execPath, [ENTRY, "lint"], {
        cwd: REPO_ROOT,
        env: w.env,
        encoding: "utf8",
        timeout: 200_000,
      });
      const text = r.stdout + r.stderr;
      // lint:shell needs mise, which the sandbox does not show, so the whole
      // script can end 1; what matters is that oxlint was not aborted
      assert.ok(
        [0, 1].includes(r.status),
        `${r.status}: ${r.stderr.slice(-400)}`,
      );
      assert.match(text, /oxlint/);
      assert.ok(
        !/SIGABRT|Aborted|core dumped|exit(ed)? (with code )?134/.test(text),
        text.slice(-600),
      );
      assert.equal(parseResultLine(r.stderr)?.notes.includes("oom"), false);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T5: npm, with no lockfile, starts inside the sandbox",
  async () => {
    const w = world();
    try {
      const root = w.repo("r", {
        "package.json": JSON.stringify({ scripts: { test: "echo npm-ran" } }),
      });
      const r = await sbx(w, root, ["test"]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /npm-ran/);
    } finally {
      w.cleanup();
    }
  },
);

const hasPnpm =
  spawnSync("pnpm", ["--version"], { stdio: "ignore" }).status === 0;
test(
  "T5: pnpm starts inside the sandbox and its script's code comes back",
  { skip: probe ?? !hasPnpm },
  async () => {
    const w = world();
    try {
      const root = w.repo("r", {
        "package.json": JSON.stringify({ scripts: { typecheck: "exit 3" } }),
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      });
      const r = await sbx(w, root, ["typecheck"]);
      assert.equal(r.code, 1, r.stderr);
      assert.match(r.stderr, /script の終了コード: 3/);
    } finally {
      w.cleanup();
    }
  },
);

for (const [label, exe] of [
  ["node", process.execPath],
  ["bun", "bun"],
]) {
  test(
    `T4: killing the ${label} entrance leaves no sandbox process and frees the slot`,
    { skip: probe ?? (label === "bun" && !hasBun) },
    async () => {
      const w = world();
      try {
        const marker = label === "node" ? "3602.7" : "3602.8";
        const root = w.repo("r", {
          "package.json": JSON.stringify({
            scripts: { test: `sleep ${marker}` },
          }),
          "bun.lock": "",
        });
        const child = spawn(exe, [ENTRY, "test"], {
          cwd: root,
          env: w.env,
          stdio: "ignore",
        });
        assert.equal(
          await waitFor(() => procsWith(marker).length > 0, 10_000),
          true,
        );
        child.kill("SIGKILL");
        assert.equal(
          await waitFor(() => procsWith(marker).length === 0, 5000),
          true,
          "sleep survived",
        );
        const lock = join(w.home, ".local/state/offload-run/slot-0.lock");
        assert.equal(
          await waitFor(
            () => spawnSync("flock", ["-n", lock, "true"]).status === 0,
            3000,
          ),
          true,
          "slot not released",
        );
      } finally {
        w.cleanup();
      }
    },
  );
}

test(
  "T4: SIGTERM stops the sandbox, removes the temp dirs and exits 70",
  { skip: probe ?? false },
  async () => {
    const w = world();
    try {
      const root = w.repo("r", {
        "package.json": JSON.stringify({ scripts: { test: "sleep 3603.1" } }),
        "bun.lock": "",
      });
      const child = spawn(process.execPath, [ENTRY, "test"], {
        cwd: root,
        env: w.env,
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (c) => (stderr += c));
      const exited = new Promise((resolve) => child.once("close", resolve));
      assert.equal(
        await waitFor(() => procsWith("3603.1").length > 0, 10_000),
        true,
      );
      child.kill("SIGTERM");
      assert.equal(await exited, 70, stderr);
      assert.equal(parseResultLine(stderr)?.reason, "rejected");
      assert.equal(
        await waitFor(() => procsWith("3603.1").length === 0, 5000),
        true,
      );
      assert.deepEqual(readdirSync(w.tmp), []);
    } finally {
      w.cleanup();
    }
  },
);

// ---- T6: fmt, fmt-diff ---------------------------------------------------------

/** A repo with a `format` script (replaced by `inject.command`) and the given files. */
function fmtRepo(w, files = {}) {
  return w.repo("r", {
    "package.json": JSON.stringify({
      scripts: { format: "true", test: "true" },
    }),
    "bun.lock": "",
    ...files,
  });
}

/** Run `fmt` (or `fmt-diff`) with `script` as the format command. */
function fmt(w, root, script, extra = {}, sub = "fmt") {
  return sbx(w, root, [sub], {
    ...extra,
    inject: { ...extra.inject, command: SH(script) },
  });
}

const read = (root, rel) => readFileSync(join(root, rel), "utf8");
const strays = (root) =>
  execFileSync("find", [
    root,
    "-name",
    ".offload-run-*.tmp",
    "-not",
    "-path",
    "*/.git/*",
  ])
    .toString()
    .trim();

sandboxTest(
  "T6: fmt writes a formatted file back through a new inode",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a  =1", "b.ts": "b = 2\n" });
      const ino = lstatSync(join(root, "a.ts")).ino;
      const r = await fmt(w, root, "printf 'a = 1\\n' > a.ts");
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.last, { code: 0, reason: "pass", notes: [] });
      assert.equal(read(root, "a.ts"), "a = 1\n");
      assert.notEqual(lstatSync(join(root, "a.ts")).ino, ino);
      assert.equal(read(root, "b.ts"), "b = 2\n");
      assert.equal(strays(root), "");
      assert.deepEqual(readdirSync(w.tmp), []);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest("T6: a format that fails writes nothing back", async () => {
  const w = world();
  try {
    const root = fmtRepo(w, { "a.ts": "a  =1" });
    const r = await fmt(w, root, "printf 'half' > a.ts; exit 3");
    assert.equal(r.code, 1, r.stderr);
    assert.equal(read(root, "a.ts"), "a  =1");
  } finally {
    w.cleanup();
  }
});

sandboxTest(
  "T6: a changed package.json is 71 and the tree stays as it was",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a  =1" });
      const pkg = read(root, "package.json");
      const r = await fmt(
        w,
        root,
        "printf 'a = 1\\n' > a.ts; printf '{\"x\":1}' > package.json",
      );
      assert.equal(r.code, 71, r.stderr);
      assert.deepEqual(r.last, { code: 71, reason: "edit-deny", notes: [] });
      assert.match(r.stderr, /package\.json/);
      assert.equal(read(root, "a.ts"), "a  =1");
      assert.equal(read(root, "package.json"), pkg);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: a new file under .github/workflows is 71 and is not created",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a  =1" });
      const r = await fmt(
        w,
        root,
        "printf 'a = 1\\n' > a.ts; mkdir -p .github/workflows; printf 'on: x' > .github/workflows/x.yml",
      );
      assert.equal(r.code, 71, r.stderr);
      assert.equal(existsSync(join(root, ".github")), false);
      assert.equal(read(root, "a.ts"), "a  =1");
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: a file edited in the tree while the format ran is left alone; the rest is written; 72",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a  =1", "b.ts": "b  =2" });
      const r = await fmt(
        w,
        root,
        "printf 'a = 1\\n' > a.ts; printf 'b = 2\\n' > b.ts",
        {
          inject: {
            beforeWriteBack: (tree) =>
              writeFileSync(join(tree, "a.ts"), "mine"),
          },
        },
      );
      assert.equal(r.code, 72, r.stderr);
      assert.deepEqual(r.last, { code: 72, reason: "incomplete", notes: [] });
      assert.match(r.stderr, /a\.ts/);
      assert.equal(read(root, "a.ts"), "mine");
      assert.equal(read(root, "b.ts"), "b = 2\n");
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: a new file never overwrites one made in the tree meanwhile",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a" });
      const r = await fmt(w, root, "printf 'new' > b.ts", {
        inject: {
          beforeWriteBack: (tree) => writeFileSync(join(tree, "b.ts"), "mine"),
        },
      });
      assert.equal(r.code, 72, r.stderr);
      assert.equal(read(root, "b.ts"), "mine");
      assert.match(r.stderr, /b\.ts/);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: a symlink the format made is reported unread; fmt-diff shows no host content and is 72",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a  =1" });
      const script = "printf 'a = 1\\n' > a.ts; ln -s /etc/hostname leak.txt";
      const hostname = readFileSync("/etc/hostname", "utf8").trim();
      const d = await fmt(w, root, script, {}, "fmt-diff");
      assert.equal(d.code, 72, d.stderr);
      assert.match(d.stderr, /leak\.txt/);
      assert.ok(!d.stdout.includes(hostname) || hostname === "");
      assert.match(d.stdout, /a\.ts/);
      const f = await fmt(w, root, script);
      assert.equal(f.code, 72, f.stderr);
      assert.match(f.stderr, /leak\.txt/);
      assert.equal(read(root, "a.ts"), "a = 1\n");
      assert.equal(existsSync(join(root, "leak.txt")), false);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: fmt-diff prints a unified diff and changes nothing",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a  =1\n", "old.ts": "gone\n" });
      const r = await fmt(
        w,
        root,
        "printf 'a = 1\\n' > a.ts; printf 'fresh\\n' > c.ts; rm old.ts",
        {},
        "fmt-diff",
      );
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(r.last, { code: 0, reason: "pass", notes: [] });
      assert.match(r.stdout, /^--- a\/a\.ts$/m);
      assert.match(r.stdout, /^\+\+\+ b\/a\.ts$/m);
      assert.match(r.stdout, /^-a {2}=1$/m);
      assert.match(r.stdout, /^\+a = 1$/m);
      assert.match(r.stdout, /^--- \/dev\/null$/m);
      assert.match(r.stdout, /^\+\+\+ b\/c\.ts$/m);
      assert.match(r.stdout, /^\+\+\+ \/dev\/null$/m);
      assert.equal(read(root, "a.ts"), "a  =1\n");
      assert.equal(existsSync(join(root, "c.ts")), false);
      assert.equal(existsSync(join(root, "old.ts")), true);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: fmt-diff omits a binary change, says so and is 72",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a  =1\n", "img.bin": "x" });
      const r = await fmt(
        w,
        root,
        "printf 'a = 1\\n' > a.ts; printf 'a\\000b' > img.bin",
        {},
        "fmt-diff",
      );
      assert.equal(r.code, 72, r.stderr);
      assert.match(r.stderr, /img\.bin/);
      assert.match(r.stdout, /a\.ts/);
      assert.ok(!r.stdout.includes("img.bin"));
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: fmt-diff with an edit-deny change is 71 and prints no diff",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a  =1\n" });
      const r = await fmt(
        w,
        root,
        "printf 'a = 1\\n' > a.ts; printf '{}' > package.json",
        {},
        "fmt-diff",
      );
      assert.equal(r.code, 71, r.stderr);
      assert.equal(r.stdout, "");
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: a timeout discards the work area: 124, nothing written, no diff",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a  =1\n" });
      const pkg = read(root, "package.json");
      for (const sub of ["fmt", "fmt-diff"]) {
        const r = await fmt(
          w,
          root,
          "printf 'a = 1\\n' > a.ts; printf '{}' > package.json; sleep 5",
          { limits: { timeMs: 1500 } },
          sub,
        );
        assert.equal(r.code, 124, r.stderr);
        assert.deepEqual(r.last, { code: 124, reason: "timeout", notes: [] });
        assert.equal(r.stdout, "");
      }
      assert.equal(read(root, "a.ts"), "a  =1\n");
      assert.equal(read(root, "package.json"), pkg);
      assert.deepEqual(readdirSync(w.tmp), []);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: a directory swapped for a symlink out of the tree during the run is not written through",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "src/a.ts": "a  =1\n" });
      const outside = join(w.base, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "a.ts"), "a  =1\n");
      const r = await fmt(w, root, "printf 'a = 1\\n' > src/a.ts", {
        inject: {
          beforeWriteBack: (tree) => {
            rmSync(join(tree, "src"), { recursive: true });
            symlinkSync(outside, join(tree, "src"));
          },
        },
      });
      assert.equal(r.code, 72, r.stderr);
      assert.match(r.stderr, /src\/a\.ts/);
      assert.equal(read(outside, "a.ts"), "a  =1\n");
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: a parent swapped for a symlink out of the tree after the check writes nothing outside",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "src/a.ts": "a  =1\n" });
      const outside = join(w.base, "outside");
      mkdirSync(outside);
      writeFileSync(join(outside, "a.ts"), "a  =1\n");
      const r = await fmt(w, root, "printf 'a = 1\\n' > src/a.ts", {
        inject: {
          swapAfterParentCheck: [{ path: "src/a.ts", linkTo: outside }],
        },
      });
      assert.equal(r.code, 72, r.stderr);
      assert.match(r.stderr, /src\/a\.ts/);
      assert.equal(read(outside, "a.ts"), "a  =1\n");
      assert.deepEqual(readdirSync(outside), ["a.ts"]);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: a parent swapped for a symlink to .github/workflows after the check leaves it unchanged",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, {
        "src/ci.yml": "on: a\n",
        ".github/workflows/ci.yml": "on: a\n",
      });
      const r = await fmt(w, root, "printf 'on: b\\n' > src/ci.yml", {
        inject: {
          swapAfterParentCheck: [
            { path: "src/ci.yml", linkTo: ".github/workflows" },
          ],
        },
      });
      assert.equal(r.code, 72, r.stderr);
      assert.match(r.stderr, /src\/ci\.yml/);
      assert.equal(read(root, ".github/workflows/ci.yml"), "on: a\n");
      assert.deepEqual(readdirSync(join(root, ".github/workflows")), [
        "ci.yml",
      ]);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: a parent swapped for a symlink to .git after the check leaves .git/config unchanged",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, {});
      const config = read(root, ".git/config");
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src/config"), config);
      const r = await fmt(w, root, "printf 'changed\\n' > src/config", {
        inject: {
          swapAfterParentCheck: [{ path: "src/config", linkTo: ".git" }],
        },
      });
      assert.equal(r.code, 72, r.stderr);
      assert.equal(read(root, ".git/config"), config);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "T6: a tree file with hard link count 2 stops fmt before any sandbox: 70",
  async () => {
    const w = world();
    try {
      const root = fmtRepo(w, { "a.ts": "a", "x.txt": "x" });
      linkSync(join(root, "a.ts"), join(w.base, "twin"));
      const r = await fmt(w, root, "printf 'A' > a.ts");
      assert.equal(r.code, 70, r.stderr);
      assert.equal(read(root, "a.ts"), "a");
    } finally {
      w.cleanup();
    }
  },
);
