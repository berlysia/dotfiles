// ptyUnlock runs a fake `ghtkn` under the real util-linux `script`, because the
// fake must sit where the real one sits: as a grandchild of script, in the
// session of script's `sh`. Starting it directly would miss every stop-path bug.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { describe, test } from "node:test";
import {
  ptyUnlock,
  type PtyUnlockOptions,
} from "../home/dot_local/share/gh-auth/lib/pty-unlock.ts";
import { listProcesses } from "../home/dot_local/share/gh-auth/lib/platform.ts";
import { resetGhtknAgent } from "../home/dot_local/share/gh-auth/ghtkn-unlock.ts";

const modulePath = path.join(
  import.meta.dirname,
  "../home/dot_local/share/gh-auth/lib/pty-unlock.ts",
);
const PASSPHRASE = "Tq9x Rk2/zz: not-a-real-passphrase";
type Fixture = {
  root: string;
  state: string;
  ghtknPath: string;
  env: NodeJS.ProcessEnv;
};
function recorded(fx: Fixture, name: string): string | null {
  const file = path.join(fx.state, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}
// The interpreter name differs from the native ghtkn executable. Only that
// name is replaced; ancestry, pid and start time come from the real OS.
async function portableFixture(
  mode: string,
  body: (fx: Fixture, options: PtyUnlockOptions) => Promise<void>,
): Promise<void> {
  const root = fs.realpathSync(
    fs.mkdtempSync(
      path.join(process.platform === "darwin" ? "/tmp" : os.tmpdir(), "pty-"),
    ),
  );
  const ghtknPath = path.join(root, "ghtkn");
  fs.writeFileSync(
    ghtknPath,
    `#!/usr/bin/perl
use strict; use warnings;
open(my $p, '>', "$ENV{HOME}/pid") or die $!; print $p $$; close $p;
open(my $tty, '+<', '/dev/tty') or die $!;
select((select($tty), $|=1)[0]);
system('stty -echo < /dev/tty');
if ($ENV{FAKE_MODE} eq 'noprompt') { sleep 20; exit 0; }
if ($ENV{FAKE_MODE} eq 'delay') { select(undef, undef, undef, 0.2); }
print $tty 'Enter the agent passphrase: ';
my $line = <$tty>;
exit 3 unless defined $line;
open(my $r, '>', "$ENV{HOME}/received") or die $!; print $r length($line); close $r;
if ($ENV{AGENT_PORT}) {
  require IO::Socket::INET;
  my $s = IO::Socket::INET->new(PeerAddr => '127.0.0.1', PeerPort => $ENV{AGENT_PORT}, Proto => 'tcp') or die $!;
  print $s "UNLOCK\\n"; close $s;
}
if ($ENV{FAKE_MODE} eq 'twice') { print $tty 'Enter the agent passphrase: '; }
if ($ENV{FAKE_MODE} ne 'ok') { sleep 3; }
open(my $m, '>', "$ENV{HOME}/success") or die $!; print $m 'done'; close $m;
exit 0;
`,
    { mode: 0o755 },
  );
  const env = {
    HOME: root,
    XDG_CONFIG_HOME: root,
    XDG_DATA_HOME: root,
    XDG_RUNTIME_DIR: root,
    PATH: "/usr/bin:/bin",
    FAKE_MODE: mode,
  };
  const fx = { root, state: root, ghtknPath, env };
  const options: PtyUnlockOptions = {
    ghtknPath,
    passphrase: PASSPHRASE,
    env,
    promptTimeoutMs: 5000,
    finishTimeoutMs: mode === "ok" ? 2_000 : 500,
    killGraceMs: 100,
    listProcesses: () => {
      const result = listProcesses();
      if (!result.ok) return result;
      const pid = Number(recorded(fx, "pid"));
      return {
        ok: true,
        records: result.records.map((r) =>
          r.pid === pid ? { ...r, comm: "ghtkn" } : r,
        ),
      };
    },
    restartAgent: async () => {
      const pid = Number(recorded(fx, "pid"));
      assert.throws(() => process.kill(pid, 0), /ESRCH/);
      fs.writeFileSync(path.join(root, "restart"), "locked");
      return { ok: true };
    },
  };
  try {
    await body(fx, options);
  } finally {
    const pid = Number(recorded(fx, "pid"));
    if (pid > 0) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* exited */
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("portable pty safety", () => {
  test("a listing failure before the prompt can recover without writing early", () =>
    portableFixture("delay", async (fx, options) => {
      options.finishTimeoutMs = 5000;
      const realList = options.listProcesses;
      assert.ok(realList);
      let calls = 0;
      options.listProcesses = () =>
        ++calls === 1
          ? { ok: false, reason: "transient ps failure" }
          : realList();
      assert.deepEqual(await ptyUnlock(options), { kind: "unlocked" });
      assert.ok(calls > 1);
      assert.equal(Number(recorded(fx, "received")), PASSPHRASE.length + 1);
    }));

  for (const reason of ["restart failed", "agent did not answer locked"]) {
    test(`${reason} keeps a failure result and prints the lock hint`, () =>
      portableFixture("hang", async (_fx, options) => {
        options.restartAgent = async () => ({ ok: false, reason });
        const originalWrite = process.stderr.write;
        let output = "";
        process.stderr.write = (chunk) => {
          output += chunk;
          return true;
        };
        try {
          assert.deepEqual(await ptyUnlock(options), { kind: "timeout" });
          assert.match(output, /keys gh lock mine/);
          assert.ok(output.includes(reason));
          assert.ok(!output.includes("agent closed"));
        } finally {
          process.stderr.write = originalWrite;
        }
      }));
  }
  for (const [signal, code] of [
    ["SIGTERM", 143],
    ["SIGINT", 130],
  ] as const) {
    for (const afterWrite of [false, true]) {
      test(`${signal} ${afterWrite ? "after" : "before"} writing cleans up before exit ${code}`, () =>
        portableFixture(afterWrite ? "hang" : "noprompt", async (fx) => {
          const driver = path.join(fx.root, "driver.ts");
          const platformPath = path.join(
            path.dirname(modulePath),
            "platform.ts",
          );
          fs.writeFileSync(
            driver,
            `import fs from 'node:fs';
import { ptyUnlock } from ${JSON.stringify(modulePath)};
import { listProcesses } from ${JSON.stringify(platformPath)};
await ptyUnlock({ ghtknPath: ${JSON.stringify(fx.ghtknPath)},
  passphrase: ${JSON.stringify(PASSPHRASE)}, env: process.env, killGraceMs: 200,
  listProcesses() {
    const result = listProcesses();
    if (!result.ok) return result;
    const file = process.env.HOME + '/pid';
    const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
    return { ok: true, records: result.records.map(r => r.pid === pid ? {...r, comm: 'ghtkn'} : r) };
  },
  restartAgent: async () => {
    const pid = Number(fs.readFileSync(process.env.HOME + '/pid', 'utf8'));
    try { process.kill(pid, 0); throw new Error('still alive'); }
    catch (e) { if (e.code !== 'ESRCH') throw e; }
    fs.writeFileSync(process.env.HOME + '/restart', 'locked');
    return { ok: true };
  }
});
`,
          );
          const driverChild = spawn(process.execPath, [driver], {
            env: fx.env,
            stdio: ["ignore", "pipe", "pipe"],
          });
          const exited = new Promise<number | null>((r) =>
            driverChild.once("exit", r),
          );
          let output = "";
          driverChild.stderr.on("data", (chunk) => {
            output += chunk;
          });
          try {
            const deadline =
              Date.now() + (process.platform === "darwin" ? 8000 : 3000);
            while (
              recorded(fx, afterWrite ? "received" : "pid") === null &&
              Date.now() < deadline
            )
              await new Promise((r) => setTimeout(r, 10));
            assert.notEqual(
              recorded(fx, afterWrite ? "received" : "pid"),
              null,
            );
            driverChild.kill(signal);
            assert.equal(await exited, code, output);
            assert.equal(recorded(fx, "restart"), afterWrite ? "locked" : null);
            if (afterWrite) assert.match(output, /agent closed/);
            await new Promise((r) => setTimeout(r, 5000));
            assert.equal(recorded(fx, "success"), null);
          } finally {
            driverChild.kill("SIGKILL");
          }
        }));
    }
  }

  test("restart removes a pending UNLOCK even when a separate LOCK wins the race", () =>
    portableFixture("hang", async (fx, options) => {
      const agentPath = path.join(fx.root, "agent.cjs");
      fs.writeFileSync(
        agentPath,
        `const fs = require('node:fs'), net = require('node:net');
const home = process.env.HOME;
fs.writeFileSync(home + '/agent-state', 'locked');
const server = net.createServer(socket => socket.once('data', data => {
  if (String(data).trim() === 'UNLOCK') {
    fs.writeFileSync(home + '/pending', 'yes');
    setTimeout(() => fs.writeFileSync(home + '/agent-state', 'unlocked'), 1000);
  } else if (String(data).trim() === 'LOCK') {
    fs.writeFileSync(home + '/agent-state', 'locked'); socket.end('locked');
  }
}));
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(home + '/agent-pid', String(process.pid));
  fs.writeFileSync(home + '/port', String(server.address().port));
});
`,
      );
      const agentChild = spawn(process.execPath, [agentPath], {
        env: fx.env,
        stdio: "ignore",
      });
      const bin = path.join(fx.root, "reset-bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, "systemctl"),
        `#!${process.execPath}
import fs from 'node:fs'; import {spawn} from 'node:child_process';
const home = process.env.HOME;
process.kill(Number(fs.readFileSync(home + '/agent-pid')), 'SIGKILL');
fs.rmSync(home + '/port', {force:true});
fs.writeFileSync(home + '/agent-state', 'starting');
fs.appendFileSync(home + '/reset-log', process.argv.slice(2).join(' ') + '\\n');
const child = spawn(process.execPath, [${JSON.stringify(agentPath)}], {env:process.env, detached:true, stdio:'ignore'});
child.unref();
`,
        { mode: 0o755 },
      );
      fs.writeFileSync(
        path.join(bin, "ghtkn"),
        `#!/bin/sh
state=$(cat "$HOME/agent-state")
if [ "$state" = locked ]; then echo '{"agent":{"running":true,"locked":true}}';
else echo '{"agent":{"running":true,"locked":false}}'; fi
`,
        { mode: 0o755 },
      );
      try {
        const ready = Date.now() + 3000;
        while (!recorded(fx, "port") && Date.now() < ready)
          await new Promise((r) => setTimeout(r, 10));
        const port = recorded(fx, "port");
        assert.ok(port);
        options.env = { ...fx.env, AGENT_PORT: port };
        options.finishTimeoutMs = 5000;
        options.restartAgent = () =>
          resetGhtknAgent({ ...fx.env, PATH: `${bin}:/usr/bin:/bin` }, "linux");
        const controller = new AbortController();
        options.signal = controller.signal;
        const result = ptyUnlock(options);
        const pending = Date.now() + 3000;
        while (!recorded(fx, "pending") && Date.now() < pending)
          await new Promise((r) => setTimeout(r, 10));
        assert.equal(recorded(fx, "pending"), "yes");
        await new Promise<void>((resolve, reject) => {
          const socket = net.connect(
            Number(recorded(fx, "port")),
            "127.0.0.1",
            () => socket.write("LOCK\n"),
          );
          socket.on("data", () => socket.end());
          socket.on("end", resolve);
          socket.on("error", reject);
        });
        controller.abort();
        assert.deepEqual(await result, { kind: "cancelled" });
        await new Promise((r) => setTimeout(r, 1200));
        assert.equal(recorded(fx, "agent-state"), "locked");
        assert.equal(
          recorded(fx, "reset-log"),
          "--user restart ghtkn-agent.service\n",
        );
      } finally {
        agentChild.kill("SIGKILL");
        const pid = Number(recorded(fx, "agent-pid"));
        if (pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            /* gone */
          }
        }
      }
    }));

  test("real BSD/GNU script delivers one line through a terminal", () =>
    portableFixture("ok", async (fx, options) => {
      assert.deepEqual(await ptyUnlock(options), { kind: "unlocked" });
      assert.equal(Number(recorded(fx, "received")), PASSPHRASE.length + 1);
      assert.equal(recorded(fx, "restart"), null);
    }));

  for (const listing of ["failed", "none", "multiple"] as const) {
    test(`${listing} identification writes nothing and removes the child`, () =>
      portableFixture("hang", async (fx, options) => {
        const realList = options.listProcesses;
        assert.ok(realList);
        options.listProcesses = () => {
          const result = realList();
          if (listing === "failed") return { ok: false, reason: "ps failed" };
          if (!result.ok) return result;
          if (listing === "none") return { ok: true, records: [] };
          const fixturePid = Number(recorded(fx, "pid"));
          const ghtkn = result.records.find(
            (r) => r.pid === fixturePid && r.comm === "ghtkn",
          );
          return {
            ok: true,
            records: ghtkn
              ? [...result.records, { ...ghtkn, pid: 99999999 }]
              : result.records,
          };
        };
        assert.deepEqual(await ptyUnlock(options), { kind: "not-identified" });
        assert.equal(recorded(fx, "received"), null);
        assert.equal(recorded(fx, "restart"), null);
        const pid = Number(recorded(fx, "pid"));
        const deadline = Date.now() + 1000;
        while (Date.now() < deadline) {
          try {
            process.kill(pid, 0);
          } catch {
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.throws(() => process.kill(pid, 0), /ESRCH/);
      }));
  }

  for (const mode of ["hang", "twice", "cancel"] as const) {
    test(`${mode} after writing kills the pid before restarting`, () =>
      portableFixture(mode, async (fx, options) => {
        const controller = new AbortController();
        options.signal = controller.signal;
        const result = ptyUnlock(options);
        if (mode === "cancel") {
          const deadline =
            Date.now() + (process.platform === "darwin" ? 8000 : 3000);
          while (recorded(fx, "received") === null && Date.now() < deadline)
            await new Promise((r) => setTimeout(r, 10));
          assert.notEqual(recorded(fx, "received"), null);
          controller.abort();
        }
        assert.deepEqual(await result, {
          kind:
            mode === "hang"
              ? "timeout"
              : mode === "twice"
                ? "second-prompt"
                : "cancelled",
        });
        assert.equal(recorded(fx, "restart"), "locked");
        await new Promise((r) => setTimeout(r, 5000));
        assert.equal(recorded(fx, "success"), null);
      }));
  }

  test("a surviving pid still restarts and gets a distinct failure", () =>
    portableFixture("hang", async (fx, options) => {
      const calls: Array<number | string> = [];
      const pid = () => Number(recorded(fx, "pid"));
      options.kill = (target, signal) => {
        if (target === pid()) {
          calls.push(signal ?? "SIGTERM");
          return true;
        }
        return process.kill(target, signal);
      };
      options.restartAgent = async () => {
        calls.push("restart");
        return { ok: true };
      };
      assert.deepEqual(await ptyUnlock(options), { kind: "not-stopped" });
      assert.ok(calls.indexOf("SIGKILL") < calls.indexOf(0));
      assert.equal(calls.at(-1), "restart");
    }));

  test("a changed start time skips SIGKILL but still checks and restarts", () =>
    portableFixture("hang", async (_fx, options) => {
      const signals: Array<number | string> = [];
      options.startTime = () => "reused";
      options.kill = (_pid, signal) => {
        signals.push(signal ?? "SIGTERM");
        return true;
      };
      options.restartAgent = async () => ({ ok: true });
      assert.deepEqual(await ptyUnlock(options), { kind: "not-stopped" });
      assert.ok(!signals.includes("SIGKILL"));
      assert.ok(signals.includes(0));
    }));
});
