import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deepStrictEqual, strictEqual } from "node:assert";
import { it } from "node:test";
import { readReviewerAnswer } from "../../../scripts/reviewer-codex-answer.ts";
import { briefHash } from "../../../scripts/reviewer-codex-run.ts";

it("validates the answer before printing it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "reviewer-answer-test-"));
  try {
    const brief = join(directory, "brief");
    const file = join(directory, "answer.md");
    const args = [brief, "logic-validator"];
    const prefix = `reviewer: logic-validator\nbrief-sha256: ${briefHash(Buffer.from("Review."))}\n`;
    await writeFile(brief, "Review.");
    const reject = async (reason: string, input = args) => {
      deepStrictEqual(await readReviewerAnswer(input), {
        code: 1,
        stdout: `answer-invalid: ${reason}\n`,
      });
    };
    await reject("arguments", [brief]);
    await reject("arguments", ["../brief", "logic-validator"]);
    await reject("arguments", [brief, "Bad Slug"]);
    await reject("missing");
    await writeFile(
      file,
      prefix.replace("logic-validator", "another-reviewer"),
    );
    await reject("reviewer");
    await writeFile(file, prefix + "Findings");
    await reject("no-verdict");
    await writeFile(file, prefix + "verdict: pass\nverdict: blocker");
    await reject("multiple-verdicts");
    const answer = "verdict: pass\nFindings\nverdict: pass";
    await writeFile(file, prefix + answer);
    deepStrictEqual(
      await readReviewerAnswer(args, async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }),
      { code: 1, stdout: "answer-invalid: read-EACCES\n" },
    );

    const script = new URL(
      "../../../scripts/reviewer-codex-answer.ts",
      import.meta.url,
    );
    const result = spawnSync("bun", [script.pathname, ...args], {
      encoding: "utf8",
    });
    strictEqual(result.status, 0, result.stderr);
    strictEqual(result.stdout, answer);
    await reject("missing");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
