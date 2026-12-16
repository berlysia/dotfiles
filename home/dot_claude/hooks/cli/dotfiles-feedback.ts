import { execFileSync, spawnSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { detectAgent } from "../lib/agent-caller.ts";
import { resolveRepoKey } from "../lib/repo-key.ts";
import { runGit, type RunGit } from "../lib/run-git.ts";
import { readLastFlush } from "../lib/dotfiles-feedback/cache.ts";
import {
  ERROR_HINTS,
  FEEDBACK_KINDS,
  FEEDBACK_REPO,
  FLUSH_LOCK_FILE,
  FLUSH_LOCK_STALE_MS,
  VM_ID_PATTERN,
  VM_OUTBOX_DIR,
} from "../lib/dotfiles-feedback/constants.ts";
import type {
  FeedbackDeps,
  InteractiveDeps,
  FeedbackRedirect,
} from "../lib/dotfiles-feedback/deps.ts";
import { collectList, collectShow } from "../lib/dotfiles-feedback/collect.ts";
import {
  formatCancelled,
  formatError,
  formatList,
  formatShow,
  formatTriageResult,
  newNonce,
} from "../lib/dotfiles-feedback/display.ts";
import { flush } from "../lib/dotfiles-feedback/flush.ts";
import { refresh } from "../lib/dotfiles-feedback/refresh.ts";
import { parseTriageArgs, triage } from "../lib/dotfiles-feedback/triage.ts";
import { runGh } from "../lib/dotfiles-feedback/gh.ts";
import {
  resolvePasswdHome,
  type HomeResult,
} from "../lib/dotfiles-feedback/home.ts";
import {
  isFeedbackId,
  newLocalId,
  normalizeField,
  serializeStored,
  validateItem,
  sameFeedbackItem,
  type FeedbackItemV1,
  type FeedbackKind,
} from "../lib/dotfiles-feedback/item.ts";
import { isLockHeld } from "../lib/dotfiles-feedback/lock.ts";
import { openRetry } from "../lib/dotfiles-feedback/retry.ts";
import {
  flushArgv,
  refreshArgv,
  spawnDetached,
} from "../lib/dotfiles-feedback/spawn.ts";
import { openSpool } from "../lib/dotfiles-feedback/spool.ts";
import {
  lookupFeedbackScope,
  readFeedbackScopes,
  resolveFeedbackSendRoute,
  resolveFeedbackRedirect,
  redirectCheckTerms,
  checkRedirectContent,
  scopeArea,
  scopeRoot,
  type FeedbackScope,
} from "../lib/dotfiles-feedback/target.ts";
import { ingestVm, retryVmFailed } from "../lib/dotfiles-feedback/ingest-vm.ts";
import {
  countVmOutbox,
  sendFromVm,
} from "../lib/dotfiles-feedback/vm-outbox.ts";

const STDIN_MAX_BYTES = 64 * 1024;
const USAGE = `使い方: dotfiles-feedback <command>
  send --title <t> --target <t> --kind <bug|improvement|missing>   本文は stdin で渡す
  approve <id>   端末で本文を確認し、差し替えた宛先への送信を承認する
  flush [--retry <id>] [--destination <id>]
  status [--destination <id>]
  drop <id> [--destination <id>]
  list [--destination <id>]
  show <#番号|id> [--destination <id>]
  triage <#番号|id> --to <issue|plan|reject> [--path <docs/plans/x.md>] [--reason <理由>] [--destination <id>]
  refresh [--destination <id>]
    send は cwd の origin から宛先を決める。--destination を省いた管理操作は今の個人用だけを見る。
  ingest-vm --state-dir=<dir> --machine=<name>   agent-vm が呼ぶ。VM の outbox を取り込む`;
export type CliDeps = FeedbackDeps &
  InteractiveDeps & {
    cliPath: string;
    spawnDetached(argv: readonly string[]): Promise<boolean>;
    stdout(text: string): void;
    stderr(text: string): void;
    /** origin を読むための git。省略時は origin 不明として扱う。 */
    runGit?: RunGit;
    runChezmoi?: () => Promise<string | null>;
    /** token-env の資格情報を読む環境。値は保存しない。 */
    parentEnv?: Readonly<Record<string, string | undefined>>;
    /** この実行で選んだ宛先（無ければ従来の個人用）。 */
    scope?: FeedbackScope;
  };
type Command = (args: string[], deps: CliDeps) => Promise<number>;

// `--destination <id>` だけを先に抜く。各 command の parseArgs は残りの引数を見る。
function splitDestination(
  args: readonly string[],
):
  | { ok: true; args: string[]; destination?: string }
  | { ok: false; reason: string } {
  const rest: string[] = [];
  let destination: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] as string;
    if (arg === "--destination") {
      const next = args[index + 1];
      if (next === undefined)
        return { ok: false, reason: "--destination の値がない" };
      index++;
      if (next === "" || next.startsWith("-"))
        return { ok: false, reason: "--destination の値が正しくない" };
      if (destination !== undefined)
        return { ok: false, reason: "--destination が重複している" };
      destination = next;
      continue;
    }
    const value = arg.startsWith("--destination=")
      ? arg.slice("--destination=".length)
      : undefined;
    if (value === undefined) {
      rest.push(arg);
      continue;
    }
    if (destination !== undefined)
      return { ok: false, reason: "--destination が重複している" };
    if (value === "" || value.startsWith("-"))
      return { ok: false, reason: "--destination の値が正しくない" };
    destination = value;
  }
  return {
    ok: true,
    args: rest,
    ...(destination === undefined ? {} : { destination }),
  };
}

// 宛先を決めている間は、子の flush/refresh にも同じ宛先を渡す。
function withScopeSpawns(
  deps: CliDeps,
  scope: FeedbackScope | undefined,
): CliDeps {
  // 宛先を決めていない（従来の個人用）ときは、渡された起動関数をそのまま使う。
  if (scope === undefined) return deps;
  const id =
    scope.area.kind === "destination" ? scope.destination.id : undefined;
  return {
    ...deps,
    scope,
    spawnFlush: () => deps.spawnDetached(flushArgv(deps.cliPath, id)),
    spawnRefresh: () => deps.spawnDetached(refreshArgv(deps.cliPath, id)),
  };
}

type ScopeChoice =
  | { ok: true; scope?: FeedbackScope }
  | { ok: false; code: number };

// 指定の無い `#番号` を別 repo へ探しに行かないため、宛先は明示のときだけ決める。
function chooseScope(
  deps: CliDeps,
  destination: string | undefined,
): ScopeChoice {
  if (destination === undefined) return { ok: true };
  const found = lookupFeedbackScope({
    root: deps.root,
    home: deps.home,
    destinationId: destination,
    ...(deps.parentEnv === undefined ? {} : { parentEnv: deps.parentEnv }),
  });
  switch (found.kind) {
    case "found":
      return { ok: true, scope: found.scope };
    case "unknown":
      deps.stderr(formatError(`宛先が設定にない: ${found.id}`));
      return { ok: false, code: 1 };
    case "unsupported":
      deps.stderr(
        formatError(
          `宛先 ${found.id} には feedback の保存先が設定されていない`,
        ),
      );
      return { ok: false, code: 1 };
    case "blocked":
      deps.stderr(
        formatError(
          `設定を受理できない: ${found.reason}`,
          "送信を停止している。設定を修正する",
        ),
      );
      return { ok: false, code: 2 };
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await fsPromises.lstat(path);
    return true;
  } catch {
    return false;
  }
}

// 旧い設定で使った宛先の領域名。設定から消えた分も数えるために読む。
async function destinationNames(deps: CliDeps): Promise<string[]> {
  try {
    const entries = await fsPromises.readdir(join(deps.root, "destinations"), {
      withFileTypes: true,
    });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function lastFlushLine(
  deps: CliDeps,
  hasPending: boolean,
  root: string = deps.root,
): string | null {
  const last = readLastFlush(
    join(root, "state", "last-flush.json"),
    deps.now(),
    hasPending,
  );
  return last
    ? `直近の送信の失敗: ${last.error} (${last.at}) 対処: ${ERROR_HINTS[last.error] ?? ""}${last.message === undefined ? "" : `\n  message: ${last.message}`}`
    : null;
}

// VM の中では spool にも gh にも触れず、outbox に置くだけにする。flush も起動しない（spec K4・K8）。
async function sendInsideVm(
  candidate: FeedbackItemV1,
  redacted: boolean,
  deps: CliDeps,
): Promise<number> {
  const outcome = await sendFromVm(candidate, deps);
  if (outcome.kind === "queued") {
    deps.stdout(
      `${[
        `保存した: ${candidate.id}`,
        `伏せた箇所: ${redacted ? "あり" : "なし"}`,
        "ホストが取り込むまで outbox に置いた",
      ].join("\n")}\n`,
    );
    return 0;
  }
  deps.stderr(
    outcome.kind === "full"
      ? "ホストが取り込むまで送れない。ホストの dotfiles-feedback が古いなら更新する\n"
      : outcome.kind === "unsafe"
        ? "outbox のディレクトリが安全でないので書かなかった\n"
        : `送れなかった: ${candidate.id} (${outcome.errno})\n`,
  );
  return 1;
}

const send: Command = async (args, deps) => {
  const { values } = parseArgs({
    args,
    options: {
      title: { type: "string" },
      target: { type: "string" },
      kind: { type: "string" },
    },
    strict: true,
  });
  const { title, target, kind } = values;
  if (title === undefined || target === undefined || kind === undefined) {
    deps.stderr(`--title, --target, --kind が必要\n${USAGE}\n`);
    return 1;
  }
  if (!FEEDBACK_KINDS.includes(kind as FeedbackKind)) {
    deps.stderr(`--kind は ${FEEDBACK_KINDS.join(" / ")} のいずれか\n`);
    return 1;
  }
  if (deps.stdinIsTty) {
    deps.stderr("本文は stdin で渡す\n");
    return 1;
  }
  let rawBody: string;
  try {
    rawBody = await deps.readStdin();
  } catch {
    deps.stderr("stdin を読めなかった (上限 64KB)\n");
    return 1;
  }
  if (Buffer.byteLength(rawBody, "utf8") > STDIN_MAX_BYTES) {
    deps.stderr("本文が 64KB を超えている\n");
    return 1;
  }
  const fields = {
    title: normalizeField(title, "title"),
    target: normalizeField(target, "target"),
    body: normalizeField(rawBody.replace(/\s+$/, ""), "body"),
  };
  for (const [name, field] of Object.entries(fields)) {
    if (!field.ok) {
      deps.stderr(`拒否: ${field.reason} (${name})\n`);
      return 1;
    }
  }
  if (!fields.title.ok || !fields.target.ok || !fields.body.ok) return 1;
  const rawHost = normalizeField(deps.hostname(), "host");
  const now = deps.now();
  const origin = { urls: null as string | null };
  const git = deps.runGit;
  // 由来は cwd の origin（route を決めた値）を使う。決められない send は保留にする。
  let routing = resolveFeedbackSendRoute({
    root: deps.root,
    home: deps.home,
    cwd: deps.cwd,
    ...(git === undefined
      ? {}
      : {
          runGit: (args: readonly string[], cwd: string) => {
            const result = git(args, cwd);
            if (result.ok) origin.urls = result.stdout;
            return result;
          },
        }),
    ...(deps.parentEnv === undefined ? {} : { parentEnv: deps.parentEnv }),
  });
  let redirect: FeedbackRedirect | undefined;
  if (
    !deps.isVm &&
    routing.kind === "held" &&
    routing.reason === "destination-unverified" &&
    routing.redirectable
  ) {
    const checkout = await resolveFeedbackRedirect({
      home: deps.home,
      cwd: deps.cwd,
      target: fields.target.value,
      paths: {
        runChezmoi: deps.runChezmoi ?? (async () => null),
        realpath: deps.realpath,
        lstat: (path) => deps.fs.lstat(path),
        exists: async (path) => {
          try {
            await deps.fs.lstat(path);
            return true;
          } catch {
            return false;
          }
        },
      },
    });
    if (checkout !== null) {
      const next = resolveFeedbackSendRoute({
        root: deps.root,
        home: deps.home,
        cwd: checkout,
        ...(deps.runGit ? { runGit: deps.runGit } : {}),
        ...(deps.parentEnv ? { parentEnv: deps.parentEnv } : {}),
      });
      if (next.kind === "routed" && origin.urls !== null) {
        const urls = origin.urls.trim().split(/\r?\n/).filter(Boolean);
        const check = urls.flatMap((url) => redirectCheckTerms(url, deps.cwd));
        if (check.length > 0) {
          redirect = { checkout, check };
          routing = next;
          const match = checkRedirectContent(
            {
              title: fields.title.value,
              target: fields.target.value,
              body: fields.body.value,
            },
            check,
          );
          if (match) {
            deps.stderr(`拒否: ${match.kind} (${match.field})\n`);
            return 1;
          }
        }
      }
    }
  }
  const rawKey =
    routing.kind === "routed" && routing.sourceRepo !== ""
      ? normalizeField(routing.sourceRepo, "repoKey")
      : null;
  const key = rawKey !== null && rawKey.ok ? rawKey : null;
  const candidate: FeedbackItemV1 = {
    schemaVersion: 1,
    id: newLocalId(now, deps.randomBytes),
    createdAt: now.toISOString().replace(/\.\d{3}Z$/, "Z"),
    title: fields.title.value,
    target: fields.target.value,
    kind: kind as FeedbackKind,
    body: fields.body.value,
    source: {
      agent: detectAgent(deps.envNames),
      repoKey: key === null ? null : key.value,
      host: redirect ? "redacted" : rawHost.ok ? rawHost.value : "unknown",
      vm: false,
    },
  };
  const validated = validateItem(candidate);
  if (validated.kind !== "ok") {
    deps.stderr(`拒否: ${validated.reason}\n`);
    return 1;
  }
  const redacted =
    fields.title.redacted || fields.target.redacted || fields.body.redacted;
  if (deps.isVm) return sendInsideVm(candidate, redacted, deps);
  if (redirect) {
    const spool = await openSpool(deps.root, deps);
    const result = await spool.holdRaw(
      candidate.id,
      serializeStored(candidate, null),
      "dotfiles-redirect-review",
      redirect,
    );
    if (result !== "written" && result !== "exists") {
      deps.stderr("承認待ちの件を書き込めなかった\n");
      return 1;
    }
    deps.stdout(
      `保存した: ${candidate.id}\n承認待ち: 端末で dotfiles-feedback approve ${candidate.id} を実行する\n`,
    );
    return 0;
  }
  // send は cwd の origin から宛先を決める。決められないものは個人宛へ流さず保留にする。
  if (routing.kind === "held") {
    const spool = await openSpool(deps.root, deps);
    await spool.holdRaw(
      candidate.id,
      serializeStored(candidate, null),
      routing.reason,
    );
    deps.stdout(
      `${[
        `保存した: ${candidate.id}`,
        `伏せた箇所: ${redacted ? "あり" : "なし"}`,
        `保留した: 宛先を決められない（${routing.reason}: ${routing.detail}）。送信しない`,
      ].join("\n")}\n`,
    );
    return 0;
  }
  const scope = routing.scope;
  const spool = await openSpool(scope.root, deps, scope.area);
  const before = await spool.countLocal();
  await spool.writePending(candidate, {
    origin: "local",
    ...(scope.area.kind === "destination"
      ? { destination: scope.area.destination }
      : {}),
  });
  const lines = [
    `保存した: ${candidate.id}`,
    `伏せた箇所: ${redacted ? "あり" : "なし"}`,
    ...(scope.area.kind === "destination"
      ? [`宛先: ${scope.destination.id} (${scope.destination.apiRepo})`]
      : []),
    `手元の未送: ${before.unsent} 件、失敗: ${before.failed} 件`,
  ];
  const last = lastFlushLine(deps, before.unsent > 0, scope.root);
  if (last) lines.push(last);
  deps.stdout(`${lines.join("\n")}\n`);
  const destinationId =
    scope.area.kind === "destination" ? scope.destination.id : undefined;
  if (!(await deps.spawnDetached(flushArgv(deps.cliPath, destinationId))))
    deps.stderr(
      "警告: flush を起動できなかった。dotfiles-feedback flush を実行する\n",
    );
  return 0;
};

const flushCommand: Command = async (args, deps) => {
  const split = splitDestination(args);
  if (!split.ok) {
    deps.stderr(formatError(split.reason));
    return 1;
  }
  const { values } = parseArgs({
    args: split.args,
    options: { retry: { type: "string" }, scheduled: { type: "boolean" } },
    strict: true,
  });
  const choice = chooseScope(deps, split.destination);
  if (!choice.ok) return choice.code;
  const scope = choice.scope;
  const runDeps = withScopeSpawns(deps, scope);
  const root = scopeRoot(deps, scope);
  if (values.retry !== undefined) {
    if (!isFeedbackId(values.retry)) {
      deps.stderr("id の形式が正しくない\n");
      return 1;
    }
    const spool = await openSpool(root, runDeps, scopeArea(scope));
    if (
      VM_ID_PATTERN.test(values.retry) &&
      (await spool.findVmFailed(values.retry)) !== null
    ) {
      const outcome = await retryVmFailed(runDeps, values.retry);
      if (outcome.stdout !== "") deps.stdout(outcome.stdout);
      if (outcome.stderr !== "") deps.stderr(outcome.stderr);
      if (outcome.code !== 0) return outcome.code;
    } else {
      await spool.retryFailed(values.retry);
      await openRetry(root, runDeps).reset(values.retry);
    }
  }
  const result = await flush(runDeps, {
    ...(scope === undefined ? {} : { scope }),
    scheduled: values.scheduled === true,
  });
  deps.stdout(
    result.kind === "busy"
      ? "別の flush が実行中（終わると結果が status に出る）\n"
      : "flush 完了\n",
  );
  return 0;
};

// 保留の理由を種類ごとに数える。未送・宛先不明・移行保留・権限不足を混ぜない。
function holdLines(entries: readonly { place: string; reason?: string }[]) {
  const count = (reason: string) =>
    entries.filter((entry) => entry.place === "held" && entry.reason === reason)
      .length;
  const counts = {
    unknown: count("source-unknown"),
    policy: count("policy-conflict"),
    unverified: count("destination-unverified"),
    unsupported: count("unsupported-version"),
    review: count("dotfiles-redirect-review"),
  };
  if (
    counts.unknown +
      counts.policy +
      counts.unverified +
      counts.unsupported +
      counts.review ===
    0
  )
    return [];
  return [
    `保留の理由: 宛先不明 ${counts.unknown} 件、方針 ${counts.policy} 件、宛先未確認 ${counts.unverified} 件、古い版 ${counts.unsupported} 件、承認待ち ${counts.review} 件`,
  ];
}

const status: Command = async (args, deps) => {
  if (deps.isVm) {
    deps.stdout(`ホストの取り込み待ち ${await countVmOutbox(deps)} 件\n`);
    return 0;
  }
  const split = splitDestination(args);
  if (!split.ok) {
    deps.stderr(formatError(split.reason));
    return 1;
  }
  const { positionals } = parseArgs({
    args: split.args,
    options: {},
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length !== 0) {
    deps.stderr(formatError(`引数が正しくない: ${split.args.join(" ")}`));
    return 1;
  }
  const choice = chooseScope(deps, split.destination);
  if (!choice.ok) return choice.code;
  const loaded = readFeedbackScopes({
    root: deps.root,
    home: deps.home,
    ...(deps.parentEnv === undefined ? {} : { parentEnv: deps.parentEnv }),
  });
  const scopes =
    choice.scope === undefined
      ? loaded.scopes
      : loaded.scopes.filter(
          (scope) => scope.destination.id === choice.scope?.destination.id,
        );
  const findings: string[] = [];
  if (!loaded.config.ok)
    findings.push(
      `設定: 受理できない（${loaded.config.reason}）。宛先つきの送信は停止している`,
    );
  const spool = await openSpool(deps.root, deps);
  const counts = await spool.countLocal();
  const sending = await isLockHeld(
    join(deps.root, FLUSH_LOCK_FILE),
    FLUSH_LOCK_STALE_MS,
    deps,
  );
  const lines = [
    `未送: ${counts.unsent} 件${sending ? "（送り出し中）" : ""}`,
    counts.failedVmUnsupported > 0
      ? `失敗: ${counts.failed} 件（うち CLI を更新すれば取り込める ${counts.failedVmUnsupported} 件: dotfiles-feedback list で id を見て flush --retry <id>、不要なら drop <id>）`
      : `失敗: ${counts.failed} 件`,
    // 理由の内訳は holdLines の行に任せる。ここで理由を名乗ると、宛先不明の件まで版の問題に見える。
    `保留: ${counts.held} 件`,
    ...holdLines(await spool.listLocal(deps.now())),
  ];
  // 宛先ごとの件数。legacy root は上の行に出しているので繰り返さない。
  // まだ使っていない宛先の領域は作らない（数えるだけでディレクトリを作らない）。
  const known = new Set<string>();
  for (const scope of scopes) {
    known.add(scope.destination.id);
    if (scope.root === deps.root) continue;
    if (!(await exists(scope.root))) {
      lines.push(
        `宛先 ${scope.destination.id} (${scope.destination.apiRepo}): まだ使っていない`,
      );
      continue;
    }
    const areaSpool = await openSpool(scope.root, deps, scope.area);
    const areaCounts = await areaSpool.countLocal();
    const foreign = await areaSpool.countForeignPending();
    lines.push(
      `宛先 ${scope.destination.id} (${scope.destination.apiRepo}): 未送 ${areaCounts.unsent} 件、失敗 ${areaCounts.failed} 件、保留 ${areaCounts.held} 件`,
    );
    lines.push(...holdLines(await areaSpool.listLocal(deps.now())));
    if (foreign > 0)
      lines.push(
        `  別の宛先の未送: ${foreign} 件（この宛先では送らない。宛先を変えた項目は保留として残る）`,
      );
  }
  // 設定から消えた宛先の領域は、勝手に移送しない。残っていることだけ出す。
  for (const name of await destinationNames(deps)) {
    if (known.has(name)) continue;
    const dir = join(deps.root, "destinations", name);
    if (!(await exists(join(dir, "pending")))) continue;
    lines.push(
      `設定にない宛先 ${name}: 未送 ${(await deps.fs.readdir(join(dir, "pending"))).length} 件（このまま送らない）`,
    );
  }
  lines.push(...findings);
  const last = lastFlushLine(deps, counts.unsent > 0);
  if (last) lines.push(last);
  deps.stdout(`${lines.join("\n")}\n`);
  return 0;
};

const drop: Command = async (args, deps) => {
  const split = splitDestination(args);
  if (!split.ok) {
    deps.stderr(formatError(split.reason));
    return 1;
  }
  const id = split.args[0];
  if (split.args.length !== 1 || id === undefined || !isFeedbackId(id)) {
    deps.stderr("drop <id> の形式が正しくない\n");
    return 1;
  }
  const choice = chooseScope(deps, split.destination);
  if (!choice.ok) return choice.code;
  const spool = await openSpool(
    scopeRoot(deps, choice.scope),
    withScopeSpawns(deps, choice.scope),
    scopeArea(choice.scope),
  );
  await spool.drop(id);
  deps.stdout(`削除した: ${id}\n`);
  return 0;
};

// list と refresh は引数を取らず、show は位置引数を 1 つだけ取る。誤りは形式の誤りとして 1。
function badArguments(args: string[], positionals: number, deps: CliDeps) {
  try {
    const parsed = parseArgs({
      args,
      options: {},
      allowPositionals: true,
      strict: true,
    });
    if (parsed.positionals.length === positionals) return false;
  } catch {
    /* 未知の flag は下で同じ扱いにする。 */
  }
  deps.stderr(formatError(`引数が正しくない: ${args.join(" ")}`));
  return true;
}
const hintFor = (error: string, hint: string) =>
  hint !== "" ? hint : (ERROR_HINTS[error] ?? "");

const listCommand: Command = async (args, deps) => {
  const split = splitDestination(args);
  if (!split.ok) {
    deps.stderr(formatError(split.reason));
    return 1;
  }
  if (badArguments(split.args, 0, deps)) return 1;
  const choice = chooseScope(deps, split.destination);
  if (!choice.ok) return choice.code;
  deps.stdout(
    formatList(await collectList(withScopeSpawns(deps, choice.scope))),
  );
  return 0;
};

const showCommand: Command = async (args, deps) => {
  const split = splitDestination(args);
  if (!split.ok) {
    deps.stderr(formatError(split.reason));
    return 1;
  }
  if (badArguments(split.args, 1, deps)) return 1;
  const choice = chooseScope(deps, split.destination);
  if (!choice.ok) return choice.code;
  const shown = await collectShow(
    split.args[0] as string,
    withScopeSpawns(deps, choice.scope),
  );
  if (shown.kind === "ok") {
    deps.stdout(formatShow(shown.view, newNonce(deps.randomBytes)));
    return 0;
  }
  deps.stderr(
    shown.kind === "failed"
      ? formatError(
          `${shown.error}: ${shown.message}`,
          hintFor(shown.error, shown.hint),
        )
      : formatError(shown.reason),
  );
  return 1;
};

const triageCommand: Command = async (args, deps) => {
  const split = splitDestination(args);
  if (!split.ok) {
    deps.stderr(formatError(split.reason));
    return 1;
  }
  const parsed = parseTriageArgs(split.args);
  if (!parsed.ok) {
    deps.stderr(formatError(parsed.reason));
    return 1;
  }
  const choice = chooseScope(deps, split.destination);
  if (!choice.ok) return choice.code;
  const outcome = await triage(parsed.target, parsed.options, {
    ...withScopeSpawns(deps, choice.scope),
    log: deps.stderr,
  });
  if (outcome.kind === "done") {
    deps.stdout(formatTriageResult(outcome.view));
    return 0;
  }
  // 終了コードは 1 のまま。public の issue を作っていないことをスクリプトから見分けられる。
  deps.stderr(
    outcome.kind === "gh-failed"
      ? formatError(
          `${outcome.error}: ${outcome.message}`,
          hintFor(outcome.error, outcome.hint),
        )
      : outcome.kind === "cancelled"
        ? formatCancelled(outcome.reason)
        : formatError(outcome.reason),
  );
  return 1;
};

const refreshCommand: Command = async (args, deps) => {
  const split = splitDestination(args);
  if (!split.ok) {
    deps.stderr(formatError(split.reason));
    return 1;
  }
  if (badArguments(split.args, 0, deps)) return 1;
  const choice = chooseScope(deps, split.destination);
  if (!choice.ok) return choice.code;
  // 前面で打った refresh は flush が終わるまで戻らないので、先に知らせる。
  deps.stdout("送り出し中\n");
  const result = await refresh(
    { ...withScopeSpawns(deps, choice.scope), log: deps.stderr },
    choice.scope === undefined ? {} : { scope: choice.scope },
  );
  if (result.kind === "failed") {
    deps.stderr(formatError(result.reason));
    return 1;
  }
  return 0;
};

// 出力は ingestVm が作る固定の語と数だけ。VM が書いた名前と中身は載せない。
const ingestVmCommand: Command = async (args, deps) => {
  let values: { "state-dir"?: string; machine?: string };
  try {
    values = parseArgs({
      args,
      options: { "state-dir": { type: "string" }, machine: { type: "string" } },
      strict: true,
    }).values;
  } catch {
    deps.stderr("dotfiles-feedback: invalid-argument\n");
    return 1;
  }
  if (values["state-dir"] === undefined || values.machine === undefined) {
    deps.stderr("dotfiles-feedback: invalid-argument\n");
    return 1;
  }
  const output = await ingestVm(
    { stateDir: values["state-dir"], machine: values.machine },
    deps,
  );
  if (output.stdout !== "") deps.stdout(output.stdout);
  if (output.stderr !== "") deps.stderr(output.stderr);
  return output.code;
};

const visibleControls = (text: string) =>
  Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f)
      ? `\\x${code.toString(16).padStart(2, "0")}`
      : char;
  }).join("");

const approve: Command = async (args, deps) => {
  const id = args[0];
  if (args.length !== 1 || !id || !isFeedbackId(id)) {
    deps.stderr("承認する id が必要\n");
    return 1;
  }
  const from = await openSpool(deps.root, deps);
  const held = await from.readRedirectHeld(id);
  if (!held) {
    deps.stderr("承認待ちの件を読めない\n");
    return 1;
  }
  const { item, redirect } = held;
  if (
    validateItem(item).kind !== "ok" ||
    item.source.host !== "redacted" ||
    item.source.vm
  ) {
    deps.stderr("承認待ちの内容が不正\n");
    if (
      typeof item.title === "string" &&
      typeof item.target === "string" &&
      typeof item.body === "string"
    )
      deps.stderr(
        `${visibleControls(
          `題: ${item.title}\n対象: ${item.target}\n本文: ${item.body}`,
        )}\n`,
      );
    return 1;
  }
  const match = checkRedirectContent(item, redirect.check);
  if (match) {
    deps.stderr(`拒否: ${match.kind} (${match.field})\n`);
    return 1;
  }
  try {
    if (
      (await deps.realpath(redirect.checkout)) !== redirect.checkout ||
      !(await deps.fs.lstat(join(redirect.checkout, ".chezmoiroot"))).isFile()
    ) {
      deps.stderr("差し替え先を確認できない\n");
      return 1;
    }
  } catch {
    deps.stderr("差し替え先を確認できない\n");
    return 1;
  }
  const routing = resolveFeedbackSendRoute({
    root: deps.root,
    home: deps.home,
    cwd: redirect.checkout,
    ...(deps.runGit ? { runGit: deps.runGit } : {}),
    ...(deps.parentEnv ? { parentEnv: deps.parentEnv } : {}),
  });
  if (routing.kind !== "routed" || item.source.repoKey !== routing.sourceRepo) {
    deps.stderr("承認先の宛先を確認できない\n");
    return 1;
  }
  const scope = routing.scope;
  const to = await openSpool(scope.root, deps, scope.area);
  const destination = {
    id: scope.destination.id,
    policyHash: scope.destination.policyHash,
  };
  const existing = await to.readStored(id, "pending");
  if (existing.kind === "ok") {
    if (
      existing.destination?.id !== destination.id ||
      existing.destination.policyHash !== destination.policyHash ||
      !sameFeedbackItem(existing.item, item)
    ) {
      deps.stderr("同じ id の別の件がある\n");
      return 1;
    }
    await from.dropHeld(id);
    return 0;
  }
  const preview = visibleControls(
    `題: ${item.title}\n対象: ${item.target}\n本文: ${item.body}`,
  );
  const confirmed = await deps.confirm(preview);
  if (confirmed !== true) {
    deps.stderr("承認されなかった（端末で y を入力する）\n");
    return confirmed === null ? 1 : 0;
  }
  if (
    await to.hasId(
      id,
      scope.root === deps.root
        ? { except: join(deps.root, "held", `${id}.json`) }
        : undefined,
    )
  ) {
    deps.stderr("同じ id の件がある\n");
    return 1;
  }
  await to.writePending(item, { origin: "local", destination });
  await from.dropHeld(id);
  await withScopeSpawns(deps, scope).spawnFlush();
  return 0;
};

const COMMANDS: Record<string, Command> = {
  approve,
  send,
  flush: flushCommand,
  status,
  drop,
  list: listCommand,
  show: showCommand,
  triage: triageCommand,
  refresh: refreshCommand,
  "ingest-vm": ingestVmCommand,
};

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    deps.stdout(`${USAGE}\n`);
    return 0;
  }
  const [name, ...rest] = argv;
  const command = name === undefined ? undefined : COMMANDS[name];
  if (!command) {
    deps.stderr(`${USAGE}\n`);
    return 1;
  }
  if (deps.isVm && name !== "status" && name !== "send") {
    deps.stderr("VM からの送信は未対応\n");
    return 1;
  }
  try {
    return await command(rest, deps);
  } catch (error) {
    deps.stderr(
      `dotfiles-feedback: ${error instanceof Error ? error.message : "失敗"}\n`,
    );
    return 1;
  }
}

export type EntryDeps = {
  resolveHome(): HomeResult;
  buildDeps(home: string): CliDeps;
  stderr(text: string): void;
};

export async function startCli(
  argv: string[],
  entryDeps: EntryDeps,
): Promise<number> {
  const home = entryDeps.resolveHome();
  if (!home.ok) {
    entryDeps.stderr(`dotfiles-feedback: ${home.reason}\n`);
    return 1;
  }
  return runCli(argv, entryDeps.buildDeps(home.home));
}

async function readStdinCapped(): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.from(chunk as Uint8Array);
    size += buffer.length;
    if (size > STDIN_MAX_BYTES) throw new Error("stdin too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isPidAlive(pid: number): boolean | null {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === "ESRCH" ? false : code === "EPERM" ? true : null;
  }
}

async function getPidStartTime(pid: number): Promise<string | null> {
  try {
    if (process.platform === "linux") {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
    }
    const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
      env: { PATH: "/usr/bin:/bin", LANG: "C" },
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
    })
      .toString("utf8")
      .trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

// /dev/tty が無ければ null、EOF・空行・y 以外は false。stdin では答えられない。
export const isConfirmed = (answer: string | null): boolean =>
  answer === "y" || answer === "Y";

export async function confirmOnTty(text: string): Promise<boolean | null> {
  let input: ReturnType<typeof createReadStream> | undefined;
  let output: ReturnType<typeof createWriteStream> | undefined;
  try {
    input = createReadStream("/dev/tty");
    output = createWriteStream("/dev/tty");
    await Promise.all(
      [input, output].map(
        (stream) =>
          new Promise<void>((resolve, reject) => {
            stream.once("open", () => resolve());
            stream.once("error", reject);
          }),
      ),
    );
    output.write(`${text}\n[y/N] `);
    const lines = createInterface({ input });
    const answer = await new Promise<string | null>((resolve) => {
      lines.once("line", resolve);
      lines.once("close", () => resolve(null));
    });
    lines.close();
    return isConfirmed(answer);
  } catch {
    return null;
  } finally {
    input?.destroy();
    output?.destroy();
  }
}

// root と gh の HOME はどちらも passwd から得た home から作る。環境変数 HOME は読まない。
export function buildCliDeps(
  home: string,
  overrides: Partial<CliDeps> = {},
): CliDeps {
  const cliPath = fileURLToPath(import.meta.url);
  return {
    root: join(home, ".local", "share", "dotfiles-feedback"),
    home,
    uid: process.getuid?.() ?? -1,
    fs: {
      ...fsPromises,
      readdirBuffer: (path) => fsPromises.readdir(path, { encoding: "buffer" }),
    },
    repo: FEEDBACK_REPO,
    runGh,
    spawnFlush: () => spawnDetached(flushArgv(cliPath)),
    now: () => new Date(),
    randomBytes: (size) => randomBytes(size),
    hostname,
    pid: process.pid,
    isPidAlive,
    getPidStartTime,
    isVm: existsSync("/etc/agent-vm"),
    vmOutboxDir: VM_OUTBOX_DIR,
    readStdin: readStdinCapped,
    envNames: Object.keys(process.env),
    resolveRepoKey: async (cwd) => resolveRepoKey(cwd, runGit),
    runGit,
    runChezmoi: async () => {
      const result = spawnSync("chezmoi", ["source-path"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return result.status === 0 ? result.stdout.trim() || null : null;
    },
    parentEnv: process.env,
    cliPath,
    cwd: process.cwd(),
    stdinIsTty: process.stdin.isTTY === true,
    stdoutIsTty: process.stdout.isTTY === true,
    editor: process.env.EDITOR,
    runEditor: async (argv) =>
      argv[0] === undefined
        ? null
        : spawnSync(argv[0], argv.slice(1), { stdio: "inherit", shell: false })
            .status,
    makeTempDir: () => fsPromises.mkdtemp(join(tmpdir(), "dotfiles-feedback-")),
    removeTree: (path) => fsPromises.rm(path, { recursive: true, force: true }),
    confirm: confirmOnTty,
    spawnRefresh: () => spawnDetached(refreshArgv(cliPath)),
    resolveToplevel: async (cwd) => {
      const r = runGit(["rev-parse", "--show-toplevel"], cwd);
      return r.ok ? r.stdout.trim() || null : null;
    },
    realpath: (path) => fsPromises.realpath(path),
    spawnDetached,
    stdout: (text) => void process.stdout.write(text),
    stderr: (text) => void process.stderr.write(text),
    ...overrides,
  };
}

if (import.meta.main) {
  // Not process.exit(): see docs/decisions/0002 (no-process-exit under hooks/).
  process.exitCode = await startCli(process.argv.slice(2), {
    resolveHome: () =>
      typeof process.getuid === "function"
        ? resolvePasswdHome(
            (file, args, env) => {
              const r = spawnSync(file, [...args], {
                env,
                encoding: "utf8",
                timeout: 5_000,
                shell: false,
              });
              return { code: r.status, stdout: r.stdout ?? "" };
            },
            process.platform,
            process.getuid(),
          )
        : { ok: false, reason: "uid を取得できない" },
    buildDeps: (home) => buildCliDeps(home),
    stderr: (text) => void process.stderr.write(text),
  });
}
