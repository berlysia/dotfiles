import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GIT_REPO_VARS } from "../home/dot_local/share/delegation/repo-visibility.ts";

// launch.ts strips these before it runs git against a work tree; a variable
// missing here would let an inherited one redirect git to another repository.
describe("GIT_REPO_VARS", () => {
  it("names the variables that redirect git to another repository", () => {
    assert.deepEqual([...GIT_REPO_VARS].sort(), [
      "GIT_COMMON_DIR",
      "GIT_DIR",
      "GIT_INDEX_FILE",
      "GIT_WORK_TREE",
    ]);
  });
});
