/**
 * Exposure rules: the loader and matchers for exposure-rules.json, split out
 * of offload.ts so that offload-run-core.ts can use them without depending on
 * the offload entrance. A leaf module: it imports nothing from this directory.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

/**
 * The read-deny list, the edit-deny extras, the names that may hold secrets and
 * the secret shapes live in exposure-rules.json next to this file: one source
 * for the offload entrance, opencode.jsonc (kept equal by a test) and, later,
 * the search tool. This module is imported by route and review as well, so the
 * file is read on first use, not at import: a missing or broken file refuses an
 * offload and leaves route working.
 *
 * readDeny is mirrored in opencode.jsonc. secretFilePatterns is the subset of
 * readDeny that names files which may hold secrets: the entrance refuses a work
 * tree containing one, because opencode's write tool reads a denied file before
 * its permission check refuses the write, so the deny list alone does not keep
 * the content from the agent. A fixed name list, not "every ignored or
 * untracked file", because .tmp/ and node_modules/ would refuse every tree.
 */
export type ExposureRules = {
  readDeny: readonly string[];
  editDenyExtra: readonly string[];
  /** readDeny followed by editDenyExtra. */
  editDeny: readonly string[];
  secretFilePatterns: readonly string[];
  secretShapes: readonly { name: string; pattern: RegExp }[];
  readDenyRes: readonly RegExp[];
  editDenyRes: readonly RegExp[];
  secretFileRes: readonly RegExp[];
};

export type RulesLoad =
  | { ok: true; rules: ExposureRules }
  | { ok: false; reason: string };

export const EXPOSURE_RULES_FILE = "exposure-rules.json";
const SHAPE_FLAGS = /^[imsu]*$/;

function stringList(value: unknown, name: string): string[] | string {
  if (!Array.isArray(value)) return `${name} が配列でない`;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item === "") {
      return `${name} に空でない文字列でない要素がある`;
    }
    out.push(item);
  }
  return out;
}

/** Validate parsed JSON into rules; every failure is a reason, never an empty rule. */
export function parseExposureRules(value: unknown): RulesLoad {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "ルールの JSON がオブジェクトでない" };
  }
  const obj = value as Record<string, unknown>;
  if (obj.v !== 1) return { ok: false, reason: "ルールの v が 1 でない" };
  const lists: Record<string, string[]> = {};
  for (const key of ["readDeny", "editDenyExtra", "secretFilePatterns"]) {
    const list = stringList(obj[key], key);
    if (typeof list === "string") return { ok: false, reason: list };
    lists[key] = list;
  }
  for (const key of ["readDeny", "secretFilePatterns"]) {
    if ((lists[key] as string[]).length === 0) {
      return { ok: false, reason: `${key} が空` };
    }
  }
  if (!Array.isArray(obj.secretShapes) || obj.secretShapes.length === 0) {
    return { ok: false, reason: "secretShapes が配列でないか空" };
  }
  const secretShapes: { name: string; pattern: RegExp }[] = [];
  for (const raw of obj.secretShapes as unknown[]) {
    const shape = raw as Record<string, unknown> | null;
    if (
      typeof shape !== "object" ||
      shape === null ||
      typeof shape.name !== "string" ||
      shape.name === "" ||
      typeof shape.pattern !== "string" ||
      shape.pattern === "" ||
      typeof shape.flags !== "string" ||
      !SHAPE_FLAGS.test(shape.flags)
    ) {
      return { ok: false, reason: "secretShapes の要素の形が違う" };
    }
    try {
      secretShapes.push({
        name: shape.name,
        pattern: new RegExp(shape.pattern, shape.flags),
      });
    } catch {
      return {
        ok: false,
        reason: `secretShapes の正規表現がコンパイルできない: ${shape.name}`,
      };
    }
  }
  const readDeny = lists.readDeny as string[];
  const editDenyExtra = lists.editDenyExtra as string[];
  const secretFilePatterns = lists.secretFilePatterns as string[];
  const editDeny = [...readDeny, ...editDenyExtra];
  return {
    ok: true,
    rules: {
      readDeny,
      editDenyExtra,
      editDeny,
      secretFilePatterns,
      secretShapes,
      readDenyRes: readDeny.map(globToRegExp),
      editDenyRes: editDeny.map(globToRegExp),
      secretFileRes: secretFilePatterns.map(globToRegExp),
    },
  };
}

let rulesMemo: RulesLoad | undefined;

/**
 * Read exposure-rules.json beside this module on the first call and keep the
 * result, success or failure, for the life of the process.
 */
export function loadExposureRules(): RulesLoad {
  if (rulesMemo !== undefined) return rulesMemo;
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      readFileSync(join(import.meta.dirname, EXPOSURE_RULES_FILE), "utf8"),
    );
  } catch (e) {
    const code = errnoCode(e);
    rulesMemo = {
      ok: false,
      reason:
        code === "ENOENT"
          ? `${EXPOSURE_RULES_FILE} がない`
          : `${EXPOSURE_RULES_FILE} を読めない（${code ?? "JSON として読めない"}）`,
    };
    return rulesMemo;
  }
  rulesMemo = parseExposureRules(parsed);
  return rulesMemo;
}

/** For callers that have already refused a failed load: throws if it failed. */
export function requireExposureRules(): ExposureRules {
  const loaded = loadExposureRules();
  if (!loaded.ok)
    throw new Error(`exposure rules unavailable: ${loaded.reason}`);
  return loaded.rules;
}

export const readDeny = (): readonly string[] =>
  requireExposureRules().readDeny;
export const editDenyExtra = (): readonly string[] =>
  requireExposureRules().editDenyExtra;
export const editDeny = (): readonly string[] =>
  requireExposureRules().editDeny;
export const secretFilePatterns = (): readonly string[] =>
  requireExposureRules().secretFilePatterns;

/**
 * Compile a permission pattern the way opencode's `Wildcard.match` does:
 * `*` and `**` both become `.*` (crossing `/`) and `?` one character.
 * Not a globstar: `**\/.env` needs a `/` before `.env`, so it misses the
 * worktree root, whose files opencode matches as bare relative paths. That
 * is why READ_DENY carries a root form next to each `**\/` pattern.
 */
export function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "s");
}

/** True when the path (or something beneath it, if a directory) is denied. */
export function matchesDeny(relPath: string, kind: "read" | "edit"): boolean {
  const rules = requireExposureRules();
  const res = kind === "read" ? rules.readDenyRes : rules.editDenyRes;
  return res.some((re) => re.test(relPath) || re.test(`${relPath}/x`));
}

export function isSecretFilePath(
  rules: ExposureRules,
  rel: string,
  mayHaveChildren: boolean,
): boolean {
  return rules.secretFileRes.some(
    (re) => re.test(rel) || (mayHaveChildren && re.test(`${rel}/x`)),
  );
}
