import {
  getToken,
  loadToken,
  type AgentReply,
  type HeldToken,
} from "./agent-client.ts";
import type { GhAuthConfig } from "./config.ts";
import { formatIsoLocal } from "./local-time.ts";
import type { OnePassword, OpResult } from "./onepassword.ts";
import { readRuntimeCap, runtimeCapHint } from "./runtime-cap.ts";
import {
  agentName,
  hostPlatform,
  restartAgent,
  runCommand,
  type CommandRunner,
  type LaunchdDomain,
} from "./platform.ts";

type PatReader = Pick<OnePassword, "readPat">;
export type PatLoadResult =
  | { ok: true; loaded: boolean; warning?: string }
  | { ok: false; reason: string; next: string };

export type PatLoadRunner = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  domain?: LaunchdDomain | undefined;
  get: () => Promise<AgentReply>;
  read: (op: PatReader, vault: string, item: string) => OpResult<HeldToken>;
  command: CommandRunner;
  load: (
    held: HeldToken,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

const REPLACE_PAT =
  "create a new public_repo PAT on GitHub and update its 1Password item";
const RETRY = "run keys gh unlock mine again in a terminal";
const runner: PatLoadRunner = {
  platform: hostPlatform,
  env: process.env,
  get: () => getToken("pat"),
  read: (op, vault, item) => op.readPat(vault, item),
  command: runCommand,
  load: (held) => loadToken("pat", held),
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export async function loadPat(
  op: PatReader,
  config: GhAuthConfig,
  run: PatLoadRunner = runner,
  platform: NodeJS.Platform = run.platform,
): Promise<PatLoadResult> {
  let stage = "the pat agent could not be queried";
  const skipped = (reason: string, next = RETRY): PatLoadResult => ({
    ok: false,
    reason,
    next,
  });
  try {
    if ((await run.get()).kind === "token") return { ok: true, loaded: false };
    const { vault, defaultPatItem } = config.onePassword;
    if (vault === "" || defaultPatItem === "") {
      return skipped(
        `onePassword.${vault === "" ? "vault" : "defaultPatItem"} is not configured`,
        "set onePassword.vault and defaultPatItem in ~/.config/gh-auth/config.json, then run keys gh unlock mine",
      );
    }
    stage = "the PAT could not be read";
    const pat = run.read(op, vault, defaultPatItem);
    if (!pat.ok) {
      if (pat.reason.startsWith("1Password could not be opened"))
        return skipped(pat.reason);
      // OnePassword's existing runner reports a killed read as "exit signal",
      // without retaining whether its timeout or another signal killed it.
      if (/timed out|ETIMEDOUT|exit signal/i.test(pat.reason)) {
        return skipped("the PAT could not be read (timed out or interrupted)");
      }
      return skipped(
        "the PAT could not be read from 1Password",
        "check the PAT item and its credential and expires_at fields, then run keys gh unlock mine",
      );
    }
    if (Date.parse(pat.value.expiresAt) <= run.now()) {
      return skipped(
        `the PAT expired at ${formatIsoLocal(pat.value.expiresAt)}`,
        REPLACE_PAT,
      );
    }
    const options = {
      platform,
      env: run.env,
      run: run.command,
      domain: run.domain,
    };
    stage = "the launchd domain could not be read";
    const name = agentName("pat", options);
    stage = `could not restart ${name}`;
    const restart = restartAgent("pat", options, 30_000);
    if (!restart.ok) return skipped(restart.reason);
    stage = `could not show ${name}`;
    const cap = readRuntimeCap(
      "pat",
      config.agentLifetimeMinutes,
      options,
      30_000,
    );
    if (!cap.ok) {
      return skipped(
        cap.reason,
        platform === "darwin" ? RETRY : runtimeCapHint("pat", options),
      );
    }
    stage = "the pat agent did not become ready (timed out)";
    const deadline = run.now() + 5_000;
    while ((await run.get()).kind !== "closed") {
      if (run.now() >= deadline) return skipped(stage);
      await run.sleep(100);
    }
    stage = "the pat agent could not be loaded";
    const loaded = await run.load(pat.value);
    if (!loaded.ok) return skipped(loaded.reason);
    if (Date.parse(pat.value.expiresAt) - run.now() <= 14 * 86_400_000) {
      return {
        ok: true,
        loaded: true,
        warning: `the default PAT expires at ${formatIsoLocal(pat.value.expiresAt)}; ${REPLACE_PAT}`,
      };
    }
    return { ok: true, loaded: true };
  } catch (error) {
    const timedOut =
      error instanceof Error && "code" in error && error.code === "ETIMEDOUT";
    return skipped(timedOut ? `${stage} (timed out)` : stage);
  }
}
