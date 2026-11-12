import { ok, strictEqual } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { RunGit } from "../../lib/run-git.ts";
import { loadCollectionConfig } from "../../lib/agent-collection/config.ts";
import { collectionFileIo } from "../../lib/agent-collection/effective-view.ts";
import { writeGeneration } from "../../lib/agent-collection/cache.ts";
import {
  COMMON_KEY,
  type LearningEntry,
} from "../../lib/agent-learnings/core/learnings-file.ts";
import { parseInjectionLines } from "../../lib/agent-learnings/core/metrics.ts";
import {
  injectScene,
  loadEffectiveInjection,
  type InjectSceneInput,
} from "../../lib/agent-learnings/core/scene-inject.ts";
import { readInjected } from "../../lib/agent-learnings/core/scene-state.ts";
import {
  cmdSituations,
  pathSituation,
} from "../../lib/agent-learnings/core/scene.ts";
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
const entry = (n: number, on: string): LearningEntry => ({
  id: `L-${n.toString(16).padStart(12, "0")}`,
  title: `title ${n}`,
  body: `body ${n}`,
  seen: 1,
  repos: [KEY],
  updated: "2026-10-01T00:00:00Z",
  extra: [["on", on]],
});

function setup(entries: LearningEntry[]) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "scene-inject-")));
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
      entries: [],
    }).ok,
  );
  return { home, store };
}

// toplevel は cwd 自身。実 git は使わない
const fakeGit: RunGit = (args, cwd) => {
  if (args[0] === "rev-parse" && args.includes("--show-toplevel"))
    return { ok: true, stdout: cwd };
  if (args[0] === "rev-parse") return { ok: true, stdout: `${cwd}/.git` };
  if (args[0] === "config")
    return { ok: true, stdout: "https://github.com/berlysia/foo.git" };
  return { ok: false, status: 1 };
};

function input(
  home: string,
  store: string,
  over: Partial<InjectSceneInput> = {},
): InjectSceneInput {
  return {
    stateDir: sceneStateDir(home, "codex"),
    store,
    cwd: join(home, "projects/r"),
    sessionId: "sess1",
    agent: "main",
    reader: "codex",
    kind: "pre",
    situations: () => cmdSituations("git commit -m x"),
    hint: "hint line",
    runGit: fakeGit,
    now: new Date("2026-10-22T00:00:00Z"),
    protectedPaths: [],
    ...over,
  };
}

describe("injectScene", () => {
  it("injects for codex, writes state only under the given stateDir, and records reader codex", () => {
    const { home, store } = setup([entry(1, "cmd:git commit")]);
    mkdirSync(join(home, "projects/r"), { recursive: true });
    const text = injectScene(input(home, store));
    ok(text?.includes("title 1"));
    ok(text?.endsWith("hint line"));
    const stateDir = sceneStateDir(home, "codex");
    ok(existsSync(join(stateDir, "sess1.injected")));
    ok(!existsSync(join(home, ".claude")));
    const lines = parseInjectionLines(
      readFileSync(storePaths(store).injectionsLog, "utf8"),
    ).lines;
    strictEqual(lines.length, 1);
    strictEqual(lines[0]?.reader, "codex");
    strictEqual(lines[0]?.kind, "pre");
    // 同じ入力の 2 回目は重複抑止で何も出ない
    strictEqual(injectScene(input(home, store)), null);
  });

  it("accepts a UUIDv7-shaped session id", () => {
    const { home, store } = setup([entry(1, "cmd:git commit")]);
    mkdirSync(join(home, "projects/r"), { recursive: true });
    ok(
      injectScene(
        input(home, store, {
          sessionId: "01a16273-26c8-76f1-9229-5417cafa289a",
        }),
      ),
    );
  });

  describe("protectedPaths", () => {
    const protectedOf = (home: string, store: string) => [
      sceneStateDir(home, "codex"),
      store,
    ];
    const run = (home: string, store: string, cwd: string) =>
      injectScene(
        input(home, store, { cwd, protectedPaths: protectedOf(home, store) }),
      );

    it("injects normally for an unrelated cwd (positive control)", () => {
      const { home, store } = setup([entry(1, "cmd:git commit")]);
      const cwd = join(home, "projects/r");
      mkdirSync(cwd, { recursive: true });
      ok(run(home, store, cwd));
    });

    it("does nothing when cwd is, contains, or is inside a protected path", () => {
      const cases: Array<(home: string, store: string) => string> = [
        (home) => home,
        (home) => join(home, ".local/share"),
        (_home, store) => store,
        (_home, store) => join(store, "sub"),
        (_home, store) => join(store, ".state"),
        (home) => join(home, ".codex/state/agent-learnings/x"),
      ];
      for (const pick of cases) {
        const { home, store } = setup([entry(1, "cmd:git commit")]);
        const cwd = pick(home, store);
        mkdirSync(cwd, { recursive: true });
        strictEqual(run(home, store, cwd), null, cwd);
      }
    });

    it("does nothing when cwd is a symlink to a protected path", () => {
      const { home, store } = setup([entry(1, "cmd:git commit")]);
      const link = join(home, "link");
      symlinkSync(home, link);
      strictEqual(run(home, store, link), null);
    });

    it("does nothing when a not-yet-existing stateDir would be under cwd", () => {
      const { home, store } = setup([entry(1, "cmd:git commit")]);
      const cwd = join(home, ".codex");
      mkdirSync(cwd, { recursive: true });
      strictEqual(run(home, store, cwd), null);
    });

    it("injects when the stateDir does not exist yet and cwd is a sibling under its parent", () => {
      const { home, store } = setup([entry(1, "cmd:git commit")]);
      const cwd = join(home, ".codex/other");
      mkdirSync(cwd, { recursive: true });
      ok(run(home, store, cwd));
    });

    it("does not check overlap when protectedPaths is empty (cwd = home)", () => {
      const { home, store } = setup([entry(1, "cmd:git commit")]);
      ok(injectScene(input(home, store, { cwd: home })));
    });
  });
});

describe("injectScene with until", () => {
  // now は 2026-10-22 前後（時差で日付が動いても 10-01 と 11-30 は境界に触れない）
  const dated = (n: number, on: string, until: string): LearningEntry => ({
    ...entry(n, on),
    extra: [
      ["on", on],
      ["until", until],
    ],
  });
  it("injects an entry before its until and not after it (cmd: trigger)", () => {
    const live = setup([dated(1, "cmd:git commit", "2026-11-30")]);
    mkdirSync(join(live.home, "projects/r"), { recursive: true });
    ok(injectScene(input(live.home, live.store))?.includes("title 1"));
    const dead = setup([dated(1, "cmd:git commit", "2026-10-01")]);
    mkdirSync(join(dead.home, "projects/r"), { recursive: true });
    strictEqual(injectScene(input(dead.home, dead.store)), null);
  });
  it("does not inject an expired entry for a path: trigger", () => {
    const situations = (toplevel: string) => {
      const found = pathSituation({
        cwd: toplevel,
        toplevel,
        filePath: "src/a.ts",
      });
      return found === null ? [] : [found];
    };
    const live = setup([dated(1, "path:src/", "2026-11-30")]);
    mkdirSync(join(live.home, "projects/r"), { recursive: true });
    ok(injectScene(input(live.home, live.store, { situations })));
    const dead = setup([dated(1, "path:src/", "2026-10-01")]);
    mkdirSync(join(dead.home, "projects/r"), { recursive: true });
    strictEqual(
      injectScene(input(dead.home, dead.store, { situations })),
      null,
    );
  });
  it("does not inject an entry whose until is malformed", () => {
    const bad = setup([dated(1, "cmd:git commit", "2026-13-40")]);
    mkdirSync(join(bad.home, "projects/r"), { recursive: true });
    strictEqual(injectScene(input(bad.home, bad.store)), null);
  });
});

describe("core does not depend on claude/ or codex/", () => {
  it("has no import of ../claude/ or ../codex/ in core files", () => {
    const coreDir = join(
      dirname(fileURLToPath(import.meta.url)),
      "../../lib/agent-learnings/core",
    );
    const offenders: string[] = [];
    for (const name of readdirSync(coreDir)) {
      if (!name.endsWith(".ts")) continue;
      const text = readFileSync(join(coreDir, name), "utf8");
      const specifiers = [
        ...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g),
      ].map((m) => m[1] ?? "");
      for (const s of specifiers)
        if (/(^|\/)(claude|codex)\//.test(s)) offenders.push(`${name}: ${s}`);
    }
    strictEqual(offenders.join("\n"), "");
  });
});

// ---- 有効ビュー経由の注入（plan-6 T2） ----------------------------------------

const SHARED_REPO = "github.com/berlysia/foo";
const DESTINATION = "solo";
const SHARED_ID = "L-00000000abcd";
const TIP = "a".repeat(40);

function writeSharedConfig(
  home: string,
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
          id: DESTINATION,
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
      routes: [{ sourceRepo: SHARED_REPO, destination: DESTINATION }],
    }),
  );
  const loaded = loadCollectionConfig({ home, io: collectionFileIo });
  if (!loaded.ok) throw new Error(`config: ${loaded.reason}`);
  const destination = loaded.config.destinations.find(
    (entry) => entry.id === DESTINATION,
  );
  if (destination === undefined) throw new Error("missing destination");
  return destination.policyHash;
}

function sharedCatalog(over: { on?: string | null; title?: string } = {}) {
  return {
    destinationId: DESTINATION,
    ref: "agent-learnings/catalog",
    tip: TIP,
    entries: [
      {
        sharedId: SHARED_ID,
        revision: 1,
        sourceRepo: SHARED_REPO,
        title: over.title ?? "共有の学び",
        body: "共有の本文。",
        updated: "2026-10-15T01:02:03Z",
        src: null,
        why: null,
        on: over.on === undefined ? "cmd:git commit" : over.on,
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

const withView = (
  home: string,
  store: string,
  over: Partial<InjectSceneInput> = {},
) => {
  const cwd = join(home, "projects/r");
  return input(home, store, {
    cwd,
    effective: ({ repoKey }) =>
      loadEffectiveInjection({ home, store, cwd, repoKey, runGit: fakeGit }),
    ...over,
  });
};

describe("injectScene with the effective view", () => {
  it("injects a shared entry and records the destination-qualified reference", async () => {
    const { home, store } = setup([]);
    mkdirSync(join(home, "projects/r"), { recursive: true });
    const policyHash = writeSharedConfig(home);
    ok(
      (
        await writeGeneration(
          { home },
          {
            destinationId: DESTINATION,
            policyHash,
            catalogCommit: TIP,
            catalog: sharedCatalog(),
          },
        )
      ).ok,
    );

    const text = injectScene(withView(home, store));
    ok(text?.includes("共有の学び"), text ?? "null");
    const injected = readInjected(sceneStateDir(home, "codex"), "sess1");
    ok(injected !== null);
    strictEqual(injected.records[0]?.id, SHARED_ID);
    strictEqual(injected.records[0]?.ref, `${DESTINATION}:${SHARED_ID}`);
  });

  it("does not inject shared entries after the route policy changes", async () => {
    const { home, store } = setup([entry(1, "cmd:git commit")]);
    mkdirSync(join(home, "projects/r"), { recursive: true });
    const policyHash = writeSharedConfig(home);
    ok(
      (
        await writeGeneration(
          { home },
          {
            destinationId: DESTINATION,
            policyHash,
            catalogCommit: TIP,
            catalog: sharedCatalog({ on: null }),
          },
        )
      ).ok,
    );
    // 宛先の repo を変えると policyHash が変わり、古い cache は使われない
    writeSharedConfig(home, "github.com/berlysia/learnings-v2");
    const text = injectScene(withView(home, store));
    ok(text?.includes("title 1"), text ?? "null");
    strictEqual(text?.includes("共有の学び"), false);
    const injected = readInjected(sceneStateDir(home, "codex"), "sess1");
    ok(injected !== null);
    strictEqual(injected.records[0]?.ref, undefined);
  });

  it("injects shared entries on the path and fail paths too", async () => {
    const { home, store } = setup([]);
    mkdirSync(join(home, "projects/r/src"), { recursive: true });
    const policyHash = writeSharedConfig(home);
    ok(
      (
        await writeGeneration(
          { home },
          {
            destinationId: DESTINATION,
            policyHash,
            catalogCommit: TIP,
            catalog: sharedCatalog({ on: "path:src/", title: "パスの共有" }),
          },
        )
      ).ok,
    );
    const text = injectScene(
      withView(home, store, {
        kind: "path",
        situations: () => [{ kind: "path", relPath: "src/a.ts" }],
      }),
    );
    ok(text?.includes("パスの共有"), text ?? "null");
    strictEqual(
      readInjected(sceneStateDir(home, "codex"), "sess1")?.records[0]?.ref,
      `${DESTINATION}:${SHARED_ID}`,
    );
  });

  it("injects shared entries after a failure with the same view", async () => {
    const { home, store } = setup([]);
    mkdirSync(join(home, "projects/r"), { recursive: true });
    const policyHash = writeSharedConfig(home);
    ok(
      (
        await writeGeneration(
          { home },
          {
            destinationId: DESTINATION,
            policyHash,
            catalogCommit: TIP,
            catalog: sharedCatalog({ title: "失敗の共有" }),
          },
        )
      ).ok,
    );
    const text = injectScene(withView(home, store, { kind: "fail" }));
    ok(text?.includes("失敗の共有"), text ?? "null");
  });

  it("keeps local injection when the shared cache is missing", () => {
    const { home, store } = setup([entry(1, "cmd:git commit")]);
    mkdirSync(join(home, "projects/r"), { recursive: true });
    writeSharedConfig(home);
    const text = injectScene(withView(home, store));
    ok(text?.includes("title 1"), text ?? "null");
  });

  it("does not attribute a reference when a local id collides with a shared id", async () => {
    const { home, store } = setup([
      { ...entry(1, "cmd:git commit"), id: SHARED_ID },
    ]);
    mkdirSync(join(home, "projects/r"), { recursive: true });
    const policyHash = writeSharedConfig(home);
    ok(
      (
        await writeGeneration(
          { home },
          {
            destinationId: DESTINATION,
            policyHash,
            catalogCommit: TIP,
            catalog: sharedCatalog({ title: "共有の衝突" }),
          },
        )
      ).ok,
    );
    // どちらの項目か明示の宛先が決まるまで、自動の注入では出さない
    strictEqual(injectScene(withView(home, store)), null);
    strictEqual(injectScene(withView(home, store)), null);
    const injected = readInjected(sceneStateDir(home, "codex"), "sess1");
    ok(injected !== null);
    strictEqual(injected.records.length, 0);
  });
});
