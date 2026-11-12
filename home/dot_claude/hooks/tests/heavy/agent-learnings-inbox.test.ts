import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runGit } from "../../lib/run-git.ts";
import {
  drainInbox,
  writeInboxRequest,
} from "../../lib/agent-learnings/core/inbox.ts";
import {
  initStore,
  defaultStoreDir,
  readArchive,
  readLearnings,
  storePaths,
  writeLearnings,
} from "../../lib/agent-learnings/core/store.ts";
import {
  runLearningsCli,
  type RunLearningsCliDeps,
} from "../../cli/learnings.ts";
import {
  appendLedgerRecord,
  readLedger,
  revisionOf,
} from "../../lib/agent-learnings/core/votes.ts";

async function withStore(fn: (store: string) => Promise<void>): Promise<void> {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "agent-learnings-inbox-")),
  );
  try {
    const store = join(root, "agent-learnings");
    initStore(store, runGit);
    await fn(store);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const KEY = "github.com/foo/bar";

describe("Codex inbox votes through CLI writes", () => {
  const id = "L-000000000001" as const;
  const now = new Date("2026-11-08T00:00:00Z");
  const learning = {
    id,
    title: "common heading",
    body: "common body",
    seen: 1,
    repos: [KEY],
    updated: "2026-11-08T00:00:00Z",
    extra: [],
  };
  const withCli = (
    fn: (store: string, deps: RunLearningsCliDeps) => Promise<void>,
  ) =>
    withStore(async (store) => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), "al-inbox-cli-")));
      try {
        mkdirSync(join(home, ".local/share"), { recursive: true });
        symlinkSync(store, defaultStoreDir(home));
        const repo = join(home, "repo");
        execFileSync("git", ["init", "-q", repo]);
        execFileSync("git", [
          "-C",
          repo,
          "remote",
          "add",
          "origin",
          "https://github.com/foo/bar.git",
        ]);
        ok(
          writeLearnings(store, {
            format: 2,
            key: "common",
            readOnly: false,
            entries: [learning],
          }).ok,
        );
        await fn(store, {
          home,
          cwd: repo,
          now,
          readerEnv: undefined,
          isTty: false,
          agentEnv: true,
          sessionId: "claude-session",
          voteReader: "claude",
          lockWaitMs: 0,
          runGit,
          confirm: async () => false,
        });
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    });
  for (const threshold of [false, true])
    it(
      threshold
        ? "retires a common learning when add imports the second session vote"
        : "imports a Codex vote on add and commits its session evidence",
      () =>
        withCli(async (store, deps) => {
          if (threshold)
            strictEqual(
              (await runLearningsCli(["vote", id, "--fact=first event"], deps))
                .exitCode,
              0,
            );
          writeInboxRequest(
            store,
            {
              op: "vote",
              repoKey: null,
              target: id,
              rev: revisionOf(learning),
              fact: "observed event",
              session: "t1",
              reader: "codex",
            },
            now,
          );
          const added = await runLearningsCli(
            ["add", "--title=repo item", "--body=repo body"],
            deps,
          );
          strictEqual(added.exitCode, 0, added.stderr);
          const ledger = readLedger(store);
          ok(ledger.ok);
          const vote = ledger.records.find(
            (r) => r.kind === "vote" && r.reader === "codex",
          );
          ok(vote?.kind === "vote");
          strictEqual(vote.session, "t1");
          strictEqual(readdirSync(storePaths(store).inbox).length, 0);
          const log = execFileSync("git", [
            "-C",
            store,
            "log",
            "--format=%B",
          ]).toString();
          ok(log.includes(`vote ${id}`));
          ok(log.includes("fact (t1): observed event"));
          const retired = readLearnings(store, "retired");
          ok(retired.ok);
          strictEqual(
            retired.value.entries.some((e) => e.id === id),
            threshold,
          );
        }),
    );
  it("keeps inconsistent requests until human abandon, then imports them on the next write", () =>
    withCli(async (store, deps) => {
      for (const applyId of ["A-000000000001", "A-000000000002"] as const)
        ok(
          appendLedgerRecord(
            store,
            {
              v: 1,
              kind: "apply",
              id: applyId,
              target: id,
              action: "retire",
              by: "votes",
              before: learning,
              after: null,
              from: "common",
              to: "retired",
              evidence: [],
              at: now.toISOString(),
            },
            [],
          ).ok,
        );
      writeInboxRequest(
        store,
        {
          op: "vote",
          repoKey: null,
          target: id,
          rev: revisionOf(learning),
          fact: "observed event",
          session: "t1",
          reader: "codex",
        },
        now,
      );
      strictEqual(
        (
          await runLearningsCli(
            ["add", "--title=first item", "--body=repo body"],
            deps,
          )
        ).exitCode,
        0,
      );
      strictEqual(readdirSync(storePaths(store).inbox).length, 1);
      const abandoned = await runLearningsCli(["abandon"], {
        ...deps,
        isTty: true,
        agentEnv: false,
        confirm: async () => true,
      });
      strictEqual(abandoned.exitCode, 0, abandoned.stderr);
      strictEqual(
        (
          await runLearningsCli(
            ["add", "--title=second item", "--body=repo body"],
            deps,
          )
        ).exitCode,
        0,
      );
      strictEqual(readdirSync(storePaths(store).inbox).length, 0);
      const ledger = readLedger(store);
      ok(
        ledger.ok &&
          ledger.records.some((r) => r.kind === "vote" && r.session === "t1"),
      );
    }));
});

describe("inbox", () => {
  it("writes a request that drain applies and commits", () =>
    withStore(async (store) => {
      const id = writeInboxRequest(
        store,
        {
          op: "add",
          repoKey: KEY,
          title: "t",
          body: "codex で知った",
          reader: "codex",
        },
        new Date("2026-10-15T00:00:00Z"),
      );
      ok(/^R-[0-9a-f]{12}$/.test(id));
      const r = await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      strictEqual(r.applied, 1);
      const file = readLearnings(store, KEY);
      ok(file.ok && file.value.entries[0]?.body === "codex で知った");
      strictEqual(readdirSync(storePaths(store).inbox).length, 0);
    }));
  describe("until", () => {
    const NOW = new Date(2026, 9, 15, 23, 30); // ローカルの 2026-10-15 23:30
    const drainWith = (store: string, until: unknown) => {
      writeInboxRequest(
        store,
        {
          op: "add",
          repoKey: KEY,
          title: "t",
          body: "期限つきの学び",
          reader: "codex",
          until: until as string,
        },
        NOW,
      );
      return drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
        now: NOW,
      });
    };
    it("registers a future date and today, and keeps the until in the file", () =>
      withStore(async (store) => {
        const r = await drainWith(store, "2026-10-15");
        strictEqual(r.applied, 1);
        const file = readLearnings(store, KEY);
        ok(file.ok);
        deepStrictEqual(
          file.value.entries[0]?.extra.find(([k]) => k === "until"),
          ["until", "2026-10-15"],
        );
      }));
    for (const bad of ["2026-10-14", "2026-02-30", "", "tomorrow", 20261015]) {
      it(`rejects ${JSON.stringify(bad)} and registers nothing`, () =>
        withStore(async (store) => {
          const r = await drainWith(store, bad);
          strictEqual(r.rejected, 1);
          strictEqual(r.applied, 0);
          const file = readLearnings(store, KEY);
          ok(!file.ok || file.value.entries.length === 0);
        }));
    }
  });
  it("archives the entry evicted by an inbox add, in the same commit as the active file", () =>
    withStore(async (store) => {
      const full = Array.from({ length: 40 }, (_, i) => ({
        id: `L-${(0x100 + i).toString(16).padStart(12, "0")}`,
        title: `title ${i}`,
        body: `body ${i}`,
        seen: 5,
        repos: [KEY],
        updated: "2026-10-10T00:00:00Z",
        extra: [] as Array<[string, string]>,
      }));
      const oldest = { ...full[0]!, seen: 1, updated: "2026-01-01T00:00:00Z" };
      full[0] = oldest;
      ok(
        writeLearnings(store, {
          format: 2,
          key: KEY,
          readOnly: false,
          entries: full,
        }).ok,
      );
      writeInboxRequest(
        store,
        { op: "add", repoKey: KEY, title: "t", body: "b", reader: "codex" },
        new Date("2026-10-15T00:00:00Z"),
      );
      const r = await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      strictEqual(r.applied, 1);
      const archived = readArchive(store, KEY);
      ok(archived.ok);
      deepStrictEqual(archived.value.entries, [oldest]);
      const files = execFileSync("git", [
        "-C",
        store,
        "show",
        "--name-only",
        "--format=",
        "HEAD",
      ])
        .toString()
        .split("\n")
        .filter((l) => l !== "");
      ok(files.some((f) => f.startsWith("archive/")));
      ok(files.some((f) => f.startsWith("repos/")));
    }));
  it("moves invalid requests to rejected and never allows URLs", () =>
    withStore(async (store) => {
      writeInboxRequest(
        store,
        {
          op: "add",
          repoKey: KEY,
          title: "t",
          body: "https://e.com",
          reader: "codex",
        },
        new Date(),
      );
      const r = await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      strictEqual(r.rejected, 1);
      strictEqual(
        readdirSync(storePaths(store).rejected).filter((n) =>
          n.endsWith(".json"),
        ).length,
        1,
      );
    }));
  it("rejects requests whose repoKey fails the charset check, and records the reason", () =>
    withStore(async (store) => {
      writeInboxRequest(
        store,
        { op: "add", repoKey: "../x", title: "t", body: "b", reader: "codex" },
        new Date(),
      );
      const r = await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      strictEqual(r.rejected, 1);
      ok(
        readFileSync(
          join(storePaths(store).rejected, "reasons.log"),
          "utf8",
        ).includes('"reason":"invalid repoKey"'),
      );
    }));
  it("rejects forged requestId or reader, keeps unknown schemaVersion in the inbox", () =>
    withStore(async (store) => {
      const { inbox } = storePaths(store);
      writeFileSync(
        join(inbox, "1-R-000000000001.json"),
        JSON.stringify({
          schemaVersion: 1,
          requestId: "R-zzz",
          requestedAt: "x",
          op: "add",
          repoKey: KEY,
          title: "t",
          body: "b",
          reader: "codex",
        }),
      );
      writeFileSync(
        join(inbox, "2-R-000000000002.json"),
        JSON.stringify({
          schemaVersion: 1,
          requestId: "R-000000000002",
          requestedAt: "x",
          op: "add",
          repoKey: KEY,
          title: "t",
          body: "b",
          reader: "evil\nx",
        }),
      );
      writeFileSync(
        join(inbox, "3-R-000000000003.json"),
        JSON.stringify({ schemaVersion: 2, requestId: "R-000000000003" }),
      );
      const r = await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      strictEqual(r.rejected, 2);
      strictEqual(r.unknownVersion, 1);
      ok(existsSync(join(inbox, "3-R-000000000003.json")));
    }));
  it("ignores names that are not request files, such as temp files", () =>
    withStore(async (store) => {
      writeFileSync(
        join(storePaths(store).inbox, "5-R-000000000005.json.tmp.123"),
        "{",
      );
      const r = await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      strictEqual(r.rejected, 0);
    }));
  it("refuses to run when inbox is a symlink, leaving the target untouched", () =>
    withStore(async (store) => {
      const { inbox } = storePaths(store);
      const outside = realpathSync(
        mkdtempSync(join(tmpdir(), "agent-learnings-outside-")),
      );
      try {
        writeFileSync(join(outside, "9-R-000000000009.json"), "not json");
        rmSync(inbox, { recursive: true });
        symlinkSync(outside, inbox);
        const r = await drainInbox(store, {
          today: "2026-10-15",
          runGit,
          waitMs: 0,
          extraRedact: [],
        });
        strictEqual(r.unsafe, true);
        ok(existsSync(join(outside, "9-R-000000000009.json")));
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    }));
  it("rejects a FIFO and an oversized file without blocking", () =>
    withStore(async (store) => {
      const { inbox } = storePaths(store);
      execFileSync("mkfifo", [join(inbox, "6-R-000000000006.json")]);
      writeFileSync(join(inbox, "7-R-000000000007.json"), "x".repeat(9000));
      const r = await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      strictEqual(r.rejected, 2);
    }));
  it("does not let unknown-version files starve valid requests", () =>
    withStore(async (store) => {
      const { inbox } = storePaths(store);
      for (let i = 0; i < 51; i++) {
        const id = `R-${i.toString(16).padStart(12, "0")}`;
        writeFileSync(
          join(inbox, `0${i.toString().padStart(3, "0")}-${id}.json`),
          JSON.stringify({ schemaVersion: 2, requestId: id }),
        );
      }
      writeInboxRequest(
        store,
        { op: "add", repoKey: KEY, title: "valid", body: "b", reader: "codex" },
        new Date(9_999),
      );
      const r = await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      strictEqual(r.applied, 1);
      strictEqual(r.unknownVersion, 51);
    }));
  it("processes at most 50 requests per drain", () =>
    withStore(async (store) => {
      for (let i = 0; i < 55; i++) {
        writeInboxRequest(
          store,
          {
            op: "add",
            repoKey: KEY,
            title: `t${i}`,
            body: "b",
            reader: "codex",
          },
          new Date(1_000 + i),
        );
      }
      const r = await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      strictEqual(r.applied, 50);
      strictEqual(readdirSync(storePaths(store).inbox).length, 5);
    }));
  it("applies a remove request", () =>
    withStore(async (store) => {
      writeInboxRequest(
        store,
        { op: "add", repoKey: KEY, title: "t", body: "b", reader: "codex" },
        new Date(1),
      );
      await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      const file = readLearnings(store, KEY);
      ok(file.ok);
      const id = file.value.entries[0]?.id ?? "";
      writeInboxRequest(
        store,
        { op: "remove", repoKey: KEY, id, reader: "codex" },
        new Date(2),
      );
      const r = await drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
      strictEqual(r.applied, 1);
    }));
  describe("on", () => {
    const drain = (store: string) =>
      drainInbox(store, {
        today: "2026-10-15",
        runGit,
        waitMs: 0,
        extraRedact: [],
      });
    const send = (store: string, on?: string[]) =>
      writeInboxRequest(
        store,
        {
          op: "add",
          repoKey: KEY,
          title: "t",
          body: "b",
          reader: "codex",
          ...(on === undefined ? {} : { on }),
        },
        new Date(),
      );
    const reasons = (store: string): string =>
      readFileSync(join(storePaths(store).rejected, "reasons.log"), "utf8");
    const entries = (store: string) => {
      const file = readLearnings(store, KEY);
      ok(file.ok);
      return file.value.entries;
    };

    it("takes a request with a two-word cmd", () =>
      withStore(async (store) => {
        send(store, ["cmd:git commit"]);
        strictEqual((await drain(store)).applied, 1);
        deepStrictEqual(entries(store)[0]?.extra, [["on", "cmd:git commit"]]);
      }));
    it("takes a request with a broad on and records it in the commit body", () =>
      withStore(async (store) => {
        send(store, ["path:vite.config.ts", "cmd:git"]);
        strictEqual((await drain(store)).applied, 1);
        deepStrictEqual(entries(store)[0]?.extra, [
          ["on", "path:vite.config.ts/,cmd:git"],
        ]);
        const body = execFileSync(
          "git",
          ["-C", store, "log", "-1", "--format=%B"],
          {
            encoding: "utf8",
          },
        );
        ok(body.includes("on: path:vite.config.ts/,cmd:git"), body);
      }));
    it("never writes the value of a bad on into reasons.log", () =>
      withStore(async (store) => {
        send(store, ["\u001b[31mx"]);
        strictEqual((await drain(store)).rejected, 1);
        const log = reasons(store);
        ok(log.includes("bad-grammar"));
        ok(!log.includes("31mx") && !log.includes("u001b"));
      }));
    it("still takes a request without on", () =>
      withStore(async (store) => {
        send(store);
        strictEqual((await drain(store)).applied, 1);
        deepStrictEqual(entries(store)[0]?.extra, []);
      }));
  });
});

// ---- plan-2: 取り込んだ変更の journal が本文と同じ commit に入る -------------------
describe("inbox writes the capture journal", () => {
  it("records the imported request as a routed journal entry in the same commit", async () => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "agent-learnings-inbox-journal-")),
    );
    const home = join(root, "home");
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
        routes: [{ sourceRepo: "github.com/foo/bar", destination: "acme" }],
      }),
    );
    const storeDir = defaultStoreDir(home);
    try {
      ok(initStore(storeDir, runGit).ok);
      writeInboxRequest(
        storeDir,
        {
          op: "add",
          repoKey: KEY,
          title: "inbox からの学び",
          body: "同じ commit に journal を入れる",
          reader: "codex",
        },
        new Date("2026-11-08T00:00:00Z"),
      );
      const drained = await drainInbox(storeDir, {
        today: "2026-11-08T00:00:00Z",
        now: new Date("2026-11-08T00:00:00Z"),
        runGit,
        extraRedact: [],
        home,
      });
      strictEqual(drained.applied, 1);
      const { scanJournal } =
        await import("../../lib/agent-collection/journal.ts");
      const scanned = scanJournal(storeDir);
      ok(scanned.ok);
      deepStrictEqual(scanned.invalid, []);
      strictEqual(
        scanned.entries.length,
        1,
        "one journal entry per imported request",
      );
      const journal = scanned.entries[0];
      strictEqual(journal?.operation, "add");
      strictEqual(journal?.route.kind, "routed");
      const changed = execFileSync("git", [
        "-C",
        storeDir,
        "show",
        "--name-only",
        "--format=",
        "HEAD",
      ])
        .toString()
        .split("\n");
      ok(
        changed.includes(`collection-journal/${journal?.transactionId}.json`),
        "journal and body share the commit",
      );
      ok(changed.some((path) => path.startsWith("repos/")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
