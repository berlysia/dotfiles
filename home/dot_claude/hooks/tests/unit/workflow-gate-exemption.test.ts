#!/usr/bin/env node --test

import { strictEqual } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { classifyExemption } from "../../lib/workflow-gate.ts";

/** A main checkout and a linked worktree whose .tmp links to the main .tmp. */
function makeSharedTmp(): { main: string; wt: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "gate-shared-")));
  const main = join(base, "main");
  const wt = join(base, "wt");
  const adminDir = join(main, ".git", "worktrees", "wt");
  mkdirSync(adminDir, { recursive: true });
  writeFileSync(join(adminDir, "commondir"), "../..\n");
  mkdirSync(wt);
  writeFileSync(join(wt, ".git"), `gitdir: ${adminDir}\n`);
  mkdirSync(join(main, ".tmp", "sessions", "abcd1234"), { recursive: true });
  symlinkSync(join(main, ".tmp"), join(wt, ".tmp"));
  return { main, wt };
}

describe("classifyExemption with a shared .tmp", () => {
  it("gates hook state addressed by the main worktree's real path", () => {
    const { main, wt } = makeSharedTmp();
    const wfDir = join(wt, ".tmp", "sessions", "abcd1234");
    const target = join(
      main,
      ".tmp",
      "sessions",
      "abcd1234",
      "plan-review.cache.json",
    );
    strictEqual(classifyExemption(target, wt, wfDir), null);
  });

  it("treats markdown addressed by the real path as a workflow document", () => {
    const { main, wt } = makeSharedTmp();
    const wfDir = join(wt, ".tmp", "sessions", "abcd1234");
    const target = join(main, ".tmp", "sessions", "abcd1234", "plan.md");
    strictEqual(classifyExemption(target, wt, wfDir), "workflow-document");
  });

  it("keeps the main worktree's files outside .tmp outside the project", () => {
    const { main, wt } = makeSharedTmp();
    const wfDir = join(wt, ".tmp", "sessions", "abcd1234");
    strictEqual(
      classifyExemption(join(main, "src", "a.ts"), wt, wfDir),
      "outside-project",
    );
  });
});
