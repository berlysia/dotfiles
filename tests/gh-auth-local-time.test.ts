import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatIsoLocal,
  formatLocalTime,
  lifetimeNote,
  parseStopTime,
  readStopTime,
} from "../home/dot_local/share/gh-auth/lib/local-time.ts";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const instant = new Date("2026-11-06T13:30:00.000Z");

test("darwin reads only the kind's stop-at; missing, unreadable and malformed files have no stop time", (t) => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "gh-stop-time-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".cache/gh-auth/run");
  mkdirSync(dir, { recursive: true });
  const options = { platform: "darwin" as const, env: { HOME: home } };
  assert.equal(readStopTime("org", options), null);
  const seconds = instant.getTime() / 1000 + 3600;
  writeFileSync(path.join(dir, "org.stop-at"), `${seconds}\n`);
  assert.equal(readStopTime("org", options)?.getTime(), seconds * 1000);
  assert.equal(readStopTime("pat", options), null);
  for (const text of [
    "abc",
    "",
    "NaN",
    "Infinity",
    "1e4",
    "123\n456",
    "99999999999999999",
  ]) {
    writeFileSync(path.join(dir, "org.stop-at"), text);
    assert.equal(readStopTime("org", options), null, text);
  }
  rmSync(path.join(dir, "org.stop-at"));
  mkdirSync(path.join(dir, "org.stop-at"));
  assert.equal(readStopTime("org", options), null);
});

test("formats the same instant in the explicitly selected system time zones", () => {
  const previousTz = process.env.TZ;
  try {
    process.env.TZ = "Asia/Tokyo";
    assert.equal(formatLocalTime(instant), "2026-11-06 22:30 JST");
    assert.equal(
      formatIsoLocal("2026-11-06T13:30:00Z"),
      "2026-11-06 22:30 JST",
    );

    process.env.TZ = "UTC";
    assert.equal(formatLocalTime(instant), "2026-11-06 13:30 UTC");
    assert.equal(
      formatIsoLocal("2026-11-06T13:30:00Z"),
      "2026-11-06 13:30 UTC",
    );
  } finally {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  }
});

test("an unresolvable time zone falls back to UTC", () => {
  assert.equal(
    formatLocalTime(instant, "Invalid/Plan6Zone"),
    "2026-11-06 13:30 UTC",
  );
});

test("parses systemctl unix timestamps and counts the limit from unit start", () => {
  const completion = new Date("2026-11-06T13:31:00.000Z");
  const started = new Date(completion.getTime() - 30_000);
  const output = [
    ["ActiveEnterTimestamp=@", String(started.getTime() / 1000)].join(""),
    "RuntimeMaxUSec=7h 30min",
  ].join("\n");
  const stop = parseStopTime(output);

  assert.ok(stop);
  assert.equal(stop.toISOString(), "2026-11-06T21:00:30.000Z");
  assert.equal(formatLocalTime(stop, "Asia/Tokyo"), "2026-11-07 06:00 JST");
  assert.notEqual(
    formatLocalTime(stop, "Asia/Tokyo"),
    formatLocalTime(
      new Date(completion.getTime() + 450 * 60_000),
      "Asia/Tokyo",
    ),
  );
  // lifetimeNote uses the system zone; pin it so CI (UTC) and a JST machine
  // see the same text.
  const previousTz = process.env.TZ;
  try {
    process.env.TZ = "Asia/Tokyo";
    assert.equal(
      lifetimeNote(450, stop),
      "(450 min, until 2026-11-07 06:00 JST)",
    );
  } finally {
    if (previousTz === undefined) delete process.env.TZ;
    else process.env.TZ = previousTz;
  }
  assert.equal(lifetimeNote(450, null), "(450 min)");
});
