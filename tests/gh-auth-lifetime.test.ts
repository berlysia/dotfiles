import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  existsSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import {
  runLifetime,
  type LifetimeOptions,
} from "../home/dot_local/share/gh-auth/lifetime.ts";

function fixture(t: import("node:test").TestContext, minutes = 2) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "gh-lifetime-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, ".config/gh-auth/config.json");
  mkdirSync(path.dirname(config), { recursive: true });
  writeFileSync(
    config,
    JSON.stringify({
      agentLifetimeMinutes: minutes,
      promptOnShellStart: false,
      onePassword: { vault: "", orgOauthItem: "", defaultPatItem: "" },
    }),
  );
  const timers: { ms: number; fire: () => void; cancelled: boolean }[] = [];
  const signals: string[] = [];
  const errors: string[] = [];
  const commands: { command: string[]; env: NodeJS.ProcessEnv }[] = [];
  let finish!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    finish = resolve;
  });
  let term = () => {};
  const options: LifetimeOptions = {
    env: { HOME: home, XDG_RUNTIME_DIR: path.join(home, "ignored") },
    platform: "darwin",
    configPath: config,
    coreZero: () => true,
    now: () => 1_000_000,
    schedule: (fn, ms) => {
      const timer = { ms, fire: fn, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    onTerm: (fn) => {
      term = fn;
      return () => {
        term = () => {};
      };
    },
    signalGroup: (signal) => {
      signals.push(signal);
      term();
    },
    start: (command, env) => {
      commands.push({ command, env });
      return { exited };
    },
    error: (line) => errors.push(line),
  };
  const stopAt = path.join(home, ".cache/gh-auth/run/org.stop-at");
  return {
    home,
    config,
    options,
    timers,
    signals,
    errors,
    commands,
    finish: (code: number) => finish(code),
    term: () => term(),
    stopAt,
  };
}

test("invalid kind, missing/invalid config and unsafe core limits never start a child", async (t) => {
  const f = fixture(t);
  assert.notEqual(await runLifetime("foo", f.options), 0);
  assert.equal(f.commands.length, 0);
  rmSync(f.config);
  assert.notEqual(await runLifetime("org", f.options), 0);
  assert.match(f.errors.at(-1)!, new RegExp(f.config));
  writeFileSync(f.config, "{}");
  assert.notEqual(await runLifetime("org", f.options), 0);
  assert.equal(f.commands.length, 0);
  const other = fixture(t);
  other.options.coreZero = () => false;
  assert.notEqual(await runLifetime("org", other.options), 0);
  assert.match(other.errors[0]!, /core/);
  assert.equal(other.commands.length, 0);
  assert.ok(
    [...f.errors, ...other.errors].every((line) => !line.includes("\n")),
  );
});

for (const kind of ["ghtkn", "org", "pat"] as const) {
  test(`${kind}: shim command, inherited group and private stop-at; child exit 3 passes through`, async (t) => {
    const f = fixture(t);
    const result = runLifetime(kind, f.options);
    const shim = path.join(f.home, ".local/share/mise/shims");
    assert.deepEqual(
      f.commands[0]?.command,
      kind === "ghtkn"
        ? [path.join(shim, "ghtkn"), "agent", "start"]
        : [
            path.join(shim, "bun"),
            "run",
            path.join(f.home, ".local/share/gh-auth/agent.ts"),
          ],
    );
    if (kind !== "ghtkn")
      assert.equal(f.commands[0]?.env.GH_AUTH_AGENT_KIND, kind);
    const file = path.join(path.dirname(f.stopAt), `${kind}.stop-at`);
    assert.equal(readFileSync(file, "utf8"), "1120\n");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    f.finish(3);
    assert.equal(await result, 3);
    assert.equal(existsSync(file), false);
    assert.ok(f.timers.every((timer) => timer.cancelled));
    assert.deepEqual(f.signals, []);
  });
}

test("cap sends group TERM once, cleans stop-at and cancels grace when the child exits", async (t) => {
  const f = fixture(t);
  const result = runLifetime("org", f.options);
  assert.equal(f.timers[0]?.ms, 120_000);
  f.timers[0]!.fire();
  f.term();
  assert.deepEqual(f.signals, ["SIGTERM"]);
  assert.equal(f.timers[1]?.ms, 10_000);
  f.finish(143);
  assert.equal(await result, 143);
  assert.equal(existsSync(f.stopAt), false);
  assert.equal(f.timers[1]?.cancelled, true);
});

test("external TERM uses the cap stop path; ignoring TERM escalates after injected grace", async (t) => {
  const f = fixture(t);
  f.options.graceMs = 5;
  const result = runLifetime("org", f.options);
  f.term();
  assert.deepEqual(f.signals, ["SIGTERM"]);
  assert.equal(f.timers[1]?.ms, 5);
  f.timers[1]!.fire();
  assert.deepEqual(f.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(existsSync(f.stopAt), false);
  f.finish(137);
  assert.equal(await result, 137);
});

for (const ignoresTerm of [false, true]) {
  test(
    `real child ${ignoresTerm ? "ignores TERM and is killed with its supervisor" : "exits on group TERM"}`,
    {
      skip:
        process.env.GH_AUTH_LAUNCHD_PROCESS_TESTS !== "1" &&
        "test:heavy runs process checks outside the unit time budget",
    },
    async (t) => {
      const f = fixture(t);
      const shims = path.join(f.home, ".local/share/mise/shims");
      mkdirSync(shims, { recursive: true });
      writeFakeBin(
        path.join(shims, "bun"),
        `#!/bin/sh
trap ${ignoresTerm ? "''" : "'exit 0'"} TERM
printf '%s\\n' "$$" > "$HOME/ready"
while :; do :; done
`,
      );
      const harness = path.join(f.home, "supervisor.mjs");
      writeFileSync(
        harness,
        `import { existsSync } from 'node:fs';
import { runLifetime } from ${JSON.stringify(new URL("../home/dot_local/share/gh-auth/lifetime.ts", import.meta.url).href)};
process.exit(await runLifetime('org', {
  env: process.env, platform: 'darwin', configPath: ${JSON.stringify(f.config)}, coreZero: () => true, graceMs: 15,
  schedule: (fn, ms) => {
    if (ms <= 15) { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); }
    const timer = setInterval(() => { if (existsSync(process.env.HOME + '/ready')) { clearInterval(timer); fn(); } }, 1);
    return () => clearInterval(timer);
  }
}));\n`,
      );
      const child = spawn(process.execPath, [harness], {
        env: f.options.env,
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
      });
      const killGroup = () => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      };
      t.after(killGroup);
      const deadline = setTimeout(killGroup, 800);
      let stderr = "";
      child.stderr!.on("data", (chunk) => {
        stderr += chunk;
      });
      const result = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      clearTimeout(deadline);
      assert.deepEqual(
        result,
        ignoresTerm
          ? { code: null, signal: "SIGKILL" }
          : { code: 0, signal: null },
        stderr,
      );
      assert.equal(existsSync(f.stopAt), false);
    },
  );
}
