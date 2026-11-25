// J7b: 2 端末・2 宛先の通し検査。
//
// 一時 HOME と 2 個の bare repo だけで、A の保存→収集→送信→process→B の
// receive→show/注入 を通す。CLI（runLearningsCli / runShareCli）と実 Git の
// local bare remote だけを使い、ネットワーク・実 gh・実 credential は使わない。
// 会社の本文が個人の tree・履歴・queue・cache・注入に現れないことを内容で確かめる。
import { ok, strictEqual } from "node:assert";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  readStoredMachineId,
  runShareCli,
  type ShareCliDeps,
  type ShareExecution,
} from "../../cli/learnings-share.ts";
import {
  runLearningsCli,
  type RunLearningsCliDeps,
} from "../../cli/learnings.ts";
import { loadCollectionConfig } from "../../lib/agent-collection/config.ts";
import { loadEffectiveLearnings } from "../../lib/agent-collection/effective-view.ts";
import {
  createGitTransport,
  createTransportRunGit,
} from "../../lib/agent-collection/git-transport.ts";
import { nodeConfigIo } from "../../lib/agent-collection/journal.ts";
import {
  checkItemRoute,
  destinationOfConfig,
  resolveFeedbackSendRoute,
} from "../../lib/dotfiles-feedback/target.ts";
import { defaultStoreDir } from "../../lib/agent-learnings/core/store.ts";
import { keyToFileName } from "../../lib/repo-key.ts";
import { runGit } from "../../lib/run-git.ts";

const MACHINE_A = "11111111-1111-4111-8111-111111111111";
const MACHINE_B = "22222222-2222-4222-8222-222222222222";
const PERSONAL_REPO = "github.com/berlysia/dotfiles";
const COMPANY_REPO = "github.com/acme/app";
const NOW = new Date("2026-11-12T00:00:00Z");

const PERSONAL_SENTINEL = "PERSONAL-SENTINEL-9f1c2a";
const COMPANY_SENTINEL = "COMPANY-SENTINEL-4b8d70";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function gitEnv(home: string): Record<string, string> {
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

function git(home: string, cwd: string, args: readonly string[]): string {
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
      "-c",
      "init.defaultBranch=main",
      ...args,
    ],
    {
      cwd,
      env: gitEnv(home),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

function makeBare(home: string, path: string): string {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "--bare", "--quiet"], {
    cwd: path,
    env: gitEnv(home),
    stdio: "ignore",
  });
  return path;
}

/** source の作業 repo。origin は本番と同じ canonical な HTTPS 形だけを使う。 */
function makeSource(home: string, path: string, origin: string): string {
  mkdirSync(path, { recursive: true });
  git(home, path, ["init", "-q"]);
  writeFileSync(join(path, "README.md"), "# fixture\n", "utf8");
  git(home, path, ["add", "README.md"]);
  git(home, path, ["commit", "-q", "-m", "initial"]);
  git(home, path, ["remote", "add", "origin", origin]);
  return path;
}

/** 実装が読む形の設定。route は sourceRepo 完全一致で会社へ、個人は組み込み owner の既定。 */
function writeConfig(home: string): void {
  const dir = join(home, ".config", "agent-collection");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "config.json"),
    `${JSON.stringify(
      {
        version: 1,
        learningsEnabled: true,
        destinations: [
          {
            id: "personal",
            feedbackRepo: "github.com/berlysia/dotfiles-feedback",
            learningsRepo: "github.com/berlysia/learnings",
            authProfile: "personal",
          },
          {
            id: "company",
            feedbackRepo: null,
            learningsRepo: "github.com/acme/learnings",
            authProfile: "company",
          },
        ],
        authProfiles: {
          personal: {
            kind: "token-env",
            host: "github.com",
            expectedLogin: "berlysia",
            tokenEnv: "PERSONAL_LEARNINGS_TOKEN",
          },
          company: {
            kind: "token-env",
            host: "github.com",
            expectedLogin: "acme-bot",
            tokenEnv: "COMPANY_LEARNINGS_TOKEN",
          },
        },
        routes: [{ sourceRepo: COMPANY_REPO, destination: "company" }],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
}

type World = {
  root: string;
  homeA: string;
  homeB: string;
  sourceA: string;
  sourceB: string;
  companyA: string;
  companyB: string;
  personalRemote: string;
  companyRemote: string;
};

function makeWorld(): World {
  const root = realpathSync(
    mkdtempSync(join(tmpdir(), "agent-collection-e2e-")),
  );
  roots.push(root);
  const homeA = join(root, "home-a");
  const homeB = join(root, "home-b");
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  writeConfig(homeA);
  writeConfig(homeB);
  const personalRemote = makeBare(homeA, join(root, "personal.git"));
  const companyRemote = makeBare(homeA, join(root, "company.git"));
  return {
    root,
    homeA,
    homeB,
    sourceA: makeSource(
      homeA,
      join(root, "src-a"),
      `https://${PERSONAL_REPO}.git`,
    ),
    sourceB: makeSource(
      homeB,
      join(root, "src-b"),
      `https://${PERSONAL_REPO}.git`,
    ),
    companyA: makeSource(
      homeA,
      join(root, "co-a"),
      `https://${COMPANY_REPO}.git`,
    ),
    companyB: makeSource(
      homeB,
      join(root, "co-b"),
      `https://${COMPANY_REPO}.git`,
    ),
    personalRemote,
    companyRemote,
  };
}

function executionFor(world: World, home: string): ShareExecution {
  return {
    transport: createGitTransport({
      home,
      remotes: {
        personal: world.personalRemote,
        company: world.companyRemote,
      },
      allowLocalRemotes: true,
      env: {
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        HOME: home,
        LANG: process.env["LANG"] ?? "C.UTF-8",
      },
      runGit: createTransportRunGit(),
    }),
    authorize: async () => ({ ok: true }),
  };
}

function shareDeps(
  world: World,
  home: string,
  cwd: string,
  options: { human?: boolean; execution?: boolean } = {},
): ShareCliDeps {
  const execution =
    options.execution === true ? executionFor(world, home) : undefined;
  return {
    cwd,
    home,
    store: defaultStoreDir(home),
    now: NOW,
    runGit,
    human: options.human === true,
    ...(execution === undefined ? {} : { execution }),
  };
}

function cliDeps(
  home: string,
  cwd: string,
  human: boolean,
): RunLearningsCliDeps {
  return {
    cwd,
    home,
    now: NOW,
    readerEnv: undefined,
    isTty: human,
    agentEnv: !human,
    feedbackReader: "claude",
    sessionId: null,
    voteReader: null,
    workerEnv: false,
    lockWaitMs: 10_000,
    runGit,
    confirm: async () => true,
    env: {},
  };
}

/** store を作り、machine ID を固定する（hostname ではなく保存した UUID を使う）。 */
async function initialize(
  home: string,
  cwd: string,
  machineId: string,
): Promise<string> {
  const init = await runLearningsCli(["init"], cliDeps(home, cwd, true));
  strictEqual(init.exitCode, 0, `init: ${init.stderr}`);
  const store = defaultStoreDir(home);
  const stateDir = join(store, ".state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(
    join(stateDir, "agent-collection-machine-id"),
    `${machineId}\n`,
    "utf8",
  );
  return store;
}

async function addLearning(
  home: string,
  cwd: string,
  title: string,
  body: string,
): Promise<void> {
  const added = await runLearningsCli(
    ["add", `--title=${title}`, `--body=${body}`],
    cliDeps(home, cwd, false),
  );
  strictEqual(added.exitCode, 0, `add: ${added.stderr}`);
}

/** 初回は dry-run を見てから --initial-import で確定する（既存履歴の無断送信を避ける）。 */
async function collectRouted(deps: ShareCliDeps): Promise<void> {
  const dry = await runShareCli(["collect", "--dry-run"], deps);
  strictEqual(dry.exitCode, 0, `collect --dry-run: ${dry.stderr}`);
  ok(/dry-run/.test(dry.stdout), dry.stdout);
  const first = await runShareCli(["collect", "--initial-import"], deps);
  strictEqual(first.exitCode, 0, `collect --initial-import: ${first.stderr}`);
}

async function sendRouted(deps: ShareCliDeps): Promise<void> {
  const sent = await runShareCli(["send"], deps);
  strictEqual(sent.exitCode, 0, `send: ${sent.stderr}${sent.stdout}`);
}

async function runProcess(deps: ShareCliDeps): Promise<string> {
  // process は人が明示して実行する操作（CLI の human 判定を偽らない）。
  const processed = await runShareCli(
    ["process", "--machine", MACHINE_A, "--machine", MACHINE_B],
    { ...deps, human: true },
  );
  strictEqual(processed.exitCode, 0, `process: ${processed.stderr}`);
  return processed.stdout;
}

async function receive(home: string, deps: ShareCliDeps): Promise<string> {
  const received = await runShareCli(["receive"], deps);
  strictEqual(received.exitCode, 0, `receive: ${received.stderr}`);
  return received.stdout;
}

async function showPersonal(
  home: string,
  cwd: string,
  grep?: string,
): Promise<string> {
  const args = grep === undefined ? ["show"] : ["show", `--grep=${grep}`];
  const shown = await runLearningsCli(args, cliDeps(home, cwd, false));
  strictEqual(shown.exitCode, 0, `show: ${shown.stderr}`);
  return shown.stdout;
}

function sharedIds(text: string): string[] {
  return [...text.matchAll(/personal:(L-[0-9a-f]{12})/g)]
    .map((match) => match[1] ?? "")
    .filter((id) => id !== "");
}

/** 到達可能な Git 履歴（bare repo でも作業 repo でも）の全文。 */
function historyText(home: string, repo: string): string {
  if (git(home, repo, ["for-each-ref", "--format=%(refname)"]) === "")
    return "";
  return git(home, repo, ["log", "--all", "-p", "--format=%H"]);
}

function treeFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const found: string[] = [];
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const stat = statSync(path);
    if (stat.isDirectory()) found.push(...treeFiles(path));
    else if (stat.isFile()) found.push(path);
  }
  return found;
}

function directoryContains(directory: string, needle: string): boolean {
  return treeFiles(directory).some((path) => {
    return readFileSync(path, "utf8").includes(needle);
  });
}

function destinationData(home: string, destinationId: string): string {
  return join(home, ".local", "share", "agent-collection", destinationId);
}

function injectionText(
  home: string,
  cwd: string,
  repoKey: string,
): { shared: string; bodies: string } {
  const view = loadEffectiveLearnings({
    home,
    cwd,
    repoKey,
    machineId: readStoredMachineId(defaultStoreDir(home)),
    runGit,
    readLocalRepo: () => null,
    readLocalCommon: () => null,
  });
  const bodies = [...view.repo, ...view.common]
    .map((item) => `${item.entry.title}\n${item.entry.body}`)
    .join("\n");
  return { shared: view.shared, bodies };
}

describe("2 端末・2 宛先の通し検査", () => {
  it("個人: A の保存が collect→send→process→B の receive→show/注入 へ流れる", async () => {
    const world = makeWorld();
    const storeA = await initialize(world.homeA, world.sourceA, MACHINE_A);
    await initialize(world.homeB, world.sourceB, MACHINE_B);
    await addLearning(
      world.homeA,
      world.sourceA,
      "個人の学び",
      `個人の本文 ${PERSONAL_SENTINEL}`,
    );

    // 記録は共有とは別。commit から outbox を再構成する。
    const depsA = shareDeps(world, world.homeA, world.sourceA);
    const dry = await runShareCli(["collect", "--dry-run"], depsA);
    strictEqual(dry.exitCode, 0, dry.stderr);
    ok(/dry-run/.test(dry.stdout), dry.stdout);
    strictEqual(
      existsSync(join(destinationData(world.homeA, "personal"), "pending")),
      false,
      "dry-run は pending を作らない",
    );

    await collectRouted(depsA);
    const pending = treeFiles(
      join(destinationData(world.homeA, "personal"), "pending"),
    );
    strictEqual(pending.length, 1, "outbox に 1 件");

    const execA = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await sendRouted(execA);
    strictEqual(
      treeFiles(join(destinationData(world.homeA, "personal"), "pending"))
        .length,
      0,
      "送信後に pending は残らない",
    );

    const processed = await runProcess(execA);
    ok(processed.includes("personal"), processed);

    const execB = shareDeps(world, world.homeB, world.sourceB, {
      execution: true,
    });
    await receive(world.homeB, execB);

    const shownB = await showPersonal(world.homeB, world.sourceB);
    ok(shownB.includes(PERSONAL_SENTINEL), shownB);
    const ids = sharedIds(shownB);
    strictEqual(ids.length, 1, shownB);
    ok(shownB.includes("rev 1"), shownB);

    const grepB = await showPersonal(
      world.homeB,
      world.sourceB,
      PERSONAL_SENTINEL,
    );
    ok(grepB.includes(PERSONAL_SENTINEL), grepB);
    strictEqual(
      await showPersonal(world.homeB, world.sourceB, "no-such-word"),
      "",
    );

    const injected = injectionText(world.homeB, world.sourceB, PERSONAL_REPO);
    strictEqual(injected.shared, "ok");
    ok(injected.bodies.includes(PERSONAL_SENTINEL), injected.bodies);

    // A の元の記録は残る（commit した store の本文）。
    const storeFileA = join(storeA, "repos", keyToFileName(PERSONAL_REPO));
    ok(readFileSync(storeFileA, "utf8").includes(PERSONAL_SENTINEL));

    // 会社の宛先は空のまま（個人の学びを別宛先へ流さない）。
    strictEqual(
      historyText(world.homeA, world.companyRemote).includes(PERSONAL_SENTINEL),
      false,
    );
  });

  it("会社: selected inbox だけを処理し、個人の tree・履歴・queue・cache・注入に出さない", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    await initialize(world.homeB, world.sourceB, MACHINE_B);
    await addLearning(
      world.homeA,
      world.companyA,
      "会社の学び",
      `会社の本文 ${COMPANY_SENTINEL}`,
    );

    const depsCoA = shareDeps(world, world.homeA, world.companyA);
    await collectRouted(depsCoA);
    const execCoA = shareDeps(world, world.homeA, world.companyA, {
      execution: true,
    });
    await sendRouted(execCoA);

    // process は指定した端末の inbox だけを見る（--machine を持たない端末は読まない）。
    const processed = await runProcess(execCoA);
    ok(processed.includes("company"), processed);

    const execCoB = shareDeps(world, world.homeB, world.companyB, {
      execution: true,
    });
    await receive(world.homeB, execCoB);
    const shown = await runLearningsCli(
      ["show", "--destination=company"],
      cliDeps(world.homeB, world.companyB, false),
    );
    strictEqual(shown.exitCode, 0, shown.stderr);
    ok(shown.stdout.includes(COMPANY_SENTINEL), shown.stdout);
    ok(/company:L-[0-9a-f]{12}/.test(shown.stdout), shown.stdout);

    // 個人の宛先（bare repo の全 history）に会社の内容が無い。
    strictEqual(
      historyText(world.homeA, world.personalRemote).includes(COMPANY_SENTINEL),
      false,
      "個人 remote の履歴に会社の本文がない",
    );
    // 個人の queue / cache に無い。
    strictEqual(
      directoryContains(
        destinationData(world.homeA, "personal"),
        COMPANY_SENTINEL,
      ),
      false,
    );
    strictEqual(
      directoryContains(
        destinationData(world.homeB, "personal"),
        COMPANY_SENTINEL,
      ),
      false,
    );
    // 個人のローカル本文（同じ store の別 repo ファイル）には入らない。
    const personalStoreFile = join(
      defaultStoreDir(world.homeA),
      "repos",
      keyToFileName(PERSONAL_REPO),
    );
    strictEqual(
      existsSync(personalStoreFile) &&
        readFileSync(personalStoreFile, "utf8").includes(COMPANY_SENTINEL),
      false,
    );
    // 個人の show と注入に無い。
    strictEqual(
      await showPersonal(world.homeA, world.sourceA, COMPANY_SENTINEL),
      "",
    );
    strictEqual(
      await showPersonal(world.homeB, world.sourceB, COMPANY_SENTINEL),
      "",
    );
    for (const [home, cwd] of [
      [world.homeA, world.sourceA],
      [world.homeB, world.sourceB],
    ] as const) {
      const injected = injectionText(home, cwd, PERSONAL_REPO);
      strictEqual(injected.bodies.includes(COMPANY_SENTINEL), false);
    }
    // 会社の宛先には会社の内容だけがある。
    ok(
      historyText(world.homeA, world.companyRemote).includes(COMPANY_SENTINEL),
    );
  });

  it("送信前の no-sync は保留し、個人宛へ自動転送しない", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    await addLearning(
      world.homeA,
      world.companyA,
      "会社の学び",
      `会社の本文 ${COMPANY_SENTINEL}`,
    );
    const deps = shareDeps(world, world.homeA, world.companyA);
    await collectRouted(deps);
    const exec = shareDeps(world, world.homeA, world.companyA, {
      execution: true,
    });

    mkdirSync(join(world.homeA, ".config", "agent-collection"), {
      recursive: true,
    });
    writeFileSync(
      join(world.homeA, ".config", "agent-collection", "no-sync.json"),
      `${JSON.stringify({ version: 1, repos: [COMPANY_REPO] })}\n`,
      "utf8",
    );

    const held = await runShareCli(["send"], exec);
    strictEqual(held.exitCode, 2, held.stdout);
    ok(/no-sync/.test(held.stderr), held.stderr);
    ok(
      treeFiles(join(destinationData(world.homeA, "company"), "pending"))
        .length === 1,
      "保留した event は pending に残る",
    );
    strictEqual(
      historyText(world.homeA, world.personalRemote).includes(COMPANY_SENTINEL),
      false,
    );
    strictEqual(
      existsSync(join(destinationData(world.homeA, "personal"), "pending")),
      false,
      "個人宛の outbox を作らない",
    );

    // ローカルの読み書きは止まらない。
    await addLearning(
      world.homeA,
      world.companyA,
      "no-sync 中の追記",
      "ローカルだけの追記",
    );
    ok(
      (
        await showPersonal(world.homeA, world.companyA, "no-sync 中の追記")
      ).includes("no-sync 中の追記"),
      "no-sync 中もローカルの読み書きは続く",
    );

    // 方針を戻せば同じ event を送れる。
    rmSync(join(world.homeA, ".config", "agent-collection", "no-sync.json"));
    await sendRouted(exec);
    ok(
      historyText(world.homeA, world.companyRemote).includes(COMPANY_SENTINEL),
    );
  });

  it("送信前の設定変更: 旧宛先の pending を暗黙に送らない", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    await addLearning(
      world.homeA,
      world.companyA,
      "会社の学び",
      `会社の本文 ${COMPANY_SENTINEL}`,
    );
    const deps = shareDeps(world, world.homeA, world.companyA);
    await collectRouted(deps);
    const exec = shareDeps(world, world.homeA, world.companyA, {
      execution: true,
    });

    // route を個人へ向け直す（保存済み event の宛先を暗黙に変えない）。
    writeFileSync(
      join(world.homeA, ".config", "agent-collection", "config.json"),
      `${JSON.stringify(
        {
          version: 1,
          learningsEnabled: true,
          destinations: [
            {
              id: "personal",
              feedbackRepo: "github.com/berlysia/dotfiles-feedback",
              learningsRepo: "github.com/berlysia/learnings",
              authProfile: "personal",
            },
            {
              id: "company",
              feedbackRepo: null,
              learningsRepo: "github.com/acme/learnings",
              authProfile: "company",
            },
          ],
          authProfiles: {
            personal: {
              kind: "token-env",
              host: "github.com",
              expectedLogin: "berlysia",
              tokenEnv: "PERSONAL_LEARNINGS_TOKEN",
            },
            company: {
              kind: "token-env",
              host: "github.com",
              expectedLogin: "acme-bot",
              tokenEnv: "COMPANY_LEARNINGS_TOKEN",
            },
          },
          routes: [{ sourceRepo: COMPANY_REPO, destination: "personal" }],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    // 新しい宛先の outbox だけを見るので、旧宛先の pending を暗黙に送らない。
    const afterChange = await runShareCli(["send"], exec);
    strictEqual(afterChange.exitCode, 0, afterChange.stderr);
    ok(/送る event がない/.test(afterChange.stdout), afterChange.stdout);
    strictEqual(
      treeFiles(join(destinationData(world.homeA, "company"), "pending"))
        .length,
      1,
      "旧宛先の pending は残る",
    );
    strictEqual(
      existsSync(join(destinationData(world.homeA, "personal"), "pending")),
      false,
      "新宛先の outbox へ移さない",
    );
    strictEqual(
      historyText(world.homeA, world.personalRemote).includes(COMPANY_SENTINEL),
      false,
    );

    const status = await runShareCli(["status", "--json"], exec);
    strictEqual(status.exitCode, 0, status.stderr);
    const view = JSON.parse(status.stdout) as {
      journal: { held: { repoKey: string; reason: string }[] };
      destination: { pending: string[]; sent: number } | null;
    };
    ok(
      view.journal.held.some(
        (held) =>
          held.repoKey === COMPANY_REPO && held.reason === "route-changed",
      ),
      status.stdout,
    );
    strictEqual(view.destination?.sent ?? 0, 0);
    strictEqual(view.destination?.pending.length ?? -1, 0);
  });

  it("訂正: 共有 entry の提案が revision を進め、古い表示を残さない", async () => {
    const world = makeWorld();
    const storeA = await initialize(world.homeA, world.sourceA, MACHINE_A);
    await initialize(world.homeB, world.sourceB, MACHINE_B);
    await addLearning(world.homeA, world.sourceA, "元の見出し", "元の本文");
    const execA = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await collectRouted(execA);
    await sendRouted(execA);
    await runProcess(execA);
    const execB = shareDeps(world, world.homeB, world.sourceB, {
      execution: true,
    });
    await receive(world.homeB, execB);

    const before = await showPersonal(world.homeB, world.sourceB);
    const sharedId = sharedIds(before)[0];
    ok(sharedId !== undefined, before);
    const storeFileBefore = readFileSync(
      join(storeA, "repos", keyToFileName(PERSONAL_REPO)),
      "utf8",
    );

    const proposed = await runShareCli(
      [
        "propose",
        `personal:${sharedId}`,
        "--revision=1",
        "--title=訂正した見出し",
        "--body=訂正した本文 PERSONAL-SENTINEL-9f1c2a",
      ],
      shareDeps(world, world.homeB, world.sourceB, { human: true }),
    );
    strictEqual(proposed.exitCode, 0, proposed.stderr);
    ok(/提案を受け付けた/.test(proposed.stdout), proposed.stdout);

    await collectRouted(shareDeps(world, world.homeB, world.sourceB));
    await sendRouted(execB);
    await runProcess(execA);
    await receive(world.homeB, execB);

    const after = await showPersonal(world.homeB, world.sourceB);
    ok(after.includes("訂正した見出し"), after);
    ok(after.includes("rev 2"), after);
    ok(after.includes("元の見出し") === false, "古い見出しを残さない");
    strictEqual(sharedIds(after).length, 1, after);

    // 共有の訂正はローカル本文を書き換えない。
    strictEqual(
      readFileSync(join(storeA, "repos", keyToFileName(PERSONAL_REPO)), "utf8"),
      storeFileBefore,
      "元のローカル本文はそのまま",
    );
  });

  it("撤回と明示復帰: tombstone の revision を指定して戻す", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    await initialize(world.homeB, world.sourceB, MACHINE_B);
    await addLearning(
      world.homeA,
      world.sourceA,
      "撤回される学び",
      "撤回される本文",
    );
    const execA = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await collectRouted(execA);
    await sendRouted(execA);
    await runProcess(execA);
    const execB = shareDeps(world, world.homeB, world.sourceB, {
      execution: true,
    });
    await receive(world.homeB, execB);
    const sharedId = sharedIds(
      await showPersonal(world.homeB, world.sourceB),
    )[0];
    ok(sharedId !== undefined);

    const humanB = shareDeps(world, world.homeB, world.sourceB, {
      human: true,
    });
    const withdrawn = await runShareCli(
      ["withdraw", `personal:${sharedId}`, "--revision=1"],
      humanB,
    );
    strictEqual(withdrawn.exitCode, 0, withdrawn.stderr);
    await collectRouted(humanB);
    await sendRouted(execB);
    await runProcess(execA);
    await receive(world.homeB, execB);

    strictEqual(await showPersonal(world.homeB, world.sourceB), "");

    const restored = await runShareCli(
      ["restore", `personal:${sharedId}`, "--revision=2"],
      humanB,
    );
    strictEqual(restored.exitCode, 0, restored.stderr);
    await collectRouted(humanB);
    await sendRouted(execB);
    await runProcess(execA);
    await receive(world.homeB, execB);

    const back = await showPersonal(world.homeB, world.sourceB);
    ok(back.includes("撤回される学び"), back);
    ok(back.includes("rev 3"), back);
  });

  it("競合: revision の古い提案は現行を上書きせず conflict として残る", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    await initialize(world.homeB, world.sourceB, MACHINE_B);
    await addLearning(world.homeA, world.sourceA, "競合する学び", "最初の本文");
    const execA = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await collectRouted(execA);
    await sendRouted(execA);
    await runProcess(execA);
    const execB = shareDeps(world, world.homeB, world.sourceB, {
      execution: true,
    });
    await receive(world.homeB, execB);
    const sharedId = sharedIds(
      await showPersonal(world.homeB, world.sourceB),
    )[0];
    ok(sharedId !== undefined);

    const humanB = shareDeps(world, world.homeB, world.sourceB, {
      human: true,
    });
    // 2 件の提案を別 revision 前提で積む。2 件目は古い revision を期待する。
    const first = await runShareCli(
      [
        "propose",
        `personal:${sharedId}`,
        "--revision=1",
        "--title=競合する学び",
        "--body=2 番目の本文",
      ],
      humanB,
    );
    strictEqual(first.exitCode, 0, first.stderr);
    const second = await runShareCli(
      [
        "propose",
        `personal:${sharedId}`,
        "--revision=1",
        "--title=競合する学び",
        "--body=3 番目の本文",
      ],
      humanB,
    );
    strictEqual(second.exitCode, 0, second.stderr);
    await collectRouted(humanB);
    await sendRouted(execB);
    const processed = await runProcess(execA);
    ok(
      processed.includes("conflict") || processed.includes("receipts"),
      processed,
    );

    const conflicts = await runLearningsCli(
      ["share", "conflicts"],
      cliDeps(world.homeA, world.sourceA, false),
    );
    strictEqual(conflicts.exitCode, 0, conflicts.stderr);
    ok(/conflict 1/.test(conflicts.stdout), conflicts.stdout);

    await receive(world.homeB, execB);
    const shown = await showPersonal(world.homeB, world.sourceB);
    // どちらの提案が先に採用されるかは stream の順序で決まる。両方が混ざらず、
    // 現行 revision が 1 つだけ表示されることを見る（時刻では決めない）。
    const shownSecond = shown.includes("2 番目の本文");
    const shownThird = shown.includes("3 番目の本文");
    strictEqual(shownSecond !== shownThird, true, shown);
    ok(shown.includes("rev 2"), shown);
    strictEqual(sharedIds(shown).length, 1, shown);
  });

  it("明示 merge: alias は canonical に解決され 1 件だけ表示される", async () => {
    const world = makeWorld();
    await initialize(world.homeA, world.sourceA, MACHINE_A);
    await initialize(world.homeB, world.sourceB, MACHINE_B);
    await addLearning(
      world.homeA,
      world.sourceA,
      "統合元の学び",
      "統合元の本文",
    );
    await addLearning(
      world.homeA,
      world.sourceA,
      "統合先の学び",
      "統合先の本文",
    );
    const execA = shareDeps(world, world.homeA, world.sourceA, {
      execution: true,
    });
    await collectRouted(execA);
    await sendRouted(execA);
    await runProcess(execA);
    const execB = shareDeps(world, world.homeB, world.sourceB, {
      execution: true,
    });
    await receive(world.homeB, execB);
    const ids = sharedIds(await showPersonal(world.homeB, world.sourceB));
    strictEqual(ids.length, 2, ids.join(","));
    const [aliasId, canonicalId] = ids;
    ok(aliasId !== undefined && canonicalId !== undefined);

    const humanB = shareDeps(world, world.homeB, world.sourceB, {
      human: true,
      execution: true,
    });
    const plan = await runShareCli(
      [
        "merge",
        `--source=personal:${aliasId}`,
        `--target=personal:${canonicalId}`,
        "--source-revision=1",
        "--target-revision=1",
      ],
      humanB,
    );
    strictEqual(plan.exitCode, 0, plan.stderr);
    ok(/merge 計画/.test(plan.stdout), plan.stdout);

    const applied = await runShareCli(
      [
        "merge",
        `--source=personal:${aliasId}`,
        `--target=personal:${canonicalId}`,
        "--source-revision=1",
        "--target-revision=1",
        "--apply",
      ],
      humanB,
    );
    strictEqual(applied.exitCode, 0, applied.stderr);
    ok(/merge した/.test(applied.stdout), applied.stdout);

    await receive(world.homeB, execB);
    const merged = await showPersonal(world.homeB, world.sourceB);
    strictEqual(sharedIds(merged).length, 1, merged);
    const mergedGrep = await showPersonal(world.homeB, world.sourceB, "統合");
    strictEqual(sharedIds(mergedGrep).length, 1, mergedGrep);
    ok(mergedGrep.includes(canonicalId), mergedGrep);
    strictEqual(mergedGrep.includes(aliasId), false, mergedGrep);
    const viaAlias = await runLearningsCli(
      ["show", `--id=personal:${aliasId}`],
      cliDeps(world.homeB, world.sourceB, false),
    );
    strictEqual(viaAlias.exitCode, 0, viaAlias.stderr);
    ok(viaAlias.stdout.includes(canonicalId), viaAlias.stdout);
    ok(viaAlias.stdout.includes(aliasId) === false, viaAlias.stdout);
  });

  it("legacy feedback: 会社 origin と由来不明は個人宛へ流さない", () => {
    const world = makeWorld();
    const root = join(world.root, "feedback-root");
    mkdirSync(root, { recursive: true });

    const company = resolveFeedbackSendRoute({
      root,
      home: world.homeA,
      cwd: world.companyA,
      runGit,
    });
    strictEqual(company.kind, "held", JSON.stringify(company));
    if (company.kind === "held")
      strictEqual(company.reason, "destination-unverified");

    const personal = resolveFeedbackSendRoute({
      root,
      home: world.homeA,
      cwd: world.sourceA,
      runGit,
    });
    strictEqual(personal.kind, "routed", JSON.stringify(personal));
    if (personal.kind === "routed")
      strictEqual(personal.sourceRepo, PERSONAL_REPO);

    // 会社由来の項目は、旧 root の個人用へも、宛先なしの封筒としても送らない。
    const companyItem = checkItemRoute({
      item: {
        id: "fb-company",
        source: { repoKey: COMPANY_REPO, session: null },
      } as unknown as Parameters<typeof checkItemRoute>[0]["item"],
      destination: null,
      scope: undefined,
      home: world.homeA,
    });
    strictEqual(companyItem.kind, "hold", JSON.stringify(companyItem));

    // 由来を復元できない旧項目は保留（個人宛の互換 fallback をしない）。
    const legacy = checkItemRoute({
      item: {
        id: "fb-legacy",
        source: { repoKey: null, session: null },
      } as unknown as Parameters<typeof checkItemRoute>[0]["item"],
      destination: null,
      scope: undefined,
      home: world.homeA,
    });
    strictEqual(legacy.kind, "hold", JSON.stringify(legacy));
    if (legacy.kind === "hold") strictEqual(legacy.reason, "source-unknown");

    // 明示の会社宛先は公開先を持たない（個人の public repo へ昇格しない）。
    const loaded = loadCollectionConfig({
      home: world.homeA,
      io: nodeConfigIo(),
    });
    ok(loaded.ok);
    if (loaded.ok) {
      const companyEntry = loaded.config.destinations.find(
        (entry) => entry.id === "company",
      );
      ok(companyEntry !== undefined);
      if (companyEntry !== undefined) {
        // 明示の会社宛先は feedbackRepo を持たない。公開先へ昇格しない。
        strictEqual(destinationOfConfig(loaded.config, companyEntry), null);
      }
    }
  });
});
