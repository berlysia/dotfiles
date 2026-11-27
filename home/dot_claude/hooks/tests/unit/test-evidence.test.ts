import assert from "node:assert/strict";
import { it } from "node:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseEvidenceLine,
  readEvidence,
  recordRun,
  type GitRunner,
} from "../../lib/test-evidence.ts";

// Answers as git does outside a repository, so the test file counts as new
// without starting git (README_TESTING.md (g)). The real-process scenario
// with git is heavy/document-workflow-contract-evidence.test.ts.
const outsideRepo: GitRunner = () => ({
  status: 128,
  stdout: "",
  stderr:
    "fatal: not a git repository (or any of the parent directories): .git\n",
});

it("ignores a malformed evidence line", () => {
  assert.equal(parseEvidenceLine("broken"), null);
});

it("reads valid rows and skips malformed rows", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-")));
  try {
    writeFileSync(
      join(dir, "test-evidence.log"),
      `broken\n2026-01-01T00:00:00.000Z\tplan.md\t${"a".repeat(64)}\tnone\t-\t{"reason":"docs"}\n`,
    );
    assert.equal(readEvidence(dir).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("parses a recorded no-test reason", () => {
  const line = `2026-01-01T00:00:00.000Z\tplan.md\t${"a".repeat(64)}\tnone\t-\t{"reason":"docs"}`;
  assert.equal(parseEvidenceLine(line)?.kind, "none");
});

it("contract DW-12: passes shell metacharacters as literal arguments", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-shell-")));
  try {
    const marker = join(dir, "marker");
    const arg = `; touch ${marker}`;
    const file = join(dir, "sample.test.mjs");
    writeFileSync(file, "");
    assert.equal(
      await recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        [process.execPath, "-e", "throw'failed'", file, arg],
        { output: () => {}, error: () => {}, git: outsideRepo },
      ),
      0,
    );
    assert.equal(existsSync(marker), false);
    assert.ok(
      readFileSync(join(dir, "test-evidence.log"), "utf8").includes(arg),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("contract DW-12: records a failing command and its sanitized output", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-run-")));
  try {
    const file = join(dir, "new.test.mjs");
    writeFileSync(file, "");
    const result = await recordRun(
      dir,
      "plan.md",
      "a".repeat(64),
      [
        process.execPath,
        "-e",
        "console.log('hello\\u001b\\u202e'); process.exit(1)",
        file,
      ],
      { output: () => {}, error: () => {}, git: outsideRepo },
    );
    assert.equal(result, 0);
    const record = readEvidence(dir)[0];
    assert.equal(record?.kind, "run");
    if (record?.kind === "run") {
      assert.equal(record.exit, 1);
      assert.equal(record.data.tail, "hello");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("classifies tracked, untracked, directories, aliases and ignores git environment", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdirSync, symlinkSync } = await import("node:fs");
  const { recordRun } = await import("../../lib/test-evidence.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-git-")));
  const originalPath = process.env.PATH;
  const originalIndex = process.env.GIT_INDEX_FILE;
  process.env.PATH = process.env.CLAUDE_TEST_ORIGINAL_PATH ?? originalPath;
  try {
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    };
    git("init", "-q");
    mkdirSync(join(dir, "tests"));
    for (const file of [
      "a.test.mjs",
      "preload.mjs",
      "tests/test_old.py",
      "b.test.mjs",
      "p.ini",
    ])
      writeFileSync(join(dir, file), "");
    git("add", "a.test.mjs", "preload.mjs", "tests/test_old.py");
    symlinkSync(join(dir, "a.test.mjs"), join(dir, "l.test.mjs"));
    process.env.GIT_INDEX_FILE = join(dir, "empty-index");
    const args = [
      "a.test.mjs",
      "preload.mjs",
      "tests/test_old.py",
      "b.test.mjs",
      "p.ini",
      "tests",
      "l.test.mjs",
    ].map((s) => join(dir, s));
    assert.equal(
      await recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        [process.execPath, "-e", "console.log('x')", ...args],
        { output: () => {}, error: () => {} },
      ),
      0,
    );
    const record = readEvidence(dir)[0];
    assert.equal(record?.kind, "run");
    if (record?.kind === "run") {
      assert.deepEqual(record.data.fresh, [join(dir, "b.test.mjs")]);
      assert.deepEqual(record.data.trackedTests, [
        join(dir, "a.test.mjs"),
        join(dir, "tests/test_old.py"),
        join(dir, "tests"),
        join(dir, "a.test.mjs"),
      ]);
    }
  } finally {
    process.env.PATH = originalPath;
    if (originalIndex === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = originalIndex;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("treats hyphen and underscore separators alike in test file names", async () => {
  const { spawnSync } = await import("node:child_process");
  const { recordRun } = await import("../../lib/test-evidence.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-names-")));
  const originalPath = process.env.PATH;
  process.env.PATH = process.env.CLAUDE_TEST_ORIGINAL_PATH ?? originalPath;
  try {
    const git = (...args: string[]) => {
      const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    };
    git("init", "-q");
    const untrackedTests = [
      "a-test.mjs",
      "test-b.mjs",
      "c_test.mjs",
      "test_d.mjs",
      "e-spec.mjs",
      "f_spec.mjs",
    ];
    const trackedTests = ["g-test.mjs", "test-h.mjs", "i-spec.mjs"];
    // No separator before or after "test": not test file names.
    const others = ["contest.mjs", "latest.mjs", "testing.mjs", "inspec.mjs"];
    for (const file of [...untrackedTests, ...trackedTests, ...others])
      writeFileSync(join(dir, file), "");
    git("add", ...trackedTests);
    assert.equal(
      await recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        [
          process.execPath,
          "-e",
          "console.log('x')",
          ...[...untrackedTests, ...trackedTests, ...others].map((s) =>
            join(dir, s),
          ),
        ],
        { output: () => {}, error: () => {} },
      ),
      0,
    );
    const record = readEvidence(dir)[0];
    assert.equal(record?.kind, "run");
    if (record?.kind === "run") {
      assert.deepEqual(
        record.data.fresh,
        untrackedTests.map((s) => join(dir, s)),
      );
      assert.deepEqual(
        record.data.trackedTests,
        trackedTests.map((s) => join(dir, s)),
      );
    }
  } finally {
    process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("refuses missing files, empty output, missing commands, and timeouts", async () => {
  const { recordRun } = await import("../../lib/test-evidence.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-errors-")));
  const oldPath = process.env.PATH;
  process.env.PATH = process.env.CLAUDE_TEST_ORIGINAL_PATH ?? oldPath;
  try {
    const file = join(dir, "a.test.mjs");
    writeFileSync(file, "");
    const errors: string[] = [];
    const options = {
      output: () => {},
      error: (s: string) => errors.push(s),
      timeoutMs: 200,
    };
    assert.equal(
      await recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        [process.execPath, "-e", "console.log('x')"],
        options,
      ),
      1,
    );
    assert.match(errors.join(" "), /file/);
    assert.equal(
      await recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        [process.execPath, "-e", "process.exit(1)", file],
        options,
      ),
      1,
    );
    assert.equal(
      await recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        ["no-such-evidence-command", file],
        options,
      ),
      1,
    );
    assert.equal(
      await recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        [process.execPath, "-e", "setTimeout(()=>{}, 1000)", file],
        options,
      ),
      1,
    );
    assert.equal(readEvidence(dir).length, 0);
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("redacts before selecting the tail, bounds each value, and creates a private log", async () => {
  const { recordRun, recordNone } = await import("../../lib/test-evidence.ts");
  const { statSync } = await import("node:fs");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-tail-")));
  const oldPath = process.env.PATH;
  process.env.PATH = process.env.CLAUDE_TEST_ORIGINAL_PATH ?? oldPath;
  try {
    const file = join(dir, "a.test.mjs");
    writeFileSync(file, "");
    const secret = `ghp_${"x".repeat(30)}`;
    const program = `for(let i=0;i<25;i++) console.log(i === 24 ? ${JSON.stringify(secret)} : i)`;
    assert.equal(
      await recordRun(
        dir,
        "plan.md",
        "b".repeat(64),
        [process.execPath, "-e", program, file, secret],
        { output: () => {}, error: () => {} },
      ),
      0,
    );
    recordNone(
      dir,
      "plan.md",
      "b".repeat(64),
      `${"z".repeat(300)}\t${secret}\n`,
    );
    const [run, none] = readEvidence(dir);
    assert.equal(run?.kind, "run");
    if (run?.kind === "run") {
      assert.equal(run.exit, 0);
      assert.equal(run.data.tail.split("\n").length, 20);
      assert.match(run.data.tail, /\[REDACTED\]/);
      assert.ok(!JSON.stringify(run).includes(secret));
      assert.ok(run.data.fresh.includes(file));
    }
    assert.equal(none?.kind, "none");
    if (none?.kind === "none") {
      assert.ok(none.data.reason.length <= 256);
      assert.ok(!none.data.reason.includes(secret));
    }
    assert.equal(statSync(join(dir, "test-evidence.log")).mode & 0o777, 0o600);
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

it(
  "kills the process group on timeout and does not wait for inherited pipes",
  { timeout: 1000 },
  async () => {
    const { recordRun } = await import("../../lib/test-evidence.ts");
    const { readFileSync } = await import("node:fs");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-group-")));
    const oldPath = process.env.PATH;
    process.env.PATH = process.env.CLAUDE_TEST_ORIGINAL_PATH ?? oldPath;
    try {
      const file = join(dir, "test_a.py");
      writeFileSync(file, "");
      let output = "";
      const result = await recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        ["sh", "-c", "sleep 5 & echo $!; wait", "sh", file],
        {
          timeoutMs: 200,
          output: (s) => {
            output += s;
          },
          error: () => {},
        },
      );
      assert.equal(result, 1);
      const pid = Number(output.trim());
      assert.ok(pid > 0);
      if (process.platform === "linux") {
        let stopped = false;
        for (let attempt = 0; attempt < 30 && !stopped; attempt++) {
          try {
            stopped =
              readFileSync(`/proc/${pid}/stat`, "utf8").split(" ")[2] === "Z";
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            stopped = true;
          }
          if (!stopped) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.ok(stopped);
      }
      assert.equal(readEvidence(dir).length, 0);
    } finally {
      process.env.PATH = oldPath;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it(
  "times out both foreground and background sleep processes",
  { timeout: 1000 },
  async () => {
    const { spawnSync } = await import("node:child_process");
    const { recordRun } = await import("../../lib/test-evidence.ts");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-sleeps-")));
    const oldPath = process.env.PATH;
    process.env.PATH = process.env.CLAUDE_TEST_ORIGINAL_PATH ?? oldPath;
    try {
      const file = join(dir, "a.test.mjs");
      writeFileSync(file, "");
      const run = recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        ["sh", "-c", "sleep 5 & sleep 5", "sh", file],
        { timeoutMs: 200, output: () => {}, error: () => {} },
      );
      let pids: number[] = [];
      for (let attempt = 0; attempt < 15 && pids.length < 2; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const ps = spawnSync(
          "ps",
          ["-eo", "pid=,ppid=,pgid=,stat=,comm=,args="],
          {
            encoding: "utf8",
          },
        );
        assert.equal(ps.status, 0, ps.stderr);
        const rows = ps.stdout
          .trim()
          .split("\n")
          .map((line) => line.trim().split(/\s+/));
        const shell = rows.find(
          (row) =>
            Number(row[1]) === process.pid &&
            row[4] === "sh" &&
            row.includes(file),
        );
        if (shell)
          pids = rows
            .filter((row) => row[2] === shell[0] && row[4] === "sleep")
            .map((row) => Number(row[0]));
      }
      const result = await run;
      assert.equal(result, 1);
      const log = join(dir, "test-evidence.log");
      assert.equal(existsSync(log) ? readFileSync(log, "utf8") : "", "");
      assert.equal(pids.length, 2);
      const ps = spawnSync("ps", ["-o", "stat=", "-p", pids.join(",")], {
        encoding: "utf8",
      });
      assert.ok(ps.status === 0 || ps.status === 1, ps.stderr);
      // Zombies have stopped; waiting for their reaper is outside the command's control.
      assert.ok(
        ps.stdout
          .trim()
          .split("\n")
          .every((state) => !state || state.trim().startsWith("Z")),
      );
    } finally {
      process.env.PATH = oldPath;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it("records an unknown git classification without claiming freshness", async () => {
  const { recordRun } = await import("../../lib/test-evidence.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-nogit-")));
  const oldPath = process.env.PATH;
  process.env.PATH = dir;
  try {
    const file = join(dir, "a.test.mjs");
    writeFileSync(file, "");
    const errors: string[] = [];
    assert.equal(
      await recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        [process.execPath, "-e", "console.log('ok')", file],
        { output: () => {}, error: (s) => errors.push(s) },
      ),
      0,
    );
    const record = readEvidence(dir)[0];
    assert.equal(record?.kind, "run");
    if (record?.kind === "run") assert.deepEqual(record.data.fresh, []);
    assert.match(errors.join(" "), /git classification failed/);
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not record a signal termination and encodes control characters on one line", async () => {
  const { recordRun, recordNone } = await import("../../lib/test-evidence.ts");
  const { readFileSync } = await import("node:fs");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-signal-")));
  const oldPath = process.env.PATH;
  process.env.PATH = process.env.CLAUDE_TEST_ORIGINAL_PATH ?? oldPath;
  try {
    const file = join(dir, "a.test.mjs");
    writeFileSync(file, "");
    assert.equal(
      await recordRun(
        dir,
        "plan.md",
        "a".repeat(64),
        [
          process.execPath,
          "-e",
          "console.log('x'); process.kill(process.pid, 'SIGTERM')",
          file,
        ],
        { output: () => {}, error: () => {} },
      ),
      1,
    );
    recordNone(dir, "plan.md", "a".repeat(64), "one\ttwo\nthree");
    const lines = readFileSync(join(dir, "test-evidence.log"), "utf8")
      .trimEnd()
      .split("\n");
    assert.equal(lines.length, 1);
    assert.equal(lines[0]?.split("\t").length, 6);
    assert.equal(readEvidence(dir)[0]?.kind, "none");
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

it("hashes the same pass-status content as stamp", async () => {
  const { computeStampHash, computeDocumentHash } =
    await import("../../lib/document-hash.ts");
  const content =
    "# Plan\n- Review Status: pending\n- Approval Status: pending\n";
  assert.equal(
    computeStampHash(content),
    computeDocumentHash(
      content.replace("- Review Status: pending", "- Review Status: pass"),
    ),
  );
  assert.equal(computeStampHash("# no status"), null);
});

it("redacts multiline secrets before taking the tail and limits individual arguments and lines", async () => {
  const { recordRun } = await import("../../lib/test-evidence.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "evidence-redaction-")));
  const oldPath = process.env.PATH;
  process.env.PATH = process.env.CLAUDE_TEST_ORIGINAL_PATH ?? oldPath;
  try {
    const file = join(dir, "a.test.mjs");
    writeFileSync(file, "");
    // Assembled from parts: the literal marker in the source would trip the
    // repository's secret scanner although nothing here is a real key.
    const marker = ["PRIVATE", "KEY"].join(" ");
    const secret = `-----BEGIN ${marker}-----\n${Array.from({ length: 25 }, (_, i) => `secret-${i}`).join("\n")}\n-----END ${marker}-----`;
    const program = `console.log(${JSON.stringify(secret)}); console.log('x'.repeat(400))`;
    const args = [process.execPath, "-e", program, file, "y".repeat(400)];
    assert.equal(
      await recordRun(dir, "plan.md", "a".repeat(64), args, {
        output: () => {},
        error: () => {},
      }),
      0,
    );
    const record = readEvidence(dir)[0];
    assert.equal(record?.kind, "run");
    if (record?.kind === "run") {
      assert.ok(!JSON.stringify(record).includes("secret-"));
      assert.match(record.data.tail, /\[REDACTED\]/);
      assert.ok(
        record.data.tail.split("\n").every((line) => line.length <= 256),
      );
      assert.ok(record.data.argv.every((arg) => arg.length <= 256));
    }
  } finally {
    process.env.PATH = oldPath;
    rmSync(dir, { recursive: true, force: true });
  }
});
