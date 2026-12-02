import { createHash } from "node:crypto";
import {
  CATEGORIES,
  DECAY_PROFILES,
  KnowledgeError,
  SCHEMA_VERSION,
  STATUSES,
  type Category,
  type DecayProfile,
  type ExtraScalarEntry,
  type ExtraScalarValue,
  type NoteFrontmatter,
  type ParsedNote,
  type RelatedTarget,
  type Status,
} from "./types.ts";

export function computeContentHash(raw: string): string {
  const lf = raw.replace(/\r\n/g, "\n");
  return createHash("sha256").update(lf, "utf8").digest("hex");
}

const RESERVED_KEYS = new Set([
  "schema_version",
  "id",
  "title",
  "scope",
  "category",
  "status",
  "decay_profile",
  "created",
  "updated",
  "verified_at",
  "related_targets",
  "tags",
  "superseded_by",
  "retired_reason",
]);

const STRING_RESERVED_KEYS = new Set([
  "id",
  "title",
  "scope",
  "category",
  "status",
  "decay_profile",
  "created",
  "updated",
  "verified_at",
  "superseded_by",
  "retired_reason",
]);

const TOP_KEY_RE = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/;
const SUB_KEY_RE = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/;

function failFm(message: string, code = "invalid-frontmatter"): never {
  throw new KnowledgeError(1, code, message);
}

function unescapeDoubleQuoted(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined)
      failFm("Unterminated escape in double-quoted string");
    i += 1;
    switch (next) {
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "n":
        out += "\n";
        break;
      case "t":
        out += "\t";
        break;
      case "r":
        out += "\r";
        break;
      case "/":
        out += "/";
        break;
      default:
        failFm(`Unsupported escape \\${next} in double-quoted string`);
    }
  }
  return out;
}

function parseDoubleQuoted(raw: string): {
  value: string;
  rest: string;
  endIndex: number;
} {
  let i = 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      return {
        value: unescapeDoubleQuoted(raw.slice(1, i)),
        rest: raw.slice(i + 1).trim(),
        endIndex: i + 1,
      };
    }
    i += 1;
  }
  failFm("Unterminated double-quoted YAML string");
}

function parseSingleQuoted(raw: string): {
  value: string;
  rest: string;
  endIndex: number;
} {
  let out = "";
  let i = 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "'") {
      if (raw[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      return { value: out, rest: raw.slice(i + 1).trim(), endIndex: i + 1 };
    }
    out += ch;
    i += 1;
  }
  failFm("Unterminated single-quoted YAML string");
}

function stripUnquotedComment(raw: string): string {
  const idx = raw.search(/\s+#/);
  if (idx === -1) return raw.trim();
  return raw.slice(0, idx).trim();
}

function assertValidTrailingRest(rest: string): void {
  if (rest === "" || rest.startsWith("#")) return;
  failFm(`Unexpected trailing content after quoted scalar: ${rest}`);
}

function assertNoYamlFeatureStart(rawTrimmed: string): void {
  if (rawTrimmed.startsWith("&") || rawTrimmed.startsWith("*")) {
    failFm("YAML anchors and aliases are not supported");
  }
  if (rawTrimmed.startsWith("!")) {
    failFm("YAML tags are not supported");
  }
  if (rawTrimmed.startsWith("{")) {
    failFm("YAML flow mappings are not supported");
  }
  if (rawTrimmed.startsWith("|") || rawTrimmed.startsWith(">")) {
    failFm("YAML block scalars are not supported");
  }
}

function parseYamlScalar(
  rawValue: string,
  options: { coerceString: boolean },
): ExtraScalarValue {
  const trimmed = rawValue.trim();
  if (trimmed === "") return null;
  if (trimmed.startsWith('"')) {
    const { value, rest } = parseDoubleQuoted(trimmed);
    assertValidTrailingRest(rest);
    return value;
  }
  if (trimmed.startsWith("'")) {
    const { value, rest } = parseSingleQuoted(trimmed);
    assertValidTrailingRest(rest);
    return value;
  }
  assertNoYamlFeatureStart(trimmed);
  if (trimmed.startsWith("[")) {
    failFm("Unexpected flow sequence where scalar was expected");
  }
  const clean = stripUnquotedComment(trimmed);
  if (clean === "" || clean.startsWith("#")) return null;
  if (/^(null|Null|NULL|~)$/.test(clean)) return null;
  if (options.coerceString) {
    return clean;
  }
  if (clean === "true" || clean === "True" || clean === "TRUE") return true;
  if (clean === "false" || clean === "False" || clean === "FALSE") return false;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(clean)) {
    const num = Number(clean);
    if (Number.isFinite(num)) return num;
  }
  return clean;
}

function parseFlowStringArray(rawValue: string): string[] {
  const trimmed = stripUnquotedComment(rawValue.trim());
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    failFm("Invalid flow array syntax");
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner === "") return [];
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && inner[i] === " ") i += 1;
    if (i >= inner.length) break;
    const slice = inner.slice(i);
    if (slice.startsWith('"')) {
      const { value, endIndex } = parseDoubleQuoted(slice);
      items.push(value);
      i += endIndex;
      while (i < inner.length && inner[i] === " ") i += 1;
      if (i < inner.length) {
        if (inner[i] !== ",") failFm("Expected comma in flow array");
        i += 1;
      }
    } else if (slice.startsWith("'")) {
      const { value, endIndex } = parseSingleQuoted(slice);
      items.push(value);
      i += endIndex;
      while (i < inner.length && inner[i] === " ") i += 1;
      if (i < inner.length) {
        if (inner[i] !== ",") failFm("Expected comma in flow array");
        i += 1;
      }
    } else {
      assertNoYamlFeatureStart(slice);
      if (slice.startsWith("[")) failFm("Nested arrays are not supported");
      const comma = inner.indexOf(",", i);
      const token = (
        comma === -1 ? inner.slice(i) : inner.slice(i, comma)
      ).trim();
      if (token === "" || /^(null|Null|NULL|~)$/.test(token)) {
        failFm("Flow string array cannot contain empty or null element");
      }
      if (token.includes(": "))
        failFm("Nested mapping inside flow array is forbidden");
      items.push(token);
      if (comma === -1) break;
      i = comma + 1;
    }
  }
  return items;
}

function parseListStringItem(afterDash: string): string {
  const trimmed = afterDash.trim();
  if (trimmed === "" || trimmed.startsWith("#")) {
    failFm("Empty or nested list item is not supported in string array");
  }
  if (!trimmed.startsWith('"') && !trimmed.startsWith("'")) {
    assertNoYamlFeatureStart(trimmed);
    if (trimmed.startsWith("["))
      failFm("Nested array list item is not supported");
    if (/^[A-Za-z0-9_-]+:(?:\s|$)/.test(trimmed)) {
      failFm("Nested mapping inside string list is not supported");
    }
  }
  const scalar = parseYamlScalar(trimmed, { coerceString: true });
  if (scalar === null) failFm("String array item cannot be null");
  return String(scalar);
}

type RelatedTargetBuilder = {
  seenKeys: Set<string>;
  repo?: string;
  verified_commit?: string;
  paths?: string[];
};

type ParseState =
  | { kind: "top" }
  | { kind: "pending_unknown_scalar"; key: string }
  | { kind: "tags_block"; dashIndent: number | null }
  | {
      kind: "rt_list";
      dashIndent: number | null;
      fieldIndent: number | null;
      inPathsBlock: boolean;
      pathsDashIndent: number | null;
      current: RelatedTargetBuilder | null;
    };

function finalizeRelatedTarget(
  builder: RelatedTargetBuilder | null,
): RelatedTarget | null {
  if (builder === null) return null;
  if (builder.repo === undefined || builder.verified_commit === undefined) {
    failFm("related_targets item must include repo and verified_commit");
  }
  return {
    repo: builder.repo,
    verified_commit: builder.verified_commit,
    paths: builder.paths ?? [],
  };
}

export function parseFrontmatter(raw: string): ParsedNote {
  const contentHash = computeContentHash(raw);
  const lf = raw.replace(/\r\n/g, "\n");
  if (lf.includes("\r")) {
    failFm("Stray CR character in note");
  }

  const lines = lf.split("\n");
  if (lines[0] !== "---") {
    failFm("Note must start with --- YAML frontmatter delimiter");
  }

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---") {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    failFm("Missing closing --- YAML frontmatter delimiter");
  }

  const fmLines = lines.slice(1, closeIdx);
  const body = lines.slice(closeIdx + 1).join("\n");

  const seenTopKeys = new Set<string>();
  const reservedScalars = new Map<string, ExtraScalarValue>();
  const extraScalars: ExtraScalarEntry[] = [];
  let tags: string[] = [];
  const relatedTargets: RelatedTarget[] = [];

  let state: ParseState = { kind: "top" };

  const applySubKey = (
    item: RelatedTargetBuilder,
    subKey: string,
    subRest: string,
    rtState: Extract<ParseState, { kind: "rt_list" }>,
  ) => {
    if (
      subKey !== "repo" &&
      subKey !== "verified_commit" &&
      subKey !== "paths"
    ) {
      failFm(`Unknown key in related_targets item: ${subKey}`);
    }
    if (item.seenKeys.has(subKey)) {
      failFm(
        `Duplicate key ${subKey} in related_targets item`,
        "duplicate-key",
      );
    }
    item.seenKeys.add(subKey);
    const rhs = subRest.trim();
    if (subKey === "paths") {
      if (rhs === "" || rhs.startsWith("#")) {
        item.paths = [];
        rtState.inPathsBlock = true;
        rtState.pathsDashIndent = null;
        return;
      }
      if (rhs.startsWith("[")) {
        item.paths = parseFlowStringArray(rhs);
        rtState.inPathsBlock = false;
        return;
      }
      failFm("related_targets[].paths must be a list");
    }
    rtState.inPathsBlock = false;
    if (rhs === "" || rhs.startsWith("#")) {
      failFm(`related_targets[].${subKey} must be a non-empty scalar`);
    }
    const scalar = parseYamlScalar(rhs, { coerceString: true });
    if (scalar === null) {
      failFm(`related_targets[].${subKey} cannot be null`);
    }
    if (subKey === "repo") item.repo = String(scalar);
    else item.verified_commit = String(scalar);
  };

  for (const line of fmLines) {
    if (line.includes("\t")) {
      failFm("Tab characters are not allowed in YAML frontmatter");
    }
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }

    const indent = line.length - line.trimStart().length;

    if (state.kind === "pending_unknown_scalar") {
      if (indent > 0) {
        failFm(`Nested YAML under '${state.key}' is not supported`);
      }
      state = { kind: "top" };
    }

    if (state.kind === "tags_block") {
      if (indent === 0 && !trimmed.startsWith("-")) {
        state = { kind: "top" };
      } else {
        if (!/^-(?:\s+|$)/.test(trimmed)) {
          failFm("Nested mapping inside tags block is not supported");
        }
        if (state.dashIndent === null) {
          state.dashIndent = indent;
        } else if (indent !== state.dashIndent) {
          failFm("Inconsistent indentation in tags block");
        }
        const afterDash = trimmed.slice(1);
        tags.push(parseListStringItem(afterDash));
        continue;
      }
    }

    if (state.kind === "rt_list") {
      if (indent === 0 && !trimmed.startsWith("-")) {
        const finalized = finalizeRelatedTarget(state.current);
        if (finalized !== null) relatedTargets.push(finalized);
        state = { kind: "top" };
      } else if (trimmed === "-" || trimmed.startsWith("- ")) {
        const afterDash = trimmed.slice(1);
        const isPathItem =
          state.inPathsBlock &&
          ((state.pathsDashIndent !== null &&
            indent === state.pathsDashIndent) ||
            (state.pathsDashIndent === null &&
              state.fieldIndent !== null &&
              indent >= state.fieldIndent &&
              state.dashIndent !== null &&
              indent > state.dashIndent));

        if (isPathItem) {
          if (state.pathsDashIndent === null) state.pathsDashIndent = indent;
          if (state.current?.paths === undefined) {
            failFm("Unexpected paths list item");
          }
          state.current.paths.push(parseListStringItem(afterDash));
          continue;
        }

        if (state.dashIndent === null) {
          state.dashIndent = indent;
        } else if (indent !== state.dashIndent) {
          failFm("Invalid indentation for related_targets item");
        }

        const prev = finalizeRelatedTarget(state.current);
        if (prev !== null) relatedTargets.push(prev);

        const nextBuilder: RelatedTargetBuilder = { seenKeys: new Set() };
        state.current = nextBuilder;
        state.inPathsBlock = false;
        state.pathsDashIndent = null;

        const trimmedAfter = afterDash.trimStart();
        if (trimmedAfter === "" || trimmedAfter.startsWith("#")) {
          state.fieldIndent = null;
          continue;
        }
        const subMatch = SUB_KEY_RE.exec(trimmedAfter);
        if (!subMatch) {
          failFm("related_targets item must contain key: value pairs");
        }
        const subKey = subMatch[1] ?? "";
        const subRest = subMatch[2] ?? "";
        state.fieldIndent = line.indexOf(trimmedAfter);
        applySubKey(nextBuilder, subKey, subRest, state);
        continue;
      } else {
        if (
          state.current === null ||
          state.dashIndent === null ||
          indent <= state.dashIndent
        ) {
          failFm("Invalid indentation inside related_targets item");
        }
        if (
          state.inPathsBlock &&
          state.fieldIndent !== null &&
          indent > state.fieldIndent
        ) {
          failFm("Unsupported deeper nesting inside related_targets[].paths");
        }
        if (state.fieldIndent === null) {
          state.fieldIndent = indent;
        } else if (indent !== state.fieldIndent) {
          failFm("Inconsistent field indentation inside related_targets item");
        }
        const subMatch = SUB_KEY_RE.exec(trimmed);
        if (!subMatch) {
          failFm("Invalid key-value line inside related_targets item");
        }
        applySubKey(state.current, subMatch[1] ?? "", subMatch[2] ?? "", state);
        continue;
      }
    }

    // state.kind === "top"
    if (indent > 0) {
      failFm(
        "Unexpected indented line at top level (nested YAML not supported)",
      );
    }

    if (trimmed.startsWith("- ") || trimmed === "-") {
      failFm("Unexpected top-level YAML sequence");
    }

    const match = TOP_KEY_RE.exec(line);
    if (!match) {
      failFm(`Invalid YAML line: ${line}`);
    }
    const key = match[1] ?? "";
    const rest = match[2] ?? "";
    if (key === "<<") {
      failFm("YAML merge keys are not supported");
    }
    if (seenTopKeys.has(key)) {
      failFm(`Duplicate frontmatter key: ${key}`, "duplicate-key");
    }
    seenTopKeys.add(key);

    const rhs = rest.trim();

    if (key === "tags") {
      if (rhs === "" || rhs.startsWith("#")) {
        tags = [];
        state = { kind: "tags_block", dashIndent: null };
        continue;
      }
      if (rhs.startsWith("[")) {
        tags = parseFlowStringArray(rhs);
        continue;
      }
      failFm("tags must be a YAML list");
    }

    if (key === "related_targets") {
      if (rhs === "[]") {
        continue;
      }
      if (rhs === "" || rhs.startsWith("#")) {
        state = {
          kind: "rt_list",
          dashIndent: null,
          fieldIndent: null,
          inPathsBlock: false,
          pathsDashIndent: null,
          current: null,
        };
        continue;
      }
      failFm("related_targets must be a YAML list or []");
    }

    if (RESERVED_KEYS.has(key)) {
      if (rhs === "" || rhs.startsWith("#")) {
        if (key === "superseded_by" || key === "retired_reason") {
          reservedScalars.set(key, null);
          state = { kind: "pending_unknown_scalar", key };
          continue;
        }
        failFm(`Missing scalar value for required field ${key}`);
      }
      const val = parseYamlScalar(rhs, {
        coerceString: STRING_RESERVED_KEYS.has(key),
      });
      reservedScalars.set(key, val);
    } else {
      if (rhs === "" || rhs.startsWith("#")) {
        extraScalars.push([key, null]);
        state = { kind: "pending_unknown_scalar", key };
        continue;
      }
      const val = parseYamlScalar(rhs, { coerceString: false });
      extraScalars.push([key, val]);
    }
  }

  if (state.kind === "rt_list") {
    const finalized = finalizeRelatedTarget(state.current);
    if (finalized !== null) relatedTargets.push(finalized);
  }

  const rawSchemaVersion = reservedScalars.get("schema_version");
  if (rawSchemaVersion !== undefined && rawSchemaVersion !== SCHEMA_VERSION) {
    throw new KnowledgeError(
      1,
      "unsupported-schema-version",
      `Unsupported schema_version: ${String(rawSchemaVersion)}`,
    );
  }

  const reqString = (name: string): string => {
    const val = reservedScalars.get(name);
    if (typeof val !== "string" || val === "") {
      throw new KnowledgeError(
        1,
        "missing-required-field",
        `Missing or empty required frontmatter field: ${name}`,
      );
    }
    return val;
  };

  if (!seenTopKeys.has("tags")) {
    throw new KnowledgeError(
      1,
      "missing-required-field",
      "Missing required frontmatter field: tags",
    );
  }
  if (!seenTopKeys.has("related_targets")) {
    throw new KnowledgeError(
      1,
      "missing-required-field",
      "Missing required frontmatter field: related_targets",
    );
  }

  const id = reqString("id");
  const title = reqString("title");
  const scope = reqString("scope");
  const categoryRaw = reqString("category");
  if (!(CATEGORIES as readonly string[]).includes(categoryRaw)) {
    throw new KnowledgeError(
      1,
      "invalid-category",
      `Invalid category '${categoryRaw}' (allowed: ${CATEGORIES.join(", ")})`,
    );
  }
  const category = categoryRaw as Category;

  const statusRaw = reqString("status");
  if (!(STATUSES as readonly string[]).includes(statusRaw)) {
    throw new KnowledgeError(
      1,
      "invalid-status",
      `Invalid status '${statusRaw}' (allowed: ${STATUSES.join(", ")})`,
    );
  }
  const status = statusRaw as Status;

  const decayRaw = reqString("decay_profile");
  if (!(DECAY_PROFILES as readonly string[]).includes(decayRaw)) {
    throw new KnowledgeError(
      1,
      "invalid-decay-profile",
      `Invalid decay_profile '${decayRaw}' (allowed: ${DECAY_PROFILES.join(", ")})`,
    );
  }
  const decay_profile = decayRaw as DecayProfile;

  const created = reqString("created");
  const updated = reqString("updated");
  const verified_at = reqString("verified_at");

  const supersededRaw = reservedScalars.get("superseded_by");
  const superseded_by =
    typeof supersededRaw === "string" && supersededRaw !== ""
      ? supersededRaw
      : undefined;

  const retiredRaw = reservedScalars.get("retired_reason");
  const retired_reason =
    typeof retiredRaw === "string" && retiredRaw !== ""
      ? retiredRaw
      : undefined;

  const frontmatter: NoteFrontmatter = {
    schema_version: SCHEMA_VERSION,
    id,
    title,
    scope,
    category,
    status,
    decay_profile,
    created,
    updated,
    verified_at,
    related_targets: relatedTargets,
    tags,
    ...(superseded_by !== undefined ? { superseded_by } : {}),
    ...(retired_reason !== undefined ? { retired_reason } : {}),
    extraScalars,
  };

  return { frontmatter, body, contentHash };
}

function formatYamlString(
  value: string,
  options: { quoteNumericOrBool?: boolean } = {},
): string {
  const needsQuotes =
    value === "" ||
    value.trim() !== value ||
    /[:#[\]{}&*!|>'"%@`,?]/.test(value) ||
    value.includes("\n") ||
    value.includes("\t") ||
    value.includes("\r") ||
    value.startsWith("-") ||
    /^(null|Null|NULL|~|true|True|TRUE|false|False|FALSE)$/.test(value) ||
    (options.quoteNumericOrBool === true &&
      /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value));

  if (!needsQuotes) return value;
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    .replace(/\r/g, "\\r");
  return `"${escaped}"`;
}

function formatScalarValue(value: ExtraScalarValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") {
    return String(value);
  }
  return formatYamlString(value, { quoteNumericOrBool: true });
}

export function serializeNote(
  frontmatter: NoteFrontmatter,
  body: string,
): string {
  const lines: string[] = [
    "---",
    `schema_version: ${SCHEMA_VERSION}`,
    `id: ${formatYamlString(frontmatter.id, { quoteNumericOrBool: true })}`,
    `title: ${formatYamlString(frontmatter.title, { quoteNumericOrBool: true })}`,
    `scope: ${formatYamlString(frontmatter.scope, { quoteNumericOrBool: true })}`,
    `category: ${frontmatter.category}`,
    `status: ${frontmatter.status}`,
    `decay_profile: ${frontmatter.decay_profile}`,
    `created: ${formatYamlString(frontmatter.created, { quoteNumericOrBool: true })}`,
    `updated: ${formatYamlString(frontmatter.updated, { quoteNumericOrBool: true })}`,
    `verified_at: ${formatYamlString(frontmatter.verified_at, { quoteNumericOrBool: true })}`,
  ];

  if (frontmatter.superseded_by !== undefined) {
    lines.push(
      `superseded_by: ${formatYamlString(frontmatter.superseded_by, { quoteNumericOrBool: true })}`,
    );
  }
  if (frontmatter.retired_reason !== undefined) {
    lines.push(
      `retired_reason: ${formatYamlString(frontmatter.retired_reason, { quoteNumericOrBool: true })}`,
    );
  }

  if (frontmatter.tags.length === 0) {
    lines.push("tags: []");
  } else {
    lines.push("tags:");
    for (const tag of frontmatter.tags) {
      lines.push(`  - ${formatYamlString(tag, { quoteNumericOrBool: true })}`);
    }
  }

  if (frontmatter.related_targets.length === 0) {
    lines.push("related_targets: []");
  } else {
    lines.push("related_targets:");
    for (const target of frontmatter.related_targets) {
      lines.push(
        `  - repo: ${formatYamlString(target.repo, { quoteNumericOrBool: true })}`,
      );
      lines.push(
        `    verified_commit: ${formatYamlString(target.verified_commit, { quoteNumericOrBool: true })}`,
      );
      if (target.paths.length === 0) {
        lines.push("    paths: []");
      } else {
        lines.push("    paths:");
        for (const p of target.paths) {
          lines.push(
            `      - ${formatYamlString(p, { quoteNumericOrBool: true })}`,
          );
        }
      }
    }
  }

  for (const [key, value] of frontmatter.extraScalars) {
    lines.push(`${key}: ${formatScalarValue(value)}`);
  }

  lines.push("---");
  const normalizedBody = body.replace(/\r\n/g, "\n");
  return `${lines.join("\n")}\n${normalizedBody}`;
}
