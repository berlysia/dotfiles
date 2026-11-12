// ghtkn（ローカルの GitHub App user token を持つ agent）から token を 1 つ取り出す I/O。
// 純粋層（auth.ts / config.ts など）はコマンド起動を持たないので、起動はこの module に
// 閉じる。失敗の分類（理由コードへの寄せ）は auth.ts 側に置き、ここは生の結果だけを返す。
// token は stdout にだけ現れ、この module はそれを戻り値の stdout として返すだけ。
import { spawnSync } from "node:child_process";
import type { AuthGhtknCall, AuthGhtknOutcome } from "./auth.ts";

/** 起動待ち。ローカル agent への 1 往復だけなので短く切る。 */
export const GHTKN_TIMEOUT_MS = 2000;

// ghtkn に渡してよい変数。GH/GITHUB の token 変数と debug 変数はここに無いので
// 継承しない（ghtkn は自分の agent から token を取る）。
const GHTKN_ENV_INHERIT = [
  "PATH",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
] as const;

/** ghtkn の起動に渡す最小の環境。agent backend を常に明示する。 */
export function ghtknEnvironment(
  call: Pick<AuthGhtknCall, "home" | "parentEnv">,
): Record<string, string> {
  const env: Record<string, string> = { HOME: call.home };
  for (const name of GHTKN_ENV_INHERIT) {
    const value = call.parentEnv[name];
    if (value !== undefined) env[name] = value;
  }
  env["GHTKN_BACKEND"] = "agent";
  return env;
}

/**
 * `ghtkn get` を 1 回だけ起動する。stdin は使わせず（対話で止まらない）、
 * 期限を過ぎたら SIGKILL で打ち切る。分類は呼出側（auth.ts）が行う。
 */
export function runGhtkn(call: AuthGhtknCall): AuthGhtknOutcome {
  const result = spawnSync("ghtkn", ["get"], {
    env: ghtknEnvironment(call),
    encoding: "utf8",
    timeout: call.timeoutMs ?? GHTKN_TIMEOUT_MS,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const spawnError = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    code: result.status,
    stdout: typeof result.stdout === "string" ? result.stdout : "",
    stderr: typeof result.stderr === "string" ? result.stderr : "",
    ...(spawnError === undefined ? {} : { spawnError }),
    timedOut: spawnError === "ETIMEDOUT",
  };
}
