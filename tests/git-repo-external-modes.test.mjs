// run_after_05-fix-git-repo-external-modes: every git-repo external in
// .chezmoiexternal.toml.tmpl is listed, and the rendered script drops only
// group/other write from those directories under an isolated HOME.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const homeSrc = path.join(import.meta.dirname, "../home");
const script =
  ".chezmoiscripts/run_after_05-fix-git-repo-external-modes.sh.tmpl";
const hasChezmoi =
  spawnSync("chezmoi", ["--version"], { stdio: "ignore" }).status === 0;
const opts = { skip: !hasChezmoi && "needs chezmoi" };

function gitRepoExternals() {
  const text = fs.readFileSync(
    path.join(homeSrc, ".chezmoiexternal.toml.tmpl"),
    "utf8",
  );
  return [...text.matchAll(/^\["([^"]+)"\]\s*\ntype = "git-repo"/gm)].map(
    (m) => m[1],
  );
}

function render(root) {
  const config = path.join(root, "chezmoi.json");
  fs.writeFileSync(config, "{}");
  const result = spawnSync(
    "chezmoi",
    ["execute-template", "--source", homeSrc, "--config", config],
    {
      input: fs.readFileSync(path.join(homeSrc, script), "utf8"),
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: root },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test(
  "the script lists every git-repo external and fixes only group/other write",
  opts,
  () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "git-repo-modes-")),
    );
    try {
      const externals = gitRepoExternals();
      assert.ok(externals.includes(".local/share/casm"));
      const rendered = render(root);
      for (const rel of externals)
        assert.match(rendered, new RegExp(`"${rel.replaceAll(".", "\\.")}"`));

      const home = path.join(root, "home");
      const [first, second, third] = externals;
      for (const [rel, mode] of [
        [first, 0o775],
        [second, 0o750],
        [third, 0o777],
      ]) {
        fs.mkdirSync(path.join(home, rel), { recursive: true });
        fs.chmodSync(path.join(home, rel), mode);
      }
      const file = path.join(root, "script.sh");
      fs.writeFileSync(file, rendered);
      const run = spawnSync("bash", [file], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: home },
      });
      assert.equal(run.status, 0, run.stderr);
      const mode = (rel) => fs.statSync(path.join(home, rel)).mode & 0o777;
      assert.equal(mode(first), 0o755);
      assert.equal(mode(second), 0o750);
      assert.equal(mode(third), 0o755);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  },
);
