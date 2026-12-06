import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, it } from "node:test";
import { collectionDataRoot } from "../../lib/agent-collection/paths.ts";
import {
  claimSessionStartSync,
  heaviestExit,
  NOTICE_AFTER_MS,
  readSyncState,
  SESSION_START_INTERVAL_MS,
  syncDestination,
  syncNoticeLines,
  type SyncStage,
} from "../../lib/agent-collection/sync.ts";
import {
  kickShareSync,
  SHARE_SYNC_DISABLE_ENV,
  shareSyncNotice,
} from "../../lib/agent-learnings/claude/share-sync-hook.ts";
import { personalTokenConfigDocument } from "../support/agent-collection-fixtures.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function tempHome(): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "al-sync-")));
  roots.push(home);
  return home;
}
function withConfig(home: string): void {
  const file = join(home, ".config/agent-collection/config.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(personalTokenConfigDocument()));
}
const T0 = new Date("2026-12-06T00:00:00Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const HOUR = 60 * 60 * 1000;

type Script = Partial<
  Record<SyncStage, { exitCode: number; stdout?: string; stderr?: string }>
>;
function runner(script: Script, calls: SyncStage[]) {
  return async (stage: SyncStage) => {
    calls.push(stage);
    const r = script[stage] ?? { exitCode: 0, stdout: `${stage} ok\n` };
    return {
      exitCode: r.exitCode,
      stdout: r.stdout ?? "",
      stderr: r.stderr ?? "",
    };
  };
}

it("heaviestExit は 3 > 2 > 1 > 0 の順で重い方を返す", () => {
  strictEqual(heaviestExit([]), 0);
  strictEqual(heaviestExit([0, 1, 0]), 1);
  strictEqual(heaviestExit([1, 2]), 2);
  strictEqual(heaviestExit([2, 3, 1]), 3);
});

it("段が失敗しても後の段を続け、process が成功したら receive を走らせない", async () => {
  const home = tempHome();
  const calls: SyncStage[] = [];
  const results = await syncDestination(
    home,
    "personal",
    runner({ send: { exitCode: 2, stderr: "lock を取れない\n詳細" } }, calls),
    () => T0,
  );
  deepStrictEqual(calls, ["collect", "send", "process"]);
  deepStrictEqual(
    results.map((r) => [r.stage, r.exitCode]),
    [
      ["collect", 0],
      ["send", 2],
      ["process", 0],
    ],
  );
  strictEqual(results[1]?.summary, "lock を取れない");
  const state = readSyncState(home, "personal");
  strictEqual(state.lastExit, 2);
  strictEqual(state.failingSince, T0.toISOString());
  strictEqual(state.lastSuccess, null);
});

it("process が失敗したら receive を走らせ、投げた段は 2 として残す", async () => {
  const home = tempHome();
  const calls: SyncStage[] = [];
  const results = await syncDestination(
    home,
    "personal",
    async (stage) => {
      calls.push(stage);
      if (stage === "process") throw new Error("boom");
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    },
    () => T0,
  );
  deepStrictEqual(calls, ["collect", "send", "process", "receive"]);
  deepStrictEqual(results[2], {
    stage: "process",
    exitCode: 2,
    summary: "boom",
  });
});

it("失敗の起点は続く失敗で動かず、成功で消える", async () => {
  const home = tempHome();
  const fail = runner({ collect: { exitCode: 1, stderr: "拒否" } }, []);
  await syncDestination(home, "personal", fail, () => T0);
  await syncDestination(home, "personal", fail, () => at(HOUR));
  strictEqual(readSyncState(home, "personal").failingSince, T0.toISOString());
  await syncDestination(home, "personal", runner({}, []), () => at(2 * HOUR));
  const state = readSyncState(home, "personal");
  strictEqual(state.failingSince, null);
  strictEqual(state.lastSuccess, at(2 * HOUR).toISOString());
  strictEqual(state.lastExit, 0);
});

it("状態ファイルは 0600 で置く", async () => {
  const home = tempHome();
  await syncDestination(home, "personal", runner({}, []), () => T0);
  const file = join(collectionDataRoot(home), "personal", "sync-state.json");
  strictEqual(statSync(file).mode & 0o777, 0o600);
});

it("知らせは失敗が 24 時間続いてから出す", async () => {
  const home = tempHome();
  await syncDestination(
    home,
    "personal",
    runner({ send: { exitCode: 2, stderr: "token が無い" } }, []),
    () => T0,
  );
  deepStrictEqual(syncNoticeLines(home, ["personal"], at(23 * HOUR)), []);
  const lines = syncNoticeLines(home, ["personal"], at(NOTICE_AFTER_MS + HOUR));
  strictEqual(lines.length, 1);
  ok(lines[0]?.includes("personal"), lines[0]);
  ok(lines[0]?.includes("send: token が無い"), lines[0]);
  deepStrictEqual(syncNoticeLines(home, ["other"], at(30 * HOUR)), []);
});

it("SessionStart の起動は 30 分に 1 回で、同時に来たら 1 つだけ通す", () => {
  const home = tempHome();
  ok(claimSessionStartSync(home, T0));
  ok(!claimSessionStartSync(home, at(SESSION_START_INTERVAL_MS - 1)));
  ok(claimSessionStartSync(home, at(SESSION_START_INTERVAL_MS)));
  // 他のセッションが判定の最中（lock がある）なら通さない。
  const gate = join(collectionDataRoot(home), "sync-spawn.lock");
  mkdirSync(gate);
  const later = at(3 * SESSION_START_INTERVAL_MS);
  utimesSync(gate, later, later);
  ok(!claimSessionStartSync(home, later));
  // 古い lock は残骸として片づけて通す。
  const stale = new Date(later.getTime() + 5 * 60 * 1000);
  ok(claimSessionStartSync(home, stale));
  const stamp = JSON.parse(
    readFileSync(join(collectionDataRoot(home), "sync-spawn.json"), "utf8"),
  ) as { at: string };
  strictEqual(stamp.at, stale.toISOString());
});

it("kickShareSync は worker・無効化・宛先なしでは起動しない", async () => {
  const spawned: string[][] = [];
  const spawn = async (argv: readonly string[]) => {
    spawned.push([...argv]);
    return true;
  };
  const bare = tempHome();
  strictEqual(
    await kickShareSync("end", { home: bare, env: {}, now: T0, spawn }),
    false,
  );
  const home = tempHome();
  withConfig(home);
  strictEqual(
    await kickShareSync("end", {
      home,
      env: { AGENT_LEARNINGS_WORKER: "1" },
      now: T0,
      spawn,
    }),
    false,
  );
  strictEqual(
    await kickShareSync("end", {
      home,
      env: { [SHARE_SYNC_DISABLE_ENV]: "1" },
      now: T0,
      spawn,
    }),
    false,
  );
  deepStrictEqual(spawned, []);
  strictEqual(
    await kickShareSync("end", { home, env: {}, now: T0, spawn }),
    true,
  );
  deepStrictEqual(spawned[0]?.slice(-2), ["share", "sync"]);
});

it("kickShareSync は SessionStart では間隔を守り、SessionEnd では毎回起動する", async () => {
  const home = tempHome();
  withConfig(home);
  let count = 0;
  const spawn = async () => {
    count += 1;
    return true;
  };
  const deps = (now: Date) => ({ home, env: {}, now, spawn });
  ok(await kickShareSync("start", deps(T0)));
  ok(!(await kickShareSync("start", deps(at(HOUR / 4)))));
  ok(await kickShareSync("end", deps(at(HOUR / 4))));
  ok(await kickShareSync("end", deps(at(HOUR / 4))));
  strictEqual(count, 3);
});

it("shareSyncNotice は設定された宛先の止まった sync だけを出す", async () => {
  const home = tempHome();
  withConfig(home);
  await syncDestination(
    home,
    "personal",
    runner({ process: { exitCode: 3, stderr: "書けない" } }, []),
    () => T0,
  );
  const lines = shareSyncNotice({ home, env: {}, now: at(25 * HOUR) });
  strictEqual(lines.length, 1);
  deepStrictEqual(
    shareSyncNotice({
      home,
      env: { AGENT_LEARNINGS_WORKER: "1" },
      now: at(25 * HOUR),
    }),
    [],
  );
});

it("session-recall index は配置されていて worker でも無効でもないときだけ起動する", async () => {
  const { kickSessionRecallIndex, sessionRecallIndexArgv } =
    await import("../../lib/session-recall-hook.ts");
  const home = tempHome();
  const spawned: string[][] = [];
  const spawn = async (argv: readonly string[]) => {
    spawned.push([...argv]);
    return true;
  };
  strictEqual(await kickSessionRecallIndex({ home, env: {}, spawn }), false);
  const main = sessionRecallIndexArgv(home)[1] as string;
  mkdirSync(dirname(main), { recursive: true });
  writeFileSync(main, "");
  strictEqual(
    await kickSessionRecallIndex({
      home,
      env: { AGENT_LEARNINGS_WORKER: "1" },
      spawn,
    }),
    false,
  );
  strictEqual(
    await kickSessionRecallIndex({
      home,
      env: { CLAUDE_HOOKS_DISABLE_SESSION_RECALL: "1" },
      spawn,
    }),
    false,
  );
  strictEqual(await kickSessionRecallIndex({ home, env: {}, spawn }), true);
  deepStrictEqual(spawned[0]?.slice(1), [main, "index"]);
});
