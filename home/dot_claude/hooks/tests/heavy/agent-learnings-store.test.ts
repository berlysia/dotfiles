import { ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { runGit } from "../../lib/run-git.ts";
import {
  appendReadLog,
  captureRepoLearningsChange,
  commitStore,
  ensureStateDirs,
  initStore,
  readLearnings,
  repoFilePath,
  rotateLogs,
  storePaths,
  writeLearnings,
  type ShareEntryMutation,
} from "../../lib/agent-learnings/core/store.ts";
import { collectionJournalDir } from "../../lib/agent-collection/journal.ts";
import { writeSnapshot } from "../../lib/agent-collection/migrate.ts";
import { makeWithdrawEvent } from "../support/agent-collection-fixtures.ts";
import type { LearningEntry } from "../../lib/agent-learnings/core/learnings-file.ts";

const REPO_KEY = "github.com/foo/bar";

function withStore(fn: (store: string, root: string) => void): void {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "agent-learnings-store-")),
  );
  try {
    fn(join(root, "agent-learnings"), root);
  } finally {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
}

const makeEntry = (n: number, body = `body ${n}`): LearningEntry => ({
  id: `L-${n.toString(16).padStart(12, "0")}`,
  title: `title ${n}`,
  body,
  seen: 0,
  repos: [REPO_KEY],
  updated: "2026-10-15T00:00:00Z",
  extra: [],
});

const writeCollectorConfig = (home: string): void => {
  mkdirSync(join(home, ".config", "agent-collection"), { recursive: true });
  writeFileSync(
    join(home, ".config", "agent-collection", "config.json"),
    JSON.stringify({
      version: 1,
      learningsEnabled: true,
      authProfiles: {
        acme: {
          kind: "token-env",
          host: "github.com",
          expectedLogin: "octocat",
          tokenEnv: "ACME_GH_TOKEN",
        },
      },
      destinations: [
        {
          id: "acme",
          feedbackRepo: null,
          learningsRepo: "github.com/different-org/knowledge",
          authProfile: "acme",
        },
      ],
      routes: [{ sourceRepo: REPO_KEY, destination: "acme" }],
    }),
  );
};

const homeOf = (root: string): string => {
  const home = join(root, "home");
  writeCollectorConfig(home);
  return home;
};

const writeEntries = (store: string, entries: LearningEntry[]): void => {
  ok(
    writeLearnings(store, {
      format: 2,
      key: REPO_KEY,
      readOnly: false,
      entries,
    }).ok,
  );
};

const capture = (
  store: string,
  home: string,
  entry: LearningEntry,
  operation: ShareEntryMutation["operation"] = "add",
  move?: ShareEntryMutation["move"],
): string => {
  const captured = captureRepoLearningsChange({
    store,
    home,
    repoKey: REPO_KEY,
    runGit,
    mutations: [
      {
        entry,
        operation,
        ...(move === undefined ? {} : { move }),
      },
    ],
  });
  ok(captured.ok, JSON.stringify(captured));
  const transactionId = captured.transactionIds[0];
  ok(transactionId !== undefined);
  return transactionId;
};

const orphanPath = (store: string, transactionId: string): string =>
  join(storePaths(store).orphanJournals, `${transactionId}.json`);

const committedJournal = (store: string, transactionId: string): boolean => {
  const listed = execFileSync("git", [
    "-C",
    store,
    "ls-tree",
    "-r",
    "--name-only",
    "HEAD",
    "--",
    `collection-journal/${transactionId}.json`,
  ]).toString();
  return listed.trim() !== "";
};

describe("initStore", () => {
  it("creates a private git repo with defaults, idempotently", () => {
    withStore((store) => {
      ok(initStore(store, runGit).ok);
      ok(initStore(store, runGit).ok);
      strictEqual(statSync(store).mode & 0o777, 0o700);
      strictEqual(readFileSync(join(store, "no-promote"), "utf8"), "local/*\n");
      strictEqual(readFileSync(join(store, ".gitignore"), "utf8"), ".state/\n");
      ok(existsSync(join(store, ".git")));
      ok(existsSync(join(store, ".state", "codex", "inbox")));
    });
  });
});

describe("ensureStateDirs", () => {
  it("creates the queue directories at 0700, for new and existing stores", () => {
    withStore((store) => {
      ok(initStore(store, runGit).ok);
      const paths = storePaths(store);
      for (const dir of [
        paths.queue,
        paths.processing,
        paths.failed,
        paths.workerCwd,
      ]) {
        strictEqual(statSync(dir).mode & 0o777, 0o700);
      }
      rmSync(paths.queue, { recursive: true });
      ensureStateDirs(store);
      strictEqual(statSync(paths.queue).mode & 0o777, 0o700);
    });
  });
});

describe("readLearnings / writeLearnings", () => {
  it("returns an empty file for a new key and writes 0600", () => {
    withStore((store) => {
      initStore(store, runGit);
      const r = readLearnings(store, "github.com/a/b");
      ok(r.ok);
      strictEqual(r.value.entries.length, 0);
      ok(writeLearnings(store, r.value).ok);
      strictEqual(
        statSync(repoFilePath(store, "github.com/a/b")).mode & 0o777,
        0o600,
      );
    });
  });
  it("refuses a symlinked repo file", () => {
    withStore((store) => {
      initStore(store, runGit);
      const target = join(store, "elsewhere.md");
      writeFileSync(target, "x");
      symlinkSync(target, repoFilePath(store, "github.com/a/b"));
      strictEqual(readLearnings(store, "github.com/a/b").ok, false);
    });
  });
  it("refuses when repos/ itself is a symlink", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      rmSync(join(store, "repos"), { recursive: true });
      mkdirSync(join(root, "outside"));
      symlinkSync(join(root, "outside"), join(store, "repos"));
      strictEqual(readLearnings(store, "github.com/a/b").ok, false);
    });
  });
});

describe("commitStore", () => {
  it("commits with a fixed author, reports nothing-to-commit, and ignores gpgsign", () => {
    withStore((store) => {
      initStore(store, runGit);
      execFileSync("git", ["-C", store, "config", "commit.gpgsign", "true"]);
      const r = readLearnings(store, "github.com/a/b");
      ok(r.ok);
      writeLearnings(store, r.value);
      const first = commitStore(store, "learnings: test", runGit);
      ok(first.ok && first.committed);
      const second = commitStore(store, "learnings: again", runGit);
      ok(second.ok && !second.committed);
      const log = execFileSync("git", [
        "-C",
        store,
        "log",
        "--format=%an %s",
      ]).toString();
      ok(log.includes("agent-learnings learnings: test"));
    });
  });
});

describe("appendReadLog", () => {
  it("appends one JSON line with an ISO-8601 UTC timestamp", () => {
    withStore((store) => {
      initStore(store, runGit);
      const path = join(store, ".state", "reads.log");
      appendReadLog(path, {
        at: new Date("2026-10-15T01:02:03Z"),
        reader: "codex",
        repoKey: "github.com/a/b",
      });
      strictEqual(
        readFileSync(path, "utf8"),
        '{"at":"2026-10-15T01:02:03.000Z","reader":"codex","repoKey":"github.com/a/b"}\n',
      );
    });
  });
  it("normalizes unknown readers and swallows write failures", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const path = join(store, ".state", "reads.log");
      appendReadLog(path, {
        at: new Date(),
        reader: "evil\nreader",
        repoKey: "github.com/a/b",
      });
      ok(readFileSync(path, "utf8").includes('"reader":"unknown"'));
      chmodSync(join(store, ".state"), 0o500);
      appendReadLog(join(store, ".state", "x", "reads.log"), {
        at: new Date(),
        reader: "claude",
        repoKey: "k/a",
      });
      chmodSync(join(store, ".state"), 0o700);
      ok(root.length > 0);
    });
  });
});

describe("log rotation", () => {
  it("appendReadLog never rotates; rotateLogs rotates the three logs over 1MB", () => {
    withStore((store) => {
      initStore(store, runGit);
      const paths = storePaths(store);
      const big = 1024 * 1024 + 1;
      for (const path of [paths.runsLog, paths.readsLog, paths.codexReadsLog]) {
        writeFileSync(path, "");
        truncateSync(path, big);
      }
      appendReadLog(paths.readsLog, {
        at: new Date(),
        reader: "claude",
        repoKey: "github.com/a/b",
      });
      ok(!existsSync(`${paths.readsLog}.1`));
      rotateLogs(store);
      for (const path of [paths.runsLog, paths.readsLog, paths.codexReadsLog]) {
        ok(existsSync(`${path}.1`), path);
        ok(!existsSync(path), path);
      }
    });
  });
  it("leaves small logs alone", () => {
    withStore((store) => {
      initStore(store, runGit);
      const paths = storePaths(store);
      writeFileSync(paths.runsLog, "x\n");
      rotateLogs(store);
      ok(existsSync(paths.runsLog));
      ok(!existsSync(`${paths.runsLog}.1`));
    });
  });
});

describe("orphan journal sweep", () => {
  it("moves an orphan whose localId is missing and does not commit it", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const home = homeOf(root);
      const transactionId = capture(store, home, makeEntry(1));

      const committed = commitStore(store, "learnings: commit", runGit);
      ok(committed.ok);
      strictEqual(committed.committed, false);
      ok(existsSync(orphanPath(store, transactionId)));
      strictEqual(
        existsSync(join(collectionJournalDir(store), `${transactionId}.json`)),
        false,
      );
      strictEqual(committedJournal(store, transactionId), false);
    });
  });

  it("moves an orphan whose payloadHash differs from the work tree", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const home = homeOf(root);
      const entry = makeEntry(1, "A");
      const transactionId = capture(store, home, entry);
      writeEntries(store, [{ ...entry, body: "B" }]);

      const committed = commitStore(store, "learnings: commit", runGit);
      ok(committed.ok);
      ok(committed.committed);
      ok(existsSync(orphanPath(store, transactionId)));
      strictEqual(committedJournal(store, transactionId), false);
    });
  });

  it("keeps and commits a journal whose body matches", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const home = homeOf(root);
      const entry = makeEntry(1);
      const transactionId = capture(store, home, entry);
      writeEntries(store, [entry]);

      const committed = commitStore(store, "learnings: commit", runGit);
      ok(committed.ok);
      ok(committed.committed);
      strictEqual(existsSync(orphanPath(store, transactionId)), false);
      ok(committedJournal(store, transactionId));
    });
  });

  it("moves a remove journal while the entry is still present", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const home = homeOf(root);
      const entry = makeEntry(1);
      writeEntries(store, [entry]);
      ok(commitStore(store, "learnings: seed", runGit).ok);
      const transactionId = capture(store, home, entry, "remove");

      const committed = commitStore(store, "learnings: commit", runGit);
      ok(committed.ok);
      ok(existsSync(orphanPath(store, transactionId)));
      strictEqual(committedJournal(store, transactionId), false);
    });
  });

  it("keeps a withdraw journal that has a proposal snapshot", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const home = homeOf(root);
      const entry = makeEntry(1);
      writeEntries(store, [entry]);
      ok(commitStore(store, "learnings: seed", runGit).ok);
      const transactionId = capture(store, home, entry, "remove");
      const head = execFileSync("git", ["-C", store, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      ok(
        writeSnapshot(
          store,
          transactionId,
          makeWithdrawEvent({ sourceCommit: head }),
        ).ok,
      );

      const committed = commitStore(store, "learnings: commit", runGit);
      ok(committed.ok);
      ok(committed.committed);
      strictEqual(existsSync(orphanPath(store, transactionId)), false);
      ok(committedJournal(store, transactionId));
    });
  });

  it("keeps an unrouted evict journal", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const home = homeOf(root);
      const transactionId = capture(store, home, makeEntry(1), "evict", {
        fromRepoKey: REPO_KEY,
        toRepoKey: "archive",
      });

      const committed = commitStore(store, "learnings: commit", runGit);
      ok(committed.ok);
      ok(committed.committed);
      strictEqual(existsSync(orphanPath(store, transactionId)), false);
      ok(committedJournal(store, transactionId));
    });
  });

  it("keeps a committed journal after its body entry is removed", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const home = homeOf(root);
      const entry = makeEntry(1);
      const transactionId = capture(store, home, entry);
      writeEntries(store, [entry]);
      ok(commitStore(store, "learnings: commit", runGit).ok);

      writeEntries(store, []);
      const committed = commitStore(store, "learnings: remove body", runGit);
      ok(committed.ok);
      ok(committed.committed);
      ok(
        existsSync(join(collectionJournalDir(store), `${transactionId}.json`)),
      );
      ok(committedJournal(store, transactionId));
    });
  });

  it("keeps the journal when the body file cannot be parsed, and still commits", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const home = homeOf(root);
      const transactionId = capture(store, home, makeEntry(1));
      writeFileSync(
        repoFilePath(store, REPO_KEY),
        `<!-- agent-learnings format: 2; key: ${REPO_KEY} -->\n\nnot a title\n`,
      );

      const committed = commitStore(store, "learnings: commit", runGit);
      ok(committed.ok);
      ok(committed.committed);
      strictEqual(existsSync(orphanPath(store, transactionId)), false);
      ok(
        existsSync(join(collectionJournalDir(store), `${transactionId}.json`)),
      );
      ok(committedJournal(store, transactionId));
    });
  });

  it("logs exactly one line per moved journal", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const home = homeOf(root);
      const transactionId = capture(store, home, makeEntry(1));

      ok(commitStore(store, "learnings: commit", runGit).ok);
      const lines = readFileSync(storePaths(store).orphanJournalsLog, "utf8")
        .split("\n")
        .filter((line) => line !== "");
      strictEqual(lines.length, 1);
      const record = JSON.parse(lines[0] ?? "{}");
      strictEqual(record.transactionId, transactionId);
      strictEqual(record.reason, "payload-missing");
    });
  });

  it("initStore on an existing store with an orphan journal does not move it", () => {
    withStore((store, root) => {
      initStore(store, runGit);
      const home = homeOf(root);
      const transactionId = capture(store, home, makeEntry(1));
      ok(
        existsSync(join(collectionJournalDir(store), `${transactionId}.json`)),
      );

      rmSync(join(store, ".git"), { recursive: true, force: true });
      ok(initStore(store, runGit).ok);

      ok(
        existsSync(join(collectionJournalDir(store), `${transactionId}.json`)),
      );
      strictEqual(existsSync(orphanPath(store, transactionId)), false);
      ok(committedJournal(store, transactionId));
    });
  });
});
