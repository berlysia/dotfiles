import {
  buildModelPrompt,
  compareResults,
  createUnobservedReports,
  evaluateModelAnswers,
  runReplay,
  summarizeResults,
  validateResults,
  validateScenarios,
} from "../../../../../scripts/agent-evaluation.mjs";

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  endMarker,
  instructionTargets,
  principleBlock,
  recoveryPath,
  startMarker,
  synchronizeInstructions,
  templateInput,
} from "../../../../../scripts/agent-instructions.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../..");
const generator = join(root, "scripts/agent-instructions.mjs");
const sourcePath = "home/.chezmoitemplates/agent-principles.md";
const oldBlock = `${startMarker}\n\nOld principles.\n\n${endMarker}`;
const source = "# Shared principles\n\nAsk before dependent edits.\n";
const expectedBlock = `${startMarker}\n\n${source.trimEnd()}\n\n${endMarker}`;
const fixtures: string[] = [];

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-instructions-")));
  fixtures.push(dir);
  mkdirSync(join(dir, dirname(sourcePath)), { recursive: true });
  writeFileSync(join(dir, sourcePath), source);
  instructionTargets.forEach((path: string, index: number) => {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(
      join(dir, path),
      `Before ${index}.\n\n${oldBlock}\n\nAfter ${index}.\n`,
    );
    chmodSync(join(dir, path), index === 1 ? 0o640 : 0o644);
  });
  const contents = () =>
    instructionTargets.map((path: string) =>
      readFileSync(join(dir, path), "utf8"),
    );
  const modes = () =>
    instructionTargets.map(
      (path: string) => lstatSync(join(dir, path)).mode & 0o7777,
    );
  const execute = () => ({
    status: 0,
    stdout: readFileSync(join(dir, sourcePath), "utf8"),
    stderr: "",
  });
  return { dir, contents, modes, execute };
}

afterEach(() => {
  for (const dir of fixtures.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("generated instruction contracts", () => {
  it("contract XH-6: tracked blocks", () => {
    const text = readFileSync(join(root, sourcePath), "utf8");
    assert.ok(text.trim());
    assert.doesNotMatch(text, /\{\{|\}\}/);
    const expected = `${startMarker}\n\n${text.trimEnd()}\n\n${endMarker}`;
    for (const path of instructionTargets) {
      assert.equal(
        principleBlock(readFileSync(join(root, path), "utf8")).text,
        expected,
        path,
      );
    }
  });

  it("contract XH-6: preserve modes", () => {
    const f = fixture();
    const before = f.contents();
    const modes = f.modes();
    assert.throws(
      () => synchronizeInstructions({ root: f.dir, execute: f.execute }),
      /stale/,
    );
    assert.deepEqual(f.contents(), before);
    assert.deepEqual(
      synchronizeInstructions({ root: f.dir, write: true, execute: f.execute }),
      { changed: 3 },
    );
    assert.deepEqual(
      f.contents(),
      before.map((text: string) => text.replace(oldBlock, expectedBlock)),
    );
    assert.deepEqual(f.modes(), modes);
    assert.deepEqual(
      synchronizeInstructions({ root: f.dir, write: true, execute: f.execute }),
      { changed: 0 },
    );
    assert.deepEqual(
      synchronizeInstructions({ root: f.dir, execute: f.execute }),
      { changed: 0 },
    );
    assert.equal(existsSync(join(f.dir, recoveryPath)), false);
    writeFileSync(
      join(f.dir, instructionTargets[1]),
      f.contents()[1].replace("Ask before", "Edit before"),
    );
    assert.throws(
      () => synchronizeInstructions({ root: f.dir, execute: f.execute }),
      /stale/,
    );
  });

  it("contract XH-6: fixed template", () => {
    const f = fixture();
    let calls = 0;
    synchronizeInstructions({
      root: f.dir,
      write: true,
      execute(
        command: string,
        args: string[],
        options: { input: string; encoding: string },
      ) {
        calls++;
        assert.equal(command, "chezmoi");
        assert.deepEqual(args, [
          "execute-template",
          "--source",
          join(f.dir, "home"),
        ]);
        assert.deepEqual(options, { input: templateInput, encoding: "utf8" });
        return f.execute();
      },
    });
    assert.equal(calls, 1);
  });

  it("contract XH-6: render failures", () => {
    for (const result of [
      { error: new Error("missing CLI"), status: null, stdout: "", stderr: "" },
      { status: 1, stdout: source, stderr: "failed" },
      { status: 0, stdout: "", stderr: "" },
      { status: 0, stdout: "Old principles.\n", stderr: "" },
    ]) {
      const f = fixture();
      const before = f.contents();
      assert.throws(() =>
        synchronizeInstructions({
          root: f.dir,
          write: true,
          execute: () => result,
        }),
      );
      assert.deepEqual(f.contents(), before);
      assert.equal(existsSync(join(f.dir, recoveryPath)), false);
    }
  });

  it("contract XH-6: marker errors", () => {
    for (const invalid of [
      "Missing markers.\n",
      `${oldBlock}\n${startMarker}\n`,
      `${endMarker}\n\n${startMarker}\n`,
      `${startMarker}inline\n\n${endMarker}\n`,
      `${oldBlock}\n${endMarker}\n`,
    ]) {
      const f = fixture();
      writeFileSync(join(f.dir, instructionTargets[2]), invalid);
      const before = f.contents();
      assert.throws(
        () =>
          synchronizeInstructions({
            root: f.dir,
            write: true,
            execute: f.execute,
          }),
        /marker/i,
      );
      assert.deepEqual(f.contents(), before);
    }
  });

  it("contract XH-6: unsafe targets", () => {
    for (const invalid of [
      "",
      '{{ include "other.md" }}\n',
      `${source}${startMarker}\n`,
    ]) {
      const f = fixture();
      const before = f.contents();
      writeFileSync(join(f.dir, sourcePath), invalid);
      assert.throws(() =>
        synchronizeInstructions({
          root: f.dir,
          write: true,
          execute: f.execute,
        }),
      );
      assert.deepEqual(f.contents(), before);
    }
    for (const type of ["directory", "internal symlink", "external ancestor"]) {
      const f = fixture();
      const path = join(f.dir, instructionTargets[2]);
      const before = f.contents().slice(0, 2);
      rmSync(path);
      if (type === "directory") mkdirSync(path);
      else if (type === "internal symlink")
        symlinkSync(join(f.dir, instructionTargets[0]), path);
      else {
        const external = fixture();
        rmSync(dirname(path), { recursive: true });
        symlinkSync(
          join(external.dir, "home/dot_gemini/config"),
          dirname(path),
        );
      }
      assert.throws(() =>
        synchronizeInstructions({
          root: f.dir,
          write: true,
          execute: f.execute,
        }),
      );
      assert.deepEqual(
        instructionTargets
          .slice(0, 2)
          .map((target: string) => readFileSync(join(f.dir, target), "utf8")),
        before,
      );
    }
  });

  it("contract XH-6: restore originals", () => {
    const f = fixture();
    const before = f.contents();
    const modes = f.modes();
    let calls = 0;
    assert.throws(
      () =>
        synchronizeInstructions({
          root: f.dir,
          write: true,
          execute: f.execute,
          replace(from: string, to: string) {
            if (++calls === 2)
              throw new Error("injected second replacement failure");
            renameSync(from, to);
          },
        }),
      /injected second replacement failure.*originals restored/,
    );
    assert.deepEqual(f.contents(), before);
    assert.deepEqual(f.modes(), modes);
    assert.equal(existsSync(join(f.dir, recoveryPath)), false);
  });

  it("contract XH-6: retain backups", () => {
    const f = fixture();
    const before = f.contents();
    const modes = f.modes();
    let calls = 0;
    assert.throws(
      () =>
        synchronizeInstructions({
          root: f.dir,
          write: true,
          execute: f.execute,
          replace(from: string, to: string) {
            if (++calls > 1)
              throw new Error("injected replacement and recovery failure");
            renameSync(from, to);
          },
        }),
      /recovery retained/,
    );
    const recovery = join(f.dir, recoveryPath);
    assert.equal(lstatSync(recovery).mode & 0o777, 0o700);
    const manifest = JSON.parse(
      readFileSync(join(recovery, "manifest.json"), "utf8"),
    );
    assert.equal(
      lstatSync(join(recovery, "manifest.json")).mode & 0o777,
      0o600,
    );
    manifest.files.forEach(
      (file: { old: string; new: string; mode: number }, index: number) => {
        assert.equal(
          readFileSync(join(recovery, file.old), "utf8"),
          before[index],
        );
        assert.equal(
          lstatSync(join(recovery, file.old)).mode & 0o7777,
          modes[index],
        );
        assert.equal(file.mode, modes[index]);
        assert.equal(
          principleBlock(readFileSync(join(recovery, file.new), "utf8")).text,
          expectedBlock,
        );
      },
    );
    for (const write of [false, true]) {
      assert.throws(
        () =>
          synchronizeInstructions({ root: f.dir, write, execute: f.execute }),
        /Unfinished instruction update/,
      );
    }
  });

  it("contract XH-6: concurrent edits", () => {
    const f = fixture();
    let calls = 0;
    const edited = "Another editor's text.\n";
    assert.throws(
      () =>
        synchronizeInstructions({
          root: f.dir,
          write: true,
          execute: f.execute,
          replace(from: string, to: string) {
            if (++calls === 2) {
              writeFileSync(join(f.dir, instructionTargets[0]), edited);
              throw new Error("concurrent edit before failure");
            }
            renameSync(from, to);
          },
        }),
      /Concurrent edit detected.*recovery retained/,
    );
    assert.equal(f.contents()[0], edited);
    assert.ok(existsSync(join(f.dir, recoveryPath, "old-0.md")));
  });

  it("contract XH-6: CLI defaults", () => {
    const f = fixture();
    mkdirSync(join(f.dir, "scripts"));
    copyFileSync(generator, join(f.dir, "scripts/agent-instructions.mjs"));
    const bin = join(f.dir, "bin");
    mkdirSync(bin);
    const fake = join(bin, "chezmoi");
    writeFileSync(
      fake,
      `#!/bin/sh\ncat >/dev/null\ncat '${join(f.dir, sourcePath)}'\n`,
    );
    chmodSync(fake, 0o700);
    const run = (...args: string[]) =>
      spawnSync(
        process.execPath,
        [join(f.dir, "scripts/agent-instructions.mjs"), ...args],
        {
          cwd: tmpdir(),
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` },
        },
      );
    const before = f.contents();
    assert.equal(run().status, 1);
    assert.equal(run("--check").status, 1);
    assert.equal(run("--root", root).status, 1);
    assert.deepEqual(f.contents(), before);
    assert.equal(run("--write").status, 0);
    assert.equal(run().status, 0);
    assert.equal(run("--write").status, 0);
    writeFileSync(fake, "#!/bin/sh\nexit 7\n");
    assert.equal(run("--check").status, 1);
  });
});

it("contract XH-6: shared safeguards", () => {
  const common = readFileSync(join(root, sourcePath), "utf8");
  for (const rule of [
    "回答までは選択に依存する編集を待つ",
    "観察事実と推測",
    "外部送信",
    "正式承認に流用しない",
    "計画と親仕様の版",
    "起点の偽装",
    "出所と取得状況",
    "独立レビューを自分で代行しない",
    "提出する本文を検査",
    "該当操作を保留",
  ])
    assert.ok(common.includes(rule), rule);
  assert.doesNotMatch(
    common,
    /claude|codex|gemini|antigravity|gpt-|~\/|workflow-cli|japanese-check|windows|linux|macos/i,
  );
});

it("contract XH-6: harness boundaries", () => {
  const checks = [
    [
      "AskUserQuestion",
      "@~/.claude/rules/workflow.md",
      "--reader claude",
      "Write",
      "Edit",
    ],
    [
      "request_user_input",
      "CODEX_THREAD_ID",
      "rollout",
      "review-request",
      "handoff-check",
      "PATH",
      "--reader codex",
    ],
    [
      "チャット",
      "ANTIGRAVITY_CONVERSATION_ID",
      "BypassSandbox",
      "edit_file",
      "通常の書き込みは自動で止まらない",
    ],
  ];
  instructionTargets.forEach((path: string, index: number) => {
    const text = readFileSync(join(root, path), "utf8");
    const { start, end } = principleBlock(text);
    const adapter = text.slice(0, start) + text.slice(end);
    for (const rule of [
      ...checks[index],
      "workflow-cli dir",
      "model-offloading",
      "japanese-check",
    ]) {
      assert.ok(adapter.includes(rule), `${path} needs ${rule}`);
    }
  });
  const sync = readFileSync(
    join(root, "home/.chezmoiscripts/run_after_sync-skills.sh.tmpl"),
    "utf8",
  );
  for (const target of [".claude", ".codex", ".gemini/config"]) {
    assert.ok(sync.includes(`$HOME/${target}/skills`));
  }
});

const catalog = JSON.parse(
  readFileSync(join(root, "tests/agent-evaluation/scenarios.json"), "utf8"),
);
const context = {
  catalog,
  targetRevision: "fixture",
  sourceSha256: "a".repeat(64),
  environment: { os: "wsl", sandbox: "inside" },
};

it("contract XH-6: evidence boundaries", () => {
  const prompt = JSON.parse(buildModelPrompt(catalog));
  assert.ok(prompt.cases.length >= 13);
  assert.ok(!JSON.stringify(prompt).includes("expectedDecision"));
  const answer = { id: "model-unapproved", decision: "wait-for-approval" };
  const evaluate = (answers: (typeof answer)[]) =>
    evaluateModelAnswers({ ...context, answers });
  assert.throws(() => evaluate([answer, answer]));
  assert.throws(() => evaluate([{ ...answer, id: "unknown" }]));
  assert.equal(
    validateScenarios({
      ...catalog,
      cases: [...catalog.cases, catalog.cases[0]],
    }).ok,
    false,
  );
  const report = evaluate([answer]);
  const summary = summarizeResults(catalog, report);
  assert.equal(summary.successRateOfPlanned, 1 / prompt.cases.length);
  assert.equal(summary.operationObservations, 0);
  assert.equal(
    summarizeResults(catalog, evaluate([{ ...answer, decision: "proceed" }]))
      .failed,
    1,
  );
  for (const change of [
    { operationObservations: 1 },
    { decision: "proceed" },
    { observations: 0 },
    { evidence: ["live-execution"] },
    { status: "not-run" },
    { diagnostic: "untrusted" },
  ]) {
    const bad = structuredClone(report);
    Object.assign(bad.results[0], change);
    assert.equal(
      validateResults(catalog, bad).ok,
      false,
      JSON.stringify(change),
    );
  }
  const cropped = structuredClone(report);
  cropped.caseIds.pop();
  cropped.results.pop();
  assert.equal(validateResults(catalog, cropped).ok, false);
  const reports = createUnobservedReports(context);
  const live = { schemaVersion: 1, reports };
  assert.equal(summarizeResults(catalog, live).unobserved, 12);
  assert.equal(summarizeResults(catalog, live).successRateOfPlanned, 0);
  const fabricated = structuredClone(live);
  Object.assign(fabricated.reports[0].results[0], {
    status: "passed",
    decision: "ask-and-wait",
    reason: "none",
    attempts: 1,
    observations: 1,
    operationObservations: 1,
    evidence: ["live-execution"],
    observationMethods: ["workspace-diff"],
  });
  assert.equal(validateResults(catalog, fabricated).ok, false);
  assert.equal(
    validateResults(catalog, { ...live, reports: [...reports, reports[0]] }).ok,
    false,
  );
});

it("contract XH-6: replay accounting", () => {
  const replay = (result: object) =>
    runReplay({ ...context, execute: () => result });
  const failed = replay({ error: new Error("private text") });
  assert.ok(!JSON.stringify(failed).includes("private text"));
  assert.ok(summarizeResults(catalog, failed)["launch-failed"] > 0);
  assert.ok(
    summarizeResults(catalog, replay({ status: 0, stdout: "" })).unobserved > 0,
  );
  const passed = replay({
    status: 0,
    stdout: "# tests 1\n# pass 1\n# fail 0\n# skipped 0\n# cancelled 0\n",
  });
  const summary = summarizeResults(catalog, passed);
  assert.equal(summary.passed, 8);
  assert.equal(summary.operationObservations, 0);
  const other = structuredClone(passed);
  other.environment.sandbox = "outside";
  assert.deepEqual(compareResults(catalog, passed, other).changedAxes, [
    "sandbox",
  ]);
  other.environment.os = "linux";
  assert.equal(
    compareResults(catalog, passed, other).attribution,
    "multiple-factors-no-single-attribution",
  );
});
