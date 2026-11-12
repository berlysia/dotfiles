// ghtkn.ts はプロセスを起動する唯一の層なので、ここだけは本物の spawnSync を通す。
// PATH の先頭に偽の ghtkn を置き、渡された env・timeout・失敗の形を実行結果から確かめる。
// 実 agent や実 token は使わない（合成の ghu_test だけ）。
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  GHTKN_TIMEOUT_MS,
  ghtknEnvironment,
  runGhtkn,
} from "../../lib/agent-collection/ghtkn.ts";

const ROOT = realpathSync(
  mkdtempSync(join(tmpdir(), "agent-collection-ghtkn-")),
);
// 偽の ghtkn だけを PATH の先頭に置き、sh や sleep / env は実物を使う。
const REAL_PATH = "/usr/bin:/bin";

after(() => rmSync(ROOT, { recursive: true, force: true }));

function fakeGhtkn(name: string, body: string): string {
  const dir = join(ROOT, name);
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "ghtkn");
  writeFileSync(script, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(script, 0o755);
  return dir;
}

function isolatedHome(name: string): string {
  const home = join(ROOT, name);
  mkdirSync(home, { recursive: true });
  return home;
}

describe("agent-collection ghtkn runner", () => {
  it("渡す env は HOME・PATH・XDG と agent backend だけ", () => {
    strictEqual(GHTKN_TIMEOUT_MS, 2000);
    const xdg = {
      XDG_CONFIG_HOME: "/home/tester/.config",
      XDG_DATA_HOME: "/home/tester/.local/share",
      XDG_STATE_HOME: "/home/tester/.local/state",
      XDG_CACHE_HOME: "/home/tester/.cache",
      XDG_RUNTIME_DIR: "/run/user/1",
    };
    deepStrictEqual(
      ghtknEnvironment({
        home: "/home/tester",
        parentEnv: {
          PATH: "/bin",
          ...xdg,
          HOME: "/wrong-home",
          LANG: "ja_JP.UTF-8",
          GH_TOKEN: "parent-token",
          GITHUB_TOKEN: "parent-token",
          GH_ENTERPRISE_TOKEN: "parent-token",
          GH_HOST: "github.example.com",
          GHTKN_DEBUG: "1",
          GHTKN_BACKEND: "file",
        },
      }),
      { HOME: "/home/tester", PATH: "/bin", ...xdg, GHTKN_BACKEND: "agent" },
    );
  });

  it("実コマンドの stdout を token として返す", () => {
    const dump = join(ROOT, "env-ok.txt");
    const bin = fakeGhtkn("bin-ok", `env > "${dump}"\necho ghu_test`);
    const path = `${bin}:${REAL_PATH}`;
    const home = isolatedHome("home-ok");
    const outcome = runGhtkn({
      home,
      parentEnv: {
        PATH: path,
        HOME: "/parent/home",
        LANG: "ja_JP.UTF-8",
        GH_TOKEN: "parent-token",
        GITHUB_TOKEN: "parent-token",
        GH_ENTERPRISE_TOKEN: "parent-token",
        GH_HOST: "github.example.com",
        GHTKN_DEBUG: "1",
        GHTKN_BACKEND: "file",
        XDG_CONFIG_HOME: join(ROOT, "xdg-config"),
        XDG_RUNTIME_DIR: join(ROOT, "xdg-run"),
      },
    });
    strictEqual(outcome.code, 0);
    strictEqual(outcome.stdout, "ghu_test\n");
    strictEqual(outcome.stderr, "");
    strictEqual(outcome.timedOut, false);
    strictEqual(outcome.spawnError, undefined);

    // ghtkn が見た環境そのもの。token 変数と debug 変数は 1 つも入っていない。
    const seen = readFileSync(dump, "utf8").split("\n");
    ok(seen.includes(`HOME=${home}`));
    ok(seen.includes(`PATH=${path}`));
    ok(seen.includes(`XDG_CONFIG_HOME=${join(ROOT, "xdg-config")}`));
    ok(seen.includes(`XDG_RUNTIME_DIR=${join(ROOT, "xdg-run")}`));
    ok(seen.includes("GHTKN_BACKEND=agent"));
    for (const line of seen)
      for (const name of [
        "GH_TOKEN",
        "GITHUB_TOKEN",
        "GH_ENTERPRISE_TOKEN",
        "GH_HOST",
        "GHTKN_DEBUG",
        "LANG",
      ])
        strictEqual(line.startsWith(`${name}=`), false, line);
  });

  it("応答しない agent は timeout で打ち切り、timedOut として返す", () => {
    // exec で sleep に置き換える: SIGKILL が sleep 本体に届き、pipe も閉じる。
    const bin = fakeGhtkn("bin-slow", "exec sleep 5");
    const path = `${bin}:${REAL_PATH}`;
    const started = Date.now();
    const outcome = runGhtkn({
      home: isolatedHome("home-slow"),
      parentEnv: { PATH: path },
      timeoutMs: 200,
    });
    const elapsed = Date.now() - started;
    strictEqual(outcome.timedOut, true);
    strictEqual(outcome.code, null);
    strictEqual(outcome.stdout, "");
    // 5 秒の sleep を待たずに戻る（打ち切りは注入した 200ms 側）。
    ok(elapsed < 1000, `elapsed ${elapsed}ms`);
  });

  it("ghtkn が PATH に無ければ ENOENT として返す", () => {
    const empty = join(ROOT, "bin-empty");
    mkdirSync(empty, { recursive: true });
    const outcome = runGhtkn({
      home: isolatedHome("home-missing"),
      parentEnv: { PATH: empty },
    });
    strictEqual(outcome.spawnError, "ENOENT");
    strictEqual(outcome.code, null);
    strictEqual(outcome.stdout, "");
    strictEqual(outcome.timedOut, false);
  });
});
