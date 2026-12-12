import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { hooks, settings } from "../support/dw-contract-fixture.ts";
import { trackableDocument } from "../../lib/japanese-document-gate/discovery.ts";
import { evaluateQualityResult } from "../../lib/quality-result.ts";
import {
  recordCheck,
  recordDecision,
  verify,
  verifyCheckedBody,
} from "../../../../dot_local/share/japanese-check/receipts.ts";
import { digest } from "../../../../dot_local/share/japanese-check/state.ts";

function workspace(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "xh4-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

it("contract XH-4: post-edit coverage", () => {
  const codex = readFileSync(
    join(hooks, "../../dot_codex/hooks.json.tmpl"),
    "utf8",
  );
  const agy = readFileSync(
    join(hooks, "../../dot_gemini/config/hooks.json.tmpl"),
    "utf8",
  );
  for (const [config, expected] of [
    [settings, ["quality-loop", "translationese-scan"]],
    [codex, ["translationese-scan"]],
    [agy, []],
  ] as const) {
    const post =
      config.split('"PostToolUse":')[1]?.split(/\n\s*"[A-Z]\w+": \[/u)[0] ?? "";
    for (const name of [
      "quality-loop",
      "translationese-scan",
      "japanese-document-gate",
    ]) {
      const entry = `/implementations/${name}.ts`;
      const registered = expected.some((item) => item === name);
      assert.equal(config.includes(entry), registered, name);
      assert.equal(post.includes(entry), registered, name);
    }
  }
});

it("contract XH-4: workflow note exclusion", (t) => {
  const root = workspace(t);
  const session = join(root, ".tmp/sessions/01234567");
  mkdirSync(session, { recursive: true });
  for (const name of ["research.md", "spec.md", "plan-4.md"]) {
    for (const dir of [session, root]) {
      const file = join(dir, name);
      writeFileSync(file, "計画の説明");
      assert.equal(trackableDocument(file, root), dir === root);
    }
  }
});

it("contract XH-4: missing CLI and partial checks", (t) => {
  const root = workspace(t);
  const file = join(root, "draft.md");
  const state = join(root, "state");
  writeFileSync(file, "提出する原稿");
  const absent = spawnSync(join(root, "japanese-check"), ["check", file]);
  assert.equal((absent.error as NodeJS.ErrnoException)?.code, "ENOENT");
  const hash = digest(readFileSync(file));
  const lint = evaluateQualityResult({
    kind: "lint",
    beforeHash: hash,
    afterHash: hash,
    execution: { status: "exited", exitCode: 0 },
  });
  assert.equal(lint.scope, "single-file");
  assert.equal(lint.status, "passed");
  assert.equal(
    verifyCheckedBody(file, state, { deps: [] }).status,
    "unconfirmed",
  );
  const guidance = readFileSync(
    join(
      hooks,
      "../../../.skills/japanese-check/references/human-documents.md",
    ),
    "utf8",
  );
  assert.match(guidance, /CLI がない.*未検証の草稿.*送信・公開しない/u);
});

it("contract XH-4: current body and comparison source", (t) => {
  const root = workspace(t);
  const file = join(root, "final.md");
  const source = join(root, "original.md");
  const stateDir = join(root, "state");
  const body = "改稿した本文";
  writeFileSync(file, body);
  writeFileSync(source, "原文");
  const comparisonHash = digest(readFileSync(source, "utf8"));
  const expectedHash = digest(body);
  const options = { deps: [] };
  const check = (comparisonHash: string | null) =>
    recordCheck({
      file,
      body,
      expectedHash,
      stateDir,
      comparisonHash,
      candidates: 0,
      ...options,
    });
  // Simulate the documented fallback on installations with plain verify only.
  const confirm = (original?: string) => {
    const result = verify(file, stateDir, options);
    const receipt = result.receipt;
    const current = digest(readFileSync(file));
    const legacy =
      result.status === "ready" &&
      !result.checkerIncomplete &&
      receipt?.disposition === "checked" &&
      result.hash === current &&
      receipt.documentHash === current &&
      receipt.bodyHash === current &&
      receipt.comparisonHash ===
        (original === undefined
          ? null
          : digest(readFileSync(original, "utf8")));
    const detail = verifyCheckedBody(
      file,
      stateDir,
      original === undefined ? options : { ...options, source: original },
    );
    assert.equal(detail.status === "confirmed", legacy);
    return legacy;
  };
  check(null);
  assert.ok(confirm());
  assert.ok(!confirm(source));
  check(comparisonHash);
  assert.ok(confirm(source));
  assert.ok(!confirm());
  writeFileSync(source, "変更後の原文");
  assert.equal(verify(file, stateDir, options).status, "ready");
  assert.ok(!confirm(source));
  writeFileSync(source, "原文");
  assert.ok(confirm(source));
  writeFileSync(file, "照合直後の変更");
  assert.ok(!confirm(source));
  writeFileSync(file, body);
  recordDecision(file, expectedHash, "対象外", "excluded", stateDir, options);
  assert.equal(verify(file, stateDir, options).status, "excluded");
  assert.ok(!confirm(source));
});
