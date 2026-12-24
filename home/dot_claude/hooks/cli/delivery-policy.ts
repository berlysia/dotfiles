#!/usr/bin/env -S bun run --silent

/**
 * delivery-policy: `show` the recorded scope, print the `ask` question, or
 * `merge <PR>` when the ledger and GitHub's state allow it, or `wait <PR>`
 * for the required checks without merging, or `land <sha>` to judge whether
 * the agent may push <sha> to the default branch (it pushes nothing itself).
 *
 * Started through the bin wrapper, which pins the cwd, the environment and
 * PATH because the allow rule for the wrapper skips the permission
 * classifier. Everything an agent could steer lives outside this file: the
 * ledger and `waits.json` sit under the passwd home (never HOME), and `--cwd`
 * only chooses the directory gh resolves the repo from. `--repo-dir=<dir>`
 * replaces that directory, for a session that cannot `cd` into another repo.
 *
 * Exit codes are the contract: 0 merged / ok, 2 bad arguments, 10 still
 * pending (run again), 11 head changed while waiting, 12 wait budget used up,
 * 20 scope is not merge, 30 a condition is not met, 31 the PR touches a
 * protected path and is ready: the user confirms the printed `gh pr merge`
 * (this CLI never starts it for such a PR), or the gh wrapper needs the
 * user's approval for the merge (the printed line starts with GH_APPROVED=1), 32 `land` allows the printed
 * `git push` (not started yet), 40 gh or git failed or the state cannot be
 * read.
 */

import { execFile } from "node:child_process";
import { join } from "node:path";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  buildDeliveryPolicyQuestion,
  CHECKS_OPTIONAL_DESCRIPTION,
  buildLandPushLine,
  type ChangedFile,
  type CheckRun,
  createGh,
  decideLandLedger,
  decideIntegrateLedger,
  judgeIntegrateTarget,
  judgeIntegrateRefs,
  judgeIntegrateHead,
  judgeIntegrateWorktree,
  decideLandOwner,
  readDeliveryPolicyOrgs,
  mergeAllowedFor,
  scopeNeedsMergeAllowed,
  decideLedger,
  decideMerge,
  decideWait,
  gitIn,
  type Gh,
  type GhOptions,
  type GhResult,
  judgeBranchRules,
  judgeClassicProtection,
  judgeLandAncestry,
  judgeLandBranchName,
  judgeLandDiff,
  judgeLandHead,
  judgePushUrlRepo,
  judgeUrlRewrites,
  type LandVerdict,
  LAND_STALE_HINT,
  ledgerDir,
  ledgerPath,
  passwdHome,
  type Ledger,
  mergeRequiredContexts,
  type MergeState,
  parsePushUrl,
  type RuleJudgement,
  type WaitState,
  type PrInfo,
  parseRepoDirArg,
  readLedger,
  REPO_DIR_FLAG,
  type RepoInfo,
  type RequiredContext,
  resolveRepo,
  type StatusContext,
  waitsPath,
} from "../lib/delivery-policy.ts";
import {
  createCodexDeliveryPolicyRequest,
  syncCodexDeliveryPolicyAnswer,
} from "../lib/delivery-policy-codex.ts";
import {
  resolveCodexSession,
  type CodexSession,
} from "../lib/workflow-codex.ts";

const WAIT_INTERVAL_MS = 15_000;
// What the gh wrapper prints and exits with when an AI's call needs the
// user's approval (~/.local/share/gh-auth/lib/approval.ts, route.ts). Copied,
// not imported: the CLI must not import the wrapper's code.
const GH_APPROVAL_REQUIRED_EXIT = 112;
const GH_AUTH_CLOSED_EXIT = 111;
const GH_APPROVAL_REQUIRED_TAG = "gh-auth: approval-required";
const GH_AUTH_MERGE_CALLER = "delivery-policy-merge";
const GH_AUTH_READ_CALLER = "delivery-policy-read";

/**
 * Printed on its own line before the result line of the exits whose next step
 * is in the delivery-policy skill (13, 31, 32, 33). It is not a result line
 * (no number after "delivery-policy:"), and it comes first because callers
 * read the LAST `delivery-policy: N:` line.
 */
const SKILL_NOTE_LINE =
  "delivery-policy: note: read the delivery-policy skill (~/.claude/skills/delivery-policy/SKILL.md) before acting on the result line below";
const SKILL_NOTE_EXITS: ReadonlySet<number> = new Set([13, 31, 32, 33]);

const PER_CALL_TIMEOUT_MS = 10_000;
// How long one (repo, PR, head sha) may keep asking to be run again.
const TOTAL_WAIT_BUDGET_MS = 20 * 60_000;
// The deadline runs from the start of the call and the budget from the first
// wait, so the setup before that wait (repo, viewer, first reads: about 80 s
// of gh at worst) plus one 15 s wait and one round of reads (about 60 s) must
// fit in the margin, or exit 10 would come before exit 12 for a new head.
// 3 minutes covers the 155 s worst case; 2 minutes does not.
const CALL_WAIT_LIMIT_MS = TOTAL_WAIT_BUDGET_MS + 3 * 60_000;
// Rounds in a row whose reads may fail before the wait gives up with 40.
const MAX_FAILED_ROUNDS = 4;
const WAITS_RETENTION_MS = 24 * 60 * 60_000;
const MAX_FILE_PAGES = 30;
const FILES_PER_PAGE = 100;

/** One git process in the repo of `--cwd`; `land` allows only the read forms below. */
export type Git = (args: string[]) => Promise<GhResult>;

export interface DeliveryPolicyCliDeps {
  /** The passwd home. */
  home: string;
  /** Set when the repo was chosen with `--repo-dir`, not by the caller's cwd. */
  repoDir?: string;
  codexSession?: CodexSession;
  codexSessionError?: string;
  gh: Gh;
  git: Git;
  /** Wall clock, ms. */
  now: () => number;
  /** Monotonic clock, ms. */
  monotonic: () => number;
  /** Resolves early, without rejecting, when `signal` aborts. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Aborted by SIGTERM, SIGINT or SIGHUP; see runCliMain. */
  signal: AbortSignal;
  out: (text: string) => void;
  err: (text: string) => void;
}

class FetchError extends Error {}
class GhAuthClosedError extends Error {}

function classifyGhAuthClosed(result: GhResult): string | undefined {
  return result.status === GH_AUTH_CLOSED_EXIT
    ? result.stderr.split(/\r?\n/).find((line) => line.startsWith("gh-auth: "))
    : undefined;
}

function withAuthCheck(gh: Gh): Gh {
  return async (args, options) => {
    const result = await gh(args, options);
    const line = classifyGhAuthClosed(result);
    if (line !== undefined) throw new GhAuthClosedError(line);
    return result;
  };
}

/**
 * A token without access to the classic protection (the ghtkn App token has
 * no Administration permission) gets this 403. It is read like a 404: the
 * rulesets are readable and carry the rules this repo uses. Other 403s, such
 * as a rate limit, stay failed reads.
 */
export function isClassicProtectionHidden(text: string): boolean {
  return (
    /HTTP 403/.test(text) && /Resource not accessible by integration/.test(text)
  );
}

export const CLASSIC_HIDDEN_NOTE =
  "the classic branch protection could not be read (HTTP 403, Resource not accessible by integration) and was taken as absent; a rule set only there is not judged here and may be the cause; no permission change is needed because GitHub enforces protection at push or merge time";
class DeadlineError extends Error {}
// Not a FetchError: an interruption is no failed read, and the round's catch
// (FetchError only) must let it through to the exit 10.
class InterruptedError extends Error {}

const INTERRUPTED_REASON = "interrupted; run the same command again";
const DEADLINE_REASON =
  "time limit of this call reached; run the same command again";
const MAX_LINE_CHARS = 500;

/**
 * One output line, safe to be read back as a notification body: control,
 * format and line/paragraph-separator characters (ESC, newlines, U+0085,
 * bidi controls, zero-width characters, Tags) become spaces, so an outside
 * string such as a check name cannot start a fake `delivery-policy: 0:` line
 * or hide instructions. The category is matched instead of a list of
 * characters, and the length is cut so one long name cannot fill the body.
 */
export function sanitizeLine(line: string): string {
  const spaced = line.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ");
  const chars = Array.from(spaced);
  return chars.length > MAX_LINE_CHARS
    ? chars.slice(0, MAX_LINE_CHARS).join("")
    : spaced;
}

/**
 * A timer that an abort cuts short. Resolving (not rejecting) on abort keeps
 * the abort a decision of the loop; clearing the timer matters because a
 * pending 15 s timer would keep the process alive after "interrupted".
 */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type Parsed =
  | { kind: "show" }
  | { kind: "ask" }
  | { kind: "sync" }
  | { kind: "wait-unlock" }
  | { kind: "merge"; pr: number }
  | { kind: "wait"; pr: number }
  | { kind: "land"; sha: string }
  | { kind: "integrate"; sha: string; target?: string }
  | { kind: "help" }
  | { kind: "usage" };

const USAGE_LINE =
  "delivery-policy: usage: delivery-policy show | ask | sync | land <sha> | integrate <sha> [<branch>] | merge <PR number> | wait <PR number> | wait-unlock [--repo-dir=<absolute path>]\n";

const HELP_TEXT = `usage: delivery-policy show | ask | sync | land <sha> | integrate <sha> [<branch>] | merge <PR number> | wait <PR number> | wait-unlock
       any of them [--repo-dir=<absolute path>]

  show               print the recorded delivery scope
  ask                Claude: print the AskUserQuestion input; Codex: create a
                     session-bound request and print the exact reply template
  sync               verify the Codex user's reply and record it once; then show
                     the recorded scope with show. No scope/transcript argument
  land <sha>         judge a direct push of <sha> (40 hex digits) to the default
                     branch; pushes nothing, prints the git push to start (32)
  integrate <sha> [<branch>]  fast-forward a local integration branch
  merge <PR number>  merge the PR once every required check is green; a PR
                     touching a protected path is never merged here (31).
                     With no required check it stops (30), unless the scope is
                     merge-checks-optional: then it waits 30 s and for every
                     reported check, and merges if none failed
  wait <PR number>   wait for every required check, merge nothing, read no ledger
  wait-unlock        wait up to 1440 minutes for gh authentication to open
  --repo-dir=<absolute path>  last argument: use the repo of this directory, not
                     of the current one. Claude's ask does not take it (2): the
                     answer is recorded only for the session's own repo

exit codes:
  0   merged / checks passed (wait) / already merged
  2   bad arguments
  10  required checks still pending; run the same command again
  11  head changed while waiting; run it once more, no more than once
  12  wait budget used up; hand back to the human
  13  gh authentication closed; wait for unlock before retrying
  20  recorded scope is not merge or merge-checks-optional (land: not
      direct); run ask
      sync: no matching user reply yet; show ask's reply template to the user
  30  a merge condition is not met; hand back to the human
  31  protected path, all checks passed: start the printed gh pr merge (before
      the first ";") in the foreground; the user's permission prompt confirms.
      Also when the gh wrapper needs the user's approval (declared org): the line
      starts with GH_APPROVED=1 and ends with "reason approval-required"
  32  land only: start the printed git push unchanged, in the foreground
  33  a required check failed; investigate using the delivery-policy procedure
  40  gh failed or the state cannot be read; hand back to the human
`;

/**
 * A lone help flag only. `show --help` stays a bad argument: each command
 * takes a fixed argument count, so a trailing flag is a typo, not a request.
 */
export function isHelpRequest(args: readonly string[]): boolean {
  return args.length === 1 && (args[0] === "--help" || args[0] === "-h");
}

function parseArgs(args: readonly string[]): Parsed {
  if (isHelpRequest(args)) return { kind: "help" };
  if (args.length === 1 && args[0] === "show") return { kind: "show" };
  if (args.length === 1 && args[0] === "ask") return { kind: "ask" };
  if (args.length === 1 && args[0] === "sync") return { kind: "sync" };
  if (args.length === 1 && args[0] === "wait-unlock")
    return { kind: "wait-unlock" };
  if (
    (args.length === 2 || args.length === 3) &&
    args[0] === "integrate" &&
    /^[0-9a-f]{40}$/.test(args[1] ?? "")
  )
    return {
      kind: "integrate",
      sha: args[1] as string,
      ...(args[2] === undefined ? {} : { target: args[2] }),
    };
  if (
    args.length === 2 &&
    args[0] === "land" &&
    /^[0-9a-f]{40}$/.test(args[1] ?? "")
  ) {
    return { kind: "land", sha: args[1] as string };
  }
  if (
    args.length === 2 &&
    (args[0] === "merge" || args[0] === "wait") &&
    /^[1-9][0-9]*$/.test(args[1] ?? "")
  ) {
    const pr = Number(args[1]);
    if (Number.isSafeInteger(pr)) return { kind: args[0], pr };
  }
  return { kind: "usage" };
}

function formatRecordedDate(at: string): string {
  const time = Date.parse(at);
  return Number.isNaN(time) ? at : new Date(time).toISOString().slice(0, 10);
}

function scopeLine(ledger: Ledger, repo: RepoInfo): string {
  const record = ledger.latest.get(repo.nameWithOwner);
  return record === undefined
    ? "delivery-policy: scope: unrecorded"
    : `delivery-policy: scope: ${record.scope} (${formatRecordedDate(record.at)})`;
}

function invalidLines(ledger: Ledger, home: string): string[] {
  if (ledger.invalid.length === 0 && ledger.readError === undefined) return [];
  const lines = ledger.invalid.map(
    (i) => `delivery-policy: invalid: ${i.line}: ${i.reason}`,
  );
  if (ledger.readError !== undefined) {
    lines.push(`delivery-policy: invalid: read error: ${ledger.readError}`);
  }
  lines.push(
    `delivery-policy: ledger: ${ledgerPath(home)}`,
    "delivery-policy: fix: the user removes the invalid lines by hand (the numbers are physical lines of that file, blank lines counted); an agent does not edit it",
  );
  return lines;
}

// --- GitHub reads ----------------------------------------------------------

export const PR_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){title state author{login} baseRepository{nameWithOwner} baseRefName headRefName isCrossRepository changedFiles mergeStateStatus}}}";
export const SHA_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRefOid state}}}";
export const CHECKS_QUERY =
  "query($owner:String!,$name:String!,$sha:GitObjectID!){repository(owner:$owner,name:$name){object(oid:$sha){... on Commit{status{contexts{context state creator{__typename}}} checkSuites(first:100){nodes{app{databaseId} checkRuns(first:100){nodes{name status conclusion}}}}}}}}";

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new FetchError(`${what} did not answer JSON`);
  }
}

async function ghJson(
  gh: Gh,
  args: string[],
  what: string,
  options?: GhOptions,
): Promise<unknown> {
  const result = await gh(args, options);
  if (result.status !== 0) {
    throw new FetchError(
      `${what} failed: ${result.stderr.trim().slice(0, 200)}`,
    );
  }
  return parseJson(result.stdout, what);
}

async function ghGraphql(
  gh: Gh,
  query: string,
  variables: Record<string, string | number>,
  what: string,
): Promise<Record<string, unknown>> {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [name, value] of Object.entries(variables)) {
    args.push(typeof value === "number" ? "-F" : "-f", `${name}=${value}`);
  }
  // The gh wrapper (gh-auth) cannot tell whose repo a GraphQL call reads, so
  // it uses the App token, which cannot see a used org's private repos. This
  // mark, with a query text equal to one of the three below (gh-auth keeps a
  // copy and its tests compare them), lets it use the org token instead.
  const body = await ghJson(gh, args, what, {
    env: { GH_AUTH_CALLER: GH_AUTH_READ_CALLER },
  });
  if (typeof body !== "object" || body === null) {
    throw new FetchError(`${what} answered an unexpected shape`);
  }
  const { data, errors } = body as { data?: unknown; errors?: unknown };
  if (errors !== undefined) throw new FetchError(`${what} answered errors`);
  if (typeof data !== "object" || data === null) {
    throw new FetchError(`${what} answered no data`);
  }
  return data as Record<string, unknown>;
}

function splitRepo(repo: RepoInfo): { owner: string; name: string } {
  const [owner = "", name = ""] = repo.nameWithOwner.split("/");
  return { owner, name };
}

function dig(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (typeof current !== "object" || current === null) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

interface HeadRead {
  sha: string;
  /** Uppercased. */
  state: string;
}

/** Head sha and PR state in one read, so they describe the same moment. */
async function readHead(gh: Gh, repo: RepoInfo, pr: number): Promise<HeadRead> {
  const data = await ghGraphql(
    gh,
    SHA_QUERY,
    { ...splitRepo(repo), number: pr },
    "reading the head sha",
  );
  const sha = dig(data, "repository", "pullRequest", "headRefOid");
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new FetchError("the head sha was not a commit id");
  }
  const state = dig(data, "repository", "pullRequest", "state");
  if (typeof state !== "string") {
    throw new FetchError("the PR state was not a string");
  }
  return { sha, state: state.toUpperCase() };
}

async function readViewer(gh: Gh): Promise<string> {
  const user = await ghJson(gh, ["api", "user"], "reading the viewer");
  const login = dig(user, "login");
  if (typeof login !== "string" || login === "") {
    throw new FetchError("the viewer has no login");
  }
  return login.toLowerCase();
}

async function readPr(
  gh: Gh,
  repo: RepoInfo,
  number: number,
): Promise<{ info: PrInfo; title: string }> {
  const data = await ghGraphql(
    gh,
    PR_QUERY,
    { ...splitRepo(repo), number },
    "reading the PR",
  );
  const pr = dig(data, "repository", "pullRequest");
  const title = dig(pr, "title");
  const state = dig(pr, "state");
  const author = dig(pr, "author", "login");
  const baseRepository = dig(pr, "baseRepository", "nameWithOwner");
  const baseRefName = dig(pr, "baseRefName");
  const headRefName = dig(pr, "headRefName");
  const isCrossRepository = dig(pr, "isCrossRepository");
  const changedFiles = dig(pr, "changedFiles");
  const mergeStateStatus = dig(pr, "mergeStateStatus");
  if (
    typeof title !== "string" ||
    typeof state !== "string" ||
    typeof author !== "string" ||
    typeof baseRepository !== "string" ||
    typeof baseRefName !== "string" ||
    typeof headRefName !== "string" ||
    typeof isCrossRepository !== "boolean" ||
    typeof changedFiles !== "number" ||
    typeof mergeStateStatus !== "string"
  ) {
    throw new FetchError("the PR answered an unexpected shape");
  }
  const info: PrInfo = {
    state: state.toUpperCase(),
    author: author.toLowerCase(),
    baseRepository: baseRepository.toLowerCase(),
    baseRefName,
    headRefName,
    isCrossRepository,
    changedFiles,
    mergeStateStatus: mergeStateStatus.toUpperCase(),
  };
  return { info, title };
}

function integrationIdOf(value: unknown): number | undefined {
  return typeof value === "number" && value > 0 ? value : undefined;
}

async function readRequiredContexts(
  gh: Gh,
  repo: RepoInfo,
  base: string,
): Promise<{ contexts: RequiredContext[]; classicHidden: boolean }> {
  const rules = await ghJson(
    gh,
    ["api", `repos/${repo.nameWithOwner}/rules/branches/${base}`],
    "reading the branch rules",
  );
  if (!Array.isArray(rules)) {
    throw new FetchError("the branch rules answered an unexpected shape");
  }
  const fromRuleset: RequiredContext[] = [];
  for (const rule of rules) {
    if (dig(rule, "type") !== "required_status_checks") continue;
    const checks = dig(rule, "parameters", "required_status_checks");
    if (!Array.isArray(checks)) continue;
    for (const check of checks) {
      const context = dig(check, "context");
      if (typeof context !== "string") continue;
      const integrationId = integrationIdOf(dig(check, "integration_id"));
      fromRuleset.push(
        integrationId === undefined ? { context } : { context, integrationId },
      );
    }
  }

  const classicResult = await gh([
    "api",
    `repos/${repo.nameWithOwner}/branches/${base}/protection/required_status_checks`,
  ]);
  let classic: RequiredContext[] | null = null;
  if (classicResult.status === 0) {
    const body = parseJson(
      classicResult.stdout,
      "reading the branch protection",
    );
    classic = [];
    const pinned = new Set<string>();
    const checks = dig(body, "checks");
    if (Array.isArray(checks)) {
      for (const check of checks) {
        const context = dig(check, "context");
        if (typeof context !== "string") continue;
        pinned.add(context);
        const integrationId = integrationIdOf(dig(check, "app_id"));
        classic.push(
          integrationId === undefined
            ? { context }
            : { context, integrationId },
        );
      }
    }
    const contexts = dig(body, "contexts");
    if (Array.isArray(contexts)) {
      for (const context of contexts) {
        if (typeof context === "string" && !pinned.has(context)) {
          classic.push({ context });
        }
      }
    }
  } else {
    const text = `${classicResult.stderr}${classicResult.stdout}`;
    if (isClassicProtectionHidden(text)) {
      return {
        contexts: mergeRequiredContexts(fromRuleset, null),
        classicHidden: true,
      };
    }
    if (!/HTTP 404/.test(text)) {
      throw new FetchError(
        `reading the branch protection failed: ${classicResult.stderr.trim().slice(0, 200)}`,
      );
    }
  }
  return {
    contexts: mergeRequiredContexts(fromRuleset, classic),
    classicHidden: false,
  };
}

interface CommitChecks {
  checkRuns: CheckRun[];
  statusContexts: StatusContext[];
}

/** Check runs and commit statuses of one sha, from a single query so they describe the same commit. */
async function readCommitChecks(
  gh: Gh,
  repo: RepoInfo,
  sha: string,
): Promise<CommitChecks> {
  const data = await ghGraphql(
    gh,
    CHECKS_QUERY,
    { ...splitRepo(repo), sha },
    "reading the check runs",
  );
  const commit = dig(data, "repository", "object");
  const suites = dig(commit, "checkSuites", "nodes");
  if (!Array.isArray(suites)) {
    throw new FetchError("the check runs answered an unexpected shape");
  }
  const runs: CheckRun[] = [];
  for (const suite of suites) {
    const appId = dig(suite, "app", "databaseId");
    const nodes = dig(suite, "checkRuns", "nodes");
    if (!Array.isArray(nodes)) continue;
    for (const node of nodes) {
      const name = dig(node, "name");
      const status = dig(node, "status");
      const conclusion = dig(node, "conclusion");
      if (typeof name !== "string" || typeof status !== "string") {
        throw new FetchError("a check run answered an unexpected shape");
      }
      runs.push({
        name,
        status,
        conclusion: typeof conclusion === "string" ? conclusion : null,
        appId: typeof appId === "number" ? appId : null,
      });
    }
  }

  // A commit with no status at all answers `status: null`; a missing key means
  // the query was not understood, which must not read as "no statuses".
  if (typeof commit !== "object" || commit === null || !("status" in commit)) {
    throw new FetchError("the commit statuses answered an unexpected shape");
  }
  const status = (commit as Record<string, unknown>).status;
  const contexts = status === null ? [] : dig(status, "contexts");
  if (!Array.isArray(contexts)) {
    throw new FetchError("the commit statuses answered an unexpected shape");
  }
  const statusContexts: StatusContext[] = contexts.map((node) => {
    const context = dig(node, "context");
    const state = dig(node, "state");
    if (typeof context !== "string" || typeof state !== "string") {
      throw new FetchError("a commit status answered an unexpected shape");
    }
    // A missing creator only makes this one status uncounted; failing here
    // would stop every merge for the sake of a status nobody requires.
    const creatorType = dig(node, "creator", "__typename");
    return {
      context,
      state,
      creatorType: typeof creatorType === "string" ? creatorType : "",
    };
  });
  return { checkRuns: runs, statusContexts };
}

async function readChangedFiles(
  gh: Gh,
  repo: RepoInfo,
  pr: number,
  expected: number,
): Promise<ChangedFile[]> {
  const files: ChangedFile[] = [];
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const body = await ghJson(
      gh,
      [
        "api",
        `repos/${repo.nameWithOwner}/pulls/${pr}/files?per_page=${FILES_PER_PAGE}&page=${page}`,
      ],
      "reading the changed files",
    );
    if (!Array.isArray(body)) {
      throw new FetchError("the changed files answered an unexpected shape");
    }
    for (const item of body) {
      const path = dig(item, "filename");
      if (typeof path !== "string") {
        throw new FetchError("a changed file answered an unexpected shape");
      }
      const previous = dig(item, "previous_filename");
      files.push(
        typeof previous === "string"
          ? { path, previousPath: previous }
          : { path },
      );
    }
    if (body.length < FILES_PER_PAGE) break;
  }
  if (files.length !== expected) {
    throw new FetchError(
      `read ${files.length} changed files, the PR reports ${expected}`,
    );
  }
  return files;
}

// --- wait budget -----------------------------------------------------------

type WaitEntries = Record<string, string>;

function readWaitEntries(home: string): WaitEntries {
  try {
    const parsed: unknown = JSON.parse(readFileSync(waitsPath(home), "utf-8"));
    const entries = dig(parsed, "entries");
    if (
      dig(parsed, "v") !== 1 ||
      typeof entries !== "object" ||
      entries === null
    ) {
      return {};
    }
    const result: WaitEntries = {};
    for (const [key, value] of Object.entries(entries)) {
      if (typeof value === "string") result[key] = value;
    }
    return result;
  } catch {
    // A missing or broken file only restarts the budget: the wait gets longer,
    // the conditions for merging do not get looser.
    return {};
  }
}

function writeWaitEntries(home: string, entries: WaitEntries): void {
  mkdirSync(ledgerDir(home), { recursive: true, mode: 0o700 });
  const target = waitsPath(home);
  const temp = `${target}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ v: 1, entries })}\n`, {
    mode: 0o600,
  });
  renameSync(temp, target);
}

/** The recorded first-wait time of this key, without writing one. Future times count as now. */
function peekFirstWaitMs(
  home: string,
  key: string,
  nowMs: number,
): number | undefined {
  const entries = readWaitEntries(home);
  const recorded = key in entries ? Date.parse(entries[key] ?? "") : Number.NaN;
  return Number.isNaN(recorded) ? undefined : Math.min(recorded, nowMs);
}

/** The time this key first waited, recorded now when it is new. Future times count as now. */
function firstWaitMs(home: string, key: string, nowMs: number): number {
  const entries = readWaitEntries(home);
  const known = peekFirstWaitMs(home, key, nowMs);
  if (known !== undefined) return known;
  const kept: WaitEntries = {};
  for (const [k, value] of Object.entries(entries)) {
    const time = Date.parse(value);
    if (!Number.isNaN(time) && nowMs - time <= WAITS_RETENTION_MS)
      kept[k] = value;
  }
  kept[key] = new Date(nowMs).toISOString();
  writeWaitEntries(home, kept);
  return nowMs;
}

// --- commands --------------------------------------------------------------

async function runShow(deps: DeliveryPolicyCliDeps): Promise<number> {
  const resolved = await resolveRepo(deps.gh);
  if (!resolved.ok) {
    deps.err(`delivery-policy: ${resolved.reason}\n`);
    return 40;
  }
  const ledger = readLedger(deps.home);
  const lines = [
    scopeLine(ledger, resolved.repo),
    ...invalidLines(ledger, deps.home),
  ];
  deps.out(`${lines.join("\n")}\n`);
  return lines.length > 1 ? 40 : 0;
}

async function runAsk(deps: DeliveryPolicyCliDeps): Promise<number> {
  if (deps.codexSessionError !== undefined) {
    deps.err(`delivery-policy: 40: ${sanitizeLine(deps.codexSessionError)}\n`);
    return 40;
  }
  const resolved = await resolveRepo(deps.gh);
  if (!resolved.ok) {
    deps.err(`delivery-policy: ${resolved.reason}\n`);
    return 40;
  }
  const mergeAllowed = mergeAllowedFor(
    resolved.repo,
    readDeliveryPolicyOrgs(deps.home),
  );
  const questions = buildDeliveryPolicyQuestion(
    resolved.repo.nameWithOwner,
    resolved.repo.url,
    mergeAllowed,
  );
  if (deps.codexSession !== undefined) {
    try {
      const request = createCodexDeliveryPolicyRequest({
        home: deps.home,
        repo: resolved.repo.nameWithOwner,
        session: deps.codexSession,
        at: new Date(deps.now()).toISOString(),
      });
      deps.out(
        `${JSON.stringify({
          harness: "codex",
          repo: resolved.repo.nameWithOwner,
          question: questions[0]?.question,
          nonce: request.nonce,
          reply: `delivery-policy ${resolved.repo.nameWithOwner} <scope> ${request.nonce}`,
          scopes: [
            // Outside deliveryPolicyOrgs, the merges and direct would only stop
            // with 30, so they are not offered (sync refuses them too).
            ...(questions[0]?.options ?? []).flatMap((option) =>
              option.label !== "merge"
                ? [option]
                : mergeAllowed
                  ? [
                      {
                        label: "merge",
                        description:
                          "PR を作り、CI が通ったら agent が確認なしで merge する",
                      },
                      {
                        label: "merge-checks-optional",
                        description: CHECKS_OPTIONAL_DESCRIPTION,
                      },
                    ]
                  : [],
            ),
            ...(mergeAllowed
              ? [
                  {
                    label: "direct",
                    description:
                      "PR を作らず default branch へ直接 push する。取り込み前に CI で確認できない。PR や必須 check のルールがある branch では停止する",
                  },
                ]
              : []),
            {
              label: "local",
              description:
                "push も PR もせず、作業をローカルの統合先へ fast-forward して止まる。push は人が後で行う",
            },
          ],
          instruction: `Show the repo, scopes and reply template to the user. Present this formal approval in chat, not request_user_input; use request_user_input only for requirements, preferences or how to proceed. Ask for the exact one-line reply with <scope> replaced by ${mergeAllowed ? "commit, push, pr, merge, merge-checks-optional, direct or local" : "commit, push, pr or local (this org is not in deliveryPolicyOrgs)"}. Run delivery-policy sync after their reply, then delivery-policy show. This request is not a recorded answer. Do not write the reply for the user.`,
        })}\n`,
      );
      return 0;
    } catch (error) {
      deps.err(
        `delivery-policy: 40: ${sanitizeLine(String(error))}; run ask again after resolving the error\n`,
      );
      return 40;
    }
  }
  deps.out(`${JSON.stringify({ questions })}\n`);
  return 0;
}

async function runSync(deps: DeliveryPolicyCliDeps): Promise<number> {
  if (deps.codexSession === undefined || deps.codexSessionError !== undefined) {
    deps.err(
      `delivery-policy: 40: ${sanitizeLine(deps.codexSessionError ?? "sync requires a verified Codex parent session (CODEX_THREAD_ID); use ask in that session")}\n`,
    );
    return 40;
  }
  const resolved = await resolveRepo(deps.gh);
  if (!resolved.ok) {
    deps.err(`delivery-policy: 40: ${sanitizeLine(resolved.reason)}\n`);
    return 40;
  }
  try {
    const result = syncCodexDeliveryPolicyAnswer({
      home: deps.home,
      repo: resolved.repo.nameWithOwner,
      session: deps.codexSession,
      at: new Date(deps.now()).toISOString(),
      refuseScope: (scope) =>
        scopeNeedsMergeAllowed(scope) &&
        !mergeAllowedFor(resolved.repo, readDeliveryPolicyOrgs(deps.home))
          ? `${resolved.repo.ownerLogin} is not in deliveryPolicyOrgs of ~/.config/gh-auth/orgs.json, so ${scope} cannot be recorded; reply with pr or below, or local`
          : null,
    });
    switch (result.kind) {
      case "pending":
        deps.out(
          "delivery-policy: 20: no matching user reply yet; show ask's reply template and wait for the user\n",
        );
        return 20;
      case "stale":
        deps.err(
          `delivery-policy: 40: ${sanitizeLine(result.reason)}; run ask again\n`,
        );
        return 40;
      case "consumed":
        deps.out(
          `delivery-policy: already recorded this request for ${resolved.repo.nameWithOwner}; use show for the current scope\n`,
        );
        return 0;
      case "recorded":
        deps.out(
          `delivery-policy: recorded ${resolved.repo.nameWithOwner} scope ${result.scope}\n`,
        );
        return 0;
    }
  } catch (error) {
    deps.err(
      `delivery-policy: 40: ${sanitizeLine(String(error))}; resolve the error and run ask again\n`,
    );
    return 40;
  }
}

function alreadyMergedReason(sha: string): string {
  return `already merged at ${sha.slice(0, 12)}; merger not determined`;
}

async function runIntegrate(
  deps: DeliveryPolicyCliDeps,
  sha: string,
  explicit?: string,
): Promise<number> {
  const finish = (code: 0 | 20 | 30 | 40, reason: string) => {
    deps.out(`delivery-policy: ${code}: ${sanitizeLine(reason)}\n`);
    return code;
  };
  const git = deps.git;
  const originUrl = await git(["remote", "get-url", "origin"]);
  const repo = originUrl.status === 0 ? parsePushUrl(originUrl.stdout) : null;
  if (repo === null || !repo.ok)
    return finish(40, "cannot identify repository from origin URL");
  const ledgerVerdict = decideIntegrateLedger(
    readLedger(deps.home),
    repo.value.repo,
  );
  if (ledgerVerdict.kind === "stop")
    return finish(ledgerVerdict.code, ledgerVerdict.reason);
  const branchResult = await git([
    "symbolic-ref",
    "--quiet",
    "--short",
    "HEAD",
  ]);
  const current =
    branchResult.status === 0 ? branchResult.stdout.trim() : undefined;
  let configured: string | undefined;
  if (explicit === undefined && current !== undefined) {
    const config = await git([
      "config",
      "--local",
      "--get",
      `branch.${current}.integrate`,
    ]);
    if (config.status === 0) configured = config.stdout.trim();
    else if (config.status !== 1)
      return finish(40, "cannot read integration target");
  }
  const candidate = explicit ?? configured;
  const valid =
    candidate !== undefined &&
    (await git(["check-ref-format", "--branch", candidate])).status === 0;
  const targetVerdict = judgeIntegrateTarget(explicit, configured, valid);
  if (targetVerdict.kind === "stop")
    return finish(targetVerdict.code, targetVerdict.reason);
  if (!("target" in targetVerdict))
    return finish(40, "cannot determine integration target");
  const target = targetVerdict.target;
  const head = await git(["rev-parse", "HEAD"]);
  if (head.status !== 0) return finish(40, "cannot read HEAD");
  const headVerdict = judgeIntegrateHead(
    sha,
    head.stdout.trim(),
    current,
    target,
  );
  if (headVerdict.kind === "stop")
    return finish(headVerdict.code, headVerdict.reason);
  const localRef = `refs/heads/${target}`;
  const originRef = `refs/remotes/origin/${target}`;
  const localResult = await git(["show-ref", "--verify", "--quiet", localRef]);
  const originResult = await git([
    "show-ref",
    "--verify",
    "--quiet",
    originRef,
  ]);
  if (
    ![0, 1].includes(localResult.status ?? -1) ||
    ![0, 1].includes(originResult.status ?? -1)
  )
    return finish(40, "cannot read integration refs");
  const localExists = localResult.status === 0;
  const originExists = originResult.status === 0;
  const base = localExists ? localRef : originRef;
  const targetAncestry =
    localExists || originExists
      ? await git(["merge-base", "--is-ancestor", base, sha])
      : null;
  const shaAncestry = localExists
    ? await git(["merge-base", "--is-ancestor", sha, localRef])
    : null;
  if (
    (targetAncestry && ![0, 1].includes(targetAncestry.status ?? -1)) ||
    (shaAncestry && ![0, 1].includes(shaAncestry.status ?? -1))
  )
    return finish(40, "cannot read integration ancestry");
  const targetAncestor = targetAncestry?.status === 0;
  const shaAncestor = shaAncestry?.status === 0;
  const refsVerdict = judgeIntegrateRefs(
    localExists,
    originExists,
    targetAncestor,
    shaAncestor,
  );
  if (refsVerdict.kind === "stop")
    return finish(refsVerdict.code, refsVerdict.reason);
  if (refsVerdict.kind === "already")
    return finish(0, `already integrated ${sha} into ${target}`);
  const worktrees = await git(["worktree", "list", "--porcelain", "-z"]);
  if (worktrees.status !== 0) return finish(40, "cannot read worktrees");
  let path: string | undefined;
  let checkout: string | undefined;
  for (const item of worktrees.stdout.split("\0")) {
    if (item.startsWith("worktree ")) path = item.slice(9);
    if (item === `branch ${localRef}`) checkout = path;
  }
  let update;
  if (checkout !== undefined) {
    const status = await git([
      "-C",
      checkout,
      "status",
      "--porcelain",
      "--untracked-files=all",
    ]);
    if (status.status !== 0)
      return finish(40, "cannot read integration worktree status");
    const worktreeVerdict = judgeIntegrateWorktree(status.stdout === "");
    if (worktreeVerdict.kind === "stop")
      return finish(worktreeVerdict.code, worktreeVerdict.reason);
    const branch = await git(["-C", checkout, "symbolic-ref", "HEAD"]);
    if (branch.status !== 0 || branch.stdout.trim() !== localRef)
      return finish(30, "integration worktree changed branch");
    update = await git([
      "-C",
      checkout,
      "merge",
      "--ff-only",
      "--no-overwrite-ignore",
      sha,
    ]);
  } else {
    update = await git(["fetch", ".", `${sha}:${localRef}`]);
  }
  if (update.status !== 0)
    return finish(
      30,
      `git refused update: ${(update.stderr || update.stdout).split(/\r?\n/)[0] || "unknown error"}`,
    );
  let ahead = `no origin/${target}`;
  if (originExists) {
    const count = await git([
      "rev-list",
      "--count",
      `${originRef}..${localRef}`,
    ]);
    if (count.status !== 0 || !/^\d+\s*$/.test(count.stdout))
      return finish(40, "cannot count commits ahead of origin");
    ahead = `${count.stdout.trim()} ahead of origin/${target}`;
  }
  return finish(
    0,
    `integrated ${sha} into ${target}; ${ahead}; push: ${gitIn(deps.repoDir)} push origin ${localRef}:${localRef}`,
  );
}

// --- land ------------------------------------------------------------------

// The only git processes `land` may start: reads that change no state. A call
// outside this list is a bug here, and fails the run instead of starting it.
const GIT_READ_FORMS: readonly (readonly string[])[] = [
  ["remote", "get-url", "--push", "origin"],
  ["rev-parse", "HEAD"],
  ["symbolic-ref", "-q", "HEAD"],
  ["config", "--get-regexp"],
  ["cat-file", "-e"],
  ["merge-base", "--is-ancestor"],
  ["rev-list", "--min-parents=2"],
  ["diff-tree", "-r", "--no-renames", "--name-only", "-z"],
];
const RULES_PAGES_MAX = 30;
const RULES_PER_PAGE = 100;
const URL_REWRITE_KEYS = "^url\\..*\\.(insteadof|pushinsteadof)$";

/** A real git bound to `cwd`. No prompt, no optional lock, a fixed locale. */
export function createGit(cwd: string): Git {
  return (args) =>
    new Promise((resolvePromise) => {
      execFile(
        "git",
        args,
        {
          cwd,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          timeout: PER_CALL_TIMEOUT_MS,
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            GIT_OPTIONAL_LOCKS: "0",
            LC_ALL: "C",
          },
        },
        (error, stdout, stderr) => {
          const code = (error as { code?: unknown } | null)?.code;
          resolvePromise({
            status: error === null ? 0 : typeof code === "number" ? code : null,
            stdout,
            stderr,
          });
        },
      );
    });
}

function gitReadAllowed(args: readonly string[]): boolean {
  return GIT_READ_FORMS.some((form) =>
    form.every((part, i) => args[i] === part),
  );
}

async function readBranchRuleTypes(gh: Gh, repo: RepoInfo): Promise<string[]> {
  const types: string[] = [];
  for (let page = 1; page <= RULES_PAGES_MAX; page++) {
    const body = await ghJson(
      gh,
      [
        "api",
        `repos/${repo.nameWithOwner}/rules/branches/${repo.defaultBranch}?per_page=${RULES_PER_PAGE}&page=${page}`,
      ],
      "reading the branch rules",
    );
    if (!Array.isArray(body)) {
      throw new FetchError("the branch rules answered an unexpected shape");
    }
    for (const rule of body) {
      const type = dig(rule, "type");
      if (typeof type !== "string") {
        throw new FetchError("a branch rule answered an unexpected shape");
      }
      types.push(type);
    }
    if (body.length < RULES_PER_PAGE) return types;
  }
  throw new FetchError("the branch rules have more pages than are read");
}

/** The classic protection: 200 is judged, a 404 that says so is no rule, the rest is unreadable. */
async function readClassicProtection(
  gh: Gh,
  repo: RepoInfo,
): Promise<RuleJudgement & { hidden: boolean }> {
  const result = await gh([
    "api",
    `repos/${repo.nameWithOwner}/branches/${repo.defaultBranch}/protection`,
  ]);
  if (result.status === 0) {
    return {
      ...judgeClassicProtection(
        parseJson(result.stdout, "reading the branch protection"),
      ),
      hidden: false,
    };
  }
  const text = `${result.stderr}${result.stdout}`;
  if (/HTTP 404/.test(text) && /Branch not protected/.test(text)) {
    return { verdict: { kind: "ok" }, linear: false, hidden: false };
  }
  if (isClassicProtectionHidden(text)) {
    return { verdict: { kind: "ok" }, linear: false, hidden: true };
  }
  throw new FetchError(
    `reading the branch protection failed: ${result.stderr.trim().slice(0, 200)}`,
  );
}

async function readRemoteHead(gh: Gh, repo: RepoInfo): Promise<string> {
  const body = await ghJson(
    gh,
    ["api", `repos/${repo.nameWithOwner}/branches/${repo.defaultBranch}`],
    "reading the default branch head",
  );
  const sha = dig(body, "commit", "sha");
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new FetchError("the default branch head was not a commit id");
  }
  return sha;
}

/**
 * Judges a direct push of `sha`; it pushes nothing. Nine steps in the order of
 * the spec, each reading only what the steps before it let through. A pass
 * prints the `git push` for the agent to start unchanged (32).
 */
async function runLand(
  deps: DeliveryPolicyCliDeps,
  sha: string,
): Promise<number> {
  const say = (line: string) => deps.out(`${sanitizeLine(line)}\n`);
  const finish = (code: number, reason: string) => {
    if (SKILL_NOTE_EXITS.has(code)) say(SKILL_NOTE_LINE);
    say(`delivery-policy: ${code}: ${reason}`);
    return code;
  };
  const gh: Gh = withAuthCheck((args, options) =>
    deps.gh(args, { ...options, timeoutMs: PER_CALL_TIMEOUT_MS }),
  );
  const git: Git = async (args) => {
    if (!gitReadAllowed(args)) {
      throw new FetchError("an unexpected git call was refused");
    }
    return deps.git(args);
  };
  const stopped = (verdict: LandVerdict): number | null =>
    verdict.kind === "stop" ? finish(verdict.code, verdict.reason) : null;
  const gitOut = async (args: string[], what: string): Promise<string> => {
    const result = await git(args);
    if (result.status !== 0) throw new FetchError(`${what} failed`);
    return result.stdout;
  };

  try {
    const resolved = await resolveRepo(gh);
    if (!resolved.ok) return finish(40, resolved.reason);
    const { repo } = resolved;

    // 1. ledger
    const ledger = readLedger(deps.home);
    const ledgerVerdict = decideLandLedger(ledger, repo);
    if (ledgerVerdict.kind === "stop") {
      for (const line of invalidLines(ledger, deps.home)) say(line);
      return finish(ledgerVerdict.code, ledgerVerdict.reason);
    }
    // 2. owner
    const early =
      stopped(
        decideLandOwner(
          await readViewer(gh),
          repo,
          readDeliveryPolicyOrgs(deps.home),
        ),
      ) ??
      // The name is used in API paths below, so it is checked before the first.
      stopped(judgeLandBranchName(repo.defaultBranch));
    if (early !== null) return early;

    // 3. rules, 4. classic protection
    const rules = judgeBranchRules(await readBranchRuleTypes(gh, repo));
    const rulesStop = stopped(rules.verdict);
    if (rulesStop !== null) return rulesStop;
    const classic = await readClassicProtection(gh, repo);
    const classicStop = stopped(classic.verdict);
    if (classicStop !== null) return classicStop;
    const linear = rules.linear || classic.linear;

    // 5. origin push URL
    const urlOut = await git(["remote", "get-url", "--push", "origin"]);
    if (urlOut.status !== 0) {
      return finish(40, "git remote get-url --push origin failed");
    }
    const parsedUrl = parsePushUrl(urlOut.stdout);
    if (!parsedUrl.ok) return finish(40, parsedUrl.reason);
    const urlStop = stopped(judgePushUrlRepo(parsedUrl.value, repo));
    if (urlStop !== null) return urlStop;
    const { url } = parsedUrl.value;

    // 6. HEAD
    const headOut = (
      await gitOut(["rev-parse", "HEAD"], "git rev-parse HEAD")
    ).trim();
    if (!/^[0-9a-f]{40}$/.test(headOut)) {
      return finish(40, "git rev-parse HEAD answered no commit id");
    }
    const symbolic = await git(["symbolic-ref", "-q", "HEAD"]);
    let branch: string | null;
    if (symbolic.status === 0) {
      const ref = symbolic.stdout.trim();
      branch = ref.startsWith("refs/heads/")
        ? ref.slice("refs/heads/".length)
        : null;
    } else if (symbolic.status === 1) {
      branch = null;
    } else {
      return finish(40, "git symbolic-ref HEAD failed");
    }
    const headStop = stopped(
      judgeLandHead({
        sha,
        headSha: headOut,
        branch,
        defaultBranch: repo.defaultBranch,
      }),
    );
    if (headStop !== null) return headStop;

    // 8. ancestry, history, paths (7, the name, was checked with step 2)
    const remoteHead = await readRemoteHead(gh, repo);
    const known = await git(["cat-file", "-e", `${remoteHead}^{commit}`]);
    if (known.status !== 0) {
      return finish(
        40,
        `the default branch head is not in this repo; ${LAND_STALE_HINT}`,
      );
    }
    let ancestor = false;
    if (sha !== remoteHead) {
      const ancestry = await git([
        "merge-base",
        "--is-ancestor",
        remoteHead,
        sha,
      ]);
      if (ancestry.status === 0) ancestor = true;
      else if (ancestry.status !== 1) {
        return finish(40, "git merge-base --is-ancestor failed");
      }
    }
    const ancestryStop = stopped(
      judgeLandAncestry({ sha, remoteHead, ancestor }),
    );
    if (ancestryStop !== null) return ancestryStop;
    const merges = linear
      ? (
          await gitOut(
            ["rev-list", "--min-parents=2", "-n", "1", `${remoteHead}..${sha}`],
            "git rev-list",
          )
        ).trim() !== ""
      : false;
    const paths = (
      await gitOut(
        [
          "diff-tree",
          "-r",
          "--no-renames",
          "--name-only",
          "-z",
          remoteHead,
          sha,
        ],
        "git diff-tree",
      )
    )
      .split("\0")
      .filter((path) => path !== "");
    const diffStop = stopped(
      judgeLandDiff({ linear, hasMergeCommit: merges, paths }),
    );
    if (diffStop !== null) return diffStop;

    // 9. URL rewrite rules
    const rewrites = await git(["config", "--get-regexp", URL_REWRITE_KEYS]);
    const rewriteStop = stopped(judgeUrlRewrites(rewrites, url));
    if (rewriteStop !== null) return rewriteStop;

    // The push line must stay the command alone, so the note is its own line:
    // a rule set only in the classic protection shows up as a rejected push.
    if (classic.hidden) {
      say(
        `delivery-policy: note: ${CLASSIC_HIDDEN_NOTE}; if GitHub rejects the push as a protected branch, that rule is the likely reason`,
      );
    }
    return finish(
      32,
      buildLandPushLine(url, sha, repo.defaultBranch, deps.repoDir),
    );
  } catch (error) {
    if (error instanceof GhAuthClosedError)
      return finish(13, `gh-auth closed: ${error.message}`);
    return finish(
      40,
      error instanceof FetchError
        ? error.message
        : `unexpected failure: ${String(error).slice(0, 200)}`,
    );
  }
}

type Gathered =
  | { mode: "merge"; state: MergeState }
  | { mode: "wait"; state: WaitState };

/**
 * The waiting loop of `merge` and `wait`. They differ in what they gather and
 * judge, and in what they do when the checks are green: `merge` may start
 * `gh pr merge` (never for a protected path), `wait` never does and reads no
 * ledger. Everything else (reads, retries, budget, deadline, interruption)
 * is this one loop.
 */
async function runLoop(
  deps: DeliveryPolicyCliDeps,
  prNumber: number,
  mode: "merge" | "wait",
): Promise<number> {
  const say = (line: string) => deps.out(`${sanitizeLine(line)}\n`);
  // Set by the latest round that read the required checks. Only the stops get
  // the note: 31 must stay a command to start, and 0, 10 and 11 are no stop.
  let classicHidden = false;
  const finish = (code: number, reason: string) => {
    const noted =
      classicHidden &&
      (code === 12 || code === 30 || code === 33 || code === 40)
        ? `${reason}; ${CLASSIC_HIDDEN_NOTE}`
        : reason;
    if (SKILL_NOTE_EXITS.has(code)) say(SKILL_NOTE_LINE);
    say(`delivery-policy: ${code}: ${noted}`);
    return code;
  };
  const startedAt = deps.monotonic();
  const deadline = startedAt + CALL_WAIT_LIMIT_MS;
  let waitKey: string | undefined;
  // Every gh call is bounded by what is left of this call's time, so a slow
  // gh cannot carry one run past the deadline with no code and no reason.
  const bounded: Gh = withAuthCheck(async (args, options) => {
    // The monotonic clock has fractional milliseconds, and execFile rejects a
    // timeout that is not an integer, so the remaining time is floored here.
    const remaining = Math.floor(deadline - deps.monotonic());
    if (remaining < 1) throw new DeadlineError();
    return deps.gh(args, {
      ...options,
      timeoutMs: Math.min(PER_CALL_TIMEOUT_MS, remaining),
    });
  });
  // Reads stop at an abort. `gh pr merge` uses `bounded` instead: once it is
  // started it is left to finish, because stopping it would leave no way to
  // tell whether the PR was merged.
  const gh: Gh = async (args, options) => {
    if (deps.signal.aborted) throw new InterruptedError();
    return bounded(args, options);
  };
  try {
    const resolved = await resolveRepo(gh);
    if (!resolved.ok) return finish(40, resolved.reason);
    const { repo } = resolved;

    // A PR number alone fits any repo, so the caller is told which one this is.
    say(`delivery-policy: target: ${repo.nameWithOwner}#${prNumber}`);

    // Printed once, from the ledger as it is at the start. Whether the scope
    // still allows a merge is judged every round below. `wait` reads no ledger.
    if (mode === "merge") {
      const startLedger = readLedger(deps.home);
      const recorded = startLedger.latest.get(repo.nameWithOwner);
      if (recorded !== undefined) {
        say(
          `delivery-policy: scope ${recorded.scope} recorded ${formatRecordedDate(recorded.at)}; to change it run ~/.local/bin/delivery-policy ask`,
        );
      }
    }

    const viewer = mode === "merge" ? await readViewer(gh) : "";
    let baseSha: string | undefined;
    let failedRounds = 0;
    let titleShown = false;
    for (;;) {
      let gathered: Gathered;
      try {
        const head = await readHead(gh, repo, prNumber);
        baseSha ??= head.sha;
        waitKey = `${repo.nameWithOwner}#${prNumber}@${baseSha}`;
        // Before MERGED: a PR merged at another head is not the one this call
        // was asked about, and the caller's rerun then sees the new head.
        if (head.sha !== baseSha) {
          return finish(
            11,
            `head changed from ${baseSha.slice(0, 12)} to ${head.sha.slice(0, 12)}`,
          );
        }
        // Before the ledger: this call merges nothing here, so a scope
        // narrowed after someone else's merge must not turn it into a 20.
        if (head.state === "MERGED") {
          return finish(0, alreadyMergedReason(baseSha));
        }

        // Read again every round: a wait of up to 20 minutes is long enough
        // for the scope to be narrowed, and that must stop the merge at the
        // next round, not after the wait. A read error is not retried; it is
        // the same stop decideLedger gives anywhere else.
        let ledger: Ledger | undefined;
        if (mode === "merge") {
          ledger = readLedger(deps.home);
          const ledgerDecision = decideLedger(ledger, repo);
          if (ledgerDecision.kind === "stop") {
            for (const line of invalidLines(ledger, deps.home)) say(line);
            return finish(ledgerDecision.code, ledgerDecision.reason);
          }
        }

        const { info: pr, title } = await readPr(gh, repo, prNumber);
        if (!titleShown) {
          say(`delivery-policy: title: ${title}`);
          titleShown = true;
        }
        const required = await readRequiredContexts(gh, repo, pr.baseRefName);
        classicHidden = required.classicHidden;
        const requiredContexts = required.contexts;
        const { checkRuns, statusContexts } = await readCommitChecks(
          gh,
          repo,
          baseSha,
        );
        const files =
          mode === "merge"
            ? await readChangedFiles(gh, repo, prNumber, pr.changedFiles)
            : [];

        const after = await readHead(gh, repo, prNumber);
        if (after.sha !== baseSha) {
          return finish(
            11,
            `head changed from ${baseSha.slice(0, 12)} to ${after.sha.slice(0, 12)}`,
          );
        }

        // After the head comparison, so another head stays an 11. The PR was
        // merged between the reads of this round (typically by an overlapping
        // call): that is the answer 0, not "PR state is MERGED".
        if (after.state === "MERGED") {
          return finish(0, alreadyMergedReason(baseSha));
        }

        gathered =
          mode === "merge" && ledger !== undefined
            ? {
                mode,
                state: {
                  ledger,
                  repo,
                  viewer,
                  pr,
                  // Read each round like the ledger: the user may take an
                  // org out while a merge waits.
                  deliveryPolicyOrgs: readDeliveryPolicyOrgs(deps.home),
                  files,
                  requiredContexts,
                  checkRuns,
                  statusContexts,
                  elapsedMs: deps.monotonic() - startedAt,
                },
              }
            : {
                mode: "wait",
                state: {
                  repo,
                  pr,
                  requiredContexts,
                  checkRuns,
                  statusContexts,
                },
              };
      } catch (error) {
        // Every read error is retried a few times without telling its kind:
        // gh's output cannot separate an expired login or a rate limit from a
        // blip. DeadlineError is not a read error and ends the call below.
        if (!(error instanceof FetchError)) throw error;
        failedRounds++;
        // Same order as the wait branch below. The budget is only peeked at:
        // recording a first wait from here would start the 20 minutes before
        // anything waited, and leave a record behind an exit 40.
        if (baseSha !== undefined) {
          const firstWait = peekFirstWaitMs(
            deps.home,
            `${repo.nameWithOwner}#${prNumber}@${baseSha}`,
            deps.now(),
          );
          if (
            firstWait !== undefined &&
            deps.now() - firstWait >= TOTAL_WAIT_BUDGET_MS
          ) {
            return finish(
              12,
              `${error.message}; the wait budget of ${TOTAL_WAIT_BUDGET_MS / 60_000} minutes for this head is used up`,
            );
          }
        }
        // Before the count: a gh cut short by the deadline arrives here as a
        // FetchError, and that is no failed read.
        if (deps.monotonic() + WAIT_INTERVAL_MS >= deadline) {
          return finish(10, `${error.message}; run the same command again`);
        }
        if (failedRounds >= MAX_FAILED_ROUNDS) {
          return finish(40, error.message);
        }
        if (deps.signal.aborted) return finish(10, INTERRUPTED_REASON);
        say(
          `delivery-policy: waiting: transient error (${failedRounds}/${MAX_FAILED_ROUNDS}): ${error.message}`,
        );
        await deps.sleep(WAIT_INTERVAL_MS, deps.signal);
        continue;
      }
      failedRounds = 0;

      const decision =
        gathered.mode === "merge"
          ? decideMerge(gathered.state)
          : decideWait(gathered.state);
      if (decision.kind === "stop") {
        if (gathered.mode === "merge") {
          for (const line of invalidLines(gathered.state.ledger, deps.home)) {
            say(line);
          }
        }
        return finish(decision.code, decision.reason);
      }
      if (gathered.mode === "wait" && decision.kind === "ready") {
        return finish(0, `required checks passed at ${baseSha}`);
      }
      if (decision.kind === "wait") {
        const key = `${repo.nameWithOwner}#${prNumber}@${baseSha}`;
        const waited = deps.now() - firstWaitMs(deps.home, key, deps.now());
        if (waited >= TOTAL_WAIT_BUDGET_MS) {
          return finish(
            12,
            `${decision.reason}; the wait budget of ${TOTAL_WAIT_BUDGET_MS / 60_000} minutes for this head is used up`,
          );
        }
        const elapsed = deps.monotonic() - startedAt;
        if (deps.monotonic() + WAIT_INTERVAL_MS >= deadline) {
          return finish(10, `${decision.reason}; run the same command again`);
        }
        if (deps.signal.aborted) return finish(10, INTERRUPTED_REASON);
        say(
          `delivery-policy: waiting: ${decision.reason} (${Math.round(elapsed / 1000)}s)`,
        );
        await deps.sleep(WAIT_INTERVAL_MS, deps.signal);
        continue;
      }

      // Only `merge` gets here, with a decision of merge or confirm.
      if (gathered.mode !== "merge") {
        return finish(40, "unexpected decision in wait");
      }
      // Narrowing the scope while waiting must stop the merge: only the
      // ledger is re-read, everything else stays as judged above.
      const last = decideMerge({
        ...gathered.state,
        ledger: readLedger(deps.home),
      });
      if (last.kind === "confirm") {
        // The invariant: no gh pr merge for a protected PR. The command goes
        // first so the 500 character cut can only remove the paths, and the
        // sha is the head this call waited on, which --match-head-commit pins.
        return finish(
          31,
          `gh pr merge ${prNumber} -R ${repo.nameWithOwner} --merge --match-head-commit ${baseSha}; base ${gathered.state.pr.baseRefName}; touches ${last.paths.join(", ")}`,
        );
      }
      if (last.kind !== "merge") {
        if (last.kind === "stop") return finish(last.code, last.reason);
        return finish(40, last.reason);
      }
      // Not enough time left for gh pr merge to finish inside its own timeout:
      // starting it would let the deadline cut it short. No promise that a
      // rerun merges; checks and the ledger are judged again.
      if (deadline - deps.monotonic() < PER_CALL_TIMEOUT_MS) {
        return finish(10, DEADLINE_REASON);
      }
      // Last, to leave the shortest gap between this check and the start.
      if (deps.signal.aborted) return finish(10, INTERRUPTED_REASON);
      // Only this call carries GH_AUTH_CALLER: the gh wrapper (gh-auth spec
      // K9) lets a used-org merge through without the one-time value when
      // it comes from here, after the ledger and check gates above.
      const merged = await bounded(
        [
          "pr",
          "merge",
          String(prNumber),
          "-R",
          repo.nameWithOwner,
          "--merge",
          "--match-head-commit",
          baseSha,
        ],
        { env: { GH_AUTH_CALLER: GH_AUTH_MERGE_CALLER } },
      );
      // The gh wrapper (gh-auth) refuses an AI's merge where the user's
      // approval is needed, before gh runs: hand it back like a protected
      // path, with the command that asks the user through the approval hook.
      // The CLI does not know why approval is needed (company org or an owner
      // the wrapper could not read), so the reason stays generic.
      if (
        merged.status === GH_APPROVAL_REQUIRED_EXIT &&
        merged.stderr.includes(GH_APPROVAL_REQUIRED_TAG)
      ) {
        return finish(
          31,
          `GH_APPROVED=1 gh pr merge ${prNumber} -R ${repo.nameWithOwner} --merge --match-head-commit ${baseSha}; base ${gathered.state.pr.baseRefName}; reason approval-required`,
        );
      }
      if (merged.status !== 0) {
        const failure = `gh pr merge failed: ${merged.stderr.trim().slice(0, 200)}`;
        // A merge that went through can still exit non-zero (timeout, lost
        // connection). Read once more, straight from deps.gh: the deadline
        // wrapper refuses to run when the failure used up the time, which is
        // exactly when this answer is needed.
        let reread: HeadRead;
        try {
          reread = await readHead(
            (args, options) =>
              deps.gh(args, { ...options, timeoutMs: PER_CALL_TIMEOUT_MS }),
            repo,
            prNumber,
          );
        } catch (error) {
          if (!(error instanceof FetchError)) throw error;
          return finish(
            40,
            `${failure}; reading the PR again failed: ${error.message}`,
          );
        }
        if (reread.state === "MERGED" && reread.sha === baseSha) {
          return finish(0, alreadyMergedReason(baseSha));
        }
        if (reread.state === "OPEN" && merged.status === null) {
          // Not 10: "run it again" would be wrong for a PR that may be merged.
          return finish(
            40,
            "gh pr merge timed out and the merge state is unknown; check the PR, then run the command again",
          );
        }
        return finish(40, failure);
      }
      return finish(0, `merged #${prNumber} at ${baseSha.slice(0, 12)}`);
    }
  } catch (error) {
    if (error instanceof GhAuthClosedError) {
      if (waitKey !== undefined) {
        const entries = readWaitEntries(deps.home);
        delete entries[waitKey];
        writeWaitEntries(deps.home, entries);
      }
      return finish(13, `gh-auth closed: ${error.message}`);
    }
    if (error instanceof InterruptedError) {
      return finish(10, INTERRUPTED_REASON);
    }
    if (error instanceof DeadlineError) return finish(10, DEADLINE_REASON);
    return finish(
      40,
      error instanceof FetchError
        ? error.message
        : `unexpected failure: ${String(error).slice(0, 200)}`,
    );
  }
}

async function runWaitUnlock(deps: DeliveryPolicyCliDeps): Promise<number> {
  const deadline = deps.monotonic() + 1440 * 60_000;
  let lastLine: string | undefined;
  const finish = (code: number, reason: string) => {
    deps.out(`delivery-policy: ${code}: ${sanitizeLine(reason)}\n`);
    return code;
  };
  for (;;) {
    if (deps.signal.aborted) return finish(40, "wait-unlock interrupted");
    const remaining = Math.floor(deadline - deps.monotonic());
    if (remaining < 1)
      return finish(
        10,
        lastLine === undefined
          ? "gh-auth no answer before the deadline"
          : `gh-auth still closed: ${lastLine}`,
      );
    const result = await deps.gh(["repo", "view", "--json", "nameWithOwner"], {
      timeoutMs: Math.min(remaining, PER_CALL_TIMEOUT_MS),
      signal: deps.signal,
    });
    if (deps.signal.aborted) return finish(40, "wait-unlock interrupted");
    if (result.status === 0) return finish(0, "gh-auth open");
    const line = classifyGhAuthClosed(result);
    if (line !== undefined) lastLine = line;
    else if (!result.timedOut)
      return finish(
        40,
        `gh repo view failed: ${result.stderr.trim().slice(0, 200)}`,
      );
    const left = deadline - deps.monotonic();
    if (left > 0)
      await deps.sleep(Math.min(WAIT_INTERVAL_MS, left), deps.signal);
  }
}

/** Runs one command and returns its exit code; the caller sets `process.exitCode`. */
export async function runDeliveryPolicyCli(
  args: readonly string[],
  deps: DeliveryPolicyCliDeps,
): Promise<number> {
  const parsed = parseArgs(args);
  try {
    switch (parsed.kind) {
      case "help":
        deps.out(HELP_TEXT);
        return 0;
      case "usage":
        deps.err(USAGE_LINE);
        return 2;
      case "show":
        return await runShow({ ...deps, gh: withAuthCheck(deps.gh) });
      case "ask":
        return await runAsk({ ...deps, gh: withAuthCheck(deps.gh) });
      case "sync":
        return await runSync({ ...deps, gh: withAuthCheck(deps.gh) });
      case "wait-unlock":
        return await runWaitUnlock(deps);
      case "land":
        return runLand(deps, parsed.sha);
      case "integrate":
        return await runIntegrate(deps, parsed.sha, parsed.target);
      case "merge":
        return runLoop(deps, parsed.pr, "merge");
      case "wait":
        return runLoop(deps, parsed.pr, "wait");
    }
  } catch (error) {
    if (!(error instanceof GhAuthClosedError)) throw error;
    deps.out(`${SKILL_NOTE_LINE}\n`);
    deps.out(
      `delivery-policy: 13: gh-auth closed: ${sanitizeLine(error.message)}\n`,
    );
    return 13;
  }
}

export type ResolvedCliDeps =
  | { ok: true; deps: DeliveryPolicyCliDeps; args: string[] }
  | { ok: false; exitCode: 2 | 40; error: string };

function isAbsoluteDirectory(path: string): boolean {
  if (!path.startsWith("/")) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Called from the entry point only. The wrapper puts `--cwd <dir>` first;
 * the rest is the command, validated by runDeliveryPolicyCli, after a
 * trailing `--repo-dir=` was taken off it to replace `--cwd`. The home is the passwd entry's, so a changed HOME moves neither the ledger nor the
 * waits file.
 */
export function resolveCliDeps(
  argv: readonly string[],
  signal: AbortSignal = new AbortController().signal,
  homeOverride?: string,
): ResolvedCliDeps {
  if (argv[0] !== "--cwd" || argv[1] === undefined) {
    return {
      ok: false,
      exitCode: 2,
      error: "--cwd <dir> is required (the wrapper passes it)",
    };
  }
  const last = argv.length > 2 ? argv.at(-1) : undefined;
  const hasRepoDir = last?.startsWith(REPO_DIR_FLAG) === true;
  const args = hasRepoDir ? argv.slice(2, -1) : argv.slice(2);
  let repoDir: string | undefined;
  if (last !== undefined && hasRepoDir) {
    const dir = parseRepoDirArg(last);
    if (dir === null) {
      return {
        ok: false,
        exitCode: 2,
        error:
          "--repo-dir must be an absolute path of letters, digits and ._/@+- only",
      };
    }
    repoDir = dir;
  }
  if (!isAbsoluteDirectory(argv[1])) {
    return {
      ok: false,
      exitCode: 2,
      error: `--cwd is not an absolute existing directory: ${argv[1]}`,
    };
  }
  if (repoDir !== undefined && !isAbsoluteDirectory(repoDir)) {
    return {
      ok: false,
      exitCode: 2,
      error: `--repo-dir is not an existing directory: ${repoDir}`,
    };
  }
  const cwd = repoDir ?? argv[1];
  // Claude's answer is recorded by a hook that rebuilds the question from the
  // session's own repo; a question about another repo would be answered by the
  // user and then thrown away.
  if (
    repoDir !== undefined &&
    args[0] === "ask" &&
    process.env.CODEX_THREAD_ID === undefined
  ) {
    return {
      ok: false,
      exitCode: 2,
      error:
        "ask does not take --repo-dir in Claude Code: the answer is recorded only for the session's own repo; the user runs ask in a session started in that repo",
    };
  }
  const home = homeOverride ?? passwdHome();
  if (home === null) {
    return { ok: false, exitCode: 40, error: "cannot determine passwd home" };
  }
  let codexSession: CodexSession | undefined;
  let codexSessionError: string | undefined;
  if (
    (args[0] === "ask" || args[0] === "sync") &&
    process.env.CODEX_THREAD_ID !== undefined
  ) {
    try {
      codexSession = resolveCodexSession({
        threadId: process.env.CODEX_THREAD_ID,
        codexHome: join(home, ".codex"),
      });
    } catch (error) {
      codexSessionError = `Codex session could not be verified: ${String(error)}`;
    }
  }
  return {
    ok: true,
    args,
    deps: {
      home,
      ...(repoDir === undefined ? {} : { repoDir }),
      ...(codexSession === undefined ? {} : { codexSession }),
      ...(codexSessionError === undefined ? {} : { codexSessionError }),
      gh: createGh(cwd, home),
      git: createGit(cwd),
      now: () => Date.now(),
      monotonic: () => performance.now(),
      sleep: abortableSleep,
      signal,
      out: (text) => void process.stdout.write(text),
      err: (text) => void process.stderr.write(text),
    },
  };
}

const INTERRUPT_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

/**
 * The whole entry: returns the exit code, the caller sets `process.exitCode`.
 * `options.home` exists for the process tests, which need a ledger of their
 * own; the real entry never passes it.
 */
export async function runCliMain(
  argv: readonly string[],
  options: { home?: string } = {},
): Promise<number> {
  // Help is answered before resolveCliDeps so it needs neither --cwd nor a
  // passwd home; the wrapper's `--cwd <dir> --help` reaches the same text
  // through runDeliveryPolicyCli.
  if (isHelpRequest(argv)) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  const controller = new AbortController();
  const resolved = resolveCliDeps(argv, controller.signal, options.home);
  if (!resolved.ok) {
    process.stderr.write(`delivery-policy: ${resolved.error}\n`);
    return resolved.exitCode;
  }
  if (
    resolved.args[0] === "merge" ||
    resolved.args[0] === "wait" ||
    resolved.args[0] === "wait-unlock"
  ) {
    // Registered before the first await, with `on`: a handler replaces the
    // default exit, so a second signal must not bring it back while a gh pr
    // merge is still being waited for. The handler only aborts; the loop
    // decides how to stop (no process.exit, see docs/decisions/0002).
    for (const name of INTERRUPT_SIGNALS) {
      process.on(name, () => controller.abort());
    }
    // A signal can come with the reader of stdout already gone; the final
    // line then has nowhere to go, and EPIPE must not turn exit 10 into a crash.
    process.stdout.on("error", () => {});
  }
  return runDeliveryPolicyCli(resolved.args, resolved.deps);
}

if (import.meta.main) {
  // Not process.exit(): see docs/decisions/0002 (no-process-exit under hooks/).
  process.exitCode = await runCliMain(process.argv.slice(2));
}
