/**
 * delegation: ledger of delegated work (who ran it, how it turned out) plus a
 * pre-delegation route. Entry point only dispatches and parses arguments; the
 * file formats live in schema.ts / store.ts.
 */
import {
  agentsDirFrom,
  captureAgent,
  captureAgentFromDefinition,
  captureBashAll,
  readAgentModel,
  type Captured,
} from "./capture.ts";
import {
  NOTE_MAX_BYTES,
  NOTE_MAX_CHARS,
  DEFAULT_SINCE_DAYS,
  PENDING_LIMIT,
  STDIN_MAX_BYTES,
} from "./constants.ts";
import {
  ATTRIBUTIONS,
  buildDelegationRow,
  countOrNull,
  displayModel,
  durationOrNull,
  DURATION_BASES,
  EFFORTS,
  END_REASONS,
  FOUND_BYS,
  HARNESSES,
  isAgentId,
  isDelegationId,
  isOneOf,
  isToolUseId,
  KINDS,
  normalizeModel,
  SIZES,
  VERDICTS,
  type DelegationRow,
  type DelegationInput,
  type LapseRow,
  type Pending,
} from "./schema.ts";
import {
  StoreError,
  appendLedger,
  createPending,
  foldLedger,
  ledgerIds,
  lapsePending,
  listPending,
  newDelegationId,
  openStore,
  readLedger,
  readPending,
  removePendingFile,
  reviewDue,
  reviewPromptLine,
  updatePending,
  withPendingLock,
  lapseStalePendings,
  type Store,
} from "./store.ts";
import {
  forecastDir,
  readForecast,
  type ForecastRead,
} from "./forecast-file.ts";
import { runLaunchWithIo } from "./launch.ts";
import {
  applyLookahead,
  fetchUsage,
  loadWindowMins,
  paceProvider,
} from "./pace.ts";
import { buildRoute, chooseConstrainedRoute, chooseRoute } from "./route.ts";
import { parseSelectionRequest, eligibleCandidates } from "./selection.ts";
import type { RouteInput } from "./route.ts";
import {
  parseRecordRequest,
  parseRouteRequest,
  toCasmRoute,
} from "./casm-bridge.ts";
import { DESTINATIONS } from "./destinations.ts";
import { buildReview } from "./review.ts";
import { foldedAsOf } from "./aggregate.ts";

export type CliIo = {
  env: Record<string, string | undefined>;
  cwd: string;
  stdin: NodeJS.ReadableStream;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
};
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const VALUE_FLAGS = new Set([
    "agent-id",
    "reason",
    "duration-ms",
    "duration-basis",
    "kind",
    "size",
    "verdict",
    "shape-errors",
    "reworks",
    "triage-excluded",
    "note",
    "harness",
    "model",
    "effort",
    "later-defect",
    "attribution",
    "exclude",
    "session",
    "since",
    "brief-file",
    "dir",
    "plan",
    "tool-use-id",
  ]);
  const BOOLEAN_FLAGS = new Set(["manual", "rework", "unexclude", "write"]);
  /** Value flags that refuse a missing, empty or repeated value. */
  const STRICT_FLAGS = new Set(["brief-file", "dir", "plan", "duration-basis"]);

  type Args = {
    positionals: string[];
    flags: Map<string, string | true>;
    excluded: string[];
  };
  type ParsedArgs =
    | { ok: true; args: Args }
    | {
        ok: false;
        flag: string;
        reason: "missing" | "duplicate" | "invalid";
        value?: string;
      };

  const EXCLUDE_NAMES = new Set(["codex", ...Object.keys(DESTINATIONS)]);

  /** Unknown flags are skipped without consuming a value. */
  function parseArgs(
    argv: readonly string[],
    collectExclusions = false,
    rejectDuplicateExcludes = false,
    constrained = false,
  ): ParsedArgs {
    const positionals: string[] = [];
    const flags = new Map<string, string | true>();
    const excluded: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i] ?? "";
      if (!a.startsWith("--")) {
        positionals.push(a);
        continue;
      }
      const eq = a.indexOf("=");
      const name = eq === -1 ? a.slice(2) : a.slice(2, eq);
      // A constrained request cannot silently lose a requirement through the
      // legacy parser's permissive handling of unknown or repeated flags.
      if (constrained && name === "constraints") {
        if (eq !== -1 || flags.has(name))
          return { ok: false, flag: name, reason: "invalid" };
        flags.set(name, true);
        continue;
      }
      if (
        constrained &&
        !["harness", "kind", "size", "session", "exclude"].includes(name)
      )
        return { ok: false, flag: name, reason: "invalid" };
      if (collectExclusions && name === "exclude") {
        let value: string | undefined;
        if (eq !== -1) {
          value = a.slice(eq + 1);
        } else {
          const next = argv[i + 1];
          if (next === undefined || next.startsWith("--")) {
            return { ok: false, flag: name, reason: "missing" };
          }
          i++;
          value = next;
        }
        if (!EXCLUDE_NAMES.has(value)) {
          return { ok: false, flag: name, reason: "invalid", value };
        }
        excluded.push(value);
      } else if (BOOLEAN_FLAGS.has(name)) {
        flags.set(name, true);
      } else if (VALUE_FLAGS.has(name)) {
        const strict =
          constrained ||
          STRICT_FLAGS.has(name) ||
          (rejectDuplicateExcludes &&
            [
              "exclude",
              "verdict",
              "reason",
              "attribution",
              "later-defect",
            ].includes(name));
        if (strict && flags.has(name)) {
          return { ok: false, flag: name, reason: "duplicate" };
        }
        let value: string | undefined;
        if (eq !== -1) value = a.slice(eq + 1);
        else if (
          i + 1 < argv.length &&
          (!(rejectDuplicateExcludes || constrained) ||
            !strict ||
            !argv[i + 1]?.startsWith("--"))
        )
          value = argv[++i] ?? "";
        if (value === undefined || (strict && value === "")) {
          if (strict) return { ok: false, flag: name, reason: "missing" };
          continue;
        }
        flags.set(name, value);
      }
    }
    return { ok: true, args: { positionals, flags, excluded } };
  }

  function flagString(args: Args, name: string): string | undefined {
    const v = args.flags.get(name);
    return typeof v === "string" ? v : undefined;
  }

  function nowFromEnv(env: Record<string, string | undefined>): Date {
    // DELEGATION_NOW exists so tests can pin the clock.
    const pinned = env.DELEGATION_NOW;
    if (pinned !== undefined) {
      const d = new Date(pinned);
      if (!Number.isNaN(d.getTime())) return d;
    }
    return new Date();
  }

  async function readStdinLimited(limit: number): Promise<string | null> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of io.stdin as AsyncIterable<Buffer | string>) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.length;
      if (total > limit) return null;
      chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  function optionalString(v: unknown): string | undefined {
    return typeof v === "string" ? v : undefined;
  }

  async function cmdOpen(now: Date): Promise<number> {
    let text: string | null;
    try {
      text = await readStdinLimited(STDIN_MAX_BYTES);
    } catch (e) {
      return openInputError(e instanceof Error ? e.message : String(e));
    }
    if (text === null) return openInputError("stdin exceeds 2 MB");
    let input: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        return openInputError("expected a JSON object");
      }
      input = parsed as Record<string, unknown>;
    } catch (e) {
      return openInputError(e instanceof Error ? e.message : String(e));
    }
    if (input.v !== 1) return openInputError("unsupported input version");
    const toolUseId = optionalString(input.tool_use_id) ?? "";
    const sessionId = optionalString(input.sessionId) ?? "";
    const runnerInput = input.source !== undefined;
    let captured: Captured[];
    if (runnerInput) {
      if (
        input.source !== "runner" ||
        typeof input.reviewer !== "string" ||
        input.reviewer.match(/^[a-z0-9][a-z0-9-]{0,63}$/)?.[0] !==
          input.reviewer ||
        typeof input.model !== "string" ||
        !isOneOf(EFFORTS, input.effort) ||
        input.effort === "unknown" ||
        !isToolUseId(sessionId)
      ) {
        return openInputError("invalid runner input");
      }
      if (input.runner === "reviewer-casm-run") {
        const harness = input.harness;
        if (
          harness !== "codex-cli" &&
          harness !== "claude-cli" &&
          harness !== "agy-cli"
        ) {
          return openInputError("invalid runner input");
        }
        // claude-cli allows both short aliases and full claude-* IDs; displayModel
        // hashes IDs outside KNOWN_MODELS so unknown strings never leak verbatim.
        if (
          input.model === "unknown" ||
          input.model === "inherit" ||
          normalizeModel(harness, input.model) === "unknown"
        ) {
          return openInputError("invalid runner input");
        }
        captured = [
          {
            harness,
            invocation: ["reviewer-casm-run", `reviewer:${input.reviewer}`],
            model: input.model,
            effort: input.effort,
          },
        ];
      } else {
        return openInputError("invalid runner input");
      }
    } else if (!isToolUseId(toolUseId) || !isToolUseId(sessionId)) {
      return openInputError("invalid tool_use_id or sessionId");
    } else if (input.tool === "Agent") {
      const subagentType = optionalString(input.subagent_type);
      const model = optionalString(input.model);
      const effort = optionalString(input.effort);
      if (model === undefined && subagentType !== "codex:codex-rescue") {
        // No model on the call: the agent definition decides. Anything short of a
        // readable, accepted model exits 1 before the store opens, and silently,
        // since this is the expected answer for built-in agents.
        const dir = agentsDirFrom(io.env);
        const fromDef = dir === null ? null : readAgentModel(dir, subagentType);
        if (fromDef === null || subagentType === undefined) return 1;
        captured = [captureAgentFromDefinition(subagentType, fromDef, effort)];
      } else {
        captured = [
          captureAgent({
            ...(subagentType !== undefined ? { subagentType } : {}),
            ...(model !== undefined ? { model } : {}),
            ...(effort !== undefined ? { effort } : {}),
          }),
        ];
      }
    } else if (input.tool === "Bash" && typeof input.command === "string") {
      captured = captureBashAll(input.command);
    } else {
      return openInputError("invalid tool or command shape");
    }
    if (captured.length === 0) return 1;
    if (captured.length > 16) return openInputError("more than 16 launches");

    let store: Store | undefined;
    const created: string[] = [];
    let activeId: string | undefined;
    try {
      store = openStore(io.env);
      const existing = listPending(store)
        .filter((pending) => !runnerInput && pending.toolUseId === toolUseId)
        .sort(
          (a, b) =>
            (a.launchIndex ?? 0) - (b.launchIndex ?? 0) ||
            a.id.localeCompare(b.id),
        );
      if (existing.length > 0) {
        for (const pending of existing) printOpen(pending);
        return 0;
      }

      const targetPendingCount = PENDING_LIMIT - captured.length;
      let pendings = listPending(store);
      if (pendings.length > targetPendingCount) {
        const oldestFirst = [...pendings].sort(
          (a, b) =>
            Date.parse(a.openedAt) - Date.parse(b.openedAt) ||
            a.id.localeCompare(b.id),
        );
        for (const pending of oldestFirst) {
          if (pendings.length <= targetPendingCount) break;
          try {
            if (lapsePending(store, pending.id, now, "capacity")) {
              pendings = pendings.filter((item) => item.id !== pending.id);
            }
          } catch (e) {
            if (!(e instanceof StoreError && e.code === "busy")) throw e;
          }
        }
        if (listPending(store).length > targetPendingCount) {
          return openInputError("could not free pending capacity");
        }
      }

      const taken = ledgerIds(readLedger(store).rows);
      for (let launchIndex = 0; launchIndex < captured.length; launchIndex++) {
        const launch = captured[launchIndex];
        if (launch === undefined) continue;
        for (;;) {
          const id = newDelegationId(store, taken);
          taken.add(id);
          activeId = id;
          const pending: Pending = {
            v: 1,
            id,
            openedAt: now.toISOString(),
            sessionId,
            toolUseId: runnerInput ? `runner-${id}` : toolUseId,
            harness: launch.harness,
            invocation: launch.invocation,
            model: launch.model,
            effort: launch.effort,
            agentId: null,
            closedAt: null,
            endReason: null,
            durationMs: null,
            launchIndex,
          };
          if (!createPending(store, pending)) {
            activeId = undefined;
            continue;
          }
          created.push(id);
          activeId = undefined;
          break;
        }
      }
      for (const id of created) {
        const pending = readPending(store, id);
        if (pending !== null) printOpen(pending);
      }
      return 0;
    } catch (e) {
      const rollbackStore = store;
      if (rollbackStore !== undefined) {
        const rollback =
          activeId === undefined ? created : [...created, activeId];
        for (const id of rollback) {
          try {
            withPendingLock(rollbackStore, id, () => {
              const pending = readPending(rollbackStore, id);
              if (pending === null) {
                removePendingFile(rollbackStore, id);
              } else if (
                pending.toolUseId ===
                  (runnerInput ? `runner-${id}` : toolUseId) &&
                pending.closedAt === null &&
                pending.agentId === null
              ) {
                removePendingFile(rollbackStore, id);
              }
            });
          } catch (cleanupError) {
            io.stderr.write(
              `delegation open: rollback failed for ${id}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}\n`,
            );
          }
        }
      }
      return openInputError(e instanceof Error ? e.message : String(e));
    }
  }

  function openInputError(message: string): number {
    io.stderr.write(`delegation open: ${message}\n`);
    return 2;
  }

  function printOpen(p: Pending): void {
    io.stdout.write(
      `${p.id} ${p.harness} ${displayModel(p.model)} ${p.effort}\n`,
    );
  }

  function cmdBind(args: Args): number {
    const id = args.positionals[0];
    const agentId = flagString(args, "agent-id");
    if (!isDelegationId(id) || !isAgentId(agentId)) return 1;
    const store = openStore(io.env);
    const result = updatePending(store, id, (p) =>
      p.agentId !== null ? null : { ...p, agentId },
    );
    return result === null ? 1 : 0;
  }

  function parseDurationFlag(v: string | undefined): number | null {
    return v !== undefined && /^\d+$/.test(v)
      ? durationOrNull(Number(v))
      : null;
  }

  function cmdClose(args: Args, now: Date): number {
    const durationBasis = flagString(args, "duration-basis");
    if (
      durationBasis !== undefined &&
      !isOneOf(DURATION_BASES, durationBasis)
    ) {
      invalidChoice("duration-basis", DURATION_BASES);
      return 2;
    }
    const ref = args.positionals[0];
    const agentFlag = flagString(args, "agent-id");
    const store = openStore(io.env);
    let target: string;
    if (ref !== undefined) {
      if (!isDelegationId(ref)) return 1;
      target = ref;
    } else if (agentFlag !== undefined) {
      if (!isAgentId(agentFlag)) return 1;
      const matches = listPending(store).filter((p) => p.agentId === agentFlag);
      if (matches.length === 0) return 0;
      if (matches.length > 1) return 1;
      target = matches[0]?.id ?? "";
    } else {
      return 1;
    }
    const reasonFlag = flagString(args, "reason");
    const endReason = isOneOf(END_REASONS, reasonFlag) ? reasonFlag : null;
    const durationMs = parseDurationFlag(flagString(args, "duration-ms"));
    updatePending(store, target, (p) =>
      p.closedAt !== null
        ? null
        : {
            ...p,
            closedAt: now.toISOString(),
            endReason,
            durationMs,
            ...(durationBasis === undefined ? {} : { durationBasis }),
          },
    );
    return 0;
  }

  function countFlag(args: Args, name: string): number | undefined | "bad" {
    const v = flagString(args, name);
    if (v === undefined) return undefined;
    const n = /^\d+$/.test(v) ? countOrNull(Number(v)) : null;
    return n === null ? "bad" : n;
  }

  type Judgement = Pick<
    DelegationInput,
    | "kind"
    | "size"
    | "verdict"
    | "shapeErrors"
    | "reworks"
    | "triageExcluded"
    | "note"
  >;

  function invalidChoice(flag: string, values: readonly string[]): void {
    io.stderr.write(
      `delegation: --${flag} must be one of: ${values.join(", ")}\n`,
    );
  }

  function readJudgement(args: Args): Judgement | null {
    const kind = flagString(args, "kind");
    const size = flagString(args, "size");
    const verdict = flagString(args, "verdict");
    if (!isOneOf(KINDS, kind)) {
      invalidChoice("kind", KINDS);
      return null;
    }
    if (!isOneOf(SIZES, size)) {
      invalidChoice("size", SIZES);
      return null;
    }
    if (!isOneOf(VERDICTS, verdict)) {
      invalidChoice("verdict", VERDICTS);
      return null;
    }
    const out: Judgement = { kind, size, verdict };
    for (const [flag, key] of [
      ["shape-errors", "shapeErrors"],
      ["reworks", "reworks"],
      ["triage-excluded", "triageExcluded"],
    ] as const) {
      const n = countFlag(args, flag);
      if (n === "bad") {
        io.stderr.write(
          `delegation: --${flag} must be a non-negative integer\n`,
        );
        return null;
      }
      if (n !== undefined) out[key] = n;
    }
    const note = flagString(args, "note");
    if (note !== undefined) out.note = note;
    return out;
  }

  function printReviewPrompt(store: Store, now: Date): void {
    const line = reviewPromptLine(reviewDue(readLedger(store).rows, now));
    if (line !== null) io.stdout.write(`${line}\n`);
  }

  function printReworksNotice(id: string, j: Judgement): void {
    if (j.reworks === undefined) {
      io.stderr.write(
        `reworks 未記入: 手直しを頼んだ回数を delegation amend ${id} --rework で足せる\n`,
      );
    }
  }

  function strictHarness(h: string) {
    return isOneOf(HARNESSES, h) ? h : "other";
  }
  function strictEffort(e: string) {
    return isOneOf(EFFORTS, e) ? e : "unknown";
  }
  function strictEndReason(r: string | null) {
    return isOneOf(END_REASONS, r) ? r : null;
  }

  function rowFromPending(p: Pending, j: Judgement): DelegationRow {
    return buildDelegationRow({
      id: p.id,
      at: p.openedAt,
      harness: p.harness,
      invocation: p.invocation,
      model: p.model,
      effort: p.effort,
      sessionId: p.sessionId,
      manual: false,
      durationMs: p.durationMs,
      ...(p.durationBasis === undefined
        ? {}
        : { durationBasis: p.durationBasis }),
      endReason: p.endReason,
      ...j,
    });
  }

  function rowFromLapse(l: LapseRow, j: Judgement): DelegationRow {
    return buildDelegationRow({
      id: l.id,
      at: l.openedAt ?? l.at,
      harness: strictHarness(l.harness),
      invocation: l.invocation,
      model: l.model,
      effort: strictEffort(l.effort),
      sessionId: l.sessionId,
      manual: false,
      durationMs: l.durationMs,
      ...(l.durationBasis === undefined
        ? {}
        : { durationBasis: l.durationBasis }),
      endReason: strictEndReason(l.endReason),
      ...j,
    });
  }

  function cmdRecordManual(args: Args, now: Date): number {
    const j = readJudgement(args);
    const harness = flagString(args, "harness");
    const effort = flagString(args, "effort") ?? "unknown";
    if (j === null) return 1;
    if (!isOneOf(HARNESSES, harness)) {
      invalidChoice("harness", HARNESSES);
      return 1;
    }
    if (!isOneOf(EFFORTS, effort)) {
      invalidChoice("effort", EFFORTS);
      return 1;
    }
    const store = openStore(io.env);
    const id = newDelegationId(store, ledgerIds(readLedger(store).rows));
    appendLedger(
      store,
      buildDelegationRow({
        id,
        at: now.toISOString(),
        harness,
        invocation: ["manual"],
        model: flagString(args, "model") ?? "unknown",
        effort,
        sessionId: null,
        manual: true,
        durationMs: null,
        endReason: null,
        ...j,
      }),
    );
    io.stdout.write(`recorded ${id}\n`);
    printReworksNotice(id, j);
    printReviewPrompt(store, now);
    return 0;
  }

  function cmdRecord(args: Args, now: Date): number {
    if (args.flags.has("manual")) return cmdRecordManual(args, now);
    const id = args.positionals[0];
    if (!isDelegationId(id)) return 1;
    const j = readJudgement(args);
    if (j === null) return 1;
    const store = openStore(io.env);
    const folded = foldLedger(readLedger(store).rows);

    const recorded = folded.delegations.find((d) => d.id === id);
    if (recorded !== undefined) {
      // A crash after the append can leave the pending behind; clear it.
      withPendingLock(store, id, () => removePendingFile(store, id));
      io.stdout.write(`already-recorded ${id} ${recorded.verdict}\n`);
      return 0;
    }
    const wrote = withPendingLock(store, id, () => {
      const p = readPending(store, id);
      if (p === null) return false;
      appendLedger(store, rowFromPending(p, j));
      removePendingFile(store, id);
      return true;
    });
    if (!wrote) {
      const lapse = folded.lapses.find((l) => l.id === id);
      if (lapse === undefined) return 1;
      appendLedger(store, rowFromLapse(lapse, j));
    }
    io.stdout.write(`recorded ${id}\n`);
    printReworksNotice(id, j);
    printReviewPrompt(store, now);
    return 0;
  }

  function cmdAmend(args: Args): number {
    const id = args.positionals[0];
    if (!isDelegationId(id)) return 1;
    const defect = flagString(args, "later-defect");
    const verdict = flagString(args, "verdict");
    const reason = flagString(args, "reason");
    const attribution = flagString(args, "attribution");
    if (
      (reason !== undefined) !== (verdict !== undefined) ||
      (attribution !== undefined && defect === undefined)
    )
      return 1;
    if (
      verdict !== undefined &&
      (!isOneOf(VERDICTS, verdict) ||
        reason === undefined ||
        reason.trim() === "" ||
        [...reason].length > NOTE_MAX_CHARS ||
        Buffer.byteLength(reason, "utf8") > NOTE_MAX_BYTES)
    )
      return 1;
    if (attribution !== undefined && !isOneOf(ATTRIBUTIONS, attribution))
      return 1;
    const rework = args.flags.has("rework");
    const exclude = flagString(args, "exclude");
    const unexclude = args.flags.has("unexclude");
    const actionCount =
      Number(verdict !== undefined) +
      Number(defect !== undefined) +
      Number(rework) +
      Number(exclude !== undefined) +
      Number(unexclude);
    if (actionCount !== 1) return 1;
    if (defect !== undefined && !isOneOf(FOUND_BYS, defect)) return 1;
    if (
      exclude !== undefined &&
      (!/^[a-z0-9-]{1,32}$/.test(exclude) || exclude.trimEnd() !== exclude)
    ) {
      return 1;
    }
    const store = openStore(io.env);
    return withPendingLock(store, id, () => {
      const now = nowFromEnv(io.env);
      const rows = readLedger(store).rows;
      const folded = foldedAsOf(foldLedger(rows), now.getTime());
      const hasDelegation = rows.some(
        (row) => row.type === "delegation" && row.id === id,
      );
      const hasLapse = rows.some(
        (row) => row.type === "lapse" && row.id === id,
      );
      const isExcluded = folded.exclusions.some(
        (exclusion) => exclusion.id === id,
      );

      if (
        verdict !== undefined &&
        isOneOf(VERDICTS, verdict) &&
        reason !== undefined
      ) {
        const current = folded.delegations.find((d) => d.id === id);
        if (!hasDelegation) return 1;
        // Excluded records are absent from the normal fold; inspect without exclusion.
        const effective =
          current ??
          foldedAsOf(
            foldLedger(
              rows.filter(
                (r) =>
                  !(
                    r.type === "amend" &&
                    (r.excluded !== undefined || r.unexcluded === true)
                  ),
              ),
            ),
            now.getTime(),
          ).delegations.find((d) => d.id === id);
        if (effective?.verdict !== verdict)
          appendLedger(store, {
            v: 1,
            type: "amend",
            id,
            at: now.toISOString(),
            verdictCorrection: { verdict, reason },
          });
        io.stdout.write(`amended ${id}\n`);
        return 0;
      }
      if (unexclude) {
        if (!isExcluded) {
          io.stdout.write(`not-excluded ${id}\n`);
          return 0;
        }
        appendLedger(store, {
          v: 1,
          type: "amend",
          id,
          at: now.toISOString(),
          unexcluded: true,
        });
        io.stdout.write(`amended ${id}\n`);
        return 0;
      }
      if (exclude !== undefined) {
        if (!hasDelegation && !hasLapse) return 1;
        if (isExcluded) {
          io.stdout.write(`already-excluded ${id}\n`);
          return 0;
        }
        appendLedger(store, {
          v: 1,
          type: "amend",
          id,
          at: now.toISOString(),
          excluded: { reason: exclude },
        });
        io.stdout.write(`amended ${id}\n`);
        return 0;
      }
      if (!hasDelegation) return 1;
      appendLedger(
        store,
        defect !== undefined
          ? {
              v: 1,
              type: "amend",
              id,
              at: now.toISOString(),
              laterDefect: {
                foundBy: defect as "main",
                attribution: isOneOf(ATTRIBUTIONS, attribution)
                  ? attribution
                  : "unknown",
              },
            }
          : { v: 1, type: "amend", id, at: now.toISOString(), reworks: 1 },
      );
      io.stdout.write(`amended ${id}\n`);
      return 0;
    });
  }

  function cmdLapse(args: Args, now: Date): number {
    const id = args.positionals[0];
    if (!isDelegationId(id)) return 1;
    return lapsePending(openStore(io.env), id, now, "manual") ? 0 : 1;
  }

  function cmdDiscard(args: Args): number {
    const toolUseId = flagString(args, "tool-use-id");
    if (!isToolUseId(toolUseId)) return 1;
    const store = openStore(io.env);
    let removed = false;
    for (const pending of listPending(store)) {
      if (pending.toolUseId !== toolUseId) continue;
      const didRemove = withPendingLock(store, pending.id, () => {
        const current = readPending(store, pending.id);
        if (
          current === null ||
          current.toolUseId !== toolUseId ||
          current.closedAt !== null ||
          current.agentId !== null
        ) {
          return false;
        }
        removePendingFile(store, pending.id);
        return true;
      });
      removed ||= didRemove;
    }
    return removed ? 0 : 1;
  }

  /** Everything route reads besides the request: ledger, pendings, usage windows. */
  async function routeContext(
    now: Date,
    session: string | undefined,
  ): Promise<
    Omit<RouteInput, "harness" | "kind" | "size" | "now" | "excluded">
  > {
    const store = openStore(io.env);
    lapseStalePendings(store, now);
    const ledger = readLedger(store);
    const pendings = listPending(store);
    const usage = fetchUsage(io.env);
    const mins = await loadWindowMins();
    const claudeWeek = usage.claude?.weekly ?? null;
    const resetsAtMs =
      claudeWeek?.resetsAt == null
        ? Number.NaN
        : Date.parse(claudeWeek.resetsAt);
    // readForecast does not throw; the guard keeps an unexpected failure from
    // reaching the top-level catch, which would print the message.
    let forecast: ForecastRead;
    try {
      forecast = readForecast(
        forecastDir(io.env),
        now,
        Number.isFinite(resetsAtMs) ? resetsAtMs : null,
      );
    } catch {
      forecast = { ok: false, reason: "no-dir" };
    }
    const claudePace = paceProvider(usage.claude, now, mins);
    const applied = applyLookahead(claudePace, claudeWeek, forecast, now, mins);
    return {
      folded: foldLedger(ledger.rows),
      paces: {
        claude: applied.pace,
        codex: paceProvider(usage.codex, now, mins),
      },
      claudeAheadBy: applied.aheadBy,
      lookahead: applied.lookahead,
      pendingTotal: pendings.length,
      pendingSession:
        session === undefined
          ? null
          : pendings.filter((p) => p.sessionId === session).length,
      skipped: ledger.skipped,
      ledgerLarge: ledger.large,
      due: reviewDue(ledger.rows, now),
      windowMinsMissing: mins === null,
      usageMissing: usage.claude === null && usage.codex === null,
    };
  }

  async function cmdRoute(args: Args, now: Date): Promise<number> {
    const constrained = args.flags.has("constraints");
    if (
      constrained &&
      (!args.flags.has("harness") || args.positionals.length > 0)
    ) {
      io.stderr.write(
        "delegation: constrained route requires an explicit harness and named flags only\n",
      );
      return 2;
    }
    const kind = flagString(args, "kind");
    const size = flagString(args, "size");
    const harness =
      flagString(args, "harness") ??
      (io.env.CODEX_THREAD_ID ? "codex" : "claude");
    if (harness !== "claude" && harness !== "codex") {
      io.stderr.write("delegation: --harness must be claude or codex\n");
      return 1;
    }
    const session =
      flagString(args, "session") ??
      (harness === "codex"
        ? io.env.CODEX_THREAD_ID
        : io.env.CLAUDE_CODE_SESSION_ID);
    if (!isOneOf(KINDS, kind)) {
      invalidChoice("kind", KINDS);
      return 1;
    }
    if (!isOneOf(SIZES, size)) {
      invalidChoice("size", SIZES);
      return 1;
    }
    if (session !== undefined && !isToolUseId(session)) return 1;
    const excluded = new Set(args.excluded);
    const input = async (): Promise<RouteInput> => ({
      harness,
      kind,
      size,
      now,
      excluded,
      ...(await routeContext(now, session)),
    });
    if (constrained) {
      const text = await readStdinLimited(64 * 1024);
      const request = text === null ? null : parseSelectionRequest(text);
      if (!request || (kind === "review" && request.operation !== "read")) {
        io.stderr.write("delegation: invalid route constraints\n");
        return 2;
      }
      // No eligible destination means no need to probe usage or touch the ledger.
      const result =
        eligibleCandidates(request, harness, kind, excluded).length === 0
          ? { v: 1, status: "no-candidate" }
          : chooseConstrainedRoute(await input(), request);
      io.stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    }
    const lines = buildRoute(await input());
    io.stdout.write(`${lines.join("\n")}\n`);
    return 0;
  }

  /** casm's router: one JSON line in, one out (casm project stage 2). */
  async function cmdCasmRoute(now: Date): Promise<number> {
    const text = await readStdinLimited(64 * 1024);
    const request = text === null ? "stdin too large" : parseRouteRequest(text);
    if (typeof request === "string") {
      io.stderr.write(`delegation: casm-route: ${request}\n`);
      return 2;
    }
    const context = await routeContext(now, undefined);
    // Without usage windows the pick would be a guess; casm falls back to its default agent.
    if (context.usageMissing) {
      io.stderr.write("delegation: casm-route: ai-usage could not be read\n");
      return 1;
    }
    const choice = chooseRoute({
      harness: "claude",
      kind: request.kind,
      size: request.size,
      now,
      excluded: new Set(),
      ...context,
    });
    io.stdout.write(`${JSON.stringify(toCasmRoute(choice, request.agents))}\n`);
    return 0;
  }

  /** casm's recorder: a closed thread's verdict, recorded like `record --manual`. */
  async function cmdCasmRecord(now: Date): Promise<number> {
    const text = await readStdinLimited(64 * 1024);
    const request =
      text === null ? "stdin too large" : parseRecordRequest(text);
    if (typeof request === "string") {
      io.stderr.write(`delegation: casm-record: ${request}\n`);
      return 2;
    }
    if (
      request.harness === null ||
      request.kind === null ||
      request.size === null
    ) {
      io.stdout.write("skipped\n");
      return 0;
    }
    const store = openStore(io.env);
    const id = newDelegationId(store, ledgerIds(readLedger(store).rows));
    appendLedger(
      store,
      buildDelegationRow({
        id,
        at: now.toISOString(),
        harness: request.harness,
        invocation: ["manual", "casm-record"],
        model: request.model,
        effort: request.effort,
        sessionId: null,
        manual: true,
        durationMs: null,
        endReason: null,
        kind: request.kind,
        size: request.size,
        verdict: request.verdict,
      }),
    );
    io.stdout.write(`recorded ${id}\n`);
    return 0;
  }

  function cmdReview(args: Args, now: Date): number {
    const sinceFlag = flagString(args, "since");
    let sinceDays = DEFAULT_SINCE_DAYS;
    if (sinceFlag !== undefined) {
      if (!/^\d{1,4}$/.test(sinceFlag) || Number(sinceFlag) === 0) return 1;
      sinceDays = Number(sinceFlag);
    }
    const store = openStore(io.env);
    lapseStalePendings(store, now);
    const ledger = readLedger(store);
    const lines = buildReview({
      now,
      sinceDays,
      folded: foldLedger(ledger.rows),
      skipped: ledger.skipped,
      ledgerLarge: ledger.large,
    });
    io.stdout.write(`${lines.join("\n")}\n`);
    appendLedger(store, { v: 1, type: "review", at: now.toISOString() });
    return 0;
  }

  const PENDING_SESSION_RE = /^[0-9a-f][0-9a-f-]{0,35}$/i;
  const PENDING_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
  const PENDING_WORD_RE = /^[A-Za-z0-9._:/-]{1,64}$/;

  /**
   * Lists pendings, one line each, so a `[delegation] d-...` notice can be
   * traced back to the call that opened it. Read-only: no lapse, no writes.
   * Pending files hold words taken from a Bash command line, so every field
   * is checked and a failing one prints `?`; nothing can add a line or a
   * word to the output.
   */
  function cmdPending(rest: readonly string[]): number {
    let prefix: string | undefined;
    let seen = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i] ?? "";
      let value: string | undefined;
      if (a === "--session") {
        value = rest[++i];
      } else if (a.startsWith("--session=")) {
        value = a.slice("--session=".length);
      } else {
        io.stderr.write(`delegation: pending: unexpected argument\n`);
        return 2;
      }
      if (seen) {
        io.stderr.write("delegation: --session: duplicate\n");
        return 2;
      }
      seen = true;
      if (value === undefined || !PENDING_SESSION_RE.test(value)) {
        io.stderr.write(
          "delegation: --session: expected a hex prefix of a session id\n",
        );
        return 2;
      }
      prefix = value.toLowerCase();
    }
    const store = openStore(io.env);
    const word = (value: unknown, ok: (v: string) => boolean): string =>
      typeof value === "string" && ok(value) ? value : "?";
    const rows = listPending(store)
      .filter(
        (p) =>
          prefix === undefined ||
          (typeof p.sessionId === "string" &&
            p.sessionId.toLowerCase().startsWith(prefix)),
      )
      .map((p) => {
        const openedAt = word(p.openedAt, (v) => PENDING_TIME_RE.test(v));
        const state =
          typeof p.closedAt === "string"
            ? "closed"
            : typeof p.agentId === "string"
              ? "bound"
              : "open";
        const invocation =
          Array.isArray(p.invocation) &&
          p.invocation.every(
            (w) => typeof w === "string" && PENDING_WORD_RE.test(w),
          )
            ? p.invocation.length === 0
              ? "-"
              : p.invocation.join(",")
            : "?";
        const toolUseId = word(p.toolUseId, isToolUseId);
        const session = word(p.sessionId, isToolUseId).slice(0, 8);
        return {
          openedAt,
          id: p.id,
          line: `${p.id} ${openedAt} ${state} ${invocation} ${toolUseId} ${session}`,
        };
      })
      .sort((a, b) =>
        a.openedAt === b.openedAt
          ? a.id.localeCompare(b.id)
          : a.openedAt.localeCompare(b.openedAt),
      );
    if (rows.length > 0) {
      io.stdout.write(`${rows.map((r) => r.line).join("\n")}\n`);
    }
    return 0;
  }

  const USAGE = `Usage: delegation <command> [args]

Commands:
  route --kind <k> --size <S|M|L> [--session <id>] [--harness <claude|codex>]   where to delegate
  route --constraints --harness <claude|codex> --kind <k> --size <S|M|L>   stdin {v:1,operation,candidates} -> selected | wait | no-candidate
  open                         stdin JSON (v:1) -> "<id> <harness> <model> <effort>"
  bind <id> --agent-id <a>
  close (<id> | --agent-id <a>) --reason <r> --duration-ms <n> [--duration-basis <notified|unknown-result>]
  discard --tool-use-id <t>
  record <id> --kind --size --verdict [--shape-errors N] [--reworks N]
         [--triage-excluded N] [--note T]
  record --manual --harness <h> [--model m] [--effort e] --kind --size --verdict
  casm-route                   stdin {v:1,kind,size,agents} -> {v:1,agent,model,effort} | {v:1,wait,until} (casm's router)
  casm-record                  stdin {v:1,agent,model,effort,kind,size,verdict} -> ledger row (casm's recorder)
  amend <id> (--verdict <verdict> --reason <text> | --later-defect <foundBy> [--attribution <delegate|main|unknown>] | --rework | --exclude <reason> | --unexclude)
  lapse <id>
  launch --model <m> [--effort <e>] --brief-file <abs> [--agent <codex|claude|agy>] [--dir <abs>] [--write | --in-place] [--board <none|write|rw>] [--out <abs>] [--timeout <sec>] [--stall-sec <sec>] [--session <id>]
         run a codex, claude, or agy worker via casm with monitor and ledger tracking (--effort is required except for agy, where it is optional)
  review [--since <days>]
  pending [--session <id prefix>]   list pendings: <id> <openedAt> <open|bound|closed> <invocation> <toolUseId> <session8>

kind: research impl mechanical review triage draft
size: S M L   verdict: adopted patched redone discarded
`;

  /**
   * True when -h/--help sits where parseArgs would not consume it as a value:
   * `--since --help` takes `--help` as the value, `--since=3 --help` does not.
   */
  function wantsHelp(argv: readonly string[]): boolean {
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i] ?? "";
      if (a === "-h" || a === "--help") return true;
      if (!a.startsWith("--") || a.includes("=")) continue;
      const name = a.slice(2);
      if (!BOOLEAN_FLAGS.has(name) && VALUE_FLAGS.has(name)) i++;
    }
    return false;
  }

  async function dispatch(argv: readonly string[]): Promise<number> {
    const [cmd, ...rest] = argv;
    const constrained =
      cmd === "route" &&
      rest.some((a) => a === "--constraints" || a.startsWith("--constraints="));
    if (!constrained && wantsHelp(rest)) {
      io.stdout.write(USAGE);
      return 0;
    }
    if (cmd === "launch") {
      return runLaunchWithIo(rest, {
        env: io.env,
        cwd: io.cwd,
        stdout: io.stdout,
        stderr: io.stderr,
      });
    }
    if (cmd === "casm-route" || cmd === "casm-record") {
      if (rest.length > 0) {
        io.stderr.write(`delegation: ${cmd} takes no arguments\n`);
        return 2;
      }
      const at = nowFromEnv(io.env);
      return cmd === "casm-route" ? cmdCasmRoute(at) : cmdCasmRecord(at);
    }
    const parsed = parseArgs(
      rest,
      cmd === "route",
      cmd === "amend",
      constrained,
    );
    if (!parsed.ok) {
      if (constrained) {
        io.stderr.write("delegation: invalid constrained route arguments\n");
        return 2;
      }
      const detail =
        parsed.reason === "invalid"
          ? `unsupported value: ${JSON.stringify(parsed.value)}`
          : parsed.reason === "missing"
            ? "value is missing"
            : "duplicate (given more than once)";
      io.stderr.write(`delegation: --${parsed.flag}: ${detail}\n`);
      // route's --exclude names providers and reports a usage error with 2;
      // amend's --exclude is a ledger action and fails with 1 like its other flags.
      if (cmd === "close" && parsed.flag === "duration-basis") return 2;
      return parsed.flag === "exclude" && cmd === "route" ? 2 : 1;
    }
    const args = parsed.args;
    const now = nowFromEnv(io.env);
    switch (cmd) {
      case "route":
        return cmdRoute(args, now);
      case "review":
        return cmdReview(args, now);
      case "pending":
        return cmdPending(rest);
      case "open":
        return cmdOpen(now);
      case "bind":
        return cmdBind(args);
      case "close":
        return cmdClose(args, now);
      case "record":
        return cmdRecord(args, now);
      case "amend": {
        const result = cmdAmend(args);
        if (result !== 0)
          io.stderr.write(
            "delegation: amend requires exactly one action; use --verdict <adopted|patched|redone|discarded> --reason <text> or --later-defect <foundBy> [--attribution <delegate|main|unknown>] (see --help)\n",
          );
        return result;
      }
      case "lapse":
        return cmdLapse(args, now);
      case "discard":
        return cmdDiscard(args);
      case undefined:
      case "-h":
      case "--help":
      case "help":
        io.stdout.write(USAGE);
        return cmd === undefined ? 2 : 0;
      default:
        io.stderr.write(`delegation: unknown command: ${cmd}\n`);
        return 2;
    }
  }

  try {
    return await dispatch(argv);
  } catch (e) {
    if (e instanceof StoreError) {
      io.stderr.write(
        e.code === "busy" ? "busy\n" : `delegation: ${e.message}\n`,
      );
    } else {
      io.stderr.write(`delegation: ${(e as Error).message}\n`);
    }
    return 1;
  }
}
