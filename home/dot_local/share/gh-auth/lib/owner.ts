import { spawnSync } from "node:child_process";
import type { Access } from "./classify.ts";

// Which owner a gh call targets (spec K1, R5). Explicit targets are read
// first; only writes keep a conflicting cwd remote in the owner set.
// A host other than github.com wins over everything: the
// managed tokens are github.com tokens and must not leave for another host.

export const GITHUB_HOST = "github.com";

// The user's own owners. ghtkn.yaml's git_owners names the same account.
export const SELF_OWNERS: readonly string[] = ["berlysia"];

// gh 2.103 built-in top-level commands; anything else is an alias or an
// extension, whose target and effect the wrapper cannot read.
export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
  "agent-task",
  "alias",
  "api",
  "attestation",
  "auth",
  "browse",
  "cache",
  "codespace",
  "completion",
  "config",
  "copilot",
  "discussion",
  "extension",
  "gist",
  "gpg-key",
  "help",
  "issue",
  "label",
  "licenses",
  "org",
  "pr",
  "preview",
  "project",
  "release",
  "repo",
  "ruleset",
  "run",
  "search",
  "secret",
  "skill",
  "ssh-key",
  "status",
  "variable",
  "version",
  "workflow",
]);

// Commands whose target is the cwd repository when none is named.
const REPO_SCOPED: ReadonlySet<string> = new Set([
  "browse",
  "cache",
  "discussion",
  "issue",
  "label",
  "pr",
  "release",
  "repo",
  "ruleset",
  "run",
  "secret",
  "variable",
  "workflow",
]);

export type Remote = { host: string; owner: string };
export type RemoteState =
  | { kind: "present"; remote: Remote }
  | { kind: "none" }
  | { kind: "unreadable" };

type OwnerContext = {
  callKind: "search" | "graphql" | "other";
  hasUsedOrgs: boolean;
  graphqlOrgs: string[];
  repoScoped: boolean;
  remoteState: RemoteState["kind"];
};

export type OwnerResult = OwnerContext &
  (
    | { kind: "other-host"; host: string }
    | { kind: "self"; owner: string }
    | { kind: "used-org"; owner: string }
    | { kind: "other"; owner: string }
    | {
        kind: "undetermined";
        // no-target: nothing names a target (`gh api user`, `gh api graphql`,
        //   `gh search`); split: the targets disagree (explicit vs remote, or
        //   several owners); unreadable: the target cannot be read (alias,
        //   extension, a malformed --repo/--owner/GH_REPO, an odd api path).
        cause: "no-target" | "split" | "unreadable";
        reason: string;
        // The cwd remote is the user's own repository on github.com. Used only
        // to pick the App token for no-target reads (spec K11).
        remoteIsSelf: boolean;
        usedOrgInvolved?: boolean;
        owners?: string[];
        selfOwners?: string[];
        usedOrgOwners?: string[];
        otherOwners?: string[];
        allTrusted?: boolean;
      }
  );

type Target = { host: string; owner: string };

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const NAME_RE = /^[A-Za-z0-9._-]+$/;

// "OWNER/REPO" or "HOST/OWNER/REPO" (gh's repository argument).
export function parseRepoArg(value: string): Target | null {
  const [p0 = "", p1 = "", p2 = ""] = value.split("/");
  const parts = value.split("/");
  if (parts.length === 2 && OWNER_RE.test(p0) && NAME_RE.test(p1)) {
    return { host: GITHUB_HOST, owner: p0.toLowerCase() };
  }
  if (
    parts.length === 3 &&
    p0.includes(".") &&
    OWNER_RE.test(p1) &&
    NAME_RE.test(p2)
  ) {
    return { host: p0.toLowerCase(), owner: p1.toLowerCase() };
  }
  return null;
}

// "https://HOST/OWNER[/...]".
export function parseUrlArg(value: string): Target | null {
  const m = /^https?:\/\/([^/\s]+)\/([^/\s?#]+)/i.exec(value);
  if (!m?.[1] || !m[2]) return null;
  const host = m[1].toLowerCase().replace(/^www\./, "");
  if (!OWNER_RE.test(m[2])) return null;
  return { host, owner: m[2].toLowerCase() };
}

// The owner and host of a git remote URL (scp-like, ssh:// or https://).
export function parseRemoteUrl(url: string): Remote | null {
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):([^/\s]+)\/[^/\s]+$/.exec(url);
  if (scp?.[1] && scp[2] && !url.includes("://")) {
    return { host: scp[1].toLowerCase(), owner: scp[2].toLowerCase() };
  }
  const full =
    /^[a-z+]+:\/\/(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?\/([^/\s]+)\//i.exec(url);
  if (full?.[1] && full[2])
    return { host: full[1].toLowerCase(), owner: full[2].toLowerCase() };
  return null;
}

// Flag value of `-R x`, `-Rx`, `--repo x`, `--repo=x` style options.
function flagValues(
  args: readonly string[],
  long: string,
  short: string | null,
): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") break;
    if (a === `--${long}` || (short && a === `-${short}`)) {
      const next = args[i + 1];
      if (next !== undefined) out.push(next);
      i++;
    } else if (a.startsWith(`--${long}=`)) {
      out.push(a.slice(long.length + 3));
    } else if (short && a.startsWith(`-${short}`) && !a.startsWith("--")) {
      out.push(a.slice(2));
    }
  }
  return out;
}

// The path argument of `gh api`: the first token after "api" that is neither
// a flag nor a flag's value.
const API_VALUE_FLAGS = new Set([
  "-X",
  "--method",
  "-f",
  "--raw-field",
  "-F",
  "--field",
  "-H",
  "--header",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--input",
  "--cache",
  "--hostname",
  "-p",
  "--preview",
]);

export function apiPath(args: readonly string[]): string | null {
  for (let i = 1; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") return args[i + 1] ?? null;
    if (a.startsWith("-")) {
      if (API_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return a;
  }
  return null;
}

type ApiTarget =
  | { kind: "owner"; target: Target }
  | { kind: "placeholder" }
  | { kind: "none" }
  | { kind: "unreadable" };

function apiTarget(path: string | null): ApiTarget {
  if (path === null) return { kind: "unreadable" };
  // GraphQL names its target inside the query, which the wrapper does not
  // parse: treat it as naming none (spec K11).
  if (path.replace(/^\/+/, "") === "graphql") return { kind: "none" };
  if (path.includes("://")) {
    const t = parseUrlArg(path);
    return t ? { kind: "owner", target: t } : { kind: "unreadable" };
  }
  const segs = path.replace(/^\/+/, "").split(/[/?]/);
  if (["repos", "orgs", "users"].includes(segs[0] ?? "") && segs[1]) {
    if (segs[1] === "{owner}") return { kind: "placeholder" };
    if (!OWNER_RE.test(segs[1])) return { kind: "unreadable" };
    return {
      kind: "owner",
      target: { host: GITHUB_HOST, owner: segs[1].toLowerCase() },
    };
  }
  if (path.includes("{owner}") || path.includes("{repo}")) {
    return { kind: "placeholder" };
  }
  return { kind: "none" };
}

export type OwnerInput = {
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  remote: Remote | null | RemoteState;
  access: Access;
  usedOrgs: readonly string[];
  selfOwners?: readonly string[];
};

const POSITIONAL_VALUE_FLAGS = new Set([
  "-R",
  "--repo",
  "--owner",
  "--hostname",
  "-L",
  "--limit",
  "-l",
  "--language",
  "--topic",
  "--visibility",
  "--json",
  "-q",
  "--jq",
  "-t",
  "--template",
  "--search",
  "-S",
  "--title",
  "-b",
  "--body",
  "--body-file",
  "--head",
  "-H",
  "--base",
  "-B",
  "--author",
  "--assignee",
  "--label",
  "--sort",
  "--order",
  "--match",
  "--filename",
  "--extension",
  "--size",
  "--license",
  "--created",
  "--updated",
  "--closed",
  "--committer",
  "--include-forks",
  "--state",
]);

const SEARCH_VALUE_FLAGS = new Set([
  "--app",
  "--commenter",
  "--comments",
  "--interactions",
  "--involves",
  "--mentions",
  "--milestone",
  "--project",
  "--reactions",
  "--search-type",
  "--team-mentions",
  "--followers",
  "--forks",
  "--good-first-issues",
  "--help-wanted-issues",
  "--number-topics",
  "--stars",
  "--author-date",
  "--author-email",
  "--author-name",
  "--committer-date",
  "--committer-email",
  "--committer-name",
  "--hash",
  "--parent",
  "--tree",
  "--checks",
  "--merged-at",
  "--review",
  "--review-requested",
  "--reviewed-by",
]);

// gh 2.103 `repo create` value flags. Kept apart from the shared table
// because `-d`, `-h`, `-p`, `-s` mean other things (or nothing) elsewhere.
const REPO_CREATE_VALUE_FLAGS = new Set([
  "-d",
  "--description",
  "-g",
  "--gitignore",
  "-h",
  "--homepage",
  "-l",
  "--license",
  "-r",
  "--remote",
  "-s",
  "--source",
  "-t",
  "--team",
  "-p",
  "--template",
]);

// The NAME argument of `gh repo create`, or null when none is given.
function repoCreateName(args: readonly string[]): string | null {
  for (let i = 2; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") return args[i + 1] ?? null;
    if (a.startsWith("-")) {
      if (REPO_CREATE_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return a;
  }
  return null;
}

function positionals(args: readonly string[]): string[] {
  const values: string[] = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") {
      values.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("-")) {
      if (
        POSITIONAL_VALUE_FLAGS.has(a) ||
        (args[0] === "search" && SEARCH_VALUE_FLAGS.has(a))
      )
        i++;
      continue;
    }
    values.push(a);
  }
  return values;
}

function queryOwners(query: string): string[] {
  // Boolean branches and uncertain quoting cannot establish a narrow target.
  if (/\bOR\b|[()"]/.test(query)) return [];
  const tokens = query.split(/\s+/);
  const owners: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? "";
    const prev = tokens[i - 1] ?? "";
    if (/^'?NOT'?$/i.test(prev)) continue;
    const m =
      /^(org|user):([A-Za-z0-9-]+)$|^repo:([A-Za-z0-9-]+)\/[A-Za-z0-9._-]+$/.exec(
        token,
      );
    const owner = m?.[2] ?? m?.[3];
    if (owner && OWNER_RE.test(owner)) owners.push(owner.toLowerCase());
  }
  return owners;
}

function searchQueries(args: readonly string[], path: string | null): string[] {
  if (args[0] === "search") return [positionals(args).slice(1).join(" ")];
  if (!/^\/*search\//.test(path ?? "")) return [];
  const queries: string[] = [];
  for (const pair of (path?.split("?")[1] ?? "").split("&")) {
    const eq = pair.indexOf("=");
    try {
      if (decodeURIComponent(pair.slice(0, eq).replaceAll("+", " ")) === "q")
        queries.push(
          decodeURIComponent(pair.slice(eq + 1).replaceAll("+", " ")),
        );
    } catch {
      // Malformed URL encodings provide no evidence for broader credentials.
      continue;
    }
  }
  for (const field of [
    ...flagValues(args, "raw-field", "f"),
    ...flagValues(args, "field", "F"),
  ])
    if (field.startsWith("q="))
      queries.push(field.slice(2).replaceAll("+", " "));
  return queries;
}

export function resolveOwner(input: OwnerInput): OwnerResult {
  const { args, env } = input;
  const state: RemoteState =
    input.remote === null
      ? { kind: "none" }
      : "kind" in input.remote
        ? input.remote
        : { kind: "present", remote: input.remote };
  const remote = state.kind === "present" ? state.remote : null;
  const selfOwners = input.selfOwners ?? SELF_OWNERS;
  const top = args[0] ?? "";
  const path = top === "api" ? apiPath(args) : null;
  const apiInfo = top === "api" ? apiTarget(path) : null;
  const repoScoped =
    REPO_SCOPED.has(top) || (top === "api" && apiInfo?.kind === "placeholder");
  const callKind =
    top === "search" || /^\/*search\//.test(path ?? "")
      ? "search"
      : path?.replace(/^\/+/, "") === "graphql"
        ? "graphql"
        : "other";
  const context: OwnerContext = {
    callKind,
    hasUsedOrgs: input.usedOrgs.length > 0,
    graphqlOrgs:
      callKind === "graphql"
        ? input.usedOrgs.filter(
            (org) =>
              OWNER_RE.test(org) &&
              args.some((arg) =>
                new RegExp(`(^|[^a-z0-9-])${org}([^a-z0-9-]|$)`, "i").test(arg),
              ),
          )
        : [],
    repoScoped,
    remoteState: state.kind,
  };
  const remoteIsSelf =
    remote !== null &&
    remote.host === GITHUB_HOST &&
    selfOwners.includes(remote.owner);
  const undetermined = (
    cause: "no-target" | "split" | "unreadable",
    reason: string,
    usedOrgInvolved?: boolean,
  ): Extract<OwnerResult, { kind: "undetermined" }> => ({
    ...context,
    kind: "undetermined",
    cause,
    reason,
    remoteIsSelf,
    ...(usedOrgInvolved === undefined ? {} : { usedOrgInvolved }),
  });

  // Hosts first, from every place gh reads one.
  const hosts: string[] = [];
  if (env.GH_HOST) hosts.push(env.GH_HOST.toLowerCase());
  for (const h of flagValues(args, "hostname", null))
    hosts.push(h.toLowerCase());

  const explicit: Target[] = [];
  for (const v of flagValues(args, "repo", "R")) {
    const t = parseRepoArg(v) ?? parseUrlArg(v);
    if (t) explicit.push(t);
    else return undetermined("unreadable", `unreadable --repo ${v}`);
  }
  for (const v of flagValues(args, "owner", null)) {
    if (!OWNER_RE.test(v)) {
      return undetermined("unreadable", `unreadable --owner ${v}`);
    }
    explicit.push({ host: GITHUB_HOST, owner: v.toLowerCase() });
  }

  if (top === "api") {
    if (apiInfo?.kind === "owner") explicit.push(apiInfo.target);
  } else if (["pr", "issue", "repo", "browse"].includes(top)) {
    const positional = positionals(args);
    const target = positional[top === "browse" ? 0 : 1];
    if (top === "repo" && positional[0] === "create") {
      // gh creates a bare NAME under the token's user, never under the cwd
      // remote's owner. Without a NAME gh asks for the owner interactively,
      // so that case stays no-target. The template owner is only read.
      const name = repoCreateName(args);
      const self = selfOwners[0];
      if (name !== null && !name.includes("/")) {
        if (NAME_RE.test(name) && self !== undefined)
          explicit.push({ host: GITHUB_HOST, owner: self });
      } else if (name !== null) {
        const t = parseUrlArg(name) ?? parseRepoArg(name);
        if (t) explicit.push(t);
      }
    } else if (top === "repo" && positional[0] === "list") {
      if (target && OWNER_RE.test(target))
        explicit.push({ host: GITHUB_HOST, owner: target.toLowerCase() });
    } else if (target) {
      const a = target;
      const url = parseUrlArg(a);
      if (url) {
        explicit.push(url);
      } else if (top === "repo" && !a.startsWith("-")) {
        const t = parseRepoArg(a);
        if (t) explicit.push(t);
      }
    }
  }

  for (const query of searchQueries(args, path))
    for (const owner of queryOwners(query))
      explicit.push({ host: GITHUB_HOST, owner });
  if (repoScoped && env.GH_REPO) {
    const t = parseRepoArg(env.GH_REPO);
    if (t) explicit.push(t);
    else return undetermined("unreadable", "unreadable GH_REPO");
  }

  for (const t of explicit) hosts.push(t.host);
  if (remote && repoScoped) hosts.push(remote.host);
  const foreign = hosts.find((h) => h !== GITHUB_HOST);
  if (foreign !== undefined)
    return { ...context, kind: "other-host", host: foreign };

  if (!BUILTIN_COMMANDS.has(top)) {
    return undetermined("unreadable", "alias or extension");
  }
  if (top === "api" && apiInfo?.kind === "unreadable") {
    return undetermined("unreadable", "api path not readable");
  }

  const owners = [...new Set(explicit.map((t) => t.owner))];
  // Writes retain the old split even when gh would ignore the cwd remote.
  if (
    input.access !== "read" &&
    owners.length > 0 &&
    remote &&
    !owners.includes(remote.owner)
  )
    owners.push(remote.owner);
  const split = (): OwnerResult => {
    const self = owners.filter((o) => selfOwners.includes(o));
    const orgs = owners.filter((o) => input.usedOrgs.includes(o));
    const others = owners.filter(
      (o) => !selfOwners.includes(o) && !input.usedOrgs.includes(o),
    );
    return {
      ...undetermined("split", "several owners", orgs.length > 0),
      owners,
      selfOwners: self,
      usedOrgOwners: orgs,
      otherOwners: others,
      allTrusted: others.length === 0,
    };
  };
  if (owners.length > 1) {
    return split();
  }
  let owner: string | null = owners[0] ?? null;
  if (owner === null && repoScoped && remote) {
    owner = remote.owner;
  }
  if (owner === null) return undetermined("no-target", "no target");
  if (selfOwners.includes(owner)) return { ...context, kind: "self", owner };
  if (input.usedOrgs.includes(owner))
    return { ...context, kind: "used-org", owner };
  return { ...context, kind: "other", owner };
}

// The remote gh would use: the gh-resolved base, then upstream, github,
// origin. An unavailable remote must not silently look like an absent one.
type GitReply = { status: number | null; stdout: string; stderr: string };
type RemoteGit = (args: string[], cwd: string) => GitReply;

export function readRemote(
  cwd: string = process.cwd(),
  git: RemoteGit = (args, dir) =>
    spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      timeout: 2_000,
      env: { ...process.env, LC_ALL: "C" },
    }),
): RemoteState {
  const list = git(["remote", "-v"], cwd);
  if (list.status !== 0)
    return {
      kind:
        list.status !== null && /not a git repository/.test(list.stderr)
          ? "none"
          : "unreadable",
    };
  const urls = new Map<string, string>();
  for (const line of list.stdout.split("\n")) {
    const m = /^(\S+)\t(\S+) \(fetch\)$/.exec(line);
    if (m?.[1] && m[2]) urls.set(m[1], m[2]);
  }
  if (urls.size === 0) return { kind: "none" };
  const resolved = git(
    ["config", "--get-regexp", "^remote\\..*\\.gh-resolved$"],
    cwd,
  );
  if (resolved.status !== 0 && resolved.status !== 1)
    return { kind: "unreadable" };
  const order: string[] = [];
  for (const line of resolved.stdout.split("\n")) {
    const m = /^remote\.(.+)\.gh-resolved base$/.exec(line.trim());
    if (m?.[1]) order.push(m[1]);
  }
  order.push("upstream", "github", "origin");
  for (const name of order) {
    const url = urls.get(name);
    if (url) {
      const remote = parseRemoteUrl(url);
      return remote ? { kind: "present", remote } : { kind: "none" };
    }
  }
  // gh falls back to the first remote when none of the usual names exist.
  const first = [...urls.values()][0];
  const remote = first ? parseRemoteUrl(first) : null;
  return remote ? { kind: "present", remote } : { kind: "none" };
}
