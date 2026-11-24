#!/usr/bin/env node --test

import { strictEqual } from "node:assert";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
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

/**
 * The ADR-0092 shape: the main checkout's .tmp and the worktree's .tmp both
 * link to a private store under XDG_STATE_HOME. Restore XDG_STATE_HOME after.
 */
function makeStoreShared(prefix: string): {
  main: string;
  wt: string;
  store: string;
  restore: () => void;
} {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const main = join(base, "main");
  const wt = join(base, "wt");
  const adminDir = join(main, ".git", "worktrees", "wt");
  mkdirSync(adminDir, { recursive: true });
  writeFileSync(join(adminDir, "commondir"), "../..\n");
  mkdirSync(wt);
  writeFileSync(join(wt, ".git"), `gitdir: ${adminDir}\n`);
  const previous = process.env["XDG_STATE_HOME"];
  const state = join(base, "state");
  process.env["XDG_STATE_HOME"] = state;
  const hash = createHash("sha256")
    .update(realpathSync(join(main, ".git")))
    .digest("hex")
    .slice(0, 12);
  const store = join(state, "shared-tmp", `main-${hash}`);
  mkdirSync(join(store, "sessions", "abcd1234"), { recursive: true });
  chmodSync(join(state, "shared-tmp"), 0o700);
  chmodSync(store, 0o700);
  symlinkSync(store, join(main, ".tmp"));
  symlinkSync(store, join(wt, ".tmp"));
  return {
    main,
    wt,
    store,
    restore: () => {
      if (previous === undefined) delete process.env["XDG_STATE_HOME"];
      else process.env["XDG_STATE_HOME"] = previous;
    },
  };
}

describe("classifyExemption with the shared .tmp store", () => {
  it("treats the store's plan.md as a workflow document and gates its cache", () => {
    const { wt, store, restore } = makeStoreShared("gate-store-");
    try {
      const wfDir = join(wt, ".tmp", "sessions", "abcd1234");
      strictEqual(
        classifyExemption(
          join(store, "sessions", "abcd1234", "plan.md"),
          wt,
          wfDir,
        ),
        "workflow-document",
      );
      strictEqual(
        classifyExemption(
          join(store, "sessions", "abcd1234", "plan-review.cache.json"),
          wt,
          wfDir,
        ),
        null,
      );
    } finally {
      restore();
    }
  });
});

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
