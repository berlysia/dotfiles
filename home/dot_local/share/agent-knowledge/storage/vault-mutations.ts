import { existsSync } from "node:fs";
import { join } from "node:path";
import { authorizeMutation, type CallerFacts } from "../core/caller.ts";
import { parseFrontmatter, serializeNote } from "../core/frontmatter.ts";
import { lintVaultNotes, validateSingleNote } from "../core/lint.ts";
import {
  archiveRelPathFor,
  isArchiveRelPath,
  isValidCommitSha,
  isValidDefaultBranch,
  isValidNoteId,
  parseScope,
  resolveNoteRelPath,
} from "../core/paths.ts";
import { isValidRepoKey } from "../core/repo-key.ts";
import {
  validateBodyText,
  validateReasonText,
  validateTitleText,
} from "../core/security.ts";
import {
  KnowledgeError,
  SCHEMA_VERSION,
  type Category,
  type DecayProfile,
  type ExtraScalarEntry,
  type IndexSyncPort,
  type NoteFrontmatter,
  type ParsedNote,
  type RelatedTarget,
  type ReposConfig,
  type RunGit,
  type VaultMutationResult,
  type VaultNoteRecord,
} from "../core/types.ts";
import {
  assertSafeLocalRepoDir,
  openDirSegmentsNoFollow,
  resolveSafeVaultRoot,
  splitRelPathSegments,
  writeTextFileAtomicUnderVault,
} from "./fs-safe.ts";
import {
  VAULT_GIT_AUTHOR,
  readVaultHeadSha,
  runVaultGitOrThrow,
} from "./git.ts";
import { withVaultLock } from "./lock.ts";
import { scanVaultNotes } from "./vault-scan.ts";

export function formatUtcIsoDate(now?: Date): string {
  const dt = now ?? new Date();
  return dt.toISOString().slice(0, 10);
}

function buildAuditMessage(
  summary: string,
  meta: ReadonlyArray<readonly [string, string]>,
): string {
  const lines = [summary, ""];
  for (const [k, v] of meta) {
    lines.push(`${k}: ${v}`);
  }
  return lines.join("\n");
}

function mergeExtraScalars(
  existing: readonly ExtraScalarEntry[],
  override?: readonly ExtraScalarEntry[],
): readonly ExtraScalarEntry[] {
  if (override === undefined) return existing;
  const overrideMap = new Map<string, ExtraScalarEntry[1]>(override);
  const merged: ExtraScalarEntry[] = [];
  const seen = new Set<string>();
  for (const [k, v] of existing) {
    seen.add(k);
    merged.push([k, overrideMap.has(k) ? (overrideMap.get(k) ?? null) : v]);
  }
  for (const [k, v] of override) {
    if (!seen.has(k)) {
      merged.push([k, v]);
    }
  }
  return merged;
}

function assertAuthorized(
  caller: CallerFacts,
  op: Parameters<typeof authorizeMutation>[1],
): void {
  const auth = authorizeMutation(caller, op);
  if (!auth.ok) {
    throw new KnowledgeError(2, auth.code, auth.reason);
  }
}

function assertVirtualVaultClean(
  virtualNotes: readonly VaultNoteRecord[],
  targetRelPaths: ReadonlySet<string>,
): void {
  const { issues } = lintVaultNotes(virtualNotes);
  const blocking = issues.filter(
    (issue) =>
      targetRelPaths.has(issue.relPath) ||
      issue.code === "duplicate-id" ||
      issue.code === "cyclic-superseded-by" ||
      issue.code === "broken-superseded-by",
  );
  if (blocking.length > 0) {
    const first = blocking[0];
    throw new KnowledgeError(
      1,
      first?.code ?? "lint-failed",
      first?.message ?? "Post-mutation lint validation failed",
    );
  }
}

async function runPostCommitIndexSync(
  vaultRootReal: string,
  indexSync?: IndexSyncPort,
): Promise<{ indexUpdated: boolean; indexError?: string }> {
  if (!indexSync) {
    return { indexUpdated: false };
  }
  try {
    const syncRes = await indexSync(vaultRootReal);
    if (!syncRes.ok) {
      return { indexUpdated: false, indexError: syncRes.error };
    }
    return { indexUpdated: true };
  } catch (error) {
    return {
      indexUpdated: false,
      indexError: error instanceof Error ? error.message : String(error),
    };
  }
}

function parseVaultNoteIndex(
  notes: readonly VaultNoteRecord[],
): Map<string, { relPath: string; raw: string; parsed: ParsedNote }> {
  const byId = new Map<
    string,
    { relPath: string; raw: string; parsed: ParsedNote }
  >();
  for (const rec of notes) {
    let parsed: ParsedNote;
    try {
      parsed = parseFrontmatter(rec.raw);
    } catch {
      continue;
    }
    if (!byId.has(parsed.frontmatter.id)) {
      byId.set(parsed.frontmatter.id, {
        relPath: rec.relPath,
        raw: rec.raw,
        parsed,
      });
    }
  }
  return byId;
}

function moveNoteInsideVault(
  vaultRootReal: string,
  fromRelPath: string,
  toRelPath: string,
  runGit: RunGit,
): void {
  const destSegments = splitRelPathSegments(toRelPath);
  const destParentSegs = destSegments.slice(0, -1);
  openDirSegmentsNoFollow(vaultRootReal, destParentSegs, {
    createMissing: true,
  });
  if (existsSync(join(vaultRootReal, toRelPath))) {
    throw new KnowledgeError(
      1,
      "archive-conflict",
      `Destination already exists: ${toRelPath}`,
    );
  }
  runVaultGitOrThrow(
    runGit,
    vaultRootReal,
    ["mv", "--", fromRelPath, toRelPath],
    `git mv ${fromRelPath} -> ${toRelPath}`,
  );
}

export type WriteNoteInput = {
  vaultDir: string;
  mode: "create" | "update" | "supersedes";
  id: string;
  title: string;
  scope: string;
  category: Category;
  decayProfile?: DecayProfile;
  tags?: readonly string[];
  relatedTargets?: readonly RelatedTarget[];
  body: string;
  expectedHash?: string;
  supersedesId?: string;
  extraScalars?: readonly ExtraScalarEntry[];
  reason?: string;
  caller: CallerFacts;
  now?: Date;
  runGit: RunGit;
  indexSync?: IndexSyncPort;
};

export async function writeNote(
  input: WriteNoteInput,
): Promise<VaultMutationResult> {
  assertAuthorized(input.caller, {
    kind: input.mode === "supersedes" ? "supersedes" : "write",
    scope: input.scope,
  });

  if (!isValidNoteId(input.id)) {
    throw new KnowledgeError(1, "invalid-id", `Invalid note id: ${input.id}`);
  }
  if (parseScope(input.scope) === null) {
    throw new KnowledgeError(
      1,
      "invalid-scope",
      `Invalid scope: ${input.scope}`,
    );
  }
  const cleanTitle = validateTitleText(input.title);
  const cleanBody = validateBodyText(input.body);
  const cleanReason =
    input.reason !== undefined ? validateReasonText(input.reason) : undefined;

  if (input.mode === "create") {
    if (input.expectedHash !== undefined) {
      throw new KnowledgeError(
        1,
        "invalid-mode-args",
        "expected_hash is only valid for mode=update",
      );
    }
    if (input.supersedesId !== undefined) {
      throw new KnowledgeError(
        1,
        "invalid-mode-args",
        "supersedesId is only valid for mode=supersedes",
      );
    }
  } else if (input.mode === "update") {
    if (input.supersedesId !== undefined) {
      throw new KnowledgeError(
        1,
        "invalid-mode-args",
        "supersedesId is only valid for mode=supersedes",
      );
    }
  } else {
    if (
      input.supersedesId === undefined ||
      !isValidNoteId(input.supersedesId)
    ) {
      throw new KnowledgeError(
        1,
        "invalid-supersedes-id",
        "mode=supersedes requires valid supersedesId",
      );
    }
    if (input.supersedesId === input.id) {
      throw new KnowledgeError(
        1,
        "invalid-supersedes-id",
        "A note cannot supersede itself",
      );
    }
  }

  const vaultRootReal = resolveSafeVaultRoot(input.vaultDir, {
    requireGitDir: true,
  });
  const today = formatUtcIsoDate(input.now);

  return await withVaultLock(vaultRootReal, {}, async () => {
    const { notes } = scanVaultNotes(vaultRootReal);
    const byId = parseVaultNoteIndex(notes);

    let newRelPath: string;
    let archivedRelPath: string | undefined;
    let commitSha: string;

    if (input.mode === "create") {
      if (byId.has(input.id)) {
        throw new KnowledgeError(
          1,
          "duplicate-id",
          `Note id '${input.id}' already exists in vault`,
        );
      }
      const status = input.category === "thinking" ? "draft" : "active";
      const fm: NoteFrontmatter = {
        schema_version: SCHEMA_VERSION,
        id: input.id,
        title: cleanTitle,
        scope: input.scope,
        category: input.category,
        status,
        decay_profile: input.decayProfile ?? "medium",
        created: today,
        updated: today,
        verified_at: today,
        related_targets: input.relatedTargets ?? [],
        tags: input.tags ?? [],
        extraScalars: input.extraScalars ?? [],
      };
      newRelPath = resolveNoteRelPath(fm);
      const serialized = serializeNote(fm, cleanBody);
      const single = validateSingleNote(newRelPath, serialized);
      if (single.issues.length > 0) {
        const first = single.issues[0];
        throw new KnowledgeError(
          1,
          first?.code ?? "lint-failed",
          first?.message ?? "Note failed validation",
        );
      }
      assertVirtualVaultClean(
        [...notes, { relPath: newRelPath, raw: serialized }],
        new Set([newRelPath]),
      );

      writeTextFileAtomicUnderVault(vaultRootReal, newRelPath, serialized);
      runVaultGitOrThrow(
        input.runGit,
        vaultRootReal,
        ["add", "--", newRelPath],
        "git add",
      );
      const msg = buildAuditMessage(`feat(knowledge): create ${input.id}`, [
        ["op", "create"],
        ["channel", input.caller.channel],
        ["scope", input.scope],
        ...(cleanReason !== undefined
          ? [["reason", cleanReason] as const]
          : []),
      ]);
      runVaultGitOrThrow(
        input.runGit,
        vaultRootReal,
        [...VAULT_GIT_AUTHOR, "commit", "-q", "-m", msg],
        "git commit",
      );
      commitSha = readVaultHeadSha(input.runGit, vaultRootReal);
    } else if (input.mode === "update") {
      const existing = byId.get(input.id);
      if (!existing) {
        throw new KnowledgeError(
          1,
          "note-not-found",
          `Cannot update non-existent note: ${input.id}`,
        );
      }
      const existingFm = existing.parsed.frontmatter;
      if (
        isArchiveRelPath(existing.relPath) ||
        existingFm.status === "superseded" ||
        existingFm.status === "retired"
      ) {
        throw new KnowledgeError(
          1,
          "archived-note-immutable",
          `Cannot update archived/retired/superseded note: ${input.id}`,
        );
      }
      assertAuthorized(input.caller, {
        kind: "write",
        scope: existingFm.scope,
      });
      if (
        input.scope !== existingFm.scope ||
        input.category !== existingFm.category
      ) {
        throw new KnowledgeError(
          1,
          "immutable-scope-category",
          "update mode cannot change note scope or category",
        );
      }
      if (
        input.expectedHash !== undefined &&
        input.expectedHash !== existing.parsed.contentHash
      ) {
        throw new KnowledgeError(
          1,
          "hash-conflict",
          `expected_hash mismatch for note ${input.id}`,
        );
      }

      const fm: NoteFrontmatter = {
        schema_version: SCHEMA_VERSION,
        id: existingFm.id,
        title: cleanTitle,
        scope: existingFm.scope,
        category: existingFm.category,
        status: existingFm.status,
        decay_profile: input.decayProfile ?? existingFm.decay_profile,
        created: existingFm.created,
        updated: today,
        verified_at: existingFm.verified_at,
        related_targets: input.relatedTargets ?? existingFm.related_targets,
        tags: input.tags ?? existingFm.tags,
        extraScalars: mergeExtraScalars(
          existingFm.extraScalars,
          input.extraScalars,
        ),
      };
      newRelPath = resolveNoteRelPath(fm);
      const serialized = serializeNote(fm, cleanBody);
      const virtualNotes = notes.map((n) =>
        n.relPath === existing.relPath
          ? { relPath: newRelPath, raw: serialized }
          : n,
      );
      assertVirtualVaultClean(virtualNotes, new Set([newRelPath]));

      if (serialized === existing.raw.replace(/\r\n/g, "\n")) {
        commitSha = readVaultHeadSha(input.runGit, vaultRootReal);
      } else {
        writeTextFileAtomicUnderVault(vaultRootReal, newRelPath, serialized);
        runVaultGitOrThrow(
          input.runGit,
          vaultRootReal,
          ["add", "--", newRelPath],
          "git add",
        );
        const msg = buildAuditMessage(`fix(knowledge): update ${input.id}`, [
          ["op", "update"],
          ["channel", input.caller.channel],
          ["scope", existingFm.scope],
          ...(cleanReason !== undefined
            ? [["reason", cleanReason] as const]
            : []),
        ]);
        runVaultGitOrThrow(
          input.runGit,
          vaultRootReal,
          [...VAULT_GIT_AUTHOR, "commit", "-q", "-m", msg],
          "git commit",
        );
        commitSha = readVaultHeadSha(input.runGit, vaultRootReal);
      }
    } else {
      const targetId = input.supersedesId ?? "";
      const oldEntry = byId.get(targetId);
      if (!oldEntry) {
        throw new KnowledgeError(
          1,
          "note-not-found",
          `Target note to supersede does not exist: ${targetId}`,
        );
      }
      const oldFm = oldEntry.parsed.frontmatter;
      if (
        isArchiveRelPath(oldEntry.relPath) ||
        oldFm.status === "superseded" ||
        oldFm.status === "retired"
      ) {
        throw new KnowledgeError(
          1,
          "already-archived",
          `Target note '${targetId}' is already archived`,
        );
      }
      assertAuthorized(input.caller, {
        kind: "supersedes",
        scope: input.scope,
        targetScope: oldFm.scope,
      });
      if (byId.has(input.id)) {
        throw new KnowledgeError(
          1,
          "duplicate-id",
          `New note id '${input.id}' already exists in vault`,
        );
      }

      archivedRelPath = archiveRelPathFor(oldEntry.relPath);
      const updatedOldFm: NoteFrontmatter = {
        schema_version: SCHEMA_VERSION,
        id: oldFm.id,
        title: oldFm.title,
        scope: oldFm.scope,
        category: oldFm.category,
        status: "superseded",
        decay_profile: oldFm.decay_profile,
        created: oldFm.created,
        updated: today,
        verified_at: oldFm.verified_at,
        related_targets: oldFm.related_targets,
        tags: oldFm.tags,
        superseded_by: input.id,
        extraScalars: oldFm.extraScalars,
      };
      const updatedOldRaw = serializeNote(updatedOldFm, oldEntry.parsed.body);

      const newStatus = input.category === "thinking" ? "draft" : "active";
      const newFm: NoteFrontmatter = {
        schema_version: SCHEMA_VERSION,
        id: input.id,
        title: cleanTitle,
        scope: input.scope,
        category: input.category,
        status: newStatus,
        decay_profile: input.decayProfile ?? "medium",
        created: today,
        updated: today,
        verified_at: today,
        related_targets: input.relatedTargets ?? [],
        tags: input.tags ?? [],
        extraScalars: input.extraScalars ?? [],
      };
      newRelPath = resolveNoteRelPath(newFm);
      const newRaw = serializeNote(newFm, cleanBody);

      const virtualNotes: VaultNoteRecord[] = notes.map((n) =>
        n.relPath === oldEntry.relPath
          ? { relPath: archivedRelPath ?? n.relPath, raw: updatedOldRaw }
          : n,
      );
      virtualNotes.push({ relPath: newRelPath, raw: newRaw });
      assertVirtualVaultClean(
        virtualNotes,
        new Set([newRelPath, archivedRelPath]),
      );

      moveNoteInsideVault(
        vaultRootReal,
        oldEntry.relPath,
        archivedRelPath,
        input.runGit,
      );
      writeTextFileAtomicUnderVault(
        vaultRootReal,
        archivedRelPath,
        updatedOldRaw,
      );
      writeTextFileAtomicUnderVault(vaultRootReal, newRelPath, newRaw);
      runVaultGitOrThrow(
        input.runGit,
        vaultRootReal,
        ["add", "--", archivedRelPath, newRelPath],
        "git add",
      );
      const msg = buildAuditMessage(
        `feat(knowledge): write ${input.id} superseding ${targetId}`,
        [
          ["op", "supersedes"],
          ["channel", input.caller.channel],
          ["scope", input.scope],
          ["supersedes", targetId],
          ...(cleanReason !== undefined
            ? [["reason", cleanReason] as const]
            : []),
        ],
      );
      runVaultGitOrThrow(
        input.runGit,
        vaultRootReal,
        [...VAULT_GIT_AUTHOR, "commit", "-q", "-m", msg],
        "git commit",
      );
      commitSha = readVaultHeadSha(input.runGit, vaultRootReal);
    }

    const sync = await runPostCommitIndexSync(vaultRootReal, input.indexSync);
    return {
      committed: true,
      commitSha,
      id: input.id,
      relPath: newRelPath,
      ...(archivedRelPath !== undefined ? { archivedRelPath } : {}),
      indexUpdated: sync.indexUpdated,
      ...(sync.indexError !== undefined ? { indexError: sync.indexError } : {}),
    };
  });
}

export type RetireNoteInput = {
  vaultDir: string;
  id: string;
  reason: string;
  caller: CallerFacts;
  now?: Date;
  runGit: RunGit;
  indexSync?: IndexSyncPort;
};

export async function retireNote(
  input: RetireNoteInput,
): Promise<VaultMutationResult> {
  assertAuthorized(input.caller, { kind: "retire" });
  if (!isValidNoteId(input.id)) {
    throw new KnowledgeError(1, "invalid-id", `Invalid note id: ${input.id}`);
  }
  const cleanReason = validateReasonText(input.reason);
  const vaultRootReal = resolveSafeVaultRoot(input.vaultDir, {
    requireGitDir: true,
  });
  const today = formatUtcIsoDate(input.now);

  return await withVaultLock(vaultRootReal, {}, async () => {
    const { notes } = scanVaultNotes(vaultRootReal);
    const byId = parseVaultNoteIndex(notes);
    const existing = byId.get(input.id);
    if (!existing) {
      throw new KnowledgeError(
        1,
        "note-not-found",
        `Note not found: ${input.id}`,
      );
    }
    const existingFm = existing.parsed.frontmatter;
    if (
      isArchiveRelPath(existing.relPath) ||
      existingFm.status === "retired" ||
      existingFm.status === "superseded"
    ) {
      throw new KnowledgeError(
        1,
        "already-archived",
        `Note '${input.id}' is already retired or archived`,
      );
    }

    const archivedRelPath = archiveRelPathFor(existing.relPath);
    const retiredFm: NoteFrontmatter = {
      schema_version: SCHEMA_VERSION,
      id: existingFm.id,
      title: existingFm.title,
      scope: existingFm.scope,
      category: existingFm.category,
      status: "retired",
      decay_profile: existingFm.decay_profile,
      created: existingFm.created,
      updated: today,
      verified_at: existingFm.verified_at,
      related_targets: existingFm.related_targets,
      tags: existingFm.tags,
      retired_reason: cleanReason,
      extraScalars: existingFm.extraScalars,
    };
    const retiredRaw = serializeNote(retiredFm, existing.parsed.body);

    const virtualNotes = notes.map((n) =>
      n.relPath === existing.relPath
        ? { relPath: archivedRelPath, raw: retiredRaw }
        : n,
    );
    assertVirtualVaultClean(virtualNotes, new Set([archivedRelPath]));

    moveNoteInsideVault(
      vaultRootReal,
      existing.relPath,
      archivedRelPath,
      input.runGit,
    );
    writeTextFileAtomicUnderVault(vaultRootReal, archivedRelPath, retiredRaw);
    runVaultGitOrThrow(
      input.runGit,
      vaultRootReal,
      ["add", "--", archivedRelPath],
      "git add",
    );
    const msg = buildAuditMessage(`chore(knowledge): retire ${input.id}`, [
      ["op", "retire"],
      ["channel", input.caller.channel],
      ["reason", cleanReason],
    ]);
    runVaultGitOrThrow(
      input.runGit,
      vaultRootReal,
      [...VAULT_GIT_AUTHOR, "commit", "-q", "-m", msg],
      "git commit",
    );
    const commitSha = readVaultHeadSha(input.runGit, vaultRootReal);

    const sync = await runPostCommitIndexSync(vaultRootReal, input.indexSync);
    return {
      committed: true,
      commitSha,
      id: input.id,
      relPath: existing.relPath,
      archivedRelPath,
      indexUpdated: sync.indexUpdated,
      ...(sync.indexError !== undefined ? { indexError: sync.indexError } : {}),
    };
  });
}

export type VerifyNoteInput = {
  vaultDir: string;
  id: string;
  reason: string;
  repoCommits?: Readonly<Record<string, string>>;
  reposConfig: ReposConfig;
  caller: CallerFacts;
  now?: Date;
  runGit: RunGit;
  indexSync?: IndexSyncPort;
  checkLocalPathSafe?: (localPath: string) => boolean;
};

export async function verifyNote(
  input: VerifyNoteInput,
): Promise<VaultMutationResult> {
  if (!isValidNoteId(input.id)) {
    throw new KnowledgeError(1, "invalid-id", `Invalid note id: ${input.id}`);
  }
  const cleanReason = validateReasonText(input.reason);
  if (input.repoCommits) {
    for (const [repo, sha] of Object.entries(input.repoCommits)) {
      if (!isValidRepoKey(repo)) {
        throw new KnowledgeError(
          1,
          "invalid-target-repo",
          `Invalid repo key in repoCommits: ${repo}`,
        );
      }
      if (!isValidCommitSha(sha)) {
        throw new KnowledgeError(
          1,
          "invalid-verified-commit",
          `Invalid commit SHA for ${repo}: ${sha}`,
        );
      }
    }
  }

  const vaultRootReal = resolveSafeVaultRoot(input.vaultDir, {
    requireGitDir: true,
  });
  const isLocalSafe = input.checkLocalPathSafe ?? assertSafeLocalRepoDir;
  const today = formatUtcIsoDate(input.now);

  return await withVaultLock(vaultRootReal, {}, async () => {
    const { notes } = scanVaultNotes(vaultRootReal);
    const byId = parseVaultNoteIndex(notes);
    const existing = byId.get(input.id);
    if (!existing) {
      throw new KnowledgeError(
        1,
        "note-not-found",
        `Note not found: ${input.id}`,
      );
    }

    const existingFm = existing.parsed.frontmatter;
    if (
      isArchiveRelPath(existing.relPath) ||
      existingFm.status === "retired" ||
      existingFm.status === "superseded" ||
      existingFm.status === "draft"
    ) {
      throw new KnowledgeError(
        1,
        "note-not-verifiable",
        `Only active or stale notes can be verified: ${input.id}`,
      );
    }

    assertAuthorized(input.caller, {
      kind: "verify",
      scope: existingFm.scope,
    });

    const nextTargets: RelatedTarget[] = [];
    for (const target of existingFm.related_targets) {
      const repoCfg = input.reposConfig.repos[target.repo];
      const localPath = repoCfg?.local_path;
      const safeLocalPath =
        localPath !== undefined && isLocalSafe(localPath) ? localPath : null;
      const explicitSha = input.repoCommits?.[target.repo];

      let nextCommit: string;
      if (explicitSha !== undefined) {
        if (safeLocalPath !== null) {
          const check = input.runGit(
            [
              "-C",
              safeLocalPath,
              "cat-file",
              "-t",
              "--end-of-options",
              explicitSha,
            ],
            safeLocalPath,
          );
          if (!check.ok || check.stdout.trim() !== "commit") {
            throw new KnowledgeError(
              1,
              "unverified-commit",
              `Commit ${explicitSha} not found as commit in ${target.repo}`,
            );
          }
        }
        nextCommit = explicitSha;
      } else if (safeLocalPath !== null && repoCfg !== undefined) {
        if (!isValidDefaultBranch(repoCfg.default_branch)) {
          throw new KnowledgeError(
            1,
            "invalid-default-branch",
            `Invalid default_branch for ${target.repo}: ${repoCfg.default_branch}`,
          );
        }
        const headRes = input.runGit(
          [
            "-C",
            safeLocalPath,
            "rev-parse",
            "--verify",
            "--end-of-options",
            repoCfg.default_branch,
          ],
          safeLocalPath,
        );
        const resolvedSha = headRes.ok ? headRes.stdout.trim() : "";
        if (!headRes.ok || !isValidCommitSha(resolvedSha)) {
          throw new KnowledgeError(
            2,
            "git-failed",
            `Failed to resolve ${repoCfg.default_branch} HEAD for ${target.repo}`,
          );
        }
        nextCommit = resolvedSha;
      } else {
        throw new KnowledgeError(
          1,
          "missing-commit-evidence",
          `No local_path HEAD or explicit commit SHA provided for ${target.repo}`,
        );
      }

      nextTargets.push({
        repo: target.repo,
        verified_commit: nextCommit,
        paths: target.paths,
      });
    }

    const updatedFm: NoteFrontmatter = {
      schema_version: SCHEMA_VERSION,
      id: existingFm.id,
      title: existingFm.title,
      scope: existingFm.scope,
      category: existingFm.category,
      status: "active",
      decay_profile: existingFm.decay_profile,
      created: existingFm.created,
      updated: today,
      verified_at: today,
      related_targets: nextTargets,
      tags: existingFm.tags,
      extraScalars: existingFm.extraScalars,
    };
    const updatedRaw = serializeNote(updatedFm, existing.parsed.body);
    const virtualNotes = notes.map((n) =>
      n.relPath === existing.relPath
        ? { relPath: existing.relPath, raw: updatedRaw }
        : n,
    );
    assertVirtualVaultClean(virtualNotes, new Set([existing.relPath]));

    let commitSha: string;
    if (updatedRaw === existing.raw.replace(/\r\n/g, "\n")) {
      commitSha = readVaultHeadSha(input.runGit, vaultRootReal);
    } else {
      writeTextFileAtomicUnderVault(
        vaultRootReal,
        existing.relPath,
        updatedRaw,
      );
      runVaultGitOrThrow(
        input.runGit,
        vaultRootReal,
        ["add", "--", existing.relPath],
        "git add",
      );
      const msg = buildAuditMessage(`chore(knowledge): verify ${input.id}`, [
        ["op", "verify"],
        ["channel", input.caller.channel],
        ["scope", existingFm.scope],
        ["reason", cleanReason],
      ]);
      runVaultGitOrThrow(
        input.runGit,
        vaultRootReal,
        [...VAULT_GIT_AUTHOR, "commit", "-q", "-m", msg],
        "git commit",
      );
      commitSha = readVaultHeadSha(input.runGit, vaultRootReal);
    }

    const sync = await runPostCommitIndexSync(vaultRootReal, input.indexSync);
    return {
      committed: true,
      commitSha,
      id: input.id,
      relPath: existing.relPath,
      indexUpdated: sync.indexUpdated,
      ...(sync.indexError !== undefined ? { indexError: sync.indexError } : {}),
    };
  });
}
