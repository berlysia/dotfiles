import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  parseWaitArgs,
  waitForAgents,
  probeAgent,
  type WaitAgent,
  type WaitState,
} from "../home/dot_local/share/gh-auth/wait.ts";

const repo = path.join(import.meta.dirname, "..");
const waitPath = path.join(repo, "home/dot_local/share/gh-auth/wait.ts");
const keysGh = path.join(repo, "home/dot_local/share/gh-auth/keys-gh.sh");
const bun = spawnSync("sh", ["-c", "command -v bun"], {
  encoding: "utf8",
}).stdout.trim();

function simulation(states: Partial<Record<WaitAgent, WaitState[]>>) {
  let now = 0;
  const calls: WaitAgent[] = [];
  const lines: string[] = [];
  const sleeps: number[] = [];
  const counts = { mine: 0, pat: 0, org: 0 };
  return {
    calls,
    lines,
    sleeps,
    dependencies: {
      now: () => now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
      probe: async (agent: WaitAgent): Promise<WaitState> => {
        calls.push(agent);
        const sequence = states[agent];
        assert.ok(sequence, `unexpected probe: ${agent}`);
        const state = sequence[Math.min(counts[agent]++, sequence.length - 1)];
        assert.ok(state);
        return state;
      },
      write: (line: string) => lines.push(line),
    },
  };
}

test("wait arguments default to all and 1440 minutes and accept the bounds", () => {
  assert.deepEqual(parseWaitArgs([]), { target: "all", timeoutMinutes: 1440 });
  assert.deepEqual(parseWaitArgs(["mine"]), {
    target: "mine",
    timeoutMinutes: 1440,
  });
  assert.deepEqual(parseWaitArgs(["mine", "--timeout", "1440"]), {
    target: "mine",
    timeoutMinutes: 1440,
  });
  assert.throws(
    () => parseWaitArgs(["mine", "--timeout", "1441"]),
    /1 to 1440/,
  );
  assert.deepEqual(parseWaitArgs(["--timeout", "480", "pat"]), {
    target: "pat",
    timeoutMinutes: 480,
  });
  assert.deepEqual(parseWaitArgs(["org", "--timeout", "1"]), {
    target: "org",
    timeoutMinutes: 1,
  });
});

for (const args of [
  ["--timeout", "0"],
  ["--timeout", "1441"],
  ["--timeout", "abc"],
  ["--timeout", "1.5"],
  ["--timeout"],
  ["foo"],
  ["mine", "org"],
  ["--timeout", "1", "--timeout", "2"],
]) {
  test(`invalid wait arguments: ${args.join(" ")}`, () =>
    assert.throws(() => parseWaitArgs(args)));
}

test("mine probes twice, sleeping two seconds between locked and unlocked", async () => {
  const sim = simulation({ mine: ["locked", "unlocked"], pat: ["closed"] });
  assert.equal(
    await waitForAgents(
      { target: "mine", timeoutMinutes: 1 },
      sim.dependencies,
    ),
    0,
  );
  assert.deepEqual(sim.calls, ["mine", "mine"]);
  assert.deepEqual(sim.sleeps, [2000]);
  assert.equal(sim.lines.length, 2);
});

test("mine succeeds without PAT while pat times out with its last state", async () => {
  const mine = simulation({ mine: ["unlocked"], pat: ["closed"] });
  assert.equal(
    await waitForAgents(
      { target: "mine", timeoutMinutes: 1 },
      mine.dependencies,
    ),
    0,
  );
  const pat = simulation({ pat: ["closed"] });
  assert.equal(
    await waitForAgents({ target: "pat", timeoutMinutes: 1 }, pat.dependencies),
    10,
  );
  assert.match(pat.lines.at(-1) ?? "", /pat=closed/);
  assert.equal(
    pat.sleeps.reduce((a, b) => a + b),
    60_000,
  );
});

test("pat waits for its own open state", async () => {
  const sim = simulation({ pat: ["closed", "open"] });
  assert.equal(
    await waitForAgents({ target: "pat", timeoutMinutes: 1 }, sim.dependencies),
    0,
  );
  assert.deepEqual(sim.calls, ["pat", "pat"]);
});

test("org times out with the last closed state", async () => {
  const sim = simulation({ org: ["closed"] });
  assert.equal(
    await waitForAgents({ target: "org", timeoutMinutes: 1 }, sim.dependencies),
    10,
  );
  assert.match(sim.lines.at(-1) ?? "", /org=closed/);
  assert.equal(sim.lines.length, 2);
});

test("all requires mine and org together and never probes PAT", async () => {
  const sim = simulation({
    mine: ["unlocked"],
    org: ["closed", "open"],
    pat: ["closed"],
  });
  assert.equal(
    await waitForAgents({ target: "all", timeoutMinutes: 1 }, sim.dependencies),
    0,
  );
  assert.deepEqual(sim.calls, ["mine", "org", "mine", "org"]);
  assert.deepEqual(sim.sleeps, [2000]);
});

test("stopped, no-answer and unknown keep waiting and appear at timeout", async () => {
  const sim = simulation({ org: ["stopped", "no-answer", "open"] });
  assert.equal(
    await waitForAgents({ target: "org", timeoutMinutes: 1 }, sim.dependencies),
    0,
  );
  assert.equal(sim.calls.length, 3);
  for (const [target, state] of [
    ["mine", "unknown"],
    ["org", "stopped"],
    ["pat", "no-answer"],
  ] as const) {
    const closed = simulation({ [target]: [state] });
    assert.equal(
      await waitForAgents({ target, timeoutMinutes: 1 }, closed.dependencies),
      10,
    );
    assert.ok(closed.lines.at(-1)?.includes(`${target}=${state}`));
  }
  const all = simulation({ mine: ["unknown", "unlocked"], org: ["open"] });
  assert.equal(
    await waitForAgents({ target: "all", timeoutMinutes: 1 }, all.dependencies),
    0,
  );
});

function processFixture(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync(
    fs.mkdtempSync(
      path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), "ghw-"),
    ),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(root, ".local/share"), { recursive: true });
  fs.symlinkSync(
    path.join(repo, "home/dot_local/share/gh-auth"),
    path.join(root, ".local/share/gh-auth"),
  );
  fs.symlinkSync(bun, path.join(bin, "bun"));
  for (const name of ["launchctl", "systemctl", "op", "gh"]) {
    fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 99\n", {
      mode: 0o755,
    });
  }
  fs.writeFileSync(
    path.join(bin, "ghtkn"),
    '#!/bin/sh\n[ "$1" = info ] || exit 99\nprintf \'%s\\n\' \'{"agent":{"running":true,"locked":false}}\'\n',
    { mode: 0o755 },
  );
  return {
    root,
    env: {
      HOME: root,
      XDG_CONFIG_HOME: path.join(root, "config"),
      XDG_STATE_HOME: path.join(root, "state"),
      XDG_CACHE_HOME: path.join(root, "cache"),
      XDG_RUNTIME_DIR: root,
      PATH: `${bin}:/usr/bin:/bin`,
      CLAUDECODE: "1",
      AI_AGENT: "1",
    },
  };
}

async function runProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) {
  const child = spawn(command, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (out += chunk));
  const status = await new Promise((resolve) => child.on("close", resolve));
  return { status, out };
}

test("keys gh wait mine is wired and allowed inside Claude Code", async (t) => {
  const ctx = processFixture(t);
  const result = await runProcess(
    "/bin/bash",
    [keysGh, "wait", "mine"],
    ctx.env,
  );
  assert.equal(result.status, 0, result.out);
  assert.equal(result.out.trim().split("\n").length, 2);
});

test("keys gh wait rejects invalid arguments with 64 and explains all in help", async (t) => {
  const ctx = processFixture(t);
  for (const args of [
    ["--timeout", "0"],
    ["--timeout", "1441"],
    ["--timeout", "abc"],
    ["foo"],
  ]) {
    const result = await runProcess(
      "/bin/bash",
      [keysGh, "wait", ...args],
      ctx.env,
    );
    assert.equal(result.status, 64, result.out);
    assert.match(result.out, /Usage: keys gh/);
  }
  const help = await runProcess("/bin/bash", [keysGh, "--help"], ctx.env);
  assert.equal(help.status, 0);
  assert.match(help.out, /wait \[mine\|pat\|org\|all\]/);
  assert.match(help.out, /all.*mine.*org.*PAT/);
});

test("production probe uses only peek for a simulated minute of waiting", async (t) => {
  const ctx = processFixture(t);
  const dir =
    process.platform === "darwin"
      ? path.join(ctx.root, ".cache/gh-auth/run")
      : path.join(ctx.root, "gh-auth");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const requests: { op: string; kind: string }[] = [];
  const server = net.createServer((socket) =>
    socket.on("data", (chunk) => {
      requests.push(JSON.parse(chunk.toString()));
      socket.end('{"closed":true}\n');
    }),
  );
  await new Promise<void>((resolve) =>
    server.listen(path.join(dir, "agent.sock"), resolve),
  );
  t.after(() => server.close());
  const previous = {
    HOME: process.env.HOME,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  };
  Object.assign(process.env, { HOME: ctx.root, XDG_RUNTIME_DIR: ctx.root });
  t.after(() => {
    for (const key of ["HOME", "XDG_RUNTIME_DIR"] as const) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  const sim = simulation({});
  assert.equal(
    await waitForAgents(
      { target: "org", timeoutMinutes: 1 },
      { ...sim.dependencies, probe: probeAgent },
    ),
    10,
  );
  assert.ok(requests.length >= 30);
  for (const request of requests)
    assert.deepEqual(request, { op: "peek", kind: "org" });
});

for (const [signal, code] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const) {
  test(
    `waiting process exits ${code} on ${signal} without real sleep`,
    { timeout: 1000 },
    async (t) => {
      const ctx = processFixture(t);
      const script = `import { waitMain } from ${JSON.stringify(waitPath)}; process.stdin.resume(); process.exit(await waitMain(["mine"], { now: () => 0, probe: async () => "locked", sleep: async (_ms, signal) => new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener("abort", () => resolve(), {once:true}); }) }));`;
      const child = spawn(bun, ["--no-env-file", "-e", script], {
        env: ctx.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      t.after(() => child.kill("SIGKILL"));
      let output = "";
      let sent = false;
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (!sent) {
          sent = true;
          child.kill(signal);
        }
      });
      const started = performance.now();
      const status = await new Promise((resolve) => child.on("close", resolve));
      assert.equal(status, code);
      assert.ok(performance.now() - started < 1000);
      assert.equal(output.trim().split("\n").length, 2);
    },
  );
}
