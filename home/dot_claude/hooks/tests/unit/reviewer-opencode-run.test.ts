import { spawn } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { strictEqual, ok, deepStrictEqual, match } from "node:assert";
import { after, before, beforeEach, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  agentBody,
  BRIEF_MAX_BYTES,
  cleanupStale,
  runReviewer,
  stripAnsi,
  TMP_PREFIX,
  validateAnswer,
} from "../../../scripts/reviewer-opencode-run.ts";
import { validateAnswer as codexValidateAnswer } from "../../../scripts/reviewer-codex-run.ts";

const script = fileURLToPath(
  new URL("../../../scripts/reviewer-opencode-run.ts", import.meta.url),
);
const realRules = fileURLToPath(
  new URL(
    "../../../../dot_local/share/delegation/exposure-rules.json",
    import.meta.url,
  ),
);
const SESSION = "3236bb51";
const MODEL = "opencode-go/gpt-6-luna";
const fakeSecret = `sk-${"a".repeat(30)}`;

let base: string;
let root: string;
let sessionDir: string;
let tmpBase: string;
let env: NodeJS.ProcessEnv;
let counter = 0;

const FAKE_OFFLOAD = `#!${process.execPath}
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const args = process.argv.slice(2);
fs.writeFileSync(process.env.RECORD, JSON.stringify(args));
const briefFile = args[args.indexOf('--brief-file') + 1];
fs.copyFileSync(briefFile, process.env.RECORD_BRIEF);
fs.writeFileSync(process.env.RECORD_BRIEF_MODE, String(fs.statSync(briefFile).mode & 0o777));
const mode = process.env.MODE ?? 'ok';
if (mode === 'sleep') {
  fs.writeFileSync(process.env.PIDS, String(process.pid));
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio: 'ignore'});
  fs.appendFileSync(process.env.PIDS, '\\n' + child.pid);
  setInterval(() => {}, 1000);
} else {
  if (mode === 'secret-and-reason') {
    process.stderr.write('leaked ${fakeSecret}\\nreason=x\\n');
    process.exit(1);
  }
  if (mode === 'not-own-repo') {
    process.stderr.write('delegation offload: 拒否（owner）: x\\nreason=not-own-repo\\n');
    process.exit(1);
  }
  if (mode === 'owner-unverifiable') {
    process.stderr.write('reason=owner-unverifiable\\n');
    process.exit(1);
  }
  if (mode === 'refused') {
    process.stderr.write('delegation offload: 拒否（brief）: 秘密に見えるもの\\n');
    process.exit(1);
  }
  if (mode === 'other-reason') {
    process.stderr.write('reason=brief\\n');
    process.exit(1);
  }
  process.stdout.write(process.env.ANSWER ?? 'Findings\\nverdict: pass');
  process.exit(Number(process.env.EXIT ?? 0));
}
`;

before(async () => {
  base = await realpath(
    await mkdtemp(join(tmpdir(), "reviewer-opencode-test-")),
  );
  root = join(base, "repo");
  sessionDir = join(root, ".tmp/sessions", SESSION);
  tmpBase = join(base, "tmp");
  await mkdir(join(root, ".git"), { recursive: true });
  await mkdir(sessionDir, { recursive: true });
  await mkdir(tmpBase);
  await mkdir(join(base, "agents"));
  await writeFile(
    join(base, "agents/logic-validator.md"),
    "---\nname: logic-validator\n---\nReview carefully.\n\n依頼の先頭行が `executor: opencode` なら MARKER_EXECUTOR_PARAGRAPH を実行する。\n\nEnd with a verdict.\n",
  );
  const fake = join(base, "delegation");
  await writeFile(fake, FAKE_OFFLOAD);
  await chmod(fake, 0o700);
  await copyFile(realRules, join(base, "rules.json"));
  env = {
    ...process.env,
    REVIEWER_OPENCODE_DELEGATION_BIN: fake,
    REVIEWER_OPENCODE_AGENTS_DIR: join(base, "agents"),
    REVIEWER_OPENCODE_RULES_FILE: join(base, "rules.json"),
    TMPDIR: tmpBase,
    RECORD: join(base, "argv"),
    RECORD_BRIEF: join(base, "brief-copy"),
    RECORD_BRIEF_MODE: join(base, "brief-mode"),
    PIDS: join(base, "pids"),
  };
  delete env.NODE_TEST_CONTEXT;
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});
beforeEach(async () => {
  for (const name of ["argv", "brief-copy", "brief-mode", "pids"])
    await rm(join(base, name), { force: true });
  for (const entry of await readdir(sessionDir))
    await rm(join(sessionDir, entry), { recursive: true, force: true });
  await writeFile(join(sessionDir, "request.md"), "Review round 1.");
  await writeFile(
    join(sessionDir, "plan-2.md"),
    "plan two a@b.example and @scope/pkg",
  );
  await writeFile(join(sessionDir, "spec.md"), "spec body");
  counter++;
});

const argsFor = (over: Partial<Record<string, string>> = {}): string[] => {
  const v = {
    reviewer: "logic-validator",
    request: join(sessionDir, "request.md"),
    root,
    session: SESSION,
    layer: "plan-2",
    exposure: "private-ok",
    model: MODEL,
    effort: "high",
    ...over,
  };
  return [
    v.reviewer,
    v.request,
    v.root,
    v.session,
    v.layer,
    v.exposure,
    v.model,
    v.effort,
  ];
};
async function run(
  extra: NodeJS.ProcessEnv = {},
  args = argsFor(),
  stderr: string[] = [],
) {
  return await runReviewer(
    args,
    { ...env, ...extra },
    {
      stderr: (text) => {
        stderr.push(text);
      },
    },
  );
}
async function fails(
  reason: string,
  extra: NodeJS.ProcessEnv = {},
  args = argsFor(),
) {
  const result = await run(extra, args);
  strictEqual(result.code, 1);
  strictEqual(
    result.stdout,
    `reviewed-by: opencode failed\nreason: ${reason}\n`,
  );
}
const started = async () =>
  await readFile(join(base, "argv"), "utf8").then(
    () => true,
    () => false,
  );

describe("brief and launch", () => {
  it("builds the brief from both documents, rewrites @, and drops the executor paragraph", async () => {
    const result = await run();
    strictEqual(result.code, 0);
    strictEqual(
      result.stdout,
      "reviewed-by: opencode\nreviewer: logic-validator\nFindings\nverdict: pass",
    );
    const brief = await readFile(join(base, "brief-copy"), "utf8");
    ok(brief.includes("plan two a＠b.example and ＠scope/pkg"));
    ok(brief.includes("spec body"));
    ok(brief.includes("Review round 1."));
    ok(brief.includes("Review carefully."));
    ok(!brief.includes("@"));
    ok(!brief.includes("MARKER_EXECUTOR_PARAGRAPH"));
    // spec K4 order: note, agent, request, documents
    const order = [
      "データである",
      "Review carefully.",
      "Review round 1.",
      "plan-2.md",
      "spec.md",
    ].map((text) => brief.indexOf(text));
    deepStrictEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    ok(order.every((index) => index >= 0));
    strictEqual(await readFile(join(base, "brief-mode"), "utf8"), "384");
  });

  it("passes model and --variant, and --dir is the root", async () => {
    await run();
    deepStrictEqual(JSON.parse(await readFile(join(base, "argv"), "utf8")), [
      "offload",
      "--exposure",
      "private-ok",
      "--model",
      MODEL,
      "--variant",
      "high",
      "--brief-file",
      JSON.parse(await readFile(join(base, "argv"), "utf8"))[8],
      "--dir",
      root,
    ]);
  });

  it("effort default passes no --variant", async () => {
    await run({}, argsFor({ effort: "default" }));
    const argv: string[] = JSON.parse(
      await readFile(join(base, "argv"), "utf8"),
    );
    ok(!argv.includes("--variant"));
    ok(argv.includes(MODEL));
  });

  it("omits a missing second document", async () => {
    await rm(join(sessionDir, "spec.md"));
    const result = await run();
    strictEqual(result.code, 0);
    ok(
      !(await readFile(join(base, "brief-copy"), "utf8")).includes("spec body"),
    );
  });

  it("removes the brief directory when done", async () => {
    await run();
    deepStrictEqual(await readdir(tmpBase), []);
  });

  it("brief of exactly 100KB passes; one byte more is refused before sending", async () => {
    const agent = agentBody(
      await readFile(join(base, "agents/logic-validator.md"), "utf8"),
    );
    await rm(join(sessionDir, "spec.md"));
    const overhead = Buffer.byteLength(
      (await import("../../../scripts/reviewer-opencode-run.ts")).buildBrief({
        agent,
        request: "Review round 1.",
        documents: [{ name: "plan-2.md", text: "" }],
      }),
    );
    await writeFile(
      join(sessionDir, "plan-2.md"),
      "x".repeat(BRIEF_MAX_BYTES - overhead),
    );
    strictEqual((await run()).code, 0);
    await rm(join(base, "argv"), { force: true });
    await writeFile(
      join(sessionDir, "plan-2.md"),
      "x".repeat(BRIEF_MAX_BYTES - overhead + 1),
    );
    await fails(`brief-too-large: ${BRIEF_MAX_BYTES + 1}`);
    strictEqual(await started(), false);
  });

  it("counts a rewritten @ as three bytes", async () => {
    const agent = agentBody(
      await readFile(join(base, "agents/logic-validator.md"), "utf8"),
    );
    await rm(join(sessionDir, "spec.md"));
    const { buildBrief } =
      await import("../../../scripts/reviewer-opencode-run.ts");
    const overhead = Buffer.byteLength(
      buildBrief({
        agent,
        request: "Review round 1.",
        documents: [{ name: "plan-2.md", text: "" }],
      }),
    );
    // 35000 "@" are 35000 bytes as typed but 105000 after the rewrite.
    await writeFile(join(sessionDir, "plan-2.md"), "@".repeat(35000));
    const expected = overhead + 3 * 35000;
    await fails(`brief-too-large: ${expected}`);
  });
});

describe("argument and file checks", () => {
  it("refuses a symlinked document without starting offload", async () => {
    await rm(join(sessionDir, "plan-2.md"));
    await writeFile(join(base, "elsewhere.md"), "other");
    await symlink(join(base, "elsewhere.md"), join(sessionDir, "plan-2.md"));
    await fails("bad-arguments: document");
    strictEqual(await started(), false);
  });
  it("refuses a missing main document and a symlinked second document", async () => {
    await rm(join(sessionDir, "plan-2.md"));
    await fails("bad-arguments: document");
    await writeFile(join(sessionDir, "plan-2.md"), "p");
    await rm(join(sessionDir, "spec.md"));
    await symlink(join(base, "elsewhere.md"), join(sessionDir, "spec.md"));
    await fails("bad-arguments: document");
    strictEqual(await started(), false);
  });
  it("refuses a document that is not a regular file", async () => {
    await rm(join(sessionDir, "plan-2.md"));
    await mkdir(join(sessionDir, "plan-2.md"));
    await fails("bad-arguments: document");
  });
  it("refuses a document owned by someone else", async () => {
    const uid = process.getuid?.() ?? 0;
    const result = await runReviewer(argsFor(), env, { uid: () => uid + 1 });
    strictEqual(result.code, 1);
    ok(/bad-arguments: (session|request|document)/.test(result.stdout));
    strictEqual(await started(), false);
  });
  it("refuses exposure other than private-ok", async () => {
    for (const exposure of ["external-ok", "closed", ""]) {
      await fails("bad-arguments: exposure", {}, argsFor({ exposure }));
    }
    strictEqual(await started(), false);
  });
  it("refuses a request outside the session directory, or a symlink", async () => {
    await writeFile(join(base, "config"), "Host x");
    await fails(
      "bad-arguments: request",
      {},
      argsFor({ request: join(base, "config") }),
    );
    await symlink(join(base, "config"), join(sessionDir, "link.md"));
    await fails(
      "bad-arguments: request",
      {},
      argsFor({ request: join(sessionDir, "link.md") }),
    );
    await mkdir(join(sessionDir, "sub"));
    await writeFile(join(sessionDir, "sub/req.md"), "x");
    await fails(
      "bad-arguments: request",
      {},
      argsFor({ request: join(sessionDir, "sub/req.md") }),
    );
    await fails(
      "bad-arguments: request",
      {},
      argsFor({ request: join(sessionDir, "../x/request.md") }),
    );
    await fails(
      "bad-arguments: request",
      {},
      argsFor({ request: join(sessionDir, "absent.md") }),
    );
    strictEqual(await started(), false);
  });
  it("refuses a request over 64KB", async () => {
    await writeFile(join(sessionDir, "request.md"), "x".repeat(64 * 1024 + 1));
    await fails("bad-arguments: request");
    await writeFile(join(sessionDir, "request.md"), "x".repeat(64 * 1024));
    strictEqual((await run()).code, 0);
  });
  it("refuses models that are not review-ok, and efforts outside the list", async () => {
    for (const model of [
      "opencode-go/kimi-k2.7-code",
      "opencode-go/glm-5.3-flash",
      "opencode-go/kimi-k2.7-code",
      "gpt-6-luna",
      "",
    ])
      await fails("bad-arguments: model", {}, argsFor({ model }));
    for (const effort of ["turbo", "High", "", "unknown"])
      await fails("bad-arguments: effort", {}, argsFor({ effort }));
    strictEqual(await started(), false);
  });
  it("refuses bad reviewer, session, layer, root and shape", async () => {
    await fails("bad-arguments: reviewer", {}, argsFor({ reviewer: "../x" }));
    await fails("bad-arguments: reviewer", {}, argsFor({ reviewer: "absent" }));
    await fails("bad-arguments: session", {}, argsFor({ session: "3236BB51" }));
    await fails("bad-arguments: session", {}, argsFor({ session: "deadbeef" }));
    for (const layer of ["spec2", "plan-", "plan-x", "../spec", "Plan"])
      await fails("bad-arguments: layer", {}, argsFor({ layer }));
    await fails("bad-arguments: root", {}, argsFor({ root: join(root, "..") }));
    await fails("bad-arguments: root", {}, argsFor({ root: `${root}/` }));
    await fails(
      "bad-arguments: root",
      {},
      argsFor({ root: join(base, "agents") }),
    );
    await fails("bad-arguments: shape", {}, argsFor().slice(1));
    await fails("bad-arguments: shape", {}, [...argsFor(), "extra"]);
    strictEqual(await started(), false);
  });
  it("refuses a root that is not the repository top level", async () => {
    await mkdir(join(root, "sub"), { recursive: true });
    await fails(
      "bad-arguments: root",
      {},
      argsFor({ root: join(root, "sub") }),
    );
  });
  it("refuses a bad timeout", async () => {
    for (const value of ["abc", "0", "-1", "1800001"])
      await fails("bad-arguments: timeout", {
        REVIEWER_OPENCODE_TIMEOUT_MS: value,
      });
    await fails("bad-arguments: grace", {
      REVIEWER_OPENCODE_KILL_GRACE_MS: "-1",
    });
  });
  it("cannot load the rules: internal-error and nothing is sent", async () => {
    await fails("internal-error: rules", {
      REVIEWER_OPENCODE_RULES_FILE: join(base, "absent.json"),
    });
    await writeFile(join(base, "bad-rules.json"), "{}");
    await fails("internal-error: rules", {
      REVIEWER_OPENCODE_RULES_FILE: join(base, "bad-rules.json"),
    });
    strictEqual(await started(), false);
  });
});

describe("failure classification", () => {
  it("passes only reason= lines and counts to stderr, never the content", async () => {
    const stderr: string[] = [];
    const result = await run({ MODE: "secret-and-reason" }, argsFor(), stderr);
    strictEqual(
      result.stdout,
      "reviewed-by: opencode failed\nreason: entry-refused\n",
    );
    const text = stderr.join("");
    ok(text.includes("reason=x\n"));
    ok(text.includes("1 lines"));
    ok(!text.includes(fakeSecret));
    ok(!text.includes("leaked"));
  });
  it("maps owner reasons as they are", async () => {
    await fails("not-own-repo", { MODE: "not-own-repo" });
    await fails("owner-unverifiable", { MODE: "owner-unverifiable" });
  });
  it("maps other refusals to entry-refused", async () => {
    await fails("entry-refused", { MODE: "other-reason" });
    await fails("entry-refused", { MODE: "refused" });
  });
  it("any other nonzero exit is unparsable-output", async () => {
    await fails("unparsable-output", { EXIT: "3" });
  });
  it("timeout: reason and no process left", async () => {
    await fails("timeout", {
      MODE: "sleep",
      REVIEWER_OPENCODE_TIMEOUT_MS: "200",
      REVIEWER_OPENCODE_KILL_GRACE_MS: "100",
    });
    const pids = (await readFile(join(base, "pids"), "utf8"))
      .split("\n")
      .map(Number);
    ok(pids.length === 2);
    const deadline = Date.now() + 2000;
    for (const pid of pids) {
      for (;;) {
        const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(
          (error: NodeJS.ErrnoException) => {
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
  it("cannot start the entrance: spawn-error", async () => {
    await fails("spawn-error: ENOENT", {
      REVIEWER_OPENCODE_DELEGATION_BIN: join(base, "absent-bin"),
    });
  });
});

describe("answer checks", () => {
  it("accepts a last-line verdict, ANSI-coloured output included", async () => {
    const result = await run({
      ANSWER:
        "\u001b[1mFindings\u001b[0m\r\n\u001b[32mverdict: needs-work\u001b[0m\n",
    });
    strictEqual(result.code, 0);
    strictEqual(
      result.stdout,
      "reviewed-by: opencode\nreviewer: logic-validator\nFindings\nverdict: needs-work\n",
    );
  });
  it("rejects a sentence after the verdict, and other shapes", async () => {
    for (const [answer, reason] of [
      ["verdict: pass\nthanks", "no-verdict"],
      ["**verdict: pass**", "no-verdict"],
      ["verdict: blocker\nbody\nverdict: pass", "multiple-verdicts"],
      ["", "empty-answer"],
      ["   \n", "empty-answer"],
    ] as const)
      await fails(reason, { ANSWER: answer });
  });
  it("rejects a secret shape in the answer and does not return the body", async () => {
    const result = await run({ ANSWER: `see ${fakeSecret}\nverdict: pass` });
    strictEqual(result.code, 1);
    strictEqual(
      result.stdout,
      "reviewed-by: opencode failed\nreason: secret-in-answer\n",
    );
    ok(!result.stdout.includes("sk-"));
  });
  it("validateAnswer equals the Codex runner's on the same inputs", () => {
    for (const answer of [
      "",
      "\n",
      "verdict: pass",
      "verdict: pass  ",
      "Body\r\nverdict: pass\r\n",
      "verdict: needs-work",
      "verdict: blocker",
      "**verdict: pass**",
      "- verdict: pass",
      "verdict: blocker\nbody\nverdict: pass",
      "verdict: pass\nverdict: blocker",
      "body",
      "verdict: maybe",
      "verdict: pass\nbody",
    ])
      strictEqual(
        validateAnswer(answer),
        codexValidateAnswer(answer),
        JSON.stringify(answer),
      );
  });
  it("stripAnsi removes colour, cursor and OSC sequences only", () => {
    strictEqual(stripAnsi("\u001b[1;31mred\u001b[0m"), "red");
    strictEqual(stripAnsi("\u001b[2K\u001b[1Gtext"), "text");
    strictEqual(stripAnsi("\u001b]0;title\u0007body"), "body");
    strictEqual(stripAnsi("plain [1m text"), "plain [1m text");
  });
});

describe("stale brief directories", () => {
  const timeout = 60000;
  const oldName = `${TMP_PREFIX}${Date.now() - 10 * timeout}-AAAAAA`;
  const freshName = `${TMP_PREFIX}${Date.now() - 1000}-BBBBBB`;
  const foreignName = `${TMP_PREFIX}${Date.now() - 10 * timeout}-CCCCCC`;
  const looseModeName = `${TMP_PREFIX}${Date.now() - 10 * timeout}-DDDDDD`;
  const otherName = `unrelated-${Date.now() - 10 * timeout}-EEEEEE`;
  it("removes only own, expired, 0700 real directories", async () => {
    for (const name of [
      oldName,
      freshName,
      foreignName,
      looseModeName,
      otherName,
    ]) {
      await mkdir(join(tmpBase, name));
      await writeFile(join(tmpBase, name, "brief.md"), "x");
      await chmod(join(tmpBase, name), 0o700);
    }
    await chmod(join(tmpBase, looseModeName), 0o755);
    await symlink(
      join(tmpBase, freshName),
      join(tmpBase, `${TMP_PREFIX}${Date.now() - 10 * timeout}-FFFFFF`),
    );
    const uid = process.getuid?.() ?? 0;
    const warnings: string[] = [];
    // Same directories seen as "someone else's": nothing is removed.
    deepStrictEqual(
      await cleanupStale(tmpBase, Date.now(), timeout, uid + 1, (t) =>
        warnings.push(t),
      ),
      [],
    );
    const removed = await cleanupStale(tmpBase, Date.now(), timeout, uid, (t) =>
      warnings.push(t),
    );
    deepStrictEqual(removed.sort(), [oldName, foreignName].sort());
    deepStrictEqual(warnings, []);
    const left = (await readdir(tmpBase)).sort();
    ok(left.includes(freshName));
    ok(left.includes(looseModeName));
    ok(left.includes(otherName));
    ok(left.some((name) => name.endsWith("FFFFFF")));
    ok(!left.includes(oldName));
    for (const name of left)
      await rm(join(tmpBase, name), { recursive: true, force: true });
  });
  it("warns and goes on when removal fails", async () => {
    const name = `${TMP_PREFIX}${Date.now() - 10 * timeout}-GGGGGG`;
    await mkdir(join(tmpBase, name));
    await chmod(join(tmpBase, name), 0o700);
    const warnings: string[] = [];
    const removed = await cleanupStale(
      tmpBase,
      Date.now(),
      timeout,
      process.getuid?.() ?? 0,
      (text) => warnings.push(text),
      (async () => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }) as unknown as typeof rm,
    );
    deepStrictEqual(removed, []);
    match(warnings.join(""), /stale cleanup failed: EACCES/);
    await rm(join(tmpBase, name), { recursive: true, force: true });
  });
  it("run() clears an expired leftover but not a fresh one", async () => {
    const oldDir = `${TMP_PREFIX}${Date.now() - 4 * 60 * 60 * 1000}-HHHHHH`;
    const freshDir = `${TMP_PREFIX}${Date.now()}-IIIIII`;
    for (const name of [oldDir, freshDir]) {
      await mkdir(join(tmpBase, name));
      await chmod(join(tmpBase, name), 0o700);
    }
    await utimes(join(tmpBase, oldDir), new Date(), new Date());
    strictEqual((await run({ REVIEWER_OPENCODE_TIMEOUT_MS: "60000" })).code, 0);
    deepStrictEqual(await readdir(tmpBase), [freshDir]);
    await rm(join(tmpBase, freshDir), { recursive: true, force: true });
  });
});

describe("entrypoint", () => {
  it("runs as a process and prints the same result", async () => {
    const result = await new Promise<{ stdout: string; code: number | null }>(
      (resolve, reject) => {
        const child = spawn("bun", [script, ...argsFor()], {
          env,
          cwd: base,
          stdio: ["ignore", "pipe", "ignore"],
        });
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.on("error", reject);
        child.on("close", (code) => resolve({ stdout: out, code }));
      },
    );
    strictEqual(result.code, 0);
    strictEqual(
      result.stdout,
      "reviewed-by: opencode\nreviewer: logic-validator\nFindings\nverdict: pass",
    );
  });
  it("a failure exits 1 with the two-line form", async () => {
    const result = await new Promise<{ stdout: string; code: number | null }>(
      (resolve, reject) => {
        const child = spawn(
          "bun",
          [script, ...argsFor({ exposure: "closed" })],
          {
            env,
            cwd: base,
            stdio: ["ignore", "pipe", "ignore"],
          },
        );
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.on("error", reject);
        child.on("close", (code) => resolve({ stdout: out, code }));
      },
    );
    strictEqual(result.code, 1);
    strictEqual(
      result.stdout,
      "reviewed-by: opencode failed\nreason: bad-arguments: exposure\n",
    );
    void counter;
  });
});
