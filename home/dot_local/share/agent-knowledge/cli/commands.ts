import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CallerChannel, CallerFacts } from "../core/caller.ts";
import { lintVaultNotes } from "../core/lint.ts";
import {
  CATEGORIES,
  DECAY_PROFILES,
  KnowledgeError,
  type Category,
  type DecayProfile,
  type ExtraScalarEntry,
  type ExtraScalarValue,
  type FreshnessStorePort,
  type IndexSyncPort,
  type RelatedTarget,
  type RunGit,
} from "../core/types.ts";
import { collectCallerFacts } from "../storage/caller-facts.ts";
import { checkFreshness } from "../storage/freshness.ts";
import { loadReposConfigFile } from "../storage/fs-safe.ts";
import { defaultRunGit } from "../storage/git.ts";
import {
  retireNote,
  verifyNote,
  writeNote,
} from "../storage/vault-mutations.ts";
import { initVault, scanVaultNotes } from "../storage/vault-scan.ts";

export const CLI_USAGE = `agent-knowledge - centralized Markdown wiki knowledge CLI

Usage:
  agent-knowledge init [--vault <path>] [--json]
  agent-knowledge lint [--vault <path>] [--json]
  agent-knowledge write --id <id> --title <title> --scope <scope> --category <cat> [options]
  agent-knowledge verify --id <id> --reason <text> [--commit <repo>=<sha>...] [options]
  agent-knowledge retire <id> --reason <text> [--vault <path>] [--json]
  agent-knowledge check-freshness [--vault <path>] [--config <path>] [--json]

Subcommands:
  init             Initialize an empty pure-Markdown Git vault
  lint             Deterministically validate schema, links, security, and layout
  write            Create, update, or supersede a knowledge note
  verify           Refresh verified_commit and verified_at with a reason
  retire           Human-only archival without replacement (99_archive/)
  check-freshness  Classify note targets offline via local Git refs

Global options:
  --vault <path>   Override vault path (default: $AGENT_KNOWLEDGE_VAULT or ~/knowledge)
  --config <path>  Override config dir (default: $AGENT_KNOWLEDGE_CONFIG_DIR or ~/.config/knowledge)
  --cache <path>   Override cache dir (default: $AGENT_KNOWLEDGE_CACHE_DIR or ~/.cache/knowledge)
  --json           Emit JSON output
  -h, --help       Show this help
`;

export type CliIo = {
  env: Record<string, string | undefined>;
  cwd: string;
  stdout: { write(chunk: string): unknown };
  stderr: { write(chunk: string): unknown };
  stdinText?: string;
  runGit?: RunGit;
  indexSync?: IndexSyncPort;
  freshnessStore?: FreshnessStorePort;
  callerOverrides?: Parameters<typeof collectCallerFacts>[1];
};

const GLOBAL_VALUE_FLAGS = new Set(["vault", "config", "cache"]);

const SUBCOMMAND_VALUE_FLAGS: Record<string, ReadonlySet<string>> = {
  init: new Set(),
  lint: new Set(),
  write: new Set([
    "mode",
    "id",
    "title",
    "scope",
    "category",
    "decay-profile",
    "tags",
    "tag",
    "body",
    "body-file",
    "expected-hash",
    "supersedes",
    "reason",
    "related-targets",
    "extra-scalars",
  ]),
  verify: new Set(["id", "reason", "commit"]),
  retire: new Set(["id", "reason"]),
  "check-freshness": new Set(),
};

type ParsedArgs = {
  help: boolean;
  json: boolean;
  values: Map<string, string[]>;
  positionals: string[];
};

function parseSubcommandArgs(
  subcommand: string,
  rest: readonly string[],
): ParsedArgs {
  const allowedValueFlags = SUBCOMMAND_VALUE_FLAGS[subcommand];
  if (!allowedValueFlags) {
    throw new KnowledgeError(
      1,
      "unknown-command",
      `Unknown command: ${subcommand}`,
    );
  }

  const values = new Map<string, string[]>();
  const positionals: string[] = [];
  let help = false;
  let json = false;
  let onlyPositionals = false;

  const pushValue = (key: string, val: string) => {
    const existing = values.get(key);
    if (existing) existing.push(val);
    else values.set(key, [val]);
  };

  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === undefined) continue;
    if (onlyPositionals) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      onlyPositionals = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      help = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const flag = eq === -1 ? token.slice(2) : token.slice(2, eq);
      const isValueFlag =
        GLOBAL_VALUE_FLAGS.has(flag) || allowedValueFlags.has(flag);
      if (!isValueFlag) {
        throw new KnowledgeError(
          1,
          "unknown-flag",
          `Unknown option --${flag} for ${subcommand}`,
        );
      }
      if (eq !== -1) {
        pushValue(flag, token.slice(eq + 1));
      } else {
        const nextVal = rest[i + 1];
        if (nextVal === undefined) {
          throw new KnowledgeError(
            1,
            "missing-flag-value",
            `Missing value for --${flag}`,
          );
        }
        i += 1;
        // Value position: literal values such as "--help" stay values, not help triggers
        pushValue(flag, nextVal);
      }
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      throw new KnowledgeError(1, "unknown-flag", `Unknown option ${token}`);
    }
    positionals.push(token);
  }

  return { help, json, values, positionals };
}

function lastFlag(
  values: Map<string, string[]>,
  name: string,
): string | undefined {
  const list = values.get(name);
  if (!list || list.length === 0) return undefined;
  return list[list.length - 1];
}

function resolveHome(env: Record<string, string | undefined>): string {
  const envHome = env.HOME;
  if (typeof envHome === "string" && envHome.trim() !== "") return envHome;
  return homedir();
}

function resolvePaths(
  env: Record<string, string | undefined>,
  values: Map<string, string[]>,
): { vaultDir: string; configDir: string; cacheDir: string } {
  const home = resolveHome(env);
  const vaultDir =
    lastFlag(values, "vault") ??
    env.AGENT_KNOWLEDGE_VAULT ??
    join(home, "knowledge");
  const configDir =
    lastFlag(values, "config") ??
    env.AGENT_KNOWLEDGE_CONFIG_DIR ??
    join(home, ".config", "knowledge");
  const cacheDir =
    lastFlag(values, "cache") ??
    env.AGENT_KNOWLEDGE_CACHE_DIR ??
    join(home, ".cache", "knowledge");
  return { vaultDir, configDir, cacheDir };
}

function readBodyFileNoFollow(filePath: string): string {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new KnowledgeError(
        2,
        "symlink-rejected",
        `--body-file cannot be a symlink: ${filePath}`,
      );
    }
    throw new KnowledgeError(
      1,
      "body-file-unreadable",
      `Cannot open --body-file ${filePath} (${code ?? "error"})`,
    );
  }
  try {
    if (!fstatSync(fd).isFile()) {
      throw new KnowledgeError(
        1,
        "body-file-unreadable",
        `--body-file is not a regular file: ${filePath}`,
      );
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function parseRelatedTargetsJson(raw: string): RelatedTarget[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KnowledgeError(
      1,
      "invalid-related-targets",
      "--related-targets must be valid JSON array",
    );
  }
  if (!Array.isArray(parsed)) {
    throw new KnowledgeError(
      1,
      "invalid-related-targets",
      "--related-targets must be a JSON array",
    );
  }
  return parsed.map((item) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new KnowledgeError(
        1,
        "invalid-related-targets",
        "Each related_targets element must be an object",
      );
    }
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.repo !== "string" ||
      typeof obj.verified_commit !== "string" ||
      !Array.isArray(obj.paths) ||
      !obj.paths.every((p) => typeof p === "string")
    ) {
      throw new KnowledgeError(
        1,
        "invalid-related-targets",
        "Each related_targets element requires repo, verified_commit, and paths[]",
      );
    }
    return {
      repo: obj.repo,
      verified_commit: obj.verified_commit,
      paths: obj.paths,
    };
  });
}

function parseExtraScalarsJson(raw: string): ExtraScalarEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KnowledgeError(
      1,
      "invalid-extra-scalars",
      "--extra-scalars must be valid JSON object",
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new KnowledgeError(
      1,
      "invalid-extra-scalars",
      "--extra-scalars must be a JSON object",
    );
  }
  const out: ExtraScalarEntry[] = [];
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (
      v !== null &&
      typeof v !== "string" &&
      typeof v !== "number" &&
      typeof v !== "boolean"
    ) {
      throw new KnowledgeError(
        1,
        "invalid-extra-scalars",
        `Extra scalar '${k}' must be string, number, boolean, or null`,
      );
    }
    out.push([k, v as ExtraScalarValue]);
  }
  return out;
}

function parseCommitOverrides(
  entries: readonly string[],
): Readonly<Record<string, string>> {
  const map: Record<string, string> = {};
  for (const item of entries) {
    const eq = item.indexOf("=");
    if (eq <= 0 || eq === item.length - 1) {
      throw new KnowledgeError(
        1,
        "invalid-commit-arg",
        `--commit must be in <repo_key>=<sha> form: ${item}`,
      );
    }
    const repo = item.slice(0, eq);
    const sha = item.slice(eq + 1);
    map[repo] = sha;
  }
  return map;
}

function emitResult(
  io: CliIo,
  json: boolean,
  payload: unknown,
  textLine: string,
): void {
  if (json) {
    io.stdout.write(`${JSON.stringify(payload)}\n`);
  } else {
    io.stdout.write(`${textLine}\n`);
  }
}

function warnIfIndexStale(
  io: CliIo,
  result: {
    committed: true;
    commitSha: string;
    indexUpdated: boolean;
    indexError?: string;
  },
): void {
  if (!result.indexUpdated && result.indexError !== undefined) {
    io.stderr.write(
      `agent-knowledge: committed ${result.commitSha}, but index sync failed (${result.indexError}); run 'agent-knowledge reindex' to resync\n`,
    );
  }
}

function callerForCli(io: CliIo, channel: CallerChannel = "cli"): CallerFacts {
  return collectCallerFacts(channel, {
    env: io.env,
    ...io.callerOverrides,
  });
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = {
    env: process.env,
    cwd: process.cwd(),
    stdout: process.stdout,
    stderr: process.stderr,
  },
): Promise<number> {
  const sub = argv[0];
  if (sub === "-h" || sub === "--help" || sub === "help") {
    io.stdout.write(CLI_USAGE);
    return 0;
  }
  if (sub === undefined) {
    io.stdout.write(CLI_USAGE);
    return 1;
  }
  if (sub.startsWith("-")) {
    io.stderr.write(`agent-knowledge: unknown option ${sub}\n`);
    return 1;
  }

  let parsed: ParsedArgs;
  try {
    parsed = parseSubcommandArgs(sub, argv.slice(1));
  } catch (error) {
    const exitCode = error instanceof KnowledgeError ? error.exitCode : 1;
    io.stderr.write(
      `agent-knowledge: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return exitCode;
  }

  if (parsed.help) {
    io.stdout.write(CLI_USAGE);
    return 0;
  }

  const paths = resolvePaths(io.env, parsed.values);
  const runGit = io.runGit ?? defaultRunGit;

  try {
    if (sub === "init") {
      const res = initVault(paths.vaultDir, runGit);
      emitResult(
        io,
        parsed.json,
        res,
        `Initialized vault at ${res.vaultDir} (committed=${String(res.committed)})`,
      );
      return 0;
    }

    if (sub === "lint") {
      const { vaultDir, notes } = scanVaultNotes(paths.vaultDir);
      const { issues } = lintVaultNotes(notes);
      if (issues.length > 0) {
        if (parsed.json) {
          io.stdout.write(
            `${JSON.stringify({ ok: false, vaultDir, checked: notes.length, issues })}\n`,
          );
        } else {
          for (const issue of issues) {
            io.stderr.write(
              `${issue.relPath}: [${issue.code}] ${issue.message}\n`,
            );
          }
        }
        return 1;
      }
      emitResult(
        io,
        parsed.json,
        { ok: true, vaultDir, checked: notes.length, issues: [] },
        `lint ok (${notes.length} note(s))`,
      );
      return 0;
    }

    if (sub === "write") {
      const modeRaw = lastFlag(parsed.values, "mode") ?? "create";
      if (
        modeRaw !== "create" &&
        modeRaw !== "update" &&
        modeRaw !== "supersedes"
      ) {
        throw new KnowledgeError(
          1,
          "invalid-mode",
          `--mode must be create, update, or supersedes (got ${modeRaw})`,
        );
      }
      const id = lastFlag(parsed.values, "id");
      const title = lastFlag(parsed.values, "title");
      const scope = lastFlag(parsed.values, "scope");
      const categoryRaw = lastFlag(parsed.values, "category");
      if (!id || !title || !scope || !categoryRaw) {
        throw new KnowledgeError(
          1,
          "missing-required-flag",
          "write requires --id, --title, --scope, and --category",
        );
      }
      if (!(CATEGORIES as readonly string[]).includes(categoryRaw)) {
        throw new KnowledgeError(
          1,
          "invalid-category",
          `Invalid --category '${categoryRaw}'`,
        );
      }
      const category = categoryRaw as Category;

      const decayRaw = lastFlag(parsed.values, "decay-profile");
      if (
        decayRaw !== undefined &&
        !(DECAY_PROFILES as readonly string[]).includes(decayRaw)
      ) {
        throw new KnowledgeError(
          1,
          "invalid-decay-profile",
          `Invalid --decay-profile '${decayRaw}'`,
        );
      }

      const bodyDirect = lastFlag(parsed.values, "body");
      const bodyFile = lastFlag(parsed.values, "body-file");
      let body: string;
      if (bodyDirect !== undefined && bodyFile !== undefined) {
        throw new KnowledgeError(
          1,
          "conflicting-body-flags",
          "Specify either --body or --body-file, not both",
        );
      } else if (bodyDirect !== undefined) {
        body = bodyDirect;
      } else if (bodyFile !== undefined) {
        body = readBodyFileNoFollow(bodyFile);
      } else if (io.stdinText !== undefined) {
        body = io.stdinText;
      } else {
        throw new KnowledgeError(
          1,
          "missing-body",
          "write requires --body or --body-file",
        );
      }

      const tagsCsv = parsed.values.get("tags") ?? [];
      const tagsSingle = parsed.values.get("tag") ?? [];
      const tags = [
        ...tagsCsv.flatMap((v) =>
          v
            .split(",")
            .map((t) => t.trim())
            .filter((t) => t.length > 0),
        ),
        ...tagsSingle,
      ];

      const rawTargets = lastFlag(parsed.values, "related-targets");
      const relatedTargets =
        rawTargets !== undefined
          ? parseRelatedTargetsJson(rawTargets)
          : undefined;

      const rawExtra = lastFlag(parsed.values, "extra-scalars");
      const extraScalars =
        rawExtra !== undefined ? parseExtraScalarsJson(rawExtra) : undefined;

      const expectedHash = lastFlag(parsed.values, "expected-hash");
      const supersedesId = lastFlag(parsed.values, "supersedes");
      const reason = lastFlag(parsed.values, "reason");

      const res = await writeNote({
        vaultDir: paths.vaultDir,
        mode: modeRaw,
        id,
        title,
        scope,
        category,
        ...(decayRaw !== undefined
          ? { decayProfile: decayRaw as DecayProfile }
          : {}),
        ...(tags.length > 0 || parsed.values.has("tags") ? { tags } : {}),
        ...(relatedTargets !== undefined ? { relatedTargets } : {}),
        body,
        ...(expectedHash !== undefined ? { expectedHash } : {}),
        ...(supersedesId !== undefined ? { supersedesId } : {}),
        ...(extraScalars !== undefined ? { extraScalars } : {}),
        ...(reason !== undefined ? { reason } : {}),
        caller: callerForCli(io),
        runGit,
        ...(io.indexSync !== undefined ? { indexSync: io.indexSync } : {}),
      });
      warnIfIndexStale(io, res);
      emitResult(
        io,
        parsed.json,
        res,
        `${modeRaw} ${res.id} -> ${res.relPath} (${res.commitSha.slice(0, 7)})`,
      );
      return 0;
    }

    if (sub === "verify") {
      const id = lastFlag(parsed.values, "id") ?? parsed.positionals[0];
      const reason = lastFlag(parsed.values, "reason");
      if (!id || !reason) {
        throw new KnowledgeError(
          1,
          "missing-required-flag",
          "verify requires --id and --reason",
        );
      }
      const commitArgs = parsed.values.get("commit") ?? [];
      const repoCommits =
        commitArgs.length > 0 ? parseCommitOverrides(commitArgs) : undefined;
      const reposConfig = loadReposConfigFile(paths.configDir);

      const res = await verifyNote({
        vaultDir: paths.vaultDir,
        id,
        reason,
        ...(repoCommits !== undefined ? { repoCommits } : {}),
        reposConfig,
        caller: callerForCli(io),
        runGit,
        ...(io.indexSync !== undefined ? { indexSync: io.indexSync } : {}),
      });
      warnIfIndexStale(io, res);
      emitResult(
        io,
        parsed.json,
        res,
        `verified ${res.id} (${res.commitSha.slice(0, 7)})`,
      );
      return 0;
    }

    if (sub === "retire") {
      const id = lastFlag(parsed.values, "id") ?? parsed.positionals[0];
      const reason = lastFlag(parsed.values, "reason");
      if (!id || !reason) {
        throw new KnowledgeError(
          1,
          "missing-required-flag",
          "retire requires <id> (or --id) and --reason",
        );
      }
      const res = await retireNote({
        vaultDir: paths.vaultDir,
        id,
        reason,
        caller: callerForCli(io),
        runGit,
        ...(io.indexSync !== undefined ? { indexSync: io.indexSync } : {}),
      });
      warnIfIndexStale(io, res);
      emitResult(
        io,
        parsed.json,
        res,
        `retired ${res.id} -> ${res.archivedRelPath ?? res.relPath} (${res.commitSha.slice(0, 7)})`,
      );
      return 0;
    }

    if (sub === "check-freshness") {
      const reposConfig = loadReposConfigFile(paths.configDir);
      const res = await checkFreshness({
        vaultDir: paths.vaultDir,
        reposConfig,
        runGit,
        ...(io.freshnessStore !== undefined
          ? { freshnessStore: io.freshnessStore }
          : {}),
      });
      if (res.storeError !== undefined) {
        io.stderr.write(
          `agent-knowledge: check-freshness store update failed: ${res.storeError}\n`,
        );
        if (parsed.json) {
          io.stdout.write(`${JSON.stringify(res)}\n`);
        }
        return 2;
      }
      emitResult(
        io,
        parsed.json,
        res,
        `check-freshness: ${res.records.length} path(s) checked`,
      );
      return 0;
    }

    io.stderr.write(`agent-knowledge: unknown command: ${sub}\n`);
    return 1;
  } catch (error) {
    const exitCode = error instanceof KnowledgeError ? error.exitCode : 2;
    const msg = error instanceof Error ? error.message : String(error);
    io.stderr.write(`agent-knowledge: ${msg}\n`);
    return exitCode;
  }
}
