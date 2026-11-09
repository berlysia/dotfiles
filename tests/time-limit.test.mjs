import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const lib = resolve("home/dot_shell_common/time_limit.sh");

// A PATH holding only basic tools, never timeout or gtimeout, so the perl method is used.
// withPerl=false drops perl too, which leaves time_limit with no method.
function pathWithout(t, { withPerl }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "time-limit-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const names = ["sh", "sleep", "kill", "cat", "touch", "true", "false"];
  if (withPerl) names.push("perl");
  for (const name of names) {
    const found = ["/usr/bin", "/bin"]
      .map((dir) => join(dir, name))
      .find((path) => existsSync(path));
    if (found) symlinkSync(found, join(bin, name));
  }
  return { root, bin };
}

function run(f, script) {
  const start = performance.now();
  const result = spawnSync("/bin/sh", ["-c", `. "$1"; ${script}`, "sh", lib], {
    env: { PATH: f.bin, HOME: f.root },
    encoding: "utf8",
    timeout: 3000,
  });
  return { ...result, ms: performance.now() - start };
}

test("perl method exits 124 on expiry within the limit", (t) => {
  const f = pathWithout(t, { withPerl: true });
  const r = run(f, "time_limit 0.1 sleep 5");
  assert.equal(r.status, 124, r.stderr);
  assert.ok(r.ms < 1000, `took ${r.ms}ms`);
});

test("perl method passes through the command status and output", (t) => {
  const f = pathWithout(t, { withPerl: true });
  assert.equal(run(f, "time_limit 5 true").status, 0);
  assert.equal(run(f, "time_limit 5 false").status, 1);
  assert.equal(run(f, "time_limit 5 sh -c 'exit 7'").status, 7);
  assert.equal(run(f, "time_limit 5 sh -c 'kill -9 $$'").status, 137);
  const out = run(f, "time_limit 5 sh -c 'echo hi; echo err >&2'");
  assert.equal(out.stdout, "hi\n");
  assert.equal(out.stderr, "err\n");
});

test("perl method returns 127 for a command that cannot be executed", (t) => {
  const f = pathWithout(t, { withPerl: true });
  assert.equal(run(f, "time_limit 5 no-such-command").status, 127);
});

test("perl method accepts fractional seconds", (t) => {
  const f = pathWithout(t, { withPerl: true });
  const r = run(f, "time_limit 0.05 sleep 5");
  assert.equal(r.status, 124);
  assert.ok(r.ms < 500, `took ${r.ms}ms`);
});

test("perl method terminates the whole process group", (t) => {
  const f = pathWithout(t, { withPerl: true });
  const marker = join(f.root, "alive");
  // The grandchild would create the marker after 0.3 s if it survived the TERM.
  const r = run(
    f,
    `time_limit 0.1 sh -c '(sleep 0.3; touch "${marker}") & wait'; echo $?`,
  );
  assert.equal(r.stdout.trim(), "124", r.stderr);
  const wait = spawnSync("sleep", ["0.5"]);
  assert.equal(wait.status, 0);
  assert.equal(existsSync(marker), false);
});

test("perl method escalates to KILL after the grace period", (t) => {
  const f = pathWithout(t, { withPerl: true });
  const r = run(f, "time_limit -k 0.1 0.1 sh -c 'trap \"\" TERM; sleep 5'");
  assert.equal(r.status, 124, r.stderr);
  assert.ok(r.ms < 1500, `took ${r.ms}ms`);
});

test("without -k a TERM-ignoring command is not killed early", (t) => {
  const f = pathWithout(t, { withPerl: true });
  const r = run(f, "time_limit 0.1 sh -c 'trap \"\" TERM; sleep 0.5; exit 3'");
  assert.equal(r.status, 124);
  assert.ok(r.ms >= 450, `took ${r.ms}ms`);
});

test("no method: unavailable, status 125, command not run", (t) => {
  const f = pathWithout(t, { withPerl: false });
  const marker = join(f.root, "ran");
  const r = run(
    f,
    `time_limit_available; a=$?; time_limit 1 touch "${marker}"; echo "$a $?"`,
  );
  assert.equal(r.stdout.trim(), "1 125", r.stderr);
  assert.equal(existsSync(marker), false);
});

test("time_limit_available is true with perl alone", (t) => {
  const f = pathWithout(t, { withPerl: true });
  assert.equal(run(f, "time_limit_available").status, 0);
});
