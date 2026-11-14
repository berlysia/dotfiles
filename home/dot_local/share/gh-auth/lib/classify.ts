import { BUILTIN_COMMANDS } from "./owner.ts";

// Read or write (spec K5): a call is a read only when it is on the list of
// things that leave GitHub unchanged; anything else, including what the
// wrapper cannot parse, is a write.

export type Access = "read" | "write";

// Subcommands that only read, for any command group.
const READ_SUBS: ReadonlySet<string> = new Set([
  "view",
  "list",
  "status",
  "diff",
  "checks",
]);

// Read-only for one group only.
const READ_PAIRS: ReadonlySet<string> = new Set([
  "repo clone",
  "pr checkout",
  "run watch",
  "run download",
  "release download",
]);

// Top-level commands that only read (or do not touch GitHub).
const READ_TOPS: ReadonlySet<string> = new Set([
  "search",
  "browse",
  "status",
  "help",
  "version",
  "completion",
]);

// Flags that take a value in front of the subcommand (`gh pr -R x list`).
const LEADING_VALUE_FLAGS = new Set(["-R", "--repo"]);

function subcommand(args: readonly string[]): string | null {
  for (let i = 1; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") return "--";
    if (a.startsWith("-")) {
      if (LEADING_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return a;
  }
  return null;
}

type ApiFlag = { name: string; value: string | null };

// `gh api` flags in every spelling gh accepts: `-X DELETE`, `-XDELETE`,
// `--method DELETE`, `--method=DELETE`.
const API_SHORT_VALUE: Record<string, string> = {
  X: "--method",
  f: "--raw-field",
  F: "--field",
  H: "--header",
  q: "--jq",
  t: "--template",
  p: "--preview",
};
const API_LONG_VALUE = new Set([
  "--method",
  "--raw-field",
  "--field",
  "--header",
  "--jq",
  "--template",
  "--preview",
  "--input",
  "--cache",
  "--hostname",
]);
const API_SHORT_BOOL: Record<string, string> = { i: "--include" };

function apiFlags(args: readonly string[]): {
  flags: ApiFlag[];
  path: string | null;
} {
  const flags: ApiFlag[] = [];
  let path: string | null = null;
  for (let i = 1; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--") {
      path ??= args[i + 1] ?? null;
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq >= 0 ? a.slice(0, eq) : a;
      if (eq >= 0) flags.push({ name, value: a.slice(eq + 1) });
      else if (API_LONG_VALUE.has(name)) {
        flags.push({ name, value: args[i + 1] ?? "" });
        i++;
      } else flags.push({ name, value: null });
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      const letter = a[1] ?? "";
      const long = API_SHORT_VALUE[letter];
      if (long) {
        if (a.length > 2) flags.push({ name: long, value: a.slice(2) });
        else {
          flags.push({ name: long, value: args[i + 1] ?? "" });
          i++;
        }
      } else {
        // Unknown or boolean short flags, possibly bundled (`-i`).
        for (const ch of a.slice(1)) {
          flags.push({ name: API_SHORT_BOOL[ch] ?? `-${ch}`, value: null });
        }
      }
      continue;
    }
    path ??= a;
  }
  return { flags, path };
}

const API_READ_FLAGS = new Set([
  "--hostname",
  "--paginate",
  "--jq",
  "--template",
  "--silent",
  "--include",
  "--cache",
]);
const GRAPHQL_BODY_FLAGS = new Set(["--raw-field", "--field"]);

function isAcceptHeader(value: string | null): boolean {
  return value !== null && /^\s*accept\s*:/i.test(value);
}

export function classifyApi(args: readonly string[]): Access {
  const { flags, path } = apiFlags(args);
  if (path === null) return "write";
  const graphql = path.replace(/^\/+/, "") === "graphql";
  const methods = flags.filter((f) => f.name === "--method");
  const get =
    !graphql &&
    methods.length > 0 &&
    methods.every((f) => f.value?.toUpperCase() === "GET");
  for (const f of flags) {
    if (f.name === "--field") {
      const value = f.value ?? "";
      const eq = value.indexOf("=");
      if (eq >= 0 && value.slice(eq + 1).startsWith("@")) return "write";
    }
    if (get && (f.name === "--method" || GRAPHQL_BODY_FLAGS.has(f.name)))
      continue;
    if (API_READ_FLAGS.has(f.name)) continue;
    if (f.name === "--header" && isAcceptHeader(f.value)) continue;
    if (graphql && GRAPHQL_BODY_FLAGS.has(f.name)) {
      const value = f.value ?? "";
      const eq = value.indexOf("=");
      const fieldValue = eq >= 0 ? value.slice(eq + 1) : "";
      // `-F k=@file` reads the body from a file the wrapper does not open.
      if (f.name === "--field" && fieldValue.startsWith("@")) return "write";
      if (/mutation/i.test(fieldValue)) return "write";
      continue;
    }
    return "write";
  }
  return "read";
}

export function classify(args: readonly string[]): Access {
  if (args.length === 0) return "read";
  const top = args[0] ?? "";
  if (top === "--version" || top === "--help" || top === "-h") return "read";
  if (!BUILTIN_COMMANDS.has(top)) return "write";
  if (top === "copilot") return "write";
  // A help-shaped flag can be a value, so ambiguous positions stay writes.
  if (
    args.some(
      (a, i) =>
        (a === "--help" || a === "-h") && !(args[i - 1] ?? "").startsWith("-"),
    )
  )
    return "read";
  if (args.includes("--help") || args.includes("-h")) return "write";
  if (top === "auth") return "write";
  if (top === "api") return classifyApi(args);
  if (READ_TOPS.has(top)) return "read";
  const sub = subcommand(args);
  if (sub === null) return "read";
  if (READ_SUBS.has(sub)) return "read";
  if (READ_PAIRS.has(`${top} ${sub}`)) return "read";
  return "write";
}
