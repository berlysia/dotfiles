import { strict as assert } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import hook from "../../implementations/worktree-deps-notice.ts";
import {
  createPostToolUseContextFor,
  EnvironmentHelper,
  invokeRun,
  TEST_SESSION_ID,
} from "../support/test-helpers.ts";

describe("EnterWorktree workflow directory notice", () => {
  const env = new EnvironmentHelper();
  afterEach(() => env.restore());

  function fixture() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "notice-wf-")));
    const wt = join(root, "wt");
    const admin = join(root, ".git/worktrees/wt");
    mkdirSync(admin, { recursive: true });
    mkdirSync(wt);
    mkdirSync(join(root, ".tmp"));
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);
    env.set("DOCUMENT_WORKFLOW_DIR", undefined);
    return { root, wt };
  }

  it("announces the shared wfDir without package.json and keeps dependency notices", async () => {
    const { root, wt } = fixture();
    symlinkSync(join(root, ".tmp"), join(wt, ".tmp"));
    for (const dependencies of [false, true]) {
      if (dependencies)
        writeFileSync(
          join(wt, "package.json"),
          '{"packageManager":"bun@1.4.4"}',
        );
      const ctx = createPostToolUseContextFor(
        hook,
        "EnterWorktree",
        {},
        { worktreePath: wt },
        { cwd: root },
      );
      await invokeRun(hook, ctx);
      const text: string =
        ctx.jsonCalls[0]?.hookSpecificOutput?.additionalContext ?? "";
      assert.ok(
        text.includes(
          `wfDir in this worktree: ${wt}/.tmp/sessions/${TEST_SESSION_ID.slice(0, 8)}（同じファイル）`,
        ),
      );
      if (dependencies) assert.match(text, /bun/);
    }
  });

  it("does not announce a missing or separate .tmp, or an unrelated repository", async () => {
    const { root, wt } = fixture();
    for (const shape of ["missing", "separate", "foreign"]) {
      if (shape === "separate") mkdirSync(join(wt, ".tmp"));
      if (shape === "foreign") {
        rmSync(join(wt, ".tmp"), { recursive: true });
        symlinkSync(join(root, ".tmp"), join(wt, ".tmp"));
        writeFileSync(join(wt, ".git"), "broken");
      }
      const ctx = createPostToolUseContextFor(
        hook,
        "EnterWorktree",
        {},
        { worktreePath: wt },
        { cwd: root },
      );
      await invokeRun(hook, ctx);
      ctx.assertSuccess({});
    }
  });
});
