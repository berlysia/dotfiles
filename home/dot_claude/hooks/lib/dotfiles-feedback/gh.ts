import { execFile } from "node:child_process";
import { join } from "node:path";
import {
  sanitize,
  COMPACTION_EXTRA_PATTERNS,
  loadRedactList,
} from "../redact-secrets.ts";
import { stripInvisible } from "../invisible-chars.ts";
import type { FeedbackError } from "./cache.ts";
import type { FeedbackDeps, GhRunResult } from "./deps.ts";
import {
  parseMarker,
  type IssueComment,
  type IssueSummary,
  type MarkerResult,
  type renderIssue,
} from "./issue-body.ts";
import {
  LEGACY_PERSONAL_FEEDBACK_PROFILE,
  PERSONAL_DESTINATION_ID,
  PERSONAL_FEEDBACK_REPO,
} from "../agent-collection/types.ts";
import {
  DAY_MS,
  FEEDBACK_LABEL,
  FEEDBACK_LABELS,
  FEEDBACK_REPO,
  FEEDBACK_OWNER,
  FEEDBACK_KINDS,
  GH_PAGE_SIZE,
  GH_TIMEOUT_MS,
  PUBLIC_REPO,
} from "./constants.ts";

export type GhResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: FeedbackError; permanent: boolean; message: string };
// 実際の gh 呼び出しに渡す環境。明示宛先では選択した token-env を固定し、
// 資格情報が無ければ「呼ばずに」停止する（legacy 経路へ fallback しない）。
export type GhEnvironmentCheck =
  | { ok: true; env: Record<string, string> }
  | { ok: false; error: FeedbackError; message: string };

export type GhDeps = Pick<FeedbackDeps, "home" | "repo" | "runGh"> & {
  /** 宛先。省略時は従来の個人用 repo（deps.repo）を使う。 */
  destination?: FeedbackDestination;
  /** 明示宛先の書き込み前確認。J1 の verifyDestination を包んだものを渡す。 */
  verify?: () => Promise<GhResult<void>>;
  /** 明示宛先の環境。全ての API 呼び出しに同じ値を使う。 */
  environment?: () => GhEnvironmentCheck;
};

// 保存先の同一性。id・repo・policyHash は設定から決まり、actor は認証済みの
// 書き込み主体で repo の owner とは別（org では一致しない）。publicRepo は
// 公開先を明示できる宛先だけが持つ（J1 の設定 schema には公開先が無い）。
export type FeedbackDestination = {
  id: string;
  host: string;
  owner: string;
  /** `gh api repos/<apiRepo>` と `--repo` に渡す owner/repo。 */
  apiRepo: string;
  /** 封筒と設定の正規形 host/owner/repo。 */
  canonicalRepo: string;
  authProfile: string;
  policyHash: string;
  /** creator フィルタに使う認証済み actor。repo の owner ではない。 */
  actor: string;
  /** 組み込み personal feedback だけ true（legacy 認証と公開先を持つ）。 */
  legacy: boolean;
  /** 明示設定の公開先。明示宛先は常に null（公開へ昇格しない）。 */
  publicRepo: string | null;
};

/** repo を指定しない呼び出しの従来動作。組み込み personal feedback と同じ。 */
export function legacyFeedbackDestination(
  apiRepo: string = FEEDBACK_REPO,
): FeedbackDestination {
  return {
    id: PERSONAL_DESTINATION_ID,
    host: "github.com",
    owner: FEEDBACK_OWNER,
    apiRepo,
    canonicalRepo: PERSONAL_FEEDBACK_REPO,
    authProfile: LEGACY_PERSONAL_FEEDBACK_PROFILE,
    policyHash: "",
    actor: FEEDBACK_OWNER,
    legacy: true,
    publicRepo: PUBLIC_REPO,
  };
}
export type FeedbackIssue = IssueSummary & { marker: MarkerResult };
export type PublicIssue = {
  number: number;
  state: string;
  body: string;
  user: string;
};
const TRIAGE_LABELS = ["triaged:issue", "triaged:plan", "triaged:reject"];
const SINCE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const isIssueNumber = (value: number) =>
  Number.isSafeInteger(value) && value > 0;
const ISSUE_JQ =
  "{number, state, title, body, user: .user.login, labels: [.labels[].name], updatedAt: .updated_at, pull_request: (.pull_request != null)}";
type RawIssue = {
  number: number;
  state: string;
  title: string;
  body: string | null;
  user: string;
  labels: string[];
  updatedAt: string;
  pull_request: boolean;
};
function toFeedbackIssue(value: RawIssue | null): FeedbackIssue | null {
  if (
    !value ||
    !isIssueNumber(value.number) ||
    typeof value.state !== "string" ||
    typeof value.title !== "string" ||
    !(value.body === null || typeof value.body === "string") ||
    typeof value.user !== "string" ||
    !Array.isArray(value.labels) ||
    !value.labels.every((label) => typeof label === "string") ||
    typeof value.updatedAt !== "string" ||
    typeof value.pull_request !== "boolean"
  )
    return null;
  const body = value.body ?? "";
  return {
    number: value.number,
    state: value.state,
    title: value.title,
    body,
    user: value.user,
    labels: value.labels,
    updatedAt: value.updatedAt,
    pullRequest: value.pull_request,
    marker: parseMarker(body),
  };
}
const envKeys = [
  "PATH",
  "LANG",
  "LC_ALL",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
  "HTTPS_PROXY",
  "NO_PROXY",
] as const;
export function ghEnvironment(
  home: string,
  parent = process.env,
): Record<string, string> {
  const env: Record<string, string> = { HOME: home };
  for (const key of envKeys)
    if (parent[key] !== undefined) env[key] = parent[key];
  return env;
}
export const runGh: FeedbackDeps["runGh"] = (argv, options) =>
  new Promise((resolve) => {
    const child = execFile(
      "gh",
      [...argv],
      {
        env: options.env,
        timeout: options.timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolve({
          code: error
            ? typeof error.code === "number"
              ? error.code
              : null
            : 0,
          stdout,
          stderr,
          ...(error && typeof error.code === "string"
            ? { spawnError: error.code }
            : {}),
          timedOut: error?.killed === true,
        });
      },
    );
    child.stdin?.on("error", () => {
      console.error("dotfiles-feedback: gh stdin failed");
    });
    child.stdin?.end(options.stdin);
  });
export const GH_TOKEN_PATTERNS = [
  /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g,
];
function failure(
  result: GhRunResult,
  creating: boolean,
  home: string,
): GhResult<never> {
  const error: FeedbackError =
    result.spawnError === "ENOENT"
      ? "gh-missing"
      : result.code === 4 ||
          /authentication|gh auth login|^gh-auth:/im.test(result.stderr)
        ? "auth"
        : result.timedOut ||
            /could not resolve|connection|timeout|TLS/i.test(result.stderr)
          ? "network"
          : "other";
  return {
    ok: false,
    error,
    permanent: creating && /HTTP 422/.test(result.stderr),
    message: sanitize(stripInvisible(result.stderr, { keepNewlines: false }), [
      ...COMPACTION_EXTRA_PATTERNS,
      ...GH_TOKEN_PATTERNS,
      ...loadRedactList(join(home, ".claude", "insight-distill-redact.txt")),
    ])
      .text.replace(/[A-Za-z0-9_-]{20,}/g, "[REDACTED]")
      .slice(0, 200),
  };
}
export function openGh(
  deps: GhDeps,
  timeoutMs: () => number = () => GH_TIMEOUT_MS,
) {
  const destination = deps.destination ?? legacyFeedbackDestination(deps.repo);
  const apiRepo = destination.apiRepo;
  const destinationOwner = destination.owner;
  const publicTargetMissing = (): GhResult<never> => ({
    ok: false,
    error: "other",
    permanent: true,
    message: "public target is not configured for this destination",
  });
  async function call(
    argv: string[],
    stdin?: string,
    creating = false,
  ): Promise<GhResult<string>> {
    const timeout = Math.min(GH_TIMEOUT_MS, timeoutMs());
    if (timeout <= 0)
      return {
        ok: false,
        error: "network",
        permanent: false,
        message: "deadline exceeded",
      };
    // 明示宛先は選択した資格情報だけを渡す。provider が無ければ gh を起動しない
    // （verify があっても、legacy の環境で読み書きさせない）。
    if (!destination.legacy && deps.environment === undefined)
      return {
        ok: false,
        error: "auth",
        permanent: false,
        message: "explicit destination requires environment",
      };
    const environment = deps.environment
      ? deps.environment()
      : { ok: true as const, env: ghEnvironment(deps.home) };
    if (!environment.ok)
      return {
        ok: false,
        error: environment.error,
        permanent: false,
        message: environment.message,
      };
    const result = await deps.runGh(argv, {
      ...(stdin === undefined ? {} : { stdin }),
      timeoutMs: timeout,
      env: environment.env,
    });
    return result.code === 0 && !result.spawnError && !result.timedOut
      ? { ok: true, value: result.stdout }
      : failure(result, creating, deps.home);
  }
  const malformed = (): GhResult<never> => ({
    ok: false,
    error: "other",
    permanent: false,
    message: "invalid gh response",
  });
  async function listFeedbackIssues(options: {
    repo: string;
    state: "open" | "closed" | "all";
    since?: string;
    creator: string;
  }): Promise<GhResult<FeedbackIssue[]>> {
    if (options.since !== undefined && !SINCE_PATTERN.test(options.since))
      return invalidArgument();
    const argv = [
      "api",
      "--method",
      "GET",
      "--paginate",
      `repos/${options.repo}/issues`,
      "-f",
      `state=${options.state}`,
      "-f",
      `labels=${FEEDBACK_LABEL}`,
      "-f",
      `creator=${options.creator}`,
      "-f",
      `per_page=${GH_PAGE_SIZE}`,
    ];
    if (options.since) argv.push("-f", `since=${options.since}`);
    argv.push("--jq", `.[] | ${ISSUE_JQ}`);
    const result = await call(argv);
    if (!result.ok) return result;
    try {
      const issues: FeedbackIssue[] = [];
      for (const line of result.value
        .split("\n")
        .filter((line) => line.trim())) {
        const issue = toFeedbackIssue(JSON.parse(line) as RawIssue | null);
        if (!issue) return malformed();
        if (!issue.pullRequest) issues.push(issue);
      }
      return { ok: true, value: issues };
    } catch {
      return malformed();
    }
  }
  const invalidArgument = (): GhResult<never> => ({
    ok: false,
    error: "other",
    permanent: false,
    message: "invalid argument",
  });
  async function viewFeedbackIssue(
    number: number,
  ): Promise<GhResult<FeedbackIssue>> {
    if (!isIssueNumber(number)) return invalidArgument();
    const result = await call([
      "api",
      "--method",
      "GET",
      `repos/${apiRepo}/issues/${number}`,
      "--jq",
      ISSUE_JQ,
    ]);
    if (!result.ok) return result;
    try {
      const issue = toFeedbackIssue(
        JSON.parse(result.value) as RawIssue | null,
      );
      return issue ? { ok: true, value: issue } : malformed();
    } catch {
      return malformed();
    }
  }
  async function listComments(
    number: number,
  ): Promise<GhResult<IssueComment[]>> {
    if (!isIssueNumber(number)) return invalidArgument();
    const result = await call([
      "api",
      "--method",
      "GET",
      "--paginate",
      `repos/${apiRepo}/issues/${number}/comments`,
      "-f",
      `per_page=${GH_PAGE_SIZE}`,
      "--jq",
      ".[] | {id, user: .user.login, body, createdAt: .created_at}",
    ]);
    if (!result.ok) return result;
    try {
      const comments: IssueComment[] = [];
      for (const line of result.value
        .split("\n")
        .filter((line) => line.trim())) {
        const value = JSON.parse(line) as {
          id: number;
          user: string;
          body: string | null;
          createdAt: string;
        } | null;
        if (
          !value ||
          !isIssueNumber(value.id) ||
          typeof value.user !== "string" ||
          !(value.body === null || typeof value.body === "string") ||
          typeof value.createdAt !== "string"
        )
          return malformed();
        comments.push({
          id: value.id,
          user: value.user,
          body: value.body ?? "",
          createdAt: value.createdAt,
        });
      }
      return { ok: true, value: comments };
    } catch {
      return malformed();
    }
  }
  async function listPublicIssues(
    since: string,
  ): Promise<GhResult<PublicIssue[]>> {
    if (!SINCE_PATTERN.test(since)) return invalidArgument();
    // 公開先は宛先ごとの明示設定がある場合だけ。明示宛先は公開しない。
    const publicRepo = destination.publicRepo;
    if (publicRepo === null) return publicTargetMissing();
    const result = await call([
      "api",
      "--method",
      "GET",
      "--paginate",
      `repos/${publicRepo}/issues`,
      "-f",
      "state=all",
      "-f",
      `creator=${destination.actor}`,
      "-f",
      `since=${since}`,
      "-f",
      `per_page=${GH_PAGE_SIZE}`,
      "--jq",
      ".[] | {number, state, body, user: .user.login, pull_request: (.pull_request != null)}",
    ]);
    if (!result.ok) return result;
    try {
      const issues: PublicIssue[] = [];
      for (const line of result.value
        .split("\n")
        .filter((line) => line.trim())) {
        const value = JSON.parse(line) as {
          number: number;
          state: string;
          body: string | null;
          user: string;
          pull_request: boolean;
        } | null;
        if (
          !value ||
          !isIssueNumber(value.number) ||
          typeof value.state !== "string" ||
          !(value.body === null || typeof value.body === "string") ||
          typeof value.user !== "string" ||
          typeof value.pull_request !== "boolean"
        )
          return malformed();
        if (!value.pull_request && value.user === destination.actor)
          issues.push({
            number: value.number,
            state: value.state,
            body: value.body ?? "",
            user: value.user,
          });
      }
      return { ok: true, value: issues };
    } catch {
      return malformed();
    }
  }
  return {
    async checkDestination(): Promise<GhResult<void>> {
      // 明示宛先は J1 の verifyDestination（認証源・host・本人性・private・owner・
      // 書き込み権限）で確かめる。legacy だけが下の従来検査を使う。
      if (deps.verify) return deps.verify();
      if (!destination.legacy)
        return {
          ok: false,
          error: "auth",
          permanent: false,
          message: "explicit destination requires verification",
        };
      // ADMIN on a personal repository is held only by its owner, so it stands
      // in for checking the signed-in login.
      const repo = await call([
        "repo",
        "view",
        apiRepo,
        "--json",
        "isPrivate,owner,viewerPermission",
      ]);
      if (!repo.ok) return repo;
      try {
        const view = JSON.parse(repo.value) as {
          isPrivate: boolean;
          owner: { login: string };
          viewerPermission: string;
        };
        // legacy（個人）は ADMIN と owner の一致まで求める。明示宛先は
        // J1 の verifyDestination を通るので、ここへは来ない。
        const permitted = destination.legacy
          ? view.viewerPermission === "ADMIN"
          : ["WRITE", "MAINTAIN", "ADMIN"].includes(view.viewerPermission);
        if (
          !permitted ||
          view.isPrivate !== true ||
          view.owner.login !== destinationOwner
        )
          return {
            ok: false,
            error: "not-private",
            permanent: false,
            message: "destination is not private or owned by the expected user",
          };
        return { ok: true, value: undefined };
      } catch {
        return malformed();
      }
    },
    async ensureLabels(): Promise<GhResult<void>> {
      for (const label of FEEDBACK_LABELS) {
        const result = await call([
          "label",
          "create",
          label,
          "--repo",
          apiRepo,
          "--force",
        ]);
        if (!result.ok) return result;
      }
      return { ok: true, value: undefined };
    },
    listFeedbackIssues,
    viewFeedbackIssue,
    listComments,
    listPublicIssues,
    async addComment(number: number, body: string): Promise<GhResult<void>> {
      if (!isIssueNumber(number)) return invalidArgument();
      const result = await call(
        [
          "issue",
          "comment",
          String(number),
          "--repo",
          apiRepo,
          "--body-file",
          "-",
        ],
        body,
      );
      return result.ok ? { ok: true, value: undefined } : result;
    },
    async addLabel(number: number, label: string): Promise<GhResult<void>> {
      if (!isIssueNumber(number) || !TRIAGE_LABELS.includes(label))
        return invalidArgument();
      const result = await call([
        "issue",
        "edit",
        String(number),
        "--repo",
        apiRepo,
        `--add-label=${label}`,
      ]);
      return result.ok ? { ok: true, value: undefined } : result;
    },
    async closeIssue(number: number): Promise<GhResult<void>> {
      if (!isIssueNumber(number)) return invalidArgument();
      const result = await call([
        "issue",
        "close",
        String(number),
        "--repo",
        apiRepo,
      ]);
      return result.ok ? { ok: true, value: undefined } : result;
    },
    async createPublicIssue(
      title: string,
      body: string,
    ): Promise<GhResult<number>> {
      const publicRepo = destination.publicRepo;
      if (publicRepo === null) return publicTargetMissing();
      const result = await call(
        [
          "issue",
          "create",
          "--repo",
          publicRepo,
          `--title=${title}`,
          "--body-file",
          "-",
        ],
        body,
        true,
      );
      if (!result.ok) return result;
      const match =
        /^https:\/\/github\.com\/([^\s]+)\/issues\/([1-9]\d*)$/.exec(
          result.value.trim(),
        );
      const number = Number(match?.[2]);
      return match?.[1] === publicRepo && isIssueNumber(number)
        ? { ok: true, value: number }
        : malformed();
    },
    async findIssueById(
      id: string,
      createdAt: string,
      now: Date,
    ): Promise<GhResult<FeedbackIssue | null>> {
      const since = new Date(
        Math.min(Date.parse(createdAt), now.getTime()) - DAY_MS,
      ).toISOString();
      const result = await listFeedbackIssues({
        repo: apiRepo,
        state: "all",
        creator: destination.actor,
        since,
      });
      if (!result.ok) return result;
      return {
        ok: true,
        value:
          result.value.find(
            (issue) =>
              issue.marker.status !== "unreadable" && issue.marker.id === id,
          ) ?? null,
      };
    },
    async createIssue(
      rendered: ReturnType<typeof renderIssue>,
    ): Promise<GhResult<number>> {
      if (
        rendered.labels.some(
          (label) =>
            ![
              FEEDBACK_LABEL,
              ...FEEDBACK_KINDS.map((kind) => `kind:${kind}`),
            ].includes(label),
        )
      )
        return malformed();
      const result = await call(
        [
          "issue",
          "create",
          "--repo",
          apiRepo,
          `--title=${rendered.title}`,
          ...rendered.labels.map((label) => `--label=${label}`),
          "--body-file",
          "-",
        ],
        rendered.body,
        true,
      );
      if (!result.ok) return result;
      const match = /^https:\/\/([^/\s]+)\/([^\s]+)\/issues\/([1-9]\d*)$/.exec(
        result.value.trim(),
      );
      const number = Number(match?.[3]);
      return match?.[1] === destination.host &&
        match?.[2] === apiRepo &&
        Number.isSafeInteger(number)
        ? { ok: true, value: number }
        : malformed();
    },
  };
}
