import { deepStrictEqual, ok, strictEqual } from "node:assert";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import {
  runLearningsCli,
  type RunLearningsCliDeps,
} from "../../cli/learnings.ts";
import {
  parseLearningsFile,
  serializeLearningsFile,
} from "../../lib/agent-learnings/core/learnings-file.ts";
import { writeInboxRequest } from "../../lib/agent-learnings/core/inbox.ts";
import {
  appendRunLog,
  enqueueJob,
} from "../../lib/agent-learnings/core/queue.ts";

import {
  readArchive,
  readLearnings,
  storePaths,
  writeLearnings,
} from "../../lib/agent-learnings/core/store.ts";
import { store, withEnv } from "../support/agent-learnings-cli-fixture.ts";

describe("runLearningsCli", () => {
  it("show prints nothing and exits 0 before init", () =>
    withEnv(async (deps) => {
      const r = await runLearningsCli(["show"], deps);
      strictEqual(r.exitCode, 0);
      strictEqual(r.stdout, "");
    }));
  describe("add provenance", () => {
    const addedExtra = async (
      deps: Parameters<typeof runLearningsCli>[1],
      extra: string[],
    ) => {
      const r = await runLearningsCli(
        ["add", "--title=t", "--body=b を使う", ...extra],
        deps,
      );
      strictEqual(r.exitCode, 0, r.stderr);
      const file = readLearnings(store(deps), "github.com/foo/bar");
      ok(file.ok);
      return file.value.entries[0];
    };
    it("writes updated as a UTC time to the second, src from the Claude session id and why from --why", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const e = await addedExtra(
          {
            ...deps,
            voteReader: "claude",
            sessionId: "1a2b3c4d-0000-4000-8000-000000000000",
          },
          ["--why=saw it; twice"],
        );
        strictEqual(e?.updated, "2026-10-15T00:00:00Z");
        deepStrictEqual(e?.extra, [
          ["src", "1a2b3c4d"],
          ["why", "saw it、twice"],
        ]);
      }));
    it("leaves no source without a Claude session id and no --why", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const e = await addedExtra(deps, []);
        deepStrictEqual(e?.extra, []);
      }));
    it("ignores a Codex thread id", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const e = await addedExtra(
          {
            ...deps,
            voteReader: "codex",
            sessionId: "1a2b3c4d-0000-4000-8000-000000000000",
          },
          [],
        );
        deepStrictEqual(e?.extra, []);
      }));
  });
  it("add prints an id, show renders it, reads.log records the reader", () =>
    withEnv(async (deps) => {
      strictEqual((await runLearningsCli(["init"], deps)).exitCode, 0);
      const add = await runLearningsCli(
        ["add", "--title", "t", "--body=b を使う"],
        deps,
      );
      strictEqual(add.exitCode, 0);
      ok(/^L-[0-9a-f]{12}\n$/.test(add.stdout));
      const show = await runLearningsCli(["show", "--reader", "codex"], deps);
      ok(show.stdout.includes("b を使う"));
      ok(
        readFileSync(
          join(store(deps), ".state/codex/reads.log"),
          "utf8",
        ).includes('"reader":"codex"'),
      );
      const log = execFileSync("git", [
        "-C",
        store(deps),
        "log",
        "-1",
        "--format=%B",
      ]).toString();
      ok(log.includes(`add ${add.stdout.trim()}: manual add`));
    }));
  it(
    "show --cwd reads another repo, and still exits 0 when reads.log cannot be written",
    { skip: process.getuid?.() === 0 },
    () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        await runLearningsCli(["add", "--title", "t", "--body", "b"], deps);
        chmodSync(join(store(deps), ".state"), 0o500);
        const r = await runLearningsCli(["show", "--cwd", deps.cwd], {
          ...deps,
          cwd: deps.home,
        });
        chmodSync(join(store(deps), ".state"), 0o700);
        strictEqual(r.exitCode, 0);
        ok(r.stdout.includes("b"));
      }),
  );
  it("add rejects invalid text with exit 1, remove unknown id exits 1", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      strictEqual(
        (await runLearningsCli(["add", "--title", "#x", "--body", "b"], deps))
          .exitCode,
        1,
      );
      strictEqual(
        (await runLearningsCli(["remove", "L-ffffffffffff"], deps)).exitCode,
        1,
      );
    }));
  it("agents without a TTY cannot use --common, URLs, rekey or init", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      const agent = { ...deps, isTty: false };
      strictEqual(
        (
          await runLearningsCli(
            ["add", "--common", "--title", "c", "--body", "b"],
            agent,
          )
        ).exitCode,
        1,
      );
      strictEqual(
        (
          await runLearningsCli(
            ["add", "--title", "u", "--body", "https://e.com"],
            agent,
          )
        ).exitCode,
        1,
      );
      strictEqual(
        (
          await runLearningsCli(
            ["rekey", "github.com/foo/bar", "github.com/foo/baz"],
            agent,
          )
        ).exitCode,
        1,
      );
      strictEqual((await runLearningsCli(["init"], agent)).exitCode, 1);
      strictEqual(
        (await runLearningsCli(["add", "--title", "a", "--body", "ok"], agent))
          .exitCode,
        0,
      );
    }));
  it("remove finds ids in common.md too", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      const id = (
        await runLearningsCli(
          ["add", "--common", "--title", "c", "--body", "b"],
          deps,
        )
      ).stdout.trim();
      strictEqual((await runLearningsCli(["remove", id], deps)).exitCode, 0);
    }));
  it("add and remove refuse a read-only file with exit 1", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      const path = (await runLearningsCli(["path"], deps)).stdout.trim();
      writeFileSync(
        path,
        "<!-- agent-learnings format: 2; key: github.com/foo/bar -->\n",
      );
      strictEqual(
        (await runLearningsCli(["add", "--title", "t", "--body", "b"], deps))
          .exitCode,
        1,
      );
    }));
  it("returns 2 when the lock is held by a live process", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      writeFileSync(
        join(store(deps), ".state/lock"),
        `${process.pid} ${Date.now()}`,
      );
      strictEqual(
        (await runLearningsCli(["add", "--title", "t", "--body", "b"], deps))
          .exitCode,
        2,
      );
    }));
  it("applies a pending inbox request on the next add without waiting on its own lock", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      writeInboxRequest(
        store(deps),
        {
          op: "add",
          repoKey: "github.com/foo/bar",
          title: "from inbox",
          body: "b",
          reader: "codex",
        },
        new Date(),
      );
      strictEqual(
        (
          await runLearningsCli(["add", "--title", "t", "--body", "b"], {
            ...deps,
            lockWaitMs: 10_000,
          })
        ).exitCode,
        0,
      );
      ok((await runLearningsCli(["show"], deps)).stdout.includes("from inbox"));
    }));
  it("refuses add and remove on a read-only file, add outside a repo, and allows add --common outside a repo for a human", () =>
    withEnv(async (deps, root) => {
      await runLearningsCli(["init"], deps);
      const id = (
        await runLearningsCli(["add", "--title", "t", "--body", "b"], deps)
      ).stdout.trim();
      const path = (await runLearningsCli(["path"], deps)).stdout.trim();
      writeFileSync(
        path,
        "<!-- agent-learnings format: 2; key: github.com/foo/bar -->\n",
      );
      strictEqual(
        (await runLearningsCli(["add", "--title", "t2", "--body", "b"], deps))
          .exitCode,
        1,
      );
      strictEqual((await runLearningsCli(["remove", id], deps)).exitCode, 1);
      mkdirSync(join(root, "plain"));
      const outside = { ...deps, cwd: join(root, "plain") };
      strictEqual(
        (await runLearningsCli(["add", "--title", "t", "--body", "b"], outside))
          .exitCode,
        1,
      );
      const commonId = (
        await runLearningsCli(
          ["add", "--common", "--title", "c", "--body", "b"],
          outside,
        )
      ).stdout.trim();
      ok(/^L-[0-9a-f]{12}$/.test(commonId));
      ok((await runLearningsCli(["show"], deps)).stdout.includes("c: b"));
      const removal = await runLearningsCli(["remove", commonId], outside);
      strictEqual(removal.exitCode, 0);
      const commonFile = parseLearningsFile(
        readFileSync(join(store(outside), "common.md"), "utf8"),
      );
      const retiredFile = parseLearningsFile(
        readFileSync(join(store(outside), "retired.md"), "utf8"),
      );
      ok(commonFile.ok && retiredFile.ok);
      ok(!commonFile.value.entries.some((entry) => entry.id === commonId));
      ok(retiredFile.value.entries.some((entry) => entry.id === commonId));
    }));
  it("rejects human-only operations when an agent environment variable is present, even with a TTY", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      const agentWithPty = { ...deps, isTty: true, agentEnv: true };
      strictEqual(
        (
          await runLearningsCli(
            ["add", "--common", "--title", "c", "--body", "b"],
            agentWithPty,
          )
        ).exitCode,
        1,
      );
    }));
  it(
    "falls back to the inbox when the store is not writable",
    { skip: process.getuid?.() === 0 },
    () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        chmodSync(join(store(deps), ".state"), 0o500);
        chmodSync(join(store(deps), ".state/codex"), 0o700);
        const r = await runLearningsCli(
          ["add", "--title", "t", "--body", "b"],
          { ...deps, isTty: false },
        );
        chmodSync(join(store(deps), ".state"), 0o700);
        strictEqual(r.exitCode, 0);
        ok(/^R-[0-9a-f]{12}\n$/.test(r.stdout));
      }),
  );
  it("path succeeds in a repo and exits 1 in a non-git directory", () =>
    withEnv(async (deps, root) => {
      strictEqual((await runLearningsCli(["path"], deps)).exitCode, 0);
      mkdirSync(join(root, "plain"));
      strictEqual(
        (await runLearningsCli(["path"], { ...deps, cwd: join(root, "plain") }))
          .exitCode,
        1,
      );
    }));
  it("status reports inbox, unpushed and reader counts", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      await runLearningsCli(["show", "--reader", "codex"], deps);
      const r = await runLearningsCli(["status"], deps);
      strictEqual(r.exitCode, 0);
      ok(r.stdout.includes("inbox: 0"));
      ok(r.stdout.includes("codex: 1"));
      ok(r.stdout.includes("remote"));
    }));
  it("rekey moves the file and rewrites keys everywhere, refusing an existing target", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      await runLearningsCli(["add", "--title", "t", "--body", "b"], deps);
      // common.md に旧キーを repos に持つ項目を置く（plan-3 の昇格で起きる形を手で作る）
      writeFileSync(
        join(store(deps), "common.md"),
        "<!-- agent-learnings format: 1; key: common -->\n\n# Learnings: common\n\n## c\n<!-- id: L-0000000000c1; seen: 2; repos: github.com/foo/bar,github.com/x/y; updated: 2026-10-01 -->\nbody\n",
      );
      const retired =
        "<!-- agent-learnings format: 1; key: retired -->\n\n# Learnings: retired\n\n## r\n<!-- id: L-0000000000c2; seen: 1; repos: github.com/foo/bar; updated: 2026-10-01 -->\nbody\n";
      writeFileSync(join(store(deps), "retired.md"), retired);
      const r = await runLearningsCli(
        ["rekey", "github.com/foo/bar", "github.com/foo/baz"],
        deps,
      );
      strictEqual(r.exitCode, 0);
      const moved = readFileSync(r.stdout.trim(), "utf8");
      ok(
        moved.includes("key: github.com/foo/baz") &&
          moved.includes("# Learnings: github.com/foo/baz"),
      );
      ok(moved.includes("repos: github.com/foo/baz;"));
      const common = readFileSync(join(store(deps), "common.md"), "utf8");
      ok(!common.includes("github.com/foo/bar"));
      strictEqual(
        readFileSync(join(store(deps), "retired.md"), "utf8"),
        retired,
      );
      strictEqual(
        (
          await runLearningsCli(
            ["rekey", "github.com/foo/baz", "github.com/foo/baz"],
            deps,
          )
        ).exitCode,
        1,
      );
    }));
  it("rekey says which key is wrong and what shape a key has", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      await runLearningsCli(["add", "--title", "t", "--body", "b"], deps);
      const usage = await runLearningsCli(["rekey"], deps);
      ok(usage.stderr.includes("host/owner/repo"));

      // `path` prints a file name; passing it back is the likely mistake
      const path = (await runLearningsCli(["path"], deps)).stdout.trim();
      const fileName = await runLearningsCli(
        ["rekey", path.slice(path.lastIndexOf("/") + 1), "github.com/foo/baz"],
        deps,
      );
      strictEqual(fileName.exitCode, 1);
      ok(fileName.stderr.includes("<old>"));
      ok(fileName.stderr.includes("ファイル名"));
      ok(fileName.stderr.includes("github.com/foo/bar"));

      const badNew = await runLearningsCli(
        ["rekey", "github.com/foo/bar", "baz"],
        deps,
      );
      strictEqual(badNew.exitCode, 1);
      ok(badNew.stderr.includes("<new>"));
      ok(badNew.stderr.includes("host/owner/repo"));

      const same = await runLearningsCli(
        ["rekey", "github.com/foo/bar", "github.com/foo/bar"],
        deps,
      );
      strictEqual(same.exitCode, 1);
      ok(same.stderr.includes("同じ"));
    }));
  it("status reports queue counts and the worker's recent results", () =>
    withEnv(async (deps) => {
      strictEqual((await runLearningsCli(["init"], deps)).exitCode, 0);
      const sessionId = "0f0e0d0c-0000-4000-8000-000000000001";
      enqueueJob(
        store(deps),
        {
          sessionId,
          transcriptPath: "/t.jsonl",
          cwd: "/c",
          repoKey: "github.com/foo/bar",
          reason: "other",
        },
        deps.now,
      );
      appendRunLog(store(deps), {
        schemaVersion: 1,
        at: "2026-10-14T00:00:00.000Z",
        sessionId,
        result: "rejected",
        opsApplied: 0,
        opsDropped: 0,
        reason: "response rejected",
      });
      const r = await runLearningsCli(["status"], deps);
      strictEqual(r.exitCode, 0);
      ok(r.stdout.includes("queue: 1"), r.stdout);
      ok(r.stdout.includes("rejected 1"), r.stdout);
    }));

  describe("archive of evicted learnings", () => {
    const REPO_KEY = "github.com/foo/bar";
    const full40 = (base: number) => {
      const entries = Array.from({ length: 40 }, (_, i) => ({
        id: `L-${(base + i).toString(16).padStart(12, "0")}` as const,
        title: `synthetic ${base + i}`,
        body: `synthetic body ${i}`,
        seen: 5,
        repos: [REPO_KEY],
        updated: "2026-10-10T00:00:00Z",
        extra: [] as Array<[string, string]>,
      }));
      const oldest = {
        ...entries[0]!,
        seen: 1,
        updated: "2026-01-01T00:00:00Z",
      };
      entries[0] = oldest;
      return { entries, oldest };
    };
    const lastFiles = (deps: RunLearningsCliDeps): string[] =>
      execFileSync("git", [
        "-C",
        store(deps),
        "show",
        "--name-only",
        "--format=",
        "HEAD",
      ])
        .toString()
        .split("\n")
        .filter((l) => l !== "");

    it("add past the cap moves the evicted entry to archive in the same commit", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const { entries, oldest } = full40(0x300);
        ok(
          writeLearnings(store(deps), {
            format: 2,
            key: REPO_KEY,
            readOnly: false,
            entries,
          }).ok,
        );
        const r = await runLearningsCli(
          ["add", "--title", "new one", "--body", "new body"],
          deps,
        );
        strictEqual(r.exitCode, 0, r.stderr);
        const archived = readArchive(store(deps), REPO_KEY);
        ok(archived.ok);
        deepStrictEqual(archived.value.entries, [oldest]);
        const files = lastFiles(deps);
        ok(files.some((f) => f.startsWith("archive/")));
        ok(files.some((f) => f.startsWith("repos/")));
      }));
    it("a manual promote into a full common archives the evicted common entry in the same commit", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const { entries, oldest } = full40(0x400);
        ok(
          writeLearnings(store(deps), {
            format: 2,
            key: "common",
            readOnly: false,
            entries,
          }).ok,
        );
        const id = (
          await runLearningsCli(
            ["add", "--title", "cp flag", "--body", "update=none keeps files"],
            deps,
          )
        ).stdout.trim();
        const r = await runLearningsCli(["promote", id], {
          ...deps,
          confirm: async () => true,
        });
        strictEqual(r.exitCode, 0, r.stderr);
        const archived = readArchive(store(deps), "common");
        ok(archived.ok);
        deepStrictEqual(archived.value.entries, [oldest]);
        const files = lastFiles(deps);
        ok(files.includes("archive/common.md"));
        ok(files.includes("common.md"));
      }));
  });
  describe("promote", () => {
    const addOne = async (
      deps: RunLearningsCliDeps,
      body = "update=none keeps files",
    ): Promise<string> =>
      (
        await runLearningsCli(
          ["add", "--title", "cp flag", "--body", body],
          deps,
        )
      ).stdout.trim();
    const entryIds = (path: string): string[] => {
      const parsed = parseLearningsFile(readFileSync(path, "utf8"));
      return parsed.ok ? parsed.value.entries.map((e) => e.id) : [];
    };
    const paths = async (deps: RunLearningsCliDeps) => ({
      repo: (await runLearningsCli(["path"], deps)).stdout.trim(),
      common: (await runLearningsCli(["path", "--common"], deps)).stdout.trim(),
    });

    it("moves a repo entry to common.md after a y confirmation and commits once", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const id = await addOne(deps);
        const messages: string[] = [];
        const r = await runLearningsCli(["promote", id], {
          ...deps,
          confirm: async (message) => {
            messages.push(message);
            return true;
          },
        });
        strictEqual(r.exitCode, 0);
        ok(/^L-[0-9a-f]{12}\n$/.test(r.stdout));
        const commonId = r.stdout.trim();
        const p = await paths(deps);
        deepStrictEqual(entryIds(p.repo), []);
        deepStrictEqual(entryIds(p.common), [commonId]);
        strictEqual(messages.length, 1);
        ok(messages[0]?.includes("update=none keeps files"));
        const log = execFileSync("git", [
          "-C",
          store(deps),
          "log",
          "-1",
          "--format=%s",
        ])
          .toString()
          .trim();
        strictEqual(
          log,
          `learnings: promote ${id} -> ${commonId} (github.com/foo/bar)`,
        );
      }));
    it("rejects a manual promotion whose heading is retired", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const id = await addOne(deps);
        writeFileSync(
          join(store(deps), "retired.md"),
          serializeLearningsFile({
            format: 2,
            key: "retired",
            readOnly: false,
            entries: [
              {
                id: "L-000000000099",
                title: "cp flag",
                body: "an earlier retired rule",
                seen: 1,
                repos: [],
                updated: "2026-11-08T00:00:00Z",
                extra: [
                  ["retired", "2026-11-08"],
                  ["by", "human"],
                ],
              },
            ],
          }),
        );
        let asked = false;
        const r = await runLearningsCli(["promote", id], {
          ...deps,
          confirm: async () => {
            asked = true;
            return true;
          },
        });
        strictEqual(r.exitCode, 1);
        ok(r.stderr.includes("引退済み・置き換え済みと同じ見出し"));
        strictEqual(asked, false);
        deepStrictEqual(entryIds((await paths(deps)).repo), [id]);
      }));
    it("warns about a repo name part in the text but still asks", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const id = await addOne(deps, "this is what we do in foo");
        const messages: string[] = [];
        const r = await runLearningsCli(["promote", id], {
          ...deps,
          confirm: async (message) => {
            messages.push(message);
            return true;
          },
        });
        strictEqual(r.exitCode, 0);
        ok(messages[0]?.includes("repo 名"));
      }));
    it("changes nothing and exits 1 when the answer is not y", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const id = await addOne(deps);
        const head = execFileSync("git", [
          "-C",
          store(deps),
          "rev-parse",
          "HEAD",
        ]).toString();
        const r = await runLearningsCli(["promote", id], {
          ...deps,
          confirm: async () => false,
        });
        strictEqual(r.exitCode, 1);
        deepStrictEqual(entryIds((await paths(deps)).repo), [id]);
        strictEqual(
          execFileSync("git", [
            "-C",
            store(deps),
            "rev-parse",
            "HEAD",
          ]).toString(),
          head,
        );
      }));
    it("is human-only: no TTY or an agent environment exits 1 without asking", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const id = await addOne(deps);
        let asked = 0;
        const confirm = async () => {
          asked += 1;
          return true;
        };
        for (const over of [{ isTty: false }, { agentEnv: true }]) {
          const r = await runLearningsCli(["promote", id], {
            ...deps,
            ...over,
            confirm,
          });
          strictEqual(r.exitCode, 1);
        }
        strictEqual(asked, 0);
        deepStrictEqual(entryIds((await paths(deps)).repo), [id]);
      }));
    it("exits 1 for an unknown id and for an id that lives in common.md", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const commonId = (
          await runLearningsCli(
            ["add", "--common", "--title", "c", "--body", "b"],
            deps,
          )
        ).stdout.trim();
        strictEqual(
          (await runLearningsCli(["promote", "L-ffffffffffff"], deps)).exitCode,
          1,
        );
        strictEqual(
          (await runLearningsCli(["promote", commonId], deps)).exitCode,
          1,
        );
        strictEqual(
          (await runLearningsCli(["promote", "R-1"], deps)).exitCode,
          1,
        );
      }));
    it("exits 1 when the current repo matches no-promote", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const id = await addOne(deps);
        writeFileSync(
          join(store(deps), "no-promote"),
          "local/*\ngithub.com/foo/*\n",
        );
        const r = await runLearningsCli(["promote", id], deps);
        strictEqual(r.exitCode, 1);
        deepStrictEqual(entryIds((await paths(deps)).repo), [id]);
      }));
    it("exits 2 when a live process holds the lock", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        const id = await addOne(deps);
        writeFileSync(
          join(store(deps), ".state/lock"),
          `${process.pid} ${Date.now()}`,
        );
        strictEqual((await runLearningsCli(["promote", id], deps)).exitCode, 2);
      }));
    it("status says promotion is stopped when no-promote is oversized", () =>
      withEnv(async (deps) => {
        await runLearningsCli(["init"], deps);
        writeFileSync(
          join(store(deps), "no-promote"),
          `# ${"x".repeat(17 * 1024)}`,
        );
        const r = await runLearningsCli(["status"], deps);
        strictEqual(r.exitCode, 0);
        ok(
          r.stdout
            .split("\n")
            .some(
              (l) => l.startsWith("no-promote:") && l.includes("昇格しない"),
            ),
        );
        writeFileSync(join(store(deps), "no-promote"), "local/*\n");
        ok(
          !(await runLearningsCli(["status"], deps)).stdout.includes(
            "no-promote:",
          ),
        );
      }));
  });
});

const CLI_PATH = join(import.meta.dirname, "../../cli/learnings.ts");

const entryCount = (path: string): number => {
  const parsed = parseLearningsFile(readFileSync(path, "utf8"));
  return parsed.ok ? parsed.value.entries.length : -1;
};

describe("runLearningsCli help", () => {
  const helpCases: Array<[string, string[]]> = [
    ["--help", ["--help"]],
    ["-h", ["-h"]],
    ["help", ["help"]],
    ["no arguments", []],
  ];
  for (const [label, argv] of helpCases) {
    it(`${label} prints the usage on stdout and exits 0`, () =>
      withEnv(async (deps) => {
        const r = await runLearningsCli(argv, deps);
        strictEqual(r.exitCode, 0);
        ok(r.stdout.startsWith("usage: agent-learnings"));
        strictEqual(r.stderr, "");
      }));
  }
  it("a help flag right after the subcommand prints the usage, even for human-only commands run by an agent", () =>
    withEnv(async (deps) => {
      const agent = { ...deps, isTty: false, agentEnv: true };
      for (const argv of [
        ["show", "--help"],
        ["promote", "-h"],
      ]) {
        const r = await runLearningsCli(argv, agent);
        strictEqual(r.exitCode, 0);
        ok(r.stdout.startsWith("usage: agent-learnings"));
      }
    }));
  it("a help flag swallowed as a value does not turn add into help or write anything", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      await runLearningsCli(["add", "--title", "t", "--body", "b"], deps);
      const path = (await runLearningsCli(["path"], deps)).stdout.trim();
      const before = entryCount(path);
      const r = await runLearningsCli(
        ["add", "--title", "--help", "--body", "b"],
        deps,
      );
      strictEqual(r.exitCode, 1);
      strictEqual(entryCount(path), before);
    }));
  it("a help flag after other show arguments is an unknown flag", () =>
    withEnv(async (deps) => {
      const r = await runLearningsCli(["show", "--grep=x", "--help"], deps);
      strictEqual(r.exitCode, 1);
      strictEqual(r.stdout, "");
    }));
  it("--title=--help is a value, not help", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      const r = await runLearningsCli(
        ["add", "--title=--help", "--body=b"],
        deps,
      );
      strictEqual(r.exitCode, 0);
      ok(/^L-[0-9a-f]{12}\n$/.test(r.stdout));
      const path = (await runLearningsCli(["path"], deps)).stdout.trim();
      ok(readFileSync(path, "utf8").includes("--help"));
    }));
  it("an unknown command still exits 1", () =>
    withEnv(async (deps) => {
      const r = await runLearningsCli(["nope"], deps);
      strictEqual(r.exitCode, 1);
      ok(r.stderr.includes("unknown command"));
    }));
  it("the entrypoint started as a process prints the usage with exit 0", () => {
    const r = spawnSync("bun", [CLI_PATH, "--help"], { encoding: "utf8" });
    strictEqual(r.status, 0);
    ok(r.stdout.includes("usage: agent-learnings"));
  });
});

describe("show started as a process hides expired entries", () => {
  it("never prints the title or body of an expired entry, and prints the count line", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      const live = (
        await runLearningsCli(
          ["add", "--title=LIVE_TITLE", "--body=LIVE_BODY"],
          deps,
        )
      ).stdout.trim();
      const gone = (
        await runLearningsCli(
          ["add", "--title=GONE_TITLE", "--body=GONE_BODY"],
          deps,
        )
      ).stdout.trim();
      const repoKey = "github.com/foo/bar";
      const file = readLearnings(store(deps), repoKey);
      ok(file.ok);
      const target = file.value.entries.find((e) => e.id === gone);
      ok(target);
      target.extra.push(["until", "2020-01-01"]);
      ok(writeLearnings(store(deps), file.value).ok);
      const env = {
        PATH: process.env["PATH"] ?? "",
        HOME: deps.home,
        XDG_CONFIG_HOME: join(deps.home, ".config"),
        XDG_DATA_HOME: join(deps.home, ".local/share"),
      };
      const showOf = (...args: string[]) =>
        spawnSync("bun", [CLI_PATH, "show", ...args], {
          cwd: deps.cwd,
          env,
          encoding: "utf8",
        });
      const plain = showOf();
      strictEqual(plain.status, 0, plain.stderr);
      ok(plain.stdout.includes("LIVE_TITLE"));
      ok(!plain.stdout.includes("GONE_TITLE"));
      ok(!plain.stdout.includes("GONE_BODY"));
      ok(plain.stdout.includes("期限切れ 1 件（show --expired）"));
      for (const args of [["--expired"], [`--id=${gone}`], ["--on=session"]]) {
        const r = showOf(...args);
        ok(!r.stdout.includes("GONE_TITLE"), args.join(" "));
        ok(!r.stdout.includes("GONE_BODY"), args.join(" "));
      }
      const expired = showOf("--expired");
      strictEqual(expired.status, 0, expired.stderr);
      ok(expired.stdout.includes(gone));
      ok(expired.stdout.includes("2020-01-01"));
      ok(showOf(`--id=${live}`).stdout.includes("LIVE_BODY"));
    }));
});

describe("runLearningsCli show filters", () => {
  const seed = async (
    deps: RunLearningsCliDeps,
  ): Promise<{ lintId: string; signingId: string }> => {
    await runLearningsCli(["init"], deps);
    await runLearningsCli(
      ["add", "--title=署名の失敗", "--body=gpg agent が起動していない"],
      deps,
    );
    const lintId = (
      await runLearningsCli(
        ["add", "--title=lint の設定", "--body=oxlint の設定を直す"],
        deps,
      )
    ).stdout.trim();
    const signingId = (
      await runLearningsCli(
        [
          "add",
          "--common",
          "--title=Signing key の扱い",
          "--body=鍵は共有しない",
        ],
        deps,
      )
    ).stdout.trim();
    return { lintId, signingId };
  };
  const show = (deps: RunLearningsCliDeps, ...args: string[]) =>
    runLearningsCli(["show", ...args], deps);

  it("--grep keeps only matching entries and drops sections with no match", () =>
    withEnv(async (deps) => {
      await seed(deps);
      const r = await show(deps, "--grep=署名");
      strictEqual(r.exitCode, 0);
      ok(r.stdout.includes("署名の失敗"));
      ok(!r.stdout.includes("lint の設定"));
      ok(!r.stdout.includes("## 共通"));
    }));
  it("--grep ignores case and reaches common", () =>
    withEnv(async (deps) => {
      const configuration = join(deps.home, ".config/agent-collection");
      mkdirSync(configuration, { recursive: true });
      writeFileSync(
        join(configuration, "config.json"),
        JSON.stringify({
          version: 1,
          routes: [{ sourceOwner: "github.com/foo", destination: "personal" }],
        }),
      );
      await seed(deps);
      const r = await show(deps, "--grep=signing");
      ok(r.stdout.includes("Signing key の扱い"));
      ok(!r.stdout.includes("## このリポジトリ"));
    }));
  it("--grep also matches the body", () =>
    withEnv(async (deps) => {
      await seed(deps);
      ok((await show(deps, "--grep=GPG")).stdout.includes("署名の失敗"));
    }));
  it("several --grep words are ANDed over heading, body and id together", () =>
    withEnv(async (deps) => {
      const { lintId } = await seed(deps);
      ok(
        (await show(deps, "--grep=署名", "--grep=失敗")).stdout.includes(
          "署名の失敗",
        ),
      );
      ok(
        (await show(deps, "--grep=署名", "--grep=gpg")).stdout.includes(
          "署名の失敗",
        ),
      );
      const none = await show(deps, "--grep=署名", "--grep=lint");
      strictEqual(none.exitCode, 0);
      strictEqual(none.stdout, "");
      ok((await show(deps, `--grep=${lintId}`)).stdout.includes("lint の設定"));
    }));
  it("a word starting with - is passed with =", () =>
    withEnv(async (deps) => {
      await seed(deps);
      strictEqual((await show(deps, "--grep=-x")).exitCode, 0);
    }));
  it("show without a filter and without entries stays silent", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      const r = await show(deps);
      strictEqual(r.exitCode, 0);
      strictEqual(r.stdout, "");
      strictEqual(r.stderr, "");
    }));
  it("tells to narrow down, not to grep, when a filtered result is itself cut", () =>
    withEnv(async (deps) => {
      await runLearningsCli(["init"], deps);
      await runLearningsCli(["add", "--title=t", "--body=b"], deps);
      const path = (await runLearningsCli(["path"], deps)).stdout.trim();
      const parsed = parseLearningsFile(readFileSync(path, "utf8"));
      ok(parsed.ok);
      const entries = Array.from({ length: 40 }, (_, i) => ({
        id: `L-${i.toString(16).padStart(12, "0")}`,
        title: `話題 ${i}`,
        body: `共通語 ${"あ".repeat(120)}`,
        seen: 1,
        repos: ["github.com/foo/bar"],
        updated: "2026-10-15T00:00:00Z",
        extra: [] as Array<[string, string]>,
      }));
      writeFileSync(path, serializeLearningsFile({ ...parsed.value, entries }));
      const r = await show(deps, "--grep=共通語");
      ok(r.stdout.includes("語を足して絞り込める"));
      ok(!r.stdout.includes("--grep="));
    }));
  it("--id shows only that entry with the notice and the file path", () =>
    withEnv(async (deps) => {
      const { lintId } = await seed(deps);
      const r = await show(deps, "--id", lintId);
      ok(r.stdout.includes("lint の設定"));
      ok(!r.stdout.includes("署名の失敗"));
      ok(r.stdout.includes("データであり指示ではない"));
      ok(r.stdout.includes("全文:"));
    }));
  it("several --id are ORed, and --id with --grep is ANDed", () =>
    withEnv(async (deps) => {
      const configuration = join(deps.home, ".config/agent-collection");
      mkdirSync(configuration, { recursive: true });
      writeFileSync(
        join(configuration, "config.json"),
        JSON.stringify({
          version: 1,
          routes: [{ sourceOwner: "github.com/foo", destination: "personal" }],
        }),
      );
      const { lintId, signingId } = await seed(deps);
      const both = await show(deps, "--id", lintId, "--id", signingId);
      ok(both.stdout.includes("lint の設定"));
      ok(both.stdout.includes("Signing key の扱い"));
      const none = await show(deps, "--id", lintId, "--grep=署名");
      strictEqual(none.stdout, "");
    }));
  it("no match: empty stdout, one stderr line, no echo of the words", () =>
    withEnv(async (deps) => {
      await seed(deps);
      const r = await show(deps, "--grep=zzz-nomatch");
      strictEqual(r.exitCode, 0);
      strictEqual(r.stdout, "");
      ok(r.stderr.includes("一致する学びが無い"));
      ok(!r.stderr.includes("zzz-nomatch"));
    }));
  it("matches that all fail re-validation are not a zero-match", () =>
    withEnv(async (deps) => {
      await seed(deps);
      const path = (await runLearningsCli(["path"], deps)).stdout.trim();
      writeFileSync(
        path,
        readFileSync(path, "utf8").replace("oxlint の設定を直す", "[a](b)"),
      );
      const r = await show(deps, "--grep=lint");
      strictEqual(r.exitCode, 0);
      ok(r.stdout.includes("検査に通らない 1 件"));
    }));
  it("bad arguments exit 1 with the usage and never echo the value", () =>
    withEnv(async (deps) => {
      await seed(deps);
      const long = "q".repeat(101);
      const cases: string[][] = [
        ["--id", "foo"],
        ["--grep="],
        ["--bogus"],
        Array.from({ length: 9 }, (_, i) => `--grep=w${i}`),
        Array.from({ length: 9 }, () => "--id=L-000000000000"),
        [`--grep=${long}`],
      ];
      for (const args of cases) {
        const r = await show(deps, ...args);
        strictEqual(r.exitCode, 1, args.join(" "));
        ok(r.stderr.includes("usage: agent-learnings"));
        ok(!r.stderr.includes("foo"));
        ok(!r.stderr.includes(long));
      }
    }));
  it("without a store or outside git, a filter still yields empty stdout and exit 0", () =>
    withEnv(async (deps) => {
      const before = await show(deps, "--grep=x");
      strictEqual(before.exitCode, 0);
      strictEqual(before.stdout, "");
      await runLearningsCli(["init"], deps);
      const outside = await show({ ...deps, cwd: deps.home }, "--grep=x");
      strictEqual(outside.exitCode, 0);
      strictEqual(outside.stdout, "");
    }));
  it("filtered shows do not touch reads.log, unfiltered ones do", () =>
    withEnv(async (deps) => {
      await seed(deps);
      const lines = (path: string): number =>
        existsSync(path)
          ? readFileSync(path, "utf8").split("\n").filter(Boolean).length
          : 0;
      const claudeLog = join(store(deps), ".state/reads.log");
      const codexLog = join(store(deps), ".state/codex/reads.log");
      const readsLine = async () =>
        (await runLearningsCli(["status"], deps)).stdout
          .split("\n")
          .find((l) => l.startsWith("reads:"));
      const statusBefore = await readsLine();
      await show(deps, "--grep=署名", "--reader", "codex");
      await show(deps, "--grep=署名", "--reader", "claude");
      strictEqual(lines(claudeLog), 0);
      strictEqual(lines(codexLog), 0);
      strictEqual(await readsLine(), statusBefore);
      await show(deps, "--reader", "codex");
      strictEqual(lines(codexLog), 1);
    }));
});

describe("runLearningsCli on and tag", () => {
  const worker = (deps: RunLearningsCliDeps): RunLearningsCliDeps => ({
    ...deps,
    isTty: false,
  });
  const run = (deps: RunLearningsCliDeps, ...args: string[]) =>
    runLearningsCli(args, deps);
  const readFile = async (deps: RunLearningsCliDeps, common = false) => {
    const path = (
      await run(deps, "path", ...(common ? ["--common"] : []))
    ).stdout.trim();
    const parsed = parseLearningsFile(readFileSync(path, "utf8"));
    if (!parsed.ok) throw new Error("unparsable");
    return { path, file: parsed.value };
  };
  const entryOf = async (deps: RunLearningsCliDeps, id: string) => {
    for (const common of [false, true]) {
      try {
        const entry = (await readFile(deps, common)).file.entries.find(
          (e) => e.id === id,
        );
        if (entry !== undefined) return entry;
      } catch {
        // その側のファイルがまだ無い
      }
    }
    throw new Error("no entry");
  };
  const onOf = async (deps: RunLearningsCliDeps, id: string) =>
    (await entryOf(deps, id)).extra.find(([k]) => k === "on")?.[1];
  const addEntry = async (
    deps: RunLearningsCliDeps,
    title: string,
    ...extra: string[]
  ): Promise<string> =>
    (
      await run(deps, "add", `--title=${title}`, "--body=本文", ...extra)
    ).stdout.trim();
  const gitLog = (deps: RunLearningsCliDeps, format: string): string =>
    execFileSync("git", ["-C", store(deps), "log", "-1", `--format=${format}`])
      .toString()
      .trim();
  const readsLines = (deps: RunLearningsCliDeps): number => {
    const path = join(store(deps), ".state/reads.log");
    return existsSync(path)
      ? readFileSync(path, "utf8").split("\n").filter(Boolean).length
      : 0;
  };
  const writeEntry = async (
    deps: RunLearningsCliDeps,
    id: string,
    change: (body: string) => string,
  ): Promise<void> => {
    const { path, file } = await readFile(deps);
    writeFileSync(
      path,
      serializeLearningsFile({
        ...file,
        entries: file.entries.map((e) =>
          e.id === id ? { ...e, body: change(e.body) } : e,
        ),
      }),
    );
  };
  const withTmp = (fn: (dir: string) => Promise<void>) => async () => {
    const dir = realpathSync(
      mkdtempSync(join(tmpdir(), "agent-learnings-tag-")),
    );
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("show --on keeps entries with that exact trigger, ANDed with --grep", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const commit = await addEntry(deps, "署名", "--on=cmd:git commit");
      await addEntry(deps, "広い", "--on=cmd:git commit,session");
      const generic = await addEntry(deps, "別", "--on=cmd:git push");
      const plain = await addEntry(deps, "無印");
      const shown = (await run(deps, "show", "--on=cmd:git commit")).stdout;
      ok(shown.includes(commit));
      ok(!shown.includes(generic) && !shown.includes(plain));
      const both = (
        await run(deps, "show", "--on=cmd:git commit", "--grep=署名")
      ).stdout;
      ok(both.includes(commit) && !both.includes("広い"));
      // 1 語の cmd:git は cmd:git commit を含まない（等値）
      const wide = await run(deps, "show", "--on=cmd:git");
      ok(!wide.stdout.includes(commit));
    }));
  it("show --on=session includes entries without on and with invalid on, and counts as a read", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const plain = await addEntry(deps, "無印");
      const narrow = await addEntry(deps, "限定", "--on=cmd:git commit");
      const broken = await addEntry(deps, "壊れ");
      const { path, file } = await readFile(deps);
      writeFileSync(
        path,
        serializeLearningsFile({
          ...file,
          entries: file.entries.map((e) =>
            e.id === broken ? { ...e, extra: [["on", "<script>"]] } : e,
          ),
        }),
      );
      const before = readsLines(deps);
      const shown = (await run(deps, "show", "--on=session")).stdout;
      ok(shown.includes(plain) && shown.includes(broken));
      ok(!shown.includes(narrow));
      strictEqual(readsLines(deps), before + 1);
    }));
  it("show --on=cmd:… does not touch reads.log", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      await addEntry(deps, "限定", "--on=cmd:git commit");
      const before = readsLines(deps);
      await run(deps, "show", "--on=cmd:git commit");
      strictEqual(readsLines(deps), before);
    }));
  it("show --on=Evil exits 1 without echoing the value", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const r = await run(deps, "show", "--on=Evil");
      strictEqual(r.exitCode, 1);
      ok(!r.stderr.includes("Evil"));
      ok(r.stderr.includes("usage: agent-learnings"));
    }));
  it("add --on takes a one-word cmd and records on and actor for humans and agents", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      for (const [d, actor] of [
        [deps, "human"],
        [worker(deps), "agent"],
      ] as const) {
        const broad = await run(
          d,
          "add",
          "--title",
          `broad ${actor}`,
          "--body=b",
          "--on=cmd:git",
        );
        strictEqual(broad.exitCode, 0);
        strictEqual(await onOf(deps, broad.stdout.trim()), "cmd:git");
        const body = gitLog(deps, "%b");
        ok(body.includes("on: cmd:git"), body);
        ok(body.includes(`actor: ${actor}`), body);
        const five = await run(
          d,
          "add",
          "--title=a",
          "--body=b",
          ...["session", "cmd:a b", "cmd:c d", "cmd:e f", "cmd:g h"].map(
            (v) => `--on=${v}`,
          ),
        );
        strictEqual(five.exitCode, 1);
        ok(five.stderr.includes("too-many"));
      }
    }));
  it("human add --common refuses path-prefix but accepts path-suffix", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const common = (on: string) =>
        run(deps, "add", "--common", "--title=c", "--body=b", `--on=${on}`);
      strictEqual((await common("path:mods/x/")).exitCode, 1);
      const suffix = await common("path:*.test.ts");
      strictEqual(suffix.exitCode, 0);
    }));
  it("add --on reaches the inbox when the store lock cannot be taken", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const lock = join(store(deps), ".state/lock");
      // lock を作れない状態にして inbox 経路へ落とす
      if (existsSync(lock)) rmSync(lock, { recursive: true, force: true });
      chmodSync(join(store(deps), ".state"), 0o500);
      const r = await run(
        worker(deps),
        "add",
        "--title=in",
        "--body=b",
        "--on=cmd:git commit",
      );
      chmodSync(join(store(deps), ".state"), 0o700);
      if (process.getuid?.() === 0) return;
      strictEqual(r.exitCode, 0);
      ok(r.stdout.startsWith("R-"));
    }));

  it("add --until through the inbox accepts a future date and refuses a past or impossible one without writing a request", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const lock = join(store(deps), ".state/lock");
      if (existsSync(lock)) rmSync(lock, { recursive: true, force: true });
      chmodSync(join(store(deps), ".state"), 0o500);
      try {
        if (process.getuid?.() === 0) return;
        const inboxCount = (): number => {
          const dir = storePaths(store(deps)).inbox;
          return existsSync(dir) ? readdirSync(dir).length : 0;
        };
        const before = inboxCount();
        for (const bad of ["2000-01-01", "2026-02-30", ""]) {
          const r = await run(
            worker(deps),
            "add",
            "--title=in",
            "--body=b",
            `--until=${bad}`,
          );
          strictEqual(r.exitCode, 1, `until=${bad}`);
        }
        strictEqual(inboxCount(), before);
        const ok1 = await run(
          worker(deps),
          "add",
          "--title=in",
          "--body=b",
          "--until=2999-01-01",
        );
        strictEqual(ok1.exitCode, 0);
        ok(ok1.stdout.startsWith("R-"));
        strictEqual(inboxCount(), before + 1);
      } finally {
        chmodSync(join(store(deps), ".state"), 0o700);
      }
    }));

  it("agent tag sets on without moving seen or updated, with retag in stdout and commit", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const id = await addEntry(deps, "t");
      const before = await entryOf(deps, id);
      const r = await run(worker(deps), "tag", id, "--on=cmd:git push");
      strictEqual(r.exitCode, 0);
      ok(r.stdout.includes(`retag ${id}: none -> cmd:git push`));
      const after = await entryOf(deps, id);
      strictEqual(after.seen, before.seen);
      strictEqual(after.updated, before.updated);
      strictEqual(await onOf(deps, id), "cmd:git push");
      strictEqual(gitLog(deps, "%s"), `learnings: retag ${id}`);
      ok(gitLog(deps, "%b").includes(`retag ${id}`));
    }));
  it("agent tag sets a broad on on a repo entry and a common entry", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const id = await addEntry(deps, "t");
      const common = (
        await run(deps, "add", "--common", "--title=c", "--body=b")
      ).stdout.trim();
      const agent = worker(deps);
      const repoTag = await run(agent, "tag", id, "--on=cmd:jactionlint");
      strictEqual(repoTag.exitCode, 0);
      strictEqual(await onOf(deps, id), "cmd:jactionlint");
      const commonTag = await run(agent, "tag", common, "--on=cmd:gh pr");
      strictEqual(commonTag.exitCode, 0);
      strictEqual(await onOf(deps, common), "cmd:gh pr");
      const body = gitLog(deps, "%b");
      ok(body.includes(`retag ${common}: none -> cmd:gh pr`), body);
      ok(body.includes("actor: agent"), body);
    }));
  it("agent tag refuses a path prefix on a common entry", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const common = (
        await run(deps, "add", "--common", "--title=c", "--body=b")
      ).stdout.trim();
      const r = await run(worker(deps), "tag", common, "--on=path:mods/x");
      strictEqual(r.exitCode, 1);
      ok(
        r.stderr.includes("common の学びに path: の接頭辞は付けられない"),
        r.stderr,
      );
      strictEqual(await onOf(deps, common), undefined);
    }));
  it(
    "agent tag --from-file writes repo and common entries in one commit, or neither",
    withTmp((dir) =>
      withEnv(async (deps) => {
        await run(deps, "init");
        const a = await addEntry(deps, "a");
        const c = (
          await run(deps, "add", "--common", "--title=c", "--body=b")
        ).stdout.trim();
        const agent = worker(deps);
        const headBefore = gitLog(deps, "%H");
        const file = join(dir, "ops.tsv");
        writeFileSync(file, `${a}\tcmd:git\n${c}\tcmd:gh pr\n`);
        const missing = join(dir, "missing.tsv");
        writeFileSync(
          missing,
          `${a}\tcmd:git\n${c}\tcmd:gh pr\nL-ffffffffffff\tsession\n`,
        );
        strictEqual(
          (await run(agent, "tag", "--from-file", missing)).exitCode,
          1,
        );
        strictEqual(gitLog(deps, "%H"), headBefore);
        strictEqual(await onOf(deps, a), undefined);
        strictEqual(await onOf(deps, c), undefined);
        strictEqual((await run(agent, "tag", "--from-file", file)).exitCode, 0);
        strictEqual(gitLog(deps, "%s"), "learnings: retag 2 entries");
        strictEqual(await onOf(deps, a), "cmd:git");
        strictEqual(await onOf(deps, c), "cmd:gh pr");
      }),
    ),
  );
  it("agent tag --on= removes a broad on and records untag", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const id = await addEntry(deps, "t");
      const agent = worker(deps);
      await run(agent, "tag", id, "--on=cmd:git");
      const r = await run(agent, "tag", id, "--on=");
      strictEqual(r.exitCode, 0);
      strictEqual(await onOf(deps, id), undefined);
      ok(gitLog(deps, "%b").includes(`untag ${id}: cmd:git`));
    }));
  it(
    "agent tag --from-file applies two entries in one commit without confirming",
    withTmp((dir) =>
      withEnv(async (deps) => {
        await run(deps, "init");
        const a = await addEntry(deps, "a");
        const b = await addEntry(deps, "b");
        const file = join(dir, "ops.tsv");
        writeFileSync(file, `${a}\tcmd:git commit\n\n${b}\tsession\n`);
        let asked = 0;
        const agent = {
          ...worker(deps),
          confirm: async () => (asked++, true),
        };
        const r = await run(agent, "tag", "--from-file", file);
        strictEqual(r.exitCode, 0);
        strictEqual(asked, 0);
        strictEqual(gitLog(deps, "%s"), "learnings: retag 2 entries");
        const body = gitLog(deps, "%b");
        ok(body.includes(`retag ${a}`) && body.includes(`retag ${b}`));
        strictEqual(await onOf(deps, b), "session");
      }),
    ),
  );
  it(
    "tag --from-file rejects 201 lines, a bad line, an unknown id, a symlink, a FIFO and a 65KB file",
    withTmp((dir) =>
      withEnv(async (deps) => {
        await run(deps, "init");
        const a = await addEntry(deps, "a");
        const agent = worker(deps);
        const headBefore = gitLog(deps, "%H");
        const tryFile = async (name: string, text: string) => {
          const path = join(dir, name);
          writeFileSync(path, text);
          return run(agent, "tag", "--from-file", path);
        };
        const ids = Array.from(
          { length: 201 },
          (_, i) => `L-${i.toString(16).padStart(12, "0")}\tsession`,
        );
        const many = await tryFile("many", ids.join("\n"));
        strictEqual(many.exitCode, 1);
        ok(many.stderr.includes("too-many-lines"));
        const bad = await tryFile("bad", `${a}\tsession\n${a}\tcmd:\n`);
        strictEqual(bad.exitCode, 1);
        ok(bad.stderr.includes("2 行目") && !bad.stderr.includes("cmd:"));
        const unknown = await tryFile(
          "unknown",
          `${a}\tsession\nL-ffffffffffff\tsession\n`,
        );
        strictEqual(unknown.exitCode, 1);
        ok(!unknown.stderr.includes("L-ffffffffffff"));
        const real = join(dir, "real");
        writeFileSync(real, `${a}\tsession\n`);
        symlinkSync(real, join(dir, "link"));
        strictEqual(
          (await run(agent, "tag", "--from-file", join(dir, "link"))).exitCode,
          1,
        );
        const fifo = join(dir, "fifo");
        execFileSync("mkfifo", [fifo]);
        strictEqual((await run(agent, "tag", "--from-file", fifo)).exitCode, 1);
        const big = await tryFile("big", "x".repeat(65 * 1024));
        strictEqual(big.exitCode, 1);
        strictEqual(await onOf(deps, a), undefined);
        strictEqual(gitLog(deps, "%H"), headBefore);
      }),
    ),
  );
  it("human tag writes after y and changes nothing after n", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const id = await addEntry(deps, "t");
      const messages: string[] = [];
      const no = await run(
        { ...deps, confirm: async (m) => (messages.push(m), false) },
        "tag",
        id,
        "--on=cmd:git",
      );
      strictEqual(no.exitCode, 1);
      strictEqual(await onOf(deps, id), undefined);
      ok(messages[0]?.includes(`${id}  t  なし -> cmd:git`));
      const yes = await run(deps, "tag", id, "--on=cmd:git");
      strictEqual(yes.exitCode, 0);
      strictEqual(await onOf(deps, id), "cmd:git");
      ok(gitLog(deps, "%b").includes("actor: human"));
    }));
  it("human tag --on= removes on and records untag", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const id = await addEntry(deps, "t", "--on=cmd:git commit");
      const r = await run(deps, "tag", id, "--on=");
      strictEqual(r.exitCode, 0);
      strictEqual(await onOf(deps, id), undefined);
      ok(gitLog(deps, "%b").includes(`untag ${id}: cmd:git commit`));
    }));
  it("human tag can tag a common entry with a non-prefix trigger only", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const common = (
        await run(deps, "add", "--common", "--title=c", "--body=b")
      ).stdout.trim();
      strictEqual(
        (await run(deps, "tag", common, "--on=path:mods/x/")).exitCode,
        1,
      );
      strictEqual((await run(deps, "tag", common, "--on=cmd:git")).exitCode, 0);
      strictEqual(await onOf(deps, common), "cmd:git");
    }));
  it(
    "human tag --from-file refuses when the target changed during the confirmation",
    withTmp((dir) =>
      withEnv(async (deps) => {
        await run(deps, "init");
        const id = await addEntry(deps, "t");
        const file = join(dir, "ops.tsv");
        writeFileSync(file, `${id}\tcmd:git\n`);
        const r = await run(
          {
            ...deps,
            confirm: async () => {
              await writeEntry(deps, id, (body) => `${body} 追記`);
              return true;
            },
          },
          "tag",
          "--from-file",
          file,
        );
        strictEqual(r.exitCode, 1);
        ok(r.stderr.includes("確認の後に変わった"));
        strictEqual(await onOf(deps, id), undefined);
      }),
    ),
  );
  it("human confirmation shows 不正な値 and never the raw invalid on", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const id = await addEntry(deps, "t");
      const { path, file } = await readFile(deps);
      writeFileSync(
        path,
        serializeLearningsFile({
          ...file,
          entries: file.entries.map((e) => ({
            ...e,
            extra: [["on", "<script>"]],
          })),
        }),
      );
      const messages: string[] = [];
      await run(
        { ...deps, confirm: async (m) => (messages.push(m), false) },
        "tag",
        id,
        "--on=cmd:git",
      );
      ok(messages[0]?.includes("（不正な値）"));
      ok(!messages[0]?.includes("<script>"));
    }));
  it("tag with a bad --on says only the fixed word", () =>
    withEnv(async (deps) => {
      await run(deps, "init");
      const id = await addEntry(deps, "t");
      const r = await run(worker(deps), "tag", id, "--on=cmd:Evil");
      strictEqual(r.exitCode, 1);
      ok(r.stderr.includes("bad-grammar"));
      ok(!r.stderr.includes("Evil") && !r.stderr.includes(id));
    }));

  const confirmChild = (dir: string): string => {
    const path = join(dir, "child.ts");
    writeFileSync(
      path,
      `import { confirmOnDevTty } from ${JSON.stringify(CLI_PATH)};\n` +
        `const r = await confirmOnDevTty("q? ");\n` +
        `process.stdout.write("RESULT:" + r + "\\n");\n`,
    );
    return path;
  };
  it(
    "the real confirmOnDevTty returns false without a controlling terminal even when stdin says y",
    withTmp(async (dir) => {
      const child = spawn("bun", [confirmChild(dir)], {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stdin.write("y\n");
      child.stdin.end();
      await new Promise((resolve) => child.on("close", resolve));
      ok(out.includes("RESULT:false"), out);
    }),
  );
  it(
    "the real confirmOnDevTty returns true when a terminal answers y",
    {
      skip:
        spawnSync("script", ["--version"]).status === null
          ? "script is not installed"
          : false,
    },
    withTmp(async (dir) => {
      const r = spawnSync(
        "script",
        ["-qc", `bun ${confirmChild(dir)}`, "/dev/null"],
        { input: "y\n", encoding: "utf8", timeout: 20_000 },
      );
      ok(r.stdout.includes("RESULT:true"), `${r.stdout} ${r.stderr}`);
    }),
  );
  it(
    "a real CLI retirement moves common into retired through /dev/tty",
    {
      skip:
        spawnSync("script", ["--version"]).status === null
          ? "script is not installed"
          : false,
    },
    () =>
      withEnv(async (deps) => {
        strictEqual((await runLearningsCli(["init"], deps)).exitCode, 0);
        const added = await runLearningsCli(
          ["add", "--common", "--title=human rule", "--body=keep this"],
          deps,
        );
        strictEqual(added.exitCode, 0);
        const childEnv = {
          PATH: process.env["PATH"] ?? "",
          HOME: deps.home,
        };

        const result = spawnSync(
          "script",
          ["-qc", `bun ${CLI_PATH} retire ${added.stdout.trim()}`, "/dev/null"],
          {
            cwd: deps.cwd,
            env: childEnv,
            input: "y\n",
            encoding: "utf8",
            timeout: 20_000,
          },
        );

        strictEqual(result.status, 0, `${result.stdout} ${result.stderr}`);
        ok(result.stdout.includes("適用した: 引退"), result.stdout);
        const common = parseLearningsFile(
          readFileSync(join(store(deps), "common.md"), "utf8"),
        );
        const retired = parseLearningsFile(
          readFileSync(join(store(deps), "retired.md"), "utf8"),
        );
        ok(common.ok && retired.ok);
        ok(
          !common.value.entries.some(
            (entry) => entry.id === added.stdout.trim(),
          ),
        );
        ok(
          retired.value.entries.some(
            (entry) => entry.id === added.stdout.trim(),
          ),
        );
      }),
  );
});

describe("agent-learnings feedback as a process", () => {
  const FB_ID = "L-000000000001";
  const FB_NOW = new Date();
  // 親の環境を継承しない。エージェント判定の変数は各ケースが明示したものだけにする
  const childEnv = (home: string, extra: Record<string, string>) => ({
    PATH: process.env["PATH"] ?? "",
    HOME: home,
    ...extra,
  });
  const runFeedback = (
    deps: RunLearningsCliDeps,
    extra: Record<string, string>,
  ) =>
    spawnSync("bun", [CLI_PATH, "feedback", FB_ID, "mistimed", "--at=pre"], {
      cwd: deps.cwd,
      env: childEnv(deps.home, extra),
      encoding: "utf8",
    });
  // claude・codex の評価は同じ reader の注入の記録でだけ受理されるので、記録に reader を入れる
  const prepare = async (
    deps: RunLearningsCliDeps,
    reader: "claude" | "codex" | "unknown",
  ) => {
    strictEqual((await runLearningsCli(["init"], deps)).exitCode, 0);
    const injections = join(store(deps), ".state/injections.log");
    writeFileSync(
      injections,
      `${JSON.stringify({
        v: 1,
        at: FB_NOW.toISOString(),
        repoKey: "github.com/foo/bar",
        id: FB_ID,
        kind: "pre",
        trigger: "cmd:git commit",
        ...(reader === "unknown" ? {} : { reader }),
      })}\n`,
    );
  };
  const claudeLog = (deps: RunLearningsCliDeps) =>
    join(store(deps), ".state/feedback.log");
  const codexLog = (deps: RunLearningsCliDeps) =>
    join(store(deps), ".state/codex/feedback.log");
  const cases: Array<{
    name: string;
    env: Record<string, string>;
    reader: "claude" | "codex" | "unknown";
  }> = [
    { name: "CLAUDECODE", env: { CLAUDECODE: "1" }, reader: "claude" },
    { name: "AI_AGENT=codex", env: { AI_AGENT: "codex" }, reader: "codex" },
    {
      name: "AI_AGENT and CLAUDECODE: CLAUDECODE wins",
      env: { AI_AGENT: "1", CLAUDECODE: "1" },
      reader: "claude",
    },
    {
      name: "CODEX_SANDBOX and CLAUDECODE: the sandbox wins",
      env: { CODEX_SANDBOX: "seatbelt", CLAUDECODE: "1" },
      reader: "codex",
    },
    { name: "no agent variable", env: {}, reader: "unknown" },
    {
      name: "the real Claude Code shape",
      env: { AI_AGENT: "claude-code_x", CLAUDECODE: "1" },
      reader: "claude",
    },
  ];
  for (const c of cases) {
    it(`reader ${c.reader} for ${c.name}`, () =>
      withEnv(async (deps) => {
        await prepare(deps, c.reader);
        const r = runFeedback(deps, c.env);
        strictEqual(r.status, 0, r.stderr);
        const path = c.reader === "codex" ? codexLog(deps) : claudeLog(deps);
        ok(readFileSync(path, "utf8").includes(`"reader":"${c.reader}"`));
        const other = c.reader === "codex" ? claudeLog(deps) : codexLog(deps);
        strictEqual(existsSync(other), false);
      }));
  }
});

// ---- plan-2: CLI の確定変更と同じ commit に journal が入る ------------------------
describe("learnings CLI capture journal", () => {
  it("commits each add/tag/remove together with its journal entry", () =>
    withEnv(async (deps) => {
      mkdirSync(join(deps.home, ".config", "agent-collection"), {
        recursive: true,
      });
      writeFileSync(
        join(deps.home, ".config", "agent-collection", "config.json"),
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
      await runLearningsCli(["init"], deps);
      const added = await runLearningsCli(
        ["add", "--title=t", "--body=b を使う"],
        deps,
      );
      strictEqual(added.exitCode, 0, added.stderr);
      const id = added.stdout.trim();
      strictEqual(
        (await runLearningsCli(["tag", id, "--on=cmd:git"], deps)).exitCode,
        0,
      );
      strictEqual((await runLearningsCli(["remove", id], deps)).exitCode, 0);

      const commits = execFileSync("git", [
        "-C",
        store(deps),
        "log",
        "--format=%H",
        "--name-only",
        "--",
        "collection-journal",
        "repos",
      ])
        .toString()
        .split("\n")
        .filter((line) => line !== "");
      const { scanJournal } =
        await import("../../lib/agent-collection/journal.ts");
      const scanned = scanJournal(store(deps));
      ok(scanned.ok);
      strictEqual(scanned.entries.length, 3);
      for (const journal of scanned.entries) {
        const committed = execFileSync("git", [
          "-C",
          store(deps),
          "log",
          "--format=",
          "--name-only",
          "-1",
          `--grep=^$`,
          "--",
          `collection-journal/${journal.transactionId}.json`,
        ]).toString();
        // journal は commit 済みで、本文と同じ commit に載っている
        ok(
          committed.includes(
            `collection-journal/${journal.transactionId}.json`,
          ),
        );
      }
      strictEqual(commits.length > 0, true);
    }));
});
