// Guards home/.chezmoitemplates/script-path.sh: on a fresh machine the shell that starts
// `chezmoi apply` has neither ~/.local/bin nor Homebrew on PATH, so run scripts that call chezmoi,
// mise or brew tools by name failed until the user edited PATH. Every unix run script includes the
// partial, and the partial appends the missing directories without reordering the user's PATH.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const homeSrc = path.join(import.meta.dirname, "../home");
const scriptsDir = path.join(homeSrc, ".chezmoiscripts");
const INCLUDE = '{{ template "script-path.sh" . }}';
const hasChezmoi =
  spawnSync("chezmoi", ["--version"], { stdio: "ignore" }).status === 0;

test("every unix run script includes script-path.sh", () => {
  const missing = fs
    .readdirSync(scriptsDir)
    .filter((name) => name.endsWith(".sh.tmpl"))
    .filter(
      (name) =>
        !fs.readFileSync(path.join(scriptsDir, name), "utf8").includes(INCLUDE),
    );
  assert.deepEqual(missing, []);
});

test("the include comes before the first command", () => {
  for (const name of fs.readdirSync(scriptsDir)) {
    if (!name.endsWith(".sh.tmpl")) continue;
    const lines = fs
      .readFileSync(path.join(scriptsDir, name), "utf8")
      .split("\n");
    const shebang = lines.findIndex((l) => l.startsWith("#!"));
    const first = lines.findIndex(
      // Template-only lines (variable assignments, template comments) render
      // to nothing, so they may sit before the include.
      (l, i) =>
        i > shebang &&
        l.trim() !== "" &&
        !l.startsWith("#") &&
        !/^\{\{-?\s*(\$|\/\*)/.test(l),
    );
    assert.equal(lines[first], INCLUDE, name);
  }
});

/** Renders the partial with chezmoi, then runs it under PATH and prints the resulting PATH. */
function pathAfter(startPath, home) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "script-path-")),
  );
  try {
    const config = path.join(root, "chezmoi.json");
    fs.writeFileSync(config, "{}");
    const rendered = spawnSync(
      "chezmoi",
      ["execute-template", "--source", homeSrc, "--config", config],
      {
        input: `${INCLUDE}\nprintf '%s\\n%s' "$PATH" "$SCRIPT_PATH_ADDED"\n`,
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: root },
      },
    );
    assert.equal(rendered.status, 0, rendered.stderr);
    const chezmoiDir = path.dirname(
      spawnSync("chezmoi", ["execute-template", "{{ .chezmoi.executable }}"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: root },
      }).stdout,
    );
    const run = spawnSync("/bin/sh", ["-c", rendered.stdout], {
      encoding: "utf8",
      env: {
        PATH: startPath,
        HOME: home,
        CHEZMOI_EXECUTABLE: path.join(chezmoiDir, "chezmoi"),
      },
    });
    assert.equal(run.status, 0, run.stderr);
    const [pathLine, added] = run.stdout.split("\n");
    return { entries: pathLine.split(":"), added, chezmoiDir };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test(
  "appends chezmoi's directory, ~/.local/bin and Homebrew when missing",
  { skip: !hasChezmoi && "needs chezmoi" },
  () => {
    const { entries, chezmoiDir } = pathAfter("/usr/bin:/bin", "/h");
    assert.deepEqual(entries.slice(0, 2), ["/usr/bin", "/bin"]);
    for (const dir of [
      chezmoiDir,
      "/h/.local/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ]) {
      assert.ok(entries.includes(dir), `${dir} in ${entries.join(":")}`);
    }
  },
);

test(
  "keeps the user's order and adds no duplicates",
  { skip: !hasChezmoi && "needs chezmoi" },
  () => {
    const start =
      "/h/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
    const { entries } = pathAfter(start, "/h");
    assert.deepEqual(entries.slice(0, 5), start.split(":"));
    assert.equal(new Set(entries).size, entries.length);
  },
);

test(
  "SCRIPT_PATH_ADDED names only the existing directories it had to add",
  { skip: !hasChezmoi && "needs chezmoi" },
  () => {
    const home = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "script-path-home-")),
    );
    try {
      fs.mkdirSync(path.join(home, ".local/bin"), { recursive: true });
      const { added, chezmoiDir } = pathAfter(
        `${chezmoiDir_()}:/usr/bin:/bin`,
        home,
      );
      const parts = added.split(":");
      assert.ok(parts.includes(path.join(home, ".local/bin")), added);
      assert.ok(!parts.includes(chezmoiDir), added);
      assert.ok(
        !parts.includes("/opt/homebrew/bin") ||
          fs.existsSync("/opt/homebrew/bin"),
        added,
      );
      const none = pathAfter(
        [
          chezmoiDir,
          path.join(home, ".local/bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/usr/bin",
        ].join(":"),
        home,
      );
      assert.equal(none.added, "");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

function chezmoiDir_() {
  return path.dirname(
    spawnSync("chezmoi", ["execute-template", "{{ .chezmoi.executable }}"], {
      encoding: "utf8",
    }).stdout,
  );
}
