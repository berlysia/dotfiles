import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { hasBun } from "../support/claude-worktree-entry-fixture.ts";
import { computeStampHash } from "../../lib/document-hash.ts";

it(
  "starts with only PATH and validates usage, document, directory and symlink log",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "evidence-entry-")));
    try {
      const wf = join(root, ".tmp", "sessions", "abcd1234");
      mkdirSync(wf, { recursive: true });
      const body = "# Plan\n\n- Review Status: pending\n";
      writeFileSync(join(wf, "plan.md"), body);
      const entry = join(
        import.meta.dirname,
        "../../cli/workflow-test-evidence.ts",
      );
      const run = (...args: string[]) =>
        spawnSync("bun", [entry, ...args], {
          cwd: root,
          env: {
            PATH:
              process.env.CLAUDE_TEST_ORIGINAL_PATH ?? process.env.PATH ?? "",
          },
          encoding: "utf8",
        });
      for (const flag of ["--help", "-h"]) {
        const help = run(flag);
        assert.equal(help.status, 0);
        assert.match(help.stdout, /^usage: workflow-test-evidence /);
        assert.equal(help.stderr, "");
      }
      const good = run(
        "plan.md",
        "--wf-dir",
        wf,
        "--none",
        "--reason",
        "docs only",
      );
      assert.equal(good.status, 0, good.stderr);
      assert.match(good.stdout, /^recorded: exit=- hash=[a-f0-9]{12}\n$/);
      assert.equal(
        readFileSync(join(wf, "test-evidence.log"), "utf8").split("\t")[2],
        computeStampHash(body),
      );
      const testFile = join(root, "new.test.mjs");
      writeFileSync(testFile, "");
      const ran = run(
        "plan.md",
        "--wf-dir",
        wf,
        "--",
        process.execPath,
        "-e",
        "console.log('failed'); process.exit(1)",
        testFile,
      );
      assert.equal(ran.status, 0, ran.stderr);
      assert.match(ran.stdout, /failed\nrecorded: exit=1 hash=[a-f0-9]{12}\n$/);
      const row = readFileSync(join(wf, "test-evidence.log"), "utf8")
        .trimEnd()
        .split("\n")[1];
      assert.equal(row?.split("\t")[4], "1");
      for (const args of [
        ["../plan.md", "--wf-dir", wf, "--none", "--reason", "x"],
        ["spec.md", "--wf-dir", wf, "--none", "--reason", "x"],
        ["plan.md", "--wf-dir", root, "--none", "--reason", "x"],
        ["plan.md", "--wf-dir", wf, "--none"],
        ["plan.md", "--wf-dir", wf, "--none", "--reason", "  "],
      ])
        assert.equal(run(...args).status, 2);
      symlinkSync(join(wf, "plan.md"), join(wf, "plan-1.md"));
      assert.equal(
        run("plan-1.md", "--wf-dir", wf, "--none", "--reason", "x").status,
        2,
      );
      rmSync(join(wf, "test-evidence.log"));
      symlinkSync(join(root, "target"), join(wf, "test-evidence.log"));
      assert.equal(
        run("plan.md", "--wf-dir", wf, "--none", "--reason", "x").status,
        1,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
