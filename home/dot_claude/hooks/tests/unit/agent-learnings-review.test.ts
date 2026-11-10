import { strictEqual } from "node:assert";
import { describe, it } from "node:test";
import {
  PRECOMPACT_REASON,
  triggerOfJob,
} from "../../lib/agent-learnings/core/review.ts";
import { COMPACT_REASON } from "../../lib/agent-learnings/claude/session-context.ts";

describe("triggerOfJob", () => {
  it("reads reason compact as PreCompact and any other reason as SessionEnd", () => {
    strictEqual(triggerOfJob("compact"), "pre-compact");
    strictEqual(triggerOfJob("prompt_input_exit"), "session-end");
    strictEqual(triggerOfJob("clear"), "session-end");
  });
  it("uses the reason the PreCompact hook writes", () => {
    strictEqual(PRECOMPACT_REASON, COMPACT_REASON);
  });
  it("keeps compact out of the known SessionEnd reasons", () => {
    // Claude Code の SessionEnd の reason の既知の値。compact が加わると契機を読み違える
    const sessionEndReasons = [
      "clear",
      "resume",
      "logout",
      "prompt_input_exit",
      "bypass_permissions_disabled",
      "other",
    ];
    strictEqual(sessionEndReasons.includes(PRECOMPACT_REASON), false);
  });
});
