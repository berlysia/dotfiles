import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  QUESTION_IDS,
  QUESTIONS,
  checkOwners,
  extractOwner,
  runJudge,
} from "../scripts/adr-judge.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "..", "scripts", "adr-judge.mjs");
const ADR_TEXT = "# 題\n\n決めたこと。\n\n- 根拠 SECRETBODY\n";
const ONLY_REPLACE = QUESTIONS.filter((q) => q.id === "q-replace");
const OK_ANSWER = '{"verdict":"yes","line":3}';

let root;
let counter = 0;

before(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "adr-judge-test-")));
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});

function fresh(name) {
  const dir = join(root, `${name}-${counter++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// fake claude: sh script. `body` runs with stdin saved to $LOG/stdin.N
function setup({
  body = `printf '%s\\n' '${OK_ANSWER}'`,
  withCredentials = true,
} = {}) {
  const dir = fresh("case");
  const bin = join(dir, "bin");
  const log = join(dir, "log");
  const realHome = join(dir, "home");
  mkdirSync(bin);
  mkdirSync(log);
  mkdirSync(join(realHome, ".claude"), { recursive: true });
  const credentialsPath = join(realHome, ".claude", ".credentials.json");
  if (withCredentials)
    writeFileSync(credentialsPath, '{"token":"a"}', { mode: 0o600 });
  const claudePath = join(bin, "claude");
  writeFileSync(
    claudePath,
    `#!/bin/sh
# GNU stat -c and BSD stat -f differ, so modes come from node, which both platforms have.
# n and home use only shell builtins and come first: the timeout test kills claude after
# 150 ms, and process spawns are slow enough on macOS to lose the home record otherwise.
[ -z "$STUB_WARMUP" ] || exit 0
n=1
while [ -e "${log}/stdin.$n" ] || [ -e "${log}/home.$n" ]; do n=$((n + 1)); done
echo "$HOME" > "${log}/home.$n"
cat > "${log}/stdin.$n"
printf '%s\\n' "$@" > "${log}/args.$n"
pwd > "${log}/cwd.$n"
env > "${log}/env.$n"
ls -A "$HOME" "$HOME/.claude" > "${log}/ls.$n"
node -e 'for (const p of process.argv.slice(1)) console.log((require("node:fs").statSync(p).mode & 0o777).toString(8))' "$HOME" "$HOME/.claude" "$HOME/.claude/.credentials.json" > "${log}/modes.$n"
${body}
`,
    { mode: 0o755 },
  );
  const adr = join(dir, "0001-x.md");
  writeFileSync(adr, ADR_TEXT);
  return {
    dir,
    log,
    adr,
    credentialsPath,
    claudePath,
    options: {
      files: [adr],
      remotes: ["https://github.com/berlysia/dotfiles.git"],
      credentialsPath,
      claudePath,
      env: { PATH: process.env.PATH, ADR_JUDGE_ALLOWED_OWNERS: "berlysia" },
      tmpRoot: dir,
      questions: ONLY_REPLACE,
      timeouts: { perCall: 5000 },
    },
  };
}

function logged(c, prefix) {
  return readFileSync(join(c.log, `${prefix}.1`), "utf8");
}
function calls(c) {
  return spawnSync("ls", [c.log], { encoding: "utf8" })
    .stdout.split("\n")
    .filter((f) => f.startsWith("stdin.")).length;
}
function readdirCount(dir) {
  return spawnSync("ls", [dir], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean).length;
}

describe("owner check", () => {
  it("extracts owner from https, ssh and scp urls; rejects unknown shapes", () => {
    assert.equal(
      extractOwner("https://github.com/berlysia/dotfiles.git"),
      "berlysia",
    );
    assert.equal(
      extractOwner("https://user:tok@github.com/Berlysia/d"),
      "berlysia",
    );
    assert.equal(
      extractOwner("git@github.com:berlysia/dotfiles.git"),
      "berlysia",
    );
    assert.equal(
      extractOwner("ssh://git@github.com/berlysia/dotfiles"),
      "berlysia",
    );
    assert.equal(extractOwner("/local/path/repo"), null);
    assert.equal(extractOwner("https://github.com/only"), null);
    assert.equal(extractOwner(""), null);
  });

  it("rejects when any remote owner is not allowed or unparsable", () => {
    const allowed = ["berlysia"];
    assert.equal(
      checkOwners(["https://github.com/berlysia/a"], allowed).ok,
      true,
    );
    assert.equal(
      checkOwners(
        ["https://github.com/berlysia/a", "git@github.com:other/b.git"],
        allowed,
      ).ok,
      false,
    );
    assert.equal(checkOwners(["not a url"], allowed).ok, false);
    assert.equal(checkOwners([], allowed).ok, false);
    assert.equal(checkOwners(["https://github.com/berlysia/a"], []).ok, false);
  });

  it("exits 3 without calling claude when an owner is rejected", async () => {
    const c = setup();
    const r = await runJudge({
      ...c.options,
      remotes: ["git@github.com:other/b.git"],
    });
    assert.equal(r.exitCode, 3);
    assert.equal(readdirCount(c.log), 0);
  });

  it("CLI exits 3 before git when ADR_JUDGE_ALLOWED_OWNERS is unset", () => {
    const c = setup();
    const env = { PATH: process.env.PATH, HOME: c.dir };
    const r = spawnSync("node", [script, c.adr], { env, encoding: "utf8" });
    assert.equal(r.status, 3);
    assert.equal(readdirCount(c.log), 0);
  });
});

describe("isolation", () => {
  it("uses 0700 home, 0600 credentials, only PATH and HOME, and removes the dirs", async () => {
    const c = setup();
    await runJudge(c.options);
    const modes = logged(c, "modes").trim().split("\n");
    assert.deepEqual(modes, ["700", "700", "600"]);
    const env = logged(c, "env")
      .trim()
      .split("\n")
      .map((l) => l.split("=")[0])
      .filter((k) => !["PWD", "SHLVL", "_", "OLDPWD"].includes(k))
      .sort();
    assert.deepEqual(env, ["HOME", "PATH"]);
    const ls = logged(c, "ls");
    assert.match(ls, /\.claude/);
    assert.doesNotMatch(
      ls.replace(/^.*:$/gm, ""),
      /settings|CLAUDE\.md|\.claude\.json/,
    );
    const home = logged(c, "home").trim();
    assert.equal(existsSync(home), false);
    assert.equal(existsSync(logged(c, "cwd").trim()), false);
  });

  it("removes temp dirs even when claude times out", async () => {
    const c = setup({ body: "exec sleep 5" });
    // macOS scans a freshly written script on its first exec (0.1-1.5 s measured), which would
    // count against the 150 ms limit. Why only here: the other cases have a 5 s limit, and a
    // warm-up in setup() added about 3.7 s to this file.
    spawnSync(c.claudePath, [], {
      env: { STUB_WARMUP: "1" },
      stdio: "ignore",
    });
    const r = await runJudge({ ...c.options, timeouts: { perCall: 150 } });
    assert.equal(r.exitCode, 0);
    assert.equal(r.undetermined, 1);
    assert.equal(existsSync(logged(c, "home").trim()), false);
  });

  it("sends body and prompt on stdin only, never in args, and never to stderr", async () => {
    const c = setup();
    const written = [];
    const orig = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => {
      written.push(String(chunk));
      return orig.call(
        process.stderr,
        "",
        ...rest.filter((x) => typeof x === "function"),
      );
    };
    let r;
    try {
      r = await runJudge(c.options);
    } finally {
      process.stderr.write = orig;
    }
    assert.match(logged(c, "stdin"), /SECRETBODY/);
    assert.match(logged(c, "stdin"), /従わない/);
    assert.doesNotMatch(logged(c, "args"), /SECRETBODY|決めたこと/);
    assert.equal(written.join("").includes("SECRETBODY"), false);
    assert.equal(r.lines.join("\n").includes("SECRETBODY"), false);
    assert.match(logged(c, "args"), /--tools\n\n--strict-mcp-config/);
    assert.match(logged(c, "args"), /--setting-sources\nproject/);
  });
});

describe("credentials", () => {
  it("writes back a refreshed credentials file with 0600", async () => {
    const c = setup({
      body: `printf '{"token":"b"}' > "$HOME/.claude/.credentials.json"; printf '%s\\n' '${OK_ANSWER}'`,
    });
    chmodSync(c.credentialsPath, 0o644);
    await runJudge(c.options);
    assert.equal(readFileSync(c.credentialsPath, "utf8"), '{"token":"b"}');
    assert.equal(statSync(c.credentialsPath).mode & 0o777, 0o600);
  });

  it("leaves the real file untouched when claude does not rewrite it", async () => {
    const c = setup();
    const old = new Date(2020, 0, 1);
    utimesSync(c.credentialsPath, old, old);
    await runJudge(c.options);
    assert.equal(readFileSync(c.credentialsPath, "utf8"), '{"token":"a"}');
    assert.equal(statSync(c.credentialsPath).mtimeMs, old.getTime());
  });

  it("is undetermined without calling claude when credentials are missing or broken", async () => {
    const missing = setup({ withCredentials: false });
    const r1 = await runJudge(missing.options);
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.undetermined, 1);
    assert.equal(readdirCount(missing.log), 0);
    const broken = setup();
    writeFileSync(broken.credentialsPath, "{not json");
    const r2 = await runJudge(broken.options);
    assert.equal(r2.undetermined, 1);
    assert.equal(readdirCount(broken.log), 0);
  });
});

describe("answers", () => {
  it("accepts one JSON line and prints a fixed warning line", async () => {
    const c = setup();
    const r = await runJudge(c.options);
    assert.equal(r.exitCode, 0);
    assert.equal(r.lines[0], `ADR-W1\t${c.adr}:3\t${ONLY_REPLACE[0].warning}`);
    assert.equal(r.lines[1], "判定不能: 0 件");
  });

  for (const [name, out] of [
    ["text before JSON", `printf 'sure\\n%s\\n' '${OK_ANSWER}'`],
    ["two lines", `printf '%s\\n%s\\n' '${OK_ANSWER}' '${OK_ANSWER}'`],
    ["line out of range", `printf '%s\\n' '{"verdict":"yes","line":99}'`],
    ["extra key", `printf '%s\\n' '{"verdict":"yes","line":1,"why":"x"}'`],
  ]) {
    it(`treats ${name} as undetermined with exit 0`, async () => {
      const c = setup({ body: out });
      const r = await runJudge(c.options);
      assert.equal(r.exitCode, 0);
      assert.equal(r.undetermined, 1);
      assert.equal(r.lines.length, 1);
    });
  }

  it("is undetermined when claude does not exist", async () => {
    const c = setup();
    const r = await runJudge({ ...c.options, claudePath: join(c.dir, "nope") });
    assert.equal(r.exitCode, 0);
    assert.equal(r.undetermined, 1);
  });

  it("takes the majority and the smallest line among the majority", async () => {
    const c = setup({
      body: `case $n in 1) echo '{"verdict":"yes","line":4}';; 2) echo '{"verdict":"no","line":1}';; *) echo '{"verdict":"yes","line":2}';; esac`,
    });
    const r = await runJudge(c.options);
    assert.equal(r.lines[0].split("\t")[1], `${c.adr}:2`);
  });

  it("is undetermined when the three answers are yes, no and invalid", async () => {
    const c = setup({
      body: `case $n in 1) echo '{"verdict":"yes","line":1}';; 2) echo '{"verdict":"no","line":1}';; *) echo garbage;; esac`,
    });
    const r = await runJudge(c.options);
    assert.equal(r.undetermined, 1);
    assert.equal(calls(c), 3);
  });
});

describe("marker", () => {
  const collide = "a".repeat(32);

  it("regenerates the marker when the body contains it", async () => {
    const c = setup();
    writeFileSync(c.adr, `# 題\n\n${collide}\n`);
    let n = 0;
    const r = await runJudge({
      ...c.options,
      randomBytes: () => Buffer.alloc(16, n++ % 2 === 0 ? 0xaa : 0xbb),
    });
    assert.equal(r.exitCode, 0);
    assert.equal(r.undetermined, 0);
    assert.match(logged(c, "stdin"), /^b{32}$/m);
  });

  it("is undetermined without calling claude after 3 collisions", async () => {
    const c = setup();
    writeFileSync(c.adr, `# 題\n\n${collide}\n`);
    const r = await runJudge({
      ...c.options,
      randomBytes: () => Buffer.alloc(16, 0xaa),
    });
    assert.equal(r.undetermined, 1);
    assert.equal(readdirCount(c.log), 0);
  });
});

describe("cache", () => {
  it("does not use a symlinked cache directory", async () => {
    const c = setup();
    const target = fresh("target");
    const link = join(c.dir, "cache-link");
    symlinkSync(target, link);
    await runJudge({ ...c.options, cacheDir: link });
    assert.equal(readdirCount(target), 0);
  });

  it("writes 0700/0600 entries without the body, then reuses them", async () => {
    const c = setup();
    const cacheDir = join(c.dir, "cache");
    await runJudge({ ...c.options, cacheDir });
    assert.equal(statSync(cacheDir).mode & 0o777, 0o700);
    const entry = spawnSync("ls", [cacheDir], {
      encoding: "utf8",
    }).stdout.trim();
    assert.equal(statSync(join(cacheDir, entry)).mode & 0o777, 0o600);
    assert.equal(
      readFileSync(join(cacheDir, entry), "utf8").includes("SECRETBODY"),
      false,
    );
    const before = readdirCount(c.log);
    const r = await runJudge({ ...c.options, cacheDir });
    assert.equal(readdirCount(c.log), before);
    assert.equal(r.lines.length, 2);
  });

  it("does not write undetermined results", async () => {
    const c = setup({ body: "echo garbage" });
    const cacheDir = join(c.dir, "cache");
    await runJudge({ ...c.options, cacheDir });
    assert.equal(existsSync(cacheDir), false);
  });
});

describe("import", () => {
  it("has no side effects and exposes question ids", () => {
    assert.deepEqual(QUESTION_IDS, ["q-replace", "q-verify", "q-summary"]);
    const c = setup();
    const cache = join(c.dir, "cache-unused");
    const r = spawnSync(
      "node",
      ["--input-type=module", "-e", `import ${JSON.stringify(script)}`],
      {
        env: { PATH: `${join(c.dir, "bin")}:${process.env.PATH}`, HOME: c.dir },
        encoding: "utf8",
      },
    );
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
    assert.equal(readdirCount(c.log), 0);
    assert.equal(existsSync(cache), false);
    assert.equal(existsSync(join(c.dir, ".cache")), false);
  });
});
