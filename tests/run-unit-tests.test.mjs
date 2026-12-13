import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, describe } from "node:test";
import { OS_ONLY, SLOW_ON } from "../scripts/os-only-tests.mjs";
import {
  parseNameStatusZ,
  selectRelatedTests,
} from "../scripts/select-related-tests.mjs";
import { SUITES, suiteFiles } from "../scripts/test-suites.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const PRELOAD = "home/dot_claude/hooks/tests/preload-test-env.mjs";
const OS_TABLE = {
  "tests/linux-only.test.mjs": { os: ["linux"], reason: "uses /proc" },
};

// Entries are NUL-terminated records: "M\0path\0" or "R100\0old\0new\0".
const z = (...records) =>
  records.map((fields) => `${fields.join("\0")}\0`).join("");
const staged = (...paths) => z(...paths.map((path) => ["M", path]));

function memoryFs(files) {
  return (path) => {
    if (!(path in files)) {
      throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    }
    return files[path];
  };
}

const BASE_FILES = {
  [PRELOAD]: 'import "./support/git-shim.mjs";\n',
  "home/dot_claude/hooks/tests/support/git-shim.mjs": "export {};\n",
};

function select(files, nameStatusZ, options = {}) {
  return selectRelatedTests({
    nameStatusZ,
    testFiles: Object.keys(files).filter((path) => path.endsWith(".test.mjs")),
    readFile: memoryFs({ ...BASE_FILES, ...files }),
    platform: "linux",
    osOnly: {},
    ...options,
  });
}

describe("selectRelatedTests", () => {
  test("selects a staged test file itself", () => {
    const result = select(
      { "tests/x.test.mjs": "" },
      staged("tests/x.test.mjs"),
    );
    assert.deepEqual(result.files, ["tests/x.test.mjs"]);
  });

  test("follows imports through two levels", () => {
    const result = select(
      {
        "tests/x.test.mjs": 'import "../lib/a.mjs";',
        "lib/a.mjs": 'import { b } from "./b.mjs";',
        "lib/b.mjs": "export const b = 1;",
      },
      staged("lib/b.mjs"),
    );
    assert.deepEqual(result.files, ["tests/x.test.mjs"]);
  });

  test("follows export-from and string-literal import()", () => {
    const files = {
      "tests/x.test.mjs": 'export * from "../lib/a.mjs";',
      "tests/y.test.mjs": 'await import("../lib/b.mjs");',
      "lib/a.mjs": "",
      "lib/b.mjs": "",
    };
    assert.deepEqual(select(files, staged("lib/a.mjs")).files, [
      "tests/x.test.mjs",
    ]);
    assert.deepEqual(select(files, staged("lib/b.mjs")).files, [
      "tests/y.test.mjs",
    ]);
  });

  test("follows a .js specifier to a .ts source", () => {
    const result = select(
      { "tests/x.test.mjs": 'import "../lib/a.js";', "lib/a.ts": "" },
      staged("lib/a.ts"),
    );
    assert.deepEqual(result.files, ["tests/x.test.mjs"]);
  });

  test("selects by basename found in the test body and records rule (c)", () => {
    const result = select(
      {
        "tests/x.test.mjs": 'join(REPO, "home", "bin", "executable_foo.sh")',
      },
      staged("home/dot_local/bin/executable_foo.sh"),
    );
    assert.deepEqual(result.files, ["tests/x.test.mjs"]);
    assert.deepEqual(result.onlyByBasename, ["tests/x.test.mjs"]);
  });

  test("returns none for an unrelated document", () => {
    const result = select({ "tests/x.test.mjs": "" }, staged("docs/a.md"));
    assert.equal(result.kind, "none");
  });

  test("returns os-excluded with the file and reason when only an other-OS test is selected", () => {
    const result = select(
      { "tests/linux-only.test.mjs": "" },
      staged("tests/linux-only.test.mjs"),
      { platform: "darwin", osOnly: OS_TABLE },
    );
    assert.equal(result.kind, "os-excluded");
    assert.equal(result.excluded[0].file, "tests/linux-only.test.mjs");
    assert.equal(result.excluded[0].reason, "uses /proc");
  });

  test("the real OS table runs the gh-auth tests on darwin", () => {
    const file = "tests/gh-auth-shell.test.mjs";
    const result = selectRelatedTests({
      nameStatusZ: staged(file),
      testFiles: [file],
      readFile: memoryFs({ ...BASE_FILES, [file]: "" }),
      platform: "darwin",
      osOnly: OS_ONLY,
    });
    assert.equal(result.kind, "run");
    assert.deepEqual(result.files, [file]);
  });

  test("runs exactly at the limit and gives up one above it", () => {
    const files = {
      "tests/a.test.mjs": "",
      "tests/b.test.mjs": "",
      "tests/c.test.mjs": "",
    };
    const two = select(files, staged("tests/a.test.mjs", "tests/b.test.mjs"), {
      limit: 2,
    });
    assert.equal(two.kind, "run");
    const three = select(
      files,
      staged("tests/a.test.mjs", "tests/b.test.mjs", "tests/c.test.mjs"),
      { limit: 2 },
    );
    assert.equal(three.kind, "over-limit");
    assert.equal(three.count, 3);
  });

  const GLOBAL_PATHS = [
    "scripts/run-unit-tests.mjs",
    "scripts/select-related-tests.mjs",
    "scripts/os-only-tests.mjs",
    "scripts/run-tests.mjs",
    "scripts/test-suites.mjs",
    PRELOAD,
    "home/dot_claude/hooks/tests/support/git-shim.mjs",
    "package.json",
    "bun.lock",
    "bunfig.toml",
    "tsconfig.json",
  ];
  for (const path of GLOBAL_PATHS) {
    test(`staging ${path} is over-limit`, () => {
      const result = select({ "tests/x.test.mjs": "" }, staged(path));
      assert.equal(result.kind, "over-limit");
      assert.equal(result.path, path);
    });
  }

  test("a deleted imported source selects the importer", () => {
    const result = select(
      { "tests/x.test.mjs": 'import "../lib/gone.mjs";' },
      z(["D", "lib/gone.mjs"]),
    );
    assert.deepEqual(result.files, ["tests/x.test.mjs"]);
  });

  test("a renamed source matches by its old path", () => {
    const result = select(
      { "tests/a.test.mjs": 'import "../lib/old.mjs";', "lib/new.mjs": "" },
      z(["R100", "lib/old.mjs", "lib/new.mjs"]),
    );
    assert.deepEqual(result.files, ["tests/a.test.mjs"]);
  });

  test("a copied source matches by its old path", () => {
    const result = select(
      { "tests/a.test.mjs": 'import "../lib/old.mjs";', "lib/new.mjs": "" },
      z(["C100", "lib/old.mjs", "lib/new.mjs"]),
    );
    assert.deepEqual(result.files, ["tests/a.test.mjs"]);
  });

  test("a rename target matches by basename in another test body", () => {
    const result = select(
      { "tests/b.test.mjs": 'const name = "new-name.mjs";' },
      z(["R100", "lib/other.mjs", "lib/new-name.mjs"]),
    );
    assert.deepEqual(result.files, ["tests/b.test.mjs"]);
  });

  test("paths with spaces and newlines survive the NUL-separated input", () => {
    const result = select(
      { "tests/x.test.mjs": 'import "../dir/a b.mjs";' },
      staged("dir/a b.mjs"),
    );
    assert.deepEqual(result.files, ["tests/x.test.mjs"]);
    assert.deepEqual(parseNameStatusZ(staged("dir/a\nb.mjs")), [
      "dir/a\nb.mjs",
    ]);
  });

  test("an unreadable file in the closure is over-limit with the reason", () => {
    const files = {
      "tests/x.test.mjs": 'import "../lib/a.mjs";',
      "lib/a.mjs": "",
    };
    const result = selectRelatedTests({
      nameStatusZ: staged("docs/a.md"),
      testFiles: ["tests/x.test.mjs"],
      readFile: (path) => {
        if (path === "lib/a.mjs") throw new Error("EACCES lib/a.mjs");
        return memoryFs({ ...BASE_FILES, ...files })(path);
      },
      platform: "linux",
      osOnly: {},
    });
    assert.equal(result.kind, "over-limit");
    assert.match(result.reason, /EACCES lib\/a\.mjs/);
  });

  test("a malformed record is over-limit, not a full run", () => {
    const result = select({ "tests/x.test.mjs": "" }, "R100\0only-one\0");
    assert.equal(result.kind, "over-limit");
  });
});

// The runner is started as a process in a scratch directory that has a copy of
// the layout it reads (the preload through a symlink), so git is never needed.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "run-unit-tests-")));
after(() => rmSync(scratch, { recursive: true, force: true }));

function makeFixture(name, files, osOnly = OS_ONLY, slowOn = {}) {
  const dir = join(scratch, name);
  mkdirSync(join(dir, "tests"), { recursive: true });
  symlinkSync(join(REPO, "home"), join(dir, "home"));
  mkdirSync(join(dir, "scripts"));
  for (const file of ["run-unit-tests.mjs", "select-related-tests.mjs"]) {
    copyFileSync(join(REPO, "scripts", file), join(dir, "scripts", file));
  }
  writeFileSync(
    join(dir, "scripts/os-only-tests.mjs"),
    `export const OS_ONLY = ${JSON.stringify(osOnly)}; export const SLOW_ON = ${JSON.stringify(slowOn)};\n`,
  );
  // The runner refuses to start when its OS table names a missing file.
  for (const file of new Set([...Object.keys(osOnly), ...Object.keys(slowOn)]))
    writeFileSync(join(dir, file), "");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function runRunner(dir, args, extraEnv = {}) {
  const home = join(dir, "home-isolated");
  mkdirSync(home, { recursive: true });
  const result = spawnSync(
    process.execPath,
    [join(dir, "scripts/run-unit-tests.mjs"), ...args],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        TMPDIR: "/tmp",
        ...extraEnv,
      },
    },
  );
  return { status: result.status, out: result.stdout, err: result.stderr };
}

function stagedFile(dir, ...paths) {
  const file = join(dir, "staged.z");
  writeFileSync(file, staged(...paths));
  return `--related-staged=${file}`;
}

const PASSING = 'import t from "node:test"; t("ok", () => {});\n';
const FAILING =
  'import t from "node:test"; import a from "node:assert"; t("no", () => a.fail("x"));\n';
const ARGV_DUMP =
  'import t from "node:test"; console.log("ARGV:" + JSON.stringify([...process.execArgv, ...process.argv])); t("ok", () => {});\n';

describe("run-unit-tests --related-staged", () => {
  test("runs the one related passing test and says how many", () => {
    const dir = makeFixture("pass", { "tests/p.test.mjs": PASSING });
    const r = runRunner(dir, [
      stagedFile(dir, "tests/p.test.mjs"),
      "tests/p.test.mjs",
    ]);
    assert.equal(r.status, 0, r.err);
    assert.match(r.err, /running 1 related unit test file/);
  });

  test("a failing related test gives exit code 1", () => {
    const dir = makeFixture("fail", { "tests/f.test.mjs": FAILING });
    const r = runRunner(dir, [
      stagedFile(dir, "tests/f.test.mjs"),
      "tests/f.test.mjs",
    ]);
    assert.equal(r.status, 1);
  });

  test("an unrelated change exits 0 without starting node", () => {
    const dir = makeFixture("none", { "tests/p.test.mjs": PASSING });
    const r = runRunner(dir, [
      stagedFile(dir, "docs/a.md"),
      "tests/p.test.mjs",
    ]);
    assert.equal(r.status, 0);
    assert.match(r.err, /no unit test is related/);
    assert.doesNotMatch(r.out, /TAP|# tests|ok 1/);
  });

  test("over the limit exits 0 and points at CI and bun run test", () => {
    const dir = makeFixture("limit", {
      "tests/a.test.mjs": PASSING,
      "tests/b.test.mjs": PASSING,
    });
    const r = runRunner(dir, [
      stagedFile(dir, "tests/a.test.mjs", "tests/b.test.mjs"),
      "--related-limit=1",
      "tests/a.test.mjs",
      "tests/b.test.mjs",
    ]);
    assert.equal(r.status, 0);
    assert.match(r.err, /NOT RUN/);
    assert.match(r.err, /Tests \(unit\)/);
    assert.match(r.err, /bun run test/);
    assert.match(r.err, /2 related unit test files/);
    assert.doesNotMatch(r.out, /TAP|# tests|ok 1/);
  });

  test("a global input names its path in the over-limit message", () => {
    const dir = makeFixture("global", { "tests/p.test.mjs": PASSING });
    const r = runRunner(dir, [
      stagedFile(dir, "package.json"),
      "tests/p.test.mjs",
    ]);
    assert.equal(r.status, 0);
    assert.match(r.err, /package\.json affects every test file/);
  });

  test("an unreadable staged list is treated as over-limit with the reason", () => {
    const dir = makeFixture("missing", { "tests/p.test.mjs": PASSING });
    const r = runRunner(dir, [
      `--related-staged=${join(dir, "nope.z")}`,
      "tests/p.test.mjs",
    ]);
    assert.equal(r.status, 0);
    assert.match(r.err, /NOT RUN/);
    assert.match(r.err, /could not read .*nope\.z/);
  });

  test("when every related test is OS-excluded it names them and starts no node", () => {
    const dir = makeFixture("os", {}, OS_TABLE);
    const r = runRunner(
      dir,
      [
        stagedFile(dir, "tests/linux-only.test.mjs"),
        "tests/linux-only.test.mjs",
      ],
      { RUN_UNIT_TESTS_PLATFORM: "darwin" },
    );
    assert.equal(r.status, 0);
    assert.match(r.err, /skipping tests\/linux-only\.test\.mjs on darwin/);
    assert.match(r.err, /NOT RUN/);
    assert.doesNotMatch(r.out, /TAP|# tests|ok 1/);
  });

  test("without the related option an all-excluded list starts no node", () => {
    const dir = makeFixture("os-plain", {}, OS_TABLE);
    const r = runRunner(dir, ["tests/linux-only.test.mjs"], {
      RUN_UNIT_TESTS_PLATFORM: "darwin",
    });
    assert.equal(r.status, 0);
    assert.doesNotMatch(r.out, /TAP|# tests|ok 1/);
  });

  test("the runner's own options never reach node or the test", () => {
    const dir = makeFixture("argv", { "tests/a.test.mjs": ARGV_DUMP });
    const r = runRunner(dir, [
      stagedFile(dir, "tests/a.test.mjs"),
      "--related-limit=5",
      "tests/a.test.mjs",
    ]);
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /ARGV:/);
    assert.doesNotMatch(r.out, /--related-/);
  });
});

const SLOW_FIXTURE = {
  "tests/a.test.mjs": {
    platforms: ["darwin"],
    reason: "budget",
    measured: "1s",
  },
};
test("slow files are excluded only on their platform unless opted in", () => {
  const dir = makeFixture(
    "slow",
    { "tests/a.test.mjs": `console.log("SLOW-RAN"); ${PASSING}` },
    {},
    SLOW_FIXTURE,
  );
  for (const [platform, optIn, runs] of [
    ["darwin", "0", false],
    ["darwin", "1", true],
    ["linux", "0", true],
  ]) {
    const r = runRunner(dir, ["tests/a.test.mjs"], {
      RUN_UNIT_TESTS_PLATFORM: platform,
      RUN_SLOW_TESTS: optIn,
    });
    assert.equal(r.status, 0, r.err);
    assert.equal(r.out.includes("SLOW-RAN"), runs);
    assert.equal(
      (r.err.match(/skipped 1 slow file\(s\) on darwin/g) ?? []).length,
      runs ? 0 : 1,
    );
    if (!runs) assert.match(r.err, /RUN_SLOW_TESTS=1 bun run test/);
  }
});
test("related slow files are reported and not run", () => {
  const dir = makeFixture(
    "slow-related",
    { "tests/a.test.mjs": PASSING },
    {},
    SLOW_FIXTURE,
  );
  const r = runRunner(
    dir,
    [stagedFile(dir, "tests/a.test.mjs"), "tests/a.test.mjs"],
    { RUN_UNIT_TESTS_PLATFORM: "darwin" },
  );
  assert.equal(r.status, 0, r.err);
  assert.match(r.err, /skipped 1 slow file\(s\) on darwin/);
  assert.doesNotMatch(r.out, /ok 1/);
  const selection = select(
    { "tests/a.test.mjs": "" },
    staged("tests/a.test.mjs"),
    { platform: "darwin", slowOn: SLOW_FIXTURE },
  );
  assert.equal(selection.excluded[0].reason, "slow on darwin");
});
test("slow exclusions are reported even when related runnable files exceed the limit", () => {
  const dir = makeFixture(
    "slow-over-limit",
    {
      "tests/a.test.mjs": PASSING,
      "tests/b.test.mjs": PASSING,
      "tests/c.test.mjs": PASSING,
    },
    {},
    SLOW_FIXTURE,
  );
  const r = runRunner(
    dir,
    [
      stagedFile(
        dir,
        "tests/a.test.mjs",
        "tests/b.test.mjs",
        "tests/c.test.mjs",
      ),
      "--related-limit=1",
      "tests/a.test.mjs",
      "tests/b.test.mjs",
      "tests/c.test.mjs",
    ],
    { RUN_UNIT_TESTS_PLATFORM: "darwin" },
  );
  assert.equal(r.status, 0, r.err);
  assert.match(r.err, /skipped 1 slow file\(s\) on darwin/);
  assert.match(r.err, /2 related unit test files/);
});
test("invalid slow entries and overlapping tables stop before execution", () => {
  for (const [name, os, slow] of [
    [
      "duplicate",
      { "tests/a.test.mjs": { os: ["linux"], reason: "x" } },
      SLOW_FIXTURE,
    ],
    [
      "missing-measured",
      {},
      { "tests/a.test.mjs": { platforms: ["darwin"], reason: "x" } },
    ],
    [
      "missing-file",
      {},
      {
        "tests/missing.test.mjs": {
          platforms: ["darwin"],
          reason: "x",
          measured: "x",
        },
      },
    ],
  ]) {
    const dir = makeFixture(name, { "tests/a.test.mjs": PASSING }, os, slow);
    if (name === "missing-file") rmSync(join(dir, "tests/missing.test.mjs"));
    const r = runRunner(dir, ["tests/a.test.mjs"]);
    assert.equal(r.status, 2, r.err);
    assert.match(r.err, /tests\/(?:a|missing)\.test\.mjs/);
    assert.doesNotMatch(r.out, /ok 1/);
  }
});
test("real tables and the suggested command cover all slow files", () => {
  assert.deepEqual(Object.keys(OS_ONLY), ["tests/wsl-lag-snapshot.test.mjs"]);
  assert.equal(Object.keys(SLOW_ON).length, 10);
  const unit = suiteFiles(SUITES.unit, (dir) => readdirSync(join(REPO, dir)));
  for (const file of Object.keys(SLOW_ON)) assert.ok(unit.includes(file), file);
});
