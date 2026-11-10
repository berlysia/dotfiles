// ptyUnlock runs a fake `ghtkn` under the real util-linux `script`, because the
// fake must sit where the real one sits: as a grandchild of script, in the
// session of script's `sh`. Starting it directly would miss every stop-path bug.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import {
  ptyUnlock,
  type PtyUnlockOptions,
  type PtyUnlockResult,
} from "../home/dot_local/share/gh-auth/lib/pty-unlock.ts";

const modulePath = path.join(
  import.meta.dirname,
  "../home/dot_local/share/gh-auth/lib/pty-unlock.ts",
);
// stop() leaves a 5 s "wait for exit" timer pending after every stop, which
// would keep this test process alive for 5 s after the last test. The real
// callers end with process.exit, so only the test needs the timer unref'd.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
  const timer = realSetTimeout(fn, ms, ...args);
  if ((ms ?? 0) >= 4000) timer.unref();
  return timer;
}) as typeof setTimeout;

const hasScript = spawnSync("sh", ["-c", "command -v script"]).status === 0;

const PASSPHRASE = "Tq9x Rk2/zz: not-a-real-passphrase";
const PROMPT = "Enter the agent passphrase: ";

// Modes (FAKE_MODE): ok, delay (prompt after 1 s), echo-on (echo stays on for
// 200 ms after the prompt), noprompt, hang (never exits after reading), twice
// (a second prompt), reject (exit 1 after reading), exit-early (exit 1 before
// any prompt), setsid-deaf (own session, ignores TERM and HUP, then hangs).
const FAKE_GHTKN = `#!/bin/bash
s="$FAKE_STATE"
mode="$FAKE_MODE"
hold() {
  case "$1" in *.*) perl -e 'select(undef, undef, undef, $ARGV[0])' "$1" ;;
  *) read -r -t "$1" <> "$s/hold" ;; esac
}
if [ "$mode" = setsid-deaf ] && [ -z "$DID_SETSID" ]; then
  DID_SETSID=1 exec perl -MPOSIX -e 'my $p=fork() // die $!; if ($p) { waitpid($p, 0); exit($? >> 8) } POSIX::setsid() >= 0 or die $!; exec @ARGV or die $!' -- "$0" "$@"
fi
[ "$mode" = setsid-deaf ] && trap '' TERM HUP
echo "$$" > "$s/pid"
printf '%s\\n' "$*" > "$s/args"
env | sort > "$s/env"
if [ -t 0 ]; then echo tty > "$s/tty"; else echo notty > "$s/tty"; fi
if [ -d /proc/self ]; then
  read -r _ _ _ gp _ < "/proc/$PPID/stat"
  cp "/proc/$gp/cmdline" "$s/script-cmdline"
  cp "/proc/$gp/environ" "$s/script-environ"
else
  /bin/ps -p "$PPID" -o command= > "$s/script-cmdline"
  /bin/ps eww -p "$PPID" -o command= > "$s/script-environ"
fi
case "$mode" in
  exit-early) exit 1 ;;
  noprompt) hold 20; exit 0 ;;
  delay) hold 1 ;;
esac
if read -t 0 -u 0 _probe 2>/dev/null; then echo yes > "$s/pending-before-prompt"; else echo no > "$s/pending-before-prompt"; fi
if [ "$mode" != echo-on ] && [ "$(uname -s)" = Darwin ]; then stty -echo; fi
printf '${PROMPT}'
if [ "$mode" = echo-on ]; then hold 0.2; fi
if [ "$mode" = echo-on ] || [ "$(uname -s)" != Darwin ]; then stty -echo; fi
IFS= read -r line
printf '%s\\n' "$line" > "$s/received"
case "$mode" in
  hang | setsid-deaf) hold 20; exit 0 ;;
  twice)
    printf '\\n${PROMPT}'
    if IFS= read -r -t 5 line2; then printf '%s\\n' "$line2" > "$s/received2"; fi
    exit 0 ;;
  reject) exit 1 ;;
esac
exit 0
`;

type Fixture = {
  root: string;
  state: string;
  ghtknPath: string;
  env: NodeJS.ProcessEnv;
};

function makeFixture(mode: string): Fixture {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "gh-auth-pty-")),
  );
  const bin = path.join(root, "bin");
  const state = path.join(root, "state");
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  spawnSync("mkfifo", [path.join(state, "hold")]);
  const ghtknPath = path.join(bin, "ghtkn");
  fs.writeFileSync(ghtknPath, FAKE_GHTKN, { mode: 0o755 });
  if (process.platform === "darwin")
    fs.writeFileSync(
      path.join(bin, "ps"),
      `#!/usr/bin/perl
use strict; use warnings;
my $pid = 0;
if (open(my $p, '<', "$ENV{FAKE_STATE}/pid")) { $pid=<$p>; chomp $pid; }
open(my $ps, '-|', '/bin/ps', @ARGV) or die $!;
while (<$ps>) {
  s/^(\\s*$pid\\s+\\d+\\s+.*?\\d{4})\\s+.*$/$1 ghtkn/ if $pid;
  print;
}
close $ps; exit($? >> 8);
`,
      { mode: 0o755 },
    );
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: root,
    FAKE_STATE: state,
    FAKE_MODE: mode,
  };
  return { root, state, ghtknPath, env };
}

// Every process whose command line mentions the fixture's directory.
function leftovers(root: string): string[] {
  const deadline = Date.now() + 300;
  for (;;) {
    const out = spawnSync("pgrep", ["-f", root], { encoding: "utf8" }).stdout;
    const pids = out.split("\n").filter(Boolean);
    if (pids.length === 0 || Date.now() > deadline) return pids;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
}

// Runs one case and always cleans up, killing anything the case left behind.
async function withFixture(
  mode: string,
  body: (fx: Fixture) => Promise<void>,
): Promise<void> {
  const fx = makeFixture(mode);
  try {
    await body(fx);
  } finally {
    spawnSync("pkill", ["-9", "-f", fx.root]);
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
}

function runPty(
  fx: Fixture,
  extra: Partial<PtyUnlockOptions> = {},
): Promise<PtyUnlockResult> {
  return ptyUnlock({
    ghtknPath: fx.ghtknPath,
    passphrase: PASSPHRASE,
    env: fx.env,
    restartAgent: async () => ({ ok: true }),
    ...extra,
  });
}

function recorded(fx: Fixture, name: string): string | null {
  const file = path.join(fx.state, name);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

// Nothing the fake recorded about how it was started may hold the value; only
// the line it read from the terminal (received*) may.
function assertNoSecretInRecords(fx: Fixture): void {
  for (const name of fs.readdirSync(fx.state)) {
    if (name.startsWith("received") || name === "hold") continue;
    const text = fs.readFileSync(path.join(fx.state, name), "latin1");
    assert.ok(!text.includes(PASSPHRASE), `${name} holds the passphrase`);
    assert.ok(!text.includes("Tq9x"), `${name} holds part of the passphrase`);
  }
}

const opts = { skip: !hasScript && "needs script" };
const FAST = { promptTimeoutMs: 400, finishTimeoutMs: 400, killGraceMs: 200 };

describe(
  "ptyUnlock under a real script",
  { concurrency: process.platform === "darwin" ? 1 : true },
  () => {
    test(
      "writes the passphrase once after the prompt and reports unlocked",
      opts,
      () =>
        withFixture("ok", async (fx) => {
          const result = await runPty(fx);
          assert.deepEqual(result, { kind: "unlocked" });
          assert.equal(recorded(fx, "received"), `${PASSPHRASE}\n`);
          assert.equal(recorded(fx, "tty")?.trim(), "tty");
          assert.equal(recorded(fx, "pending-before-prompt")?.trim(), "no");
          assert.equal(
            recorded(fx, "args")?.trim(),
            "agent unlock --enable-refresh",
          );
          assert.deepEqual(leftovers(fx.root), []);
        }),
    );

    test(
      "script gets the fixed argv and nothing records the passphrase",
      opts,
      () =>
        withFixture("ok", async (fx) => {
          assert.deepEqual(await runPty(fx), { kind: "unlocked" });
          if (process.platform === "darwin") {
            assert.match(
              recorded(fx, "script-cmdline") ?? "",
              /script -q \/dev\/null .*ghtkn agent unlock --enable-refresh/,
            );
          } else {
            const argv = (recorded(fx, "script-cmdline") ?? "").split("\0");
            assert.deepEqual(argv.slice(0, 4), [
              "script",
              "-qec",
              `${fx.ghtknPath} agent unlock --enable-refresh`,
              "/dev/null",
            ]);
            assert.equal(
              argv.filter(Boolean).length,
              4,
              "no extra script argument",
            );
          }
          assertNoSecretInRecords(fx);
          assert.ok(
            !JSON.stringify(
              await Promise.resolve({ kind: "unlocked" }),
            ).includes("Tq9x"),
          );
        }),
    );

    test("nothing is written before a prompt that comes 1 s late", opts, () =>
      withFixture("delay", async (fx) => {
        const started = Date.now();
        const result = await runPty(fx);
        assert.deepEqual(result, { kind: "unlocked" });
        assert.ok(Date.now() - started >= 1000, "the fake waited 1 s");
        assert.equal(recorded(fx, "pending-before-prompt")?.trim(), "no");
        assert.equal(recorded(fx, "received"), `${PASSPHRASE}\n`);
      }),
    );

    test(
      "echo left on after the prompt does not leak the value into the result",
      opts,
      () =>
        withFixture("echo-on", async (fx) => {
          const result = await runPty(fx);
          assert.deepEqual(result, { kind: "unlocked" });
          assert.ok(!JSON.stringify(result).includes("Tq9x"));
          assert.equal(recorded(fx, "received"), `${PASSPHRASE}\n`);
          assertNoSecretInRecords(fx);
          assert.deepEqual(leftovers(fx.root), []);
        }),
    );

    test("no prompt times out and leaves no child or grandchild", opts, () =>
      withFixture("noprompt", async (fx) => {
        const started = Date.now();
        assert.deepEqual(await runPty(fx, FAST), { kind: "timeout" });
        assert.ok(Date.now() - started < 3000);
        assert.equal(recorded(fx, "received"), null);
        assert.deepEqual(leftovers(fx.root), []);
      }),
    );

    test(
      "a child that exits 1 before any prompt is cannot-start, not rejected",
      opts,
      () =>
        withFixture("exit-early", async (fx) => {
          assert.deepEqual(await runPty(fx), { kind: "cannot-start" });
          assert.equal(recorded(fx, "received"), null);
          assert.deepEqual(leftovers(fx.root), []);
        }),
    );

    test("exit 1 after the passphrase is rejected with that code", opts, () =>
      withFixture("reject", async (fx) => {
        assert.deepEqual(await runPty(fx), { kind: "rejected", code: 1 });
        assert.equal(recorded(fx, "received"), `${PASSPHRASE}\n`);
        assert.deepEqual(leftovers(fx.root), []);
      }),
    );

    test(
      "a child that never exits after reading times out and is removed",
      opts,
      () =>
        withFixture("hang", async (fx) => {
          assert.deepEqual(await runPty(fx, FAST), { kind: "timeout" });
          assert.equal(recorded(fx, "received"), `${PASSPHRASE}\n`);
          assert.deepEqual(leftovers(fx.root), []);
        }),
    );

    test(
      "a second prompt is not answered: written once, second-prompt",
      opts,
      () =>
        withFixture("twice", async (fx) => {
          // The second prompt ends the run at once; the longer finish limit only
          // keeps a loaded machine from turning it into a timeout.
          assert.deepEqual(
            await runPty(fx, { ...FAST, finishTimeoutMs: 5_000 }),
            {
              kind: "second-prompt",
            },
          );
          assert.equal(recorded(fx, "received"), `${PASSPHRASE}\n`);
          assert.equal(
            recorded(fx, "received2"),
            null,
            "written a second time",
          );
          assert.deepEqual(leftovers(fx.root), []);
        }),
    );

    test(
      "a setsid child that ignores TERM and HUP is killed by pid",
      opts,
      () =>
        withFixture("setsid-deaf", async (fx) => {
          const started = Date.now();
          assert.deepEqual(
            await runPty(fx, {
              ...FAST,
              promptTimeoutMs:
                process.platform === "darwin" ? 3000 : FAST.promptTimeoutMs,
            }),
            { kind: "timeout" },
          );
          assert.equal(recorded(fx, "received"), `${PASSPHRASE}\n`);
          assert.ok(
            Date.now() - started >= 400,
            "finish timeout was waited out",
          );
          assert.deepEqual(leftovers(fx.root), []);
        }),
    );

    test("a deaf setsid child that never prompts is removed too", opts, () =>
      withFixture("setsid-deaf", async (fx) => {
        fs.writeFileSync(
          path.join(fx.root, "bin/ghtkn"),
          FAKE_GHTKN.replace(`printf '${PROMPT}'`, "hold 20"),
          { mode: 0o755 },
        );
        assert.deepEqual(await runPty(fx, FAST), { kind: "timeout" });
        assert.deepEqual(leftovers(fx.root), []);
      }),
    );

    test(
      "a path that is not plain characters is cannot-start and runs nothing",
      opts,
      () =>
        withFixture("ok", async (fx) => {
          const marker = path.join(fx.root, "ran");
          for (const bad of [
            `${fx.root}/bin/ghtkn; touch ${marker}`,
            `${fx.root}/bin/$(touch ${marker})`,
            `${fx.root}/bin/gh tkn`,
            `${fx.root}/bin/ghtkn'`,
          ]) {
            assert.deepEqual(await runPty(fx, { ghtknPath: bad }), {
              kind: "cannot-start",
            });
          }
          assert.equal(fs.existsSync(marker), false);
          assert.equal(recorded(fx, "pid"), null);
        }),
    );

    // With no `script` on PATH, spawn emits only
    // "error" and never "exit", so stop() sits out its 5 s wait for an exit that
    // cannot come. The call runs in a driver we stop early, to stay inside the
    // time budget while still asserting the result is reached promptly.
    test(
      "script missing from PATH is cannot-start without a long wait",
      {
        ...opts,
      },
      () =>
        withFixture("ok", async (fx) => {
          const driver = path.join(fx.root, "driver.ts");
          fs.writeFileSync(
            driver,
            `import { ptyUnlock } from ${JSON.stringify(modulePath)};
const r = await ptyUnlock({ ghtknPath: process.env.GHTKN_PATH, passphrase: ${JSON.stringify(PASSPHRASE)}, killGraceMs: 50, env: { ...process.env, PATH: ${JSON.stringify(path.join(fx.root, "nowhere"))} } });
console.log(JSON.stringify(r));
`,
          );
          const child = spawn(process.execPath, [driver], {
            env: { ...fx.env, GHTKN_PATH: fx.ghtknPath },
            stdio: ["ignore", "pipe", "ignore"],
          });
          let out = "";
          child.stdout.on("data", (c) => (out += c));
          await new Promise((r) => setTimeout(r, 1200));
          child.kill("SIGKILL");
          assert.deepEqual(JSON.parse(out || "null"), { kind: "cannot-start" });
          assert.equal(recorded(fx, "pid"), null);
        }),
    );
  },
);

// A parent signal during the wait stops the child the same way, then exits.
describe(
  "ptyUnlock when its parent is signalled",
  { concurrency: process.platform === "darwin" ? 1 : true },
  () => {
    for (const [signal, code] of [
      ["SIGTERM", 143],
      ["SIGINT", 130],
    ] as const) {
      test(
        `${signal} while waiting for the prompt leaves no child and exits ${code}`,
        opts,
        () =>
          withFixture("noprompt", async (fx) => {
            const driver = path.join(fx.root, "driver.ts");
            fs.writeFileSync(
              driver,
              `import { ptyUnlock } from ${JSON.stringify(modulePath)};
await ptyUnlock({ ghtknPath: process.env.GHTKN_PATH, passphrase: ${JSON.stringify(PASSPHRASE)}, killGraceMs: 200, env: process.env, restartAgent: async () => ({ ok: true }) });
`,
            );
            const child = spawn(process.execPath, [driver], {
              env: { ...fx.env, GHTKN_PATH: fx.ghtknPath },
              stdio: "ignore",
            });
            const exited = new Promise<number | null>((resolve) =>
              child.on("exit", (c) => resolve(c)),
            );
            const deadline = Date.now() + 5000;
            while (recorded(fx, "pid") === null && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 20));
            }
            assert.notEqual(recorded(fx, "pid"), null, "the fake started");
            child.kill(signal);
            assert.equal(await exited, code);
            assert.deepEqual(leftovers(fx.root), []);
          }),
      );
    }
  },
);
