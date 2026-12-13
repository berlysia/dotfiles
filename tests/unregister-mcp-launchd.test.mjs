import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..");
const uid = process.getuid?.() ?? 0;
const LABELS = ["readability", "context7", "drawio"].map(
  (name) => `com.berlysia.mcp-${name}`,
);

function render(osName) {
  const result = spawnSync(
    "chezmoi",
    [
      "execute-template",
      "--source",
      repoRoot,
      "--override-data",
      JSON.stringify({ chezmoi: { os: osName } }),
    ],
    {
      input: fs.readFileSync(
        path.join(
          repoRoot,
          "home/.chezmoiscripts/run_onchange_after_zz-unregister-mcp-launchd.sh.tmpl",
        ),
        "utf8",
      ),
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}
const script = render("darwin");

// Runs the script with a launchctl that keeps each job as jobs/<domain>/<label>.
function run(t, jobs, { failBootout = false } = {}) {
  const home = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "mcp-unregister-")),
  );
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of ["bin", `jobs/user/${uid}`, `jobs/gui/${uid}`])
    fs.mkdirSync(path.join(home, dir), { recursive: true });
  for (const job of jobs) fs.writeFileSync(path.join(home, "jobs", job), "");
  const bootout = failBootout ? "exit 5" : 'unlink "$HOME/jobs/$2"';
  fs.writeFileSync(
    path.join(home, "bin/launchctl"),
    `#!/bin/sh
case "$1" in
print) [ -e "$HOME/jobs/$2" ] || exit 113 ;;
bootout) ${bootout} ;;
*) exit 64 ;;
esac
`,
    { mode: 0o755 },
  );
  // The shared PATH setup may put the real launchctl first, so set PATH after it.
  const marker = "set -uo pipefail";
  assert.ok(script.includes(marker));
  const file = path.join(home, "script.sh");
  fs.writeFileSync(
    file,
    script.replace(marker, () => `PATH="${home}/bin:/usr/bin:/bin"\n${marker}`),
  );
  const result = spawnSync("bash", [file], {
    encoding: "utf8",
    env: { HOME: home, PATH: `${home}/bin:/usr/bin:/bin` },
  });
  const left = ["user", "gui"].flatMap((domain) =>
    fs.readdirSync(path.join(home, "jobs", domain, String(uid))),
  );
  return { ...result, left };
}

test("stops the jobs in either domain and leaves others alone", (t) => {
  const r = run(t, [
    `user/${uid}/${LABELS[0]}`,
    `user/${uid}/${LABELS[1]}`,
    `gui/${uid}/${LABELS[2]}`,
    `user/${uid}/com.berlysia.other`,
  ]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.left, ["com.berlysia.other"]);
});

test("succeeds silently when no job is registered", (t) => {
  const r = run(t, []);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout + r.stderr, "");
});

test("fails with the command to run when a job cannot be stopped", (t) => {
  const r = run(t, [`user/${uid}/${LABELS[0]}`], { failBootout: true });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /run: launchctl bootout user\/\d+\/com\.berlysia/);
});

test("renders to nothing outside macOS", () => {
  assert.equal(render("linux").trim(), "");
});
