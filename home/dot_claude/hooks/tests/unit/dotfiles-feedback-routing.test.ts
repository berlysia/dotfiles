// plan-5 T2: 宛先（destination）への接続。source（どの repo か）と保存先を混ぜない。
// private の実データは使わず、合成の設定・合成の gh だけで確かめる。
import { deepStrictEqual, ok, strictEqual } from "node:assert";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import type { RunGit } from "../../lib/run-git.ts";
import { runCli, type CliDeps } from "../../cli/dotfiles-feedback.ts";
import { FEEDBACK_REPO } from "../../lib/dotfiles-feedback/constants.ts";
import { flush, type FlushDeps } from "../../lib/dotfiles-feedback/flush.ts";
import { refresh } from "../../lib/dotfiles-feedback/refresh.ts";
import type { FeedbackItemV1 } from "../../lib/dotfiles-feedback/item.ts";
import { openSpool } from "../../lib/dotfiles-feedback/spool.ts";
import {
  checkItemRoute,
  checkRedirectContent,
  redirectCheckTerms,
  resolveFeedbackRedirect,
  lookupFeedbackScope,
  resolveFeedbackSendRoute,
  type FeedbackScope,
} from "../../lib/dotfiles-feedback/target.ts";
import { openGh } from "../../lib/dotfiles-feedback/gh.ts";
import { renderIssue } from "../../lib/dotfiles-feedback/issue-body.ts";
import { fakeGh } from "../support/dotfiles-feedback-fake-gh.ts";

const start = Date.parse("2026-10-29T10:00:00Z");
const ACME_REPO = "acme/feedback";
const BOT_TOKEN = "tok-acme-bot";

it("redirect path resolution uses only injected filesystem and chezmoi dependencies", async () => {
  const present = new Set(["/df/.chezmoiroot"]);
  const realpaths = new Map<string, string>();
  const paths = {
    runChezmoi: async () => "/df/home",
    realpath: async (path: string) => realpaths.get(path) ?? path,
    exists: async (path: string) => present.has(path),
    lstat: async (path: string) => {
      if (path.includes("missing")) throw new Error("missing");
      return {
        isDirectory: () =>
          !path.endsWith(".ts") && !path.endsWith(".chezmoiroot"),
        isFile: () => path.endsWith(".ts") || path.endsWith(".chezmoiroot"),
      };
    },
  };
  const resolveTarget = (target: string) =>
    resolveFeedbackRedirect({
      home: "/fake-home",
      cwd: "/company",
      target,
      paths,
    });
  strictEqual(await resolveTarget("/df/a.ts"), "/df");
  strictEqual(await resolveTarget("../df/a.ts"), "/df");
  strictEqual(await resolveTarget("/df"), "/df");
  strictEqual(await resolveTarget("/df/missing.ts"), null);
  strictEqual(await resolveTarget("/df/../outside.ts"), null);
  realpaths.set("/df/link.ts", "/outside/a.ts");
  strictEqual(await resolveTarget("/df/link.ts"), null);
  present.add("/df/nested/.git");
  strictEqual(await resolveTarget("/df/nested/a.ts"), null);
  paths.runChezmoi = async () => {
    throw new Error("unavailable");
  };
  strictEqual(await resolveTarget("/df/a.ts"), null);
  present.add("/fake-home/.local/share/chezmoi/.chezmoiroot");
  strictEqual(
    await resolveTarget("/fake-home/.local/share/chezmoi/a.ts"),
    "/fake-home/.local/share/chezmoi",
  );
});

it("redirect checks normalized names and bounded paths without exposing terms", () => {
  const terms = redirectCheckTerms(
    "git@github.com:acme/payroll-app.git",
    "/home/u/work",
  );
  for (const body of [
    "Payroll-App",
    "MyPayrollApp",
    "acme_payroll_app",
    "日本語payrollapp内",
  ]) {
    deepStrictEqual(
      checkRedirectContent({ title: "t", target: "x", body }, terms),
      { field: "body", kind: "repo" },
    );
  }
  strictEqual(
    checkRedirectContent(
      { title: "t", target: "x", body: "/home/u/work2/x" },
      terms.filter((term) => term.kind === "cwd-path"),
    ),
    null,
  );
  deepStrictEqual(
    checkRedirectContent(
      { title: "t", target: "x", body: "/home/u/work/x" },
      terms,
    ),
    { field: "body", kind: "cwd-path" },
  );
  strictEqual(
    checkRedirectContent(
      { title: "t", target: "x", body: "gh talks to github.com" },
      terms,
    ),
    null,
  );
  deepStrictEqual(
    checkRedirectContent(
      { title: "t", target: "x", body: "see git.corp.internal" },
      redirectCheckTerms("git@git.corp.internal:acme/billing.git", "/tmp/xyz"),
    ),
    { field: "body", kind: "origin-host" },
  );
  strictEqual(
    checkRedirectContent(
      { title: "t", target: "x", body: "the app crashed; go test" },
      redirectCheckTerms("git@github.com:go/app.git", "/tmp/xyz"),
    ),
    null,
  );
});

it("redirect checks each field, separator variants and general repository names", () => {
  const terms = redirectCheckTerms(
    "git@git.corp.internal:acme/payroll-app.git",
    "/company/source",
  );
  deepStrictEqual(
    checkRedirectContent(
      { title: "MY PAYROLL.APP", target: "x", body: "b" },
      terms,
    ),
    { kind: "repo", field: "title" },
  );
  deepStrictEqual(
    checkRedirectContent(
      { title: "t", target: "git_corp-internal", body: "b" },
      terms,
    ),
    { kind: "origin-host", field: "target" },
  );
  deepStrictEqual(
    checkRedirectContent({ title: "t", target: "x", body: "AcMe" }, terms),
    { kind: "owner", field: "body" },
  );
  deepStrictEqual(
    checkRedirectContent(
      { title: "t", target: "x", body: "source text" },
      terms,
    ),
    { kind: "cwd-name", field: "body" },
  );
  for (const name of ["docs", "work"])
    ok(
      checkRedirectContent(
        { title: "t", target: "x", body: name },
        redirectCheckTerms(`git@github.com:go/${name}.git`, "/tmp/xyz"),
      ),
    );
  const pathsOnly = terms.filter((term) => term.kind === "cwd-path");
  strictEqual(
    checkRedirectContent(
      { title: "t", target: "x", body: "a/company/source" },
      pathsOnly,
    ),
    null,
  );
  deepStrictEqual(
    checkRedirectContent(
      { title: "t", target: "x", body: "(/COMPANY/SOURCE/x)" },
      pathsOnly,
    ),
    { kind: "cwd-path", field: "body" },
  );
});

type Config = {
  destinations: {
    id: string;
    feedbackRepo: string | null;
    learningsRepo: string | null;
    authProfile: string;
  }[];
  authProfiles?: Record<string, unknown>;
  routes?: unknown[];
};

const COMPANY: Config = {
  destinations: [
    {
      id: "acme",
      feedbackRepo: "github.com/acme/feedback",
      learningsRepo: null,
      authProfile: "acme-bot",
    },
  ],
  authProfiles: {
    "acme-bot": {
      kind: "token-env",
      host: "github.com",
      expectedLogin: "acme-bot",
      tokenEnv: "ACME_GH_TOKEN",
    },
  },
  routes: [{ sourceOwner: "github.com/acme", destination: "acme" }],
};

async function readdirOrEmpty(path: string): Promise<string[]> {
  try {
    return await fs.readdir(path);
  } catch {
    return [];
  }
}

const originOf =
  (url: string): RunGit =>
  (args) =>
    args[0] === "config" ? { ok: true, stdout: url } : { ok: false, status: 1 };

async function fixture(
  t: { after(fn: () => Promise<void>): void },
  config: Config | null = COMPANY,
) {
  const home = await fs.mkdtemp(
    join(import.meta.dirname, ".feedback-routing-"),
  );
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  if (config !== null) {
    await fs.mkdir(join(home, ".config", "agent-collection"), {
      mode: 0o700,
      recursive: true,
    });
    await fs.writeFile(
      join(home, ".config", "agent-collection", "config.json"),
      JSON.stringify({ version: 1, learningsEnabled: false, ...config }),
    );
  }
  const root = join(home, "spool");
  const fake = fakeGh();
  // 認証ユーザー（actor）は org の owner と別。
  fake.login = "acme-bot";
  fake.repo(ACME_REPO, { owner: "acme", viewerPermission: "WRITE" });
  const parentEnv = { ACME_GH_TOKEN: BOT_TOKEN };
  const deps: FlushDeps = {
    root,
    home,
    fs,
    uid: (await fs.lstat(home)).uid,
    repo: FEEDBACK_REPO,
    runGh: fake.run,
    spawnFlush: async () => true,
    now: () => new Date(start),
    pid: 10,
    randomBytes: (size) => new Uint8Array(size).fill(1),
    isPidAlive: () => true,
    getPidStartTime: async () => "start",
  };
  const scopeOf = (id: string): FeedbackScope => {
    const found = lookupFeedbackScope({
      root,
      home,
      destinationId: id,
      parentEnv,
    });
    if (found.kind !== "found") throw new Error(`scope: ${found.kind}`);
    return found.scope;
  };
  return { home, root, fake, deps, parentEnv, scopeOf };
}

function item(repoKey: string, index = 1): FeedbackItemV1 {
  return {
    schemaVersion: 1,
    id: `20261029T100000Z-${index.toString(16).padStart(12, "0")}`,
    createdAt: "2026-10-29T10:00:00Z",
    title: "title",
    target: "target",
    kind: "bug",
    body: "body",
    source: { agent: "human", repoKey, host: "host", vm: false },
  };
}

it("routing: only an unmatched origin with a valid policy is redirectable", async (t) => {
  const f = await fixture(t, null);
  const input = {
    root: f.root,
    home: f.home,
    cwd: "/work/payroll",
    runGit: originOf("git@github.com:acme/payroll.git"),
  };
  const unmatched = resolveFeedbackSendRoute(input);
  ok(unmatched.kind === "held" && unmatched.redirectable);
  await fs.mkdir(join(f.home, ".config", "agent-collection"), {
    recursive: true,
  });
  await fs.writeFile(
    join(f.home, ".config", "agent-collection", "no-sync.json"),
    "invalid",
  );
  const invalid = resolveFeedbackSendRoute(input);
  ok(invalid.kind === "held" && !invalid.redirectable);
});

it("routing: a matched rule without a feedback destination cannot redirect", async (t) => {
  const f = await fixture(t, {
    ...COMPANY,
    destinations: COMPANY.destinations.map((destination) => ({
      ...destination,
      feedbackRepo: null,
    })),
  });
  const result = resolveFeedbackSendRoute({
    root: f.root,
    home: f.home,
    cwd: "/work/widgets",
    runGit: originOf("git@github.com:acme/widgets.git"),
  });
  ok(result.kind === "held" && !result.redirectable);
});

it("routing: a company origin routes to its destination and sends only there", async (t) => {
  const f = await fixture(t);
  const routed = resolveFeedbackSendRoute({
    root: f.root,
    home: f.home,
    cwd: "/work/widgets",
    runGit: originOf("git@github.com:acme/widgets.git"),
    parentEnv: f.parentEnv,
  });
  if (routed.kind !== "routed") throw new Error(`routed: ${routed.detail}`);
  strictEqual(routed.scope.destination.id, "acme");
  strictEqual(
    routed.scope.destination.canonicalRepo,
    "github.com/acme/feedback",
  );
  strictEqual(routed.scope.destination.actor, "acme-bot");
  strictEqual(routed.scope.area.kind, "destination");

  const spool = await openSpool(routed.scope.root, f.deps, routed.scope.area);
  await spool.writePending(item("github.com/acme/widgets"), {
    origin: "local",
    destination: {
      id: "acme",
      policyHash: routed.scope.destination.policyHash,
    },
  });
  await flush(f.deps, { scope: routed.scope });
  strictEqual(f.fake.issuesIn(ACME_REPO).length, 1);
  // 個人用 repo へは 1 件も作らない。
  strictEqual(f.fake.issues.length, 0);
  // 実際の API 呼び出しにも選択した token-env と host が渡る。
  ok(f.fake.tokens.includes(BOT_TOKEN));
  const api = f.fake.calls.find((call) => call.argv[0] === "issue");
  strictEqual(api?.options.env.GH_HOST, "github.com");
  strictEqual(api?.options.env.GH_TOKEN, BOT_TOKEN);
  // 保存先の領域に送信済みの記録が残る。
  const sent = await fs.readFile(join(routed.scope.root, "sent.jsonl"), "utf8");
  ok(sent.includes('"id":"acme"'));
});

it("routing: the creator filter is the authenticated actor, not the org owner", async (t) => {
  const f = await fixture(t);
  const scope = f.scopeOf("acme");
  const spool = await openSpool(scope.root, f.deps, scope.area);
  await spool.writePending(item("github.com/acme/widgets"), {
    origin: "local",
    destination: { id: "acme", policyHash: scope.destination.policyHash },
  });
  await flush(f.deps, { scope });
  const listed = f.fake.calls.find((call) =>
    call.argv.includes("creator=acme-bot"),
  );
  ok(listed, "creator=acme-bot");
  strictEqual(
    f.fake.calls.some((call) => call.argv.includes("creator=acme")),
    false,
  );
  // 権限は repo の owner ではなく認証ユーザーの WRITE で判定する。
  const view = f.fake.calls.find((call) => call.argv[0] === "repo");
  // J1 は host/owner/repo の正規形で `gh repo view` する（api 用の owner/repo ではない）。
  strictEqual(view?.argv[2], "github.com/acme/feedback");
});

it("routing: missing credentials stop before any gh call and never fall back", async (t) => {
  const f = await fixture(t);
  // 資格情報を渡さない（= token-env の変数が未設定の端末）。
  const found = lookupFeedbackScope({
    root: f.root,
    home: f.home,
    destinationId: "acme",
    parentEnv: {},
  });
  if (found.kind !== "found") throw new Error(`scope: ${found.kind}`);
  const scope = found.scope;
  const spool = await openSpool(scope.root, f.deps, scope.area);
  await spool.writePending(item("github.com/acme/widgets"), {
    origin: "local",
    destination: { id: "acme", policyHash: scope.destination.policyHash },
  });
  await flush(f.deps, { scope });
  strictEqual(f.fake.calls.length, 0);
  strictEqual(f.fake.issuesIn(ACME_REPO).length, 0);
  strictEqual(f.fake.issues.length, 0);
  // 送れなかったので pending に残る（別 profile へ切り替えない）。
  deepStrictEqual((await fs.readdir(join(scope.root, "pending"))).length, 1);
});

it("routing: an unreadable or ambiguous origin is held, never sent to personal", async (t) => {
  const f = await fixture(t);
  const noOrigin = resolveFeedbackSendRoute({
    root: f.root,
    home: f.home,
    cwd: "/work/widgets",
    runGit: originOfTwo([
      "git@github.com:acme/widgets.git",
      "git@github.com:acme/gadgets.git",
    ]),
    parentEnv: f.parentEnv,
  });
  strictEqual(noOrigin.kind, "held");
  const failed = resolveFeedbackSendRoute({
    root: f.root,
    home: f.home,
    cwd: "/work/widgets",
    runGit: () => ({ ok: false, status: 1 }),
    parentEnv: f.parentEnv,
  });
  strictEqual(failed.kind, "held");
});

function originOfTwo(urls: readonly string[]): RunGit {
  return (args) =>
    args[0] === "config"
      ? { ok: true, stdout: urls.join("\n") }
      : { ok: false, status: 1 };
}

it("routing: send with no usable origin writes a hold, not a personal pending", async (t) => {
  const f = await fixture(t);
  const deps = cliDeps(f, {
    runGit: () => ({ ok: false, status: 1 }),
  });
  strictEqual(
    await runCli(
      ["send", "--title", "t", "--target", "x", "--kind", "bug"],
      deps,
    ),
    0,
  );
  deepStrictEqual(await readdirOrEmpty(join(f.root, "pending")), []);
  const held = await fs.readdir(join(f.root, "held"));
  strictEqual(held.length, 1);
  const stored = JSON.parse(
    await fs.readFile(join(f.root, "held", held[0] as string), "utf8"),
  ) as { reason?: string };
  // 由来を復元できない send は source-unknown として保留し、本文はそのまま残す。
  strictEqual(stored.reason, "source-unknown");
  strictEqual(f.fake.calls.length, 0);
});

it("routing: send from a company repo writes a stamped company pending and spawns its flush", async (t) => {
  const f = await fixture(t);
  const spawned: (readonly string[])[] = [];
  const deps = cliDeps(f, {
    runGit: originOf("git@github.com:acme/widgets.git"),
    spawnDetached: async (argv) => (spawned.push(argv), true),
  });
  strictEqual(
    await runCli(
      ["send", "--title", "t", "--target", "x", "--kind", "bug"],
      deps,
    ),
    0,
  );
  deepStrictEqual(await readdirOrEmpty(join(f.root, "pending")), []);
  const area = join(f.root, "destinations", "acme", "pending");
  const files = await fs.readdir(area);
  strictEqual(files.length, 1);
  const stored = JSON.parse(
    await fs.readFile(join(area, files[0] as string), "utf8"),
  );
  strictEqual(stored.destination.id, "acme");
  ok(stored.destination.policyHash.length === 64);
  // 子の flush にも同じ宛先を渡す（親と別の個人 root へ戻らない）。
  deepStrictEqual(spawned, [
    [
      process.execPath,
      "/abs/cli.ts",
      "flush",
      "--scheduled",
      "--destination",
      "acme",
    ],
  ]);
});

it("routing: #number with --destination reads only that repository", async (t) => {
  const f = await fixture(t);
  const shown = item("github.com/acme/widgets", 10);
  // 会社の issue は認証ユーザー（actor）が作り、個人用とは別 repo・別本文。
  f.fake.issues.push({
    number: 5,
    state: "open",
    body: renderIssue(shown).body,
    user: "berlysia",
    pull_request: false,
  });
  f.fake.issuesIn(ACME_REPO).push({
    number: 5,
    state: "open",
    body: `${renderIssue(shown).body}\ncompany marker body`,
    user: "acme-bot",
    pull_request: false,
  });
  const errs: string[] = [];
  const deps = cliDeps(f, { stderr: (text) => void errs.push(text) });
  strictEqual(
    await runCli(["show", "#5", "--destination", "acme"], deps),
    0,
    errs.join(""),
  );
  ok(
    f.fake.calls.some((call) =>
      call.argv.includes(`repos/${ACME_REPO}/issues/5`),
    ),
  );
  strictEqual(
    f.fake.calls.some((call) =>
      call.argv.includes(`repos/${FEEDBACK_REPO}/issues/5`),
    ),
    false,
  );
});

it("routing: the same local id is sent to two destinations with separate records", async (t) => {
  const f = await fixture(t);
  const scope = f.scopeOf("acme");
  const legacy = await openSpool(f.root, f.deps);
  const personal = item("github.com/berlysia/dotfiles", 2);
  const company = item("github.com/acme/widgets", 2);
  strictEqual(personal.id, company.id);
  await legacy.writePending(personal, { origin: "local" });
  const areaSpool = await openSpool(scope.root, f.deps, scope.area);
  await areaSpool.writePending(company, {
    origin: "local",
    destination: { id: "acme", policyHash: scope.destination.policyHash },
  });
  await flush(f.deps);
  await flush(f.deps, { scope });
  strictEqual(f.fake.issues.length, 1);
  strictEqual(f.fake.issuesIn(ACME_REPO).length, 1);
  ok(f.fake.issues[0]?.body.includes(personal.id));
  ok(f.fake.issuesIn(ACME_REPO)[0]?.body.includes(company.id));
  // 同じ番号でも宛先が違えば別の issue。
  strictEqual(f.fake.issuesIn(ACME_REPO)[0]?.number, 1);
});

it("routing: a legacy company item is held instead of sent to personal", async (t) => {
  const f = await fixture(t);
  const legacy = await openSpool(f.root, f.deps);
  const company = item("github.com/acme/widgets", 3);
  await legacy.writePending(company, { origin: "local" });
  await flush(f.deps);
  strictEqual(f.fake.issues.length, 0);
  strictEqual(f.fake.issuesIn(ACME_REPO).length, 0);
  const held = JSON.parse(
    await fs.readFile(join(f.root, "held", `${company.id}.json`), "utf8"),
  ) as { reason?: string; item?: string };
  strictEqual(held.reason, "policy-conflict");
  // 元の本文はそのまま残る。
  ok(held.item?.includes(company.id));
});

it("routing: an old policy stamp is not claimable after the policy changes", async (t) => {
  const f = await fixture(t);
  const scope = f.scopeOf("acme");
  const spool = await openSpool(scope.root, f.deps, scope.area);
  await spool.writePending(item("github.com/acme/widgets", 4), {
    origin: "local",
    destination: { id: "acme", policyHash: scope.destination.policyHash },
  });
  // 宛先の設定を変える（policyHash が変わる）。
  const changed = JSON.parse(
    await fs.readFile(
      join(f.home, ".config", "agent-collection", "config.json"),
      "utf8",
    ),
  ) as Record<string, unknown>;
  changed["routes"] = [
    { sourceOwner: "github.com/acme", destination: "acme" },
    { sourceOwner: "github.com/other", destination: "acme" },
  ];
  await fs.writeFile(
    join(f.home, ".config", "agent-collection", "config.json"),
    JSON.stringify(changed),
  );
  const next = f.scopeOf("acme");
  strictEqual(
    next.destination.policyHash === scope.destination.policyHash,
    false,
  );
  await flush(f.deps, { scope: next });
  strictEqual(f.fake.issuesIn(ACME_REPO).length, 0);
  strictEqual(
    f.fake.calls.some(
      (call) => call.argv[0] === "issue" && call.argv[1] === "create",
    ),
    false,
  );
  // 古い印の pending は領域に残り、別宛先の未送として数えられる。
  const spoolNext = await openSpool(next.root, f.deps, next.area);
  strictEqual(await spoolNext.countForeignPending(), 1);
});

it("routing: the item route is re-evaluated from its own source, not the cwd", async (t) => {
  const f = await fixture(t);
  strictEqual(
    checkItemRoute({
      item: item("github.com/acme/widgets", 5),
      destination: null,
      scope: undefined,
      home: f.home,
    }).kind,
    "hold",
  );
  // 由来が無い・正規形でない項目は cwd でも補わない。
  strictEqual(
    checkItemRoute({
      item: item("local/repo-1234", 6),
      destination: null,
      scope: undefined,
      home: f.home,
    }).kind,
    "hold",
  );
  const scope = f.scopeOf("acme");
  strictEqual(
    checkItemRoute({
      item: item("github.com/acme/widgets", 7),
      destination: { id: "acme", policyHash: scope.destination.policyHash },
      scope,
      home: f.home,
    }).kind,
    "send",
  );
});

it("routing: an explicit destination refuses public promotion", async (t) => {
  const f = await fixture(t);
  const scope = f.scopeOf("acme");
  const gh = openGh({
    home: f.home,
    repo: FEEDBACK_REPO,
    runGh: f.fake.run,
    destination: scope.destination,
    verify: async () => ({ ok: true, value: undefined }),
  });
  const created = await gh.createPublicIssue("t", "b");
  strictEqual(created.ok, false);
  const listed = await gh.listPublicIssues("2026-10-01T00:00:00Z");
  strictEqual(listed.ok, false);
  // 従来の個人用は今までどおり公開できる。
  const legacy = openGh({
    home: f.home,
    repo: FEEDBACK_REPO,
    runGh: f.fake.run,
  });
  ok((await legacy.createPublicIssue("t", "b")).ok);
});

it("routing: management arguments reject a broken --destination without I/O", async (t) => {
  const f = await fixture(t);
  const deps = cliDeps(f, {});
  const out: string[] = [];
  strictEqual(
    await runCli(["list", "--destination"], {
      ...deps,
      stderr: (s) => void out.push(s),
    }),
    1,
  );
  ok(out.join("").includes("--destination"));
  const unknown: string[] = [];
  strictEqual(
    await runCli(["list", "--destination", "nope"], {
      ...deps,
      stderr: (s) => void unknown.push(s),
    }),
    1,
  );
  ok(unknown.join("").includes("宛先が設定にない"));
  strictEqual(f.fake.calls.length, 0);
});

it("routing: scoped list and refresh read only the destination repo", async (t) => {
  const f = await fixture(t);
  const open = item("github.com/acme/widgets", 11);
  f.fake.issuesIn(ACME_REPO).push({
    number: 1,
    state: "open",
    body: renderIssue(open).body,
    user: "acme-bot",
    pull_request: false,
  });
  const out: string[] = [];
  const deps = cliDeps(f, { stdout: (text) => void out.push(text) });
  strictEqual(await runCli(["list", "--destination", "acme"], deps), 0);
  ok(out.join("").includes("acme/feedback"));
  ok(out.join("").includes("#1"));
  strictEqual(
    f.fake.calls.some((call) =>
      call.argv.some((arg) => arg.startsWith(`repos/${FEEDBACK_REPO}/`)),
    ),
    false,
  );
  const scope = f.scopeOf("acme");
  const refreshed = await refresh({ ...deps, log: () => undefined }, { scope });
  strictEqual(refreshed.kind, "done");
  const inbox = JSON.parse(
    await fs.readFile(join(scope.root, "state", "inbox.json"), "utf8"),
  ) as { unprocessed?: number };
  strictEqual(inbox.unprocessed, 1);
});

it("routing: an old legacy sent reference stays readable after the route changes", async (t) => {
  const f = await fixture(t);
  const sent = item("github.com/berlysia/dotfiles", 12);
  const legacy = await openSpool(f.root, f.deps);
  // 旧い送信済みの参照（個人用の sent.jsonl）はそのまま読める。
  await fs.writeFile(
    join(f.root, "sent.jsonl"),
    `${JSON.stringify({ v: 1, id: sent.id, issue: 7, at: "2026-10-29T10:00:00Z" })}\n`,
  );
  f.fake.issues.push({
    number: 7,
    state: "open",
    body: renderIssue(sent).body,
    user: "berlysia",
    pull_request: false,
  });
  ok((await legacy.findSent(sent.id)) === 7);
  const deps = cliDeps(f, {});
  strictEqual(await runCli(["show", sent.id], deps), 0);
  strictEqual(
    f.fake.calls.some((call) =>
      call.argv.includes(`repos/${ACME_REPO}/issues/7`),
    ),
    false,
  );
});

it("routing: a policy change while the lookup is awaited holds instead of publishing", async (t) => {
  const f = await fixture(t);
  const scope = f.scopeOf("acme");
  const spool = await openSpool(scope.root, f.deps, scope.area);
  await spool.writePending(item("github.com/acme/widgets", 13), {
    origin: "local",
    destination: { id: "acme", policyHash: scope.destination.policyHash },
  });
  let changed = false;
  f.fake.intercept = async () => {
    if (changed) return null;
    changed = true;
    const config = JSON.parse(
      await fs.readFile(
        join(f.home, ".config", "agent-collection", "config.json"),
        "utf8",
      ),
    ) as Record<string, unknown>;
    config["routes"] = [
      { sourceOwner: "github.com/acme", destination: "acme" },
      { sourceOwner: "github.com/other", destination: "acme" },
    ];
    await fs.writeFile(
      join(f.home, ".config", "agent-collection", "config.json"),
      JSON.stringify(config),
    );
    return null;
  };
  await flush(f.deps, { scope });
  strictEqual(
    f.fake.calls.some(
      (call) => call.argv[0] === "issue" && call.argv[1] === "create",
    ),
    false,
  );
  const held = await fs.readFile(
    join(scope.root, "held", `${item("x", 13).id}.json`),
    "utf8",
  );
  ok(held.includes("policy-conflict"));
});

it("routing: explicit reads fail closed without a selected environment", async (t) => {
  const f = await fixture(t);
  const scope = f.scopeOf("acme");
  const gh = openGh({
    home: f.home,
    repo: FEEDBACK_REPO,
    runGh: f.fake.run,
    destination: scope.destination,
    verify: async () => ({ ok: true, value: undefined }),
  });
  const created = await gh.createIssue(
    renderIssue(item("github.com/acme/widgets", 14)),
  );
  strictEqual(created.ok, false);
  const listed = await gh.listFeedbackIssues({
    repo: ACME_REPO,
    state: "open",
    creator: "acme-bot",
  });
  strictEqual(listed.ok, false);
  strictEqual(f.fake.calls.length, 0);
});

// CLI の依存。root と home だけ差し替え、gh は合成。
function cliDeps(
  f: Awaited<ReturnType<typeof fixture>>,
  overrides: Partial<CliDeps>,
): CliDeps {
  return {
    ...f.deps,
    hostname: () => "host",
    isVm: false,
    vmOutboxDir: join(f.home, "vm-outbox"),
    readStdin: async () => "body text",
    envNames: [],
    resolveRepoKey: async () => null,
    cliPath: "/abs/cli.ts",
    cwd: "/work/widgets",
    stdinIsTty: false,
    stdoutIsTty: false,
    editor: undefined,
    runEditor: async () => null,
    makeTempDir: async () => join(f.home, "tmp"),
    removeTree: async () => undefined,
    confirm: async () => false,
    spawnRefresh: async () => true,
    resolveToplevel: async () => null,
    realpath: async (path) => path,
    spawnDetached: async () => true,
    stdout: () => undefined,
    stderr: () => undefined,
    parentEnv: f.parentEnv,
    runGit: originOf("git@github.com:acme/widgets.git"),
    ...overrides,
  };
}

it("prepares and caches labels inside the selected destination", async (t) => {
  const f = await fixture(t);
  const scope = f.scopeOf("acme");
  const spool = await openSpool(scope.root, f.deps, scope.area);
  const write = (index: number) =>
    spool.writePending(item("github.com/acme/widgets", index), {
      origin: "local",
      destination: { id: "acme", policyHash: scope.destination.policyHash },
    });
  await write(51);
  await flush(f.deps, { scope });
  strictEqual(
    f.fake.calls.filter((call) => call.argv[0] === "label").length,
    7,
  );
  await write(52);
  await flush(f.deps, { scope });
  strictEqual(
    f.fake.calls.filter((call) => call.argv[0] === "label").length,
    7,
  );
});

it("pins and replays company triage using the selected actor and repository", async (t) => {
  const f = await fixture(t);
  const report = item("github.com/acme/widgets", 53);
  const issue = {
    number: 1,
    state: "open",
    body: renderIssue(report).body,
    user: "acme-bot",
    pull_request: false,
  };
  f.fake.issuesIn(ACME_REPO).push(issue);
  f.fake.issues.push({ ...issue, user: "berlysia" });
  const deps = cliDeps(f, {});
  strictEqual(
    await runCli(
      [
        "triage",
        "#1",
        "--destination=acme",
        "--to=reject",
        "--reason=duplicate",
      ],
      deps,
    ),
    0,
  );
  strictEqual(f.fake.issuesIn(ACME_REPO)[0]?.state, "closed");
  strictEqual(f.fake.issues[0]?.state, "open");
  const comments = () =>
    f.fake.calls.filter(
      (call) => call.argv[0] === "issue" && call.argv[1] === "comment",
    );
  strictEqual(comments().length, 1);
  strictEqual(
    await runCli(
      [
        "triage",
        "#1",
        "--destination=acme",
        "--to=reject",
        "--reason=duplicate",
      ],
      deps,
    ),
    1,
  );
  strictEqual(comments().length, 1);
});

it("stops a company create if no-sync changes while its lookup is awaited", async (t) => {
  const f = await fixture(t);
  const scope = f.scopeOf("acme");
  const spool = await openSpool(scope.root, f.deps, scope.area);
  await spool.writePending(item("github.com/acme/widgets", 54), {
    origin: "local",
    destination: { id: "acme", policyHash: scope.destination.policyHash },
  });
  f.fake.intercept = async (call) => {
    if (call.argv.includes("creator=acme-bot"))
      await fs.writeFile(
        join(f.home, ".config/agent-collection/no-sync.json"),
        JSON.stringify({ version: 1, repos: ["github.com/acme/widgets"] }),
      );
    return null;
  };
  await flush(f.deps, { scope });
  strictEqual(f.fake.issuesIn(ACME_REPO).length, 0);
  ok(
    (
      await fs.readFile(
        join(scope.root, "held", `${item("x", 54).id}.json`),
        "utf8",
      )
    ).includes("policy-conflict"),
  );
});

it("binds issue creation receipts to the configured host as well as repository", async (t) => {
  const f = await fixture(t);
  const destination = {
    ...f.scopeOf("acme").destination,
    host: "git.acme.test",
    canonicalRepo: "git.acme.test/acme/feedback",
  };
  let host = "git.acme.test";
  const gh = openGh({
    home: f.home,
    repo: FEEDBACK_REPO,
    destination,
    verify: async () => ({ ok: true, value: undefined }),
    environment: () => ({ ok: true, env: { GH_HOST: "git.acme.test" } }),
    runGh: async (_argv, options) => {
      strictEqual(options.env.GH_HOST, "git.acme.test");
      return {
        code: 0,
        stdout: `https://${host}/acme/feedback/issues/7`,
        stderr: "",
      };
    },
  });
  const rendered = renderIssue(item("github.com/acme/widgets", 55));
  const result = await gh.createIssue(rendered);
  ok(result.ok);
  if (result.ok) strictEqual(result.value, 7);
  host = "github.com";
  strictEqual((await gh.createIssue(rendered)).ok, false);
});
