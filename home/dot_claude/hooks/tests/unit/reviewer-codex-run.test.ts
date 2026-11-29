import { openSync, closeSync } from "node:fs";
import { spawn } from "node:child_process";
import {
  chmod,
  mkdtemp,
  mkdir,
  stat,
  utimes,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { strictEqual, ok, deepStrictEqual, rejects } from "node:assert";
import { after, before, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  runReviewer,
  validateAnswer,
} from "../../../scripts/reviewer-codex-run.ts";

import { readReviewerAnswer } from "../../../scripts/reviewer-codex-answer.ts";

let dir: string;
let env: NodeJS.ProcessEnv;
let args: string[];
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "reviewer-test-"));
  await writeFile(
    join(dir, "runner.ts"),
    `import { runReviewer } from ${JSON.stringify(new URL("../../../scripts/reviewer-codex-run.ts", import.meta.url).href)};\nconst result = await runReviewer(process.argv.slice(2), process.env, { isGitWorkTree: async () => true });\nprocess.stdout.write(result.stdout); process.exitCode = result.code;\n`,
  );
  await mkdir(join(dir, "agents"));
  for (const reviewer of ["logic-validator", "scope-justification-reviewer"]) {
    const definition = await readFile(
      new URL(`../../../agents/${reviewer}.md`, import.meta.url),
    );
    await writeFile(join(dir, "agents", `${reviewer}.md`), definition);
  }
  await writeFile(join(dir, "brief"), "Review.");
  const fake = join(dir, "codex");
  await writeFile(
    fake,
    `#!${process.execPath}
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const args = process.argv.slice(2), out = args[args.indexOf('-o')+1];
fs.writeFileSync(process.env.RECORD, JSON.stringify(args));
if (process.env.MODE === 'signal') process.kill(process.pid, 'SIGTERM');
if (process.env.MODE === 'sleep' || process.env.MODE === 'ignore' || process.env.MODE === 'grandchild') {
 fs.writeFileSync(process.env.PIDS, String(process.pid));
 if (process.env.MODE !== 'ignore') {
  const child = spawn(process.execPath, ['-e', process.env.MODE === 'grandchild' ? 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)' : 'setInterval(()=>{},1000)'], {stdio:'ignore'});
  fs.appendFileSync(process.env.PIDS, '\\n'+child.pid);
 }
 if (process.env.MODE === 'ignore') process.on('SIGTERM',()=>{});
 setInterval(()=>{},1000);
} else {
 if(process.env.MODE === 'directory') fs.mkdirSync(out);
 else if(process.env.MODE !== 'missing') {
  if(process.env.MODE === 'cleanup') { fs.writeFileSync(out, ''); fs.chmodSync(require('node:path').dirname(out), 0o500); }
  fs.writeFileSync(out, process.env.ANSWER ?? 'Findings\\nverdict: pass');
 }
 if(process.env.MODE === 'noise') { process.stdout.write(('verdict: blocker\\n').repeat(10000)); process.stderr.write('x'.repeat(200000)); }
 process.exit(Number(process.env.EXIT ?? 0));
}
`,
  );
  await chmod(fake, 0o700);
  const delegation = join(dir, "delegation");
  await writeFile(
    delegation,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.DELEGATION_LOG, JSON.stringify({args, stdin})+'\\n');
if (args[0] === 'open') {
 if (process.env.DELEGATION_MODE === 'hang') setInterval(()=>{},1000);
 else if (process.env.DELEGATION_MODE === 'fail') process.exit(1);
 else process.stdout.write(process.env.DELEGATION_MODE === 'invalid' ? 'bad' : (process.env.DELEGATION_ID ?? 'd-0123456789ab')+' codex-cli gpt-6-luna max\\n');
} else if (process.env.DELEGATION_MODE === 'close-fail') process.exit(1);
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
    CLAUDE_CODE_SESSION_ID: undefined,
    CODEX_THREAD_ID: undefined,
    REVIEWER_DELEGATION_BIN: delegation,
    REVIEWER_CODEX_BIN: fake,
    REVIEWER_CODEX_AGENTS_DIR: join(dir, "agents"),
    RECORD: join(dir, "argv"),
    PIDS: join(dir, "pids"),
  };
  delete env.NODE_TEST_CONTEXT;
  args = [
    "-m",
    "gpt-6-luna",
    "-c",
    "model_reasoning_effort=max",
    "logic-validator",
    join(dir, "brief"),
    dir,
  ];
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
let launchId = 0;
async function freshArgs(input = args) {
  if (input[5] !== args[5]) return input;
  const request = await mkdtemp(join(dir, "request-"));
  const brief = join(request, "brief");
  await writeFile(brief, "Review.");
  return input.map((value, index) => (index === 5 ? brief : value));
}
async function launch(
  extra: NodeJS.ProcessEnv = {},
  input = args,
  reuse = false,
) {
  if (!reuse) input = await freshArgs(input);
  const brief = input[5] ?? "";
  return await new Promise<{
    stdout: string;
    stderr: string;
    code: number | null;
    brief: string;
  }>((resolve, reject) => {
    const id = launchId++;
    const outPath = join(dir, `stdout-${id}`),
      errPath = join(dir, `stderr-${id}`);
    const out = openSync(outPath, "w"),
      err = openSync(errPath, "w");
    const child = spawn("bun", [join(dir, "runner.ts"), ...input], {
      env: { ...env, ...extra },
      cwd: dir,
      stdio: ["ignore", out, err],
    });
    closeSync(out);
    closeSync(err);
    child.on("error", reject);
    child.on("close", async (code) =>
      resolve({
        stdout: await readFile(outPath, "utf8"),
        stderr: await readFile(errPath, "utf8"),
        code,
        brief,
      }),
    );
  });
}
async function fails(
  reason: string,
  extra: NodeJS.ProcessEnv = {},
  input = args,
) {
  const result = await launch(extra, input);
  strictEqual(result.code, 1);
  strictEqual(result.stdout, `reviewed-by: codex failed\nreason: ${reason}\n`);
}
describe("reviewer runner", () => {
  it("rejects a non-git root before starting codex", async () => {
    const marker = join(dir, "not-launched");
    const input = await freshArgs();
    let checkedRoot = "";
    const result = await runReviewer(
      input,
      { ...env, RECORD: marker },
      {
        isGitWorkTree: async (root) => {
          checkedRoot = root;
          return false;
        },
      },
    );
    strictEqual(checkedRoot, input[6]);
    strictEqual(
      result.stdout,
      "reviewed-by: codex failed\nreason: bad-arguments: root-not-git; rerun the reviewer with a Claude model\n",
    );
    strictEqual(result.code, 1);
    await rejects(stat(marker), { code: "ENOENT" });
  });
  it("starts codex when the root is a work tree", async () => {
    const marker = join(dir, "launched");
    const result = await runReviewer(
      await freshArgs(),
      { ...env, RECORD: marker },
      { isGitWorkTree: async () => true },
    );
    strictEqual(result.code, 0);
    ok((await readFile(marker, "utf8")).includes("exec"));
  });
  it("returns only the answer and passes exact argv", async () => {
    const result = await launch();
    strictEqual(result.code, 0);
    strictEqual(
      result.stdout,
      `reviewed-by: codex\nreviewer: logic-validator\nanswer: ${dirname(result.brief)}/answer.md\nverdict: pass\n`,
    );
    const argv: string[] = JSON.parse(await readFile(env.RECORD ?? "", "utf8"));
    deepStrictEqual(argv.slice(0, 10), [
      "exec",
      "-m",
      "gpt-6-luna",
      "-c",
      "model_reasoning_effort=max",
      "--sandbox",
      "read-only",
      "-C",
      dir,
      "-o",
    ]);
    strictEqual(argv.length, 12);
    const prompt = argv[11] ?? "";
    ok(prompt.includes("You are a Logic Validation Specialist"));
    ok(prompt.includes(result.brief));
    ok(!prompt.includes("executor:"));
    ok(!prompt.includes("reviewed-by: unknown failed"));
    ok(!prompt.includes("reviewer-run.ts"));
    ok(!prompt.includes("name: logic-validator"));
  });
  it("omits the direct launch instructions while preserving the reviewer role", async () => {
    const input = [...args];
    input[4] = "scope-justification-reviewer";
    const result = await launch({}, input);
    strictEqual(result.code, 0);
    const argv: string[] = JSON.parse(await readFile(env.RECORD ?? "", "utf8"));
    const prompt = argv[11] ?? "";
    const definition = await readFile(
      new URL(
        "../../../agents/scope-justification-reviewer.md",
        import.meta.url,
      ),
      "utf8",
    );
    const role = definition.split("\n\n").at(2)?.trim();
    ok(role && prompt.includes(role));
    ok(!prompt.includes("executor:"));
    ok(!prompt.includes("reviewer-codex-run.ts"));
    ok(!prompt.includes("name: scope-justification-reviewer"));
  });
  it("consumes a valid answer once and rejects reuse", async () => {
    const input = await freshArgs();
    const brief = input[5]!;
    strictEqual((await launch({}, input, true)).code, 0);
    const results = await Promise.all([
      readReviewerAnswer([brief, "logic-validator"]),
      readReviewerAnswer([brief, "logic-validator"]),
    ]);
    deepStrictEqual(results.map(({ code }) => code).sort(), [0, 1]);
    deepStrictEqual(
      results.find(({ code }) => code === 0),
      {
        code: 0,
        stdout: "Findings\nverdict: pass",
      },
    );
    strictEqual(
      (await launch({}, input, true)).stdout,
      "reviewed-by: codex failed\nreason: bad-arguments: brief-dir-used\n",
    );
    strictEqual(
      (await readReviewerAnswer([brief, "logic-validator"])).stdout,
      "answer-invalid: missing\n",
    );
  });
  it("invalidates an unread answer without starting Codex again", async () => {
    const input = await freshArgs();
    const brief = input[5]!;
    strictEqual((await launch({}, input, true)).code, 0);
    const record = join(dirname(brief), "retry-argv");
    strictEqual(
      (await launch({ RECORD: record }, input, true)).stdout,
      "reviewed-by: codex failed\nreason: bad-arguments: brief-dir-used\n",
    );
    await rejects(readFile(record), { code: "ENOENT" });
    ok(
      (await readFile(join(dirname(brief), "answer.void.md"), "utf8")).includes(
        "Findings",
      ),
    );
    strictEqual(
      (await readReviewerAnswer([brief, "logic-validator"])).stdout,
      "answer-invalid: missing\n",
    );
  });
  it("starts at most one Codex process per request directory", async () => {
    const input = await freshArgs();
    const request = dirname(input[5]!);
    const records = [join(request, "one"), join(request, "two")];
    const results = await Promise.all(
      records.map((RECORD) => launch({ RECORD }, input, true)),
    );
    const started = await Promise.all(
      records.map((record) =>
        stat(record).catch((error: NodeJS.ErrnoException) => {
          strictEqual(error.code, "ENOENT");
          return null;
        }),
      ),
    );
    strictEqual(started.filter(Boolean).length, 1);
    ok(
      results.some(({ stdout }) =>
        stdout.includes("bad-arguments: brief-dir-used"),
      ),
    );
    strictEqual(
      (await readReviewerAnswer([input[5]!, "logic-validator"])).stdout,
      "answer-invalid: missing\n",
    );
  });
  it("rejects a changed brief with its original mtime", async () => {
    const result = await launch();
    const { atime, mtime } = await stat(result.brief);
    await writeFile(result.brief, "Changed.");
    await utimes(result.brief, atime, mtime);
    strictEqual(
      (await readReviewerAnswer([result.brief, "logic-validator"])).stdout,
      "answer-invalid: stale\n",
    );
  });
  it("reports a write failure without publishing an answer", async () => {
    const input = await freshArgs();
    const result = await runReviewer(input, env, {
      isGitWorkTree: async () => true,
      writeFile: async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      },
    });
    deepStrictEqual(result, {
      code: 1,
      stdout: "reviewed-by: codex failed\nreason: internal-error: EACCES\n",
    });
    await rejects(readFile(join(dirname(input[5]!), "answer.md")), {
      code: "ENOENT",
    });
  });
  describe("answer validation", { concurrency: 4 }, () => {
    for (const answer of [
      "verdict: pass  ",
      "Body\r\nverdict: pass\r\n",
      "verdict: needs-work",
      "verdict: blocker",
      "verdict: pass\nbody\nverdict: pass",
      "verdict: needs-work\nbody\nverdict: needs-work\nmore\nverdict: needs-work\n\nverdict: needs-work\n",
      "verdict: pass  \r\nbody\r\nverdict: pass\r\n",
    ])
      it(`accepts ${JSON.stringify(answer)}`, async () => {
        const result = await launch({ ANSWER: answer });
        strictEqual(result.code, 0);
        ok(!result.stdout.includes("\r"));
      });
    for (const [answer, reason] of [
      ["**verdict: pass**", "no-verdict"],
      ["- verdict: pass", "no-verdict"],
      ["verdict: blocker\nbody\nverdict: pass", "multiple-verdicts"],
      ["verdict: pass\nverdict: blocker", "multiple-verdicts"],
      ["body", "no-verdict"],
      ["verdict: maybe", "no-verdict"],
      ["verdict: pass\nbody", "no-verdict"],
      ["verdict: pass\nverdict: pass\nbody", "no-verdict"],
      ["verdict: pass\nbody\nverdict: pass (minor)", "multiple-verdicts"],
      ["", "empty-answer"],
    ])
      it(`rejects ${JSON.stringify(answer)}`, async () => {
        await fails(reason ?? "", { ANSWER: answer });
      });
  });
  it("handles missing output", async () => {
    await fails("empty-answer", { MODE: "missing" });
  });
  it("handles nonzero exit", async () => {
    await fails("exit 2", { EXIT: "2" });
  });
  it("isolates noisy logs", async () => {
    const result = await launch({ MODE: "noise" });
    strictEqual(result.code, 0);
    strictEqual(
      result.stdout,
      `reviewed-by: codex\nreviewer: logic-validator\nanswer: ${dirname(result.brief)}/answer.md\nverdict: pass\n`,
    );
    ok(result.stderr.length > 300000);
  });
  for (const mode of ["sleep", "ignore", "grandchild"])
    it(`kills process group: ${mode}`, async () => {
      // The injected 400 ms timeout is what stops the fake; `reason: timeout`
      // proves it fired, so no wall-clock bound is asserted here (unit tests
      // stay free of elapsed-time checks).
      await fails("timeout", {
        MODE: mode,
        REVIEWER_CODEX_TIMEOUT_MS: "400",
        REVIEWER_CODEX_KILL_GRACE_MS: "100",
      });
      const pids = (await readFile(env.PIDS ?? "", "utf8"))
        .split("\n")
        .map(Number);
      // The runner returns right after sending SIGKILL, so a single look can
      // still see a dying process as running. Orphaned zombies may await the
      // container's init; they cannot execute anymore.
      const deadline = Date.now() + 2000;
      for (const pid of pids) {
        for (;;) {
          const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(
            (error: NodeJS.ErrnoException) => {
              // ESRCH: the process was reaped between open and read.
              ok(error.code === "ENOENT" || error.code === "ESRCH", error);
              return null;
            },
          );
          const state = stat?.split(" ")[2];
          if (state === undefined || state === "Z") break;
          if (Date.now() > deadline) strictEqual(state, "Z");
          await sleep(10);
        }
      }
    });
  describe("invalid arguments", { concurrency: 4 }, () => {
    before(async () => {
      await rm(env.RECORD ?? "", { force: true });
    });
    after(async () => {
      for (const path of [env.RECORD ?? "", join(dir, "x")]) {
        await readFile(path).then(
          () => {
            throw new Error(`unexpected file: ${path}`);
          },
          (error: NodeJS.ErrnoException) => strictEqual(error.code, "ENOENT"),
        );
      }
    });
    for (const value of ["abc", "0", "-1", "3600001"])
      it(`rejects timeout ${value}`, async () => {
        await fails("bad-arguments: timeout", {
          REVIEWER_CODEX_TIMEOUT_MS: value,
        });
      });
    it("rejects negative grace", async () => {
      await fails("bad-arguments: grace", {
        REVIEWER_CODEX_KILL_GRACE_MS: "-1",
      });
    });
    const cases: [number, string, () => string[]][] = [
      [
        5,
        "brief",
        () => [
          "/tmp/a b.md",
          "/tmp/$(touch x).md",
          '/tmp/a"b.md',
          "relative",
          "/tmp/../etc/passwd",
          join(dir, "absent"),
          dir,
        ],
      ],
      [
        6,
        "root",
        () => [join(dir, "absent"), args[5] ?? "", "/tmp/../etc", "/tmp/a b"],
      ],
      [4, "reviewer", () => ["../logic-validator", "absent"]],
    ];
    for (const [index, label, values] of cases) {
      const count = label === "brief" ? 7 : label === "root" ? 4 : 2;
      for (let n = 0; n < count; n++)
        it(`rejects ${label} case ${n + 1}`, async () => {
          const input = [...args];
          input[index] = values()[n] ?? "";
          await fails(`bad-arguments: ${label}`, {}, input);
        });
    }
    const GOOD = ["logic-validator", "/tmp/a", "/tmp"];
    // Argument checks return before any I/O, so call runReviewer directly;
    // launching bun per case would push this file further past its time cap.
    const rejects = async (reason: string, input: string[]) => {
      deepStrictEqual(await runReviewer(input, env), {
        stdout: `reviewed-by: codex failed\nreason: ${reason}\n`,
        code: 1,
      });
    };
    it("rejects shape: old three-argument form (launched)", async () => {
      await fails("bad-arguments: shape", {}, GOOD);
    });
    const shapeCases: [string, string[]][] = [
      [
        "swapped order",
        ["-c", "model_reasoning_effort=max", "-m", "gpt-6-luna", ...GOOD],
      ],
      [
        "sandbox override",
        ["-m", "gpt-6-luna", "-c", "sandbox_mode=danger-full-access", ...GOOD],
      ],
      [
        "eight arguments",
        ["-m", "gpt-6-luna", "-c", "model_reasoning_effort=max", ...GOOD, "x"],
      ],
    ];
    for (const [label, input] of shapeCases)
      it(`rejects shape: ${label}`, async () => {
        await rejects("bad-arguments: shape", input);
      });
    for (const model of ["GPT-6-luna", "gpt-6-luna;rm", ""])
      it(`rejects model ${JSON.stringify(model)}`, async () => {
        const input = [...args];
        input[1] = model;
        await rejects("bad-arguments: model", input);
      });
    for (const effort of ["ultra", '"max"', "", "unknown"])
      it(`rejects effort ${JSON.stringify(effort)}`, async () => {
        const input = [...args];
        input[3] = `model_reasoning_effort=${effort}`;
        await rejects("bad-arguments: effort", input);
      });
    it("rejects agents directory", async () => {
      await fails("bad-arguments: agents-dir", {
        REVIEWER_CODEX_AGENTS_DIR: "/tmp/a b",
      });
    });
  });
  it("accepts maximum timeout", async () => {
    strictEqual(
      (await launch({ REVIEWER_CODEX_TIMEOUT_MS: "3600000" })).code,
      0,
    );
  });
  it("handles temp directory failure", async () => {
    await fails("internal-error: ENOENT", { TMPDIR: join(dir, "absent") });
  });
  it("handles read failure", async () => {
    await fails("internal-error: EISDIR", { MODE: "directory" });
  });
  it("handles spawn failure", async () => {
    await fails("spawn-error: ENOENT", {
      REVIEWER_CODEX_BIN: join(dir, "absent"),
    });
  });
  it("preserves success when filesystem cleanup fails", async () => {
    const result = await launch({ MODE: "cleanup" });
    const argv: string[] = JSON.parse(await readFile(env.RECORD ?? "", "utf8"));
    const output = argv[10] ?? "";
    const directory = output.slice(0, output.lastIndexOf("/"));
    try {
      strictEqual(result.code, 0);
      ok(result.stdout.startsWith("reviewed-by: codex\nreviewer:"));
      ok(result.stderr.includes("cleanup failed:"));
    } finally {
      await chmod(directory, 0o700);
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("preserves success and failure on cleanup errors", async () => {
    for (const answer of ["verdict: pass", "invalid"]) {
      let stderr = "";
      let temporary = "";
      const result = await runReviewer(
        await freshArgs(),
        { ...env, ANSWER: answer },
        {
          isGitWorkTree: async () => true,
          rm: async (path) => {
            temporary = String(path);
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          },
          stderr: (text) => {
            stderr += text;
          },
        },
      );
      strictEqual(result.code, answer === "invalid" ? 1 : 0);
      ok(stderr.includes("cleanup failed: EACCES\n"));
      await rm(temporary, { recursive: true, force: true });
    }
  });
  it("handles unexpected dependency exceptions", async () => {
    const result = await runReviewer(args, env, {
      isGitWorkTree: async () => true,
      mkdtemp: async () => {
        throw new TypeError("failure");
      },
    });
    ok(result.stdout.includes("internal-error: TypeError"));
  });
  it("validates without side effects", () =>
    strictEqual(validateAnswer("verdict: pass"), null));
});

describe("reviewer runner delegation", () => {
  async function recorded(extra: NodeJS.ProcessEnv = {}) {
    const log = join(dir, `delegation-${launchId}`);
    const result = await launch({
      CLAUDE_CODE_SESSION_ID: "sess-1",
      DELEGATION_LOG: log,
      ...extra,
    });
    let calls: { args: string[]; stdin: string }[] = [];
    try {
      calls = (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return { ...result, calls };
  }
  it("opens once with reviewer JSON and closes answer before the final verdict", async () => {
    const result = await recorded();
    strictEqual(result.code, 0);
    deepStrictEqual(result.calls[0]?.args, ["open"]);
    deepStrictEqual(JSON.parse(result.calls[0]!.stdin), {
      v: 1,
      source: "runner",
      runner: "reviewer-codex-run",
      reviewer: "logic-validator",
      model: "gpt-6-luna",
      effort: "max",
      sessionId: "sess-1",
    });
    deepStrictEqual(result.calls[1]?.args.slice(0, 4), [
      "close",
      "d-0123456789ab",
      "--reason",
      "answer",
    ]);
    ok(Number(result.calls[1]?.args[5]) >= 0);
    deepStrictEqual(result.stdout.trimEnd().split("\n").slice(-2), [
      "delegation: d-0123456789ab",
      "verdict: pass",
    ]);
    strictEqual(result.calls.length, 2);
  });
  for (const [extra, reason] of [
    [{ EXIT: "3" }, "error"],
    [{ EXIT: "130" }, "error"],
    [{ MODE: "signal" }, "aborted"],
    [
      {
        MODE: "ignore",
        REVIEWER_CODEX_TIMEOUT_MS: "50",
        REVIEWER_CODEX_KILL_GRACE_MS: "10",
      },
      "aborted",
    ],
    [{ MODE: "missing" }, "error"],
    [{ ANSWER: "invalid" }, "error"],
    [{ REVIEWER_CODEX_BIN: "/no-such-codex" }, "error"],
    [{ MODE: "directory" }, "error"],
  ] as const) {
    it(`closes ${JSON.stringify(extra)} as ${reason} with id before reason`, async () => {
      const result = await recorded(extra);
      strictEqual(result.code, 1);
      ok(result.stdout.startsWith("reviewed-by: codex failed\n"));
      ok(result.stdout.includes("\ndelegation: d-0123456789ab\nreason:"));
      deepStrictEqual(result.calls[1]?.args.slice(0, 4), [
        "close",
        "d-0123456789ab",
        "--reason",
        reason,
      ]);
    });
  }
  for (const mode of ["fail", "invalid", "hang"]) {
    it(`continues review when open ${mode}`, async () => {
      const result = await recorded({ DELEGATION_MODE: mode });
      strictEqual(result.code, 0);
      ok(!result.stdout.includes("delegation:"));
      ok(result.stderr.includes("delegation: open failed ("));
      strictEqual(
        result.stderr
          .split("\n")
          .filter((line) => line.startsWith("delegation:")).length,
        1,
      );
      strictEqual(result.calls.length, 1);
    });
  }
  it("continues review when delegation is missing", async () => {
    const result = await recorded({
      REVIEWER_DELEGATION_BIN: "/no-such-delegation",
    });
    strictEqual(result.code, 0);
    ok(result.stderr.includes("delegation: open failed ("));
    ok(!result.stdout.includes("delegation:"));
  });
  it("does not open without session ids and warns once", async () => {
    const result = await recorded({
      CLAUDE_CODE_SESSION_ID: undefined,
      CODEX_THREAD_ID: undefined,
    });
    strictEqual(result.code, 0);
    strictEqual(result.stderr, "delegation: no session id\n");
    strictEqual(result.calls.length, 0);
    ok(!result.stdout.includes("delegation:"));
  });
  it("uses CODEX_THREAD_ID as the session fallback", async () => {
    const result = await recorded({
      CLAUDE_CODE_SESSION_ID: undefined,
      CODEX_THREAD_ID: "thread-1",
    });
    strictEqual(JSON.parse(result.calls[0]!.stdin).sessionId, "thread-1");
  });
  it("close failure leaves stdout and exit code intact", async () => {
    const result = await recorded({ DELEGATION_MODE: "close-fail" });
    strictEqual(result.code, 0);
    ok(result.stdout.endsWith("delegation: d-0123456789ab\nverdict: pass\n"));
    ok(result.stderr.includes("delegation: close failed ("));
  });
  it("parallel runners in one session each close their own id", async () => {
    const results = await Promise.all(
      ["d-0123456789ab", "d-0123456789ac"].map((id) =>
        recorded({ DELEGATION_ID: id, DELEGATION_LOG: join(dir, id) }),
      ),
    );
    for (let i = 0; i < results.length; i++) {
      const id = ["d-0123456789ab", "d-0123456789ac"][i];
      strictEqual(results[i]!.code, 0);
      const calls = (await readFile(join(dir, id!), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      strictEqual(calls.length, 2);
      strictEqual(calls[1].args[1], id);
    }
  });
  it("bad arguments never open a delegation", async () => {
    const log = join(dir, "bad-arguments-delegation");
    const result = await launch(
      { CLAUDE_CODE_SESSION_ID: "sess-1", DELEGATION_LOG: log },
      [],
    );
    strictEqual(result.code, 1);
    await rejects(stat(log), { code: "ENOENT" });
  });
});
