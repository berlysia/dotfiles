#!/usr/bin/env node --test

import { deepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert";
import { spawnSync } from "node:child_process";
import { describe, it } from "node:test";
import {
  compareProcessStart,
  isProcessStartShape,
  readProcessStart,
} from "../../lib/platform.ts";

describe("readProcessStart", () => {
  it("returns a stable non-empty value for the current process", () => {
    const first = readProcessStart(process.pid);
    ok(first !== undefined && first !== "");
    strictEqual(readProcessStart(process.pid), first);
    ok(isProcessStartShape(first), `unexpected form: ${first}`);
  });

  it("returns undefined for the pid of an exited child", () => {
    // spawnSync waits for exit, so the pid is gone (reuse within ms is
    // not a realistic race).
    const child = spawnSync(process.execPath, ["-e", ""]);
    ok(typeof child.pid === "number");
    strictEqual(readProcessStart(child.pid), undefined);
  });
});

describe("process start shape and order", () => {
  it("accepts ticks and lstart, rejects others", () => {
    ok(isProcessStartShape("43648818"));
    ok(isProcessStartShape("Mon Nov  9 01:50:51 2026"));
    ok(!isProcessStartShape(""));
    ok(!isProcessStartShape("Mon Nov 9 01:50:51 2026"));
    ok(!isProcessStartShape("12abc"));
  });

  it("orders ticks beyond 2^53 exactly and lstart by time", () => {
    strictEqual(compareProcessStart("9007199254740993", "9007199254740992"), 1);
    strictEqual(
      compareProcessStart(
        "Mon Nov  9 01:50:51 2026",
        "Mon Nov  9 01:50:52 2026",
      ),
      -1,
    );
    deepStrictEqual(
      [
        compareProcessStart("5", "5"),
        compareProcessStart("5", "Mon Nov  9 01:50:51 2026"),
      ],
      [0, 0],
    );
    notStrictEqual(compareProcessStart("6", "5"), 0);
  });
});
