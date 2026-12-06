#!/usr/bin/env -S bun run --silent

import { defineHook } from "cc-hooks-ts";
import { runGit } from "../lib/run-git.ts";
import {
  enqueueSessionJob,
  jobInputFromHook,
  spawnWorker,
} from "../lib/agent-learnings/claude/session-context.ts";
import { getHomeDir } from "../lib/path-utils.ts";
import { kickShareSync } from "../lib/agent-learnings/claude/share-sync-hook.ts";
import { kickSessionRecallIndex } from "../lib/session-recall-hook.ts";

/**
 * SessionEnd / PreCompact hook: queue the session for the agent-learnings
 * worker and start the worker without waiting for it. SessionEnd also starts
 * `agent-learnings share sync` and `session-recall index` detached. Registered with
 * `"async": true`. A failure is reported on stderr and never blocks the session.
 *
 * The file keeps its "session-end" name because the settings template and its
 * test refer to it by that name.
 */
const hook = defineHook({
  trigger: { SessionEnd: true, PreCompact: true },
  run: async (context) => {
    try {
      enqueueSessionJob(jobInputFromHook(context.input), {
        home: getHomeDir(),
        runGit,
        env: process.env,
        spawn: spawnWorker,
      });
    } catch (error) {
      console.error(`agent-learnings session-end failed: ${error}`);
    }
    // 学びの共有を回す（PreCompact では回さない）。この回の抽出は次の契機で送る
    if (context.input.hook_event_name === "SessionEnd") {
      await kickShareSync("end", {
        home: getHomeDir(),
        env: process.env,
        now: new Date(),
      });
      // 他の端末が写す抽出を新しく保つ
      await kickSessionRecallIndex({ home: getHomeDir(), env: process.env });
    }
    return context.success({});
  },
});

export default hook;

if (import.meta.main) {
  const { runHook } = await import("cc-hooks-ts");
  await runHook(hook);
}
