// Where yomiyasu keeps its state (.yomiyasu/) and word lists (.yomiyasu-words/)
// when nothing names a place: the working directory, never a .git found above
// it. Codex's workspace-write sandbox leaves an empty /tmp/.git while it runs,
// and a search upward would move the state there.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const SCRIPTS = new URL("../.skills/yomiyasu/scripts/", import.meta.url)
  .pathname;
const HAS_PYTHON =
  spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

const base = realpathSync(mkdtempSync(join(tmpdir(), "yomiyasu-paths-")));
after(() => rmSync(base, { recursive: true, force: true }));

function makeDir(...parts) {
  const dir = join(base, ...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// -B and PYTHONDONTWRITEBYTECODE keep __pycache__ out of .skills/.
function callPython(code, args, extraEnv = {}) {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: "1", ...extraEnv };
  if (!("YOMIYASU_STATE_DIR" in extraEnv)) delete env.YOMIYASU_STATE_DIR;
  const result = spawnSync("python3", ["-B", "-c", code, SCRIPTS, ...args], {
    encoding: "utf8",
    env,
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

const STATE_DIR_FOR = `
import json, sys
sys.path.insert(0, sys.argv[1])
from yomiyasu_check import state_dir_for
cwd, option = sys.argv[2], (sys.argv[3] if len(sys.argv) > 3 else None)
print(json.dumps(state_dir_for(cwd, option)))
`;

const FIND_WORDS_FOLDER = `
import json, sys
sys.path.insert(0, sys.argv[1])
from markdown_visibility import find_words_folder
cwd = None if sys.argv[2] == "<none>" else sys.argv[2]
option = sys.argv[3] if len(sys.argv) > 3 else None
print(json.dumps(find_words_folder(cwd, option)))
`;

const stateDirFor = (cwd, option, env) =>
  callPython(STATE_DIR_FOR, option ? [cwd, option] : [cwd], env);
const findWordsFolder = (cwd, option) =>
  callPython(FIND_WORDS_FOLDER, option ? [cwd, option] : [cwd]);

describe("yomiyasu state dir", { skip: !HAS_PYTHON && "needs python3" }, () => {
  it("is the cwd's .yomiyasu even below a repository", () => {
    const repo = makeDir("state-repo");
    writeFileSync(
      join(makeDir("state-repo", ".git"), "HEAD"),
      "ref: refs/heads/main\n",
    );
    const cwd = makeDir("state-repo", "sub");
    assert.equal(stateDirFor(cwd), join(cwd, ".yomiyasu"));
    assert.notEqual(stateDirFor(cwd), join(repo, ".yomiyasu"));
  });

  it("is the cwd's .yomiyasu below an empty .git", () => {
    makeDir("state-empty", ".git");
    const cwd = makeDir("state-empty", "sub");
    assert.equal(stateDirFor(cwd), join(cwd, ".yomiyasu"));
  });

  it("follows YOMIYASU_STATE_DIR", () => {
    const cwd = makeDir("state-env", "sub");
    const named = makeDir("state-env-target");
    assert.equal(
      stateDirFor(cwd, undefined, { YOMIYASU_STATE_DIR: named }),
      named,
    );
  });

  it("prefers --state-dir to YOMIYASU_STATE_DIR and the cwd", () => {
    const cwd = makeDir("state-option", "sub");
    const fromEnv = makeDir("state-option-env");
    const fromOption = makeDir("state-option-target");
    assert.equal(
      stateDirFor(cwd, fromOption, { YOMIYASU_STATE_DIR: fromEnv }),
      fromOption,
    );
  });

  it("ignores a blank YOMIYASU_STATE_DIR", () => {
    const cwd = makeDir("state-blank", "sub");
    assert.equal(
      stateDirFor(cwd, undefined, { YOMIYASU_STATE_DIR: "   " }),
      join(cwd, ".yomiyasu"),
    );
  });
});

describe(
  "yomiyasu word lists folder",
  { skip: !HAS_PYTHON && "needs python3" },
  () => {
    it("does not use a folder above the cwd, even at a repository root", () => {
      writeFileSync(
        join(makeDir("words-repo", ".git"), "HEAD"),
        "ref: refs/heads/main\n",
      );
      makeDir("words-repo", ".yomiyasu-words");
      const cwd = makeDir("words-repo", "sub");
      assert.equal(findWordsFolder(cwd), null);
    });

    it("is the cwd's .yomiyasu-words when it exists", () => {
      const cwd = makeDir("words-here", "sub");
      const folder = makeDir("words-here", "sub", ".yomiyasu-words");
      assert.equal(findWordsFolder(cwd), folder);
    });

    it("prefers the cwd's folder to one above it", () => {
      makeDir("words-both", ".yomiyasu-words");
      const cwd = makeDir("words-both", "sub");
      const folder = makeDir("words-both", "sub", ".yomiyasu-words");
      assert.equal(findWordsFolder(cwd), folder);
    });

    it("follows --words", () => {
      const cwd = makeDir("words-option", "sub");
      const named = makeDir("words-option-target");
      assert.equal(findWordsFolder(cwd, named), named);
    });

    it("is null when the cwd cannot be read", () => {
      assert.equal(findWordsFolder("<none>"), null);
    });
  },
);
