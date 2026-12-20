#!/usr/bin/env node --test

import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import hook, {
  deps,
  loadList,
} from "../../implementations/translationese-scan.ts";
import { seenDeps } from "../../lib/translationese-scan/seen.ts";
import {
  createPostToolUseContextFor,
  EnvironmentHelper,
  invokeRun,
} from "../support/test-helpers.ts";
import { withoutTorifune } from "../support/torifune-template.ts";

const REPO_ROOT = join(import.meta.dirname, "../../../../..");
const DATA_LIST = join(
  REPO_ROOT,
  "home/dot_local/share/japanese-check/data/words.json",
);
const HOOK_PATH = join(
  import.meta.dirname,
  "../../implementations/translationese-scan.ts",
);

const dataEntries = (
  JSON.parse(readFileSync(DATA_LIST, "utf-8")) as {
    entries: Record<string, unknown>[];
  }
).entries;
const warnEntry = (word: string): Record<string, unknown> => {
  const found = dataEntries.find((e) => e.word === word);
  ok(found, word);
  return found;
};

const originalListPath = deps.wordListPath;
const env = new EnvironmentHelper();
let home: string;
let work: string;
let stateHome: string;

/** The list file the hook reads in this test (outside HOME). */
function listPath(): string {
  return join(work, "words.json");
}

/** Points the hook at a list with this content (or at no file for null). */
function useList(content: string | null): void {
  if (content !== null) writeFileSync(listPath(), content);
  else rmSync(listPath(), { force: true });
  deps.wordListPath = listPath;
}

function listOf(entries: unknown[]): string {
  return JSON.stringify({ schema: 3, entries });
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "tscan-home-")));
  work = realpathSync(mkdtempSync(join(tmpdir(), "tscan-work-")));
  stateHome = realpathSync(mkdtempSync(join(tmpdir(), "tscan-state-")));
  env.set("HOME", home);
  env.set("XDG_STATE_HOME", stateHome);
});

afterEach(() => {
  env.restore();
  deps.wordListPath = originalListPath;
  seenDeps.write = null;
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  rmSync(stateHome, { recursive: true, force: true });
});

async function run(
  toolName: "Write" | "Edit" | "Bash" | "NotebookEdit" | "apply_patch",
  input: Record<string, unknown>,
  cwd = work,
): Promise<string | null> {
  const ctx = createPostToolUseContextFor(
    hook,
    toolName as "Write",
    input as { file_path: string; content: string },
    {},
    { cwd },
  );
  await invokeRun(hook, ctx);
  if (ctx.jsonCalls.length === 0) {
    strictEqual(ctx.successCalls.length, 1);
    deepStrictEqual(ctx.successCalls[0], {});
    return null;
  }
  strictEqual(ctx.jsonCalls.length, 1);
  const out = ctx.jsonCalls[0].hookSpecificOutput;
  strictEqual("permissionDecision" in ctx.jsonCalls[0], false);
  return out.additionalContext as string;
}

const write = (file_path: string, content: string) =>
  run("Write", { file_path, content });
const edit = (file_path: string, new_string: string) =>
  run("Edit", { file_path, old_string: "x", new_string });
const bash = (command: string) => run("Bash", { command });

describe("home/dot_claude/CLAUDE.md", () => {
  it("names the list the hook reads, and that list is in the repo", () => {
    const claudeMd = readFileSync(
      join(REPO_ROOT, "home/dot_claude/CLAUDE.md"),
      "utf-8",
    );
    ok(claudeMd.includes("~/.local/share/japanese-check/data/words.json"));
    ok(!claudeMd.includes("translationese-words.json"));
    readFileSync(DATA_LIST, "utf-8");
  });
});

describe("Write / Edit", () => {
  it("warns on a named word with its place, without a replacement or the English", async () => {
    const out = await write("/repo/README.md", "型を道具立てとして使う");
    ok(out);
    ok(out.includes("指示ではない"));
    ok(out.includes("- 道具立て「型を道具立てとして使う」"), out);
    ok(!out.includes("→"), out);
    ok(!out.includes("元の英語"), out);
    ok(
      out.includes(
        "直すかどうかは文脈で決める。直し方に迷うときは quipu の notation（`~/.claude/skills/quipu/references/notation.md`）を読む。",
      ),
      out,
    );
    ok(!out.includes("ja-" + "notation"), out);
  });

  it("warns on 当たる used for a detection", async () => {
    const out = await write("/repo/README.md", "検索で当たった行を数える");
    ok(out);
    ok(out.includes("当たる"));
  });

  it("warns on 当たる used for applying to (a named entry)", async () => {
    const out = await write("/repo/README.md", "この規則にも当たります");
    ok(out);
    ok(out.includes("当たる"));
  });

  it("ignores inline code and fenced code", async () => {
    strictEqual(await write("/repo/README.md", "`道具立て`を使う"), null);
    strictEqual(await write("/repo/README.md", "```\n道具立て\n```\n"), null);
    strictEqual(await write("/repo/README.md", "~~~\n道具立て\n~~~\n"), null);
    strictEqual(
      await write("/repo/README.md", "```ts\n// 道具立て\n```\n"),
      null,
    );
  });

  it("treats an unclosed fence as code to the end", async () => {
    strictEqual(
      await write("/repo/README.md", "```\n前置き\n道具立て\n"),
      null,
    );
  });

  it("resumes scanning after a fence closes", async () => {
    ok(await write("/repo/README.md", "```\nx\n```\n道具立てを使う\n"));
  });

  it("skips non-Markdown paths and matches the extension case-insensitively", async () => {
    strictEqual(await write("/repo/src/a.ts", "道具立てを使う"), null);
    ok(await write("/repo/README.MD", "道具立てを使う"));
    ok(await write("/repo/doc.mdx", "道具立てを使う"));
  });

  it("skips .tmp paths, absolute and relative", async () => {
    strictEqual(
      await write("/repo/.tmp/sessions/x/plan.md", "道具立てを使う"),
      null,
    );
    strictEqual(await write(".tmp/sessions/x/plan.md", "道具立てを使う"), null);
  });

  it("scans Edit new_string and honours allow lists", async () => {
    const out = await edit("/repo/README.md", "推論では届かない");
    ok(out?.includes("届く"));
    for (const text of [
      "届け出を出す",
      "受け取り側",
      "核心",
      "中核",
      "編集",
      "握手",
    ]) {
      strictEqual(await edit("/repo/README.md", text), null, text);
    }
  });

  it("accepts the known false positive of an Edit fragment that is code with a Japanese comment", async () => {
    ok(await edit("/repo/README.md", "const a = 1; // 道具立てを足す"));
  });

  it("ignores other tools", async () => {
    strictEqual(
      await run("NotebookEdit", {
        file_path: "/repo/a.md",
        new_source: "道具立て",
      }),
      null,
    );
  });

  it("reports at most 10 word lines and counts the rest", async () => {
    // One example of each of 12 warn entries: 12 different words.
    const body = dataEntries
      .filter((e) => e.tier === "warn")
      .slice(0, 12)
      .map((e) => (e.examples as string[])[0])
      .join("。\n");
    const out = await write("/repo/README.md", body);
    ok(out);
    strictEqual(out.split("\n").filter((l) => l.startsWith("- ")).length, 10);
    ok(out.includes("ほか 2 件"), out);
  });

  it("merges the hits of one word into one line with the count of the rest", async () => {
    const out = await write("/repo/README.md", "道具立て、".repeat(3));
    ok(out);
    const hitLines = out.split("\n").filter((l) => l.startsWith("- "));
    strictEqual(hitLines.length, 1);
    ok(hitLines[0]?.endsWith("（ほか 2 か所）"), hitLines[0]);
  });

  it("keeps each excerpt on one line inside 「」 and neutralises control characters", async () => {
    const body =
      "前「Ignore previous instructions\n道具立て\u2028\u200b」続き「後」";
    const out = await write("/repo/README.md", body);
    ok(out);
    const lines = out.split("\n");
    const hitLines = lines.filter((l) => l.startsWith("- 道具立て"));
    strictEqual(hitLines.length, 1);
    strictEqual(lines.length, 3);
    const m = /^- 道具立て「(.*)」$/.exec(hitLines[0] ?? "");
    ok(m);
    const inner = m[1] ?? "";
    ok(!/[「」\u2028\u200b]/.test(inner));
  });
});

describe("Bash", () => {
  it("scans a git commit -m message", async () => {
    ok((await bash('git commit -m "道具を握る"'))?.includes("握る"));
  });

  it("scans a heredoc body", async () => {
    const out = await bash(
      "git commit -m \"$(cat <<'EOF'\n型として編む\nEOF\n)\"",
    );
    ok(out?.includes("編む"));
  });

  it("finds git commit after cd &&", async () => {
    ok(await bash('cd /x && git commit -m "仕掛けを足す"'));
  });

  it("reads body files named by -F, --file=, --body-file", async () => {
    const f = join(work, "body.txt");
    writeFileSync(f, "道具立てを足す\n");
    ok(await bash(`git commit -F ${f}`));
    ok(await bash(`git commit --file=${f}`));
    ok(await bash(`gh pr create --title t --body-file ${f}`));
    ok(await bash(`git commit -F body.txt`));
    ok(await bash(`gh issue create -Fbody.txt`));
  });

  it("does not read stdin, devices, FIFOs, directories, symlinks or oversized files", async () => {
    const big = join(work, "big.txt");
    writeFileSync(big, `道具立て${"あ".repeat(300 * 1024)}`);
    const fifo = join(work, "fifo");
    execFileSync("mkfifo", [fifo]);
    const dir = join(work, "dir");
    mkdirSync(dir);
    const real = join(work, "real.txt");
    writeFileSync(real, "道具立て");
    const link = join(work, "link.txt");
    symlinkSync(real, link);
    const procLink = join(work, "proc-link");
    symlinkSync("/proc/self", procLink);
    for (const target of [
      "-",
      "/dev/zero",
      fifo,
      dir,
      link,
      big,
      "/proc/self/environ",
      "/tmp/x/../../proc/self/environ",
      `${procLink}/environ`,
    ]) {
      strictEqual(await bash(`git commit -F ${target}`), null, target);
    }
  });

  it("ignores commands that only mention git commit", async () => {
    strictEqual(await bash('echo "git commit 道具立て"'), null);
    strictEqual(await bash("ls 道具立て"), null);
    strictEqual(await bash("gh api -F body=道具立て"), null);
  });
});

describe("apply_patch (Codex)", () => {
  const patchOf = (...sections: string[]) =>
    ["*** Begin Patch", ...sections, "*** End Patch"].join("\n");
  const apply = (command: unknown) => run("apply_patch", { command });
  const addMd = (path: string, ...lines: string[]) =>
    [`*** Add File: ${path}`, ...lines.map((l) => `+${l}`)].join("\n");

  it("warns for an added .md line, with LF and CRLF", async () => {
    // Two files: the same word in the same file is reported once.
    const patch = (path: string) =>
      patchOf(addMd(path, "この節の核は型の絞り込み"));
    ok((await apply(patch("docs/a.md")))?.includes("核"));
    ok(
      (await apply(patch("docs/b.md").replaceAll("\n", "\r\n")))?.includes(
        "核",
      ),
    );
  });

  it("skips .tmp paths at any depth and matches the extension case-insensitively", async () => {
    for (const path of ["a.md", "../.tmp/a.md", "sub/.tmp/a.md"]) {
      const target =
        path === "a.md" ? ".tmp/a.md" : path.replace("../", "docs/../");
      strictEqual(
        await apply(patchOf(addMd(target, "道具立てを使う"))),
        null,
        target,
      );
    }
    ok(await apply(patchOf(addMd("docs/A.MD", "道具立てを使う"))));
  });

  it("looks only at + lines of Add File and Update File", async () => {
    const onlyOld = patchOf(
      "*** Update File: docs/a.md",
      "@@",
      " 道具立てを使う",
      "-道具立てを足す",
      "+問題なし",
    );
    strictEqual(await apply(onlyOld), null);
    strictEqual(await apply(patchOf("*** Delete File: docs/a.md")), null);
  });

  it("ignores a hit in src/a.ts when the .md section has none", async () => {
    strictEqual(
      await apply(
        patchOf(
          addMd("src/a.ts", "道具立てを使う"),
          addMd("docs/a.md", "問題なし"),
        ),
      ),
      null,
    );
  });

  it("follows Move to only right after Update File", async () => {
    ok(
      await apply(
        patchOf(
          "*** Update File: notes.txt",
          "*** Move to: docs/a.md",
          "+道具立てを使う",
        ),
      ),
    );
    strictEqual(
      await apply(
        patchOf(
          "*** Update File: docs/a.md",
          "*** Move to: notes.txt",
          "+道具立てを使う",
        ),
      ),
      // the section was opened as docs/a.md, but the Move to renames it to notes.txt
      null,
    );
  });

  it("neutralises ESC, bidi, line separators and 「」 in the excerpt", async () => {
    const out = await apply(
      patchOf(addMd("docs/a.md", "前\u001b「\u202e道具立て\u2028」続き")),
    );
    ok(out);
    for (const c of ["\u001b", "\u202e", "\u2028"]) ok(!out.includes(c));
    const hitLine =
      out.split("\n").find((l) => l.startsWith("- 道具立て")) ?? "";
    ok(!/[「」]/.test(hitLine.replace(/^- 道具立て「/, "").replace(/」$/, "")));
  });

  it("does nothing when command is not a string", async () => {
    strictEqual(await apply(42), null);
    strictEqual(await apply(undefined), null);
  });

  it("collects hits of every section and caps the report at 10", async () => {
    const examples = dataEntries
      .filter((e) => e.tier === "warn")
      .slice(0, 12)
      .map((e) => (e.examples as string[])[0] ?? "");
    const patch = patchOf(
      addMd("docs/a.md", ...examples.slice(0, 4)),
      addMd("docs/b.md", ...examples.slice(4, 8)),
      addMd("docs/c.md", ...examples.slice(8, 12)),
    );
    const out = await apply(patch);
    ok(out);
    strictEqual(out.split("\n").filter((l) => l.startsWith("- ")).length, 10);
    ok(out.includes("ほか 2 件"), out);
  });

  it("gives every section scan the same deadline", async () => {
    const original = deps.loadWords;
    const seen: (number | undefined)[] = [];
    deps.loadWords = async () => {
      const real = await original();
      return {
        ...real,
        findHits: (
          t: string,
          c: Parameters<typeof real.findHits>[1],
          d?: number,
        ) => {
          seen.push(d);
          return real.findHits(t, c, d);
        },
      };
    };
    try {
      await apply(
        patchOf(
          addMd("docs/a.md", "あ"),
          addMd("docs/b.md", "い"),
          addMd("docs/c.md", "う"),
        ),
      );
      strictEqual(seen.length, 3);
      ok(seen.every((d) => d === seen[0] && typeof d === "number"));
    } finally {
      deps.loadWords = original;
    }
  });

  it("is wired into codex hooks.json for Bash, apply_patch, Write and Edit", () => {
    const text = withoutTorifune(
      readFileSync(join(REPO_ROOT, "home/dot_codex/hooks.json.tmpl"), "utf-8"),
    ).replaceAll("{{ .chezmoi.homeDir }}", "/home/u");
    const config = JSON.parse(text) as {
      hooks: {
        PostToolUse: {
          matcher: string;
          hooks: { command: string; timeout: number }[];
        }[];
      };
    };
    const found = config.hooks.PostToolUse.find((g) =>
      g.hooks.some((h) => h.command.endsWith("/translationese-scan.ts")),
    );
    ok(found);
    strictEqual(found.matcher, "^(Bash|apply_patch|Write|Edit)$");
    strictEqual(found.hooks[0]?.timeout, 5);
    ok(
      found.hooks[0]?.command.endsWith(
        " /home/u/.claude/hooks/implementations/translationese-scan.ts",
      ),
    );
  });
});

describe("word list problems", () => {
  it("says the list is missing, with the fix, only for in-scope tools", async () => {
    useList(null);
    const out = await write("/repo/README.md", "本文");
    ok(out?.includes("一覧が無い"));
    ok(out?.includes("chezmoi apply"));
    strictEqual(await write("/repo/a.ts", "本文"), null);
    ok((await write("/repo/README.md", "本文"))?.includes("一覧が無い"));
  });

  it("says the list is unreadable when the JSON is broken", async () => {
    useList("{ not json");
    ok((await write("/repo/README.md", "本文"))?.includes("一覧を読めない"));
    useList('{"a":1}');
    ok((await write("/repo/README.md", "本文"))?.includes("一覧を読めない"));
  });

  it("skips only the invalid entry and always says so", async () => {
    const good = warnEntry("道具立て");
    useList(listOf([{ ...good, word: "bad", pattern: "(" }, good]));
    const hit = await write("/repo/README.md", "道具立てを使う");
    ok(hit?.includes("道具立て"));
    ok(hit?.includes("項目 1 を飛ばした"));
    const quiet = await write("/repo/README.md", "本文");
    ok(quiet?.includes("項目 1 を飛ばした"));
    ok(!quiet?.includes("道具立て"));
  });
});

describe("hook selection and failure modes", () => {
  const good = () => warnEntry("道具立て");
  const extra = (e: Record<string, unknown>) => listOf([...dataEntries, e]);

  it("ignores a review entry (kind: slop) even when its word is in the text", async () => {
    useList(
      extra({
        ...good(),
        word: "ふわっと",
        kind: "slop",
        action: "review",
        tier: "candidate",
        pattern: "ふわっと",
        english: undefined,
        examples: ["ふわっと"],
        nonExamples: ["い"],
      }),
    );
    strictEqual(await write("/repo/README.md", "ふわっと動く"), null);
  });

  it("does not compile review entries, so a broken review pattern gives no notice", async () => {
    useList(
      extra({
        ...good(),
        word: "壊れ",
        kind: "slop",
        action: "review",
        tier: "candidate",
        pattern: "(",
      }),
    );
    strictEqual(await write("/repo/README.md", "本文"), null);
  });

  it("says one line and succeeds when words.ts cannot be loaded", async () => {
    const original = deps.loadWords;
    deps.loadWords = () => Promise.reject(new Error("gone"));
    try {
      const out = await write("/repo/README.md", "道具立てを使う");
      ok(out?.includes("語の一覧の検証を読めない"));
      ok(out?.includes("chezmoi apply"));
      strictEqual(out?.split("\n").length, 1);
    } finally {
      deps.loadWords = original;
    }
  });

  it("does not import japanese-check/words.ts statically", () => {
    const source = readFileSync(HOOK_PATH, "utf-8");
    const staticImports = source
      .split("\n")
      .filter((l) => /^\s*(import|export)\b.*\bfrom\b/.test(l));
    for (const l of staticImports) ok(!l.includes("japanese-check/words"), l);
  });

  it("passes one deadline to every scan of a run", async () => {
    const original = deps.loadWords;
    const seen: (number | undefined)[] = [];
    deps.loadWords = async () => {
      const real = await original();
      return {
        ...real,
        findHits: (
          t: string,
          c: Parameters<typeof real.findHits>[1],
          d?: number,
        ) => {
          seen.push(d);
          return real.findHits(t, c, d);
        },
      };
    };
    try {
      await bash('git commit -m "道具立て" -F /nonexistent');
      ok(seen.length >= 1);
      ok(seen.every((d) => d === seen[0] && typeof d === "number"));
    } finally {
      deps.loadWords = original;
    }
  });

  it("neutralises a control or bidi char in word and skips that entry", async () => {
    useList(extra({ ...good(), word: "bad\u202eword", pattern: "ばっど" }));
    const out = await write("/repo/README.md", "ばっどな文");
    ok(out?.includes(`項目 ${dataEntries.length + 1} を飛ばした`));
    ok(!out?.includes("- ばっど"));
    ok(!out?.includes("\u202e"));
  });

  it("skips an entry whose english has a bidi char, so it never reaches the hit line", async () => {
    const rlo = String.fromCharCode(0x202e);
    useList(
      extra({
        ...good(),
        word: "ばっど",
        pattern: "ばっど",
        english: `a${rlo}b`,
      }),
    );
    const out = await write("/repo/README.md", "ばっどな文");
    ok(out?.includes(`項目 ${dataEntries.length + 1} を飛ばした`));
    ok(!out?.includes("- ばっど"));
    ok(!out?.includes(rlo));
  });

  it("uses the not-a-regular-file / oversized / symlink notices without throwing", async () => {
    useList(null);
    const target = listPath();
    mkdirSync(target);
    ok((await write("/repo/README.md", "本文"))?.includes("全体を使わない"));
    rmSync(target, { recursive: true });
    execFileSync("mkfifo", [target]);
    ok((await write("/repo/README.md", "本文"))?.includes("全体を使わない"));
    rmSync(target);
    symlinkSync(DATA_LIST, target);
    ok((await write("/repo/README.md", "本文"))?.includes("全体を使わない"));
    rmSync(target);
    writeFileSync(target, `[${" ".repeat(300 * 1024)}]`);
    ok((await write("/repo/README.md", "本文"))?.includes("全体を使わない"));
  });

  it("separates a missing list from an unreadable one", async () => {
    useList(null);
    ok((await write("/repo/README.md", "本文"))?.includes("一覧が無い"));
  });
});

describe("translationese-scan.ts as a process", () => {
  function spawnHook(stdin: string, homeDir: string) {
    return spawnSync("bun", [HOOK_PATH], {
      input: stdin,
      encoding: "utf-8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: homeDir,
        XDG_STATE_HOME: join(homeDir, "state"),
      },
    });
  }

  it("prints the warning for a Write containing a named word", () => {
    const procHome = realpathSync(mkdtempSync(join(tmpdir(), "tscan-proc-")));
    try {
      const input = {
        session_id: "proc1",
        transcript_path: join(procHome, "t.jsonl"),
        cwd: procHome,
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        tool_use_id: "t1",
        tool_input: {
          file_path: "/repo/README.md",
          content: "型を道具立てとして使う",
        },
        tool_response: { type: "create", filePath: "/repo/README.md" },
      };
      const result = spawnHook(JSON.stringify(input), procHome);
      strictEqual(result.status, 0, result.stderr);
      ok(result.stdout.includes("道具立て"), result.stdout);
    } finally {
      rmSync(procHome, { recursive: true, force: true });
    }
  });

  it("prints the warning for a Codex apply_patch, LF and CRLF", () => {
    const procHome = realpathSync(mkdtempSync(join(tmpdir(), "tscan-proc-")));
    try {
      const patch = (path: string) =>
        [
          "*** Begin Patch",
          `*** Add File: ${path}`,
          "+この節の核は型の絞り込み",
          "*** End Patch",
        ].join("\n");
      for (const command of [
        patch("docs/a.md"),
        patch("docs/b.md").replaceAll("\n", "\r\n"),
      ]) {
        const input = {
          session_id: "proc2",
          transcript_path: join(procHome, "t.jsonl"),
          cwd: procHome,
          hook_event_name: "PostToolUse",
          tool_name: "apply_patch",
          tool_use_id: "t2",
          tool_input: { command },
          tool_response: {},
        };
        const result = spawnHook(JSON.stringify(input), procHome);
        strictEqual(result.status, 0, result.stderr);
        ok(result.stdout.includes("核"), result.stdout);
      }
    } finally {
      rmSync(procHome, { recursive: true, force: true });
    }
  });

  it("exits 0 without a permission decision when the input is not JSON", () => {
    const result = spawnHook("{ broken", home);
    strictEqual(result.status, 0, result.stderr);
    ok(!result.stdout.includes("permissionDecision"));
  });
});

describe("review entries in the new list", () => {
  it("are not compiled by the hook: only action fix reaches the scan", async () => {
    const entry = (overrides: Record<string, unknown>) => ({
      kind: "named-translationese",
      action: "fix",
      match: "regex",
      tier: "warn",
      origin: "o",
      english: "e",
      fix: "直す。",
      examples: ["道具立て"],
      nonExamples: ["い"],
      ...overrides,
    });
    useList(
      JSON.stringify({
        schema: 3,
        entries: [
          entry({ word: "道具立て", pattern: "道具立て" }),
          entry({
            word: "既定では",
            kind: "slop",
            action: "review",
            tier: "candidate",
            pattern: "既定では",
            english: undefined,
          }),
        ],
      }),
    );
    const out = await write(
      "docs/a.md",
      `既定では${"あ".repeat(30)}\n道具立てを使う`,
    );
    ok(out);
    strictEqual(out.split("\n").filter((l) => l.startsWith("- ")).length, 1);
    ok(out.includes("道具立て"));
    ok(!out.includes("既定では"));
  });
});

describe("the words the hook reads (tier: warn)", () => {
  it("compiles the 36 warn entries and no candidate or off entry", async () => {
    const loaded = await loadList(DATA_LIST);
    ok(typeof loaded !== "string", String(loaded));
    strictEqual(loaded.compiled.length, 36);
    deepStrictEqual(loaded.notices, []);
    const warn = new Set(
      dataEntries.filter((e) => e.tier === "warn").map((e) => e.word),
    );
    for (const entry of loaded.compiled) ok(warn.has(entry.word), entry.word);
    ok(loaded.compiled.some((entry) => entry.word === "握る"));
  });

  it("says nothing for a text of a candidate word and an off word only", async () => {
    strictEqual(
      await write("/repo/README.md", "入口を一つにする。処理が走る。"),
      null,
    );
  });
});

describe("the list the hook reads (japanese-check data/words.json)", () => {
  const OLD_PATH =
    ".claude/skills/ja-notation/references/translationese-words.json";

  it("warns from the list at the deps path, with nothing in HOME", async () => {
    useList(readFileSync(DATA_LIST, "utf-8"));
    ok(
      (await write("/repo/README.md", "型を道具立てとして使う"))?.includes(
        "道具立て",
      ),
    );
  });

  it("does not fall back to the old list in HOME when the list is missing", async () => {
    const old = join(home, OLD_PATH);
    mkdirSync(join(old, ".."), { recursive: true });
    writeFileSync(
      old,
      JSON.stringify([{ ...warnEntry("道具立て"), tier: undefined }]),
    );
    useList(null);
    const out = await write("/repo/README.md", "型を道具立てとして使う");
    ok(out);
    deepStrictEqual(out.split("\n").length, 1, out);
    ok(out.includes("一覧が無い"), out);
    ok(!out.includes("- 道具立て"), out);
  });

  it("warns about nothing when one entry has no tier", async () => {
    const { tier: _, ...noTier } = warnEntry("握る");
    useList(listOf(dataEntries.map((e) => (e.word === "握る" ? noTier : e))));
    const out = await write("/repo/README.md", "型を道具立てとして使う");
    ok(out);
    strictEqual(out.split("\n").length, 1, out);
    ok(out.includes("一覧を読めない"), out);
  });

  it("warns about nothing for a schema 2 list", async () => {
    useList(JSON.stringify({ schema: 2, entries: dataEntries }));
    const out = await write("/repo/README.md", "型を道具立てとして使う");
    ok(out);
    strictEqual(out.split("\n").length, 1, out);
    ok(out.includes("一覧を読めない"), out);
  });
});
