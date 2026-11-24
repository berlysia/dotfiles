// Launches the real reviewer-codex-run.ts entrypoint with real git, so the
// default work-tree check and the main block are wired, not only the stubbed
// runReviewer that the unit tests call.
import { after, before, it } from "node:test";
import { match, strictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = new URL(
  "../../../scripts/reviewer-codex-run.ts",
  import.meta.url,
).pathname;
let dir: string;
let env: NodeJS.ProcessEnv;

function launch(root: string) {
  return new Promise<{ stdout: string; code: number | null }>(
    (resolve, reject) => {
      const child = spawn(
        "bun",
        [
          script,
          "-m",
          "gpt-6-luna",
          "-c",
          "model_reasoning_effort=high",
          "logic-validator",
          join(dir, "brief"),
          root,
        ],
        { env, cwd: dir, stdio: ["ignore", "pipe", "ignore"] },
      );
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.on("error", reject);
      child.on("close", (code) => resolve({ stdout, code }));
    },
  );
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "reviewer-codex-run-entry-"));
  await mkdir(join(dir, "agents"));
  await writeFile(join(dir, "agents/logic-validator.md"), "---\n---\nReview.");
  await writeFile(join(dir, "brief"), "Review.");
  await mkdir(join(dir, "plain"));
  await mkdir(join(dir, "repo"));
  strictEqual(
    spawnSync("git", ["init", "-q", join(dir, "repo")]).status,
    0,
    "git init",
  );
  const fake = join(dir, "codex");
  await writeFile(
    fake,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(args[args.indexOf('-o') + 1], 'Findings\\nverdict: pass');
`,
  );
  await chmod(fake, 0o700);
  env = {
    ...process.env,
    REVIEWER_CODEX_BIN: fake,
    REVIEWER_CODEX_AGENTS_DIR: join(dir, "agents"),
  };
  delete env["NODE_TEST_CONTEXT"];
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("refuses a root outside a git work tree before starting codex", async () => {
  const result = await launch(join(dir, "plain"));
  match(result.stdout, /bad-arguments: root-not-git/);
  strictEqual(result.code === 0, false);
});

it("runs codex for a root inside a git work tree", async () => {
  const result = await launch(join(dir, "repo"));
  match(result.stdout, /verdict: pass/);
  strictEqual(result.code, 0);
});
