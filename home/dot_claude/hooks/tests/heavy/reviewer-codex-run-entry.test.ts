// Launches the real reviewer-codex-run.ts entrypoint with real git, so the
// default work-tree check and the main block are wired, not only the stubbed
// runReviewer that the unit tests call.
import { after, before, it } from "node:test";
import { match, strictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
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
if (process.env.PROMPT_OUT) fs.writeFileSync(process.env.PROMPT_OUT, args[args.length - 1]);
fs.writeFileSync(args[args.indexOf('-o') + 1], 'Findings\\nverdict: pass');
`,
  );
  await chmod(fake, 0o700);
  const delegation = join(dir, "delegation");
  await writeFile(
    delegation,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.DELEGATION_LOG, JSON.stringify({args, stdin:fs.readFileSync(0,'utf8')})+'\\n');
if (args[0] === 'open') console.log('d-0123456789ab codex-cli gpt-6-luna high');
`,
  );
  await chmod(delegation, 0o700);
  env = {
    ...process.env,
    HOME: dir,
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CACHE_HOME: join(dir, "cache"),
    CLAUDE_CODE_SESSION_ID: "entry-session",
    CODEX_THREAD_ID: undefined,
    REVIEWER_DELEGATION_BIN: delegation,
    DELEGATION_LOG: join(dir, "delegation-log"),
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

it("runs codex for a root inside a git work tree, telling the reviewer its answer is exempt from japanese-check", async () => {
  const promptOut = join(dir, "prompt.txt");
  env = { ...env, PROMPT_OUT: promptOut };
  const result = await launch(join(dir, "repo"));
  match(result.stdout, /delegation: d-0123456789ab\nverdict: pass\n$/);
  strictEqual(result.code, 0);
  match(await readFile(promptOut, "utf8"), /do not run japanese-check/);
});

it("entrypoint opens its reviewer row and closes it before the final verdict", async () => {
  const calls = (await readFile(join(dir, "delegation-log"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  strictEqual(calls.length, 2);
  strictEqual(JSON.parse(calls[0].stdin).reviewer, "logic-validator");
  strictEqual(JSON.parse(calls[0].stdin).sessionId, "entry-session");
  strictEqual(calls[1].args[1], "d-0123456789ab");
  strictEqual(calls[1].args[3], "answer");
});
