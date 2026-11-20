import { deepStrictEqual, strictEqual } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  attributeFailure,
  namedPaths,
  recordTouched,
} from "../../lib/completion-gate-attribution.ts";
import { readProcessStart } from "../../lib/platform.ts";

it("matches only delimited paths", () => {
  deepStrictEqual(
    namedPaths('lint failed\n.skills/x/SKILL.md (0ms)\n"name with spaces"', [
      "a",
      ".skills/x/SKILL.md",
      "name with spaces",
    ]),
    [".skills/x/SKILL.md", "name with spaces"],
  );
});

it("attributes only untouched paths with a live session in the same checkout", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "attribution-")));
  try {
    const repo = join(base, "repo"),
      state = join(base, "state"),
      sessions = join(base, "sessions");
    mkdirSync(repo);
    mkdirSync(sessions);

    mkdirSync(join(repo, ".skills/x"), { recursive: true });
    writeFileSync(join(repo, ".skills/x/SKILL.md"), "x");
    const session = {
      pid: process.pid,
      procStart: readProcessStart(process.pid),
      sessionId: "12345678-1234-1234-1234-123456789abc",
      cwd: repo,
      status: "busy",
    };
    writeFileSync(
      join(sessions, `${process.pid}.json`),
      JSON.stringify(session),
    );
    const fakeGit = (args: string[], cwd: string) =>
      args[0] === "status" ? "?? .skills/x/SKILL.md\0" : `${cwd}\n`;
    const check = () =>
      attributeFailure(
        state,
        sessions,
        "self",
        repo,
        ".skills/x/SKILL.md (0ms)",
        undefined,
        fakeGit,
      );
    deepStrictEqual(check(), {
      kind: "foreign-suspect",
      paths: [".skills/x/SKILL.md"],
    });
    const twoGit = (args: string[], cwd: string) =>
      args[0] === "status"
        ? "?? .skills/x/SKILL.md\0?? second.ts\0"
        : `${cwd}\n`;
    recordTouched(state, "mixed", join(repo, "second.ts"));
    strictEqual(
      attributeFailure(
        state,
        sessions,
        "mixed",
        repo,
        ".skills/x/SKILL.md (0ms)\nsecond.ts: error",
        undefined,
        twoGit,
      ).kind,
      "own-or-unknown",
    );
    writeFileSync(
      join(sessions, `${process.pid}.json`),
      JSON.stringify({ ...session, procStart: "0" }),
    );
    strictEqual(check().kind, "own-or-unknown");
    rmSync(join(sessions, `${process.pid}.json`));
    strictEqual(check().kind, "own-or-unknown");
    writeFileSync(
      join(sessions, `${process.pid}.json`),
      JSON.stringify(session),
    );
    recordTouched(state, "self", join(repo, ".skills/x/SKILL.md"));
    strictEqual(check().kind, "own-or-unknown");
    strictEqual(
      attributeFailure(state, sessions, "../x", repo, "x").kind,
      "own-or-unknown",
    );
    recordTouched(state, "../x", join(repo, "x"));
    writeFileSync(join(state, "self.touched"), "x".repeat(2 * 1024 * 1024));
    strictEqual(check().kind, "own-or-unknown");
    strictEqual(
      attributeFailure(
        state,
        sessions,
        "other",
        repo,
        ".skills/x/SKILL.md",
        () => {
          throw new Error("failed");
        },
        fakeGit,
      ).kind,
      "own-or-unknown",
    );
    writeFileSync(
      join(sessions, `${process.pid}.json`),
      JSON.stringify({ ...session, cwd: base }),
    );
    strictEqual(
      attributeFailure(
        state,
        sessions,
        "other",
        repo,
        ".skills/x/SKILL.md",
        undefined,
        fakeGit,
      ).kind,
      "own-or-unknown",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it("skips a live session whose cwd is outside any repository", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "attribution-")));
  try {
    const repo = join(base, "repo"),
      outside = join(base, "outside"),
      state = join(base, "state"),
      sessions = join(base, "sessions");
    mkdirSync(repo);
    mkdirSync(outside);
    mkdirSync(sessions);
    const write = (pid: number, sessionId: string, cwd: string) =>
      writeFileSync(
        join(sessions, `${pid}.json`),
        JSON.stringify({
          pid,
          procStart: readProcessStart(pid),
          sessionId,
          cwd,
          status: "busy",
        }),
      );
    // Listed first so a failure on it would hide the matching one after it.
    write(process.ppid, "11111111-1111-1111-1111-111111111111", outside);
    write(process.pid, "22222222-2222-2222-2222-222222222222", repo);
    const fakeGit = (args: string[], cwd: string) => {
      if (args[0] === "status") return "?? theirs.md\0";
      if (cwd === outside) throw new Error("not a git repository");
      return `${cwd}\n`;
    };
    deepStrictEqual(
      attributeFailure(
        state,
        sessions,
        "self",
        repo,
        "theirs.md (0ms)",
        undefined,
        fakeGit,
      ),
      { kind: "foreign-suspect", paths: ["theirs.md"] },
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
