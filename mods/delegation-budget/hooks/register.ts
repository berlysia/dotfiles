import type {
  EngineInterface,
  Register,
  Timer,
  ToolCallInput,
  ToolCallResult,
} from "claude-code";
import {
  COMMAND_MAX_BYTES,
  NOTICE_LIMIT,
  PENDING_LIMIT,
  openFailureNotice,
  bashReason,
  checkStateOf,
  buildOpenStdin,
  classifyAgentResult,
  durationArg,
  isAgentId,
  isBashCandidate,
  isTrackedAgent,
  parseOpenStdoutAll,
  parseTaskNotification,
  pushBounded,
  readCloseReason,
  reminderLine,
  type CloseReason,
  type ToolCheckState,
  type Tracked,
  utf8Length,
} from "./track";

// A delegation must not wait on its own bookkeeping, but 300 ms is shorter
// than a loaded machine needs to start the child (open took 331 ms at load
// 20), which left rows written and never bound. Also passed to the child as
// timeoutMs so a stuck `delegation` is killed, not just abandoned. After a
// timeout the child may still write its row; neither bind nor close is called
// for it, it lapses, and the notice points at `delegation pending`.
const CALL_TIMEOUT_MS = 3000;
const STATE_RETRIES = 3;

const PENDING = { plugin: "delegation-budget", key: "pending" } as const;
const BASH_PENDING = {
  plugin: "delegation-budget",
  key: "bashPending",
} as const;
const NOTICES = { plugin: "delegation-budget", key: "notices" } as const;

// The engine follows `$` only into functions declared at the top level of
// this module, so every helper that uses it lives here and takes `$`.

type Exit = { exitCode: number; stdout: string };
type OpenResult =
  | { kind: "ignored" }
  | { kind: "failed" }
  | { kind: "tracked"; rows: Tracked[] };

const UNKNOWN_CHECK_NOTICE =
  "[delegation] 拒否された呼び出しなら delegation amend <id> --exclude denied で除外する";
const LARGE_COMMAND_DENY =
  "委譲を含む Bash は 256KB 以内にする。依頼の本文はファイルに書いて渡す。";

/** Runs `delegation`, or null on a rejection or a timeout. */
async function runDelegation(
  $: EngineInterface,
  args: readonly string[],
  stdin?: string,
): Promise<Exit | null> {
  let timer: Timer | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = $.clock.after(CALL_TIMEOUT_MS, () => resolve(null));
  });
  try {
    const run = $.process
      .run(["delegation", ...args], { stdin, timeoutMs: CALL_TIMEOUT_MS })
      .then((r) => ({ exitCode: r.exitCode, stdout: r.stdout }));
    // A late rejection after the race is settled must not go unhandled.
    run.catch(() => undefined);
    return await Promise.race([run, timeout]);
  } catch {
    return null;
  } finally {
    timer?.cancel();
  }
}

async function nowOrNull($: EngineInterface): Promise<number | null> {
  try {
    return await $.clock.now();
  } catch {
    return null;
  }
}

async function openDelegation(
  $: EngineInterface,
  e: Parameters<typeof buildOpenStdin>[0],
): Promise<OpenResult> {
  try {
    const sessionId = await $.session.id();
    const out = await runDelegation($, ["open"], buildOpenStdin(e, sessionId));
    if (out === null) return { kind: "failed" };
    // Exit 1 is the CLI saying "not a target"; no warning for it.
    if (out.exitCode === 1) return { kind: "ignored" };
    if (out.exitCode !== 0) return { kind: "failed" };
    const rows = parseOpenStdoutAll(out.stdout);
    return rows === null ? { kind: "failed" } : { kind: "tracked", rows };
  } catch {
    return { kind: "failed" };
  }
}

/** Fire-and-forget safe: runDelegation never rejects. */
async function closeDelegation(
  $: EngineInterface,
  selector: readonly string[],
  reason: CloseReason | undefined,
  durationMs: string | undefined,
  durationBasis?: "notified" | "unknown-result",
): Promise<void> {
  await runDelegation($, [
    "close",
    ...selector,
    ...(reason === undefined ? [] : ["--reason", reason]),
    ...(durationMs === undefined ? [] : ["--duration-ms", durationMs]),
    ...(durationBasis === undefined ? [] : ["--duration-basis", durationBasis]),
  ]);
}

async function discardDelegation(
  $: EngineInterface,
  toolUseId: string,
): Promise<boolean> {
  const out = await runDelegation($, ["discard", "--tool-use-id", toolUseId]);
  return out !== null && out.exitCode === 0;
}

function discardFailureNotice(rows: readonly Tracked[]): string {
  if (rows.length === 0) {
    return "[delegation] pending を削除できなかった。delegation の pending 一覧から対象を確認する";
  }
  return `[delegation] pending を削除できなかった。${rows
    .map((row) => `delegation lapse ${row.id}`)
    .join(" または ")} を実行する`;
}

function withNotices(
  result: ToolCallResult,
  lines: readonly string[],
): ToolCallResult {
  if (lines.length === 0) return result;
  if (result.deny !== undefined) {
    return { ...result, deny: `${result.deny}\n${lines.join("\n")}` };
  }
  return { ...result, context: [...(result.context ?? []), ...lines] };
}

async function closeTrackedRows(
  $: EngineInterface,
  rows: readonly Tracked[],
  reason: CloseReason | undefined,
  durationMs: string | undefined,
  durationBasis?: "notified" | "unknown-result",
): Promise<void> {
  for (const row of rows) {
    await closeDelegation($, [row.id], reason, durationMs, durationBasis);
  }
}

async function completeToolCall(
  $: EngineInterface,
  opened: Promise<OpenResult>,
  toolUseId: string,
  checkState: ToolCheckState,
  isAgent: boolean,
  isBashBackground: boolean,
  result: ToolCallResult,
  startedAt: number | null,
  isMainLoop: boolean,
): Promise<ToolCallResult> {
  const openResult = await opened;
  if (openResult.kind === "ignored") return result;

  if (openResult.kind === "failed") {
    const notices = [openFailureNotice(toolUseId)];
    if (checkState === "not-fired" || checkState === "deny") {
      if (!(await discardDelegation($, toolUseId))) {
        notices.push(discardFailureNotice([]));
      }
    } else if (checkState === "unknown") {
      notices.push(UNKNOWN_CHECK_NOTICE);
    }
    return withNotices(result, notices);
  }

  const rows = openResult.rows;
  if (checkState === "not-fired" || checkState === "deny") {
    if (!(await discardDelegation($, toolUseId))) {
      return withNotices(result, [discardFailureNotice(rows)]);
    }
    return result;
  }

  const unknownNotice = checkState === "unknown" ? [UNKNOWN_CHECK_NOTICE] : [];
  if (isBashBackground) {
    if (isMainLoop && startedAt !== null) {
      await addBashPending($, toolUseId, rows, startedAt);
    }
    return withNotices(result, unknownNotice);
  }

  const launch = isAgent ? classifyAgentResult(result.result) : null;
  if (launch?.kind === "background") {
    const tracked = rows[0];
    if (
      tracked !== undefined &&
      startedAt !== null &&
      (await bindDelegation($, tracked, launch.agentId))
    ) {
      await addPending($, tracked, launch.agentId, startedAt);
    }
    return withNotices(result, unknownNotice);
  }

  const endedAt = await nowOrNull($);
  const durationMs =
    startedAt === null || endedAt === null
      ? undefined
      : durationArg(startedAt, endedAt);
  const reason =
    launch?.kind === "unknown"
      ? result.isError === true
        ? "error"
        : undefined
      : result.deny !== undefined
        ? "aborted"
        : isAgent
          ? "answer"
          : bashReason(result.isError);
  await closeTrackedRows(
    $,
    rows,
    reason,
    durationMs,
    launch?.kind === "unknown" ? "unknown-result" : undefined,
  );
  return withNotices(result, [...rows.map(reminderLine), ...unknownNotice]);
}

async function interruptToolCall(
  $: EngineInterface,
  opened: Promise<OpenResult>,
  toolUseId: string,
  checkState: ToolCheckState,
  startedAt: number | null,
): Promise<void> {
  const openResult = await opened;
  if (openResult.kind === "ignored") return;
  if (openResult.kind === "failed") {
    await addNotice($, openFailureNotice(toolUseId));
    if (checkState === "not-fired" || checkState === "deny") {
      if (!(await discardDelegation($, toolUseId))) {
        await addNotice($, discardFailureNotice([]));
      }
    } else if (checkState === "unknown") {
      await addNotice($, UNKNOWN_CHECK_NOTICE);
    }
    return;
  }
  if (checkState === "not-fired" || checkState === "deny") {
    if (!(await discardDelegation($, toolUseId))) {
      await addNotice($, discardFailureNotice(openResult.rows));
    }
    return;
  }
  const endedAt = await nowOrNull($);
  const durationMs =
    startedAt === null || endedAt === null
      ? undefined
      : durationArg(startedAt, endedAt);
  await closeTrackedRows($, openResult.rows, "error", durationMs);
  for (const row of openResult.rows) await addNotice($, reminderLine(row));
  if (checkState === "unknown") await addNotice($, UNKNOWN_CHECK_NOTICE);
}

async function bindDelegation(
  $: EngineInterface,
  tracked: Tracked,
  agentId: string,
): Promise<boolean> {
  const out = await runDelegation($, [
    "bind",
    tracked.id,
    "--agent-id",
    agentId,
  ]);
  return out !== null && out.exitCode === 0;
}

async function addPending(
  $: EngineInterface,
  tracked: Tracked,
  agentId: string,
  startedAt: number,
): Promise<void> {
  for (let attempt = 0; attempt < STATE_RETRIES; attempt++) {
    const held = await $.state.get(PENDING);
    const entry = { agentId, ...tracked, startedAt };
    const written = await $.state.set(
      PENDING,
      pushBounded(held.value ?? [], entry, PENDING_LIMIT),
      { ifVersion: held.version },
    );
    if (written.isSet) return;
  }
}

/** Takes the entry for `agentId` out of pending, or undefined if absent. */
async function takePending($: EngineInterface, agentId: string) {
  for (let attempt = 0; attempt < STATE_RETRIES; attempt++) {
    const held = await $.state.get(PENDING);
    const list = held.value ?? [];
    const found = list.find((p) => p.agentId === agentId);
    if (found === undefined) return undefined;
    const written = await $.state.set(
      PENDING,
      list.filter((p) => p.agentId !== agentId),
      { ifVersion: held.version },
    );
    if (written.isSet) return found;
  }
  return undefined;
}

async function addBashPending(
  $: EngineInterface,
  toolUseId: string,
  rows: readonly Tracked[],
  startedAt: number,
): Promise<void> {
  for (let attempt = 0; attempt < STATE_RETRIES; attempt++) {
    const held = await $.state.get(BASH_PENDING);
    const entry = {
      toolUseId,
      rows: rows.map((row) => ({ ...row, startedAt })),
    };
    const written = await $.state.set(
      BASH_PENDING,
      pushBounded(
        (held.value ?? []).filter((p) => p.toolUseId !== toolUseId),
        entry,
        PENDING_LIMIT,
      ),
      { ifVersion: held.version },
    );
    if (written.isSet) return;
  }
}

async function takeBashPending($: EngineInterface, toolUseId: string) {
  for (let attempt = 0; attempt < STATE_RETRIES; attempt++) {
    const held = await $.state.get(BASH_PENDING);
    const list = held.value ?? [];
    const found = list.find((p) => p.toolUseId === toolUseId);
    if (found === undefined) return undefined;
    const written = await $.state.set(
      BASH_PENDING,
      list.filter((p) => p.toolUseId !== toolUseId),
      { ifVersion: held.version },
    );
    if (written.isSet) return found;
  }
  return undefined;
}

async function finishBashNotification(
  $: EngineInterface,
  text: string,
): Promise<void> {
  const notification = parseTaskNotification(text);
  if (notification === null) return;
  const receivedAt = await nowOrNull($);
  const entry = await takeBashPending($, notification.toolUseId);
  if (entry === undefined) return;
  for (const row of entry.rows) {
    await closeDelegation(
      $,
      [row.id],
      notification.reason,
      receivedAt === null ? undefined : durationArg(row.startedAt, receivedAt),
      "notified",
    );
  }
  for (const row of entry.rows) await addNotice($, reminderLine(row));
}

async function addNotice($: EngineInterface, line: string): Promise<void> {
  for (let attempt = 0; attempt < STATE_RETRIES; attempt++) {
    const held = await $.state.get(NOTICES);
    const written = await $.state.set(
      NOTICES,
      pushBounded(held.value ?? [], line, NOTICE_LIMIT),
      { ifVersion: held.version },
    );
    if (written.isSet) return;
  }
}

/** Empties notices and returns what was in them; each line is delivered once. */
async function drainNotices($: EngineInterface): Promise<string[]> {
  for (let attempt = 0; attempt < STATE_RETRIES; attempt++) {
    const held = await $.state.get(NOTICES);
    const lines = held.value ?? [];
    if (lines.length === 0) return [];
    const written = await $.state.set(NOTICES, [], {
      ifVersion: held.version,
    });
    if (written.isSet) return [...lines];
  }
  return [];
}

async function finishBackground(
  $: EngineInterface,
  agentId: string,
  rawReason: unknown,
): Promise<void> {
  const entry = await takePending($, agentId);
  if (entry === undefined) return;
  const now = await nowOrNull($);
  // Not awaited: the close must not delay the turn's end.
  void closeDelegation(
    $,
    ["--agent-id", agentId],
    readCloseReason(rawReason),
    now === null ? undefined : durationArg(entry.startedAt, now),
  );
  await addNotice($, reminderLine(entry));
}

export const register: Register = (on) => {
  const inFlightChecks = new Map<string, ToolCheckState>();

  on("tool.check", { tool: ["Agent", "Bash"] }, async ($, e, next) => {
    const toolUseId = e.tool_use_id;
    if (typeof toolUseId !== "string" || !inFlightChecks.has(toolUseId)) {
      return next(e);
    }
    inFlightChecks.set(toolUseId, "unknown");
    try {
      const result = await next(e);
      inFlightChecks.set(toolUseId, checkStateOf(result));
      return result;
    } catch (error) {
      inFlightChecks.set(toolUseId, "unknown");
      throw error;
    }
  });

  on("tool.call", { tool: ["Agent", "Bash"] }, async ($, e, next) => {
    const result = await trackToolCall($, e, next, inFlightChecks);
    // `agentId` is set on a subagent's call and absent on the main loop (the
    // engine's ToolCallInput doc: "`agentId` in a subagent"). Completion lines
    // are for the main loop, so a subagent's call must not take them. Every
    // main-loop Agent/Bash call drains, candidate or not: a subagent's end
    // does not reliably arrive as a task-notification prompt.
    if (e.agentId !== undefined) return result;
    return attachNotices($, result);
  });

  on("turn.complete", async ($, e, next) => {
    const result = await next(e);
    if (e.agentId !== undefined && isAgentId(e.agentId)) {
      try {
        await finishBackground($, e.agentId, e.reason);
      } catch {
        // Bookkeeping only.
      }
    }
    return result;
  });

  on("prompt.submit", async ($, e, next) => {
    let lines: string[] = [];
    if (e.origin.kind === "task-notification") {
      try {
        await finishBashNotification($, e.text);
        lines = await drainNotices($);
      } catch {
        lines = [];
      }
    }
    if (lines.length === 0) return next(e);
    return next({ ...e, context: [...(e.context ?? []), ...lines] });
  });
};

type ToolCallNext = (e: ToolCallInput) => Promise<ToolCallResult>;

/**
 * Hands the queued completion lines to a main-loop call. Fails open: a drain
 * that throws must not cost the tool result. A line leaves state before it is
 * returned, so it is delivered at most once; a line lost on the way stays
 * visible in `delegation pending`.
 */
async function attachNotices(
  $: EngineInterface,
  result: ToolCallResult,
): Promise<ToolCallResult> {
  try {
    return withNotices(result, await drainNotices($));
  } catch {
    return result;
  }
}

/** Opens, runs `next`, then binds or closes. Leaves notices alone. */
async function trackToolCall(
  $: EngineInterface,
  e: ToolCallInput,
  next: ToolCallNext,
  inFlightChecks: Map<string, ToolCheckState>,
): Promise<ToolCallResult> {
  const isAgent = e.tool === "Agent";
  const command = (e as { command?: unknown }).command;
  const isCandidate = isAgent ? isTrackedAgent(e) : isBashCandidate(command);
  if (!isCandidate) return next(e);
  const toolUseId = e.tool_use_id;
  if (typeof toolUseId !== "string") return next(e);

  if (
    !isAgent &&
    typeof command === "string" &&
    utf8Length(command) > COMMAND_MAX_BYTES &&
    isBashCandidate(command)
  ) {
    return { deny: LARGE_COMMAND_DENY };
  }

  inFlightChecks.set(toolUseId, "not-fired");
  const startedAt = await nowOrNull($);
  const opened = openDelegation($, e as never);
  try {
    let result: ToolCallResult;
    try {
      result = await next(e);
    } catch (error) {
      const checkState = inFlightChecks.get(toolUseId) ?? "unknown";
      try {
        await interruptToolCall($, opened, toolUseId, checkState, startedAt);
      } catch (cleanupError) {
        console.error(
          "delegation-budget: interrupted call cleanup failed",
          cleanupError,
        );
      }
      throw error;
    }

    const checkState = inFlightChecks.get(toolUseId) ?? "unknown";
    try {
      return await completeToolCall(
        $,
        opened,
        toolUseId,
        checkState,
        isAgent,
        !isAgent &&
          (e as { run_in_background?: unknown }).run_in_background === true,
        result,
        startedAt,
        e.agentId === undefined,
      );
    } catch (error) {
      console.error("delegation-budget: call bookkeeping failed", error);
      return result;
    }
  } finally {
    inFlightChecks.delete(toolUseId);
  }
}
