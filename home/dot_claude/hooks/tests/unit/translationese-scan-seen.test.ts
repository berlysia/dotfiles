#!/usr/bin/env node --test
// translationese-scan reports a word once per file and session. The state is
// lib/translationese-scan/seen.ts; these tests drive it through the hook with
// a temporary HOME and XDG_STATE_HOME, so the real state is never touched.

import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import hook from "../../implementations/translationese-scan.ts";
import { seenDeps } from "../../lib/translationese-scan/seen.ts";
import {
  digest,
  sessionDir,
} from "../../../../dot_local/share/japanese-check/state.ts";
import {
  createPostToolUseContextFor,
  EnvironmentHelper,
  invokeRun,
  TEST_SESSION_ID,
} from "../support/test-helpers.ts";

const HOOK_PATH = join(
  import.meta.dirname,
  "../../implementations/translationese-scan.ts",
);

const env = new EnvironmentHelper();
let home: string;
let work: string;
let stateHome: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "tscan-seen-home-")));
  work = realpathSync(mkdtempSync(join(tmpdir(), "tscan-seen-work-")));
  stateHome = realpathSync(mkdtempSync(join(tmpdir(), "tscan-seen-state-")));
  env.set("HOME", home);
  env.set("XDG_STATE_HOME", stateHome);
});

afterEach(() => {
  env.restore();
  seenDeps.write = null;
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
  rmSync(stateHome, { recursive: true, force: true });
});

describe("one warning per word and file in a session", () => {
  const A = "道具立て";
  const B = "握る";
  const TEXT_A = "型を道具立てとして使う";
  const TEXT_AB = "型を道具立てとして使う。型の関係を握る";
  const stateDir = () => join(stateHome, "japanese-check");
  const statePath = (session = TEST_SESSION_ID) =>
    join(sessionDir(session, stateDir()), "translationese-seen.json");
  const readState = (session = TEST_SESSION_ID) =>
    JSON.parse(readFileSync(statePath(session), "utf-8")) as {
      schema: number;
      seen: Record<string, string[]>;
    };
  const keyOf = (path: string) => digest(join(work, path));
  const SEEN_ONE = "[translationese-scan] このファイルで知らせ済みの語 1 語。";
  const failureOf = (out: string | null) =>
    /原因: ([a-z-]+)。/.exec(out ?? "")?.[1];

  async function runAs(
    toolName: "Write" | "Edit" | "Bash" | "apply_patch",
    input: Record<string, unknown>,
    options: { session?: string; noCwd?: boolean } = {},
  ): Promise<string | null> {
    const ctx = createPostToolUseContextFor(
      hook,
      toolName as "Write",
      input as { file_path: string; content: string },
      {},
      {
        cwd: work,
        ...(options.session !== undefined && { session_id: options.session }),
      },
    );
    if (options.noCwd) Reflect.deleteProperty(ctx.input, "cwd");
    await invokeRun(hook, ctx);
    if (ctx.jsonCalls.length === 0) return null;
    return ctx.jsonCalls[0].hookSpecificOutput.additionalContext as string;
  }
  const writeAs = (
    path: string,
    content: string,
    options: { session?: string; noCwd?: boolean } = {},
  ) => runAs("Write", { file_path: path, content }, options);
  const hitWords = (out: string | null) =>
    (out ?? "")
      .split("\n")
      .filter((l) => l.startsWith("- "))
      .map((l) => l.slice(2, l.indexOf("「")));

  it("warns the first time and records the word against the file", async () => {
    const out = await writeAs("p.md", TEXT_A);
    ok(out?.includes(`- ${A}「${TEXT_A}」`), out ?? "");
    ok(!out?.includes("→"));
    ok(!out?.includes("元の英語"));
    deepStrictEqual(readState(), { schema: 1, seen: { [keyOf("p.md")]: [A] } });
  });

  it("says only one line the second time and leaves the state alone", async () => {
    await writeAs("p.md", TEXT_A);
    const before = readFileSync(statePath(), "utf-8");
    strictEqual(await writeAs("p.md", TEXT_A), SEEN_ONE);
    strictEqual(readFileSync(statePath(), "utf-8"), before);
  });

  it("warns about the new word of an Edit and counts the seen one", async () => {
    await writeAs("p.md", TEXT_A);
    const out = await runAs("Edit", {
      file_path: "p.md",
      old_string: "x",
      new_string: TEXT_AB,
    });
    deepStrictEqual(hitWords(out), [B]);
    ok(out?.endsWith(SEEN_ONE), out ?? "");
    deepStrictEqual(readState().seen[keyOf("p.md")], [A, B]);
  });

  it("warns again for another file and for another session", async () => {
    await writeAs("p.md", TEXT_A);
    deepStrictEqual(hitWords(await writeAs("q.md", TEXT_A)), [A]);
    deepStrictEqual(
      hitWords(await writeAs("p.md", TEXT_A, { session: "s2" })),
      [A],
    );
  });

  it("gives a word found three times one line and one record", async () => {
    const out = await writeAs("p.md", "道具立て、道具立て、道具立て");
    const lines = (out ?? "").split("\n").filter((l) => l.startsWith("- "));
    strictEqual(lines.length, 1);
    ok(lines[0]?.endsWith("（ほか 2 か所）"), lines[0]);
    deepStrictEqual(readState().seen[keyOf("p.md")], [A]);
  });

  it("does not hang on a FIFO state file, warns every word and says unreadable", async () => {
    mkdirSync(sessionDir(TEST_SESSION_ID, stateDir()), { recursive: true });
    execFileSync("mkfifo", [statePath()]);
    const out = await writeAs("p.md", TEXT_A);
    deepStrictEqual(hitWords(out), [A]);
    strictEqual(failureOf(out), "unreadable");
    ok(out?.includes(`場所: ${statePath()}。`), out ?? "");
    ok(out?.includes("直し方: このファイルか dir を消す。"), out ?? "");
  });

  // A state dir elsewhere that already has A for p.md.
  function otherStateWithA(): string {
    const other = realpathSync(mkdtempSync(join(tmpdir(), "tscan-other-")));
    const file = join(
      sessionDir(TEST_SESSION_ID, other),
      "translationese-seen.json",
    );
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({ schema: 1, seen: { [keyOf("p.md")]: [A] } }),
    );
    return other;
  }

  it("does not follow a symlinked state dir", async () => {
    const other = otherStateWithA();
    try {
      symlinkSync(other, stateDir());
      const out = await writeAs("p.md", TEXT_A);
      deepStrictEqual(hitWords(out), [A]);
      strictEqual(failureOf(out), "symlink");
      ok(!out?.includes("知らせ済み"));
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("does not follow a symlinked sessions dir or session dir", async () => {
    for (const linked of ["sessions", "session"] as const) {
      const other = otherStateWithA();
      const target = join(other, "sessions");
      const before = readFileSync(
        join(sessionDir(TEST_SESSION_ID, other), "translationese-seen.json"),
        "utf-8",
      );
      try {
        rmSync(stateDir(), { recursive: true, force: true });
        mkdirSync(stateDir(), { mode: 0o700 });
        if (linked === "sessions") {
          symlinkSync(target, join(stateDir(), "sessions"));
        } else {
          mkdirSync(join(stateDir(), "sessions"), { mode: 0o700 });
          symlinkSync(
            sessionDir(TEST_SESSION_ID, other),
            sessionDir(TEST_SESSION_ID, stateDir()),
          );
        }
        const out = await writeAs("p.md", TEXT_A);
        deepStrictEqual(hitWords(out), [A], linked);
        strictEqual(failureOf(out), "symlink", linked);
        strictEqual(
          readFileSync(
            join(
              sessionDir(TEST_SESSION_ID, other),
              "translationese-seen.json",
            ),
            "utf-8",
          ),
          before,
          linked,
        );
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    }
  });

  it("narrows a state dir open to others and goes on normally", async () => {
    mkdirSync(stateDir(), { mode: 0o755 });
    chmodSync(stateDir(), 0o755);
    const out = await writeAs("p.md", TEXT_A);
    deepStrictEqual(hitWords(out), [A]);
    strictEqual(failureOf(out), undefined);
    strictEqual(statSync(stateDir()).mode & 0o777, 0o700);
  });

  it("warns every word without a state for a relative path and no cwd", async () => {
    const out = await writeAs("p.md", TEXT_A, { noCwd: true });
    deepStrictEqual(hitWords(out), [A]);
    ok(!existsSync(stateDir()));
  });

  it("says nothing and makes no state when no warn word is found", async () => {
    strictEqual(await writeAs("p.md", "本文です"), null);
    ok(!existsSync(stateDir()));
    mkdirSync(sessionDir(TEST_SESSION_ID, stateDir()), { recursive: true });
    symlinkSync(join(work, "nowhere"), statePath());
    strictEqual(await writeAs("p.md", "本文です"), null);
  });

  it("replaces a broken state file quietly", async () => {
    for (const broken of ["{", JSON.stringify({ schema: 2, seen: {} })]) {
      mkdirSync(sessionDir(TEST_SESSION_ID, stateDir()), { recursive: true });
      writeFileSync(statePath(), broken);
      const out = await writeAs("p.md", TEXT_A);
      deepStrictEqual(hitWords(out), [A], broken);
      strictEqual(failureOf(out), undefined, broken);
      deepStrictEqual(readState(), {
        schema: 1,
        seen: { [keyOf("p.md")]: [A] },
      });
    }
  });

  it("does not follow a symlinked state file", async () => {
    mkdirSync(sessionDir(TEST_SESSION_ID, stateDir()), { recursive: true });
    const target = join(work, "target.json");
    writeFileSync(target, "kept");
    symlinkSync(target, statePath());
    const out = await writeAs("p.md", TEXT_A);
    deepStrictEqual(hitWords(out), [A]);
    strictEqual(failureOf(out), "symlink");
    strictEqual(readFileSync(target, "utf-8"), "kept");
  });

  it("says not-directory when the state dir is a file", async () => {
    writeFileSync(stateDir(), "");
    const out = await writeAs("p.md", TEXT_A);
    deepStrictEqual(hitWords(out), [A]);
    strictEqual(failureOf(out), "not-directory");
  });

  it("warns every word and says io when the write fails", async () => {
    await writeAs("p.md", TEXT_A);
    seenDeps.write = () => {
      throw new Error("disk full");
    };
    const out = await writeAs("p.md", TEXT_AB);
    deepStrictEqual(hitWords(out).sort(), [A, B].sort());
    ok(!out?.includes("知らせ済み"));
    strictEqual(failureOf(out), "io");
    ok(!out?.includes("disk full"));
    deepStrictEqual(readState().seen[keyOf("p.md")], [A]);
  });

  it("uses no state for an empty session id", async () => {
    const out = await writeAs("p.md", TEXT_A, { session: "" });
    deepStrictEqual(hitWords(out), [A]);
    ok(!out?.includes("[translationese-scan] このファイル"));
    strictEqual(failureOf(out), undefined);
    ok(!existsSync(stateDir()));
  });

  it("always warns for a commit message, without reading or writing the state", async () => {
    await writeAs("p.md", TEXT_A);
    const before = readFileSync(statePath(), "utf-8");
    const out = await runAs("Bash", { command: `git commit -m "${TEXT_A}"` });
    deepStrictEqual(hitWords(out), [A]);
    ok(!out?.includes("知らせ済み"));
    strictEqual(readFileSync(statePath(), "utf-8"), before);
  });

  it("keys each apply_patch section by its own path", async () => {
    const patch = [
      "*** Begin Patch",
      "*** Add File: docs/a.md",
      `+${TEXT_A}`,
      "*** Add File: docs/b.md",
      `+${TEXT_A}`,
      "*** End Patch",
    ].join("\n");
    deepStrictEqual(hitWords(await runAs("apply_patch", { command: patch })), [
      A,
      A,
    ]);
    strictEqual(await runAs("apply_patch", { command: patch }), SEEN_ONE);
  });

  it("still ignores .tmp and non-Markdown paths", async () => {
    strictEqual(await writeAs(".tmp/x/p.md", TEXT_A), null);
    strictEqual(await writeAs("p.ts", TEXT_A), null);
    ok(!existsSync(stateDir()));
  });

  it("warns, then says the one line, as a process; exit code 0 both times", () => {
    const procHome = realpathSync(mkdtempSync(join(tmpdir(), "tscan-proc-")));
    try {
      const input = JSON.stringify({
        session_id: "proc-seen",
        transcript_path: join(procHome, "t.jsonl"),
        cwd: procHome,
        hook_event_name: "PostToolUse",
        tool_name: "Write",
        tool_use_id: "t1",
        tool_input: { file_path: "p.md", content: TEXT_A },
        tool_response: { type: "create", filePath: "p.md" },
      });
      const env = {
        PATH: process.env.PATH ?? "",
        HOME: procHome,
        XDG_STATE_HOME: join(procHome, "state"),
      };
      const first = spawnSync("bun", [HOOK_PATH], {
        input,
        encoding: "utf-8",
        env,
      });
      strictEqual(first.status, 0, first.stderr);
      ok(first.stdout.includes(`- ${A}「`), first.stdout);
      const second = spawnSync("bun", [HOOK_PATH], {
        input,
        encoding: "utf-8",
        env,
      });
      strictEqual(second.status, 0, second.stderr);
      ok(second.stdout.includes("知らせ済みの語 1 語"), second.stdout);
      ok(!second.stdout.includes(`- ${A}「`), second.stdout);
    } finally {
      rmSync(procHome, { recursive: true, force: true });
    }
  });
});
