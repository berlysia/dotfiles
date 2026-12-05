import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  LOG_HARD_MAX_BYTES,
  appendLogLines,
  appendToArchive,
  archiveFilePath,
  readArchive,
  repoFilePath,
  writeLearningsWithArchive,
  feedbackLogPathFor,
  injectionLogPaths,
  readLogTail,
  readLearnings,
  writeLearnings,
  rotateLogs,
  storePaths,
} from "../../lib/agent-learnings/core/store.ts";
import { fullLogs } from "../../lib/agent-learnings/core/metrics-log.ts";
import {
  formatInjectionLine,
  parseInjectionLines,
} from "../../lib/agent-learnings/core/metrics.ts";

const withStore = (fn: (store: string) => void): void => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "al-store-")));
  try {
    const store = join(root, "store");
    mkdirSync(join(store, ".state", "codex"), { recursive: true });
    fn(store);
  } finally {
    chmodSync(join(root, "store", ".state"), 0o700);
    rmSync(root, { recursive: true, force: true });
  }
};
const line = (n: number): string =>
  formatInjectionLine({
    v: 1,
    at: "2026-10-22T00:00:00.000Z",
    repoKey: "github.com/a/b",
    id: `L-${n.toString(16).padStart(12, "0")}`,
    kind: "pre",
    trigger: "cmd:git",
  });
const mkfifo = (path: string): void => {
  execFileSync("mkfifo", [path]);
};

describe("retired learnings", () => {
  it("writes retired at the store root, replacing a symlink without following it", () => {
    withStore((store) => {
      const target = join(store, "target");
      writeFileSync(target, "untouched");
      symlinkSync(target, join(store, "retired.md"));
      const file = { format: 2, key: "retired", readOnly: false, entries: [] };
      deepStrictEqual(writeLearnings(store, file), { ok: true });
      strictEqual(readFileSync(target, "utf8"), "untouched");
      deepStrictEqual(readLearnings(store, "retired"), {
        ok: true,
        value: file,
      });
    });
  });
  it("reads a missing retired file as empty", () => {
    withStore((store) => {
      const result = readLearnings(store, "retired");
      ok(result.ok);
      deepStrictEqual(result.value.entries, []);
    });
  });
  it("refuses a retired symlink", () => {
    withStore((store) => {
      writeFileSync(join(store, "target"), "secret");
      symlinkSync(join(store, "target"), join(store, "retired.md"));
      deepStrictEqual(readLearnings(store, "retired"), {
        ok: false,
        reason: "symlinked learnings file",
      });
    });
  });
  it("rejects a retired header in common.md", () => {
    withStore((store) => {
      writeFileSync(
        join(store, "common.md"),
        "<!-- agent-learnings format: 2; key: retired -->\n\n# Learnings: retired\n",
      );
      deepStrictEqual(readLearnings(store, "common"), {
        ok: false,
        reason: "header key mismatch",
      });
    });
  });
});

describe("log paths", () => {
  it("decides write and read targets in one place", () => {
    withStore((store) => {
      const p = storePaths(store);
      strictEqual(feedbackLogPathFor(store, "codex"), p.codexFeedbackLog);
      strictEqual(feedbackLogPathFor(store, "claude"), p.feedbackLog);
      strictEqual(feedbackLogPathFor(store, "unknown"), p.feedbackLog);
      ok(p.codexFeedbackLog.endsWith(".state/codex/feedback.log"));
      deepStrictEqual(injectionLogPaths(store), [p.injectionsLog]);
    });
  });
});

describe("appendLogLines", () => {
  it("writes lines with mode 0600 that parse back", () => {
    withStore((store) => {
      const path = storePaths(store).injectionsLog;
      strictEqual(appendLogLines(path, line(1) + line(2)), true);
      strictEqual(statSync(path).mode & 0o777, 0o600);
      strictEqual(
        parseInjectionLines(readFileSync(path, "utf8")).lines.length,
        2,
      );
    });
  });
  it("returns false for a short write or a thrown ENOSPC", () => {
    withStore((store) => {
      const path = storePaths(store).injectionsLog;
      strictEqual(
        appendLogLines(path, line(1), () => 3),
        false,
      );
      strictEqual(
        appendLogLines(path, line(1), () => {
          throw Object.assign(new Error("full"), { code: "ENOSPC" });
        }),
        false,
      );
    });
  });
  it("does not follow a symlink", () => {
    withStore((store) => {
      const target = join(store, "target");
      writeFileSync(target, "keep");
      const path = storePaths(store).injectionsLog;
      symlinkSync(target, path);
      strictEqual(appendLogLines(path, line(1)), false);
      strictEqual(readFileSync(target, "utf8"), "keep");
    });
  });
  it("does not merge a new line into a truncated previous one", () => {
    withStore((store) => {
      const path = storePaths(store).injectionsLog;
      writeFileSync(path, '{"v":1,"at":');
      strictEqual(appendLogLines(path, line(1)), true);
      deepStrictEqual(
        parseInjectionLines(readFileSync(path, "utf8")).lines.length,
        1,
      );
    });
  });
  it("refuses at exactly 4MB and above, and fullLogs names it", () => {
    withStore((store) => {
      const path = storePaths(store).injectionsLog;
      writeFileSync(path, "");
      truncateSync(path, LOG_HARD_MAX_BYTES);
      strictEqual(appendLogLines(path, line(1)), false);
      strictEqual(statSync(path).size, LOG_HARD_MAX_BYTES);
      deepStrictEqual(fullLogs(store), ["injections.log"]);
      truncateSync(path, LOG_HARD_MAX_BYTES + 100);
      strictEqual(appendLogLines(path, line(1)), false);
      strictEqual(statSync(path).size, LOG_HARD_MAX_BYTES + 100);
    });
  });
  it("returns false when the parent is missing or read-only", () => {
    withStore((store) => {
      strictEqual(
        appendLogLines(join(store, "nodir", "x.log"), line(1)),
        false,
      );
      if (process.getuid?.() !== 0) {
        chmodSync(join(store, ".state"), 0o500);
        strictEqual(
          appendLogLines(storePaths(store).injectionsLog, line(1)),
          false,
        );
      }
    });
  });
  it("returns immediately for a FIFO", { timeout: 1000 }, () => {
    withStore((store) => {
      const path = storePaths(store).injectionsLog;
      mkfifo(path);
      strictEqual(appendLogLines(path, line(1)), false);
    });
  });
});

describe("readLogTail", () => {
  it("returns null at once for a FIFO or symlink", { timeout: 1000 }, () => {
    withStore((store) => {
      const fifo = join(store, "fifo");
      mkfifo(fifo);
      strictEqual(readLogTail(fifo, 1024), null);
      writeFileSync(join(store, "real"), "x");
      symlinkSync(join(store, "real"), join(store, "link"));
      strictEqual(readLogTail(join(store, "link"), 1024), null);
    });
  });
  it("reads only the tail", () => {
    withStore((store) => {
      const path = join(store, "t");
      writeFileSync(path, "abcdef");
      strictEqual(readLogTail(path, 3), "def");
    });
  });
});

describe("rotateLogs for the metrics logs", () => {
  it("rotates an oversized injections.log only", () => {
    withStore((store) => {
      const p = storePaths(store);
      writeFileSync(p.injectionsLog, "");
      truncateSync(p.injectionsLog, 1024 * 1024 + 1);
      writeFileSync(p.feedbackLog, "x\n");
      rotateLogs(store);
      ok(existsSync(`${p.injectionsLog}.1`));
      ok(!existsSync(p.injectionsLog));
      ok(existsSync(p.feedbackLog));
      ok(!existsSync(`${p.feedbackLog}.1`));
    });
  });
  it("rotates an oversized repeats.log", () => {
    withStore((store) => {
      const p = storePaths(store);
      writeFileSync(p.repeatsLog, "");
      truncateSync(p.repeatsLog, 1024 * 1024 + 1);
      rotateLogs(store);
      ok(existsSync(`${p.repeatsLog}.1`));
      ok(!existsSync(p.repeatsLog));
    });
  });
  it("returns immediately and leaves a FIFO alone", { timeout: 1000 }, () => {
    withStore((store) => {
      const p = storePaths(store);
      mkfifo(p.feedbackLog);
      rotateLogs(store);
      ok(!existsSync(`${p.feedbackLog}.1`));
    });
  });
});

describe("archive of evicted learnings", () => {
  const KEY = "github.com/a/b";
  const item = (n: number, over: Record<string, unknown> = {}) => ({
    id: `L-${n.toString(16).padStart(12, "0")}` as const,
    title: `title ${n}`,
    body: `body ${n}`,
    seen: 1,
    repos: [KEY],
    updated: "2026-10-01T00:00:00Z",
    extra: [] as Array<[string, string]>,
    ...over,
  });
  const active = (entries: ReturnType<typeof item>[]) => ({
    format: 2 as const,
    key: KEY,
    readOnly: false,
    entries,
  });
  const withRepos = (fn: (store: string) => void) =>
    withStore((store) => {
      mkdirSync(join(store, "repos"), { mode: 0o700 });
      fn(store);
    });

  it("puts a repo's archive under archive/ and common's in archive/common.md", () =>
    withStore((store) => {
      strictEqual(
        archiveFilePath(store, "common"),
        join(store, "archive", "common.md"),
      );
      strictEqual(
        archiveFilePath(store, KEY),
        join(store, "archive", repoFilePath(store, KEY).split("/").at(-1)!),
      );
    }));
  it("creates the archive in the normal format with the same header key, and appends in order", () =>
    withRepos((store) => {
      ok(appendToArchive(store, KEY, [item(1)]).ok);
      ok(appendToArchive(store, KEY, [item(2), item(3)]).ok);
      const read = readArchive(store, KEY);
      ok(read.ok);
      strictEqual(read.value.key, KEY);
      strictEqual(read.value.format, 2);
      deepStrictEqual(
        read.value.entries.map((e) => e.id),
        [item(1).id, item(2).id, item(3).id],
      );
    }));
  it("rewrites a format 1 archive as format 2 when appending", () =>
    withRepos((store) => {
      mkdirSync(join(store, "archive"), { mode: 0o700 });
      writeFileSync(
        archiveFilePath(store, KEY),
        `<!-- agent-learnings format: 1; key: ${KEY} -->\n\n# Learnings: ${KEY}\n\n## old\n<!-- id: L-0000000000f1; seen: 1; repos: ${KEY}; updated: 2026-09-01 -->\nbody\n`,
      );
      ok(appendToArchive(store, KEY, [item(2)]).ok);
      const text = readFileSync(archiveFilePath(store, KEY), "utf8");
      ok(text.startsWith("<!-- agent-learnings format: 2;"));
      ok(text.includes("updated: 2026-09-01T00:00:00Z"));
      const read = readArchive(store, KEY);
      ok(read.ok);
      strictEqual(read.value.entries.length, 2);
    }));
  it("keeps the earlier version when the same id is appended again", () =>
    withRepos((store) => {
      ok(appendToArchive(store, KEY, [item(1, { body: "first" })]).ok);
      ok(
        appendToArchive(store, KEY, [
          item(1, { body: "second" }),
          item(1, { body: "third" }),
        ]).ok,
      );
      const read = readArchive(store, KEY);
      ok(read.ok);
      strictEqual(read.value.entries.length, 1);
      strictEqual(read.value.entries[0]?.body, "first");
    }));
  it("returns an empty archive when none exists and creates nothing for zero entries", () =>
    withRepos((store) => {
      const read = readArchive(store, KEY);
      ok(read.ok);
      deepStrictEqual(read.value.entries, []);
      ok(appendToArchive(store, KEY, []).ok);
      strictEqual(existsSync(join(store, "archive")), false);
    }));
  it("refuses an archive directory that is a symlink out of the store", () =>
    withRepos((store) => {
      const outside = join(store, "..", "outside");
      mkdirSync(outside);
      symlinkSync(outside, join(store, "archive"));
      const r = appendToArchive(store, KEY, [item(1)]);
      strictEqual(r.ok, false);
      strictEqual(readArchive(store, KEY).ok, false);
      deepStrictEqual(readdirSync(outside), []);
    }));
  it("writes the archive first and leaves the active file untouched when the archive fails", () =>
    withRepos((store) => {
      ok(writeLearnings(store, active([item(1), item(2)])).ok);
      const before = readFileSync(repoFilePath(store, KEY), "utf8");
      const outside = join(store, "..", "outside2");
      mkdirSync(outside);
      symlinkSync(outside, join(store, "archive"));
      const r = writeLearningsWithArchive(store, active([item(2)]), [item(1)]);
      strictEqual(r.ok, false);
      strictEqual(readFileSync(repoFilePath(store, KEY), "utf8"), before);
    }));
  it("writes both on success, and behaves like writeLearnings when nothing was evicted", () =>
    withRepos((store) => {
      ok(writeLearningsWithArchive(store, active([item(2)]), [item(1)]).ok);
      const read = readArchive(store, KEY);
      ok(read.ok);
      strictEqual(read.value.entries[0]?.id, item(1).id);
      const live = readLearnings(store, KEY);
      ok(live.ok);
      deepStrictEqual(
        live.value.entries.map((e) => e.id),
        [item(2).id],
      );
      ok(writeLearningsWithArchive(store, active([item(2), item(3)]), []).ok);
      const again = readArchive(store, KEY);
      ok(again.ok);
      strictEqual(again.value.entries.length, 1);
    }));
  it("keeps the archive out of the repo listing: repos/ holds only active files", () =>
    withRepos((store) => {
      ok(writeLearningsWithArchive(store, active([item(2)]), [item(1)]).ok);
      strictEqual(readdirSync(join(store, "repos")).length, 1);
    }));
  it("treats a read-only (newer format) archive as a write failure", () =>
    withRepos((store) => {
      mkdirSync(join(store, "archive"), { mode: 0o700 });
      writeFileSync(
        archiveFilePath(store, KEY),
        `<!-- agent-learnings format: 99; key: ${KEY} -->\n\n# Learnings: ${KEY}\n`,
      );
      strictEqual(appendToArchive(store, KEY, [item(1)]).ok, false);
    }));
});
