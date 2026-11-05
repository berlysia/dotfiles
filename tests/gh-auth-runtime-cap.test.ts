import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkRuntimeCap,
  parseTimespanUsec,
} from "../home/dot_local/share/gh-auth/lib/runtime-cap.ts";

const show = (max: string, reload = "no") =>
  `RuntimeMaxUSec=${max}\nNeedDaemonReload=${reload}\n`;

test("parses systemd timespans", () => {
  assert.equal(parseTimespanUsec("7h 30min"), 450 * 60_000_000);
  assert.equal(parseTimespanUsec("2min"), 120_000_000);
  assert.equal(parseTimespanUsec("infinity"), "infinity");
  assert.equal(parseTimespanUsec("27000000000"), 27_000_000_000);
  assert.equal(parseTimespanUsec("soon"), null);
  assert.equal(parseTimespanUsec(""), null);
});

test("passes only when the running cap equals N and nothing awaits a reload", () => {
  assert.deepEqual(checkRuntimeCap(show("7h 30min"), 450), { ok: true });
  assert.equal(checkRuntimeCap(show("infinity"), 450).ok, false);
  assert.equal(checkRuntimeCap(show("2h"), 450).ok, false);
  assert.equal(checkRuntimeCap(show("7h 30min", "yes"), 450).ok, false);
  assert.equal(checkRuntimeCap("NeedDaemonReload=no\n", 450).ok, false);
  assert.equal(checkRuntimeCap("RuntimeMaxUSec=7h 30min\n", 450).ok, false);
});
