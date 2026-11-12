import { deepStrictEqual, ok, strictEqual } from "node:assert";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { renderIssue } from "../../lib/dotfiles-feedback/issue-body.ts";
import type { FeedbackItemV1 } from "../../lib/dotfiles-feedback/item.ts";
import { FEEDBACK_REPO } from "../../lib/dotfiles-feedback/constants.ts";
import {
  destinationOfConfig,
  ghDepsFor,
  resolveTarget,
  scopeFor,
  verifyScope,
  withEnsuredDestination,
  type FeedbackScope,
} from "../../lib/dotfiles-feedback/target.ts";
import {
  readLastFlush,
  writeLastFlush,
  type FeedbackError,
} from "../../lib/dotfiles-feedback/cache.ts";
import { personalGhtknConfig } from "../support/agent-collection-fixtures.ts";
import {
  fakeGh,
  type FakeIssue,
} from "../support/dotfiles-feedback-fake-gh.ts";

const now = new Date("2026-10-29T10:00:00Z");
const id = (index = 0) =>
  `20261029T010203Z-${index.toString(16).padStart(12, "0")}`;
const vmId = "vm-0123456789abcdef01234567";
function item(key: string): FeedbackItemV1 {
  return {
    schemaVersion: 1,
    id: key,
    createdAt: "2026-10-29T01:02:03Z",
    title: "title",
    target: "target",
    kind: "bug",
    body: "body",
    source: {
      agent: "human",
      repoKey: null,
      host: "host",
      vm: key.startsWith("vm-"),
    },
  };
}
const issue = (
  number: number,
  key: string,
  over: Partial<FakeIssue> = {},
): FakeIssue => ({
  number,
  state: "open",
  title: "t",
  body: renderIssue(item(key)).body,
  user: "berlysia",
  pull_request: false,
  labels: ["dotfiles-feedback"],
  ...over,
});
async function fixture(
  run: (ctx: {
    root: string;
    fake: ReturnType<typeof fakeGh>;
    deps: Parameters<typeof resolveTarget>[1];
  }) => Promise<void>,
) {
  const root = await fs.mkdtemp(join(import.meta.dirname, ".feedback-target-"));
  const fake = fakeGh();
  const deps = {
    root,
    home: "/h",
    repo: FEEDBACK_REPO,
    runGh: fake.run,
    fs,
    uid: (await fs.lstat(root)).uid,
    now: () => now,
    pid: 1,
    randomBytes: (size: number) => new Uint8Array(size).fill(1),
    isPidAlive: () => true,
    getPidStartTime: async () => "s",
  };
  try {
    await run({ root, fake, deps });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}
// 宛先の確認（repo view）は別に数え、argvs は GitHub の閲覧・一覧だけを返す。
const isCheck = (argv: readonly string[]) =>
  argv[0] === "repo" && argv[1] === "view";
const argvs = (fake: ReturnType<typeof fakeGh>) =>
  fake.calls.filter((c) => !isCheck(c.argv)).map((c) => c.argv.join(" "));
const checks = (fake: ReturnType<typeof fakeGh>) =>
  fake.calls.filter((c) => isCheck(c.argv)).length;

it("target: #N views that issue", () =>
  fixture(async ({ fake, deps }) => {
    fake.issues.push(issue(7, id(1)));
    const r = await resolveTarget("#7", deps);
    strictEqual(r.kind, "issue");
    if (r.kind === "issue") strictEqual(r.issue.number, 7);
    ok(argvs(fake)[0]!.includes("issues/7"));
  }));
for (const arg of ["#0", "#1x", "abc", "#", "#-1", "7"])
  it(`target: ${arg} is a format error without gh`, () =>
    fixture(async ({ fake, deps }) => {
      strictEqual((await resolveTarget(arg, deps)).kind, "invalid");
      strictEqual(fake.calls.length, 0);
    }));
for (const place of ["pending", "held", "failed"] as const)
  it(`target: id only in ${place}/ is a local item`, () =>
    fixture(async ({ root, fake, deps }) => {
      const { openSpool } =
        await import("../../lib/dotfiles-feedback/spool.ts");
      await openSpool(root, deps);
      await fs.writeFile(join(root, place, `${id(1)}.json`), "{}");
      deepStrictEqual(await resolveTarget(id(1), deps), {
        kind: "local",
        id: id(1),
        place,
      });
      strictEqual(fake.calls.length, 0);
    }));
it("target: sent.jsonl number is opened directly without listing", () =>
  fixture(async ({ root, fake, deps }) => {
    const { openSpool } = await import("../../lib/dotfiles-feedback/spool.ts");
    await openSpool(root, deps);
    fake.issues.push(issue(1, id(9)), issue(5, id(1)));
    await fs.writeFile(
      join(root, "sent.jsonl"),
      `${JSON.stringify({ v: 1, id: id(1), issue: 5, at: now.toISOString() })}\n`,
    );
    const r = await resolveTarget(id(1), deps);
    strictEqual(r.kind, "issue");
    if (r.kind === "issue") strictEqual(r.issue.number, 5);
    strictEqual(argvs(fake).length, 1);
  }));
for (const [name, bad] of [
  ["404", null],
  ["pull request", { pull_request: true }],
  ["other user", { user: "other" }],
  ["no label", { labels: [] }],
  ["different id", "other-id"],
] as const)
  it(`target: sent number that is ${name} falls back to the listing`, () =>
    fixture(async ({ root, fake, deps }) => {
      const { openSpool } =
        await import("../../lib/dotfiles-feedback/spool.ts");
      await openSpool(root, deps);
      if (bad === "other-id") fake.issues.push(issue(5, id(8)));
      else if (bad) fake.issues.push(issue(5, id(1), bad));
      fake.issues.push(issue(9, id(1)));
      await fs.writeFile(
        join(root, "sent.jsonl"),
        `${JSON.stringify({ v: 1, id: id(1), issue: 5, at: now.toISOString() })}\n`,
      );
      const r = await resolveTarget(id(1), deps);
      strictEqual(r.kind, "issue");
      if (r.kind === "issue") strictEqual(r.issue.number, 9);
      ok(argvs(fake).some((a) => a.includes("state=all")));
    }));
it("target: list narrows by id time minus one day; vm ids have no since", () =>
  fixture(async ({ fake, deps }) => {
    fake.issues.push(issue(3, id(1)), issue(4, vmId));
    await resolveTarget(id(1), deps);
    ok(argvs(fake)[0]!.includes("since=2026-10-28T01:02:03Z"));
    fake.calls.length = 0;
    const r = await resolveTarget(vmId, deps);
    strictEqual(r.kind, "issue");
    ok(!argvs(fake)[0]!.includes("since="));
  }));
it("target: an id with an impossible date is a format error without gh", () =>
  fixture(async ({ fake, deps }) => {
    strictEqual(
      (await resolveTarget("20261329T010203Z-000000000001", deps)).kind,
      "invalid",
    );
    strictEqual(
      (await resolveTarget("20261029T250203Z-000000000001", deps)).kind,
      "invalid",
    );
    strictEqual(fake.calls.length, 0);
  }));
it("target: two target issues with the same id are refused with both numbers", () =>
  fixture(async ({ fake, deps }) => {
    fake.issues.push(issue(3, id(1)), issue(9, id(1)), issue(4, id(2)));
    deepStrictEqual(await resolveTarget(id(1), deps), {
      kind: "ambiguous",
      numbers: [3, 9],
    });
  }));
it("target: unknown id is not-found; listing timeout is a network failure with a hint", () =>
  fixture(async ({ fake, deps }) => {
    strictEqual((await resolveTarget(id(1), deps)).kind, "not-found");
    fake.failWhen((argv) => argv.some((a) => a === "state=all"), "timeout");
    const r = await resolveTarget(id(1), deps);
    strictEqual(r.kind, "gh-failed");
    if (r.kind === "gh-failed") {
      strictEqual(r.error, "network");
      ok(r.hint.includes("#番号"));
    }
  }));

it("target: the destination is checked once before the first GitHub read of #N", () =>
  fixture(async ({ fake, deps }) => {
    fake.issues.push(issue(7, id(1)));
    await resolveTarget("#7", deps);
    strictEqual(checks(fake), 1);
    ok(isCheck(fake.calls[0]!.argv));
  }));
for (const arg of ["#7", id(1)])
  it(`target: ${arg} against a non-private destination reads and lists nothing`, () =>
    fixture(async ({ root, fake, deps }) => {
      const { openSpool } =
        await import("../../lib/dotfiles-feedback/spool.ts");
      await openSpool(root, deps);
      // sent.jsonl に番号がある場合と、一覧に進む場合の両方で閲覧しない。
      if (arg !== "#7")
        await fs.writeFile(
          join(root, "sent.jsonl"),
          `${JSON.stringify({ v: 1, id: id(1), issue: 5, at: now.toISOString() })}\n`,
        );
      fake.issues.push(issue(5, id(1)), issue(7, id(1)));
      fake.isPrivate = false;
      const r = await resolveTarget(arg, deps);
      strictEqual(r.kind, "gh-failed");
      if (r.kind === "gh-failed") strictEqual(r.error, "not-private");
      deepStrictEqual(argvs(fake), []);
    }));
it("target: an id missing from the local spool and from sent.jsonl is checked before the listing", () =>
  fixture(async ({ fake, deps }) => {
    fake.isPrivate = false;
    const r = await resolveTarget(id(2), deps);
    strictEqual(r.kind, "gh-failed");
    deepStrictEqual(argvs(fake), []);
  }));
it("target: a shared ensureDestination makes later resolutions reuse one check", () =>
  fixture(async ({ fake, deps }) => {
    fake.issues.push(issue(7, id(1)), issue(8, id(2)));
    const shared = withEnsuredDestination(deps);
    await resolveTarget("#7", shared);
    await resolveTarget("#8", shared);
    strictEqual(checks(fake), 1);
  }));

// ---- ghtkn profile の明示宛先（plan-1 の token 取得を feedback に繋ぐ） ----------
//
// runner は本物（ghtkn.ts）を通す。PATH の先頭に偽の ghtkn を置き、起動の回数と
// 返す値を実行結果だけで確かめる。実 agent も実 token も使わない（合成の ghu_ だけ）。
const GHTKN_TOKEN = "ghu_feedback_9f3a";
const REAL_PATH = "/usr/bin:/bin";

/** 偽の ghtkn。呼ばれた回数を log に残し、body の終了コードと stdout を返す。 */
async function ghtknStub(
  body: string,
): Promise<{ dir: string; path: string; calls: () => Promise<number> }> {
  const dir = await fs.mkdtemp(join(tmpdir(), "feedback-ghtkn-"));
  const log = join(dir, "calls.log");
  const script = join(dir, "ghtkn");
  await fs.writeFile(
    script,
    `#!/bin/sh\necho "$GHTKN_BACKEND" >> "${log}"\n${body}\n`,
    {
      mode: 0o700,
    },
  );
  await fs.chmod(script, 0o700);
  return {
    dir,
    path: `${dir}:${REAL_PATH}`,
    calls: async () => {
      try {
        const text = await fs.readFile(log, "utf8");
        return text.split("\n").filter((line) => line.trim() !== "").length;
      } catch {
        return 0;
      }
    },
  };
}

/** ghtkn profile の scope と deps。宛先は実設定から組む（合成の repo 名だけ）。 */
async function ghtknFixture(
  body: string,
  run: (ctx: {
    fake: ReturnType<typeof fakeGh>;
    deps: Parameters<typeof resolveTarget>[1];
    scope: FeedbackScope;
    calls: () => Promise<number>;
  }) => Promise<void>,
): Promise<void> {
  const root = await fs.mkdtemp(join(tmpdir(), "feedback-target-"));
  const stub = await ghtknStub(body);
  const fake = fakeGh();
  try {
    const config = personalGhtknConfig();
    const entry = config.destinations.find((value) => value.id === "personal");
    ok(entry);
    const destination = destinationOfConfig(config, entry);
    ok(destination);
    const scoped = scopeFor({
      root,
      config,
      destination,
      parentEnv: {
        PATH: stub.path,
        // 親の token は ghtkn 経路では使わない（渡すのは受け取った値だけ）。
        GH_TOKEN: "parent-token",
        GITHUB_TOKEN: "parent-token",
      },
    });
    ok(scoped.ok);
    const deps = {
      root,
      home: "/h",
      repo: FEEDBACK_REPO,
      runGh: fake.run,
      fs,
      uid: (await fs.lstat(root)).uid,
      now: () => now,
      pid: 1,
      randomBytes: (size: number) => new Uint8Array(size).fill(1),
      isPidAlive: () => true,
      getPidStartTime: async () => "s",
      scope: scoped.scope,
    };
    await run({ fake, deps, scope: scoped.scope, calls: stub.calls });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(stub.dir, { recursive: true, force: true });
  }
}

it("ghtkn: 受け取った token だけを GH_TOKEN として渡し、host を固定する", () =>
  ghtknFixture(`echo ${GHTKN_TOKEN}`, async ({ fake, deps, scope, calls }) => {
    const environment = ghDepsFor(deps, scope).environment?.();
    ok(environment);
    if (!environment.ok) throw new Error(environment.message);
    strictEqual(environment.env["GH_TOKEN"], GHTKN_TOKEN);
    strictEqual(environment.env["GH_HOST"], "github.com");
    strictEqual(environment.env["GITHUB_TOKEN"], undefined);
    strictEqual(environment.env["GH_ENTERPRISE_TOKEN"], undefined);
    // token を用意するだけで gh は起動しない。
    strictEqual(fake.calls.length, 0);
    strictEqual(await calls(), 1);
  }));

it("ghtkn: 検証と gh 呼び出しが 1 回の実行で token を共有する（起動は 1 回）", () =>
  ghtknFixture(`echo ${GHTKN_TOKEN}`, async ({ fake, deps, calls }) => {
    fake.issues.push(issue(7, id(1)));
    const r = await resolveTarget("#7", deps);
    strictEqual(r.kind, "issue");
    strictEqual(await calls(), 1);
    // gh へ渡ったのは受け取った値だけ（親の GH_TOKEN ではない）。
    ok(fake.tokens.length >= 2, `${fake.tokens.length}`);
    for (const token of fake.tokens) strictEqual(token, GHTKN_TOKEN);
    // 一覧ではなく #7 の閲覧に進んでいる（宛先の検証が通った証拠）。
    ok(argvs(fake).some((argv) => argv.includes("issues/7")));
  }));

it("ghtkn: 資格情報が locked なら理由コードを返し、gh を 1 つも起動しない", () =>
  ghtknFixture(
    'echo "ghtkn: the agent is locked" >&2\nexit 1',
    async ({ fake, deps, scope, calls }) => {
      const verified = await verifyScope(scope, deps);
      strictEqual(verified.ok, false);
      if (!verified.ok) {
        // 記録できる固定の code へ写す（auth や other へ潰さない）。
        strictEqual(verified.error, "credentials-locked");
        strictEqual(verified.message, "credentials-locked");
      }
      const r = await resolveTarget("#7", deps);
      strictEqual(r.kind, "gh-failed");
      if (r.kind === "gh-failed") {
        strictEqual(r.error, "credentials-locked");
        strictEqual(r.message, "credentials-locked");
      }
      strictEqual(fake.calls.length, 0);
      strictEqual(await calls(), 1);
    },
  ));

it("ghtkn: agent が止まっているときと用意できないときも区別して返す", async () => {
  const cases: readonly (readonly [string, string])[] = [
    [
      'echo "ghtkn: agent is not running" >&2\nexit 1',
      "credentials-agent-down",
    ],
    ['echo "ghtkn: no token" >&2\nexit 1', "credentials-unavailable"],
  ];
  for (const [body, code] of cases) {
    await ghtknFixture(body, async ({ fake, deps, scope }) => {
      const verified = await verifyScope(scope, deps);
      strictEqual(verified.ok, false, code);
      if (!verified.ok) strictEqual(verified.error, code);
      strictEqual(fake.calls.length, 0, code);
    });
  }
});

it("ghtkn: gh を呼ばない実行では token を取りに行かない", () =>
  ghtknFixture(`echo ${GHTKN_TOKEN}`, async ({ deps, scope, calls }) => {
    const { openSpool } = await import("../../lib/dotfiles-feedback/spool.ts");
    await openSpool(scope.root, deps, scope.area);
    await fs.writeFile(join(scope.root, "pending", `${id(1)}.json`), "{}");
    const r = await resolveTarget(id(1), deps);
    strictEqual(r.kind, "local");
    // 手元の件を返すだけの実行では ghtkn を起動しない。
    strictEqual(await calls(), 0);
  }));

it("ghtkn: 宛先の actor は expectedLogin（repo の owner ではない）", () => {
  const config = personalGhtknConfig();
  const entry = config.destinations.find((value) => value.id === "personal");
  ok(entry);
  strictEqual(destinationOfConfig(config, entry)?.actor, "berlysia");
});

it("記録した資格情報の失敗は cache の往復でも同じ code のまま残る", async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), "feedback-cache-"));
  try {
    const path = join(dir, "last-flush.json");
    for (const error of [
      "credentials-locked",
      "credentials-agent-down",
      "credentials-unavailable",
    ] as const satisfies readonly FeedbackError[]) {
      writeLastFlush(path, { v: 1, at: now.toISOString(), error });
      const read = readLastFlush(path, new Date(now.getTime() + 60_000), true);
      ok(read);
      strictEqual(read.error, error);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
