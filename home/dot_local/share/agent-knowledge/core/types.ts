export const SCHEMA_VERSION = 1 as const;

export const CATEGORIES = [
  "domain",
  "architecture",
  "runbook",
  "thinking",
] as const;
export type Category = (typeof CATEGORIES)[number];

export const STATUSES = [
  "active",
  "draft",
  "stale",
  "superseded",
  "retired",
] as const;
export type Status = (typeof STATUSES)[number];

export const DECAY_PROFILES = ["none", "slow", "medium", "fast"] as const;
export type DecayProfile = (typeof DECAY_PROFILES)[number];

export type ParsedScope =
  | { kind: "global" }
  | { kind: "group"; name: string }
  | { kind: "project"; repoKey: string };

export type RelatedTarget = {
  repo: string;
  verified_commit: string;
  paths: readonly string[];
};

export type ExtraScalarValue = string | number | boolean | null;
export type ExtraScalarEntry = readonly [string, ExtraScalarValue];

export type NoteFrontmatter = {
  schema_version: 1;
  id: string;
  title: string;
  scope: string;
  category: Category;
  status: Status;
  decay_profile: DecayProfile;
  created: string;
  updated: string;
  verified_at: string;
  related_targets: readonly RelatedTarget[];
  tags: readonly string[];
  superseded_by?: string;
  retired_reason?: string;
  extraScalars: readonly ExtraScalarEntry[];
};

export type ParsedNote = {
  frontmatter: NoteFrontmatter;
  body: string;
  contentHash: string;
};

export type VaultNoteRecord = {
  relPath: string;
  raw: string;
};

export type LintIssue = {
  relPath: string;
  code: string;
  message: string;
  id?: string;
};

export type ReposConfigEntry = {
  groups: readonly string[];
  local_path?: string;
  default_branch: string;
};

export type ReposConfig = {
  version: 1;
  repos: Readonly<Record<string, ReposConfigEntry>>;
};

export type IndexSyncPort = (
  vaultDir: string,
) => Promise<{ ok: true } | { ok: false; error: string }>;

export type FreshnessPathStatus =
  | "clean"
  | "dirty"
  | "missing"
  | "unknown"
  | "unchecked";

export type FreshnessRecordInput = {
  docId: string;
  repoId: string;
  repoPath: string;
  verifiedCommit: string;
  pathStatus: FreshnessPathStatus;
  dirtyCommits: number;
  dirtyLines: number;
  refUpdatedAt: string | null;
};

export type FreshnessStorePort = (
  records: readonly FreshnessRecordInput[],
) => Promise<{ ok: true } | { ok: false; error: string }>;

export type VaultMutationResult = {
  committed: true;
  commitSha: string;
  id: string;
  relPath: string;
  archivedRelPath?: string;
  indexUpdated: boolean;
  indexError?: string;
};

export type GitResult =
  | { ok: true; stdout: string }
  | { ok: false; status: number | null };

export type RunGit = (args: readonly string[], cwd: string) => GitResult;

export class KnowledgeError extends Error {
  readonly exitCode: 1 | 2;
  readonly code: string;

  constructor(exitCode: 1 | 2, code: string, message: string) {
    super(message);
    this.name = "KnowledgeError";
    this.exitCode = exitCode;
    this.code = code;
  }
}
