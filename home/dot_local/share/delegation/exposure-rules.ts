/**
 * Exposure rules: the loader and matcher for exposure-rules.json, used by
 * launch.ts to refuse a work tree that holds files which may carry secrets. A
 * leaf module: it imports nothing from this directory.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException).code;
}

/**
 * The read-deny list, the edit-deny extras, the names that may hold secrets and
 * the secret shapes live in exposure-rules.json next to this file. The file is
 * read on first use, not at import: a missing or broken file refuses a launch.
 *
 * secretFilePatterns is the subset of readDeny that names files which may hold
 * secrets: a launch refuses a work tree containing one. A fixed name list, not
 * "every ignored or untracked file", because .tmp/ and node_modules/ would
 * refuse every tree. The names of another agent's configuration and credential
 * locations stay in the list as a secret check.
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

const EXPOSURE_RULES_FILE = "exposure-rules.json";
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
function parseExposureRules(value: unknown): RulesLoad {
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

/**
 * Compile a permission pattern with `*` and `**` as the same wildcard:
 * `*` and `**` both become `.*` (crossing `/`) and `?` one character.
 * Not a globstar: `**\/.env` needs a `/` before `.env`, so it misses the
 * worktree root, whose files match as bare relative paths. That
 * is why READ_DENY carries a root form next to each `**\/` pattern.
 */
function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "s");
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
