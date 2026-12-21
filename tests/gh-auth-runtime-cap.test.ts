import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkRuntimeCap,
  parseTimespanUsec,
  checkLaunchdCap,
  readRuntimeCap,
} from "../home/dot_local/share/gh-auth/lib/runtime-cap.ts";
import {
  agentServiceHint,
  restartAgent,
} from "../home/dot_local/share/gh-auth/lib/platform.ts";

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

const bun = "/home/test/.local/share/mise/shims/bun";
const lifetime = "/home/test/.local/share/gh-auth/lifetime.ts";
const print = (
  program = bun,
  args = [bun, lifetime, "org"],
) => `gui/501/com.berlysia.gh-auth.org-agent = {
    program = ${program}
    arguments = {
        ${args.join("\n        ")}
    }
    state = running
}\n`;

test("route hints preserve Linux unit spelling and use launchctl on darwin", () => {
  assert.equal(
    agentServiceHint("ghtkn", "start", "linux"),
    "systemctl --user start ghtkn-agent",
  );
  assert.equal(
    agentServiceHint("org", "restart", "linux"),
    "systemctl --user restart gh-org-agent",
  );
  assert.equal(
    agentServiceHint("pat", "start", "linux"),
    "systemctl --user start gh-pat-agent.service",
  );
  assert.equal(
    agentServiceHint("pat", "start", "darwin"),
    "launchctl kickstart -k gui/$(id -u)/com.berlysia.gh-auth.pat-agent",
  );
});

test("launchd requires exactly the loaded bun, supervisor and kind", () => {
  assert.deepEqual(checkLaunchdCap(print(), "org", { HOME: "/home/test" }), {
    ok: true,
  });
  for (const text of [
    print("/other/bun"),
    print(bun, ["/other/bun", lifetime, "org"]),
    print(bun, [bun, "/other/lifetime.ts", "org"]),
    print(bun, [bun, lifetime, "pat"]),
    print(bun, [bun, lifetime]),
    print(bun, [bun, lifetime, "org", "450"]),
    "state = running",
    print().split("    }")[0]!,
    print().slice(0, -2),
    print().replace(
      "    state = running",
      '    LWCR = {\n        "reqs" => {\n        }',
    ),
  ]) {
    const result = checkLaunchdCap(text, "org", { HOME: "/home/test" });
    assert.equal(result.ok, false, text);
    if (!result.ok) assert.ok(result.reason.length > 0);
  }
});

test("launchd accepts nested `=> {` dictionaries such as LWCR", () => {
  // Shape printed by launchctl on macOS 27.2 for a job run through a signed
  // mise shim: the "reqs" dictionary opens with `=> {`, not ` = {`.
  const text = print().replace(
    "    state = running",
    [
      "    state = running",
      "    LWCR = {",
      '        "reqs" => {',
      '            "signing-identifier" => "dev.jdx.mise"',
      "        }",
      '        "vers" => 1',
      "    }",
      "    domain = gui/501 [100015]",
    ].join("\n"),
  );
  assert.deepEqual(checkLaunchdCap(text, "org", { HOME: "/home/test" }), {
    ok: true,
  });
});

test("platform restarts and checks the same gui job; print failures include an inspection hint", () => {
  const calls: string[][] = [];
  const options = {
    platform: "darwin" as const,
    domain: "gui" as const,
    env: { HOME: "/home/test" },
    uid: 501,
    run: (file: string, args: string[]) => {
      calls.push([file, ...args]);
      return { status: 0, stdout: print() };
    },
  };
  assert.deepEqual(restartAgent("org", options), { ok: true });
  assert.deepEqual(readRuntimeCap("org", 450, options), { ok: true });
  assert.deepEqual(calls, [
    ["launchctl", "kickstart", "-k", "gui/501/com.berlysia.gh-auth.org-agent"],
    ["launchctl", "print", "gui/501/com.berlysia.gh-auth.org-agent"],
  ]);
  for (const status of [1, null]) {
    const failed = { ...options, run: () => ({ status, stdout: print() }) };
    assert.equal(restartAgent("org", failed).ok, false);
    const result = readRuntimeCap("org", 450, failed);
    assert.equal(result.ok, false);
    if (!result.ok)
      assert.match(
        result.reason,
        /launchctl print gui\/501\/com\.berlysia\.gh-auth\.org-agent/,
      );
  }
});
