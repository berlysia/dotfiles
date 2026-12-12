/** Claude parent evidence is read only from the OS user's native store. */
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import {
  computeDesignHash,
  computeDocumentHash,
  computeReviewHash,
  countReviewerOutputsRounds,
} from "./document-hash.ts";
import {
  buildApprovalQuestions,
  deepEqualIgnoringKeyOrder,
  describeApprovalWorkflow,
  evaluateEvidence,
  evidenceSummary,
  extractDocumentTitle,
  isAnswerValue,
  matchApprovalAnswer,
  matchDelegationAnswer,
  type ApprovalRecord,
  WORKFLOW_DOC_NAME,
} from "./workflow-approval.ts";
import {
  classifyPlan,
  resolveDelegationOffer,
  resolveSpecContext,
} from "./workflow-gate.ts";
import type { HandoffRequest } from "./workflow-handoff.ts";
import {
  STRICT_APPROVAL_STATUS,
  STRICT_PLAN_STATUS,
  STRICT_REVIEW_STATUS,
} from "./workflow-marker.ts";
import { getWorkflowDocumentType } from "./workflow-paths.ts";
import {
  bareSlug,
  planRoundReviewers,
  reviewersForDocumentType,
} from "./workflow-review-core.ts";
import { parseLedgerLine, parseMetadata } from "./workflow-review-meta.ts";
import { parseEvidenceLine } from "./test-evidence.ts";

type Obj = Record<string, unknown>;
type Request = Omit<HandoffRequest, "sourceProof">;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_LINE = 2 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const SESSION =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const obj = (v: unknown): Obj | null =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const time = (v: unknown): number =>
  typeof v === "string" ? Date.parse(v) : NaN;
const same = (a: unknown, b: unknown): boolean =>
  deepEqualIgnoringKeyOrder(a, b);
function requireTrue(value: unknown): asserts value {
  if (!value) throw new Error("unverified Claude evidence");
}

function ownedDirectory(path: string): void {
  const s = lstatSync(path);
  requireTrue(
    s.isDirectory() && !s.isSymbolicLink() && s.uid === userInfo().uid,
  );
}

/** Bounded, no-follow snapshot; replacing or modifying it while read fails. */
function ownedFile(path: string): Buffer {
  const before = lstatSync(path);
  requireTrue(!before.isSymbolicLink());
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = fstatSync(fd);
    requireTrue(
      s.isFile() &&
        s.nlink === 1 &&
        s.uid === userInfo().uid &&
        s.size <= MAX_BYTES,
    );
    requireTrue(s.ino === before.ino && s.dev === before.dev);
    const result = Buffer.alloc(s.size);
    let offset = 0;
    while (offset < s.size) {
      const count = readSync(fd, result, offset, s.size - offset, offset);
      requireTrue(count > 0);
      offset += count;
    }
    const after = fstatSync(fd);
    const pathAfter = lstatSync(path);
    requireTrue(
      s.ino === pathAfter.ino &&
        s.dev === pathAfter.dev &&
        !pathAfter.isSymbolicLink() &&
        s.size === after.size &&
        s.mtimeMs === after.mtimeMs &&
        s.ctimeMs === after.ctimeMs,
    );
    return result;
  } finally {
    closeSync(fd);
  }
}

interface Row {
  value: Obj;
  end: number;
  index: number;
}
interface Call {
  input: Obj;
  row: Row;
  name: string;
  id: string;
}
interface Completed {
  call: Call;
  row: Row;
  result: Obj;
}
function events(bytes: Buffer, root: string, session: string): Completed[] {
  requireTrue(
    bytes.length > 0 && bytes.length <= MAX_BYTES && bytes.at(-1) === 10,
  );
  const calls = new Map<string, Call>();
  const finished = new Set<string>();
  const result: Completed[] = [];
  let start = 0;
  let index = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(10, start);
    requireTrue(end >= start && end - start <= MAX_LINE);
    const line = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(start, end),
    );
    const value = obj(JSON.parse(line));
    requireTrue(value);
    const row: Row = { value, end: end + 1, index: index++ };
    start = end + 1;
    if (value.type !== "assistant" && value.type !== "user") continue;
    requireTrue(
      value.sessionId === session &&
        value.isSidechain === false &&
        typeof value.cwd === "string" &&
        realpathSync(value.cwd) === root &&
        Number.isFinite(time(value.timestamp)) &&
        typeof value.uuid === "string",
    );
    const message = obj(value.message);
    requireTrue(message && message.role === value.type);
    if (!Array.isArray(message.content)) continue;
    for (const raw of message.content) {
      const block = obj(raw);
      requireTrue(block);
      if (block.type === "tool_use") {
        requireTrue(
          value.type === "assistant" &&
            typeof block.id === "string" &&
            !calls.has(block.id) &&
            typeof block.name === "string" &&
            obj(block.input),
        );
        const caller = obj(block.caller);
        requireTrue(block.caller === undefined || caller?.type === "direct");
        const input = obj(block.input);
        requireTrue(input);
        calls.set(block.id, {
          id: block.id,
          input,
          row,
          name: block.name,
        });
      } else if (block.type === "tool_result") {
        requireTrue(
          value.type === "user" && typeof block.tool_use_id === "string",
        );
        const call = calls.get(block.tool_use_id);
        requireTrue(call && !finished.has(call.id));
        finished.add(call.id);
        if (!["Agent", "Bash", "AskUserQuestion"].includes(call.name)) continue;
        requireTrue(
          value.sourceToolAssistantUUID === call.row.value.uuid &&
            time(value.timestamp) >= time(call.row.value.timestamp),
        );
        requireTrue(
          block.is_error === undefined || typeof block.is_error === "boolean",
        );
        if (block.is_error === true) continue;
        const structured = obj(value.toolUseResult);
        if (structured) result.push({ call, row, result: structured });
      }
    }
  }
  return result;
}

/** Only a standalone invocation is supported, never shell text that prints a receipt. */
function command(event: Completed, home: string): string[] | null {
  if (
    event.call.name !== "Bash" ||
    event.result.interrupted !== false ||
    typeof event.result.stdout !== "string" ||
    event.result.backgroundTaskId !== undefined
  )
    return null;
  const text = str(event.call.input.command);
  if (!text || !/^[A-Za-z0-9_./+ :-]+$/.test(text)) return null;
  const tokens = text.trim().split(/ +/);
  if (
    !["workflow-cli", join(home, ".local/bin/workflow-cli")].includes(
      tokens[0] ?? "",
    )
  )
    return null;
  return tokens.slice(1);
}

function provenance(event: Completed, wfDir: string, name: string): boolean {
  const lines = (str(event.result.stdout) ?? "").split("\n");
  const dirs = lines.filter((line) => line.startsWith("wfDir="));
  const wrote = lines.filter((line) => line.startsWith("wrote="));
  return (
    dirs.length === 1 &&
    wrote.length === 1 &&
    realpathSync(dirs[0]?.slice(6) ?? "") === realpathSync(wfDir) &&
    realpathSync(wrote[0]?.slice(6) ?? "") === realpathSync(join(wfDir, name))
  );
}

interface Document {
  name: string;
  content: string;
  hash: string;
  round: number;
  marker: Map<string, string>;
  reviewers: string[];
  stamp: Completed;
}
function fields(marker: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const part of marker
    .replace(/^<!--[\s\S]*?:\s*/, "")
    .replace(/\s*-->$/, "")
    .split(";")) {
    const match = /^\s*([a-z-]+)=([^;]+?)\s*$/.exec(part);
    requireTrue(match?.[1] && match[2] && !values.has(match[1]));
    values.set(match[1], match[2]);
  }
  return values;
}

function document(
  name: string,
  expectedHash: string,
  files: Map<string, string>,
  completed: Completed[],
  root: string,
  wfDir: string,
  request: Request,
  home: string,
): Document {
  const content = files.get(name);
  requireTrue(
    content &&
      computeDocumentHash(content) === expectedHash &&
      STRICT_PLAN_STATUS.test(content) &&
      STRICT_REVIEW_STATUS.test(content),
  );
  const raw = content.match(/<!--\s*auto-review:[^>]*-->/g)?.at(-1);
  requireTrue(raw);
  const marker = fields(raw);
  const round = Number(marker.get("round"));
  const type = getWorkflowDocumentType(name);
  requireTrue(
    type &&
      round > 0 &&
      Number.isSafeInteger(round) &&
      round === countReviewerOutputsRounds(content) &&
      marker.get("verdict") === "pass" &&
      marker.get("hash") === expectedHash &&
      marker.get("review-hash") === computeReviewHash(content) &&
      marker.get("design-hash") === (computeDesignHash(content) ?? "none"),
  );
  if (type === "plan-numbered")
    requireTrue(marker.get("parent-spec-hash") === request.parentHash);
  const reviewers = (marker.get("reviewers") ?? "").split("+");
  requireTrue(
    reviewers.length > 0 && new Set(reviewers).size === reviewers.length,
  );
  const always = reviewersForDocumentType(type).map((r) => r.slug as string);
  const prior = planRoundReviewers(content, type, round - 1);
  const mandatory =
    prior.kind === "delta"
      ? prior.rerun.filter((s) => always.includes(s))
      : always;
  requireTrue(mandatory.every((s) => reviewers.includes(s)));
  const stamp = completed.findLast((e) => {
    const argv = command(e, home);
    return (
      argv !== null &&
      same(argv, [
        "stamp",
        name,
        "--verdict",
        "pass",
        "--reviewers",
        reviewers.join("+"),
      ]) &&
      (str(e.result.stdout) ?? "").split("\n")[0] ===
        `stamped ${name}: verdict=pass hash=${expectedHash}` &&
      provenance(e, wfDir, name)
    );
  });
  requireTrue(
    stamp &&
      Number.isFinite(time(marker.get("at"))) &&
      time(stamp.call.row.value.timestamp) <= time(marker.get("at")) &&
      time(marker.get("at")) <= time(stamp.row.value.timestamp),
  );
  const triages = [
    ...content.matchAll(
      /<!--\s*intent-triage:\s*adopted=(\d+); excluded=(\d+); plan=(\d+); impl=(\d+); round=(\d+); at=([^>]+)-->/g,
    ),
  ];
  const triage = triages.filter((m) => Number(m[5]) === round).at(-1);
  requireTrue(
    triage &&
      Number.isFinite(time(triage[6]?.trim())) &&
      time(triage[6]?.trim()) <= time(marker.get("at")),
  );
  const triageEvent = completed.findLast((e) => {
    const argv = command(e, home);
    return (
      same(argv, [
        "triage",
        name,
        "--adopted",
        triage[1],
        "--excluded",
        triage[2],
        "--plan",
        triage[3],
        "--impl",
        triage[4],
      ]) &&
      e.row.index < stamp.call.row.index &&
      time(e.call.row.value.timestamp) <= time(triage[6]?.trim()) &&
      time(triage[6]?.trim()) <= time(e.row.value.timestamp) &&
      (str(e.result.stdout) ?? "").split("\n")[0] ===
        `appended intent-triage marker to ${name}` &&
      provenance(e, wfDir, name)
    );
  });
  requireTrue(triageEvent);
  const baselines = (files.get(".round-baseline") ?? "")
    .split("\n")
    .flatMap((line) => {
      const [n, at, doc, ...extra] = line.split("\t");
      return !extra.length &&
        Number(n) === round &&
        (doc === undefined || doc === name) &&
        at
        ? [at]
        : [];
    });
  requireTrue(baselines.every((at) => Number.isFinite(time(at))));
  const baseline = baselines.sort().at(-1) ?? new Date(0).toISOString();
  const ledger = (files.get("reviewer-runs.log") ?? "")
    .split("\n")
    .filter(Boolean)
    .map(parseLedgerLine);
  requireTrue(ledger.every(Boolean));
  for (const reviewer of reviewers) {
    const run = completed.find((e) => {
      const slug = str(e.call.input.subagent_type);
      const prompt = str(e.call.input.prompt);
      if (
        e.call.name !== "Agent" ||
        !slug ||
        bareSlug(slug) !== reviewer ||
        !prompt ||
        (e.call.input.run_in_background !== undefined &&
          e.call.input.run_in_background !== false) ||
        e.result.status !== "completed" ||
        (e.result.isAsync !== undefined && e.result.isAsync !== false) ||
        !str(e.result.agentId) ||
        e.result.prompt !== prompt ||
        e.result.agentType !== slug ||
        !Array.isArray(e.result.content) ||
        !e.result.content.some(
          (v) => obj(v)?.type === "text" && str(obj(v)?.text),
        ) ||
        e.row.index >= triageEvent.call.row.index ||
        time(e.call.row.value.timestamp) < time(baseline)
      )
        return false;
      const meta = parseMetadata(prompt, wfDir, slug);
      return meta.ok && meta.doc === name && meta.round === round;
    });
    requireTrue(
      run &&
        ledger.some(
          (row) =>
            row?.kind === "doc" &&
            row.session === request.sourceSession &&
            bareSlug(row.subagentType) === reviewer &&
            row.doc === name &&
            row.round === round &&
            time(row.at) >= time(run.call.row.value.timestamp) &&
            time(row.at) <= time(triageEvent.call.row.value.timestamp),
        ),
    );
  }
  if (type !== "spec") {
    const records = (files.get("test-evidence.log") ?? "")
      .split("\n")
      .filter(Boolean)
      .map(parseEvidenceLine);
    requireTrue(records.every((r) => r !== null));
    const evidence = evaluateEvidence(
      records.filter((r) => r !== null),
      name,
      expectedHash,
    );
    requireTrue(
      evidence.ok && time(evidence.basis.at) <= time(marker.get("at")),
    );
  }
  // root participates in the caller's Scope/protection classification below.
  requireTrue(realpathSync(root) === root);
  return { name, content, hash: expectedHash, round, marker, reviewers, stamp };
}

function latestApprovals(
  files: Map<string, string>,
): Map<string, ApprovalRecord> {
  const latest = new Map<string, ApprovalRecord>();
  for (const line of (files.get("approvals.log") ?? "")
    .split("\n")
    .filter(Boolean)) {
    const row = obj(JSON.parse(line));
    requireTrue(
      row?.v === 1 &&
        typeof row.doc === "string" &&
        WORKFLOW_DOC_NAME.test(row.doc) &&
        typeof row.hash === "string" &&
        HASH.test(row.hash) &&
        typeof row.session === "string" &&
        Number.isFinite(time(row.at)) &&
        row.via === "ask" &&
        (row.delegate === undefined || row.delegate === "plans-in-scope") &&
        (row.spec === undefined ||
          (typeof row.spec === "string" && HASH.test(row.spec))),
    );
    latest.set(row.doc, row as unknown as ApprovalRecord);
  }
  return latest;
}

function approved(
  doc: Document,
  latest: Map<string, ApprovalRecord>,
  completed: Completed[],
  files: Map<string, string>,
  request: Request,
  wfDir: string,
  root: string,
  home: string,
): number {
  const record = latest.get(doc.name);
  requireTrue(
    record &&
      record.session === request.sourceSession &&
      record.hash === doc.hash &&
      record.via === "ask" &&
      STRICT_APPROVAL_STATUS.test(doc.content),
  );
  if (doc.name.startsWith("plan-"))
    requireTrue(record.spec === request.parentHash);
  for (const event of completed) {
    if (
      event.call.name !== "AskUserQuestion" ||
      event.call.row.index <= doc.stamp.row.index ||
      time(event.call.row.value.timestamp) > time(record.at)
    )
      continue;
    // PostToolUse runs around persistence of the native tool-result row.
    // Its ledger time can precede or follow that row; the next call bounds it.
    const next = completed.find((e) => e.call.row.index > event.row.index);
    if (next && time(record.at) > time(next.call.row.value.timestamp)) continue;
    const questions = event.call.input.questions;
    const answers = obj(event.result.answers);
    if (
      !Array.isArray(questions) ||
      !same(questions, event.result.questions) ||
      !answers
    )
      continue;
    const first = obj(questions[0]);
    const options = first?.options;
    if (!Array.isArray(options)) continue;
    const docs = options.flatMap((value) => {
      const name = str(obj(value)?.label);
      if (!name || !WORKFLOW_DOC_NAME.test(name)) return [];
      const content = files.get(name);
      if (!content) return [];
      const hash = computeDocumentHash(content);
      const evidence =
        name !== "spec.md"
          ? evaluateEvidence(
              (files.get("test-evidence.log") ?? "")
                .split("\n")
                .filter(Boolean)
                .map(parseEvidenceLine)
                .filter((r) => r !== null),
              name,
              hash,
            )
          : null;
      if (evidence && !evidence.ok) return [];
      return [
        {
          name,
          hash,
          title: extractDocumentTitle(content),
          ...(evidence?.ok
            ? { evidence: evidenceSummary(evidence.basis) }
            : {}),
        },
      ];
    });
    if (!docs.some((d) => d.name === doc.name)) continue;
    const offer = docs.some((d) => d.name === "spec.md")
      ? resolveDelegationOffer(wfDir, root)
      : null;
    const expected = buildApprovalQuestions(
      docs,
      describeApprovalWorkflow(wfDir),
      offer ?? undefined,
    );
    if (!same(questions, expected)) continue;
    const approvalQuestion = expected[0];
    if (!approvalQuestion) continue;
    const answer = answers[approvalQuestion.question];
    if (!isAnswerValue(answer)) continue;
    const matched = matchApprovalAnswer(expected, answer);
    if (matched.kind !== "approve" || !matched.docs.includes(doc.name))
      continue;
    if (doc.name === "spec.md") {
      const delegated =
        expected[1] &&
        matchDelegationAnswer(answers[expected[1].question]) === "delegate";
      if (Boolean(delegated) !== (record.delegate === "plans-in-scope"))
        continue;
    }
    const ask = completed.findLast(
      (e) =>
        e.row.index < event.call.row.index &&
        e.call.row.index > doc.stamp.row.index &&
        same(command(e, home), ["ask-approval"]) &&
        (() => {
          try {
            return same(JSON.parse(str(e.result.stdout) ?? ""), { questions });
          } catch {
            return false;
          }
        })(),
    );
    if (ask) return event.row.end;
  }
  throw new Error("unverified Claude approval");
}

const STATE_FILES = [
  "approvals.log",
  "reviewer-runs.log",
  "test-evidence.log",
  ".round-baseline",
];
function snapshot(wfDir: string, request: Request): Map<string, string> {
  const files = new Map<string, string>();
  const names = [
    ...STATE_FILES,
    request.doc,
    ...(request.parentHash ? ["spec.md"] : []),
  ];
  for (const name of new Set(names)) {
    try {
      files.set(
        name,
        new TextDecoder("utf-8", { fatal: true }).decode(
          ownedFile(join(wfDir, name)),
        ),
      );
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "ENOENT" ||
        !STATE_FILES.includes(name)
      )
        throw error;
    }
  }
  return files;
}

/** Validate a bounded native transcript snapshot. Only claudeProof resolves runtime input. */
export function verifyClaudeTranscript(
  root: string,
  wfDir: string,
  request: Request,
  bytes: Buffer,
  home = userInfo().homedir,
): string | null {
  try {
    requireTrue(
      SESSION.test(request.sourceSession) &&
        WORKFLOW_DOC_NAME.test(request.doc) &&
        HASH.test(request.hash) &&
        (request.parentHash === undefined || HASH.test(request.parentHash)),
    );
    requireTrue(
      realpathSync(root) === root &&
        realpathSync(
          join(root, ".tmp/sessions", request.sourceSession.slice(0, 8)),
        ) === realpathSync(wfDir),
    );
    const files = snapshot(wfDir, request);
    const completed = events(bytes, root, request.sourceSession);
    const latest = latestApprovals(files);
    const doc = document(
      request.doc,
      request.hash,
      files,
      completed,
      root,
      wfDir,
      request,
      home,
    );
    let end: number;
    if (request.doc.startsWith("plan-")) {
      requireTrue(request.parentHash);
      const parent = document(
        "spec.md",
        request.parentHash,
        files,
        completed,
        root,
        wfDir,
        request,
        home,
      );
      const parentEnd = approved(
        parent,
        latest,
        completed,
        files,
        request,
        wfDir,
        root,
        home,
      );
      const classification = classifyPlan(
        join(wfDir, request.doc),
        resolveSpecContext(wfDir, root),
      );
      requireTrue(classification.kind !== "blocked");
      if (classification.kind === "delegated") {
        requireTrue(latest.get("spec.md")?.delegate === "plans-in-scope");
        end = Math.max(parentEnd, doc.stamp.row.end);
      } else
        end = Math.max(
          parentEnd,
          approved(doc, latest, completed, files, request, wfDir, root, home),
        );
    } else {
      requireTrue(request.parentHash === undefined);
      end = approved(doc, latest, completed, files, request, wfDir, root, home);
    }
    requireTrue(same([...files], [...snapshot(wfDir, request)]));
    return createHash("sha256").update(bytes.subarray(0, end)).digest("hex");
  } catch {
    return null;
  }
}

export function claudeProof(
  root: string,
  wfDir: string,
  request: Request,
): string | null {
  try {
    requireTrue(SESSION.test(request.sourceSession));
    const home = userInfo().homedir;
    const claude = join(home, ".claude");
    const projects = join(claude, "projects");
    ownedDirectory(home);
    ownedDirectory(claude);
    ownedDirectory(projects);
    const entries = readdirSync(projects, { withFileTypes: true });
    requireTrue(entries.length <= 20_000);
    const paths: string[] = [];
    for (const entry of entries) {
      const project = join(projects, entry.name);
      if (entry.isSymbolicLink())
        throw new Error("unverified project directory");
      if (!entry.isDirectory()) continue;
      ownedDirectory(project);
      const path = join(project, `${request.sourceSession}.jsonl`);
      try {
        lstatSync(path);
        paths.push(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    requireTrue(paths.length === 1);
    const path = paths[0];
    requireTrue(path);
    const bytes = ownedFile(path);
    const proof = verifyClaudeTranscript(root, wfDir, request, bytes, home);
    // Re-read once to catch replacement after the snapshot, without accepting new input.
    requireTrue(bytes.equals(ownedFile(path)));
    return proof;
  } catch {
    return null;
  }
}
