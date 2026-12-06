import { mkdirSync, readFileSync, rmdirSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";

export type Paths = {
  home: string;
  data: string;
  corpus: string;
  state: string;
  index: string;
  config: string;
};

export function pathsFor(home: string): Paths {
  const data = join(home, ".local", "share", "session-recall");
  return {
    home,
    data,
    corpus: join(data, "corpus"),
    state: join(data, "state"),
    index: join(data, "index.sqlite"),
    config: join(home, ".config", "session-recall", "config.json"),
  };
}

/** 端末名とセッション ID はパスの 1 要素になるので、この形に限る。 */
export const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** ssh の host。`-` で始まるものはオプションと取られるので許さない。 */
export const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/;

export type HostEntry = { host: string; machine: string };
export type Config = { machine: string; hosts: HostEntry[] };

function defaultMachine(): string {
  const short = hostname().split(".")[0] ?? "";
  const cleaned = short.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[-._]+/, "");
  return NAME_RE.test(cleaned) ? cleaned : "local";
}

/**
 * `~/.config/session-recall/config.json`: `{ "machine": "citrine", "hosts": [{ "host": "bixbite", "machine": "bixbite" }] }`。
 * hosts の machine は省くと host と同じ。形が合わない項目は捨てる。
 */
export function loadConfig(paths: Paths): Config {
  let raw: unknown = null;
  try {
    raw = JSON.parse(readFileSync(paths.config, "utf8"));
  } catch {
    // 無ければ既定
  }
  const record =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const machine =
    typeof record["machine"] === "string" && NAME_RE.test(record["machine"])
      ? record["machine"]
      : defaultMachine();
  const hosts: HostEntry[] = [];
  if (Array.isArray(record["hosts"])) {
    for (const item of record["hosts"]) {
      const entry =
        typeof item === "string"
          ? { host: item }
          : typeof item === "object" && item !== null
            ? (item as Record<string, unknown>)
            : {};
      const host = entry["host"];
      const remote = entry["machine"] ?? host;
      if (
        typeof host === "string" &&
        HOST_RE.test(host) &&
        typeof remote === "string" &&
        NAME_RE.test(remote)
      )
        hosts.push({ host, machine: remote });
    }
  }
  return { machine, hosts };
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * mkdir の lock。waitMs まで待って取れなければ null。staleMs より古い lock は残骸として外す。
 */
export async function withDirLock<T>(
  dir: string,
  fn: () => Promise<T> | T,
  options: { waitMs?: number; staleMs?: number } = {},
): Promise<{ ok: true; value: T } | { ok: false }> {
  const waitMs = options.waitMs ?? 5_000;
  const staleMs = options.staleMs ?? 10 * 60_000;
  const deadline = Date.now() + waitMs;
  ensurePrivateDir(dirname(dir));
  for (;;) {
    try {
      mkdirSync(dir, { mode: 0o700 });
      break;
    } catch {
      try {
        if (Date.now() - statSync(dir).mtimeMs > staleMs) {
          rmdirSync(dir);
          continue;
        }
      } catch {
        // stat の前に外れた。次の周で取り直す
      }
      if (Date.now() >= deadline) return { ok: false };
      await sleep(50);
    }
  }
  try {
    return { ok: true, value: await fn() };
  } finally {
    try {
      rmdirSync(dir);
    } catch {
      // 次の取得が残骸として扱う
    }
  }
}
