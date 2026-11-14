import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import {
  brief,
  parseArguments,
} from "../../../../dot_local/share/japanese-check/cli.ts";
import { needsRuntime } from "../support/japanese-check-runtime.ts";

const HASH = "a".repeat(64);
const finding = (rule: string, line: number, text: string, reason: string) => ({
  rule,
  line,
  column: 1,
  text,
  reason,
});

describe("japanese-check brief output", () => {
  it("is one line when nothing awaits a decision", () => {
    assert.equal(
      brief({
        candidates: [],
        keepIssues: [],
        newFacts: 0,
        notes: [],
        verification: { status: "ready", hash: HASH },
      }),
      `ready hash=${HASH} 候補 0`,
    );
  });

  it("prints each rule's reason once and the same text on many lines as one line", () => {
    const reason = "言い直せるか確かめる。";
    const output = brief({
      candidates: [
        finding("word-jargon", 7, "照合", reason),
        finding("word-jargon", 16, "照合", reason),
        finding("word-jargon", 9, "土台", reason),
      ],
      keepIssues: [],
      newFacts: 0,
      notes: [],
      verification: { status: "needs-review", hash: HASH },
    });
    assert.deepEqual(output.split("\n"), [
      `needs-review hash=${HASH} 候補 3`,
      "L7,L16 word-jargon「照合」",
      "L9 word-jargon「土台」",
      "規則（同じ規則の候補は同じ見方で確かめる。語を含む説明は最初の 1 件のもの）:",
      `- word-jargon: ${reason}`,
    ]);
  });

  it("cuts a long sentence to its head and folds the padding of a table row", () => {
    const output = brief({
      candidates: [
        finding(
          "long-sentence",
          3,
          `| 左${" ".repeat(80)}| ${"あ".repeat(60)} |`,
          "分ける。",
        ),
      ],
      keepIssues: [],
      newFacts: 0,
      notes: [],
      verification: null,
    });
    const line = output.split("\n")[1] ?? "";
    assert.equal(line, `L3 long-sentence「| 左 | ${"あ".repeat(34)}…」`);
    assert.equal(output.split("\n")[0], "記録なし 候補 1");
  });

  it("counts keep-marker problems and new facts as candidates and names the run's problems", () => {
    const output = brief({
      candidates: [],
      keepIssues: [{ line: 4, problem: "理由が無い" }],
      newFacts: 2,
      notes: ["語の一覧を読めなかった。"],
      verification: null,
    });
    assert.deepEqual(output.split("\n"), [
      "記録なし 候補 3",
      "L4 keep-marker 理由が無い",
      "new-facts 2 件（原文に無い語。--brief を外した出力の newFacts で確かめる）",
      "注意: 語の一覧を読めなかった。",
    ]);
  });

  it("lists at most eight lines for one text", () => {
    const output = brief({
      candidates: Array.from({ length: 11 }, (_, index) =>
        finding("word-jargon", index + 1, "検査", "確かめる。"),
      ),
      keepIssues: [],
      newFacts: 0,
      notes: [],
      verification: null,
    });
    assert.equal(
      output.split("\n")[1],
      "L1,L2,L3,L4,L5,L6,L7,L8,ほか 3 行 word-jargon「検査」",
    );
  });

  it("is accepted by check only", () => {
    assert.equal(
      parseArguments(["check", "a.md", "--brief"]).briefOutput,
      true,
    );
    assert.equal(parseArguments(["check", "a.md"]).briefOutput, false);
    assert.throws(() => parseArguments(["lint", "a.md", "--brief"]));
    assert.throws(() => parseArguments(["verify", "a.md", "--brief"]));
  });
});

describe("japanese-check check --brief as a process", () => {
  const dir = realpathSync(
    mkdtempSync(join(tmpdir(), "japanese-check-brief-")),
  );
  after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(
    new URL(
      "../../../../dot_local/share/japanese-check/cli.ts",
      import.meta.url,
    ),
  );

  it(
    "prints the status line, the candidate and its rule, and records the same receipt as the full check",
    needsRuntime,
    () => {
      const file = join(dir, "candidate.md");
      writeFileSync(file, "設計が壊れた。\n");
      const stateDir = join(dir, "state");
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [cli, ...args], {
          encoding: "utf8",
          env: { ...process.env, XDG_STATE_HOME: stateDir },
        });
      const short = run("check", file, "--brief");
      assert.equal(short.status, 0, short.stderr);
      const lines = short.stdout.trimEnd().split("\n");
      assert.match(
        lines[0] ?? "",
        /^needs-review hash=[0-9a-f]{64} 候補 [1-9]/u,
      );
      assert.ok(
        lines.some((line) => /^L1 \S+「壊れる?/u.test(line)),
        short.stdout,
      );
      assert.ok(!short.stdout.includes("outline"));

      const full = run("check", file);
      const report = JSON.parse(full.stdout) as {
        verification: { status: string; hash: string };
      };
      assert.equal(
        lines[0]?.startsWith(
          `${report.verification.status} hash=${report.verification.hash} `,
        ),
        true,
      );
      assert.ok(short.stdout.length * 3 < full.stdout.length);
    },
  );
});
