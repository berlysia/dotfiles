import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildReviewEntries,
  calques,
  check,
  dropOffRules,
  lint,
  newFacts,
  outline,
  terms,
  UNTRUSTED_NOTE,
} from "./analyze.ts";
import type { AnalyzerIdentity, ReviewEntry, RuleTiers } from "./analyze.ts";
import { AnalyzerOutputError, makeTokenizer } from "./contract.ts";
import {
  checkDependencies,
  DependencyMissingError,
  resolveRuntimeDir,
  runtimeDirState,
} from "./deps.ts";
import type { DependencyGroup } from "./deps.ts";
import type { BlockFlags } from "./blocks.ts";
import { paragraphs, proseLines, proseMasks } from "./markdown.ts";
import type { KeepIssue } from "./keep.ts";
import { describeResolved, loadProfiles, resolveModules } from "./profiles.ts";
import {
  recordCheck,
  recordDecision,
  verify,
  verifyCheckedBody,
} from "./receipts.ts";
import type { ReceiptOptions, Verification } from "./receipts.ts";
import { readFileBounded } from "./safe-read.ts";
import { MAX_SECRETS_BYTES, scanSecrets } from "./secrets.ts";
import { defaultStateDir, digest, StateDirError } from "./state.ts";
import { track } from "./tracking.ts";
import { MAX_LIST_BYTES, parseWordList } from "./words.ts";
import { GENRES, READERS } from "./types.ts";
import type { Candidate, Finding, Genre, Reader } from "./types.ts";

// The adapter is imported only on the paths that need it (see loadTokenizer), so
// the type is taken from analyze.ts instead of importing it here.
type Tokenizer = Parameters<typeof calques>[1];

// A failure whose message is fixed text written in this file. Only these (and
// StateDirError and DependencyMissingError) may print their message; any other
// error can carry a piece of the document, so only its name is printed.
class CliError extends Error {}

const commands = new Set([
  "check",
  "lint",
  "calques",
  "outline",
  "terms",
  "paragraphs",
  "newfacts",
  "verify",
  "review",
  "defer",
  "exclude",
  "track",
  "secrets",
]);
const usage =
  "Usage: japanese-check <check|lint|calques|outline|terms|paragraphs|newfacts|verify|review|defer|exclude|track|secrets> <file> [--source original.md] [--checked-body] [--genre tech|business|essay] [--profile ID [--reader adhd]] [--with outline,terms,paragraphs] [--artifact document.pdf] [--hash SHA256 --reason TEXT] [--session ID] [--no-record] [--brief]";

// The fields that carry the document's own text. check prints them only when
// asked with --with; the commands of the same names print them alone.
export const WITH_FIELDS = ["outline", "terms", "paragraphs"] as const;
export type WithField = (typeof WITH_FIELDS)[number];

// Only the characters a field name can have are echoed: the value came from
// the command line and may hold anything.
function shownValue(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/gu, "?").slice(0, 32);
}

function parseWith(value: string): WithField[] {
  const names = value.split(",");
  const unknown = names.filter(
    (name) => !(WITH_FIELDS as readonly string[]).includes(name),
  );
  if (unknown.length > 0)
    throw new CliError(
      `不明な引数があります（--with ${unknown.map(shownValue).join(",")}）。--with に使えるのは ${WITH_FIELDS.join(",")} です。`,
    );
  return WITH_FIELDS.filter((name) => names.includes(name));
}

export function parseArguments(args: string[]) {
  const [command, ...rest] = args;
  if (!command || !commands.has(command)) throw new CliError(usage);
  let file: string | undefined;
  let source: string | undefined;
  let genre: Genre | undefined;
  let profile: string | undefined;
  let reader: Reader | undefined;
  let withFields: WithField[] | undefined;
  const extra: Record<string, string> = {};
  let noRecord = false;
  let briefOutput = false;
  let checkedBody = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === undefined) continue;
    if (arg === "--checked-body") {
      if (checkedBody)
        throw new CliError("--checked-body は1回だけ指定してください。");
      checkedBody = true;
    } else if (arg === "--no-record") {
      if (noRecord)
        throw new CliError("--no-record は1回だけ指定してください。");
      noRecord = true;
    } else if (arg === "--brief") {
      briefOutput = true;
    } else if (
      ["--artifact", "--hash", "--reason", "--session"].includes(arg)
    ) {
      const value = rest[++i];
      if (!value || value.startsWith("--") || extra[arg] !== undefined)
        throw new CliError(`${arg} の指定が不正です。`);
      extra[arg] = value;
    } else if (arg === "--source" || arg === "--genre") {
      const value = rest[++i];
      if (!value || value.startsWith("--"))
        throw new CliError(`${arg} の値が必要です。`);
      if (arg === "--source") {
        if (source !== undefined)
          throw new CliError("--source は1回だけ指定してください。");
        source = value;
      } else {
        if (genre !== undefined)
          throw new CliError("--genre は1回だけ指定してください。");
        if (!(GENRES as readonly string[]).includes(value))
          throw new CliError("--genre の値が不正です。");
        genre = value as Genre;
      }
    } else if (arg === "--profile" || arg === "--reader") {
      const value = rest[++i];
      if (!value || value.startsWith("--"))
        throw new CliError(`${arg} の値が必要です。`);
      if (arg === "--profile") {
        if (profile !== undefined)
          throw new CliError("--profile は1回だけ指定してください。");
        profile = value;
      } else {
        if (reader !== undefined)
          throw new CliError("--reader は1回だけ指定してください。");
        if (!(READERS as readonly string[]).includes(value))
          throw new CliError("--reader の値が不正です。");
        reader = value as Reader;
      }
    } else if (arg === "--with") {
      const value = rest[++i];
      if (!value || value.startsWith("--"))
        throw new CliError("--with の値が必要です。");
      if (withFields !== undefined)
        throw new CliError("--with は1回だけ指定してください。");
      withFields = parseWith(value);
    } else if (arg.startsWith("--") || file !== undefined) {
      throw new CliError("不明な引数があります。");
    } else file = arg;
  }
  if (!file) throw new CliError("入力ファイルを指定してください。");
  if (command === "newfacts" && !source)
    throw new CliError("newfacts には --source が必要です。");
  if (checkedBody && command !== "verify")
    throw new CliError("--checked-body は verify で使います。");
  if (
    source &&
    command !== "check" &&
    command !== "newfacts" &&
    !(command === "verify" && checkedBody)
  )
    throw new CliError(
      "--source は check/newfacts、または verify --checked-body で使います。",
    );
  if (genre && command !== "check" && command !== "lint")
    throw new CliError("--genre は check/lint で使います。");
  if ((profile !== undefined || reader !== undefined) && command !== "check")
    throw new CliError("--profile/--reader は check で使います。");
  if (reader !== undefined && profile === undefined)
    throw new CliError("--reader には --profile が必要です。");
  if (withFields !== undefined && command !== "check")
    throw new CliError("--with は check で使います。");
  if (source && resolve(source) === resolve(file))
    throw new CliError("原文と最終稿は別ファイルにしてください。");
  if ((noRecord || extra["--artifact"]) && command !== "check")
    throw new CliError("--no-record/--artifact は check で使います。");
  if (briefOutput && command !== "check")
    throw new CliError("--brief は check で使います。");
  const decision = ["review", "defer", "exclude"].includes(command);
  if (
    decision &&
    (!/^[0-9a-f]{64}$/u.test(extra["--hash"] ?? "") ||
      !extra["--reason"]?.trim())
  )
    throw new CliError("判断には --hash と --reason が必要です。");
  if (!decision && (extra["--hash"] || extra["--reason"]))
    throw new CliError("--hash/--reason は review/defer/exclude で使います。");
  if (command === "track" && !extra["--session"])
    throw new CliError("track には --session が必要です。");
  if (extra["--session"] && command !== "check" && command !== "track")
    throw new CliError("--session は check/track で使います。");
  if (noRecord && extra["--session"])
    throw new CliError("--no-record と --session は併用できません。");
  return {
    command,
    file,
    source,
    genre,
    extra,
    noRecord,
    briefOutput,
    checkedBody,
    profile,
    reader,
    with: withFields ?? [],
  };
}

export const NEXT = {
  wordListUnreadable:
    "語の一覧を読めず、受領証を作っていない。limitations の欄に出た問題を直してから check をやり直す。",
  noRecord:
    "この check は受領証を作っていない。候補があれば直し、--no-record を外して check をやり直す。",
  checkerIncomplete:
    "検査器の部品が欠けている。chezmoi apply を実行してから check をやり直す。",
  outdated: "受領証が今の文書か検査器と合っていない。check をやり直す。",
  verify: "verify を実行する。",
  review:
    "candidates、newFacts、keepIssues を読み直し、直すか、残す理由を review で記録する。",
  overwritten:
    "この check の後に、受領証が draft か excluded に書き換えられた。その指定が意図したものなら、何もしない。違うなら check をやり直す。",
} as const;

/**
 * The one operation that passes next, read from this check's own receipt
 * state only. `wordListFailed` says why verification is null: a word list
 * that could not be read, or else --no-record.
 */
export function decideNext(
  verification: Verification | null,
  wordListFailed: boolean,
): string {
  if (verification === null)
    return wordListFailed ? NEXT.wordListUnreadable : NEXT.noRecord;
  const incomplete = verification.checkerIncomplete === true;
  const { status } = verification;
  switch (status) {
    // The gate never holds a draft or an excluded document for missing parts,
    // so these two come before the incomplete checker.
    case "draft":
    case "excluded":
      return NEXT.overwritten;
    case "stale":
    case "missing":
      return incomplete ? NEXT.checkerIncomplete : NEXT.outdated;
    case "ready":
      return incomplete ? NEXT.checkerIncomplete : NEXT.verify;
    case "needs-review":
      return incomplete ? NEXT.checkerIncomplete : NEXT.review;
    default: {
      const unhandled: never = status;
      return unhandled;
    }
  }
}

export const NOTICES = {
  notCompared:
    "原文との比較はしていない。改稿なら --source に原文を渡してやり直す。",
  notTracked:
    "この check は文書を追跡の一覧に入れていない。チャットで納品する本文など、hook が自動で追跡しない文書は、hook が示したセッション ID で track <文書> --session <ID> を実行する。",
  overflow: (count: number) =>
    `候補が ${count} 件、一覧に入っていない。直してから check をやり直す。`,
} as const;

export function buildNotices(state: {
  compared: boolean;
  tracked: boolean;
  overflow: number;
}): string[] {
  return [
    ...(state.compared ? [] : [NOTICES.notCompared]),
    ...(state.tracked ? [] : [NOTICES.notTracked]),
    ...(state.overflow > 0 ? [NOTICES.overflow(state.overflow)] : []),
  ];
}

function selectProfile(id: string, reader: Reader | undefined) {
  const table = loadProfiles();
  if (!table.ok) throw new CliError(`${table.reason}。`);
  const row = table.rows.find((item) => item.id === id);
  // The id is not echoed: it came from the command line and may hold anything.
  if (!row) throw new CliError("種類の表に無い id が指定されました。");
  return { id: row.id, resolved: resolveModules(row, reader) };
}

// The dependency check and the import use the same resolved file, and the
// dictionary package is loaded only by the commands that tokenize.
async function loadTokenizer(
  groups: readonly DependencyGroup[],
): Promise<{ tokenize: Tokenizer; analyzer: AnalyzerIdentity }> {
  // A literal dynamic import: only the commands that tokenize load the adapter
  // (and through it the dictionary package).
  const adapter = await import("./adapter-lindera-unidic.ts");
  const runtimeDir = resolveRuntimeDir();
  // The runtime directory can be moved by an environment variable, so its owner
  // and permissions are checked before anything is read from it.
  if (runtimeDirState(runtimeDir) === "unsafe")
    throw new CliError(
      "解析器の実行環境の持ち主か書き込み権限が安全ではありません。持ち主を自分だけにして、group と other の書き込みを外してください。",
    );
  const found = checkDependencies(
    groups,
    adapter.ANALYZER_DEPENDENCIES,
    undefined,
    runtimeDir,
  );
  const analyzer = found.found.find((item) => item.group === "analyzer");
  if (!found.ok || !analyzer)
    throw new DependencyMissingError(
      found.missing.length > 0 ? found.missing : ["analyzer"],
    );
  let created: Awaited<ReturnType<typeof adapter.createAnalyzer>>;
  try {
    created = await adapter.createAnalyzer(analyzer.entry, runtimeDir);
  } catch (error) {
    // The adapter's messages are fixed text; any other error is reported by name only.
    if (error instanceof AnalyzerOutputError) throw new CliError(error.message);
    throw error;
  }
  const tokenize = makeTokenizer(created);
  // The class check, not error.name: the analyzer package can throw an error
  // with any name, and its message may carry a piece of the document.
  const guarded: Tokenizer = (text) => {
    try {
      return tokenize(text);
    } catch (error) {
      if (error instanceof AnalyzerOutputError)
        throw new CliError(error.message);
      throw error;
    }
  };
  return {
    tokenize: guarded,
    analyzer: {
      engine: adapter.ANALYZER_IDENTITY.engine,
      version: analyzer.version,
      dictionary: adapter.ANALYZER_IDENTITY.dictionary,
    },
  };
}

const READ_FAILURES = {
  missing: "ファイルが無い",
  "not-file": "通常のファイルでない",
  "too-large": `${MAX_LIST_BYTES / 1024} KB を超える`,
  error: "読み込みに失敗した",
} as const;

// The review entries of the word list, in list order. `problems` is empty only
// when the file was read and every entry passed validation: a check made with
// less than the whole list must not be recorded as a complete one.
function loadReview(path: string): {
  review: ReviewEntry[];
  problems: string[];
} {
  const read = readFileBounded(path, MAX_LIST_BYTES);
  if (!read.ok) return { review: [], problems: [READ_FAILURES[read.reason]] };
  const parsed = parseWordList(read.bytes.toString("utf8"));
  if (!parsed.ok) return { review: [], problems: [parsed.reason] };
  const built = buildReviewEntries(parsed.entries);
  return {
    review: built.review,
    problems: [...parsed.notices, ...built.notices],
  };
}

// Kept in this file: a new .ts here joins CHECKER_VERSION_FILES, and the
// output format is not part of what a receipt vouches for.
export interface BriefInput {
  // Candidates still awaiting a decision: kept ones are already left out.
  candidates: Finding[];
  keepIssues: KeepIssue[];
  newFacts: number;
  // Problems of this run only (a word list that could not be read). The
  // report's standing limitations describe the checker and never change.
  notes: string[];
  verification: { status: string; hash: string } | null;
}

const EXCERPT = 40;
const LINES_SHOWN = 8;

// The full report quotes whole sentences and table rows; a line number and
// the head of the text are enough to find the place in a file the reader
// already has.
function excerpt(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  const chars = [...flat];
  return chars.length > EXCERPT ? `${chars.slice(0, EXCERPT).join("")}…` : flat;
}

function lineList(lines: number[]): string {
  const unique = [...new Set(lines)].sort((a, b) => a - b);
  const shown = unique.slice(0, LINES_SHOWN).map((line) => `L${line}`);
  if (unique.length > LINES_SHOWN)
    shown.push(`ほか ${unique.length - LINES_SHOWN} 行`);
  return shown.join(",");
}

// Why not JSON: the reader is a model that reads every character. The same
// rule's reason repeats on every candidate in the report, so it is printed
// once per rule here, and the same word on many lines becomes one line.
export function brief(input: BriefInput): string {
  const { candidates, keepIssues, newFacts, notes, verification } = input;
  const total = candidates.length + keepIssues.length + newFacts;
  const head = verification
    ? `${verification.status} hash=${verification.hash} 候補 ${total}`
    : `記録なし 候補 ${total}`;
  const out = [head];

  const groups = new Map<
    string,
    { rule: string; text: string; lines: number[] }
  >();
  const reasons = new Map<string, string>();
  for (const item of candidates) {
    const text = excerpt(item.text);
    const key = `${item.rule}\u0000${text}`;
    const group = groups.get(key) ?? { rule: item.rule, text, lines: [] };
    group.lines.push(item.line);
    groups.set(key, group);
    if (!reasons.has(item.rule)) reasons.set(item.rule, item.reason);
  }
  for (const group of groups.values())
    out.push(`${lineList(group.lines)} ${group.rule}「${group.text}」`);
  for (const issue of keepIssues)
    out.push(`L${issue.line} keep-marker ${excerpt(issue.problem)}`);
  if (newFacts > 0)
    out.push(
      `new-facts ${newFacts} 件（原文に無い語。--brief を外した出力の newFacts で確かめる）`,
    );
  if (reasons.size > 0) {
    out.push(
      "規則（同じ規則の候補は同じ見方で確かめる。語を含む説明は最初の 1 件のもの）:",
    );
    for (const [rule, reason] of reasons) out.push(`- ${rule}: ${reason}`);
  }
  for (const note of notes) out.push(`注意: ${note}`);
  return out.join("\n");
}

// check's candidates are already merged per rule (and per word), so each is
// spread back into one entry per hit for brief: `count` entries on the lines
// it lists, which keeps brief's total equal to the hits. The list's own word
// stands for a word candidate, and the excerpt, without check's quotes, for
// any other; the question takes the place of the reason.
export function briefFindings(candidates: readonly Candidate[]): Finding[] {
  return candidates.flatMap((candidate) => {
    const lines = candidate.lines ?? [candidate.line];
    const text =
      candidate.word ?? candidate.excerpt.replace(/^「([\s\S]*)」$/u, "$1");
    return Array.from({ length: Math.max(candidate.count, 1) }, (_, index) => ({
      rule: candidate.ruleId,
      line: lines[Math.min(index, lines.length - 1)] ?? candidate.line,
      column: 1,
      text,
      reason: candidate.question,
    }));
  });
}

const defaultWordListPath = () =>
  join(dirname(fileURLToPath(import.meta.url)), "data/words.json");

export async function main(
  args: string[],
  options: {
    stateDir?: string;
    wordListPath?: string;
    // Test seams: an analyzer in place of the shipped one, and the checker
    // parts a receipt is hashed against.
    analyzer?: { tokenize: Tokenizer; analyzer: AnalyzerIdentity };
    receipts?: ReceiptOptions;
    // Test seam: the rule tiers in place of RULE_TIERS, for check and lint.
    ruleTiers?: RuleTiers;
  } = {},
): Promise<void> {
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(usage);
    return;
  }
  const {
    command,
    file,
    source,
    genre,
    extra,
    noRecord,
    briefOutput,
    checkedBody,
    profile,
    reader,
    with: withFields,
  } = parseArguments(args);
  if (command === "secrets") {
    // No dependency, no state: the scan runs before anything is copied or recorded.
    const read = readFileBounded(file, MAX_SECRETS_BYTES);
    if (!read.ok) throw new CliError("secrets の入力を読めません。");
    console.log(
      JSON.stringify(
        { secrets: scanSecrets(read.bytes.toString("utf8")) },
        null,
        2,
      ),
    );
    return;
  }
  const stateDir = options.stateDir ?? defaultStateDir();
  const selected =
    profile === undefined ? undefined : selectProfile(profile, reader);
  if (checkedBody) {
    const result = verifyCheckedBody(file, stateDir, {
      ...options.receipts,
      ...(source === undefined ? {} : { source }),
    });
    console.log(JSON.stringify(result, null, 2));
    if (result.status !== "confirmed") process.exitCode = 1;
    return;
  }
  if (["verify", "review", "defer", "exclude", "track"].includes(command)) {
    if (command === "track") track(file, extra["--session"] ?? "", stateDir);
    const result = ["review", "defer", "exclude"].includes(command)
      ? recordDecision(
          file,
          extra["--hash"] ?? "",
          extra["--reason"] ?? "",
          command === "review"
            ? "checked"
            : command === "defer"
              ? "draft"
              : "excluded",
          stateDir,
          options.receipts,
        )
      : verify(file, stateDir, options.receipts);
    console.log(JSON.stringify(result, null, 2));
    if (
      command === "verify" &&
      result.status !== "ready" &&
      result.status !== "excluded"
    )
      process.exitCode = 1;
    return;
  }
  // A recorded check reads the file again before minting a receipt, and a pipe or /dev/stdin
  // reads empty the second time, which used to surface as "the body changed during the check".
  if (command === "check" && !noRecord && !statSync(file).isFile())
    throw new CliError(
      "check の記録には通常のファイルが要ります（パイプや /dev/stdin は読み直せない）。本文をファイルに書いて渡すか、記録しないなら --no-record を付けてください。",
    );
  // Read inputs before loading the dictionary so invalid paths fail promptly.
  const markdown = readFileSync(file, "utf8");
  const original =
    source === undefined ? undefined : readFileSync(source, "utf8");
  const target = extra["--artifact"] ?? file;
  const targetHash = digest(readFileSync(target));
  if (source) {
    const sourceStat = statSync(source);
    const finalStat = statSync(file);
    if (sourceStat.dev === finalStat.dev && sourceStat.ino === finalStat.ino) {
      throw new CliError("原文と最終稿が同じ実体を指しています。");
    }
  }
  const lines = proseLines(markdown);
  // A row's own genre wins; --genre only fills in when the row has none.
  const effectiveGenre = selected?.resolved.genre ?? genre;
  let result: unknown;
  if (command === "outline") result = outline(lines);
  else if (command === "paragraphs") result = paragraphs(lines);
  else if (command === "lint")
    result = dropOffRules(
      lint(lines, genre, proseMasks(markdown)),
      options.ruleTiers,
    );
  else {
    const { tokenize, analyzer } =
      options.analyzer ??
      (await loadTokenizer(selected ? ["analyzer", "grammar"] : ["analyzer"]));
    const { review, problems } = loadReview(
      options.wordListPath ?? defaultWordListPath(),
    );
    if (command === "check") {
      const blocks: BlockFlags | undefined = selected
        ? {
            stockBoundary: selected.resolved.stockBoundary,
            tableCells: selected.resolved.tableCells,
          }
        : undefined;
      const report = check(
        markdown,
        tokenize,
        review,
        analyzer,
        effectiveGenre,
        original,
        blocks,
        options.ruleTiers,
      );
      if (problems.length > 0)
        report.limitations.push(
          `語の一覧を読めなかった（${problems.join("、")}）。読めた項目だけで照合した。`,
        );
      let verification: Verification | null = null;
      let tracked = false;
      if (!noRecord && problems.length === 0) {
        // A receipt is minted only by a completed full check, never by lint.
        if (digest(readFileSync(file, "utf8")) !== digest(markdown))
          throw new CliError("検査中に本文が変更されました。");
        verification = recordCheck({
          file: target,
          expectedHash: targetHash,
          body: markdown,
          candidates: report.pending,
          stateDir,
          comparisonHash: original === undefined ? null : digest(original),
          profile: selected
            ? {
                id: selected.id,
                ...(reader ? { reader } : {}),
                hash: digest(
                  describeResolved(selected.resolved, effectiveGenre),
                ),
              }
            : undefined,
          ...options.receipts,
        });
        if (extra["--session"]) {
          track(target, extra["--session"], stateDir);
          tracked = true;
        }
      }
      const asked = {
        ...(withFields.includes("outline") ? { outline: outline(lines) } : {}),
        ...(withFields.includes("terms")
          ? { terms: terms(lines, tokenize) }
          : {}),
        ...(withFields.includes("paragraphs")
          ? { paragraphs: paragraphs(lines) }
          : {}),
      };
      result = {
        schemaVersion: report.schemaVersion,
        analyzer: report.analyzer,
        candidates: report.candidates,
        overflow: report.overflow,
        newFacts: report.newFacts,
        next: decideNext(verification, problems.length > 0),
        notices: buildNotices({
          compared: original !== undefined,
          tracked,
          overflow: report.overflow,
        }),
        untrusted: UNTRUSTED_NOTE,
        limitations: report.limitations,
        verification,
        kept: report.kept,
        keepIssues: report.keepIssues,
        ...(selected
          ? { profile: { id: selected.id, ...(reader ? { reader } : {}) } }
          : {}),
        ...asked,
      };
      if (briefOutput) {
        console.log(
          brief({
            candidates: briefFindings(report.candidates),
            keepIssues: report.keepIssues,
            newFacts: report.newFacts?.length ?? 0,
            notes: [
              ...(problems.length > 0
                ? [
                    `語の一覧を読めなかった（${problems.join("、")}）。読めた項目だけで照合した。`,
                  ]
                : []),
              ...(report.overflow > 0
                ? [NOTICES.overflow(report.overflow)]
                : []),
            ],
            verification,
          }),
        );
        return;
      }
    } else if (command === "calques") {
      if (problems.length > 0)
        console.error(`語の一覧を読めなかった（${problems.join("、")}）。`);
      result = calques(lines, tokenize, review);
    } else if (command === "terms") result = terms(lines, tokenize);
    else {
      if (original === undefined)
        throw new CliError("比較する原文がありません。");
      result = newFacts(proseLines(original), lines, tokenize);
    }
  }
  console.log(JSON.stringify(result, null, 2));
}

const PRINTABLE_ERROR_NAMES = [
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "StateDirError",
];

// Reading `name` can itself throw (a getter or a Proxy), so it is guarded.
function errorName(error: unknown): string {
  try {
    if (error instanceof Error && PRINTABLE_ERROR_NAMES.includes(error.name))
      return error.name;
  } catch {
    // fall through to the generic name
  }
  return "Error";
}

function describeFailure(error: unknown): string {
  try {
    if (error instanceof StateDirError)
      return `[japanese-check] 置き場を使えない（${error.kind}）: ${error.message}`;
    if (error instanceof DependencyMissingError)
      return `japanese-check: 依存 ${error.names.join(", ")} が見つかりません。引数なしの chezmoi apply で配り直してください。`;
    if (error instanceof CliError) return `japanese-check: ${error.message}`;
  } catch {
    // fall through to the generic message
  }
  return `japanese-check: 失敗しました（${errorName(error)}）`;
}

// Never prints error.message or the stack: they can carry a piece of the
// document (a JSON.parse error, a tokenizer error).
function die(error: unknown): never {
  try {
    console.error(describeFailure(error));
  } catch {
    // stderr is gone; the exit code still reports the failure
  }
  process.exit(2);
}

// argv[1] と import.meta.url の比較は使わない: Node はエントリの URL を realpath に
// するので、symlink を通した起動（macOS の /var → /private/var）で一致せず、
// 何もせずに 0 で終わる。
if (import.meta.main) {
  process.on("uncaughtException", die);
  process.on("unhandledRejection", die);
  main(process.argv.slice(2)).catch(die);
}
