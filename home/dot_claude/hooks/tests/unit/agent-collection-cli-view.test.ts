import { ok, strictEqual } from "node:assert";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, it } from "node:test";
import {
  runLearningsCli,
  type RunLearningsCliDeps,
} from "../../cli/learnings.ts";
import { writeGeneration } from "../../lib/agent-collection/cache.ts";
import { loadCollectionConfig } from "../../lib/agent-collection/config.ts";
import {
  machineIdPath,
  nodeConfigIo,
} from "../../lib/agent-collection/journal.ts";
import { COMMON_KEY } from "../../lib/agent-learnings/core/learnings-file.ts";
import {
  defaultStoreDir,
  ensureStateDirs,
  storePaths,
  writeLearnings,
} from "../../lib/agent-learnings/core/store.ts";
import {
  MACHINE_ID,
  OTHER_MACHINE_ID,
  REPO_KEY,
  CANONICAL_SHARED_ID,
  ALIAS_SHARED_ID,
  makeUuid,
  personalTokenConfigDocument,
} from "../support/agent-collection-fixtures.ts";
const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
async function setup(
  options: {
    tombstone?: boolean;
    local?: boolean;
    sameOrigin?: boolean;
    on?: string | null;
    collision?: boolean;
    enabled?: boolean;
  } = {},
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "al-cli-view-")));
  roots.push(home);
  const store = defaultStoreDir(home);
  const now = new Date("2026-11-12T00:00:00Z");
  const config = {
    ...personalTokenConfigDocument(),
    learningsEnabled: options.enabled ?? true,
  };
  const configPath = join(home, ".config/agent-collection/config.json");
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify(config));
  const loaded = loadCollectionConfig({ home, io: nodeConfigIo() });
  ok(loaded.ok);
  const dest = loaded.config.destinations.find((d) => d.id === "personal");
  ok(dest);
  mkdirSync(join(store, ".git"), { recursive: true });
  mkdirSync(join(store, "repos"), { recursive: true });
  ensureStateDirs(store);
  const machinePath = machineIdPath(store);
  mkdirSync(dirname(machinePath), { recursive: true });
  writeFileSync(machinePath, MACHINE_ID + "\n");
  if (options.local)
    ok(
      writeLearnings(store, {
        format: 2,
        key: REPO_KEY,
        readOnly: false,
        entries: [
          {
            id: options.collision ? CANONICAL_SHARED_ID : "L-000000000001",
            title: "old-local-sentinel",
            body: "old local body",
            seen: 1,
            repos: [REPO_KEY],
            updated: "2026-11-01T00:00:00Z",
            extra: [],
          },
        ],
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
  const eventId = makeUuid(401);
  const written = await writeGeneration(
    { home, now: () => now },
    {
      destinationId: "personal",
      policyHash: dest.policyHash,
      catalogCommit: "a".repeat(40),
      catalog: {
        destinationId: "personal",
        ref: "learnings/catalog",
        tip: "a".repeat(40),
        entries: [
          {
            sharedId: CANONICAL_SHARED_ID,
            revision: options.tombstone ? 2 : 1,
            sourceRepo: REPO_KEY,
            title: "shared-sentinel",
            body: "canonical body",
            updated: "2026-11-02T00:00:00Z",
            on: options.on ?? null,
            src: null,
            why: null,
          },
        ],
        state: {
          version: 1,
          origins: [
            {
              machineId: options.sameOrigin ? MACHINE_ID : OTHER_MACHINE_ID,
              repoKey: REPO_KEY,
              localId: "L-000000000001",
              sharedId: CANONICAL_SHARED_ID,
            },
          ],
          aliases: [
            { aliasId: ALIAS_SHARED_ID, canonicalId: CANONICAL_SHARED_ID },
          ],
          tombstones: options.tombstone
            ? [{ sharedId: CANONICAL_SHARED_ID, revision: 2, eventId }]
            : [],
          processedEvents: options.tombstone
            ? [{ eventId, hash: "b".repeat(64) }]
            : [],
        },
        receipts: options.tombstone
          ? [
              {
                version: 1,
                eventId,
                destination: "personal",
                outcome: "accepted",
                sharedId: CANONICAL_SHARED_ID,
                revision: 2,
              },
            ]
          : [],
      },
    },
  );
  ok(written.ok, JSON.stringify(written));
  const deps: RunLearningsCliDeps = {
    cwd: "/work/dotfiles",
    home,
    now,
    readerEnv: "codex",
    isTty: false,
    agentEnv: true,
    feedbackReader: "codex",
    sessionId: "session-test",
    lockWaitMs: 10,
    runGit: (args, cwd) =>
      args[0] === "config"
        ? { ok: true, stdout: "https://github.com/berlysia/dotfiles.git" }
        : args[0] === "rev-parse"
          ? { ok: true, stdout: cwd + "/.git" }
          : { ok: true, stdout: "" },
    confirm: async () => false,
  };
  return { home, store, deps, configPath };
}
it("ordinary show suppresses same-origin local copies, including tombstones", async () => {
  for (const tombstone of [false, true]) {
    const { deps } = await setup({ local: true, sameOrigin: true, tombstone });
    const result = await runLearningsCli(["show"], deps);
    strictEqual(result.exitCode, 0);
    ok(!result.stdout.includes("old-local-sentinel"), result.stdout);
    strictEqual(result.stdout.includes("shared-sentinel"), !tombstone);
    const grep = await runLearningsCli(["show", "--grep=sentinel"], deps);
    strictEqual(grep.exitCode, 0, grep.stderr);
    ok(!grep.stdout.includes("old-local-sentinel"), grep.stdout);
    strictEqual(grep.stdout.includes("shared-sentinel"), !tombstone);
  }
});
it("qualified alias lookup resolves canonical ID; triggers match exact command", async () => {
  const { deps } = await setup({ on: "cmd:git commit" });
  const alias = await runLearningsCli(
    ["show", "--id=personal:" + ALIAS_SHARED_ID],
    deps,
  );
  strictEqual(alias.exitCode, 0, alias.stderr);
  ok(alias.stdout.includes("personal:" + CANONICAL_SHARED_ID));
  const wrong = await runLearningsCli(["show", "--on=cmd:git push"], deps);
  ok(!wrong.stdout.includes("shared-sentinel"));
  const matching = await runLearningsCli(
    ["show", "--grep=canonical", "--on=cmd:git commit"],
    deps,
  );
  ok(matching.stdout.includes("shared-sentinel"));
});
it("explicit destination cannot bypass disabled sharing or current source policy", async () => {
  const { deps, configPath } = await setup();
  writeFileSync(
    join(dirname(configPath), "no-sync.json"),
    JSON.stringify({ version: 1, repos: [REPO_KEY] }),
  );
  const result = await runLearningsCli(
    ["show", "--destination=personal"],
    deps,
  );
  ok(!result.stdout.includes("shared-sentinel"), result.stdout);
});
it("session show omits ambiguous bare IDs and preserves qualified explicit lookup", async () => {
  const { deps } = await setup({ local: true, collision: true });
  const automatic = await runLearningsCli(["show", "--on=session"], deps);
  ok(!automatic.stdout.includes("shared-sentinel"));
  ok(!automatic.stdout.includes("old-local-sentinel"));
  const explicit = await runLearningsCli(
    ["show", "--id=personal:" + CANONICAL_SHARED_ID],
    deps,
  );
  strictEqual(explicit.exitCode, 0);
  ok(explicit.stdout.includes("shared-sentinel"));
  ok(!explicit.stdout.includes("old-local-sentinel"));
});
it("Codex session metrics carry qualified refs and session feedback stays excluded", async () => {
  const { deps, store } = await setup();
  const result = await runLearningsCli(["show", "--on=session"], deps);
  strictEqual(result.exitCode, 0);
  const lines = readFileSync(storePaths(store).injectionsLog, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  ok(
    lines.some(
      (line) =>
        line.kind === "session" &&
        line.reader === "codex" &&
        line.ref === "personal:" + CANONICAL_SHARED_ID,
    ),
  );
  const feedback = await runLearningsCli(
    ["feedback", "personal:" + CANONICAL_SHARED_ID, "helpful", "--at=session"],
    deps,
  );
  strictEqual(feedback.exitCode, 1);
  ok(feedback.stderr.includes("開始時"));
});
it("explicit destination respects disabled communication and shared cache works without local store", async () => {
  const disabled = await setup({ enabled: false });
  const hidden = await runLearningsCli(
    ["show", "--destination=personal"],
    disabled.deps,
  );
  ok(!hidden.stdout.includes("shared-sentinel"));
  const cached = await setup();
  rmSync(cached.store, { recursive: true, force: true });
  const result = await runLearningsCli(
    ["show", "--grep=canonical"],
    cached.deps,
  );
  strictEqual(result.exitCode, 0);
  ok(result.stdout.includes("shared-sentinel"));
});

it("ambiguous bare lookup and wrong destination require an explicit valid reference", async () => {
  const f = await setup({ local: true, collision: true });
  const ambiguous = await runLearningsCli(
    ["show", `--id=${CANONICAL_SHARED_ID}`],
    f.deps,
  );
  strictEqual(ambiguous.exitCode, 1);
  ok(ambiguous.stderr.includes("宛先"));
  const wrong = await runLearningsCli(
    ["show", `--id=company:${CANONICAL_SHARED_ID}`],
    f.deps,
  );
  strictEqual(wrong.exitCode, 1);
  const missing = await runLearningsCli(
    ["show", "--destination=missing"],
    f.deps,
  );
  strictEqual(missing.exitCode, 1);
});
