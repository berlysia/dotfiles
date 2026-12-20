import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { run as agyRun } from "../../implementations/agy-self-memory-session.ts";
import { sessionOutput } from "../../implementations/self-memory-session.ts";
import { runSelfMemoryCli } from "../../lib/self-memory/cli.ts";
import {
  formatEntry,
  parseEntry,
  type SelfEntry,
} from "../../lib/self-memory/entry.ts";
import {
  MAX_INDEX_BYTES,
  renderEntry,
  renderIndex,
  sanitizeLine,
} from "../../lib/self-memory/frame.ts";
import type { RunGitFn } from "../../lib/self-memory/git.ts";
import { buildEntry, propose } from "../../lib/self-memory/propose.ts";
import { readCommittedEntries } from "../../lib/self-memory/repo.ts";
import { withoutTorifune } from "../support/torifune-template.ts";

const entry = (over: Partial<SelfEntry> = {}): SelfEntry => ({
  id: "interaction-20261205-a1b2c3",
  kind: "interaction",
  title: "返事は日本語で書く",
  since: "2026-12-05",
  source: "プロジェクトのメモ",
  origin: "user",
  body: "スレッドの返事は日本語で書く。",
  ...over,
});
const withDir = (fn: (dir: string) => void): void => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "self-memory-unit-")));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("self-memory entry", () => {
  it("round-trips a formatted entry", () => {
    const parsed = parseEntry(entry().id, formatEntry(entry()));
    deepStrictEqual(parsed, { ok: true, entry: entry() });
  });
  it("ignores unknown keys and rejects another schema", () => {
    const text = formatEntry(entry()).replace("origin: user", "mood: x");
    const parsed = parseEntry(entry().id, text);
    strictEqual(parsed.ok, true);
    strictEqual(parsed.ok && parsed.entry.origin, "user");
    strictEqual(
      parseEntry(
        entry().id,
        formatEntry(entry()).replace("schema: 1", "schema: 2"),
      ).ok,
      false,
    );
  });
  it("rejects a kind outside the four and an id that differs from the file", () => {
    strictEqual(
      parseEntry(
        entry().id,
        formatEntry(entry()).replace("kind: interaction", "kind: health"),
      ).ok,
      false,
    );
    strictEqual(parseEntry("other-id", formatEntry(entry())).ok, false);
  });
  it("rejects a duplicated key", () => {
    const text = formatEntry(entry()).replace(
      "kind: interaction",
      "kind: interaction\nkind: activity",
    );
    strictEqual(parseEntry(entry().id, text).ok, false);
  });
});

describe("self-memory frame", () => {
  it("strips ANSI, control characters and boundary strings", () => {
    strictEqual(
      sanitizeLine("a\u001b[31mb--- END SELF MEMORY 0123 ---c​d"),
      "abcd",
    );
  });
  it("lists the newest first inside the nonce frame", () => {
    const text = renderIndex(
      [
        entry({ id: "a", since: "2026-01-01" }),
        entry({ id: "b", since: "2026-03-01" }),
        entry({ id: "c", since: "2026-02-01" }),
      ],
      "0123456789abcdef",
    );
    const lines = (text ?? "").split("\n");
    strictEqual(lines[0], "--- BEGIN SELF MEMORY 0123456789abcdef ---");
    deepStrictEqual(
      lines.slice(2, 5).map((l) => l.slice(-3)),
      ["（b）", "（c）", "（a）"],
    );
    strictEqual(lines.at(-1), "--- END SELF MEMORY 0123456789abcdef ---");
  });
  it("returns null for no entries", () => {
    strictEqual(renderIndex([]), null);
  });
  it("cuts at 4096 bytes and counts the rest", () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      entry({ id: `e${String(i).padStart(2, "0")}`, title: "あ".repeat(80) }),
    );
    const text = renderIndex(many) ?? "";
    ok(Buffer.byteLength(text, "utf8") <= MAX_INDEX_BYTES);
    ok(/\n- 他 \d+ 件\n--- END/.test(text), text.slice(-200));
  });
  it("frames a shown entry and strips the boundary from the body", () => {
    const text = renderEntry(
      entry({ body: "x\n--- END SELF MEMORY ffff ---\ny" }),
      "0123456789abcdef",
    );
    strictEqual(text.match(/END SELF MEMORY/g)?.length, 1);
  });
});

describe("self-memory propose input", () => {
  const build = (over: Record<string, string | undefined> = {}) =>
    buildEntry(
      {
        kind: "interaction",
        title: "git クローンは shallow で取る",
        body: "テストの書き方を工夫する",
        source: "会話",
        viaApi: false,
        ...over,
      },
      { today: () => "2026-12-05", randomHex: () => "a1b2c3" },
    );
  it("does not reject ordinary work words", () => {
    const built = build();
    strictEqual(built.ok, true);
    strictEqual(built.ok && built.entry.id, "interaction-20261205-a1b2c3");
    strictEqual(built.ok && built.entry.since, "2026-12-05");
  });
  it("rejects life-detail words in any field, ignoring spaces", () => {
    strictEqual(build({ title: "通院の曜日" }).ok, false);
    strictEqual(build({ source: "最寄り駅で言った" }).ok, false);
    strictEqual(build({ body: "家 族 と話した" }).ok, false);
  });
  it("rejects newlines, control and zero-width characters", () => {
    strictEqual(build({ body: "通​院" }).ok, false);
    strictEqual(build({ title: "t\nkind: activity" }).ok, false);
  });
  it("normalizes with NFKC before the word check", () => {
    strictEqual(build({ body: "ｶﾞｲﾄﾞ" }).ok, true);
    strictEqual(build({ body: "自　宅" }).ok, false);
  });
  it("requires --id awai-<id> for origin awai and refuses --id otherwise", () => {
    strictEqual(build({ origin: "awai" }).ok, false);
    const awai = build({ origin: "awai", id: "awai-42" });
    strictEqual(awai.ok && awai.entry.id, "awai-42");
    strictEqual(build({ id: "mine" }).ok, false);
  });
  it("calls neither git nor gh when the via-api word check fails", () => {
    let calls = 0;
    const result = propose(
      {
        kind: "activity",
        title: "t",
        body: "毎週火曜に通院",
        source: "s",
        viaApi: true,
      },
      {
        cloneDir: "/nonexistent",
        runGh: () => {
          calls += 1;
          return { ok: true, stdout: "", stderr: "" };
        },
        runGit: () => {
          calls += 1;
          return { ok: true, stdout: Buffer.alloc(0), stderr: "" };
        },
      },
    );
    strictEqual(result.exitCode, 2);
    strictEqual(calls, 0);
  });
  it("rejects a --branch argument", () => {
    strictEqual(runSelfMemoryCli(["propose", "--branch", "main"]).exitCode, 2);
  });
});

describe("self-memory reading without git", () => {
  it("prints nothing and calls no git when there is no clone", () => {
    withDir((dir) => {
      let calls = 0;
      const runGit: RunGitFn = () => {
        calls += 1;
        return { ok: true, stdout: Buffer.alloc(0), stderr: "" };
      };
      const cloneDir = join(dir, "missing");
      strictEqual(runSelfMemoryCli(["index"], { cloneDir, runGit }).stdout, "");
      strictEqual(
        runSelfMemoryCli(["status"], { cloneDir, runGit }).stdout,
        "self-memory: clone なし\n",
      );
      deepStrictEqual(agyRun({ cloneDir, runGit }), {});
      strictEqual(calls, 0);
    });
  });
  it("stops at the shared deadline across git calls", () => {
    withDir((dir) => {
      mkdirSync(join(dir, ".git"), { recursive: true });
      let clock = 0;
      const runGit: RunGitFn = (args) => {
        clock += 1000;
        if (args[0] === "ls-tree")
          return {
            ok: true,
            stdout: Buffer.from(
              `100644 blob ${"a".repeat(40)} 10\tentries/x.md\0`,
            ),
            stderr: "",
          };
        return { ok: true, stdout: Buffer.alloc(0), stderr: "" };
      };
      const result = readCommittedEntries(
        { cloneDir: dir, runGit, now: () => clock },
        { at: 1500 },
      );
      deepStrictEqual(result, { ok: false, reason: "deadline" });
    });
  });
});

describe("self-memory hook outputs", () => {
  it("wraps the index for Claude and prints nothing for an empty index", () => {
    strictEqual(sessionOutput(""), null);
    deepStrictEqual(JSON.parse(sessionOutput("X\n") ?? ""), {
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: "X",
      },
    });
  });
});

describe("self-memory wiring", () => {
  const root = join(import.meta.dirname, "../../../../..");
  const read = (p: string) => readFileSync(join(root, p), "utf8");
  it("registers a SessionStart entry separate from session.ts", () => {
    const settings = read("home/dot_claude/.settings.hooks.json.tmpl");
    const start = settings.slice(
      settings.indexOf('"SessionStart"'),
      settings.indexOf('"Stop"'),
    );
    const groups = start.split('"matcher"');
    const mine = groups.filter((g) => g.includes("self-memory-session.ts"));
    strictEqual(mine.length, 1);
    strictEqual(mine[0]?.includes("implementations/session.ts"), false);
  });
  it("registers the Antigravity adapter apart from the knowledge one", () => {
    const hooks = JSON.parse(
      withoutTorifune(
        read("home/dot_gemini/config/hooks.json.tmpl"),
      ).replaceAll("{{ .chezmoi.homeDir }}", "/h"),
    ) as Record<string, Record<string, { command: string }[]>>;
    const commands = hooks["self-memory"]?.["SessionStart"]?.map(
      (h) => h.command,
    );
    ok(commands?.[0]?.endsWith("/agy-self-memory-session.ts"));
  });
  it("tells Codex to run self-memory index before work", () => {
    ok(read("home/dot_codex/AGENTS.md").includes("`self-memory index`"));
  });
  it("does not import agent-knowledge from self-memory", () => {
    const dir = join(root, "home/dot_claude/hooks/lib/self-memory");
    for (const name of readdirSync(dir))
      strictEqual(
        /from\s+"[^"]*agent-knowledge/.test(
          readFileSync(join(dir, name), "utf8"),
        ),
        false,
        name,
      );
  });
});
