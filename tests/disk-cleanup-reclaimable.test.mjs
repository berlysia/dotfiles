import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(
  new URL("../.skills/disk-cleanup/scripts/reclaimable.ts", import.meta.url),
);

test(
  "reclaimable.ts excludes blocks kept alive by clones and outside hard links",
  { skip: process.platform !== "darwin" && "APFS only" },
  (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "reclaimable-")));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dirs = ["own", "clone", "outside", "inside"].map((name) =>
      join(root, name),
    );
    const [own, clone, outside, inside] = dirs;
    for (const dir of dirs) mkdirSync(dir);
    const data = randomBytes(2 ** 20);
    writeFileSync(join(own, "a"), data);
    writeFileSync(join(root, "source"), data);
    execFileSync("/bin/cp", ["-c", join(root, "source"), join(clone, "a")]);
    writeFileSync(join(root, "linked"), data);
    linkSync(join(root, "linked"), join(outside, "a"));
    writeFileSync(join(inside, "a"), data);
    linkSync(join(inside, "a"), join(inside, "b"));
    execFileSync("/bin/sync");

    const run = spawnSync("bun", [script, ...dirs], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const rows = run.stdout.trim().split("\n").slice(1);
    assert.deepEqual(
      rows.map((row) => row.split("\t").slice(0, 3)),
      [
        ["1.0", "1.0", "0"],
        ["0.0", "1.0", "0"],
        ["0.0", "1.0", "0"],
        ["1.0", "1.0", "0"],
      ],
    );
  },
);
