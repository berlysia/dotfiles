import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { approvalsDir } from "../../../../dot_local/share/gh-auth/lib/approval.ts";
import {
  APPROVAL_VALUE_RE,
  decide,
} from "../../implementations/gh-approval-mark.ts";

const NOW = new Date("2026-11-06T03:04:05.000Z");
const HOOK = join(
  import.meta.dirname,
  "..",
  "..",
  "implementations",
  "gh-approval-mark.ts",
);
const HOOKS_DIR = join(import.meta.dirname, "..", "..");

function runtime(t: { after(fn: () => void): void }): string {
  const base = join(import.meta.dirname, "../../../../../tests/.gh-auth-tmp");
  mkdirSync(base, { recursive: true });
  const dir = realpathSync(mkdtempSync(join(base, "gh-approval-hook-")));
  chmodSync(dir, 0o700);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function hookInput(command: string): unknown {
  return { tool_name: "Bash", tool_input: { command } };
}

function outputCommand(output: ReturnType<typeof decide>): string {
  assert.ok(output);
  const updated = output.hookSpecificOutput.updatedInput;
  assert.ok(updated);
  assert.equal(output.hookSpecificOutput.permissionDecision, "ask");
  return String(updated.command);
}

describe("gh-approval-mark", () => {
  it("asks and rewrites GH_APPROVED=1 to a 64 digit value stored as mode 600", (t) => {
    const run = runtime(t);
    const output = decide(
      hookInput("GH_APPROVED=1 gh pr merge 1"),
      { XDG_RUNTIME_DIR: run },
      NOW,
      "linux",
    );
    const rewritten = outputCommand(output);
    const match = /GH_APPROVED=([0-9a-f]{64})/.exec(rewritten);
    assert.ok(match?.[1]);
    assert.match(match[1], APPROVAL_VALUE_RE);
    const file = join(run, "gh-auth", "approvals", match[1]);
    assert.equal(lstatSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, "utf8"), `${NOW.toISOString()}\n`);
    assert.equal(
      lstatSync(join(run, "gh-auth", "approvals")).mode & 0o777,
      0o700,
    );
  });

  it("asks for assignments inside env, bash -c and export commands", (t) => {
    const run = runtime(t);
    for (const command of [
      "env GH_APPROVED=1 gh pr merge 1",
      "bash -c 'GH_APPROVED=1 gh pr merge 1'",
      "export GH_APPROVED=1; gh pr merge 1",
    ]) {
      const output = decide(
        hookInput(command),
        { XDG_RUNTIME_DIR: run },
        NOW,
        "linux",
      );
      assert.match(outputCommand(output), /GH_APPROVED=[0-9a-f]{64}/, command);
    }
    assert.equal(readdirSync(join(run, "gh-auth", "approvals")).length, 3);
  });

  it("rewrites two assignments to one value and creates one file", (t) => {
    const run = runtime(t);
    const output = decide(
      hookInput("GH_APPROVED=1 gh pr merge 1 && GH_APPROVED=2 gh pr merge 2"),
      { XDG_RUNTIME_DIR: run },
      NOW,
      "linux",
    );
    const rewritten = outputCommand(output);
    const values = [...rewritten.matchAll(/GH_APPROVED=([0-9a-f]{64})/g)].map(
      (match) => match[1],
    );
    assert.equal(values.length, 2);
    assert.equal(values[0], values[1]);
    assert.equal(readdirSync(join(run, "gh-auth", "approvals")).length, 1);
  });

  it("ignores a grep mention and a git commit message", () => {
    assert.equal(decide(hookInput("grep GH_APPROVED notes.md"), {}, NOW), null);
    assert.equal(
      decide(hookInput('git commit -m "GH_APPROVED=1"'), {}, NOW),
      null,
    );
  });

  it("asks without updatedInput and creates no file when XDG_RUNTIME_DIR is absent", (t) => {
    const scratch = runtime(t);
    const output = decide(
      hookInput("GH_APPROVED=1 gh pr merge 1"),
      {},
      NOW,
      "linux",
    );
    assert.ok(output);
    assert.equal(output.hookSpecificOutput.permissionDecision, "ask");
    assert.equal(output.hookSpecificOutput.updatedInput, undefined);
    assert.match(
      output.hookSpecificOutput.permissionDecisionReason,
      /XDG_RUNTIME_DIR/,
    );
    assert.deepEqual(readdirSync(scratch), []);
  });

  it("prints the PreToolUse ask and rewritten command through its process entry", () => {
    const run = realpathSync(mkdtempSync(join(tmpdir(), "gh-approval-entry-")));
    chmodSync(run, 0o700);
    try {
      const child = spawnSync("bun", [HOOK], {
        cwd: HOOKS_DIR,
        env: {
          ...process.env,
          HOME: run,
          XDG_CONFIG_HOME: run,
          XDG_DATA_HOME: run,
          XDG_RUNTIME_DIR: run,
        },
        input: JSON.stringify(hookInput("GH_APPROVED=1 gh pr merge 1")),
        encoding: "utf8",
        timeout: 1_000,
      });
      assert.equal(
        child.status,
        0,
        `${child.stderr}${child.error ? `\n${child.error}` : ""}`,
      );
      const parsed = JSON.parse(child.stdout) as {
        hookSpecificOutput: {
          permissionDecision: string;
          updatedInput?: { command?: string };
        };
      };
      assert.equal(parsed.hookSpecificOutput.permissionDecision, "ask");
      assert.match(
        parsed.hookSpecificOutput.updatedInput?.command ?? "",
        /GH_APPROVED=[0-9a-f]{64}/,
      );
      const approvals = approvalsDir({ HOME: run, XDG_RUNTIME_DIR: run });
      const [value] = readdirSync(approvals);
      assert.ok(value);
      assert.match(value, APPROVAL_VALUE_RE);
    } finally {
      rmSync(run, { recursive: true, force: true });
    }
  });

  for (const platform of ["darwin", "linux"] as const) {
    it(`${platform}: independently issued values use gh-auth's approval path`, (t) => {
      const home = runtime(t);
      const env = { HOME: home, XDG_RUNTIME_DIR: home };
      const output = decide(
        hookInput("GH_APPROVED=1 gh pr merge 1"),
        env,
        NOW,
        platform,
      );
      const value = /GH_APPROVED=([0-9a-f]{64})/.exec(
        outputCommand(output),
      )?.[1];
      assert.ok(value);
      assert.equal(
        readFileSync(join(approvalsDir(env, platform), value), "utf8"),
        `${NOW.toISOString()}\n`,
      );
    });

    it(`${platform}: an existing runtime directory with mode 755 issues no value`, (t) => {
      const home = runtime(t);
      const env = { HOME: home, XDG_RUNTIME_DIR: home };
      const dir = join(approvalsDir(env, platform), "..");
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      chmodSync(dir, 0o755);
      const output = decide(
        hookInput("GH_APPROVED=1 gh pr merge 1"),
        env,
        NOW,
        platform,
      );
      assert.equal(output?.hookSpecificOutput.updatedInput, undefined);
      assert.deepEqual(readdirSync(dir), []);
    });
  }

  it("darwin: missing HOME issues no value and explains the runtime path", () => {
    const output = decide(
      hookInput("GH_APPROVED=1 gh pr merge 1"),
      {},
      NOW,
      "darwin",
    );
    assert.equal(output?.hookSpecificOutput.updatedInput, undefined);
    assert.match(
      output?.hookSpecificOutput.permissionDecisionReason ?? "",
      /HOME.*\.cache\/gh-auth\/run/,
    );
  });

  it("an unsupported OS issues no value", (t) => {
    const home = runtime(t);
    const output = decide(
      hookInput("GH_APPROVED=1 gh pr merge 1"),
      { HOME: home },
      NOW,
      "win32",
    );
    assert.equal(output?.hookSpecificOutput.updatedInput, undefined);
    assert.deepEqual(readdirSync(home), []);
  });
});
