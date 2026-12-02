import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  type CacheDeps,
  checkKey,
  claimRun,
  hasFreshPass,
  PASS_TTL_MS,
  recordPass,
  releaseRun,
  waitForOtherRun,
} from "../../lib/check-pass-cache.ts";
import {
  type CheckFailure,
  runSharedCheck,
} from "../../implementations/completion-gate.ts";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeDeps(overrides: Partial<CacheDeps> = {}): CacheDeps & {
  clock: { t: number };
} {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "check-pass-cache-")));
  dirs.push(dir);
  const clock = { t: 1_000_000 };
  return {
    dir,
    now: () => clock.t,
    isAlive: () => true,
    sleep: async (ms) => {
      clock.t += ms;
    },
    clock,
    ...overrides,
  };
}

const FP = "a".repeat(64);
const failure: CheckFailure = { kind: "failure", text: "lint failed" };

describe("check-pass-cache", () => {
  it("keys differ by directory, fingerprint and command", () => {
    const base = checkKey("/repo", FP, "bun run lint");
    ok(base !== checkKey("/repo/sub", FP, "bun run lint"));
    ok(base !== checkKey("/repo", "b".repeat(64), "bun run lint"));
    ok(base !== checkKey("/repo", FP, "bun run typecheck"));
  });

  it("reuses a pass only within the TTL", () => {
    const deps = makeDeps();
    const key = checkKey("/repo", FP, "lint");
    strictEqual(hasFreshPass(deps, key), false);
    recordPass(deps, key);
    strictEqual(hasFreshPass(deps, key), true);
    deps.clock.t += PASS_TTL_MS + 1;
    strictEqual(hasFreshPass(deps, key), false);
  });

  it("ignores a pass record that is a symlink or malformed", () => {
    const deps = makeDeps();
    const key = checkKey("/repo", FP, "lint");
    const target = join(deps.dir, "elsewhere");
    writeFileSync(target, JSON.stringify({ at: deps.clock.t }));
    symlinkSync(target, join(deps.dir, `${key}.pass`));
    strictEqual(hasFreshPass(deps, key), false);
    const key2 = checkKey("/repo", FP, "typecheck");
    writeFileSync(join(deps.dir, `${key2}.pass`), "not json");
    strictEqual(hasFreshPass(deps, key2), false);
  });

  it("lets a live claim block others and a dead or stale one be taken over", () => {
    const key = checkKey("/repo", FP, "lint");
    const deps = makeDeps();
    writeFileSync(
      join(deps.dir, `${key}.running`),
      JSON.stringify({ pid: process.pid + 1, at: deps.clock.t }),
    );
    strictEqual(claimRun(deps, key, 1000), false);
    strictEqual(claimRun({ ...deps, isAlive: () => false }, key, 1000), true);

    const stale = makeDeps();
    writeFileSync(
      join(stale.dir, `${key}.running`),
      JSON.stringify({ pid: process.pid + 1, at: stale.clock.t - 5000 }),
    );
    strictEqual(claimRun(stale, key, 1000), true);
    releaseRun(stale, key);
    deepStrictEqual(
      readdirSync(stale.dir).filter((n) => n.endsWith(".running")),
      [],
    );
  });

  it("waits for another run and reports its pass", async () => {
    const deps = makeDeps();
    const key = checkKey("/repo", FP, "lint");
    writeFileSync(
      join(deps.dir, `${key}.running`),
      JSON.stringify({ pid: process.pid + 1, at: deps.clock.t }),
    );
    let polls = 0;
    const waiting = {
      ...deps,
      sleep: async (ms: number) => {
        deps.clock.t += ms;
        if (++polls === 3) recordPass(deps, key);
      },
    };
    strictEqual(await waitForOtherRun(waiting, key, 10_000), true);
  });

  it("stops waiting at the limit when the other run never passes", async () => {
    const deps = makeDeps();
    const key = checkKey("/repo", FP, "lint");
    writeFileSync(
      join(deps.dir, `${key}.running`),
      JSON.stringify({ pid: process.pid + 1, at: deps.clock.t }),
    );
    strictEqual(await waitForOtherRun(deps, key, 2000), false);
  });
});

describe("completion-gate runSharedCheck", () => {
  const counting = (result: CheckFailure | null) => {
    const calls: string[] = [];
    return {
      calls,
      run: async (command: string) => {
        calls.push(command);
        return result;
      },
    };
  };

  it("runs once and reuses the pass for the same tree", async () => {
    const deps = makeDeps();
    const pass = counting(null);
    strictEqual(
      await runSharedCheck("bun run lint", "lint", FP, deps, pass.run),
      null,
    );
    strictEqual(
      await runSharedCheck("bun run lint", "lint", FP, deps, pass.run),
      null,
    );
    strictEqual(pass.calls.length, 1);
  });

  it("does not cache a failure", async () => {
    const deps = makeDeps();
    const fail = counting(failure);
    strictEqual(
      await runSharedCheck("bun run lint", "lint", FP, deps, fail.run),
      failure,
    );
    strictEqual(
      await runSharedCheck("bun run lint", "lint", FP, deps, fail.run),
      failure,
    );
    strictEqual(fail.calls.length, 2);
  });

  it("always runs without a fingerprint", async () => {
    const deps = makeDeps();
    const pass = counting(null);
    await runSharedCheck("bun run lint", "lint", null, deps, pass.run);
    await runSharedCheck("bun run lint", "lint", null, deps, pass.run);
    strictEqual(pass.calls.length, 2);
  });

  it("runs again after the tree changes", async () => {
    const deps = makeDeps();
    const pass = counting(null);
    await runSharedCheck("bun run lint", "lint", FP, deps, pass.run);
    await runSharedCheck(
      "bun run lint",
      "lint",
      "c".repeat(64),
      deps,
      pass.run,
    );
    strictEqual(pass.calls.length, 2);
  });

  it("runs itself when the other session's run ends without a pass", async () => {
    const deps = makeDeps();
    const key = checkKey(process.cwd(), FP, "bun run lint");
    writeFileSync(
      join(deps.dir, `${key}.running`),
      JSON.stringify({ pid: process.pid + 1, at: deps.clock.t }),
    );
    const fail = counting(failure);
    strictEqual(
      await runSharedCheck("bun run lint", "lint", FP, deps, fail.run, 1000),
      failure,
    );
    strictEqual(fail.calls.length, 1);
  });
});
