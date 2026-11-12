import { writeGeneration } from "../../lib/agent-collection/cache.ts";
import { LEARNINGS_CATALOG_BRANCH } from "../../lib/agent-collection/types.ts";
import { ok, strictEqual } from "node:assert";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { after, it } from "node:test";
import {
  runShareCli,
  type ShareCliDeps,
  type ShareExecution,
} from "../../cli/learnings-share.ts";
import { loadCollectionConfig } from "../../lib/agent-collection/config.ts";
import {
  nodeConfigIo,
  machineIdPath,
} from "../../lib/agent-collection/journal.ts";
import { defaultStoreDir } from "../../lib/agent-learnings/core/store.ts";
import { serializeCollectionEvent } from "../../lib/agent-collection/events.ts";
import {
  learningsInboxBranch,
  learningsInboxEventPath,
} from "../../lib/agent-collection/paths.ts";
import {
  type RemoteTreeRecord,
  type PublishTreeRequest,
} from "../../lib/agent-collection/types.ts";
import {
  MACHINE_ID,
  OTHER_MACHINE_ID,
  REPO_KEY,
  personalTokenConfigDocument,
  makePutEvent,
  makeSourceEntry,
  makeUuid,
} from "../support/agent-collection-fixtures.ts";
const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "al-network-")));
  roots.push(home);
  const file = join(home, ".config/agent-collection/config.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(personalTokenConfigDocument()));
  const loaded = loadCollectionConfig({ home, io: nodeConfigIo() });
  ok(loaded.ok);
  const dest = loaded.config.destinations.find((d) => d.id === "personal");
  ok(dest);
  const store = defaultStoreDir(home);
  const trees = new Map<
    string,
    { tip: string; records: readonly RemoteTreeRecord[] }
  >();
  const publishes: PublishTreeRequest[] = [];
  let beforeRead: (() => void) | null = null;
  let beforeAuth: (() => void) | null = null;
  const execution: ShareExecution = {
    authorize: async () => {
      beforeAuth?.();
      return { ok: true };
    },
    transport: {
      readRef: async (request) => {
        const tree = trees.get(request.ref);
        return tree
          ? { ok: true, value: { ref: request.ref, tip: tree.tip } }
          : { ok: false, error: { kind: "missing-ref", ref: request.ref } };
      },
      readTree: async (request) => {
        beforeRead?.();
        const tree = trees.get(request.ref);
        return tree
          ? {
              ok: true,
              value: { ref: request.ref, tip: tree.tip, records: tree.records },
            }
          : { ok: false, error: { kind: "missing-ref", ref: request.ref } };
      },
      publishTree: async (request) => {
        publishes.push(request);
        const tip = String(publishes.length + 10).padStart(40, "0");
        trees.set(request.ref, { tip, records: request.records });
        return { ok: true, value: { tip, ref: request.ref } };
      },
    },
  };
  const deps: ShareCliDeps = {
    cwd: "/work/dotfiles",
    home,
    store,
    now: new Date("2026-11-12T00:00:00Z"),
    runGit: (args, cwd) =>
      args[0] === "config"
        ? { ok: true, stdout: "https://github.com/berlysia/dotfiles.git" }
        : args[0] === "rev-parse"
          ? { ok: true, stdout: cwd + "/.git" }
          : { ok: true, stdout: "" },
    human: true,
    execution,
  };
  const seed = (machine: string, n: number) => {
    const branch = learningsInboxBranch(machine);
    ok(branch.ok);
    const event = makePutEvent({
      destination: "personal",
      policyHash: dest.policyHash,
      eventId: makeUuid(n),
      sourceEntry: makeSourceEntry({
        machineId: machine,
        localId: `L-${String(n).padStart(12, "0")}`,
      }),
    });
    const path = learningsInboxEventPath(machine, event.eventId);
    ok(path.ok);
    trees.set(branch.branch, {
      tip: String(n).padStart(40, "0"),
      records: [
        {
          path: path.path,
          mode: "100644",
          bytes: Buffer.from(serializeCollectionEvent(event)),
        },
      ],
    });
  };
  return {
    home,
    store,
    deps,
    trees,
    publishes,
    seed,
    file,
    setBeforeRead: (fn: () => void) => {
      beforeRead = fn;
    },
    setBeforeAuth: (fn: () => void) => {
      beforeAuth = fn;
    },
  };
}
it("process explicitly selected two machines without local identity or source store", async () => {
  const f = setup();
  f.seed(MACHINE_ID, 501);
  f.seed(OTHER_MACHINE_ID, 502);
  const result = await runShareCli(
    ["process", "--machine", MACHINE_ID, "--machine", OTHER_MACHINE_ID],
    f.deps,
  );
  strictEqual(result.exitCode, 0, result.stderr + result.stdout);
  strictEqual(f.publishes.length, 1);
  ok(
    f.publishes[0]?.records.filter((r) =>
      r.path.startsWith("learnings/entries/"),
    ).length === 2,
  );
  ok(!existsSync(machineIdPath(f.store)));
});
it("collect dry-run does not create destination lock or machine identity", async () => {
  const f = setup();
  await runShareCli(["collect", "--dry-run"], f.deps);
  ok(!existsSync(machineIdPath(f.store)));
  ok(!existsSync(join(f.home, ".local/share/agent-collection")));
});
it("collector rechecks no-sync after reading remote inbox before publication", async () => {
  const f = setup();
  mkdirSync(join(f.store, ".git"), { recursive: true });
  f.seed(MACHINE_ID, 503);
  f.setBeforeRead(() =>
    writeFileSync(
      join(dirname(f.file), "no-sync.json"),
      JSON.stringify({ version: 1, repos: [REPO_KEY] }),
    ),
  );
  const result = await runShareCli(
    ["process", "--machine", MACHINE_ID],
    f.deps,
  );
  ok(result.exitCode !== 0, result.stdout);
  strictEqual(f.publishes.length, 0);
});
it("collector blocks configuration changes while authorization awaits", async () => {
  const f = setup();
  mkdirSync(join(f.store, ".git"), { recursive: true });
  f.seed(MACHINE_ID, 504);
  f.setBeforeAuth(() =>
    writeFileSync(
      f.file,
      JSON.stringify({
        ...personalTokenConfigDocument(),
        learningsEnabled: false,
      }),
    ),
  );
  const result = await runShareCli(
    ["process", "--machine", MACHINE_ID],
    f.deps,
  );
  ok(result.exitCode !== 0, result.stdout);
  strictEqual(f.publishes.length, 0);
});

it("shared edits reject entries from a different source before initializing identity", async () => {
  const f = setup();
  const loaded = loadCollectionConfig({ home: f.home, io: nodeConfigIo() });
  ok(loaded.ok);
  const dest = loaded.config.destinations.find((d) => d.id === "personal");
  ok(dest);
  const cached = await writeGeneration(
    { home: f.home },
    {
      destinationId: "personal",
      policyHash: dest.policyHash,
      catalogCommit: "a".repeat(40),
      catalog: {
        destinationId: "personal",
        ref: LEARNINGS_CATALOG_BRANCH,
        tip: "a".repeat(40),
        entries: [
          {
            sharedId: "L-123456789abc",
            revision: 1,
            sourceRepo: "github.com/berlysia/other",
            title: "foreign",
            body: "foreign source body",
            updated: "2026-11-12T00:00:00Z",
            src: null,
            why: null,
            on: null,
          },
        ],
        state: {
          version: 1,
          origins: [],
          aliases: [],
          tombstones: [],
          processedEvents: [],
        },
        receipts: [],
      },
    },
  );
  ok(cached.ok);
  const result = await runShareCli(
    ["propose", "personal:L-123456789abc", "--revision=1"],
    f.deps,
  );
  strictEqual(result.exitCode, 1, result.stderr);
  ok(!existsSync(machineIdPath(f.store)));
  ok(result.stderr.includes("source"));
});
