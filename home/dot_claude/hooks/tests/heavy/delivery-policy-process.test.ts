import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  appendLedger,
  buildDeliveryPolicyQuestion,
  ghCommand,
  ledgerPath,
} from "../../lib/delivery-policy.ts";
import { hasBun } from "../support/claude-worktree-entry-fixture.ts";

// Starts the recording hook and the CLI as processes, so a broken entrypoint
// wiring fails here even when the exported functions pass their unit tests.
// Every run gets its own home: the real ~/.claude/state stays untouched.

const HOOKS_DIR = join(import.meta.dirname, "..", "..");
const RECORDER = join(
  HOOKS_DIR,
  "implementations",
  "delivery-policy-recorder.ts",
);
const CLI = join(HOOKS_DIR, "cli", "delivery-policy.ts");
const WRAPPER = join(
  HOOKS_DIR,
  "..",
  "..",
  "dot_local",
  "bin",
  "executable_delivery-policy",
);
const roots: string[] = [];

function freshDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const VIEW = JSON.stringify({
  nameWithOwner: "berlysia/dotfiles",
  owner: { id: "x", login: "berlysia" },
  isInOrganization: false,
  defaultBranchRef: { name: "main" },
  url: "https://github.com/berlysia/dotfiles",
});

describe("delivery-policy wrapper's clean environment", () => {
  it("passes only the Codex selector through env -i and keeps Claude's absence distinct", () => {
    const home = freshDir("dp-wrapper-home-");
    const repo = freshDir("dp-wrapper-repo-");
    mkdirSync(join(home, ".claude", "hooks"), { recursive: true });
    const shims = join(home, ".local", "share", "mise", "shims");
    mkdirSync(shims, { recursive: true });
    writeFileSync(
      join(shims, "bun"),
      '#!/bin/bash\nprintf "thread=%s\\nhome=%s\\ncodex_home=%s\\ncwd=%s\\n" "$(printenv CODEX_THREAD_ID || printf unset)" "$HOME" "$(printenv CODEX_HOME || printf unset)" "$PWD"\n',
      { mode: 0o755 },
    );
    const source = readFileSync(WRAPPER, "utf8");
    const start = source.indexOf('original_cwd="$PWD"');
    assert.ok(start > 0);
    // The passwd lookup is covered separately. Run the actual execution suffix
    // with a fixture home so no installed code or real policy state is touched.
    const script = `set -euo pipefail\nPATH=/usr/bin:/bin\npolicy_home='${home}'\n${source.slice(start)}`;
    for (const thread of [
      undefined,
      "01a1a56b-fc9e-77d3-86c3-51453de75951",
      "",
    ]) {
      const r = spawnSync("/bin/bash", ["-c", script, "wrapper", "ask"], {
        cwd: repo,
        env: {
          HOME: "/untrusted-home",
          CODEX_HOME: "/untrusted-codex",
          ...(thread === undefined ? {} : { CODEX_THREAD_ID: thread }),
        },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(
        r.stdout,
        `thread=${thread ?? "unset"}\nhome=${home}\ncodex_home=unset\ncwd=${join(home, ".claude", "hooks")}\n`,
      );
    }
  });
});

describe("delivery-policy launcher gh-auth environment", () => {
  for (const platform of ["Darwin", "Linux"]) {
    it(`sanitizes the gh-auth runtime environment on ${platform}`, () => {
      const home = freshDir("dp-gh-auth-launcher-home-");
      const repo = freshDir("dp-gh-auth-launcher-repo-");
      mkdirSync(join(home, ".claude", "hooks"), { recursive: true });
      mkdirSync(join(home, ".local/share/gh-auth/bin"), { recursive: true });
      const shims = join(home, ".local", "share", "mise", "shims");
      mkdirSync(shims, { recursive: true });
      writeFileSync(
        join(shims, "bun"),
        '#!/bin/bash\nprintf "path=%s\\nruntime=%s\\n" "$PATH" "$(printenv XDG_RUNTIME_DIR || printf unset)"\n',
        { mode: 0o755 },
      );
      const source = readFileSync(WRAPPER, "utf8");
      const start = source.indexOf('original_cwd="$PWD"');
      assert.ok(start > 0);
      const script = `set -euo pipefail\nPATH=/usr/bin:/bin\npolicy_home='${home}'\nuname() { printf '%s\\n' '${platform}'; }\n${source.slice(start)}`;
      const r = spawnSync("/bin/bash", ["-c", script, "wrapper", "show"], {
        cwd: repo,
        env: { HOME: "/untrusted-home", XDG_RUNTIME_DIR: "/untrusted-runtime" },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(
        r.stdout,
        `path=${join(home, ".local/share/gh-auth/bin")}:${shims}:/usr/bin:/bin\nruntime=${platform === "Linux" ? `/run/user/${userInfo().uid}` : "unset"}\n`,
      );
    });
  }
});

const CODEX_ENTRY = `
const { runCliMain } = await import(${JSON.stringify(CLI)});
process.exitCode = await runCliMain(
  ["--cwd", process.env.DP_REPO, process.env.DP_COMMAND],
  { home: process.env.DP_HOME },
);
`;

describe(
  "delivery-policy Codex entry",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    it("resolves the verified parent under the fixed home, records once and shows the scope", () => {
      const home = freshDir("dp-codex-home-");
      const repo = freshDir("dp-codex-repo-");
      const bin = freshDir("dp-codex-bin-");
      const id = "01a1a56b-fc9e-77d3-86c3-51453de75951";
      const dir = join(home, ".codex", "sessions", "2026", "11", "05");
      mkdirSync(dir, { recursive: true });
      const rollout = join(dir, `rollout-test-${id}.jsonl`);
      const header = JSON.stringify({
        timestamp: new Date().toISOString(),
        type: "session_meta",
        payload: { id, cwd: repo, source: "cli" },
      });
      writeFileSync(rollout, `${header}\n`);
      writeFileSync(
        join(bin, "gh"),
        `#!/bin/bash\nprintf '%s\\n' '${VIEW}'\n`,
        { mode: 0o755 },
      );
      const run = (command: string, selectedId = id) =>
        spawnSync("bun", ["-e", CODEX_ENTRY], {
          cwd: HOOKS_DIR,
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            HOME: "/untrusted-home",
            CODEX_HOME: "/untrusted-codex",
            CODEX_THREAD_ID: selectedId,
            DP_HOME: home,
            DP_REPO: repo,
            DP_COMMAND: command,
          },
          encoding: "utf8",
        });
      const bad = run("ask", "invalid-session");
      assert.equal(bad.status, 40, `${bad.stdout}${bad.stderr}`);
      assert.match(bad.stderr, /Codex/);
      assert.equal(existsSync(ledgerPath(home)), false);
      const ask = run("ask");
      assert.equal(ask.status, 0, `${ask.stdout}${ask.stderr}`);
      const request = JSON.parse(ask.stdout) as { nonce: string };
      const pending = run("sync");
      assert.equal(pending.status, 20, `${pending.stdout}${pending.stderr}`);
      writeFileSync(
        rollout,
        `${header}\n${JSON.stringify({
          timestamp: new Date().toISOString(),
          type: "response_item",
          payload: {
            id: "codex-user-answer",
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: `delivery-policy berlysia/dotfiles pr ${request.nonce}`,
              },
            ],
          },
        })}\n`,
      );
      const synced = run("sync");
      assert.equal(synced.status, 0, `${synced.stdout}${synced.stderr}`);
      const before = readFileSync(ledgerPath(home), "utf8");
      assert.equal(run("sync").status, 0);
      assert.equal(readFileSync(ledgerPath(home), "utf8"), before);
      const shown = run("show");
      assert.equal(shown.status, 0, shown.stderr);
      assert.match(shown.stdout, /scope: pr/);
    });
  },
);

// The real entry builds its deps from the passwd home and the real gh. This
// small entry runs the same hook through cc-hooks-ts's runHook with a temp
// home and a fake gh, run from the hooks dir so bare imports resolve.
const FAKE_DEPS_ENTRY = `
const { runHook } = await import("cc-hooks-ts");
const { createRecorderHook } = await import(${JSON.stringify(RECORDER)});
const cfg = JSON.parse(process.env.DP_TEST_CONFIG);
const hook = createRecorderHook({
  home: cfg.home,
  ghFor: () => async () => ({ status: 0, stdout: cfg.view, stderr: "" }),
  now: () => new Date(cfg.now),
});
await runHook(hook);
`;

function postToolUse(response: unknown): string {
  return JSON.stringify({
    hook_event_name: "PostToolUse",
    session_id: "abcd1234-0000-0000-0000-000000000000",
    cwd: tmpdir(),
    transcript_path: "/tmp/transcript",
    tool_name: "AskUserQuestion",
    tool_input: {},
    tool_use_id: "toolu_test",
    tool_response: response,
  });
}

describe(
  "delivery-policy-recorder entry",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    it("records the answer and prints the prefixed line when started as a process", () => {
      const home = freshDir("dp-recorder-home-");
      const questions = buildDeliveryPolicyQuestion(
        "berlysia/dotfiles",
        "https://github.com/berlysia/dotfiles",
      );
      const key = (questions[0] as { question: string }).question;
      const methodKey = (questions[1] as { question: string }).question;
      const r = spawnSync("bun", ["-e", FAKE_DEPS_ENTRY], {
        cwd: HOOKS_DIR,
        env: {
          PATH: process.env.PATH ?? "",
          DP_TEST_CONFIG: JSON.stringify({
            home,
            view: VIEW,
            now: "2026-10-23T01:02:03.000Z",
          }),
        },
        input: postToolUse({
          questions,
          answers: { [key]: "merge", [methodKey]: "via-pr" },
        }),
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        /\[delivery-policy-recorder\] berlysia\/dotfiles を merge と記録した/,
      );
      const line = JSON.parse(
        readFileSync(ledgerPath(home), "utf-8").trim(),
      ) as Record<string, unknown>;
      assert.deepEqual(line, {
        v: 1,
        repo: "berlysia/dotfiles",
        scope: "merge",
        at: "2026-10-23T01:02:03.000Z",
      });
    });

    it("the real entry stays silent for an ordinary question", () => {
      const r = spawnSync("bun", [RECORDER], {
        cwd: HOOKS_DIR,
        env: { PATH: process.env.PATH ?? "" },
        input: postToolUse({
          questions: [{ question: "進めてよいか", options: [] }],
          answers: { 進めてよいか: "はい" },
        }),
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stdout, /delivery-policy-recorder/);
    });
  },
);

describe(
  "delivery-policy CLI entry",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    it("takes the home from the passwd database, not from HOME", () => {
      const fakeHome = freshDir("dp-cli-fakehome-");
      const entry = `
const { resolveCliDeps } = await import(${JSON.stringify(CLI)});
const resolved = resolveCliDeps(["--cwd", ${JSON.stringify(tmpdir())}, "show"]);
console.log(JSON.stringify({ ok: resolved.ok, home: resolved.deps?.home }));
`;
      const r = spawnSync("bun", ["-e", entry], {
        cwd: HOOKS_DIR,
        env: { PATH: process.env.PATH ?? "", HOME: fakeHome },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), {
        ok: true,
        home: userInfo().homedir,
      });
      assert.notEqual(userInfo().homedir, fakeHome);
    });

    it(
      "show runs as a process in a git repo with a fake gh first on PATH",
      {
        skip:
          ghCommand() !== "gh" &&
          "the passwd home's gh-auth wrapper takes precedence over PATH",
      },
      () => {
        const repo = freshDir("dp-cli-repo-");
        const git = spawnSync("git", ["init", "-q", repo], {
          encoding: "utf8",
        });
        assert.equal(git.status, 0, git.stderr);
        const bin = freshDir("dp-cli-bin-");
        const fakeGh = join(bin, "gh");
        writeFileSync(
          fakeGh,
          `#!/usr/bin/env bash
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then
  echo '{"nameWithOwner":"dp-fake-owner/dp-fake-repo","owner":{"id":"x","login":"dp-fake-owner"},"isInOrganization":false,"defaultBranchRef":{"name":"main"},"url":"https://github.com/dp-fake-owner/dp-fake-repo"}'
  exit 0
fi
echo "unexpected gh call: $*" >&2
exit 1
`,
        );
        chmodSync(fakeGh, 0o755);
        const r = spawnSync("bun", [CLI, "--cwd", repo, "show"], {
          cwd: HOOKS_DIR,
          env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
          encoding: "utf8",
        });
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.stdout, "delivery-policy: scope: unrecorded\n");
      },
    );

    it(
      "--repo-dir decides the directory gh starts in, as a process",
      {
        skip:
          ghCommand() !== "gh" &&
          "the passwd home's gh-auth wrapper takes precedence over PATH",
      },
      () => {
        const session = freshDir("dp-cli-session-");
        const other = freshDir("dp-cli-other-");
        const bin = freshDir("dp-cli-bin-");
        writeFileSync(
          join(bin, "gh"),
          '#!/usr/bin/env bash\necho "started in $PWD" >&2\nexit 1\n',
          { mode: 0o755 },
        );
        const show = (...args: string[]) =>
          spawnSync("bun", [CLI, "--cwd", session, "show", ...args], {
            cwd: HOOKS_DIR,
            env: { PATH: `${bin}:${process.env.PATH ?? ""}` },
            encoding: "utf8",
          }).stderr.trim();
        assert.ok(show().endsWith(`started in ${session}`));
        assert.ok(show(`--repo-dir=${other}`).endsWith(`started in ${other}`));
      },
    );

    it("exits 2 without --cwd, as a process", () => {
      const r = spawnSync("bun", [CLI, "show"], {
        cwd: HOOKS_DIR,
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      });
      assert.equal(r.status, 2);
      assert.match(r.stderr, /--cwd/);
    });
  },
);

const FAKE_REPO = "dp-fake-owner/dp-fake-repo";
const FAKE_SHA = "a".repeat(40);

// A gh that answers every read of a merge run. DP_CHECK picks pending or
// green, and `pr merge` leaves marker files so a test can see when it started
// and that it was allowed to finish.
const FAKE_GH = `#!/usr/bin/env bash
echo $$ >> "$DP_DIR/gh.pids"
if [ "$1" = repo ]; then
  echo '{"nameWithOwner":"${FAKE_REPO}","owner":{"id":"x","login":"dp-fake-owner"},"isInOrganization":false,"defaultBranchRef":{"name":"main"},"url":"https://github.com/${FAKE_REPO}"}'
  exit 0
fi
if [ "$1" = api ] && [ "$2" = user ]; then echo '{"login":"dp-fake-owner"}'; exit 0; fi
if [ "$1" = pr ] && [ "$2" = merge ]; then
  : > "$DP_DIR/merge-started"
  sleep "\${DP_MERGE_SLEEP:-0}"
  : > "$DP_DIR/merged"
  exit 0
fi
case "$*" in
  *headRefOid*) echo '{"data":{"repository":{"pullRequest":{"headRefOid":"${FAKE_SHA}","state":"OPEN"}}}}';;
  *checkSuites*)
    if [ "$DP_CHECK" = green ]; then s='"status":"COMPLETED","conclusion":"SUCCESS"'; else s='"status":"IN_PROGRESS","conclusion":null'; fi
    echo '{"data":{"repository":{"object":{"status":null,"checkSuites":{"nodes":[{"app":{"databaseId":15368},"checkRuns":{"nodes":[{"name":"status-check",'"$s"'}]}}]}}}}}';;
  *rules/branches*) echo '[{"type":"required_status_checks","parameters":{"required_status_checks":[{"context":"status-check"}]}}]';;
  *protection/required_status_checks*) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
  */files?*) echo '[{"filename":"docs/a.md"}]';;
  *graphql*) echo '{"data":{"repository":{"pullRequest":{"title":"feat: x","state":"OPEN","author":{"login":"dp-fake-owner"},"baseRepository":{"nameWithOwner":"${FAKE_REPO}"},"baseRefName":"main","headRefName":"feat/x","isCrossRepository":false,"changedFiles":1,"mergeStateStatus":"CLEAN"}}}}';;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`;

// The real entry reads the ledger of the passwd home, which a test must not
// write; runCliMain takes a home of its own and is otherwise the same entry
// (signal handlers, stdout error handler, exit code).
const MERGE_ENTRY = `
const { runCliMain } = await import(${JSON.stringify(CLI)});
process.exitCode = await runCliMain(
  ["--cwd", process.env.DP_REPO, process.env.DP_CMD ?? "merge", "1"],
  { home: process.env.DP_HOME },
);
`;

interface RunningMerge {
  dir: string;
  stdout: () => string;
  waitForOutput: (pattern: RegExp) => Promise<void>;
  waitForFile: (name: string) => Promise<void>;
  signal: (name: NodeJS.Signals) => void;
  destroyStdout: () => void;
  closed: Promise<number | null>;
}

function startMerge(env: {
  check: "pending" | "green";
  mergeSleep?: number;
  command?: "merge" | "wait";
}): RunningMerge {
  const home = freshDir("dp-merge-home-");
  appendLedger(home, {
    repo: FAKE_REPO,
    scope: "merge",
    at: "2026-10-22T00:00:00.000Z",
  });
  const dir = freshDir("dp-merge-dir-");
  const repo = freshDir("dp-merge-repo-");
  const bin = freshDir("dp-merge-bin-");
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  const child = spawn("bun", ["-e", MERGE_ENTRY], {
    cwd: HOOKS_DIR,
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      DP_HOME: home,
      DP_DIR: dir,
      DP_REPO: repo,
      DP_CHECK: env.check,
      DP_CMD: env.command ?? "merge",
      DP_MERGE_SLEEP: String(env.mergeSleep ?? 0),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf-8");
  });
  const until = (done: () => boolean): Promise<void> =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = setInterval(() => {
        if (done()) {
          clearInterval(tick);
          resolve();
        } else if (Date.now() - started > 10_000) {
          clearInterval(tick);
          reject(new Error(`timed out; stdout so far: ${out}`));
        }
      }, 10);
    });
  return {
    dir,
    stdout: () => out,
    waitForOutput: (pattern) => until(() => pattern.test(out)),
    waitForFile: (name) => until(() => existsSync(join(dir, name))),
    signal: (name) => void child.kill(name),
    destroyStdout: () => void child.stdout.destroy(),
    closed: new Promise((resolve) =>
      child.on("close", (code) => resolve(code)),
    ),
  };
}

// Every fake gh logs its pid; none of them may outlive the CLI.
const noFakeGhLeft = (run: RunningMerge) =>
  readFileSync(join(run.dir, "gh.pids"), "utf-8")
    .split("\n")
    .filter((l) => l !== "")
    .every((pid) => {
      try {
        process.kill(Number(pid), 0);
        return false;
      } catch {
        return true;
      }
    });

describe(
  "delivery-policy wait-unlock process",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      it(`${signal} interrupts a locked wait`, async () => {
        const home = freshDir("dp-unlock-home-");
        const repo = freshDir("dp-unlock-repo-");
        const bin = freshDir("dp-unlock-bin-");
        const marker = join(home, "started");
        writeFileSync(
          join(bin, "gh"),
          `#!/bin/bash\nprintf 'gh-auth: locked\\n' >&2\ntouch "$DP_MARKER"\nexit 111\n`,
          { mode: 0o755 },
        );
        const child = spawn("bun", ["-e", CODEX_ENTRY], {
          cwd: HOOKS_DIR,
          env: {
            PATH: `${bin}:${process.env.PATH ?? ""}`,
            HOME: home,
            XDG_CONFIG_HOME: join(home, "config"),
            XDG_RUNTIME_DIR: home,
            DP_HOME: home,
            DP_REPO: repo,
            DP_COMMAND: "wait-unlock",
            DP_MARKER: marker,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        child.stdout.on("data", (chunk: Buffer) => {
          out += chunk.toString();
        });
        const closed = new Promise<number | null>((resolve) =>
          child.on("close", resolve),
        );
        const started = Date.now();
        while (!existsSync(marker) && Date.now() - started < 10_000)
          await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(existsSync(marker));
        child.kill(signal);
        assert.equal(await closed, 40);
        assert.equal(
          out.trimEnd().split("\n").at(-1),
          "delivery-policy: 40: wait-unlock interrupted",
        );
      });
    }
    it("terminates an in-flight gh on SIGTERM", async () => {
      const home = freshDir("dp-unlock-home-");
      const repo = freshDir("dp-unlock-repo-");
      const bin = freshDir("dp-unlock-bin-");
      const marker = join(home, "pid");
      writeFileSync(
        join(bin, "gh"),
        '#!/bin/bash\necho $$ > "$DP_MARKER"\nexec sleep 60\n',
        { mode: 0o755 },
      );
      const child = spawn("bun", ["-e", CODEX_ENTRY], {
        cwd: HOOKS_DIR,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          HOME: home,
          XDG_CONFIG_HOME: join(home, "config"),
          XDG_RUNTIME_DIR: home,
          DP_HOME: home,
          DP_REPO: repo,
          DP_COMMAND: "wait-unlock",
          DP_MARKER: marker,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      const closed = new Promise<number | null>((resolve) =>
        child.on("close", resolve),
      );
      const start = Date.now();
      while (!existsSync(marker) && Date.now() - start < 10_000)
        await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(existsSync(marker));
      const pid = Number(readFileSync(marker, "utf8"));
      child.kill("SIGTERM");
      assert.equal(await closed, 40);
      assert.ok(Date.now() - start < 12_000);
      assert.throws(() => process.kill(pid, 0));
      assert.equal(
        out.trimEnd().split("\n").at(-1),
        "delivery-policy: 40: wait-unlock interrupted",
      );
    });
  },
);

describe(
  "delivery-policy merge, interrupted as a process",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    for (const name of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
      it(`${name} during the wait ends it in 2 s with one interrupted line and exit 10`, async () => {
        const run = startMerge({ check: "pending" });
        await run.waitForOutput(/delivery-policy: waiting:/);
        const sentAt = Date.now();
        run.signal(name);
        assert.equal(await run.closed, 10);
        assert.ok(Date.now() - sentAt < 2000, `${Date.now() - sentAt} ms`);
        const results = run
          .stdout()
          .split("\n")
          .filter((l) => /^delivery-policy: \d+:/.test(l));
        assert.deepEqual(results, [
          "delivery-policy: 10: interrupted; run the same command again",
        ]);
        assert.equal(noFakeGhLeft(run), true);
      });
    }

    it("a closed stdout pipe does not turn the interrupt into a crash", async () => {
      const run = startMerge({ check: "pending" });
      await run.waitForOutput(/delivery-policy: waiting:/);
      run.destroyStdout();
      run.signal("SIGTERM");
      assert.equal(await run.closed, 10);
    });

    it("SIGTERM while gh pr merge runs lets it finish and prints that result once", async () => {
      const run = startMerge({ check: "green", mergeSleep: 0.5 });
      await run.waitForFile("merge-started");
      run.signal("SIGTERM");
      assert.equal(await run.closed, 0);
      assert.equal(existsSync(join(run.dir, "merged")), true);
      const results = run
        .stdout()
        .split("\n")
        .filter((l) => /^delivery-policy: \d+:/.test(l));
      assert.equal(results.length, 1);
      assert.match(
        results[0] ?? "",
        /^delivery-policy: 0: merged #1 at aaaaaaaaaaaa/,
      );
      assert.equal(noFakeGhLeft(run), true);
    });
  },
);

describe(
  "delivery-policy wait, interrupted as a process",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    it("SIGTERM during the wait ends it with one interrupted line and exit 10, without gh pr merge", async () => {
      const run = startMerge({ check: "pending", command: "wait" });
      await run.waitForOutput(/delivery-policy: waiting:/);
      run.signal("SIGTERM");
      assert.equal(await run.closed, 10);
      const results = run
        .stdout()
        .split("\n")
        .filter((l) => /^delivery-policy: \d+:/.test(l));
      assert.deepEqual(results, [
        "delivery-policy: 10: interrupted; run the same command again",
      ]);
      assert.equal(existsSync(join(run.dir, "merge-started")), false);
      assert.equal(noFakeGhLeft(run), true);
    });

    it("a closed stdout pipe, then SIGTERM, is still exit 10", async () => {
      const run = startMerge({ check: "pending", command: "wait" });
      await run.waitForOutput(/delivery-policy: waiting:/);
      run.destroyStdout();
      run.signal("SIGTERM");
      assert.equal(await run.closed, 10);
    });

    it("green checks end with 0 and never start gh pr merge", async () => {
      const run = startMerge({ check: "green", command: "wait" });
      assert.equal(await run.closed, 0);
      assert.match(
        run.stdout(),
        /delivery-policy: 0: required checks passed at a{40}/,
      );
      assert.equal(existsSync(join(run.dir, "merge-started")), false);
    });
  },
);

// The guard ran its hook before module-level consts further down the file were
// initialized (top-level await), so every Edit was refused with a
// ReferenceError. Unit tests import the module fully first and cannot see it.
const GUARD = join(HOOKS_DIR, "implementations", "document-workflow-guard.ts");

describe(
  "document-workflow-guard entry",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    it("does not refuse an ordinary Edit when started as a process", () => {
      const dir = freshDir("dp-guard-cwd-");
      const input = {
        session_id: "s",
        transcript_path: join(dir, "t.jsonl"),
        cwd: dir,
        hook_event_name: "PreToolUse",
        tool_use_id: "t1",
        tool_name: "Edit",
        tool_input: {
          file_path: join(dir, "README.md"),
          old_string: "a",
          new_string: "b",
        },
      };
      const r = spawnSync("bun", [GUARD], {
        cwd: HOOKS_DIR,
        input: JSON.stringify(input),
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stdout, /"permissionDecision":"deny"/, r.stdout);
      assert.doesNotMatch(r.stdout, /ReferenceError/, r.stdout);
    });

    // The real PreToolUse payload carries tool_input as an object with
    // command, description and run_in_background (research.md); only the
    // JSON boolean true frees merge from the foreground refusal.
    it("reads run_in_background from the real PreToolUse shape on stdin", () => {
      const dir = freshDir("dp-guard-runbg-");
      const payload = (runInBackground: boolean) =>
        JSON.stringify({
          session_id: "s",
          transcript_path: join(dir, "t.jsonl"),
          cwd: dir,
          hook_event_name: "PreToolUse",
          tool_use_id: "t1",
          tool_name: "Bash",
          tool_input: {
            command: "~/.local/bin/delivery-policy merge 3",
            description: "merge PR 3",
            ...(runInBackground ? { run_in_background: true } : {}),
          },
        });
      const fg = spawnSync("bun", [GUARD], {
        cwd: HOOKS_DIR,
        input: payload(false),
        encoding: "utf8",
      });
      assert.equal(fg.status, 0, fg.stderr);
      assert.match(fg.stdout, /"permissionDecision":"deny"/, fg.stdout);
      assert.match(fg.stdout, /run_in_background: true/, fg.stdout);
      const bg = spawnSync("bun", [GUARD], {
        cwd: HOOKS_DIR,
        input: payload(true),
        encoding: "utf8",
      });
      assert.equal(bg.status, 0, bg.stderr);
      assert.doesNotMatch(bg.stdout, /"permissionDecision":"deny"/, bg.stdout);
      assert.doesNotMatch(bg.stdout, /delivery-policy/, bg.stdout);
    });
  },
);

// `land` against a real git repo: the CLI is started with `--cwd <repo>` as a
// process (the wrapper uses `env -i`, so a fake gh on PATH would not reach the
// CLI through it). The fake gh answers a repo with no rules at all.
const LAND_ENTRY = `
const { runCliMain } = await import(${JSON.stringify(CLI)});
process.exitCode = await runCliMain(
  ["--cwd", process.env.DP_REPO, "land", process.env.DP_SHA],
  { home: process.env.DP_HOME },
);
`;

function fakeLandGh(remoteHead: string): string {
  return `#!/usr/bin/env bash
if [ "$1" = repo ]; then
  echo '{"nameWithOwner":"${FAKE_REPO}","owner":{"id":"x","login":"dp-fake-owner"},"isInOrganization":false,"defaultBranchRef":{"name":"main"},"url":"https://github.com/${FAKE_REPO}"}'
  exit 0
fi
if [ "$1" = api ] && [ "$2" = user ]; then echo '{"login":"dp-fake-owner"}'; exit 0; fi
case "$*" in
  *rules/branches*) echo '[]';;
  */protection) echo '{"message":"Branch not protected"}'; echo "gh: Branch not protected (HTTP 404)" >&2; exit 1;;
  *repos/*/branches/main) echo '{"commit":{"sha":"${remoteHead}"}}';;
  *) echo "unexpected gh call: $*" >&2; exit 1;;
esac
`;
}

describe(
  "delivery-policy land entry",
  { skip: !hasBun && "bun is not on PATH" },
  () => {
    it("exits 32 for a commit that only exists locally, with the origin of that repo in the push line", () => {
      const repo = freshDir("dp-land-repo-");
      const gitHome = freshDir("dp-land-githome-");
      const gitEnv = {
        PATH: process.env.PATH ?? "",
        HOME: gitHome,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
      };
      const git = (...args: string[]) => {
        const r = spawnSync("git", args, {
          cwd: repo,
          env: gitEnv,
          encoding: "utf8",
        });
        assert.equal(r.status, 0, r.stderr);
        return r.stdout.trim();
      };
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "base");
      const remoteHead = git("rev-parse", "HEAD");
      git("remote", "add", "origin", `https://github.com/${FAKE_REPO}.git`);
      git("checkout", "-q", "-b", "feat/x");
      writeFileSync(join(repo, "a.md"), "a\n");
      git("add", "a.md");
      git("commit", "-q", "-m", "local only");
      const sha = git("rev-parse", "HEAD");

      const home = freshDir("dp-land-home-");
      appendLedger(home, {
        repo: FAKE_REPO,
        scope: "direct",
        at: "2026-10-22T00:00:00.000Z",
      });
      const bin = freshDir("dp-land-bin-");
      writeFileSync(join(bin, "gh"), fakeLandGh(remoteHead));
      chmodSync(join(bin, "gh"), 0o755);
      const r = spawnSync("bun", ["-e", LAND_ENTRY], {
        cwd: HOOKS_DIR,
        env: {
          ...gitEnv,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          DP_HOME: home,
          DP_REPO: repo,
          DP_SHA: sha,
        },
        encoding: "utf8",
      });
      assert.equal(r.status, 32, `${r.stdout}${r.stderr}`);
      assert.match(
        r.stdout.split("\n")[0] ?? "",
        /^delivery-policy: note: read the delivery-policy skill/,
      );
      assert.equal(
        r.stdout.trim().split("\n").at(-1),
        `delivery-policy: 32: git push --no-follow-tags --recurse-submodules=no https://github.com/${FAKE_REPO}.git ${sha}:refs/heads/main`,
      );
    });

    it("--help lists land and the exit code 32", () => {
      const r = spawnSync("bun", [CLI, "--help"], {
        cwd: HOOKS_DIR,
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /land <sha>/);
      assert.match(r.stdout, /^\s*32\s/m);
    });
  },
);
