import assert from "node:assert/strict";
import { test } from "node:test";
import {
  loadPat,
  type PatLoadRunner,
} from "../home/dot_local/share/gh-auth/lib/pat-load.ts";
import type { GhAuthConfig } from "../home/dot_local/share/gh-auth/lib/config.ts";
import type { AgentReply } from "../home/dot_local/share/gh-auth/lib/agent-client.ts";

const NOW = Date.parse("2026-11-09T00:00:00Z");
const DAY = 86_400_000;
const config: GhAuthConfig = {
  agentLifetimeMinutes: 450,
  promptOnShellStart: true,
  onePassword: {
    vault: "vault",
    defaultPatItem: "pat-item",
    orgOauthItem: "",
    ghtknPassphraseItem: "",
  },
};
const reader = {
  readPat: () => {
    throw new Error("the injected runner must read the PAT");
  },
};

function fixture(state: AgentReply["kind"] = "closed", days = 30) {
  const calls: string[] = [];
  const held = {
    token: "test-pat-only",
    expiresAt: new Date(NOW + days * DAY).toISOString(),
  };
  let gets = 0;
  const runner: PatLoadRunner = {
    platform: "linux",
    env: { HOME: "/home/test" },
    get: async () => {
      calls.push("get");
      return gets++ === 0 && state !== "closed"
        ? state === "token"
          ? { kind: "token", ...held }
          : { kind: state }
        : { kind: "closed" };
    },
    read: (_op, vault, item) => {
      assert.equal(vault, "vault");
      assert.equal(item, "pat-item");
      calls.push("read");
      return { ok: true, value: held };
    },
    command: (file, args, timeoutMs) => {
      assert.equal(file, "systemctl");
      assert.equal(timeoutMs, 30_000);
      assert.equal(args[0], "--user");
      assert.equal(args.at(-1), "gh-pat-agent.service");
      calls.push(args[1] ?? "");
      return {
        status: 0,
        stdout: "RuntimeMaxUSec=7h 30min\nNeedDaemonReload=no\n",
      };
    },
    load: async (token) => {
      calls.push("load");
      assert.deepEqual(token, held);
      return { ok: true };
    },
    now: () => NOW,
    sleep: async () => {},
  };
  return { calls, held, runner };
}

test("an open pat agent does not read 1Password or restart", async () => {
  const f = fixture("token");
  assert.deepEqual(await loadPat(reader, config, f.runner), {
    ok: true,
    loaded: false,
  });
  assert.deepEqual(f.calls, ["get"]);
});

for (const state of ["closed", "stopped", "no-answer"] as const) {
  test(`${state}: read, restart, cap check and load in order`, async () => {
    const f = fixture(state);
    assert.deepEqual(await loadPat(reader, config, f.runner), {
      ok: true,
      loaded: true,
    });
    assert.deepEqual(f.calls, [
      "get",
      "read",
      "restart",
      "show",
      "get",
      "load",
    ]);
  });
}

for (const days of [3, 14, 15]) {
  test(`${days} days remaining: the warning boundary is inclusive`, async () => {
    const f = fixture("closed", days);
    const result = await loadPat(reader, config, f.runner);
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error(result.reason);
    assert.equal(result.loaded, true);
    if (days <= 14) {
      assert.match(
        result.warning ?? "",
        /the default PAT expires at .*; create a new public_repo PAT/,
      );
      assert.equal((result.warning ?? "").split("\n").length, 1);
    } else assert.equal(result.warning, undefined);
  });
}

test("an expired PAT is not handed over and explains replacement", async () => {
  const f = fixture("closed", -1);
  const result = await loadPat(reader, config, f.runner);
  assert.equal(result.ok, false);
  if (result.ok) throw new Error("unexpected success");
  assert.match(result.reason, /the PAT expired at/);
  assert.match(result.next, /create a new public_repo PAT/);
  assert.deepEqual(f.calls, ["get", "read"]);
});

for (const key of ["vault", "defaultPatItem"] as const) {
  test(`${key} is required without reading 1Password`, async () => {
    const f = fixture();
    const result = await loadPat(
      reader,
      { ...config, onePassword: { ...config.onePassword, [key]: "" } },
      f.runner,
    );
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unexpected success");
    assert.match(result.reason, new RegExp(key));
    assert.deepEqual(f.calls, ["get"]);
  });
}

for (const reason of [
  "op item get failed (exit 1): no such item",
  "op item get failed (exit signal):",
  "op timed out",
]) {
  test(`an unreadable or timed out op result: ${reason}`, async () => {
    const f = fixture();
    f.runner.read = () => ({ ok: false, reason });
    const result = await loadPat(reader, config, f.runner);
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unexpected success");
    assert.match(
      result.reason,
      reason.includes("exit 1") ? /PAT could not be read/ : /timed out/,
    );
    assert.deepEqual(f.calls, ["get"]);
  });
}

for (const failure of [
  "restart",
  "show",
  "cap",
  "restart-timeout",
  "show-timeout",
]) {
  test(`${failure} prevents the load`, async () => {
    const f = fixture();
    const run = f.runner.command;
    f.runner.command = (file, args, timeout, env) => {
      const result = run(file, args, timeout, env);
      if (failure === "cap")
        return {
          ...result,
          stdout: "RuntimeMaxUSec=infinity\nNeedDaemonReload=no\n",
        };
      if (failure === args[1] || failure === `${args[1]}-timeout`)
        return { status: 1, stdout: "", timedOut: failure.endsWith("timeout") };
      return result;
    };
    const result = await loadPat(reader, config, f.runner);
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unexpected success");
    assert.match(
      result.reason,
      failure.endsWith("timeout")
        ? /timed out/
        : failure === "cap"
          ? /RuntimeMaxUSec/
          : new RegExp(failure),
    );
    assert.equal(f.calls.includes("load"), false);
  });
}

for (const error of ["already_loaded", "bad_kind"]) {
  test(`an agent refusal (${error}) is not a loaded result`, async () => {
    const f = fixture();
    f.runner.load = async () => ({
      ok: false,
      reason: `the pat agent refused the load: ${error}`,
    });
    const result = await loadPat(reader, config, f.runner);
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("unexpected success");
    assert.match(result.reason, new RegExp(`refused.*${error}`));
  });
}

test("a restarted agent can take a moment to become ready", async () => {
  const f = fixture();
  let gets = 0;
  f.runner.get = async () => ({ kind: ++gets <= 2 ? "stopped" : "closed" });
  f.runner.sleep = async (ms) => {
    assert.equal(ms, 100);
    f.calls.push("sleep");
  };
  assert.equal((await loadPat(reader, config, f.runner)).ok, true);
  assert.equal(f.calls.filter((c) => c === "sleep").length, 1);
});

test("an agent which never becomes ready is bounded", async () => {
  const f = fixture();
  let now = NOW;
  f.runner.get = async () => ({ kind: "stopped" });
  f.runner.now = () => now;
  f.runner.sleep = async (ms) => {
    now += ms;
  };
  const result = await loadPat(reader, config, f.runner);
  assert.equal(result.ok, false);
  if (result.ok) throw new Error("unexpected success");
  assert.match(result.reason, /timed out/);
  assert.equal(f.calls.includes("load"), false);
});

test("exceptions stay inside pat-load and do not expose their message", async () => {
  const f = fixture();
  f.runner.read = () => {
    throw new Error("test-secret-must-not-be-printed");
  };
  const result = await loadPat(reader, config, f.runner);
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), /test-secret/);
});

for (const failure of [
  "none",
  "restart",
  "print",
  "kind",
  "bun",
  "supervisor",
  "short",
  "missing",
  "truncated",
]) {
  test(`darwin ${failure}: only a verified job receives the PAT`, async () => {
    const f = fixture();
    f.runner.platform = "darwin";
    f.runner.domain = "gui";
    const bun = "/home/test/.local/share/mise/shims/bun";
    const lifetime = "/home/test/.local/share/gh-auth/lifetime.ts";
    f.runner.command = (file, args) => {
      assert.equal(file, "launchctl");
      assert.match(
        args.at(-1)!,
        /^gui\/\d+\/com\.berlysia\.gh-auth\.pat-agent$/,
      );
      f.calls.push(args[0]!);
      if (args[0] === "kickstart") {
        assert.equal(args[1], "-k");
        return { status: failure === "restart" ? 1 : 0, stdout: "" };
      }
      let text = `job = {\n program = ${failure === "bun" ? "/wrong/bun" : bun}\n arguments = {\n ${bun}\n ${failure === "supervisor" ? "/wrong/lifetime.ts" : lifetime}\n ${failure === "kind" ? "org" : "pat"}\n }\n}\n`;
      if (failure === "missing") text = "job = {\n state = running\n}\n";
      if (failure === "short") text = text.replace(" pat\n", "");
      if (failure === "truncated") text = text.slice(0, -3);
      return { status: failure === "print" ? 1 : 0, stdout: text };
    };
    const result = await loadPat(reader, config, f.runner);
    assert.equal(result.ok, failure === "none");
    assert.equal(f.calls.includes("load"), failure === "none");
    if (!result.ok && failure !== "restart")
      assert.match(result.reason, /launchctl print/);
  });
}
