import { deepStrictEqual, ok, strictEqual } from "node:assert";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { buildSceneContext } from "../../lib/agent-learnings/claude/scene-context.ts";
import type { RunGit } from "../../lib/run-git.ts";
import {
  COMMON_KEY,
  type LearningEntry,
} from "../../lib/agent-learnings/core/learnings-file.ts";
import { parseInjectionLines } from "../../lib/agent-learnings/core/metrics.ts";
import { sceneStateDir } from "../../lib/agent-learnings/core/scene-state.ts";
import {
  defaultStoreDir,
  ensureStateDirs,
  storePaths,
  writeLearnings,
} from "../../lib/agent-learnings/core/store.ts";

const KEY = "github.com/berlysia/foo";
const roots: string[] = [];
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});
const entry = (n: number, on: string, body = `body ${n}`): LearningEntry => ({
  id: `L-${n.toString(16).padStart(12, "0")}`,
  title: `title ${n}`,
  body,
  seen: 1,
  repos: [KEY],
  updated: "2026-10-01T00:00:00Z",
  extra: [["on", on]],
});

function setup(entries: LearningEntry[], common: LearningEntry[] = []) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "scene-context-")));
  roots.push(home);
  const store = defaultStoreDir(home);
  mkdirSync(join(store, ".git"), { recursive: true });
  mkdirSync(join(store, "repos"), { mode: 0o700 });
  ensureStateDirs(store);
  ok(
    writeLearnings(store, { format: 2, key: KEY, readOnly: false, entries }).ok,
  );
  ok(
    writeLearnings(store, {
      format: 2,
      key: COMMON_KEY,
      readOnly: false,
      entries: common,
    }).ok,
  );
  return home;
}
const gitCalls: string[][] = [];
const okGit: RunGit = (args) => {
  gitCalls.push([...args]);
  if (args[0] === "rev-parse" && args.includes("--show-toplevel"))
    return { ok: true, stdout: "/work/r" };
  if (args[0] === "rev-parse") return { ok: true, stdout: "/work/r/.git" };
  if (args[0] === "config")
    return { ok: true, stdout: "https://github.com/berlysia/foo.git" };
  return { ok: false, status: 1 };
};
const base = (home: string) => ({
  home,
  cwd: "/work/r/sub",
  sessionId: "sess1",
  runGit: okGit,
  now: new Date("2026-10-22T00:00:00Z"),
  env: {},
});

describe("buildSceneContext", () => {
  it("injects a matching learning once for pre, again for fail, not a third time", () => {
    const home = setup([entry(1, "cmd:git commit")]);
    const pre = {
      ...base(home),
      kind: "pre" as const,
      command: "git commit -m x",
    };
    ok(buildSceneContext(pre)?.includes("title 1"));
    strictEqual(buildSceneContext(pre), null);
    const fail = { ...pre, kind: "fail" as const };
    ok(buildSceneContext(fail)?.includes("title 1"));
    strictEqual(buildSceneContext(fail), null);
  });
  it("keeps the dedup separate per agent", () => {
    const home = setup([entry(1, "cmd:git commit")]);
    const input = {
      ...base(home),
      kind: "pre" as const,
      command: "git commit",
    };
    ok(buildSceneContext(input));
    strictEqual(buildSceneContext(input), null);
    ok(buildSceneContext({ ...input, agentId: "sub-1" }));
  });
  it("matches path triggers by prefix on the toplevel-relative path", () => {
    const home = setup([entry(1, "path:mods/x/")]);
    const input = { ...base(home), kind: "path" as const };
    ok(buildSceneContext({ ...input, filePath: "/work/r/mods/x/a.ts" }));
    const home2 = setup([entry(1, "path:mods/x/")]);
    strictEqual(
      buildSceneContext({
        ...base(home2),
        kind: "path",
        filePath: "/work/r/mods/xy/a.ts",
      }),
      null,
    );
  });
  it("resolves the toplevel once per cwd but re-reads the origin every event", () => {
    const home = setup([entry(1, "cmd:git commit"), entry(2, "cmd:git push")]);
    gitCalls.length = 0;
    buildSceneContext({ ...base(home), kind: "pre", command: "git commit" });
    const first = gitCalls.length;
    ok(first > 0);
    // 宛先の再評価のため origin は毎回読む（toplevel の解決はキャッシュのまま）
    buildSceneContext({ ...base(home), kind: "pre", command: "git push" });
    strictEqual(
      gitCalls.filter((args) => args.includes("--show-toplevel")).length,
      1,
    );
    strictEqual(gitCalls.length, first + 3);
    strictEqual(
      gitCalls[gitCalls.length - 1]?.join(" "),
      "config --get-all remote.origin.url",
    );
    ok(
      gitCalls.every((args) => args[0] === "rev-parse" || args[0] === "config"),
    );
  });
  it("returns null for worker sessions, bad ids, no store and git failure", () => {
    const home = setup([entry(1, "cmd:git commit")]);
    const input = {
      ...base(home),
      kind: "pre" as const,
      command: "git commit",
    };
    strictEqual(
      buildSceneContext({ ...input, env: { AGENT_LEARNINGS_WORKER: "1" } }),
      null,
    );
    strictEqual(buildSceneContext({ ...input, sessionId: "../x" }), null);
    strictEqual(buildSceneContext({ ...input, agentId: "a/b" }), null);
    strictEqual(
      buildSceneContext({
        ...input,
        home: realpathSync(mkdtempSync(join(tmpdir(), "empty-"))),
      }),
      null,
    );
    strictEqual(
      buildSceneContext({
        ...input,
        sessionId: "other",
        runGit: () => ({ ok: false, status: 1 }),
      }),
      null,
    );
  });
  it("does not inject entries with a URL", () => {
    const home = setup([entry(1, "cmd:git commit", "see https://example.com")]);
    strictEqual(
      buildSceneContext({ ...base(home), kind: "pre", command: "git commit" }),
      null,
    );
  });
  it("records bytes that add up to the injected text", () => {
    const home = setup([
      entry(1, "cmd:git commit"),
      entry(2, "cmd:git commit"),
    ]);
    const text = buildSceneContext({
      ...base(home),
      kind: "pre",
      command: "git commit",
    });
    ok(text);
    const lines = readFileSync(
      join(sceneStateDir(home, "claude"), "sess1.injected"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { bytes: number });
    deepStrictEqual(
      lines.reduce((s, l) => s + l.bytes, 0),
      Buffer.byteLength(text),
    );
  });
});

describe("buildSceneContext injection records", () => {
  const injectionsOf = (home: string) =>
    parseInjectionLines(
      readFileSync(storePaths(defaultStoreDir(home)).injectionsLog, "utf8"),
    ).lines;
  it("ends the text with the feedback hint for the kind", () => {
    const home = setup([entry(1, "cmd:git commit")]);
    const text = buildSceneContext({
      ...base(home),
      kind: "pre",
      command: "git commit",
    });
    ok(text?.split("\n").at(-1)?.includes("--at=pre"));
  });
  it("writes reader claude on the record line", () => {
    const home = setup([entry(1, "cmd:git commit")]);
    ok(
      buildSceneContext({
        ...base(home),
        kind: "pre",
        command: "git commit",
      }),
    );
    strictEqual(injectionsOf(home)[0]?.reader, "claude");
  });
  it("records one line per injected learning with the matched trigger, and none for a suppressed repeat", () => {
    const home = setup([entry(1, "cmd:git commit"), entry(2, "cmd:git")]);
    const input = {
      ...base(home),
      kind: "pre" as const,
      command: "git commit -m x",
    };
    ok(buildSceneContext(input));
    const lines = injectionsOf(home);
    strictEqual(lines.length, 2);
    deepStrictEqual(
      lines.map((l) => [l.id, l.kind, l.trigger, l.repoKey]).sort(),
      [
        ["L-000000000001", "pre", "cmd:git commit", KEY],
        ["L-000000000002", "pre", "cmd:git", KEY],
      ],
    );
    strictEqual(buildSceneContext(input), null);
    strictEqual(injectionsOf(home).length, 2);
  });
  it("still returns the text when injections.log is a symlink", () => {
    const home = setup([entry(1, "cmd:git commit")]);
    const paths = storePaths(defaultStoreDir(home));
    mkdirSync(paths.state, { recursive: true });
    const target = join(home, "target.log");
    symlinkSync(target, paths.injectionsLog);
    ok(
      buildSceneContext({ ...base(home), kind: "pre", command: "git commit" }),
    );
    strictEqual(existsSync(target), false);
  });
  it(
    "returns the text and keeps .injected when .state is read-only",
    { skip: process.getuid?.() === 0 },
    () => {
      const home = setup([entry(1, "cmd:git commit")]);
      const paths = storePaths(defaultStoreDir(home));
      mkdirSync(paths.state, { recursive: true });
      chmodSync(paths.state, 0o500);
      try {
        const input = {
          ...base(home),
          kind: "pre" as const,
          command: "git commit",
        };
        ok(buildSceneContext(input)?.includes("title 1"));
        ok(
          readFileSync(
            join(sceneStateDir(home, "claude"), "sess1.injected"),
            "utf8",
          ).includes("L-000000000001"),
        );
        strictEqual(buildSceneContext(input), null);
      } finally {
        chmodSync(paths.state, 0o700);
      }
    },
  );
});

// ---- 有効ビューの共有 cache を使う入口（plan-6 T2） ---------------------------

const SHARED_REPO = "github.com/berlysia/foo";
const SHARED_DEST = "solo";
const SHARED_ENTRY_ID = "L-00000000abcd";
const SHARED_TIP = "a".repeat(40);

function writeSharedCollection(
  home: string,
  on: string | null,
  learningsRepo = "github.com/berlysia/learnings",
): string {
  const dir = join(home, ".config", "agent-collection");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      version: 1,
      learningsEnabled: true,
      destinations: [
        {
          id: SHARED_DEST,
          feedbackRepo: null,
          learningsRepo,
          authProfile: "work",
        },
      ],
      authProfiles: {
        work: {
          kind: "token-env",
          host: "github.com",
          expectedLogin: "berlysia",
          tokenEnv: "AGENT_COLLECTION_TOKEN",
        },
      },
      routes: [{ sourceRepo: SHARED_REPO, destination: SHARED_DEST }],
    }),
  );
  const loaded = loadCollectionConfig({ home, io: collectionFileIo });
  if (!loaded.ok) throw new Error(`config: ${loaded.reason}`);
  const destination = loaded.config.destinations.find(
    (entry) => entry.id === SHARED_DEST,
  );
  if (destination === undefined) throw new Error("missing destination");
  return destination.policyHash;
}

function sharedSnapshot(on: string | null) {
  return {
    destinationId: SHARED_DEST,
    ref: "agent-learnings/catalog",
    tip: SHARED_TIP,
    entries: [
      {
        sharedId: SHARED_ENTRY_ID,
        revision: 1,
        sourceRepo: SHARED_REPO,
        title: "共有のセッション学び",
        body: "共有の本文。",
        updated: "2026-10-15T01:02:03Z",
        src: null,
        why: null,
        on,
      },
    ],
    state: {
      version: 1 as const,
      origins: [],
      aliases: [],
      tombstones: [],
      processedEvents: [],
    },
    receipts: [],
  };
}

const sharedRunGit: RunGit = (args, cwd) => {
  if (args[0] === "rev-parse" && args.includes("--show-toplevel"))
    return { ok: true, stdout: cwd };
  if (args[0] === "rev-parse") return { ok: true, stdout: `${cwd}/.git` };
  if (args[0] === "config")
    return { ok: true, stdout: "https://github.com/berlysia/foo.git" };
  return { ok: false, status: 1 };
};

describe("buildSceneContext with the effective view", () => {
  const home = realpathSync(
    mkdtempSync(join(tmpdir(), "scene-context-shared-")),
  );
  const cwd = join(home, "projects/r");
  const store = defaultStoreDir(home);
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(store, ".git"), { recursive: true });
  mkdirSync(join(store, "repos"), { mode: 0o700 });
  ensureStateDirs(store);
  ok(
    writeLearnings(store, {
      format: 2,
      key: SHARED_REPO,
      readOnly: false,
      entries: [],
    }).ok,
  );
  ok(
    writeLearnings(store, {
      format: 2,
      key: COMMON_KEY,
      readOnly: false,
      entries: [],
    }).ok,
  );
  after(() => rmSync(home, { recursive: true, force: true }));

  it("injects the shared entry and records the reference", async () => {
    const policyHash = writeSharedCollection(home, "cmd:git commit");
    ok(
      (
        await writeGeneration(
          { home },
          {
            destinationId: SHARED_DEST,
            policyHash,
            catalogCommit: SHARED_TIP,
            catalog: sharedSnapshot("cmd:git commit"),
          },
        )
      ).ok,
    );
    const text = buildSceneContext({
      kind: "pre",
      command: "git commit -m x",
      home,
      cwd,
      sessionId: "sess1",
      runGit: sharedRunGit,
      now: new Date("2026-10-22T00:00:00Z"),
    });
    ok(text?.includes("共有のセッション学び"), text ?? "null");
    const injected = readInjected(sceneStateDir(home, "claude"), "sess1");
    ok(injected !== null);
    strictEqual(
      injected.records.some(
        (record) => record.ref === `${SHARED_DEST}:${SHARED_ENTRY_ID}`,
      ),
      true,
    );
  });

  it("does not inject shared entries once the route policy changes", () => {
    writeSharedCollection(
      home,
      "cmd:git commit",
      "github.com/berlysia/learnings-v2",
    );
    const text = buildSceneContext({
      kind: "pre",
      command: "git commit -m x",
      home,
      cwd,
      sessionId: "sess2",
      runGit: sharedRunGit,
      now: new Date("2026-10-22T00:00:00Z"),
    });
    strictEqual(text, null);
  });
});

import { writeFileSync } from "node:fs";
import { writeGeneration } from "../../lib/agent-collection/cache.ts";
import { loadCollectionConfig } from "../../lib/agent-collection/config.ts";
import { collectionFileIo } from "../../lib/agent-collection/effective-view.ts";
import { readInjected } from "../../lib/agent-learnings/core/scene-state.ts";

it("refreshes a cached repo key when origin changes in the same cwd/session", () => {
  const home = setup([entry(1, "cmd:git commit")]);
  const companyKey = "github.com/acme/other";
  ok(
    writeLearnings(defaultStoreDir(home), {
      format: 2,
      key: companyKey,
      readOnly: false,
      entries: [
        {
          ...entry(2, "cmd:git push"),
          title: "new source",
          repos: [companyKey],
        },
      ],
    }).ok,
  );
  let origin = "git@github.com:berlysia/foo.git";
  const input = {
    ...base(home),
    runGit: ((args, cwd) =>
      args[0] === "config"
        ? { ok: true, stdout: origin }
        : base(home).runGit(args, cwd)) as RunGit,
  };
  ok(
    buildSceneContext({
      ...input,
      kind: "pre",
      command: "git commit",
    })?.includes("title 1"),
  );
  origin = "git@github.com:acme/other.git";
  const text = buildSceneContext({
    ...input,
    kind: "pre",
    command: "git push",
  });
  ok(text?.includes("new source"), text ?? "null");
  strictEqual(text?.includes("title 1"), false);
});
