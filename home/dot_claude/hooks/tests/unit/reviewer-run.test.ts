import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { after, before, describe, it } from "node:test";
import { EXECUTORS } from "../../../scripts/reviewer-run.ts";

const scriptsDir = dirname(
  fileURLToPath(new URL("../../../scripts/reviewer-run.ts", import.meta.url)),
);
let dir: string;
let env: NodeJS.ProcessEnv;
let codexArgs: string[];

function launch(script: string, args: string[]) {
  return new Promise<{ stdout: string; code: number | null }>(
    (resolve, reject) => {
      const child = spawn("bun", [join(dir, script), ...args], {
        env,
        cwd: dir,
        stdio: ["ignore", "pipe", "ignore"],
      });
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ stdout, code }));
    },
  );
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "reviewer-run-test-"));
  await writeFile(
    join(dir, "reviewer-codex-run.ts"),
    `import { runReviewer } from ${JSON.stringify(new URL("../../../scripts/reviewer-codex-run.ts", import.meta.url).href)};\nconst result = await runReviewer(process.argv.slice(2), process.env, { isGitWorkTree: async () => true });\nprocess.stdout.write(result.stdout); process.exitCode = result.code;\n`,
  );
  await writeFile(
    join(dir, "reviewer-run.ts"),
    `import { runEntrance } from ${JSON.stringify(new URL("../../../scripts/reviewer-run.ts", import.meta.url).href)};\nconst result = await runEntrance(process.argv.slice(2), process.env, ${JSON.stringify(dir)});\nprocess.stdout.write(result.stdout); process.exitCode = result.code;\n`,
  );
  await mkdir(join(dir, "agents"));
  await writeFile(join(dir, "agents/logic-validator.md"), "---\n---\nReview.");
  await writeFile(join(dir, "brief"), "Review.");
  const fake = join(dir, "codex");
  await writeFile(
    fake,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(args[args.indexOf('-o') + 1], process.env.ANSWER ?? 'Findings\\nverdict: pass');
process.exit(Number(process.env.EXIT ?? 0));
`,
  );
  await chmod(fake, 0o700);
  env = {
    ...process.env,
    REVIEWER_CODEX_BIN: fake,
    REVIEWER_CODEX_AGENTS_DIR: join(dir, "agents"),
  };
  delete env.NODE_TEST_CONTEXT;
  // With a session id the runner opens a delegation in the real ledger, and
  // each launch gets its own id, so the two outputs below would never match.
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  codexArgs = [
    "-m",
    "gpt-6-luna",
    "-c",
    "model_reasoning_effort=high",
    "logic-validator",
    join(dir, "brief"),
    dir,
  ];
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("reviewer entrance", () => {
  it("codex: same output and exit code as calling the runner directly", async () => {
    const direct = await launch("reviewer-codex-run.ts", codexArgs);
    const request = await mkdtemp(join(dir, "request-"));
    const brief = join(request, "brief");
    await writeFile(brief, "Review.");
    const viaEntrance = await launch("reviewer-run.ts", [
      "codex",
      ...codexArgs.slice(0, 5),
      brief,
      dir,
    ]);
    strictEqual(direct.code, 0);
    deepStrictEqual(viaEntrance, {
      ...direct,
      stdout: direct.stdout.replace(`${dir}/answer.md`, `${request}/answer.md`),
    });
    strictEqual(
      viaEntrance.stdout,
      `reviewed-by: codex\nreviewer: logic-validator\nanswer: ${request}/answer.md\nverdict: pass\n`,
    );
  });
  it("codex: a runner failure comes back unchanged with its exit code", async () => {
    const bad = [...codexArgs.slice(0, 4), "Bad Name", ...codexArgs.slice(5)];
    const direct = await launch("reviewer-codex-run.ts", bad);
    const viaEntrance = await launch("reviewer-run.ts", ["codex", ...bad]);
    strictEqual(direct.code, 1);
    deepStrictEqual(viaEntrance, direct);
  });
  it("an executor outside the table starts nothing", async () => {
    const marker = join(dir, "started");
    const fake = join(dir, "codex-marker");
    await writeFile(fake, `#!/bin/sh\ntouch ${marker}\n`);
    await chmod(fake, 0o700);
    for (const executor of [
      "gemini",
      "opencode",
      "",
      "CODEX",
      "codex ",
      "../x",
    ]) {
      const result = await new Promise<{ stdout: string; code: number | null }>(
        (resolve, reject) => {
          const child = spawn(
            "bun",
            [join(scriptsDir, "reviewer-run.ts"), executor, ...codexArgs],
            {
              env: { ...env, REVIEWER_CODEX_BIN: fake },
              stdio: ["ignore", "pipe", "ignore"],
            },
          );
          let stdout = "";
          child.stdout.on("data", (chunk) => (stdout += chunk));
          child.on("error", reject);
          child.on("close", (code) => resolve({ stdout, code }));
        },
      );
      strictEqual(result.code, 1, executor);
      const shown =
        executor === "gemini" || executor === "opencode" ? executor : "unknown";
      strictEqual(
        result.stdout,
        `reviewed-by: ${shown} failed\nreason: bad-arguments: executor\n`,
      );
    }
    strictEqual(existsSync(marker), false);
    strictEqual(
      (await launch("reviewer-run.ts", [])).stdout,
      "reviewed-by: unknown failed\nreason: bad-arguments: executor\n",
    );
  });
  it("every runner in the table exists next to the entrance", () => {
    deepStrictEqual(
      EXECUTORS.map((row) => row.executor),
      ["codex"],
    );
    for (const row of EXECUTORS) {
      ok(existsSync(join(scriptsDir, row.runner)), row.runner);
      ok(/^[a-z][a-z0-9-]*$/.test(row.executor));
    }
  });
});
