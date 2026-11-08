import { spawnSync } from "node:child_process";
import {
  getToken,
  loadToken,
  type AgentReply,
  type HeldToken,
} from "./agent-client.ts";
import type { GhAuthConfig } from "./config.ts";
import { formatIsoLocal } from "./local-time.ts";
import type { OnePassword, OpResult } from "./onepassword.ts";
import { checkRuntimeCap } from "./runtime-cap.ts";

type PatReader = Pick<OnePassword, "readPat">;
export type PatLoadResult =
  | { ok: true; loaded: boolean; warning?: string }
  | { ok: false; reason: string; next: string };

export type PatLoadRunner = {
  get: () => Promise<AgentReply>;
  read: (op: PatReader, vault: string, item: string) => OpResult<HeldToken>;
  systemctl: (
    args: string[],
    timeoutMs: number,
  ) => {
    status: number | null;
    stdout: string;
    timedOut?: boolean;
  };
  load: (
    held: HeldToken,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

const UNIT = "gh-pat-agent.service";
const REPLACE_PAT =
  "create a new public_repo PAT on GitHub and update its 1Password item";
const RETRY = "run ghk unlock mine again in a terminal";
const runner: PatLoadRunner = {
  get: () => getToken("pat"),
  read: (op, vault, item) => op.readPat(vault, item),
  systemctl: (args, timeout) => {
    const result = spawnSync("systemctl", args, { encoding: "utf8", timeout });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      timedOut:
        result.error !== undefined &&
        "code" in result.error &&
        result.error.code === "ETIMEDOUT",
    };
  },
  load: (held) => loadToken("pat", held),
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export async function loadPat(
  op: PatReader,
  config: GhAuthConfig,
  run: PatLoadRunner = runner,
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
        "set onePassword.vault and defaultPatItem in ~/.config/gh-auth/config.json, then run ghk unlock mine",
      );
    }
    stage = "the PAT could not be read";
    const pat = run.read(op, vault, defaultPatItem);
    if (!pat.ok) {
      if (pat.reason === "1Password could not be opened")
        return skipped(pat.reason);
      // OnePassword's existing runner reports a killed read as "exit signal",
      // without retaining whether its timeout or another signal killed it.
      if (/timed out|ETIMEDOUT|exit signal/i.test(pat.reason)) {
        return skipped("the PAT could not be read (timed out or interrupted)");
      }
      return skipped(
        "the PAT could not be read from 1Password",
        "check the PAT item and its credential and expires_at fields, then run ghk unlock mine",
      );
    }
    if (Date.parse(pat.value.expiresAt) <= run.now()) {
      return skipped(
        `the PAT expired at ${formatIsoLocal(pat.value.expiresAt)}`,
        REPLACE_PAT,
      );
    }
    stage = `could not restart ${UNIT}`;
    const restart = run.systemctl(["--user", "restart", UNIT], 30_000);
    if (restart.timedOut) return skipped(`${stage} (timed out)`);
    if (restart.status !== 0) return skipped(stage);
    stage = `could not show ${UNIT}`;
    const show = run.systemctl(
      [
        "--user",
        "show",
        "-p",
        "RuntimeMaxUSec",
        "-p",
        "NeedDaemonReload",
        UNIT,
      ],
      30_000,
    );
    if (show.timedOut) return skipped(`${stage} (timed out)`);
    if (show.status !== 0) return skipped(stage);
    const cap = checkRuntimeCap(show.stdout, config.agentLifetimeMinutes);
    if (!cap.ok) {
      return skipped(
        cap.reason,
        `remove drop-ins under ~/.config/systemd/user/${UNIT}.d/ and run 'systemctl --user revert ${UNIT}' then 'chezmoi apply'`,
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
