// 他の端末の corpus/<相手の machine>/ だけを tailnet-ssh 越しに rsync で写す。
// 生の記録は運ばない。写すのは通常ファイルの *.jsonl だけで、--delete は付けない。
import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type Config,
  ensurePrivateDir,
  HOST_RE,
  type HostEntry,
  NAME_RE,
  type Paths,
} from "./paths.ts";

export type PullPlan =
  | { ok: true; entry: HostEntry; dest: string; argv: string[] }
  | { ok: false; reason: string };

/** host を検証して rsync の引数を作る。相手の machine の corpus の外は指さない。 */
export function planPull(paths: Paths, config: Config, host: string): PullPlan {
  if (!HOST_RE.test(host))
    return { ok: false, reason: `host の形が不正: ${JSON.stringify(host)}` };
  const entry = config.hosts.find((h) => h.host === host);
  if (entry === undefined)
    return {
      ok: false,
      reason: `${host} は ~/.config/session-recall/config.json の hosts に無い`,
    };
  if (!NAME_RE.test(entry.machine))
    return { ok: false, reason: "相手の machine の名前が不正" };
  if (entry.machine === config.machine)
    return {
      ok: false,
      reason: `${host} の machine（${entry.machine}）がこの端末と同じなので写さない`,
    };
  const dest = join(paths.corpus, entry.machine);
  return {
    ok: true,
    entry,
    dest,
    argv: [
      "rsync",
      "-rt",
      "--include=*/",
      "--include=*.jsonl",
      "--exclude=*",
      "--timeout=120",
      "-e",
      "ssh -o BatchMode=yes -o ConnectTimeout=10",
      "--",
      `${host}:.local/share/session-recall/corpus/${entry.machine}/`,
      `${dest}/`,
    ],
  };
}

export function dirBytes(dir: string): number {
  let total = 0;
  const walk = (d: string) => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const name of entries) {
      const path = join(d, name);
      try {
        const st = lstatSync(path);
        if (st.isDirectory()) walk(path);
        else if (st.isFile()) total += st.size;
      } catch {
        // 消えた
      }
    }
  };
  walk(dir);
  return total;
}

export type Runner = (argv: readonly string[]) => {
  status: number | null;
  stderr: string;
};

export const runRsync: Runner = (argv) => {
  const result = spawnSync(argv[0] ?? "rsync", argv.slice(1), {
    encoding: "utf8",
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 10 * 60_000,
  });
  return {
    status: result.status,
    stderr: result.error ? String(result.error) : (result.stderr ?? ""),
  };
};

export type PullResult =
  | { ok: true; machine: string; received: number; total: number }
  | { ok: false; reason: string };

export function pull(
  paths: Paths,
  config: Config,
  host: string,
  run: Runner = runRsync,
): PullResult {
  const plan = planPull(paths, config, host);
  if (!plan.ok) return plan;
  ensurePrivateDir(plan.dest);
  const before = dirBytes(plan.dest);
  const result = run(plan.argv);
  if (result.status !== 0)
    return {
      ok: false,
      reason: `rsync が失敗した（${result.status ?? "signal"}）: ${result.stderr.trim().split("\n").slice(-3).join(" / ")}`,
    };
  const total = dirBytes(plan.dest);
  return {
    ok: true,
    machine: plan.entry.machine,
    received: Math.max(0, total - before),
    total,
  };
}
