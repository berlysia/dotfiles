import { spawnSync } from "node:child_process";

// Which owner a gh call targets (spec K1, R5). Explicit targets are read
// first; the cwd remote is still read, and when both name an owner and they
// differ the call is "undetermined" so it gets the narrowest token (the
// default PAT). A host other than github.com wins over everything: the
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

export type OwnerResult =
  | { kind: "other-host"; host: string }
  | { kind: "self"; owner: string }
  | { kind: "company"; owner: string }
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
      companyInvolved?: boolean;
    };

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
  remote: Remote | null;
  companyOrgs: readonly string[];
  selfOwners?: readonly string[];
};

export function resolveOwner(input: OwnerInput): OwnerResult {
  const { args, env, remote } = input;
  const selfOwners = input.selfOwners ?? SELF_OWNERS;
  const top = args[0] ?? "";
  const remoteIsSelf =
    remote !== null &&
    remote.host === GITHUB_HOST &&
    selfOwners.includes(remote.owner);
  const undetermined = (
    cause: "no-target" | "split" | "unreadable",
    reason: string,
    companyInvolved?: boolean,
  ): OwnerResult => ({
    kind: "undetermined",
    cause,
    reason,
    remoteIsSelf,
    ...(companyInvolved === undefined ? {} : { companyInvolved }),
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

  let apiInfo: ApiTarget | null = null;
  if (top === "api") {
    apiInfo = apiTarget(apiPath(args));
    if (apiInfo.kind === "owner") explicit.push(apiInfo.target);
  } else {
    for (const a of args.slice(1)) {
      if (a === "--") break;
      const url = parseUrlArg(a);
      if (url) {
        explicit.push(url);
        continue;
      }
      // Bare OWNER/REPO positionals only for `gh repo`, where they name the
      // target; elsewhere a slash-word is too often a branch or a title.
      if (top === "repo" && !a.startsWith("-")) {
        const t = parseRepoArg(a);
        if (t) explicit.push(t);
      }
    }
  }

  const repoScoped =
    REPO_SCOPED.has(top) || (top === "api" && apiInfo?.kind === "placeholder");
  if (repoScoped && env.GH_REPO) {
    const t = parseRepoArg(env.GH_REPO);
    if (t) explicit.push(t);
    else return undetermined("unreadable", "unreadable GH_REPO");
  }

  for (const t of explicit) hosts.push(t.host);
  if (remote && repoScoped) hosts.push(remote.host);
  const foreign = hosts.find((h) => h !== GITHUB_HOST);
  if (foreign !== undefined) return { kind: "other-host", host: foreign };

  if (!BUILTIN_COMMANDS.has(top)) {
    return undetermined("unreadable", "alias or extension");
  }
  if (top === "api" && apiInfo?.kind === "unreadable") {
    return undetermined("unreadable", "api path not readable");
  }

  const owners = [...new Set(explicit.map((t) => t.owner))];
  const companyInvolved = [...owners, ...(remote ? [remote.owner] : [])].some(
    (owner) => input.companyOrgs.includes(owner),
  );
  if (owners.length > 1) {
    return undetermined("split", "several owners", companyInvolved);
  }
  let owner: string | null = owners[0] ?? null;
  if (owner !== null) {
    if (remote && remote.owner !== owner) {
      return undetermined(
        "split",
        "explicit target and remote differ",
        companyInvolved,
      );
    }
  } else if (repoScoped && remote) {
    owner = remote.owner;
  }
  if (owner === null) return undetermined("no-target", "no target");
  if (selfOwners.includes(owner)) return { kind: "self", owner };
  if (input.companyOrgs.includes(owner)) return { kind: "company", owner };
  return { kind: "other", owner };
}

// The remote gh would use: the gh-resolved base, then upstream, github,
// origin. null outside a repository or when none of them parses.
export function readRemote(cwd: string = process.cwd()): Remote | null {
  const git = (...a: string[]) => {
    const r = spawnSync("git", a, { cwd, encoding: "utf8", timeout: 2_000 });
    return r.status === 0 ? r.stdout : null;
  };
  const list = git("remote", "-v");
  if (list === null) return null;
  const urls = new Map<string, string>();
  for (const line of list.split("\n")) {
    const m = /^(\S+)\t(\S+) \(fetch\)$/.exec(line);
    if (m?.[1] && m[2]) urls.set(m[1], m[2]);
  }
  if (urls.size === 0) return null;
  const resolved = git("config", "--get-regexp", "^remote\\..*\\.gh-resolved$");
  const order: string[] = [];
  for (const line of (resolved ?? "").split("\n")) {
    const m = /^remote\.(.+)\.gh-resolved base$/.exec(line.trim());
    if (m?.[1]) order.push(m[1]);
  }
  order.push("upstream", "github", "origin");
  for (const name of order) {
    const url = urls.get(name);
    if (url) return parseRemoteUrl(url);
  }
  // gh falls back to the first remote when none of the usual names exist.
  const first = [...urls.values()][0];
  return first ? parseRemoteUrl(first) : null;
}
