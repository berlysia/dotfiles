import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  analyzeGateSegment,
  casmGateDenyReason,
  casmSegmentDenyReason,
  delegationLaunchDenyReason,
  parseCommandWithEnv,
  stripRedirectionsForGate,
  tokenizeShellForGate,
} from "../../lib/workflow-casm-gate.ts";
import { resolveWorkflowDir } from "../../lib/workflow-resolve.ts";
import { EnvironmentHelper } from "../support/test-helpers.ts";

const tempDirs: string[] = [];

function makeTempProject(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dw-casm-gate-")));
  tempDirs.push(root);
  mkdirSync(join(root, ".tmp", "sessions", "abcd1234"), { recursive: true });
  return root;
}

describe("workflow-casm-gate.ts", () => {
  const envHelper = new EnvironmentHelper();

  afterEach(() => {
    envHelper.restore();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("decodes ANSI-C escapes and redirections in tokenizeShellForGate / stripRedirectionsForGate", () => {
    const tokens = tokenizeShellForGate(
      "$'casm\\x20spawn' codex -- 'hi' > /tmp/out",
    );
    const stripped = stripRedirectionsForGate(tokens);
    assert.equal(stripped.hasWriteRedirection, true);
    assert.deepEqual(stripped.words, ["casm spawn", "codex", "--", "hi"]);

    const ansiCmd = analyzeGateSegment("$'\\x63asm' spawn codex -- 'hi'");
    assert.ok(ansiCmd);
    assert.equal(ansiCmd.cmd, "casm");
    assert.notEqual(casmSegmentDenyReason(ansiCmd, ansiCmd), null);
  });

  it("unwraps all 10 supported wrappers and keeps command -v/-V non-executing", () => {
    const wrappedCases = [
      'env -u FOO casm spawn codex -- "hi"',
      'sudo -u root casm spawn codex -- "hi"',
      'builtin exec casm spawn codex -- "hi"',
      'command -p casm spawn codex -- "hi"',
      'nohup casm spawn codex -- "hi"',
      'timeout -k 5 10s casm spawn codex -- "hi"',
      'setsid --wait casm spawn codex -- "hi"',
      'nice -n 5 casm spawn codex -- "hi"',
      'nice --adjustment=5 casm spawn codex -- "hi"',
      'nice -10 casm spawn codex -- "hi"',
      'time -f "%e" -o /tmp/t.log casm spawn codex -- "hi"',
      'time -p casm spawn codex -- "hi"',
    ];
    for (const seg of wrappedCases) {
      const analysis = analyzeGateSegment(seg);
      assert.ok(analysis, seg);
      assert.equal(analysis.cmd, "casm", seg);
      assert.notEqual(casmSegmentDenyReason(analysis, analysis), null, seg);
    }

    const envSplit = analyzeGateSegment(
      "env -S 'setsid nice -n 5 casm spawn codex'",
    );
    assert.ok(envSplit);
    assert.deepEqual(envSplit.envSplitScripts, [
      "setsid nice -n 5 casm spawn codex",
    ]);

    const lookup = parseCommandWithEnv(["command", "-v", "codex"]);
    assert.ok(lookup);
    assert.equal(lookup.cmd, "command");
  });

  it("handles --device, --reply-timeout, and --request-id in both space and equals forms", () => {
    for (const cmd of [
      'casm spawn codex --device /dev/tty0 --reply-timeout 10 --request-id r1 --read-only -- "hi"',
      'casm spawn codex --device=/dev/tty0 --reply-timeout=10 --request-id=r1 --read-only -- "hi"',
      'casm spawn agy --read-only --device /dev/tty0 -- "hi"',
    ]) {
      const analysis = analyzeGateSegment(cmd);
      assert.ok(analysis, cmd);
      assert.equal(casmSegmentDenyReason(analysis, analysis), null, cmd);
    }

    const spoofed = analyzeGateSegment(
      'casm spawn codex --device --read-only -- "hi"',
    );
    assert.ok(spoofed);
    assert.notEqual(casmSegmentDenyReason(spoofed, spoofed), null);
  });

  it("denies delegation launch --out inside any project root in projectRoots", () => {
    const ws1 = makeTempProject();
    const ws2 = makeTempProject();

    const outsideTmp = analyzeGateSegment(
      `delegation launch --agent codex --model gpt-6.1-terra --effort low --brief-file /tmp/b --out ${ws2}/out.txt`,
    );
    assert.ok(outsideTmp);
    assert.notEqual(
      delegationLaunchDenyReason(outsideTmp, outsideTmp, ws1, [ws1, ws2]),
      null,
    );

    const insideTmp = analyzeGateSegment(
      `delegation launch --agent codex --model gpt-6.1-terra --effort low --brief-file /tmp/b --out ${ws2}/.tmp/out.txt`,
    );
    assert.ok(insideTmp);
    assert.equal(
      delegationLaunchDenyReason(insideTmp, insideTmp, ws1, [ws1, ws2]),
      null,
    );
  });

  it("allows depth-2 inline shells that run safe commands and refuses depth > 2", async () => {
    const ws = makeTempProject();
    const safeDepth2 = await casmGateDenyReason(
      "bash -c \"sh -c 'echo ok'\"",
      true,
      ws,
      ws,
    );
    assert.equal(safeDepth2, null);

    const tooDeep = await casmGateDenyReason(
      'bash -c "bash -c \\"sh -c \'echo deep\'\\""',
      true,
      ws,
      ws,
    );
    assert.notEqual(tooDeep, null);
    assert.match(tooDeep, /exceeding depth 2/);
  });

  it("reads DOCUMENT_WORKFLOW_DIR from injected env in resolveWorkflowDir without mutating process.env", () => {
    const cwd = makeTempProject();
    mkdirSync(join(cwd, ".tmp", "sessions", "pinned99"), { recursive: true });
    envHelper.set("DOCUMENT_WORKFLOW_DIR", undefined);

    const res = resolveWorkflowDir({
      cwd,
      sessionId: "abcd1234-0000-0000-0000-000000000000",
      env: { DOCUMENT_WORKFLOW_DIR: ".tmp/sessions/pinned99" },
    });
    assert.equal(res.source, "env");
    assert.equal(res.dir, resolve(cwd, ".tmp/sessions/pinned99"));
    assert.equal(process.env.DOCUMENT_WORKFLOW_DIR, undefined);
  });
});
