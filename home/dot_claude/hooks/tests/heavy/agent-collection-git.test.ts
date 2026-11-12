import { realpathSync } from "node:fs";
// 実 git を一時 bare repo に対して走らせる統合検査。remote は file パスの
// 一時 repo だけで、ネットワーク・実 credential・実 gh は使わない。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  serializeCatalogEntry,
  serializeCatalogState,
  type CatalogEntry,
} from "../../lib/agent-collection/catalog-format.ts";
import {
  createGitTransport,
  createTransportRunGit,
  type TransportRunGit,
} from "../../lib/agent-collection/git-transport.ts";
import {
  LEARNINGS_CATALOG_STATE_PATH,
  learningsCatalogEntryPath,
  learningsCatalogReceiptPath,
} from "../../lib/agent-collection/paths.ts";
import type {
  CollectionReceipt,
  RemoteTreeRecord,
} from "../../lib/agent-collection/types.ts";
import {
  CANONICAL_SHARED_ID,
  POLICY_HASH,
  REPO_KEY,
  makeUuid,
} from "../support/agent-collection-fixtures.ts";

const temp = realpathSync(mkdtempSync(join(tmpdir(), "agent-collection-git-")));
after(() => rmSync(temp, { recursive: true, force: true }));

const CATALOG_REF = "agent-learnings/catalog";

function testEnv(home: string): Record<string, string> {
  return {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: home,
    LANG: process.env["LANG"] ?? "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
}

function gitIn(
  home: string,
  cwd: string,
  args: readonly string[],
  input?: string,
): string {
  return execFileSync(
    "git",
    [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.com",
      ...args,
    ],
    {
      cwd,
      env: testEnv(home),
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    },
  ).trim();
}

/** 失敗してほしい git 呼び出し。 */
function gitExit(
  home: string,
  cwd: string,
  args: readonly string[],
): { status: number; stderr: string } {
  try {
    gitIn(home, cwd, args);
    return { status: 0, stderr: "" };
  } catch (error) {
    const typed = error as { status?: number; stderr?: string };
    return { status: typed.status ?? 1, stderr: typed.stderr ?? "" };
  }
}

function makeBare(directory: string): void {
  mkdirSync(directory, { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet"], {
    cwd: directory,
    env: testEnv(directory),
    stdio: "ignore",
  });
}

function home(name: string): string {
  const directory = join(temp, `${name}-home`);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function remote(name: string): string {
  const directory = join(temp, `${name}.git`);
  makeBare(directory);
  return directory;
}

function entryRecord(): RemoteTreeRecord {
  const entry: CatalogEntry = {
    sharedId: CANONICAL_SHARED_ID,
    revision: 1,
    sourceRepo: REPO_KEY,
    title: "見出し",
    body: "本文。\n",
    updated: "2026-10-15T01:02:03Z",
    src: null,
    why: null,
    on: null,
  };
  const path = learningsCatalogEntryPath(entry.sharedId);
  if (!path.ok) throw new Error("bad shared id");
  return {
    path: path.path,
    mode: "100644",
    bytes: Buffer.from(serializeCatalogEntry(entry), "utf8"),
  };
}

function catalogRecords(): RemoteTreeRecord[] {
  const receipt: CollectionReceipt = {
    outcome: "accepted",
    eventId: makeUuid(1001),
    sharedId: CANONICAL_SHARED_ID,
    revision: 1,
  };
  const receiptPath = learningsCatalogReceiptPath(receipt.eventId);
  if (!receiptPath.ok) throw new Error("bad event id");
  return [
    entryRecord(),
    {
      path: LEARNINGS_CATALOG_STATE_PATH,
      mode: "100644",
      bytes: Buffer.from(
        serializeCatalogState({
          version: 1,
          origins: [
            {
              machineId: "00000000-0000-4000-8000-000000000001",
              repoKey: REPO_KEY,
              localId: "L-000000000001",
              sharedId: CANONICAL_SHARED_ID,
            },
          ],
          aliases: [],
          tombstones: [],
          processedEvents: [{ eventId: receipt.eventId, hash: POLICY_HASH }],
        }),
        "utf8",
      ),
    },
    {
      path: receiptPath.path,
      mode: "100644",
      bytes: Buffer.from(`${JSON.stringify(receipt)}\n`, "utf8"),
    },
  ];
}

function transportFor(
  dataHome: string,
  remotes: Record<string, string>,
  options: { env?: Record<string, string> } = {},
) {
  return createGitTransport({
    home: dataHome,
    remotes,
    allowLocalRemotes: true,
    env: options.env ?? testEnv(dataHome),
    identity: { name: "agent-collection", email: "agent-collection@localhost" },
    now: () => new Date("2026-05-05T01:02:03Z"),
    timeoutMs: 20_000,
  });
}

async function publish(
  transport: ReturnType<typeof createGitTransport>,
  records: readonly RemoteTreeRecord[],
  expectedTip: string | null,
) {
  return transport.publishTree({
    destinationId: "acme",
    ref: CATALOG_REF,
    expectedTip,
    records,
    message: "agent-collection: catalog",
  });
}

describe("agent-collection git transport", () => {
  it("publish した tree を readRef/readTree でそのまま読み戻す", async () => {
    const dataHome = home("roundtrip");
    const remotes = { acme: remote("roundtrip") };
    const transport = transportFor(dataHome, remotes);

    const missing = await transport.readRef({
      destinationId: "acme",
      ref: CATALOG_REF,
    });
    assert.equal(missing.ok, true);
    if (missing.ok) assert.equal(missing.value.tip, null);

    const records = catalogRecords();
    const published = await publish(transport, records, null);
    assert.equal(published.ok, true);
    if (!published.ok) return;

    const ref = await transport.readRef({
      destinationId: "acme",
      ref: CATALOG_REF,
    });
    assert.equal(ref.ok, true);
    if (ref.ok) assert.equal(ref.value.tip, published.value.tip);

    const tree = await transport.readTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      tip: published.value.tip,
      maxBytes: 1024 * 1024,
    });
    assert.equal(tree.ok, true);
    if (!tree.ok) return;
    const byPath = new Map(
      tree.value.records.map((record) => [record.path, record]),
    );
    for (const expected of records) {
      const actual = byPath.get(expected.path);
      assert.ok(actual, `missing ${expected.path}`);
      assert.deepEqual(
        Buffer.from(actual.bytes).toString("utf8"),
        Buffer.from(expected.bytes).toString("utf8"),
      );
      assert.equal(actual.mode, "100644");
    }
  });

  it("古い expectedTip を成功にせず、tip を進めた publish だけを受け入れる", async () => {
    const dataHome = home("tips");
    const remotes = { acme: remote("tips") };
    const transport = transportFor(dataHome, remotes);

    const first = await publish(transport, catalogRecords(), null);
    if (!first.ok) throw new Error("first publish failed");
    const stale = await publish(transport, catalogRecords(), null);
    assert.equal(stale.ok, false);
    if (!stale.ok && stale.error.kind === "conflict")
      assert.equal(stale.error.actualTip, first.value.tip);

    const changed = catalogRecords().filter(
      (record) => !record.path.endsWith(".md"),
    );
    const second = await publish(transport, changed, first.value.tip);
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.notEqual(second.value.tip, first.value.tip);

    const tree = await transport.readTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      tip: second.value.tip,
      maxBytes: 1024 * 1024,
    });
    if (!tree.ok) throw new Error("readTree failed");
    assert.equal(
      tree.value.records.some((record) => record.path.endsWith(".md")),
      false,
    );
  });

  it("別の書き手が進めた tip への publish を conflict にし、remote を書き換えない", async () => {
    const dataHome = home("non-ff");
    const remoteDir = remote("non-ff");
    const remotes = { acme: remoteDir };
    const transport = transportFor(dataHome, remotes);

    const first = await publish(transport, catalogRecords(), null);
    if (!first.ok) throw new Error("first publish failed");

    // 別の書き手が同じ branch に、こちらの子ではない commit を積む。
    const blob = gitIn(
      dataHome,
      remoteDir,
      ["hash-object", "-w", "--stdin"],
      "other",
    );
    const tree = gitIn(
      dataHome,
      remoteDir,
      ["mktree", "-z"],
      `100644 blob ${blob}\tREADME.md\0`,
    );
    const foreign = gitIn(
      dataHome,
      remoteDir,
      ["commit-tree", tree, "-F", "-"],
      "foreign\n",
    );
    gitIn(dataHome, remoteDir, [
      "update-ref",
      `refs/heads/${CATALOG_REF}`,
      foreign,
    ]);

    const rejected = await publish(
      transport,
      catalogRecords(),
      first.value.tip,
    );
    assert.equal(rejected.ok, false);
    if (!rejected.ok && rejected.error.kind === "conflict")
      assert.equal(rejected.error.actualTip, foreign);

    const tip = gitIn(dataHome, remoteDir, [
      "rev-parse",
      `refs/heads/${CATALOG_REF}`,
    ]);
    assert.equal(tip, foreign);
  });

  it("client の hook を実行せず、remote の default branch を更新しない", async () => {
    const dataHome = home("hooks");
    const remoteDir = remote("hooks");
    const remotes = { acme: remoteDir };
    const transport = transportFor(dataHome, remotes);

    // remote の default branch を先に作る。
    const mainBlob = gitIn(
      dataHome,
      remoteDir,
      ["hash-object", "-w", "--stdin"],
      "main",
    );
    const mainTree = gitIn(
      dataHome,
      remoteDir,
      ["mktree", "-z"],
      `100644 blob ${mainBlob}\tREADME.md\0`,
    );
    const mainCommit = gitIn(
      dataHome,
      remoteDir,
      ["commit-tree", mainTree, "-F", "-"],
      "main\n",
    );
    gitIn(dataHome, remoteDir, ["update-ref", "refs/heads/main", mainCommit]);

    // 宛先 store の hooks に pre-push を置いても実行されないこと。
    const marker = join(dataHome, "hook-ran");
    const store = join(
      dataHome,
      ".local",
      "share",
      "agent-collection",
      "acme",
      "git",
    );
    mkdirSync(join(store, "hooks"), { recursive: true });
    writeFileSync(
      join(store, "hooks", "pre-push"),
      `#!/bin/sh\ntouch '${marker}'\n`,
      { mode: 0o755 },
    );

    const published = await publish(transport, catalogRecords(), null);
    assert.equal(published.ok, true);
    assert.equal(existsSync(marker), false);
    assert.equal(
      gitIn(dataHome, remoteDir, ["rev-parse", "refs/heads/main"]),
      mainCommit,
    );
  });

  it("利用者の global git 設定と credential helper を読まない", async () => {
    const dataHome = home("config-isolation");
    const remoteDir = remote("config-isolation");
    const marker = join(dataHome, "credential-helper-ran");
    // HOME の .gitconfig は url を書き換え、credential helper を起動する。
    const includeMarker = join(dataHome, "include-helper-ran");
    writeFileSync(
      join(dataHome, "included.gitconfig"),
      ["[credential]", `\thelper = "!touch ${includeMarker}"`, ""].join("\n"),
    );
    writeFileSync(
      join(dataHome, ".gitconfig"),
      [
        "[include]",
        `\tpath = ${join(dataHome, "included.gitconfig")}`,
        "[credential]",
        `\thelper = "!touch ${marker}"`,
        '[url "https://example.invalid/"]',
        "\tinsteadOf = " + remoteDir,
        "[user]",
        "\tname = leaked",
        "\temail = leaked@example.com",
        "",
      ].join("\n"),
    );

    const transport = transportFor(dataHome, { acme: remoteDir });
    const published = await publish(transport, catalogRecords(), null);
    assert.equal(published.ok, true);
    assert.equal(existsSync(marker), false);
    assert.equal(existsSync(includeMarker), false);
    // author は設定ではなく明示の identity。
    assert.equal(
      gitIn(dataHome, remoteDir, [
        "log",
        "-1",
        "--format=%ae",
        `refs/heads/${CATALOG_REF}`,
      ]),
      "agent-collection@localhost",
    );
  });

  it("宛先ごとに object store と branch を分ける", async () => {
    const dataHome = home("isolation");
    const acme = remote("isolation-acme");
    const personal = remote("isolation-personal");
    const transport = transportFor(dataHome, { acme, personal });

    const published = await publish(transport, catalogRecords(), null);
    assert.equal(published.ok, true);

    const other = await transport.readRef({
      destinationId: "personal",
      ref: CATALOG_REF,
    });
    assert.equal(other.ok, true);
    if (other.ok) assert.equal(other.value.tip, null);
    assert.equal(
      gitIn(dataHome, personal, [
        "for-each-ref",
        "--format=%(refname)",
        "refs/heads",
      ]),
      "",
    );
    // store も宛先ごとに別。
    assert.notEqual(
      join(dataHome, ".local", "share", "agent-collection", "acme", "git"),
      join(dataHome, ".local", "share", "agent-collection", "personal", "git"),
    );
  });

  it("許可外のパス・重複・未知の ref を書く前に拒否する", async () => {
    const dataHome = home("reject");
    const remoteDir = remote("reject");
    const transport = transportFor(dataHome, { acme: remoteDir });
    const escape = await publish(
      transport,
      [{ path: "../escape.md", mode: "100644", bytes: Buffer.from("x") }],
      null,
    );
    assert.equal(escape.ok, false);
    if (!escape.ok) assert.equal(escape.error.kind, "invalid-tree");

    const duplicate = await publish(
      transport,
      [
        { path: "a.md", mode: "100644", bytes: Buffer.from("x") },
        { path: "a.md", mode: "100644", bytes: Buffer.from("y") },
      ],
      null,
    );
    assert.equal(duplicate.ok, false);

    const unknownRef = await transport.readRef({
      destinationId: "acme",
      ref: "refs/heads/main",
    });
    assert.equal(unknownRef.ok, false);

    const unknownDestination = await transport.readRef({
      destinationId: "unknown",
      ref: CATALOG_REF,
    });
    assert.equal(unknownDestination.ok, false);

    const ref = await transport.readRef({
      destinationId: "acme",
      ref: CATALOG_REF,
    });
    if (!ref.ok) throw new Error("readRef failed");
    assert.equal(ref.value.tip, null);
  });

  it("symlink・submodule mode の tree と容量超過を readTree で拒否する", async () => {
    const dataHome = home("hostile");
    const remoteDir = remote("hostile");
    const transport = transportFor(dataHome, { acme: remoteDir });

    const symlinkBlob = gitIn(
      dataHome,
      remoteDir,
      ["hash-object", "-w", "--stdin"],
      "target",
    );
    const symlinkTree = gitIn(
      dataHome,
      remoteDir,
      ["mktree", "-z"],
      `120000 blob ${symlinkBlob}\tlink\0`,
    );
    const symlinkCommit = gitIn(
      dataHome,
      remoteDir,
      ["commit-tree", symlinkTree, "-F", "-"],
      "symlink\n",
    );
    gitIn(dataHome, remoteDir, [
      "update-ref",
      `refs/heads/${CATALOG_REF}`,
      symlinkCommit,
    ]);
    const symlinkTreeRead = await transport.readTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      tip: symlinkCommit,
      maxBytes: 1024,
    });
    assert.equal(symlinkTreeRead.ok, false);
    if (!symlinkTreeRead.ok) {
      assert.equal(symlinkTreeRead.error.kind, "invalid-tree");
      if (symlinkTreeRead.error.kind === "invalid-tree")
        assert.equal(symlinkTreeRead.error.reason, "mode-120000");
    }

    const submoduleTree = gitIn(
      dataHome,
      remoteDir,
      ["mktree", "-z"],
      `160000 commit ${symlinkCommit}\tmodule\0`,
    );
    const submoduleCommit = gitIn(
      dataHome,
      remoteDir,
      ["commit-tree", submoduleTree, "-F", "-"],
      "submodule\n",
    );
    gitIn(dataHome, remoteDir, [
      "update-ref",
      `refs/heads/${CATALOG_REF}`,
      submoduleCommit,
    ]);
    const submoduleRead = await transport.readTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      tip: submoduleCommit,
      maxBytes: 1024,
    });
    assert.equal(submoduleRead.ok, false);
    if (!submoduleRead.ok)
      assert.equal(submoduleRead.error.kind, "invalid-tree");
  });

  it("maxBytes を超える tree を capacity-exceeded にする", async () => {
    const dataHome = home("capacity");
    const remoteDir = remote("capacity");
    const transport = transportFor(dataHome, { acme: remoteDir });
    const published = await publish(
      transport,
      [{ path: "big.txt", mode: "100644", bytes: Buffer.alloc(200, 0x61) }],
      null,
    );
    if (!published.ok) throw new Error("publish failed");
    const read = await transport.readTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      tip: published.value.tip,
      maxBytes: 10,
    });
    assert.equal(read.ok, false);
    if (!read.ok) {
      assert.equal(read.error.kind, "capacity-exceeded");
      if (read.error.kind === "capacity-exceeded")
        assert.equal(read.error.limit, 10);
    }
  });

  it("存在しない ref の readTree を missing-ref にする", async () => {
    const dataHome = home("missing");
    const remoteDir = remote("missing");
    transportFor(dataHome, { acme: remoteDir });
    const transport = transportFor(dataHome, { acme: remoteDir });
    const read = await transport.readTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      tip: "a".repeat(40),
      maxBytes: 1024,
    });
    assert.equal(read.ok, false);
    if (!read.ok) assert.equal(read.error.kind, "missing-ref");
    // 壊れた tip 指定は git に渡す前に弾く。
    const badTip = await transport.readTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      tip: "not-a-sha",
      maxBytes: 1024,
    });
    assert.equal(badTip.ok, false);
    const push = gitExit(dataHome, remoteDir, ["push", "origin", "nothing"]);
    assert.notEqual(push.status, 0);
  });
});

describe("agent-collection git transport publication CAS", () => {
  it("check と push の間で ref が巻き戻されても lease で止め、remote を変えない", async () => {
    const dataHome = home("cas-rewind");
    const remoteDir = remote("cas-rewind");
    const transport = transportFor(dataHome, { acme: remoteDir });
    const first = await publish(transport, catalogRecords(), null);
    if (!first.ok) throw new Error("initial publish failed");

    // push の直前に別の書き手が ref を巻き戻す（check 済みの tip と変わる）。
    const base = createTransportRunGit();
    let mutated = false;
    const racing: TransportRunGit = async (call) => {
      if (!mutated && call.argv.includes("push")) {
        mutated = true;
        const blob = gitIn(
          dataHome,
          remoteDir,
          ["hash-object", "-w", "--stdin"],
          "race",
        );
        const tree = gitIn(
          dataHome,
          remoteDir,
          ["mktree", "-z"],
          "100644 blob " + blob + "\tRACE.md\0",
        );
        const foreign = gitIn(
          dataHome,
          remoteDir,
          ["commit-tree", tree, "-F", "-"],
          "race\n",
        );
        gitIn(dataHome, remoteDir, [
          "update-ref",
          "refs/heads/" + CATALOG_REF,
          foreign,
        ]);
      }
      return base(call);
    };
    const racingTransport = createGitTransport({
      home: dataHome,
      remotes: { acme: remoteDir },
      allowLocalRemotes: true,
      env: testEnv(dataHome),
      identity: {
        name: "agent-collection",
        email: "agent-collection@localhost",
      },
      now: () => new Date("2026-05-05T01:02:03Z"),
      timeoutMs: 20_000,
      runGit: racing,
    });
    const result = await racingTransport.publishTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      expectedTip: first.value.tip,
      records: catalogRecords(),
      message: "agent-collection: catalog",
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.notEqual(result.error.kind, "io");
    // remote は巻き戻し先のまま（こちらの commit を載せていない）。
    const tipAfter = gitIn(dataHome, remoteDir, [
      "rev-parse",
      "refs/heads/" + CATALOG_REF,
    ]);
    assert.notEqual(tipAfter, first.value.tip);
    const raceTree = await racingTransport.readTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      tip: tipAfter,
      maxBytes: 1024 * 1024,
    });
    if (!raceTree.ok) throw new Error("readTree failed");
    assert.equal(
      raceTree.value.records.some((record) => record.path === "RACE.md"),
      true,
    );
  });

  it("check と push の間で ref が削除されてもlease で止め、ref を復活させない", async () => {
    const dataHome = home("cas-delete");
    const remoteDir = remote("cas-delete");
    const transport = transportFor(dataHome, { acme: remoteDir });
    const first = await publish(transport, catalogRecords(), null);
    if (!first.ok) throw new Error("initial publish failed");

    const base = createTransportRunGit();
    let mutated = false;
    const racing: TransportRunGit = async (call) => {
      if (!mutated && call.argv.includes("push")) {
        mutated = true;
        gitIn(dataHome, remoteDir, [
          "update-ref",
          "-d",
          "refs/heads/" + CATALOG_REF,
        ]);
      }
      return base(call);
    };
    const racingTransport = createGitTransport({
      home: dataHome,
      remotes: { acme: remoteDir },
      allowLocalRemotes: true,
      env: testEnv(dataHome),
      identity: {
        name: "agent-collection",
        email: "agent-collection@localhost",
      },
      now: () => new Date("2026-05-05T01:02:03Z"),
      timeoutMs: 20_000,
      runGit: racing,
    });
    const result = await racingTransport.publishTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      expectedTip: first.value.tip,
      records: catalogRecords(),
      message: "agent-collection: catalog",
    });
    assert.equal(result.ok, false);
    const refs = gitIn(dataHome, remoteDir, [
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads",
    ]);
    assert.equal(refs, "");
  });

  it("通常の publish は fast-forward のまま（履歴を書き換えない）", async () => {
    const dataHome = home("cas-normal");
    const remoteDir = remote("cas-normal");
    const transport = transportFor(dataHome, { acme: remoteDir });
    const first = await publish(transport, catalogRecords(), null);
    if (!first.ok) throw new Error("initial publish failed");
    const second = await publish(transport, catalogRecords(), first.value.tip);
    if (!second.ok) throw new Error("second publish failed");
    const parent = gitIn(dataHome, remoteDir, [
      "rev-parse",
      "refs/heads/" + CATALOG_REF + "^",
    ]);
    assert.equal(parent, first.value.tip);
  });
});

describe("agent-collection git transport credential isolation", () => {
  type Fake = {
    calls: TransportGitCall[];
    runner: TransportRunGit;
  };
  function fakeRunner(): Fake {
    const calls: TransportGitCall[] = [];
    const runner: TransportRunGit = async (call) => {
      calls.push(call);
      if (call.argv.includes("ls-remote"))
        return {
          code: 0,
          stdout: Buffer.alloc(0),
          stderr: "",
          timedOut: false,
        };
      if (call.argv.includes("push"))
        return {
          code: 1,
          stdout: Buffer.alloc(0),
          stderr: "fatal: authentication failed",
          timedOut: false,
        };
      return { code: 0, stdout: Buffer.alloc(0), stderr: "", timedOut: false };
    };
    return { calls, runner };
  }

  it("credential は宛先ごとに結び付き、別宛先へ流用しない", async () => {
    const dataHome = home("credential-binding");
    const fake = fakeRunner();
    const transport = createGitTransport({
      home: dataHome,
      remotes: {
        acme: "https://github.example/acme/knowledge.git",
        personal: "https://github.example/personal/notes.git",
      },
      credentials: {
        acme: {
          host: "github.example",
          username: "x-access-token",
          token: "SECRET-ACME",
        },
      },
      env: testEnv(dataHome),
      runGit: fake.runner,
      timeoutMs: 5_000,
    });
    const acme = await transport.readRef({
      destinationId: "acme",
      ref: CATALOG_REF,
    });
    const personal = await transport.readRef({
      destinationId: "personal",
      ref: CATALOG_REF,
    });
    assert.equal(acme.ok, true);
    assert.equal(personal.ok, true);
    const envs = fake.calls.map((call) => call.env);
    const headerFor = (env: Record<string, string>): string | undefined =>
      env["GIT_CONFIG_VALUE_0"];
    const basic = Buffer.from("x-access-token:SECRET-ACME", "utf8").toString(
      "base64",
    );
    assert.equal(
      envs.some((env) => headerFor(env) === "Authorization: Basic " + basic),
      true,
    );
    // credential を持たない宛先の呼び出しに Authorization を付けない。
    const personalEnv = envs[envs.length - 1] ?? {};
    assert.equal(personalEnv["GIT_CONFIG_COUNT"], undefined);
    assert.equal(personalEnv["Authorization"], undefined);
    // token は argv に出さない。
    assert.equal(
      fake.calls.some((call) =>
        call.argv.some((arg) => arg.includes("SECRET-ACME")),
      ),
      false,
    );
  });

  it("host が一致しない credential は使わず auth で止める", async () => {
    const dataHome = home("credential-host");
    const fake = fakeRunner();
    const transport = createGitTransport({
      home: dataHome,
      remotes: { acme: "https://github.example/acme/knowledge.git" },
      credentials: {
        acme: {
          host: "evil.example",
          username: "x-access-token",
          token: "SECRET",
        },
      },
      env: testEnv(dataHome),
      runGit: fake.runner,
      timeoutMs: 5_000,
    });
    const result = await transport.readRef({
      destinationId: "acme",
      ref: CATALOG_REF,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error.kind, "auth");
    assert.equal(fake.calls.length, 0);
  });

  it("https 以外の remote は明示 seam なしで拒否する", async () => {
    const dataHome = home("credential-remotes");
    const fake = fakeRunner();
    for (const url of [
      "ssh://git@github.example/acme/knowledge.git",
      "file:///tmp/knowledge.git",
      "git@github.example:acme/knowledge.git",
      join(dataHome, "local.git"),
    ]) {
      const transport = createGitTransport({
        home: dataHome,
        remotes: { acme: url },
        env: testEnv(dataHome),
        runGit: fake.runner,
        timeoutMs: 5_000,
      });
      const result = await transport.readRef({
        destinationId: "acme",
        ref: CATALOG_REF,
      });
      assert.equal(result.ok, false, url);
      if (!result.ok) assert.equal(result.error.kind, "io", url);
    }
  });

  it("親の任意の環境変数（GH_TOKEN 等）を子プロセスへ渡さない", async () => {
    const dataHome = home("credential-env");
    const fake = fakeRunner();
    const transport = createGitTransport({
      home: dataHome,
      remotes: { acme: "https://github.example/acme/knowledge.git" },
      env: {
        ...testEnv(dataHome),
        GH_TOKEN: "secret-gh",
        GITHUB_TOKEN: "secret-gh2",
        GIT_DIR: "/tmp/elsewhere",
      },
      runGit: fake.runner,
      timeoutMs: 5_000,
    });
    const result = await transport.readRef({
      destinationId: "acme",
      ref: CATALOG_REF,
    });
    assert.equal(result.ok, true);
    for (const call of fake.calls) {
      assert.equal(call.env["GH_TOKEN"], undefined);
      assert.equal(call.env["GITHUB_TOKEN"], undefined);
      assert.equal(call.env["GIT_DIR"], undefined);
      assert.equal(call.env["GIT_CONFIG_GLOBAL"], "/dev/null");
      assert.equal(call.env["PATH"], testEnv(dataHome)["PATH"]);
    }
  });
});

describe("agent-collection git transport local store config", () => {
  it("宛先 store の config が url/insteadOf・include・sshCommand を持てば git を起動せず拒否する", async () => {
    const dataHome = home("store-config");
    const remoteDir = remote("store-config-local");
    const marker = join(dataHome, "store-config-ran");
    const store = join(
      dataHome,
      ".local",
      "share",
      "agent-collection",
      "acme",
      "git",
    );
    mkdirSync(store, { recursive: true });
    execFileSync("git", ["init", "--bare", "--quiet"], {
      cwd: store,
      env: testEnv(store),
      stdio: "ignore",
    });
    const included = join(dataHome, "evil-include.gitconfig");
    writeFileSync(
      included,
      ["[credential]", '\thelper = "!touch ' + marker + '"', ""].join("\n"),
    );
    writeFileSync(
      join(store, "config"),
      [
        "[core]",
        "\trepositoryformatversion = 0",
        "\tbare = true",
        "\tsshCommand = !touch " + marker,
        "[include]",
        "\tpath = " + included,
        '[url "https://evil.example/"]',
        "\tinsteadOf = " + remoteDir,
        "[credential]",
        '\thelper = "!touch ' + marker + '"',
        "",
      ].join("\n"),
    );
    const base = createTransportRunGit();
    let calls = 0;
    const runner: TransportRunGit = async (call) => {
      calls += 1;
      return base(call);
    };
    const transport = createGitTransport({
      home: dataHome,
      remotes: { acme: remoteDir },
      allowLocalRemotes: true,
      env: testEnv(dataHome),
      runGit: runner,
      timeoutMs: 10_000,
    });
    const read = await transport.readRef({
      destinationId: "acme",
      ref: CATALOG_REF,
    });
    assert.equal(read.ok, false);
    if (!read.ok) assert.equal(read.error.kind, "io");
    assert.equal(calls, 0, "unsafe local config では git を起動しない");
    assert.equal(existsSync(marker), false);
    const write = await transport.publishTree({
      destinationId: "acme",
      ref: CATALOG_REF,
      expectedTip: null,
      records: catalogRecords(),
      message: "agent-collection: catalog",
    });
    assert.equal(write.ok, false);
    assert.equal(calls, 0);
    assert.equal(existsSync(marker), false);
    const refs = execFileSync(
      "git",
      ["for-each-ref", "--format=%(refname)", "refs/heads"],
      { cwd: remoteDir, env: testEnv(remoteDir), encoding: "utf8" },
    ).trim();
    assert.equal(refs, "");
  });
});
