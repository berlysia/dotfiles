#!/usr/bin/env node --test

import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { run as runAgyHook } from "../../implementations/agy-mise-guard.ts";
import { run as runClaudeHook } from "../../implementations/block-mise-direct-exec.ts";
import { prepareDenyInput } from "../../lib/deny-input.ts";
import {
  detectMiseDirectExec,
  evaluateMiseDirectExecGuard,
  parseMiseStoreRow,
  selectWinningConsumeId,
} from "../../lib/mise-direct-exec-guard.ts";
import {
  appendRow,
  logStoreError,
  readRecentRows,
} from "../../lib/session-jsonl-store.ts";

const CLAUDE_HOOK_CLI = join(
  import.meta.dirname,
  "../../implementations/block-mise-direct-exec.ts",
);
const AGY_HOOK_CLI = join(
  import.meta.dirname,
  "../../implementations/agy-mise-guard.ts",
);

const BASE_TIME = Date.parse("2026-12-02T12:00:00.000Z");

describe("session-jsonl-store", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          /* ignore */
        }
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir(prefix = "mise-store-"): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  }

  it("handles UTC midnight crossover across yesterday and today files", () => {
    const root = makeTempDir();
    const stateDir = join(root, "state");
    let current = Date.parse("2026-12-01T23:58:00.000Z");
    const deps = { stateDir, now: () => current };
    const owns = (r: unknown) =>
      typeof r === "object" && r !== null && (r as { v?: number }).v === 1;

    const ok1 = appendRow(
      "claude-s1",
      { v: 1, tag: "before-midnight" },
      owns,
      deps,
    );
    assert.equal(ok1, true);

    current = Date.parse("2026-12-02T00:02:00.000Z");
    const ok2 = appendRow(
      "claude-s1",
      { v: 1, tag: "after-midnight" },
      owns,
      deps,
    );
    assert.equal(ok2, true);

    const rows = readRecentRows<{ v: number; tag: string }>(
      "claude-s1",
      (line) => JSON.parse(line) as { v: number; tag: string },
      deps,
    );
    assert.deepEqual(
      rows?.map((r) => r.tag),
      ["before-midnight", "after-midnight"],
    );
    assert.equal(existsSync(join(stateDir, "claude-s1.20261201.jsonl")), true);
    assert.equal(existsSync(join(stateDir, "claude-s1.20261202.jsonl")), true);
    if (process.platform !== "win32") {
      assert.equal(statSync(stateDir).mode & 0o777, 0o700);
      assert.equal(
        statSync(join(stateDir, "claude-s1.20261202.jsonl")).mode & 0o777,
        0o600,
      );
    }
  });

  it("refuses symlinked stateDir, symlinked jsonl file, and unwritable stateDir without modifying targets", () => {
    const root = makeTempDir();
    const targetDir = join(root, "real-dir");
    mkdirSync(targetDir, { mode: 0o700 });
    const symlinkDir = join(root, "link-dir");
    symlinkSync(targetDir, symlinkDir);

    const owns = (r: unknown) =>
      typeof r === "object" && r !== null && (r as { v?: number }).v === 1;
    const parse = (line: string) => JSON.parse(line) as { v: number };

    assert.equal(
      readRecentRows("claude-s1", parse, {
        stateDir: symlinkDir,
        now: () => BASE_TIME,
      }),
      null,
    );
    assert.equal(
      appendRow("claude-s1", { v: 1 }, owns, {
        stateDir: symlinkDir,
        now: () => BASE_TIME,
      }),
      false,
    );
    assert.deepEqual(readdirSync(targetDir), []);

    // Symlinked daily JSONL file
    const stateDir2 = join(root, "state-2");
    mkdirSync(stateDir2, { mode: 0o700 });
    const decoyTarget = join(root, "decoy.txt");
    writeFileSync(decoyTarget, "DO_NOT_OVERWRITE\n");
    symlinkSync(decoyTarget, join(stateDir2, "claude-s1.20261202.jsonl"));

    assert.equal(
      readRecentRows("claude-s1", parse, {
        stateDir: stateDir2,
        now: () => BASE_TIME,
      }),
      null,
    );
    assert.equal(
      appendRow("claude-s1", { v: 1 }, owns, {
        stateDir: stateDir2,
        now: () => BASE_TIME,
      }),
      false,
    );
    assert.equal(readFileSync(decoyTarget, "utf8"), "DO_NOT_OVERWRITE\n");

    // Unwritable (0o500) stateDir
    if (
      process.platform !== "win32" &&
      typeof process.getuid === "function" &&
      process.getuid() !== 0
    ) {
      const readonlyDir = join(root, "ro-dir");
      mkdirSync(readonlyDir, { mode: 0o700 });
      writeFileSync(join(readonlyDir, "claude-s1.20261202.jsonl"), '{"v":1}\n');
      chmodSync(readonlyDir, 0o500);
      assert.equal(
        appendRow("claude-ro", { v: 1 }, owns, {
          stateDir: readonlyDir,
          now: () => BASE_TIME,
        }),
        false,
      );
      chmodSync(readonlyDir, 0o000);
      assert.equal(
        readRecentRows("claude-s1", parse, {
          stateDir: readonlyDir,
          now: () => BASE_TIME,
        }),
        null,
      );
      chmodSync(readonlyDir, 0o700);
    }
  });

  it("sweeps only owned files dated at or before cutoff (now - 2 days) and skips lines over 512 bytes", () => {
    const root = makeTempDir();
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { mode: 0o700 });
    const now = Date.parse("2026-12-05T12:00:00.000Z"); // cutoff = 20261203
    const owns = (r: unknown) =>
      typeof r === "object" &&
      r !== null &&
      (r as { owner?: string }).owner === "mise-guard";

    writeFileSync(
      join(stateDir, "p.20261202.jsonl"),
      '{"owner":"mise-guard"}\n',
    ); // 3d old owned -> sweep
    writeFileSync(
      join(stateDir, "p.20261203.jsonl"),
      '{"owner":"mise-guard"}\n',
    ); // 2d cutoff owned -> sweep
    writeFileSync(
      join(stateDir, "p.20261204.jsonl"),
      '{"owner":"mise-guard"}\n',
    ); // 1d old owned -> keep
    writeFileSync(
      join(stateDir, "other.20261202.jsonl"),
      '{"owner":"other"}\n',
    ); // 3d unowned -> keep

    const oversized = { owner: "mise-guard", pad: "a".repeat(600) };
    assert.equal(
      appendRow("p", oversized, owns, { stateDir, now: () => now }),
      false,
    );
    assert.equal(existsSync(join(stateDir, "p.20261205.jsonl")), false);

    assert.equal(
      appendRow("p", { owner: "mise-guard", ok: true }, owns, {
        stateDir,
        now: () => now,
      }),
      true,
    );
    assert.equal(existsSync(join(stateDir, "p.20261202.jsonl")), false);
    assert.equal(existsSync(join(stateDir, "p.20261203.jsonl")), false);
    assert.equal(existsSync(join(stateDir, "p.20261204.jsonl")), true);
    assert.equal(existsSync(join(stateDir, "other.20261202.jsonl")), true);
    assert.equal(existsSync(join(stateDir, "p.20261205.jsonl")), true);
  });

  it("reads 256 KiB tail cleanly across partial boundaries and truncates oversized errors.log", () => {
    const root = makeTempDir();
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { mode: 0o700 });
    const deps = { stateDir, now: () => BASE_TIME };

    const filePath = join(stateDir, "tail.20261202.jsonl");
    const longPad = "x".repeat(400);
    const lines: string[] = [];
    for (let i = 0; i < 750; i += 1) {
      lines.push(JSON.stringify({ idx: i, pad: longPad }));
    }
    writeFileSync(filePath, `${lines.join("\n")}\n`);

    const rows = readRecentRows<{ idx: number }>(
      "tail",
      (line) => {
        const parsed = JSON.parse(line) as { idx?: number };
        return typeof parsed.idx === "number" ? { idx: parsed.idx } : null;
      },
      deps,
    );
    assert.ok(rows !== null && rows.length > 0 && rows.length < 750);
    assert.equal(rows.at(-1)?.idx, 749);

    writeFileSync(join(stateDir, "errors.log"), "E".repeat(66_000));
    logStoreError(deps, "test", new Error("line1\nline2\rline3"));
    const logContent = readFileSync(join(stateDir, "errors.log"), "utf8");
    assert.equal(logContent.includes("EEEEE"), false);
    assert.match(logContent, /test: line1 line2 line3\n$/);
  });
});

describe("detectMiseDirectExec", () => {
  const deniedDirectCases: Array<[string, string | null]> = [
    ["/home/berlysia/.local/share/mise/shims/pnpm test", "pnpm"],
    ["~/.local/share/mise/installs/node/24.22.1/bin/node -v", "node"],
    ["$HOME/.local/share/mise/shims/playwright-cli open", "playwright-cli"],
    ["$MISE_DATA_DIR/shims/bun test", "bun"],
    ["$XDG_DATA_HOME/mise/installs/bun/1.4.4/bin/bun --version", "bun"],
    ["env FOO=1 ~/.local/share/mise/shims/bun test", "bun"],
    ["env -S '~/.local/share/mise/shims/pnpm test'", "pnpm"],
    ["sudo ~/.local/share/mise/shims/pnpm i", "pnpm"],
    ["setsid ~/.local/share/mise/shims/node -v", "node"],
    ["timeout 30 ~/.local/share/mise/shims/pnpm build", "pnpm"],
    ["bash -c '$HOME/.local/share/mise/shims/node -v'", "node"],
    ["eval '~/.local/share/mise/shims/pnpm test'", "pnpm"],
    ["find . -exec ~/.local/share/mise/shims/node {} \\;", "node"],
    ["ls | xargs -I {} ~/.local/share/mise/shims/pnpm {}", "pnpm"],
    ["mise ls; ~/.local/share/mise/shims/pnpm i", "pnpm"],
    ["command -v x && ~/.local/share/mise/shims/pnpm i", "pnpm"],
  ];

  for (const [cmd, expectedSuggested] of deniedDirectCases) {
    it(`detects direct-exec: ${cmd}`, async () => {
      const hit = await detectMiseDirectExec(cmd);
      assert.ok(hit !== null, `expected detection for: ${cmd}`);
      assert.equal(hit.kind, "direct-exec");
      assert.equal(hit.suggestedCommand, expectedSuggested);
    });
  }

  const deniedPathCases: Array<[string, string | null]> = [
    ['PATH="$HOME/.local/share/mise/shims:$PATH" pnpm i', "pnpm"],
    ['PATH="$HOME/.local/share/mise/shims:$PATH"; pnpm i', null],
    ['export PATH="$HOME/.local/share/mise/shims:$PATH" && pnpm i', null],
    ['declare -x PATH="$HOME/.local/share/mise/shims:$PATH"', null],
    ['env PATH="$HOME/.local/share/mise/shims:$PATH" pnpm i', "pnpm"],
    ["PATH=$HOME/.local/share/mise/shims:/usr/bin pnpm i", "pnpm"],
    [
      "PATH=$HOME/.safe-chain/shims-evil:$HOME/.local/share/mise/shims:$PATH pnpm i",
      "pnpm",
    ],
  ];

  for (const [cmd, expectedSuggested] of deniedPathCases) {
    it(`detects unsafe PATH override: ${cmd}`, async () => {
      const hit = await detectMiseDirectExec(cmd);
      assert.ok(hit !== null, `expected PATH detection for: ${cmd}`);
      assert.equal(hit.kind, "path-prepend");
      assert.equal(hit.suggestedCommand, expectedSuggested);
    });
  }

  const passCases: string[] = [
    "pnpm run test",
    "git status",
    'PATH="$HOME/.safe-chain/shims:$HOME/.local/share/mise/shims:$PATH" pnpm i',
    'PATH="$PATH:$HOME/.local/share/mise/shims" pnpm i',
    'PATH+=":$HOME/.local/share/mise/shims"',
    "mise exec -- pnpm --version",
    "mise which node",
    "~/.local/bin/mise ls",
    "command -v ~/.local/share/mise/shims/pnpm",
    "ls -la ~/.local/share/mise/shims",
    "cat ~/.local/share/mise/shims/pnpm",
    "rg 'mise/shims' home/",
    "git commit -m 'Avoid ~/.local/share/mise/shims/pnpm and PATH=$HOME/.local/share/mise/shims:$PATH'",
    "cat <<'EOF'\n/home/berlysia/.local/share/mise/shims/pnpm test\nPATH=$HOME/.local/share/mise/shims:$PATH pnpm i\nEOF",
  ];

  for (const cmd of passCases) {
    it(`passes safe command: ${cmd.replace(/\n/g, "\\n")}`, async () => {
      const hit = await detectMiseDirectExec(cmd);
      assert.equal(hit, null, `expected pass for: ${cmd}`);
    });
  }

  it("keeps bash-parser fragments and statement splitting aligned on compounds, quotes, and export PATH", async () => {
    const inputs: Array<{ cmd: string; expectBlocked: boolean }> = [
      {
        cmd: "git log -n 1 --grep='mise/shims' && ~/.local/share/mise/shims/pnpm test",
        expectBlocked: true,
      },
      {
        cmd: 'git commit -m "fix: do not use ~/.local/share/mise/shims/pnpm; use bare pnpm"',
        expectBlocked: false,
      },
      {
        cmd: 'export PATH="$HOME/.local/share/mise/shims:$PATH" && pnpm test',
        expectBlocked: true,
      },
      {
        cmd: 'export PATH="$HOME/.safe-chain/shims:$HOME/.local/share/mise/shims:$PATH" && pnpm test',
        expectBlocked: false,
      },
      {
        cmd: 'echo "done" && echo "$(~/.local/share/mise/shims/node -v)"',
        expectBlocked: true,
      },
    ];

    for (const { cmd, expectBlocked } of inputs) {
      const prep = await prepareDenyInput(cmd);
      assert.ok(prep.maskedText.length > 0);
      const hit = await detectMiseDirectExec(cmd);
      assert.equal(hit !== null, expectBlocked, cmd);
    }
  });
});

describe("evaluateMiseDirectExecGuard state machine and retry-once", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) {
        try {
          chmodSync(dir, 0o700);
        } catch {
          /* ignore */
        }
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeStateDir(): string {
    const dir = join(
      realpathSync(mkdtempSync(join(tmpdir(), "mise-guard-"))),
      "state",
    );
    dirs.push(dir.replace(/\/state$/, ""));
    return dir;
  }

  it("fast-path passes commands without /mise/i and leaves stateDir uncreated", async () => {
    const stateDir = makeStateDir();
    const res = await evaluateMiseDirectExecGuard(
      {
        harness: "claude",
        sessionId: "sess-1",
        callId: "c1",
        command: "pnpm run test",
      },
      { stateDir, now: () => BASE_TIME },
    );
    assert.deepEqual(res, { decision: "pass" });
    assert.equal(existsSync(stateDir), false);
  });

  it("isolates retry-once state per command key and enforces single consumption", async () => {
    const stateDir = makeStateDir();
    let now = BASE_TIME;
    const deps = { stateDir, now: () => now };
    const cmdA = "/home/berlysia/.local/share/mise/shims/pnpm test";
    const cmdB = "/home/berlysia/.local/share/mise/shims/node -v";

    const dA = await evaluateMiseDirectExecGuard(
      { harness: "claude", sessionId: "s1", callId: "c1", command: cmdA },
      deps,
    );
    assert.equal(dA.decision, "deny");
    assert.match(dA.reason, /`pnpm`/);
    assert.match(dA.reason, /5 分以内/);

    now += 1000;
    const dB = await evaluateMiseDirectExecGuard(
      { harness: "claude", sessionId: "s1", callId: "c2", command: cmdB },
      deps,
    );
    assert.equal(dB.decision, "deny");

    now += 1000;
    const rA = await evaluateMiseDirectExecGuard(
      { harness: "claude", sessionId: "s1", callId: "c3", command: cmdA },
      deps,
    );
    assert.equal(rA.decision, "allow-retry");

    now += 1000;
    const rB = await evaluateMiseDirectExecGuard(
      { harness: "claude", sessionId: "s1", callId: "c4", command: cmdB },
      deps,
    );
    assert.equal(rB.decision, "allow-retry");

    now += 1000;
    const thirdA = await evaluateMiseDirectExecGuard(
      { harness: "claude", sessionId: "s1", callId: "c5", command: cmdA },
      deps,
    );
    assert.equal(thirdA.decision, "deny");
  });

  it("handles UTC midnight crossover on retry-once and consumes only once", async () => {
    const stateDir = makeStateDir();
    let now = Date.parse("2026-12-01T23:58:00.000Z");
    const deps = { stateDir, now: () => now };
    const cmd = "/home/berlysia/.local/share/mise/shims/pnpm test";

    const first = await evaluateMiseDirectExecGuard(
      { harness: "agy", sessionId: "conv-1", callId: "c1", command: cmd },
      deps,
    );
    assert.equal(first.decision, "deny");

    now = Date.parse("2026-12-02T00:02:00.000Z"); // +4 min
    const second = await evaluateMiseDirectExecGuard(
      { harness: "agy", sessionId: "conv-1", callId: "c2", command: cmd },
      deps,
    );
    assert.equal(second.decision, "allow-retry");
    const todayRows = readFileSync(
      join(stateDir, "agy-conv-1.20261202.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => parseMiseStoreRow(line));
    assert.equal(todayRows[0]?.ev, "consume");

    now += 10_000;
    const third = await evaluateMiseDirectExecGuard(
      { harness: "agy", sessionId: "conv-1", callId: "c3", command: cmd },
      deps,
    );
    assert.equal(third.decision, "deny");
  });

  it("prevents concurrent double-consume, ignores same callId/future rows/expired TTL, and isolates harness/agentId", async () => {
    const stateDir = makeStateDir();
    let now = BASE_TIME;
    const cmd = "/home/berlysia/.local/share/mise/shims/pnpm test";
    const key = createHash("sha256").update(cmd).digest("hex");

    // 1. Concurrent winner logic: c2 before c3 wins consume
    const rows = [
      { v: 1 as const, ev: "deny" as const, key, id: "c1", at: now - 10_000 },
      { v: 1 as const, ev: "consume" as const, key, id: "c2", at: now - 5_000 },
      { v: 1 as const, ev: "consume" as const, key, id: "c3", at: now - 5_000 },
    ];
    assert.equal(selectWinningConsumeId(rows, key, now), "c2");

    // Simulate c2 racing in after readRecentRows before c3 appends consume
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(stateDir, "claude-s-race.20261202.jsonl"),
      `${JSON.stringify({ v: 1, ev: "deny", key, id: "c1", at: now - 5000 })}\n`,
    );
    let nowCallCount = 0;
    const raceResult = await evaluateMiseDirectExecGuard(
      { harness: "claude", sessionId: "s-race", callId: "c3", command: cmd },
      {
        stateDir,
        now: () => {
          nowCallCount += 1;
          if (nowCallCount === 3) {
            appendRow(
              "claude-s-race",
              { v: 1, ev: "consume", key, id: "c2", at: now },
              () => true,
              { stateDir, now: () => now },
            );
          }
          return now;
        },
      },
    );
    assert.equal(raceResult.decision, "deny");

    // 2. Same callId resend stays deny (unconsumed)
    const deps = { stateDir, now: () => now };
    await evaluateMiseDirectExecGuard(
      {
        harness: "claude",
        sessionId: "s-edge",
        callId: "same-1",
        command: cmd,
      },
      deps,
    );
    const sameCall = await evaluateMiseDirectExecGuard(
      {
        harness: "claude",
        sessionId: "s-edge",
        callId: "same-1",
        command: cmd,
      },
      deps,
    );
    assert.equal(sameCall.decision, "deny");

    // Different harness / agentId still deny
    const otherHarness = await evaluateMiseDirectExecGuard(
      { harness: "agy", sessionId: "s-edge", callId: "other-h", command: cmd },
      deps,
    );
    assert.equal(otherHarness.decision, "deny");
    const agentA = await evaluateMiseDirectExecGuard(
      {
        harness: "claude",
        sessionId: "s-edge",
        agentId: "agent-a",
        callId: "ag-1",
        command: cmd,
      },
      deps,
    );
    assert.equal(agentA.decision, "deny");

    // Future-timestamp deny row (now + 60_000) is ignored
    writeFileSync(
      join(stateDir, "claude-s-future.20261202.jsonl"),
      `${JSON.stringify({ v: 1, ev: "deny", key, id: "f1", at: now + 60_000 })}\n`,
    );
    const futureRes = await evaluateMiseDirectExecGuard(
      { harness: "claude", sessionId: "s-future", callId: "f2", command: cmd },
      deps,
    );
    assert.equal(futureRes.decision, "deny");

    // TTL expiry (301s) reverts to deny
    await evaluateMiseDirectExecGuard(
      { harness: "claude", sessionId: "s-ttl", callId: "t1", command: cmd },
      deps,
    );
    now += 301_000;
    const expiredRes = await evaluateMiseDirectExecGuard(
      { harness: "claude", sessionId: "s-ttl", callId: "t2", command: cmd },
      deps,
    );
    assert.equal(expiredRes.decision, "deny");
  });

  it("falls back to ask on invalid/missing identifiers or state errors without leaking secrets", async () => {
    const stateDir = makeStateDir();
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    const deps = { stateDir, now: () => BASE_TIME };
    const secretCmd =
      "SECRET_TOKEN=ghp_deadbeef1234 /home/berlysia/.local/share/mise/shims/pnpm test";

    // Normal deny with secret env prefix: must not leak token into reason or jsonl
    const normalDeny = await evaluateMiseDirectExecGuard(
      {
        harness: "claude",
        sessionId: "s-sec",
        callId: "c1",
        command: secretCmd,
      },
      deps,
    );
    assert.equal(normalDeny.decision, "deny");
    assert.equal(normalDeny.reason.includes("SECRET_TOKEN"), false);
    assert.equal(normalDeny.reason.includes("ghp_deadbeef1234"), false);

    // Invalid identifiers -> ask + errors.log without secret
    const badIds: Array<
      Partial<{ sessionId: string; agentId: string; callId: string }>
    > = [
      { sessionId: undefined, callId: "c1" },
      { sessionId: "../bad", callId: "c1" },
      { sessionId: "s1", agentId: "../bad", callId: "c1" },
      { sessionId: "s1", callId: undefined },
      { sessionId: "s1", callId: "" },
      { sessionId: "s1", callId: "x".repeat(201) },
    ];
    for (const ids of badIds) {
      const res = await evaluateMiseDirectExecGuard(
        {
          harness: "claude",
          sessionId: ids.sessionId,
          agentId: ids.agentId,
          callId: ids.callId,
          command: secretCmd,
        },
        deps,
      );
      assert.equal(res.decision, "ask", JSON.stringify(ids));
      assert.equal(res.reason.includes("SECRET_TOKEN"), false);
      assert.equal(res.reason.includes("ghp_deadbeef1234"), false);
    }

    // Symlink stateDir -> ask
    const parent = join(stateDir, "..");
    const target = join(parent, "sym-target");
    mkdirSync(target, { mode: 0o700 });
    const symState = join(parent, "sym-state");
    symlinkSync(target, symState);
    assert.equal(lstatSync(symState).isSymbolicLink(), true);
    const symRes = await evaluateMiseDirectExecGuard(
      { harness: "claude", sessionId: "s1", callId: "c1", command: secretCmd },
      { stateDir: symState, now: () => BASE_TIME },
    );
    assert.equal(symRes.decision, "ask");

    const errorsContent = readFileSync(join(stateDir, "errors.log"), "utf8");
    assert.equal(errorsContent.includes("SECRET_TOKEN"), false);
    assert.equal(errorsContent.includes("ghp_deadbeef1234"), false);
  });
});

describe("Claude Code and Antigravity entrypoints parity", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeFakeHome(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "mise-entry-")));
    dirs.push(dir);
    return dir;
  }

  function invokeProcess(cliPath: string, fakeHome: string, stdinText: string) {
    return spawnSync("bun", ["run", cliPath], {
      encoding: "utf8",
      env: { ...process.env, HOME: fakeHome },
      input: stdinText,
    });
  }

  it("matches process-level output matrix across both harnesses", () => {
    const claudeHome = makeFakeHome();
    const agyHome = makeFakeHome();
    const cmd1 = "/home/berlysia/.local/share/mise/shims/pnpm test";
    const cmd2 = "/home/berlysia/.local/share/mise/shims/node -v";

    // 1. Safe command leaves stateDir uncreated
    const claudeSafe = invokeProcess(
      CLAUDE_HOOK_CLI,
      claudeHome,
      JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        session_id: "sess-1",
        tool_use_id: "c0",
        tool_input: { command: "pnpm test" },
      }),
    );
    assert.equal(claudeSafe.status, 0, claudeSafe.stderr);
    assert.equal(claudeSafe.stdout, "");
    assert.equal(
      existsSync(join(claudeHome, ".claude/state/mise-direct-exec")),
      false,
    );

    const agySafe = invokeProcess(
      AGY_HOOK_CLI,
      agyHome,
      JSON.stringify({
        conversationId: "conv-1",
        toolCall: {
          id: "a0",
          name: "run_command",
          args: { CommandLine: "pnpm test" },
        },
      }),
    );
    assert.equal(agySafe.status, 0, agySafe.stderr);
    assert.deepEqual(JSON.parse(agySafe.stdout), { decision: "allow" });
    assert.equal(
      existsSync(join(agyHome, ".claude/state/mise-direct-exec")),
      false,
    );

    // 2. First direct-exec -> deny
    const claudeFirst = JSON.parse(
      invokeProcess(
        CLAUDE_HOOK_CLI,
        claudeHome,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          session_id: "sess-1",
          tool_use_id: "c1",
          tool_input: { command: cmd1 },
        }),
      ).stdout,
    ) as { hookSpecificOutput: Record<string, unknown> };
    assert.equal(claudeFirst.hookSpecificOutput.permissionDecision, "deny");

    const agyFirst = JSON.parse(
      invokeProcess(
        AGY_HOOK_CLI,
        agyHome,
        JSON.stringify({
          conversationId: "conv-1",
          toolCall: {
            id: "a1",
            name: "run_command",
            args: { CommandLine: cmd1 },
          },
        }),
      ).stdout,
    ) as { decision: string; reason?: string };
    assert.equal(agyFirst.decision, "deny");

    // 3. Second identical command -> allow-retry (Claude additionalContext without permissionDecision; Agy allow, never auto_approve)
    const claudeSecond = JSON.parse(
      invokeProcess(
        CLAUDE_HOOK_CLI,
        claudeHome,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          session_id: "sess-1",
          tool_use_id: "c2",
          tool_input: { command: cmd1 },
        }),
      ).stdout,
    ) as { hookSpecificOutput: Record<string, unknown> };
    assert.equal(
      "permissionDecision" in claudeSecond.hookSpecificOutput,
      false,
    );
    assert.equal(
      typeof claudeSecond.hookSpecificOutput.additionalContext,
      "string",
    );

    const agySecond = JSON.parse(
      invokeProcess(
        AGY_HOOK_CLI,
        agyHome,
        JSON.stringify({
          conversationId: "conv-1",
          toolCall: {
            id: "a2",
            name: "run_command",
            args: { CommandLine: cmd1 },
          },
        }),
      ).stdout,
    ) as { decision: string };
    assert.deepEqual(agySecond, { decision: "allow" });
    assert.notEqual(agySecond.decision, "auto_approve");

    // 4. Third identical command -> deny
    const claudeThird = JSON.parse(
      invokeProcess(
        CLAUDE_HOOK_CLI,
        claudeHome,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          session_id: "sess-1",
          tool_use_id: "c3",
          tool_input: { command: cmd1 },
        }),
      ).stdout,
    ) as { hookSpecificOutput: Record<string, unknown> };
    assert.equal(claudeThird.hookSpecificOutput.permissionDecision, "deny");

    const agyThird = JSON.parse(
      invokeProcess(
        AGY_HOOK_CLI,
        agyHome,
        JSON.stringify({
          conversationId: "conv-1",
          toolCall: {
            id: "a3",
            name: "run_command",
            args: { CommandLine: cmd1 },
          },
        }),
      ).stdout,
    ) as { decision: string };
    assert.equal(agyThird.decision, "deny");

    // 5. Different direct-exec command -> deny
    const claudeOther = JSON.parse(
      invokeProcess(
        CLAUDE_HOOK_CLI,
        claudeHome,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          session_id: "sess-1",
          tool_use_id: "c4",
          tool_input: { command: cmd2 },
        }),
      ).stdout,
    ) as { hookSpecificOutput: Record<string, unknown> };
    assert.equal(claudeOther.hookSpecificOutput.permissionDecision, "deny");

    const agyOther = JSON.parse(
      invokeProcess(
        AGY_HOOK_CLI,
        agyHome,
        JSON.stringify({
          conversationId: "conv-1",
          toolCall: {
            id: "a4",
            name: "run_command",
            args: { CommandLine: cmd2 },
          },
        }),
      ).stdout,
    ) as { decision: string };
    assert.equal(agyOther.decision, "deny");

    // 6. Missing callId -> ask
    const claudeMissingId = JSON.parse(
      invokeProcess(
        CLAUDE_HOOK_CLI,
        claudeHome,
        JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          session_id: "sess-1",
          tool_input: { command: cmd1 },
        }),
      ).stdout,
    ) as { hookSpecificOutput: Record<string, unknown> };
    assert.equal(claudeMissingId.hookSpecificOutput.permissionDecision, "ask");

    const agyMissingId = JSON.parse(
      invokeProcess(
        AGY_HOOK_CLI,
        agyHome,
        JSON.stringify({
          conversationId: "conv-1",
          toolCall: { name: "run_command", args: { CommandLine: cmd1 } },
        }),
      ).stdout,
    ) as { decision: string };
    assert.equal(agyMissingId.decision, "ask");

    // 7. Malformed JSON -> exit 0 (Claude empty stdout, Antigravity allow)
    const claudeBroken = invokeProcess(CLAUDE_HOOK_CLI, claudeHome, "{broken");
    assert.equal(claudeBroken.status, 0);
    assert.equal(claudeBroken.stdout, "");

    const agyBroken = invokeProcess(AGY_HOOK_CLI, agyHome, "{broken");
    assert.equal(agyBroken.status, 0);
    assert.deepEqual(JSON.parse(agyBroken.stdout), { decision: "allow" });
  });

  it("ignores unrelated tools and returns ask when adapter deps throw", async () => {
    const fakeHome = makeFakeHome();
    assert.equal(
      await runClaudeHook({
        tool_name: "Read",
        tool_input: { file_path: "/x" },
      }),
      null,
    );
    assert.deepEqual(
      await runAgyHook({
        toolCall: { name: "read_file", args: { Path: "/x" } },
      }),
      { decision: "allow" },
    );

    const throwingDeps = {
      stateDir: join(fakeHome, "state"),
      now: () => {
        throw new Error("clock failure");
      },
    };
    const claudeErr = (await runClaudeHook(
      {
        tool_name: "Bash",
        session_id: "s1",
        tool_use_id: "c1",
        tool_input: {
          command: "/home/berlysia/.local/share/mise/shims/pnpm test",
        },
      },
      throwingDeps,
    )) as { hookSpecificOutput?: { permissionDecision?: string } } | null;
    assert.equal(claudeErr?.hookSpecificOutput?.permissionDecision, "ask");

    const agyErr = await runAgyHook(
      {
        conversationId: "conv-1",
        toolCall: {
          id: "a1",
          name: "run_command",
          args: {
            CommandLine: "/home/berlysia/.local/share/mise/shims/pnpm test",
          },
        },
      },
      throwingDeps,
    );
    assert.equal(agyErr.decision, "ask");
  });
});
