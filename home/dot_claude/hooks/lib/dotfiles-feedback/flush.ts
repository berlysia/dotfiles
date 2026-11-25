import { join } from "node:path";
import type { FeedbackDeps } from "./deps.ts";
import { openSpool, type ClaimedItem } from "./spool.ts";
import { openRetry, RetryLockBusyError } from "./retry.ts";
import { openGh, type GhResult } from "./gh.ts";
import { acquireLock } from "./lock.ts";
import { isFeedbackId, parseStoredFeedback } from "./item.ts";
import { renderIssue } from "./issue-body.ts";
import {
  clearLabelsState,
  readLabelsState,
  writeLabelsState,
} from "./labels-state.ts";
import {
  checkItemRoute,
  ghDepsFor,
  ghTarget,
  scopeArea,
  scopeRoot,
  type FeedbackScope,
} from "./target.ts";
import { clearLastFlush, writeLastFlush, type FeedbackError } from "./cache.ts";
import {
  FLUSH_LOCK_FILE,
  FLUSH_LOCK_STALE_MS,
  GH_TIMEOUT_MS,
  ITEM_DEADLINE_MS,
  MAX_FLUSH_ITEMS,
  MAX_FLUSH_REACQUIRES,
} from "./constants.ts";

export type FlushDeps = Pick<
  FeedbackDeps,
  | "root"
  | "home"
  | "uid"
  | "fs"
  | "repo"
  | "runGh"
  | "spawnFlush"
  | "now"
  | "pid"
  | "randomBytes"
  | "isPidAlive"
  | "getPidStartTime"
>;
function retryBusy<T>(error: T): boolean {
  return error instanceof RetryLockBusyError;
}
// busy は 1 周目の flush.lock を取れなかったときだけ。取り直しの周で取れなかったのは done。
export type FlushResult = { kind: "done" } | { kind: "busy" };
export type FlushOptions = {
  maxReacquires?: number;
  scheduled?: boolean;
  /** 親から引き継いだ宛先。無ければ従来の個人用 root をそのまま使う。 */
  scope?: FeedbackScope;
};
export async function flush(
  deps: FlushDeps,
  options: FlushOptions = {},
): Promise<FlushResult> {
  const scope = options.scope;
  // 宛先の領域を開いている間は、state・lock・retry・sent もその領域だけを見る。
  const root = scopeRoot(deps, scope);
  const spool = await openSpool(root, deps, scopeArea(scope));
  const retry = openRetry(root, deps);
  const cache = join(root, "state", "last-flush.json");
  const ghDeps = ghDepsFor(deps, scope);
  const target = ghTarget(deps, scope);
  // label の用意の記録も宛先ごとに分ける（別 repo の記録を使い回さない）。
  const stateDeps = {
    ...deps,
    root,
    repo: target.repo,
    ...(scope?.area.kind === "destination"
      ? { destination: scope.area.destination }
      : {}),
  };
  let lastError: FeedbackError | null = null;
  let delivered = false;
  let lastMessage: string | undefined;
  const attempted = new Set<string>();
  let busy = false;
  async function due(): Promise<string[]> {
    const ids: string[] = [];
    for (const name of (await deps.fs.readdir(join(root, "pending"))).sort()) {
      const id = name.endsWith(".json") ? name.slice(0, -5) : "";
      if (!isFeedbackId(id) || (!options.scheduled && attempted.has(id)))
        continue;
      try {
        if (!options.scheduled || (await retry.isDue(id, deps.now())))
          ids.push(id);
      } catch (error) {
        if (!retryBusy(error)) {
          console.error("dotfiles-feedback: retry lookup failed");
          throw error;
        }
        busy = true;
        lastError = "other";
      }
    }
    return ids;
  }
  async function fail(
    id: string,
    claimed: ClaimedItem | null,
    permanent: boolean,
    reason: string,
  ) {
    if (claimed && !(await spool.stillClaimed(claimed))) return;
    try {
      if (permanent) {
        await spool.moveToFailed(claimed ?? id, reason);
        return;
      }
      const result = await retry.recordFailure(
        id,
        deps.now(),
        options.scheduled === true,
      );
      if (result.exhausted) {
        await spool.moveToFailed(claimed ?? id, "retries-exhausted");
        return;
      }
    } catch (error) {
      if (!retryBusy(error)) {
        console.error("dotfiles-feedback: retry update failed");
        throw error;
      }
      busy = true;
      lastError = "other";
    }
    if (claimed && (await spool.stillClaimed(claimed)))
      await deps.fs.rename(
        join(root, "sending", `${id}.${claimed.nonce}.json`),
        join(root, "pending", `${id}.json`),
      );
  }
  function saveCache() {
    if (lastError)
      writeLastFlush(cache, {
        v: 1,
        at: deps.now().toISOString(),
        error: lastError,
        ...(lastMessage === undefined ? {} : { message: lastMessage }),
      });
    else if (delivered) clearLastFlush(cache);
  }
  for (let round = 0; ; round++) {
    const release = await acquireLock(
      join(root, FLUSH_LOCK_FILE),
      { staleMs: FLUSH_LOCK_STALE_MS },
      deps,
    );
    if (!release) return round === 0 ? { kind: "busy" } : { kind: "done" };
    let stop = false;
    try {
      await spool.reclaimStale(deps.now());
      await spool.sortPending();
      const ids = await due();
      if (!ids.length) {
        saveCache();
        stop = true;
      } else {
        const gh = openGh(ghDeps);
        const checked = await gh.checkDestination();
        // 宛先の確認は記録があっても回ごとに行う。label の用意だけを記録で飛ばす。
        let ready = checked;
        if (checked.ok && !(await readLabelsState(stateDeps))) {
          ready = await gh.ensureLabels();
          if (ready.ok) await writeLabelsState(stateDeps);
        }
        if (!ready.ok) {
          lastError = ready.error;
          lastMessage = ready.message;
          for (const id of ids) await fail(id, null, false, ready.message);
          saveCache();
          stop = true;
        } else {
          for (const id of ids.slice(0, MAX_FLUSH_ITEMS)) {
            const claimed = await spool.claim(id);
            if (!claimed) continue;
            attempted.add(id);
            const deadline = deps.now().getTime() + ITEM_DEADLINE_MS;
            const perItemGh = openGh(ghDeps, () =>
              Math.min(GH_TIMEOUT_MS, deadline - deps.now().getTime()),
            );
            try {
              // 封筒（宛先つき）と裸の v1 の両方を読む。未知の版は保留へ回す。
              const stored = parseStoredFeedback(
                await deps.fs.readFile(
                  join(root, "sending", `${id}.${claimed.nonce}.json`),
                  "utf8",
                ),
              );
              if (stored.kind === "newer") {
                await spool.holdClaimed(claimed);
                continue;
              }
              if (stored.kind === "invalid" || stored.item.id !== id) {
                await fail(
                  id,
                  claimed,
                  true,
                  stored.kind === "invalid" ? stored.reason : "id-mismatch",
                );
                continue;
              }
              // 送る直前に、この 1 件の由来を今のローカル設定で引き直す。
              // cwd では補わない。決められない項目は本文をそのまま保留へ移す。
              const original =
                stored.kind === "envelope" ? stored.destination : null;
              const gate = checkItemRoute({
                item: stored.item,
                destination: original,
                scope,
                home: deps.home,
              });
              if (gate.kind === "hold") {
                if (await spool.stillClaimed(claimed))
                  await spool.holdClaimed(claimed, gate.reason);
                continue;
              }
              const found = await perItemGh.findIssueById(
                id,
                stored.item.createdAt,
                deps.now(),
              );
              let result: GhResult<number>;
              if (!found.ok) result = found;
              else {
                if (!(await spool.stillClaimed(claimed))) continue;
                if (found.value)
                  result = { ok: true, value: found.value.number };
                else {
                  // 認証や API を待つ間に設定が変わっていないか、作成の直前にも引き直す。
                  const recheck = checkItemRoute({
                    item: stored.item,
                    destination: original,
                    scope,
                    home: deps.home,
                  });
                  if (recheck.kind === "hold") {
                    if (await spool.stillClaimed(claimed))
                      await spool.holdClaimed(claimed, recheck.reason);
                    continue;
                  }
                  result = await perItemGh.createIssue(
                    renderIssue(stored.item),
                  );
                  // label が人に外されていても見分けられないので、種類を問わず記録を消す。
                  if (!result.ok) await clearLabelsState(stateDeps);
                }
              }
              if (deps.now().getTime() >= deadline)
                result = {
                  ok: false,
                  error: "network",
                  permanent: false,
                  message: "deadline exceeded",
                };
              if (result.ok) {
                if (await spool.stillClaimed(claimed)) {
                  await spool.markSent(
                    claimed,
                    result.value,
                    scope?.area.kind === "destination"
                      ? scope.area.destination
                      : undefined,
                  );
                  delivered = true;
                  await retry.reset(id);
                }
              } else {
                lastError = result.error;
                lastMessage = result.message;
                await fail(id, claimed, result.permanent, result.message);
              }
            } catch (error) {
              if (!retryBusy(error)) {
                console.error("dotfiles-feedback: item delivery failed");
                throw error;
              }
              busy = true;
              lastError = "other";
              if (await spool.stillClaimed(claimed))
                await deps.fs.rename(
                  join(root, "sending", `${id}.${claimed.nonce}.json`),
                  join(root, "pending", `${id}.json`),
                );
            }
          }
          saveCache();
        }
      }
    } catch (error) {
      if (!retryBusy(error)) {
        console.error("dotfiles-feedback: flush failed");
        throw error;
      }
      busy = true;
      lastError = "other";
      saveCache();
    } finally {
      await release();
    }
    if (stop || busy || !(await due()).length) return { kind: "done" };
    if (round >= (options.maxReacquires ?? MAX_FLUSH_REACQUIRES)) {
      await deps.spawnFlush();
      return { kind: "done" };
    }
  }
}
