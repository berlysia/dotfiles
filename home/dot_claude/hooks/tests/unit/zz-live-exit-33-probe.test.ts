import assert from "node:assert/strict";
import { test } from "node:test";

// Temporary probe for PR #640: fails only in CI so delivery-policy wait returns 33. Removed by the next commit.
test("live exit 33 probe", () => {
  if (process.env.CI === "true")
    assert.fail("deliberate failure to observe exit 33");
});
