#!/usr/bin/env -S bun run --silent

import { isAbsolute, join, relative } from "node:path";
import { defineHook } from "cc-hooks-ts";
import { buildDependencyNotice } from "../lib/dependency-notice.ts";
import { sharedTmpPaths, spellWorktreeTmp } from "../lib/shared-tmp.ts";
import { resolveWorkflowDir } from "../lib/workflow-resolve.ts";
import "../types/tool-schemas.ts";

const hook = defineHook({
  trigger: { PostToolUse: true },
  run: (context) => {
    if (context.input.tool_name !== "EnterWorktree") {
      return context.success({});
    }

    const toolResponse: unknown = context.input.tool_response;
    const worktreePath = (
      toolResponse as { worktreePath?: unknown } | null | undefined
    )?.worktreePath;
    if (
      typeof worktreePath !== "string" ||
      worktreePath.length === 0 ||
      !isAbsolute(worktreePath)
    ) {
      return context.success({});
    }

    const notices = [buildDependencyNotice(worktreePath)];
    const root = sharedTmpPaths(context.input.cwd)?.mainRoot;
    if (root) {
      const resolution = resolveWorkflowDir({
        cwd: root,
        sessionId: context.input.session_id,
      });
      if (resolution.source !== "unresolvable") {
        const alias = join(worktreePath, relative(root, resolution.dir));
        if (spellWorktreeTmp(alias, root) === resolution.dir) {
          notices.push(`wfDir in this worktree: ${alias}（同じファイル）`);
        }
      }
    }
    const notice = notices
      .filter((part): part is string => part !== null)
      .join("\n");
    if (!notice) return context.success({});

    return context.json({
      event: "PostToolUse",
      output: {
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          additionalContext: notice,
        },
      },
    });
  },
});

export default hook;

if (import.meta.main) {
  const { runHook } = await import("cc-hooks-ts");
  await runHook(hook);
}
