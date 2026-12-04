import { deepStrictEqual, strictEqual, ok, rejects } from "node:assert";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import {
  feedbackAreaRoot,
  openSpool,
  PendingFullError,
  relocatePending,
  type SpoolDeps,
} from "../../lib/dotfiles-feedback/spool.ts";
import { openRetry } from "../../lib/dotfiles-feedback/retry.ts";
import type { FeedbackItemV1 } from "../../lib/dotfiles-feedback/item.ts";
import { parseItem } from "../../lib/dotfiles-feedback/item.ts";
import { readInbox } from "../../lib/dotfiles-feedback/cache.ts";
import { FEEDBACK_REPO } from "../../lib/dotfiles-feedback/constants.ts";
import { refresh } from "../../lib/dotfiles-feedback/refresh.ts";
import { fakeGh } from "../support/dotfiles-feedback-fake-gh.ts";
import { redirectCheckTerms } from "../../lib/dotfiles-feedback/target.ts";

const now = new Date("2026-10-29T10:00:00Z");
const id = (index = 0) =>
  `20261029T100000Z-${index.toString(16).padStart(12, "0")}`;
function item(key = id()): FeedbackItemV1 {
  return {
    schemaVersion: 1,
    id: key,
    createdAt: "2026-10-29T10:00:00Z",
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
async function fixture() {
  const root = await fs.mkdtemp(join(import.meta.dirname, ".feedback-spool-"));
  let counter = 0;
  const deps: SpoolDeps = {
    fs,
    uid: (await fs.lstat(root)).uid,
    now: () => now,
    pid: 1,
    randomBytes: (size) => new Uint8Array(size).fill(++counter),
    isPidAlive: () => true,
    getPidStartTime: async () => "start",
  };
  return { root, deps };
}

it("redirect holds retain local check terms and are never automatically restored", async (t) => {
  const { root, deps } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const spool = await openSpool(root, deps);
  const candidate = item();
  candidate.source.host = "redacted";
  const redirect = {
    checkout: "/dotfiles",
    check: redirectCheckTerms(
      "git@git.corp.internal:acme/billing.git",
      "/company/work",
    ),
  };
  strictEqual(
    await spool.holdRaw(
      candidate.id,
      JSON.stringify(candidate),
      "dotfiles-redirect-review",
      redirect,
    ),
    "written",
  );
  deepStrictEqual(await spool.readRedirectHeld(candidate.id), {
    item: candidate,
    redirect,
  });
  await spool.sortPending();
  strictEqual((await spool.countLocal()).held, 1);
  strictEqual(await spool.claim(candidate.id), null);
  const changed = { ...redirect, checkout: "/different" };
  strictEqual(
    await spool.holdRaw(
      candidate.id,
      JSON.stringify(candidate),
      "dotfiles-redirect-review",
      changed,
    ),
    "conflict",
  );
});
for (const [label, origin, drop, readable] of [
  [
    "public forge without a host term",
    "git@github.com:acme/billing.git",
    null,
    true,
  ],
  [
    "private host missing its host term",
    "git@git.corp.internal:acme/billing.git",
    "host",
    false,
  ],
  [
    "public forge missing cwd-path",
    "git@github.com:acme/billing.git",
    "cwd-path",
    false,
  ],
] as const) {
  it(`readRedirectHeld asks for the terms the writer adds: ${label}`, async (t) => {
    const { root, deps } = await fixture();
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const spool = await openSpool(root, deps);
    const candidate = item();
    candidate.source.host = "redacted";
    const check = redirectCheckTerms(origin, "/company/work").filter((term) =>
      drop === "host"
        ? !(term.kind === "origin-host" && !term.bounded)
        : drop === "cwd-path"
          ? term.kind !== "cwd-path"
          : true,
    );
    const redirect = { checkout: "/dotfiles", check };
    strictEqual(
      await spool.holdRaw(
        candidate.id,
        JSON.stringify(candidate),
        "dotfiles-redirect-review",
        redirect,
      ),
      "written",
    );
    deepStrictEqual(
      await spool.readRedirectHeld(candidate.id),
      readable ? { item: candidate, redirect } : null,
    );
  });
}
for (const unsafe of [
  "root-mode",
  "root-link",
  "uid",
  "pending-link",
  "sending-mode",
] as const) {
  it(`rejects unsafe spool without writing: ${unsafe}`, async () => {
    const { root, deps } = await fixture();
    const path = join(root, "spool");
    try {
      await fs.mkdir(path, { mode: 0o700 });
      if (unsafe === "root-mode") await fs.chmod(path, 0o755);
      if (unsafe === "root-link") {
        await fs.rmdir(path);
        await fs.symlink(root, path);
      }
      if (unsafe === "uid") deps.uid++;
      if (unsafe === "pending-link")
        await fs.symlink(root, join(path, "pending"));
      if (unsafe === "sending-mode") {
        await fs.mkdir(join(path, "sending"));
        await fs.chmod(join(path, "sending"), 0o777);
      }
      const before = await fs.readdir(path);
      await rejects(openSpool(path, deps), /unsafe/);
      deepStrictEqual(await fs.readdir(path), before);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}
for (const scenario of [
  "permissions",
  "capacity",
  "versions",
  "claim",
  "sent",
  "sent-corrupt",
  "failed",
  "corrupt-failed",
  "drop",
  "held",
  "vm-failed",
  "invalid",
] as const) {
  it(`spool: ${scenario}`, async () => {
    const { root, deps } = await fixture();
    try {
      const spool = await openSpool(root, deps);
      const retry = openRetry(root, deps);
      if (scenario === "permissions") {
        await spool.writePending(item(), { origin: "local" });
        for (const name of ["pending", "held", "sending", "failed", "state"])
          strictEqual((await fs.lstat(join(root, name))).mode & 0o777, 0o700);
        strictEqual(
          (await fs.lstat(join(root, "pending", `${id()}.json`))).mode & 0o777,
          0o600,
        );
      } else if (scenario === "capacity") {
        await Promise.all(
          Array.from({ length: 50 }, (_, i) =>
            fs.writeFile(
              join(root, "pending", `${id(i)}.json`),
              JSON.stringify(item(id(i))),
            ),
          ),
        );
        await rejects(
          spool.writePending(item(id(51)), { origin: "local" }),
          /full/,
        );
        await spool.writePending(item("vm-0123456789abcdef01234567"), {
          origin: "vm",
        });
      } else if (scenario === "versions") {
        await Promise.all(
          Array.from({ length: 51 }, (_, i) =>
            fs.writeFile(
              join(root, "pending", `${id(i)}.json`),
              JSON.stringify({ ...item(id(i)), schemaVersion: 2 }),
            ),
          ),
        );
        await retry.recordFailure(id(), now);
        await spool.sortPending();
        strictEqual((await fs.readdir(join(root, "held"))).length, 50);
        strictEqual((await fs.readdir(join(root, "failed"))).length, 1);
        strictEqual(
          JSON.parse(
            await fs.readFile(join(root, "failed", `${id(50)}.json`), "utf8"),
          ).reason,
          "unsupported-version",
        );
        strictEqual(await retry.isDue(id(), now), true);
        strictEqual(await spool.hasId(id()), true);
        await fs.writeFile(
          join(root, "held", `${id()}.json`),
          JSON.stringify(item()),
        );
        await retry.recordFailure(id(), now);
        await spool.sortPending();
        strictEqual((await fs.readdir(join(root, "pending"))).length, 1);
        strictEqual(await retry.isDue(id(), now), true);
      } else if (scenario === "claim") {
        await spool.writePending(item(), { origin: "local" });
        await retry.recordFailure(id(), now);
        await fs.utimes(
          join(root, "pending", `${id()}.json`),
          now,
          new Date(now.getTime() - 6 * 3600000),
        );
        const outcomes = await Promise.all([
          spool.claim(id()),
          spool.claim(id()),
        ]);
        strictEqual(outcomes.filter(Boolean).length, 1);
        const first = outcomes.find((value) => value !== null)!;
        await spool.reclaimStale(now);
        strictEqual(await spool.stillClaimed(first), true);
        await fs.writeFile(join(root, "sending", "x.abc.json"), "bad");
        await fs.utimes(join(root, "sending", "x.abc.json"), now, new Date(0));
        await spool.reclaimStale(new Date(now.getTime() + 11 * 60000));
        const second = await spool.claim(id());
        ok(second);
        strictEqual(await spool.stillClaimed(first), false);
        strictEqual(await spool.stillClaimed(second), true);
        strictEqual(await retry.isDue(id(), now), false);
        strictEqual(
          await fs.readFile(join(root, "sending", "x.abc.json"), "utf8"),
          "bad",
        );
      } else if (scenario === "sent-corrupt") {
        await fs.writeFile(
          join(root, "sent.jsonl"),
          `bad\n${JSON.stringify({ v: 1, id: id(), issue: "bad", at: now.toISOString() })}\n`,
        );
        strictEqual(await spool.hasId(id()), false);
        await fs.appendFile(
          join(root, "sent.jsonl"),
          `${JSON.stringify({ v: 1, id: id(), issue: 42, at: now.toISOString() })}\n`,
        );
        strictEqual(await spool.hasId(id()), true);
      } else if (scenario === "vm-failed") {
        await fs.mkdir(join(root, "failed/vm-m1"), { mode: 0o700 });
        await fs.writeFile(join(root, "failed/vm-m1", `${id()}.json`), "{}");
        strictEqual(await spool.hasId(id()), true);
      } else if (scenario === "invalid") {
        await rejects(spool.drop("../x"), /invalid id/);
        await rejects(spool.claim("x"), /invalid id/);
        await rejects(spool.hasId("../x"), /invalid id/);
      } else {
        await spool.writePending(item(), { origin: "local" });
        await retry.recordFailure(id(), now);
        const claimed = await spool.claim(id());
        ok(claimed);
        if (scenario === "sent") {
          await fs.writeFile(join(root, "sent.jsonl"), 'bad\n{"v":1}\n');
          await spool.markSent(claimed, 42);
          strictEqual(await spool.hasId(id()), true);
          const lines = (await fs.readFile(join(root, "sent.jsonl"), "utf8"))
            .trim()
            .split("\n");
          strictEqual(lines.length, 3);
          strictEqual(JSON.parse(lines[2]!).issue, 42);
        }
        if (scenario === "failed") {
          await spool.moveToFailed(claimed, "invalid");
          await spool.retryFailed(id());
          strictEqual(await spool.hasId(id()), true);
          strictEqual(
            parseItem(
              await fs.readFile(join(root, "pending", `${id()}.json`), "utf8"),
            ).kind,
            "ok",
          );
          await spool.moveToFailed(id(), "invalid");
        }
        if (scenario === "corrupt-failed") {
          await fs.writeFile(
            join(root, "sending", `${claimed.id}.${claimed.nonce}.json`),
            "{",
          );
          await spool.moveToFailed(claimed, "invalid");
          await spool.retryFailed(id());
          strictEqual(
            await fs.readFile(join(root, "pending", `${id()}.json`), "utf8"),
            "{",
          );
        }
        if (scenario === "drop") {
          await spool.drop(id());
          strictEqual(await spool.hasId(id()), false);
        }
        if (scenario === "held") {
          await spool.holdClaimed(claimed);
          strictEqual(await spool.hasId(id()), true);
        }
        strictEqual(await spool.stillClaimed(claimed), false);
        strictEqual(await retry.isDue(id(), now), true);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}

// plan-3 T3: 掃除と一覧。flush.lock の解放関数は、持っている印として引数に受ける。
const held = async () => undefined;
const DAY = 24 * 3600 * 1000;
const ageFile = (path: string, ageMs: number) =>
  fs.utimes(
    path,
    new Date(now.getTime() - ageMs),
    new Date(now.getTime() - ageMs),
  );
async function withSpool(
  run: (
    ctx: Awaited<ReturnType<typeof fixture>> & {
      spool: Awaited<ReturnType<typeof openSpool>>;
      retry: ReturnType<typeof openRetry>;
    },
  ) => Promise<void>,
) {
  const base = await fixture();
  try {
    const spool = await openSpool(base.root, base.deps);
    await run({ ...base, spool, retry: openRetry(base.root, base.deps) });
  } finally {
    await fs.rm(base.root, { recursive: true, force: true });
  }
}
const failedWrap = (key: string, reason = "invalid") =>
  JSON.stringify({ reason, item: JSON.stringify(item(key)) });

it("spool: pruneFailed removes failed items older than 30 days, vm included, idempotently", () =>
  withSpool(async ({ root, spool, retry, deps }) => {
    const [a, b, c, d, e] = [id(1), id(2), id(3), id(4), id(5)];
    await fs.mkdir(join(root, "failed/vm-m1"), { mode: 0o700 });
    const files = {
      a: join(root, "failed", `${a}.json`),
      b: join(root, "failed", `${b}.json`),
      c: join(root, "failed/vm-m1", `${c}.json`),
      d: join(root, "failed", `${d}.json`),
      e: join(root, "failed", `${e}.json`),
    };
    for (const [key, path] of Object.entries(files))
      await fs.writeFile(
        path,
        failedWrap(id({ a: 1, b: 2, c: 3, d: 4, e: 5 }[key] as number)),
      );
    await ageFile(files.a, 31 * DAY);
    await ageFile(files.b, 29 * DAY);
    await ageFile(files.c, 31 * DAY);
    await ageFile(files.d, 30 * DAY);
    await ageFile(files.e, 30 * DAY + 1000);
    for (const key of [a, b, c, d, e]) await retry.recordFailure(key, now);
    await spool.pruneFailed(now, held);
    const exists = async (path: string) =>
      fs.lstat(path).then(
        () => true,
        () => false,
      );
    deepStrictEqual(
      [
        await exists(files.a),
        await exists(files.b),
        await exists(files.c),
        await exists(files.d),
        await exists(files.e),
      ],
      [false, true, false, true, false],
    );
    await retry.prune(
      async () =>
        new Set(
          [
            ...(await fs.readdir(join(root, "pending"))),
            ...(await fs.readdir(join(root, "sending"))),
          ].map((n) => n.replace(/\..*$/, "")),
        ),
      held,
    );
    strictEqual(await retry.isDue(a, now), true);
    strictEqual(await retry.isDue(c, now), true);
    await spool.pruneFailed(now, held);
    strictEqual(await exists(files.b), true);
    void deps;
  }));

it("spool: listLocal reports place, title, reason and days until deletion", () =>
  withSpool(async ({ root, spool }) => {
    await spool.writePending(item(id(1)), { origin: "local" });
    await fs.writeFile(join(root, "pending", `${id(2)}.json`), "{");
    await fs.writeFile(
      join(root, "held", `${id(3)}.json`),
      JSON.stringify({ ...item(id(3)), schemaVersion: 2 }),
    );
    const claimed = join(root, "sending", `${id(4)}.0a.json`);
    await fs.writeFile(claimed, JSON.stringify(item(id(4))));
    await fs.writeFile(
      join(root, "failed", `${id(5)}.json`),
      failedWrap(id(5), "invalid"),
    );
    await ageFile(join(root, "failed", `${id(5)}.json`), 29 * DAY);
    await fs.writeFile(
      join(root, "failed", `${id(6)}.json`),
      failedWrap(id(6), "unsupported-version"),
    );
    await ageFile(join(root, "failed", `${id(6)}.json`), 29.5 * DAY);
    const list = await spool.listLocal(now);
    const by = (key: string) => list.find((entry) => entry.id === key);
    deepStrictEqual(by(id(1)), { id: id(1), place: "pending", title: "title" });
    deepStrictEqual(by(id(2)), { id: id(2), place: "pending", title: null });
    deepStrictEqual(by(id(3)), { id: id(3), place: "held", title: null });
    deepStrictEqual(by(id(4)), { id: id(4), place: "sending", title: "title" });
    deepStrictEqual(by(id(5)), {
      id: id(5),
      place: "failed",
      title: "title",
      reason: "invalid",
      daysUntilDeleted: 1,
    });
    strictEqual(by(id(6))?.daysUntilDeleted, 0);
    strictEqual(list.length, 6);
  }));

it("spool: countLocal counts pending+sending, failed including vm, and held", () =>
  withSpool(async ({ root, spool }) => {
    await spool.writePending(item(id(1)), { origin: "local" });
    await fs.writeFile(join(root, "sending", `${id(2)}.0a.json`), "{}");
    await fs.writeFile(join(root, "sending", "junk.json"), "{}");
    await fs.writeFile(join(root, "failed", `${id(3)}.json`), "{}");
    await fs.mkdir(join(root, "failed/vm-m1"), { mode: 0o700 });
    await fs.writeFile(join(root, "failed/vm-m1", `${id(4)}.json`), "{}");
    await fs.writeFile(join(root, "held", `${id(5)}.json`), "{}");
    deepStrictEqual(await spool.countLocal(), {
      unsent: 2,
      failed: 2,
      held: 1,
      failedVmUnsupported: 0,
    });
  }));

it("spool: truncateSent keeps the last 1000 lines and leaves 999 untouched", () =>
  withSpool(async ({ root, spool }) => {
    const path = join(root, "sent.jsonl");
    const line = (n: number) =>
      JSON.stringify({ v: 1, id: id(n), issue: n + 1, at: now.toISOString() });
    await fs.writeFile(
      path,
      Array.from({ length: 999 }, (_, n) => line(n)).join("\n") + "\n",
    );
    await ageFile(path, 5 * DAY);
    const before = (await fs.lstat(path)).mtimeMs;
    await spool.truncateSent(held);
    strictEqual((await fs.lstat(path)).mtimeMs, before);
    await fs.writeFile(
      path,
      Array.from({ length: 1005 }, (_, n) => line(n)).join("\n") + "\n",
    );
    await spool.truncateSent(held);
    const lines = (await fs.readFile(path, "utf8")).trim().split("\n");
    strictEqual(lines.length, 1000);
    strictEqual(lines[0], line(5));
    strictEqual(lines[999], line(1004));
    strictEqual((await fs.lstat(path)).mode & 0o777, 0o600);
  }));

it("spool: truncateSent without sent.jsonl is a no-op", () =>
  withSpool(async ({ spool }) => {
    await spool.truncateSent(held);
  }));

it("spool: findSent returns the last valid line for an id", () =>
  withSpool(async ({ root, spool }) => {
    strictEqual(await spool.findSent(id(1)), null);
    const line = (key: string, issue: number) =>
      JSON.stringify({ v: 1, id: key, issue, at: now.toISOString() });
    await fs.writeFile(
      join(root, "sent.jsonl"),
      [
        line(id(1), 3),
        "bad",
        '{"v":1,"id":"' + id(1) + '","issue":"x"}',
        line(id(2), 4),
        line(id(1), 9),
      ].join("\n") + "\n",
    );
    strictEqual(await spool.findSent(id(1)), 9);
    strictEqual(await spool.findSent(id(2)), 4);
    strictEqual(await spool.findSent(id(3)), null);
  }));

it("spool: cleanup functions require the flush.lock release function", () =>
  withSpool(async ({ spool, retry }) => {
    // @ts-expect-error 解放関数の引数を省くと型の誤りになる
    await spool.pruneFailed(now);
    // @ts-expect-error 同上
    await spool.truncateSent();
    // @ts-expect-error 同上
    await retry.prune(async () => new Set<string>());
  }));

// --- VM 由来の件（plan-5 T3）---
const vmId = (index = 0) => `vm-${index.toString(16).padStart(24, "0")}`;
const wrap = (reason: string, at = "2026-10-29T10:00:00Z") =>
  JSON.stringify({ reason, item: "{}", at });
async function withVmSpool(
  run: (ctx: {
    root: string;
    deps: SpoolDeps;
    spool: Awaited<ReturnType<typeof openSpool>>;
  }) => Promise<void>,
  mutate: (deps: SpoolDeps) => void = () => undefined,
) {
  const { root, deps } = await fixture();
  try {
    mutate(deps);
    const spool = await openSpool(root, deps);
    await run({ root, deps, spool });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}
const seedVm = async (
  root: string,
  machine: string,
  key: string,
  reason: string,
  ageDays = 0,
) => {
  const dir = join(root, "failed", `vm-${machine}`);
  await fs.mkdir(dir, { mode: 0o700, recursive: true });
  const path = join(dir, `${key}.json`);
  await fs.writeFile(path, wrap(reason));
  const mtime = new Date(now.getTime() - ageDays * 24 * 3600 * 1000);
  await fs.utimes(path, mtime, mtime);
  return path;
};

it("writeVmFailed creates failed/vm-<machine> with mode 700 and writes the wrapper", () =>
  withVmSpool(async ({ root, spool }) => {
    strictEqual(
      await spool.writeVmFailed("m", vmId(1), wrap("invalid"), "invalid"),
      "written",
    );
    const dir = join(root, "failed", "vm-m");
    strictEqual((await fs.lstat(dir)).mode & 0o777, 0o700);
    const file = join(dir, `${vmId(1)}.json`);
    strictEqual((await fs.lstat(file)).mode & 0o777, 0o600);
    strictEqual(await fs.readFile(file, "utf8"), wrap("invalid"));
  }));
it("writeVmFailed refuses an unsafe directory without writing", () =>
  withVmSpool(async ({ root, spool }) => {
    const loose = join(root, "failed", "vm-loose");
    await fs.mkdir(loose, { mode: 0o755 });
    await fs.chmod(loose, 0o755);
    await rejects(
      spool.writeVmFailed("loose", vmId(1), wrap("invalid"), "invalid"),
      /unsafe/,
    );
    deepStrictEqual(await fs.readdir(loose), []);
    const target = join(root, "elsewhere");
    await fs.mkdir(target, { mode: 0o700 });
    await fs.symlink(target, join(root, "failed", "vm-link"));
    await rejects(
      spool.writeVmFailed("link", vmId(1), wrap("invalid"), "invalid"),
      /unsafe/,
    );
    deepStrictEqual(await fs.readdir(target), []);
  }));
it("writeVmFailed returns exists for a name that is already there", () =>
  withVmSpool(async ({ spool }) => {
    await spool.writeVmFailed("m", vmId(1), wrap("invalid"), "invalid");
    strictEqual(
      await spool.writeVmFailed("m", vmId(1), wrap("invalid"), "invalid"),
      "exists",
    );
  }));
it("writeVmFailed caps invalid at 100 and unsupported-version at 50 per machine, separately", () =>
  withVmSpool(async ({ root, deps, spool }) => {
    const dir = join(root, "failed", "vm-m");
    await fs.mkdir(dir, { mode: 0o700 });
    for (let i = 0; i < 100; i++)
      await fs.writeFile(join(dir, `${vmId(i)}.json`), wrap("invalid"));
    strictEqual(
      await spool.writeVmFailed("m", vmId(500), wrap("invalid"), "invalid"),
      "full",
    );
    strictEqual(
      await spool.writeVmFailed(
        "m",
        vmId(501),
        wrap("unsupported-version"),
        "unsupported-version",
      ),
      "written",
    );
    strictEqual(
      await spool.writeVmFailed("other", vmId(500), wrap("invalid"), "invalid"),
      "written",
    );
    for (let i = 0; i < 49; i++)
      await fs.writeFile(
        join(dir, `${vmId(1000 + i)}.json`),
        wrap("unsupported-version"),
      );
    // 枠の数は spool ごとに最初の 1 回だけ数える。直接足した分は開き直した spool が数える。
    const reopened = await openSpool(root, deps);
    strictEqual(
      await reopened.writeVmFailed(
        "m",
        vmId(600),
        wrap("unsupported-version"),
        "unsupported-version",
      ),
      "full",
    );
  }));
it("writeVmFailed rejects a bad machine name and a local-form id", () =>
  withVmSpool(async ({ root, spool }) => {
    await rejects(
      spool.writeVmFailed("../x", vmId(1), wrap("invalid"), "invalid"),
      /invalid machine/,
    );
    await rejects(
      spool.writeVmFailed("m", id(), wrap("invalid"), "invalid"),
      /invalid id/,
    );
    deepStrictEqual(await fs.readdir(join(root, "failed")), []);
  }));
it("writeVmFailed recreates the directory once when the first write finds it gone", () => {
  let tripped = false;
  return withVmSpool(
    async ({ root, spool }) => {
      strictEqual(
        await spool.writeVmFailed("m", vmId(1), wrap("invalid"), "invalid"),
        "written",
      );
      ok(tripped);
      deepStrictEqual(await fs.readdir(join(root, "failed", "vm-m")), [
        `${vmId(1)}.json`,
      ]);
    },
    (deps) => {
      const real = deps.fs;
      deps.fs = {
        ...real,
        open: async (path, flags, mode) => {
          if (!tripped && String(path).includes("/failed/vm-m/")) {
            tripped = true;
            await fs.rm(join(String(path), ".."), {
              recursive: true,
              force: true,
            });
          }
          return real.open(path, flags, mode);
        },
      };
    },
  );
});

it("findVmFailed returns machine, path and text, and null for the top level or a symlinked directory", () =>
  withVmSpool(async ({ root, spool }) => {
    const path = await seedVm(root, "m", vmId(1), "invalid");
    deepStrictEqual(await spool.findVmFailed(vmId(1)), {
      machine: "m",
      path,
      text: wrap("invalid"),
    });
    await fs.writeFile(join(root, "failed", `${vmId(2)}.json`), wrap("x"));
    strictEqual(await spool.findVmFailed(vmId(2)), null);
    strictEqual(await spool.findVmFailed(vmId(3)), null);
    strictEqual(await spool.findVmFailed(id()), null);
    await fs.rename(join(root, "failed", "vm-m"), join(root, "real-m"));
    await fs.symlink(join(root, "real-m"), join(root, "failed", "vm-m"));
    strictEqual(await spool.findVmFailed(vmId(1)), null);
  }));

it("hasId except does not count the named file but counts every other place", () =>
  withVmSpool(async ({ root, spool }) => {
    const path = await seedVm(root, "m", vmId(1), "unsupported-version");
    strictEqual(await spool.hasId(vmId(1)), true);
    strictEqual(await spool.hasId(vmId(1), { except: path }), false);
    await fs.writeFile(join(root, "pending", `${vmId(1)}.json`), "{}");
    strictEqual(await spool.hasId(vmId(1), { except: path }), true);
    await fs.rm(join(root, "pending", `${vmId(1)}.json`));
    const other = await seedVm(root, "n", vmId(2), "invalid");
    strictEqual(await spool.hasId(vmId(1), { except: other }), true);
  }));

it("writePending throws a PendingFullError when the origin is full", () =>
  withVmSpool(async ({ root, spool }) => {
    for (let i = 0; i < 50; i++)
      await fs.writeFile(join(root, "pending", `${vmId(i)}.json`), "{}");
    const error = await spool
      .writePending(item(vmId(99)), { origin: "vm" })
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    ok(error instanceof PendingFullError);
    ok(error instanceof Error);
    strictEqual(error.message, "dotfiles-feedback: pending full");
  }));

it("pruneFailed keeps old unsupported-version VM items and prunes the rest after 30 days", () =>
  withVmSpool(async ({ root, spool }) => {
    const keep = await seedVm(root, "m", vmId(1), "unsupported-version", 31);
    const drop = await seedVm(root, "m", vmId(2), "invalid", 31);
    const top = join(root, "failed", `${id(1)}.json`);
    await fs.writeFile(top, wrap("unsupported-version"));
    const old = new Date(now.getTime() - 31 * 24 * 3600 * 1000);
    await fs.utimes(top, old, old);
    await spool.pruneFailed(now, async () => undefined);
    strictEqual(
      await fs.lstat(keep).then(
        () => true,
        () => false,
      ),
      true,
    );
    strictEqual(
      await fs.lstat(drop).then(
        () => true,
        () => false,
      ),
      false,
    );
    strictEqual(
      await fs.lstat(top).then(
        () => true,
        () => false,
      ),
      false,
    );
  }));
it("pruneFailed removes a vm directory it emptied, and only that", () =>
  withVmSpool(async ({ root, spool }) => {
    await seedVm(root, "gone", vmId(1), "invalid", 31);
    await seedVm(root, "stays", vmId(2), "unsupported-version", 31);
    await spool.pruneFailed(now, async () => undefined);
    deepStrictEqual((await fs.readdir(join(root, "failed"))).sort(), [
      "vm-stays",
    ]);
  }));

it("countLocal keeps failed as the whole count and reports failedVmUnsupported separately", () =>
  withVmSpool(async ({ root, spool }) => {
    await seedVm(root, "m", vmId(1), "unsupported-version");
    await seedVm(root, "m", vmId(2), "unsupported-version");
    await seedVm(root, "m", vmId(3), "invalid");
    let counts = await spool.countLocal();
    strictEqual(counts.failed, 3);
    strictEqual(counts.failedVmUnsupported, 2);
    await fs.writeFile(join(root, "pending", `${vmId(1)}.json`), "{}");
    counts = await spool.countLocal();
    strictEqual(counts.failed, 3);
    strictEqual(counts.failedVmUnsupported, 1);
  }));
it("countLocal counts 50 unsupported-version items", () =>
  withVmSpool(async ({ root, spool }) => {
    for (let i = 0; i < 50; i++)
      await seedVm(root, "m", vmId(i), "unsupported-version");
    const counts = await spool.countLocal();
    strictEqual(counts.failedVmUnsupported, 50);
  }));
it("drop removes a failed/vm-<machine> item", () =>
  withVmSpool(async ({ root, spool }) => {
    const path = await seedVm(root, "m", vmId(1), "invalid");
    await spool.drop(vmId(1));
    strictEqual(
      await fs.lstat(path).then(
        () => true,
        () => false,
      ),
      false,
    );
  }));

it("refresh keeps failedLocal as the whole failed count for unsupported-version VM items", () =>
  withVmSpool(async ({ root, deps }) => {
    for (let i = 0; i < 50; i++)
      await seedVm(root, "m", vmId(i), "unsupported-version");
    const result = await refresh({
      ...deps,
      root,
      home: "/h",
      repo: FEEDBACK_REPO,
      runGh: fakeGh().run,
      spawnFlush: async () => true,
      log: () => undefined,
    });
    strictEqual(result.kind, "done");
    const inbox = readInbox(join(root, "state", "inbox.json"), now);
    if (inbox.state === "missing" || inbox.state === "invalid")
      throw new Error(inbox.state);
    strictEqual(inbox.value.failedLocal, 50);
    deepStrictEqual(Object.keys(inbox.value).sort(), [
      "failedLocal",
      "fetchedAt",
      "heldLocal",
      "pendingLocal",
      "unprocessed",
      "v",
    ]);
  }));

it("a vm-<hex>.json file at the top of failed/ (a VM item that failed in flush) is an item, not a machine directory", () =>
  withVmSpool(async ({ root, deps, spool }) => {
    await fs.writeFile(join(root, "failed", `${vmId(7)}.json`), wrap("x"));
    const reopened = await openSpool(root, deps);
    strictEqual((await reopened.countLocal()).failed, 1);
    strictEqual(await spool.hasId(vmId(7)), true);
    await spool.drop(vmId(7));
    strictEqual((await reopened.countLocal()).failed, 0);
  }));

// ---- plan-5 T1: 宛先つきの保存 ----------------------------------------------
const stamp = (id: string, fill: string) => ({
  id,
  policyHash: fill.repeat(64),
});
const company = stamp("company", "1");
const personal = stamp("personal", "2");
const otherPolicy = stamp("company", "3");
const fromSource = (key = id(), repoKey = "github.com/berlysia/company") => {
  const value = item(key);
  return { ...value, source: { ...value.source, repoKey } };
};

async function withAreas(
  run: (
    ctx: Awaited<ReturnType<typeof fixture>> & {
      legacy: Awaited<ReturnType<typeof openSpool>>;
      area: (destination: {
        id: string;
        policyHash: string;
      }) => Promise<Awaited<ReturnType<typeof openSpool>>>;
    },
  ) => Promise<void>,
) {
  const base = await fixture();
  try {
    const legacy = await openSpool(base.root, base.deps);
    const area = async (destination: { id: string; policyHash: string }) => {
      const resolved = feedbackAreaRoot(base.root, {
        kind: "destination",
        destination,
      });
      if (!resolved.ok) throw new Error("area");
      return openSpool(resolved.root, base.deps, {
        kind: "destination",
        destination,
      });
    };
    await run({ ...base, legacy, area });
  } finally {
    await fs.rm(base.root, { recursive: true, force: true });
  }
}

it("spool: the same id and the same issue number stay apart per destination", () =>
  withAreas(async ({ root, legacy, area }) => {
    const companySpool = await area(company);
    const personalSpool = await area(personal);
    await companySpool.writePending(item(id(1)), {
      origin: "local",
      destination: company,
    });
    await personalSpool.writePending(item(id(1)), {
      origin: "local",
      destination: personal,
    });
    const stored = await companySpool.readStored(id(1), "pending");
    deepStrictEqual(stored.kind === "ok" ? stored.destination : null, company);
    deepStrictEqual(await companySpool.readLocal(id(1), "pending"), {
      kind: "ok",
      item: item(id(1)),
    });
    // 旧領域からは見えない（同じ id でも暗黙に共用しない）。
    strictEqual(await legacy.hasId(id(1)), false);

    const first = await companySpool.claim(id(1));
    const second = await personalSpool.claim(id(1));
    ok(first && second);
    await companySpool.markSent(first, 7, company);
    await personalSpool.markSent(second, 7, personal);
    deepStrictEqual(await companySpool.readSent(), [
      { id: id(1), issue: 7, at: now.toISOString(), destination: company },
    ]);
    deepStrictEqual(await personalSpool.readSent(), [
      { id: id(1), issue: 7, at: now.toISOString(), destination: personal },
    ]);
    strictEqual(await legacy.findSent(id(1)), null);
    void root;
  }));

it("spool: an older sent line without a destination stays readable in the legacy area", () =>
  withAreas(async ({ root, legacy, area }) => {
    await fs.writeFile(
      join(root, "sent.jsonl"),
      `${JSON.stringify({ v: 1, id: id(3), issue: 42, at: now.toISOString() })}\n`,
    );
    deepStrictEqual(await legacy.readSent(), [
      { id: id(3), issue: 42, at: now.toISOString(), destination: null },
    ]);
    strictEqual(await legacy.findSent(id(3)), 42);
    const companySpool = await area(company);
    strictEqual(await companySpool.findSent(id(3)), null);
  }));

it("spool: a destination write needs a matching area and a valid stamp", () =>
  withAreas(async ({ legacy, area }) => {
    const companySpool = await area(company);
    // 旧領域に封筒は書かない。宛先の無い item も宛先の領域には書かない。
    await rejects(
      legacy.writePending(item(id(1)), {
        origin: "local",
        destination: company,
      }),
      /destination on legacy area/,
    );
    await rejects(
      companySpool.writePending(item(id(1)), { origin: "local" }),
      /destination required/,
    );
    await rejects(
      companySpool.writePending(item(id(1)), {
        origin: "local",
        destination: personal,
      }),
      /destination mismatch/,
    );
    await rejects(
      companySpool.writePending(item(id(1)), {
        origin: "local",
        destination: { id: "company", policyHash: "x" },
      }),
      /invalid destination/,
    );
    // 形の違う宛先は spool を開く時点で止める。
    const resolved = feedbackAreaRoot(legacy.root, {
      kind: "destination",
      destination: { id: "company", policyHash: "x" },
    });
    ok(resolved.ok);
    await rejects(
      openSpool(
        resolved.root,
        { ...({} as SpoolDeps) },
        {
          kind: "destination",
          destination: { id: "company", policyHash: "x" },
        },
      ),
      /invalid destination/,
    );
  }));

it("spool: relocation keeps the old area on an id collision and only cleans its own move", () =>
  withAreas(async ({ root, legacy, area }) => {
    const companySpool = await area(company);
    const resolved = feedbackAreaRoot(root, {
      kind: "destination",
      destination: company,
    });
    ok(resolved.ok);
    const targetPending = join(resolved.root, "pending");
    const source = fromSource();
    await legacy.writePending(source, { origin: "local" });
    const before = await fs.readFile(
      join(root, "pending", `${source.id}.json`),
    );

    // dry-run は 1 バイトも変えない。
    deepStrictEqual(
      await relocatePending({
        from: legacy,
        to: companySpool,
        destination: company,
        id: source.id,
        apply: false,
      }),
      "planned",
    );
    deepStrictEqual(
      await fs.readFile(join(root, "pending", `${source.id}.json`)),
      before,
    );
    strictEqual(await companySpool.hasId(source.id), false);

    deepStrictEqual(
      await relocatePending({
        from: legacy,
        to: companySpool,
        destination: company,
        id: source.id,
        apply: true,
      }),
      "moved",
    );
    deepStrictEqual(await fs.readdir(targetPending), [`${source.id}.json`]);
    strictEqual(await legacy.hasId(source.id), false);
    // 再実行は no-op（二重にも欠落にもならない）。
    deepStrictEqual(
      await relocatePending({
        from: legacy,
        to: companySpool,
        destination: company,
        id: source.id,
        apply: true,
      }),
      "missing",
    );
    deepStrictEqual(await fs.readdir(targetPending), [`${source.id}.json`]);

    // 同じ id で別の中身が宛先にあれば、旧領域を消さない。
    const different = { ...source, title: "別の本文" };
    await legacy.writePending(different, { origin: "local" });
    deepStrictEqual(
      await relocatePending({
        from: legacy,
        to: companySpool,
        destination: company,
        id: source.id,
        apply: true,
      }),
      "conflict",
    );
    strictEqual(await legacy.hasId(source.id), true);
    const kept = JSON.parse(
      await fs.readFile(join(targetPending, `${source.id}.json`), "utf8"),
    );
    strictEqual(kept.item.title, source.title);

    // 同じ id・別 policy の封筒がある場合も衝突として扱う。
    await legacy.dropPending(source.id);
    await legacy.writePending(source, { origin: "local" });
    await companySpool.dropPending(source.id);
    await companySpool.writePending(source, {
      origin: "local",
      destination: otherPolicy,
    });
    deepStrictEqual(
      await relocatePending({
        from: legacy,
        to: companySpool,
        destination: company,
        id: source.id,
        apply: true,
      }),
      "conflict",
    );
    strictEqual(await legacy.hasId(source.id), true);
    strictEqual(await companySpool.countForeignPending(), 1);
    // 旧 policy の封筒は今の宛先として送り出さない。
    strictEqual(await companySpool.claim(source.id), null);
  }));

it("spool: an interrupted relocation is completed without duplicating or losing content", () =>
  withAreas(async ({ root, deps, area }) => {
    const companySpool = await area(company);
    const source = fromSource();
    // 宛先へ書けた直後に落ちた状態（旧領域にだけ pending が残っている）を作る。
    let failNextUnlink = true;
    const flakyDeps: SpoolDeps = {
      ...deps,
      fs: new Proxy(deps.fs, {
        get(target, property: string) {
          const original = Reflect.get(target, property) as unknown;
          if (property !== "unlink" || typeof original !== "function")
            return original;
          return async (path: unknown) => {
            // atomicWrite の一時ファイル（.tmp 付き）は対象外。移送元の 1 件だけを失敗させる。
            if (
              failNextUnlink &&
              String(path).includes("/pending/") &&
              String(path).endsWith(`${source.id}.json`)
            ) {
              failNextUnlink = false;
              throw Object.assign(new Error("EPERM"), { code: "EPERM" });
            }
            return (original as (p: unknown) => Promise<void>)(path);
          };
        },
      }) as SpoolDeps["fs"],
    };
    const flaky = await openSpool(root, flakyDeps);
    await flaky.writePending(source, { origin: "local" });
    await rejects(
      relocatePending({
        from: flaky,
        to: companySpool,
        destination: company,
        id: source.id,
        apply: true,
      }),
      /EPERM/,
    );
    // 宛先には 1 件だけ書けていて、旧領域もまだ残っている。
    strictEqual(await companySpool.hasId(source.id), true);
    strictEqual(await flaky.hasId(source.id), true);
    deepStrictEqual(
      await relocatePending({
        from: flaky,
        to: companySpool,
        destination: company,
        id: source.id,
        apply: true,
      }),
      "already-migrated",
    );
    strictEqual(await flaky.hasId(source.id), false);
    const resolved = feedbackAreaRoot(root, {
      kind: "destination",
      destination: company,
    });
    ok(resolved.ok);
    deepStrictEqual(await fs.readdir(join(resolved.root, "pending")), [
      `${source.id}.json`,
    ]);
    const stored = await companySpool.readStored(source.id, "pending");
    deepStrictEqual(stored.kind === "ok" ? stored.item : null, source);
  }));

it("spool: a source that cannot be resolved stays put, and holding never expires it", () =>
  withAreas(async ({ legacy, area, root }) => {
    const companySpool = await area(company);
    const unresolved = item(id(2));
    const malformed = {
      ...item(id(3)),
      source: { ...item(id(3)).source, repoKey: "not a repo" },
    };
    await legacy.writePending(unresolved, { origin: "local" });
    await legacy.writePending(malformed, { origin: "local" });
    for (const id of [unresolved.id, malformed.id])
      deepStrictEqual(
        await relocatePending({
          from: legacy,
          to: companySpool,
          destination: company,
          id,
          apply: true,
        }),
        "source-unknown",
      );
    strictEqual(await legacy.hasId(unresolved.id), true);
    strictEqual(await legacy.hasId(malformed.id), true);
    strictEqual(await companySpool.hasId(unresolved.id), false);

    for (const id of [unresolved.id, malformed.id]) {
      deepStrictEqual(await legacy.hold(id, "source-unknown"), "held");
      deepStrictEqual(await legacy.hold(id, "source-unknown"), "exists");
      await legacy.sortPending();
      strictEqual(await legacy.hasId(id), true);
    }
    strictEqual((await fs.readdir(join(root, "pending"))).length, 0);
    const listed = (await legacy.listLocal(now)).map((entry) => entry.reason);
    deepStrictEqual(listed, ["source-unknown", "source-unknown"]);
    // failed/ の 30 日掃除の対象にもしない。
    await legacy.pruneFailed(new Date(now.getTime() + 400 * DAY), held);
    strictEqual((await fs.readdir(join(root, "held"))).length, 2);
  }));

it("spool: a full held area leaves the pending file untouched", () =>
  withAreas(async ({ legacy, root }) => {
    for (let index = 0; index < 50; index++)
      await fs.writeFile(
        join(root, "held", `${id(index + 100)}.json`),
        JSON.stringify(item(id(index + 100))),
      );
    await legacy.writePending(item(id(1)), { origin: "local" });
    strictEqual(await legacy.hold(id(1), "policy-conflict"), "full");
    strictEqual(await legacy.hasId(id(1)), true);
    strictEqual((await fs.readdir(join(root, "held"))).length, 50);
    strictEqual((await fs.readdir(join(root, "failed"))).length, 0);
  }));

it("spool: a failed hold write keeps the original and converges on the next try", () =>
  withAreas(async ({ root, deps }) => {
    let failRename = true;
    const flakyDeps: SpoolDeps = {
      ...deps,
      fs: new Proxy(deps.fs, {
        get(target, property: string) {
          const original = Reflect.get(target, property) as unknown;
          if (property !== "rename" || typeof original !== "function")
            return original;
          return async (from: unknown, to: unknown) => {
            if (failRename && String(to).includes("/held/")) {
              failRename = false;
              throw Object.assign(new Error("EIO"), { code: "EIO" });
            }
            return (original as (a: unknown, b: unknown) => Promise<void>)(
              from,
              to,
            );
          };
        },
      }) as SpoolDeps["fs"],
    };
    const flaky = await openSpool(root, flakyDeps);
    await flaky.writePending(fromSource(id(1)), { origin: "local" });
    await rejects(flaky.hold(id(1), "policy-conflict"), /EIO/);
    strictEqual(await flaky.hasId(id(1)), true);
    strictEqual((await fs.readdir(join(root, "held"))).length, 0);
    strictEqual(await flaky.hold(id(1), "policy-conflict"), "held");
    strictEqual(await flaky.hasId(id(1)), true);
  }));

it("spool: an unknown envelope version goes to held and is not read as a v1 item", () =>
  withAreas(async ({ root, legacy }) => {
    const value = item(id(1));
    await fs.writeFile(
      join(root, "pending", `${value.id}.json`),
      JSON.stringify({
        envelopeVersion: 2,
        destination: company,
        item: value,
      }),
    );
    deepStrictEqual(await legacy.readStored(value.id, "pending"), {
      kind: "unreadable",
    });
    await legacy.sortPending();
    deepStrictEqual(await fs.readdir(join(root, "pending")), []);
    deepStrictEqual(await fs.readdir(join(root, "held")), [`${value.id}.json`]);
    await legacy.sortPending();
    deepStrictEqual(await fs.readdir(join(root, "held")), [`${value.id}.json`]);
    const kept = JSON.parse(
      await fs.readFile(join(root, "held", `${value.id}.json`), "utf8"),
    );
    strictEqual(kept.envelopeVersion, 2);
  }));

it("spool: a destination area is never created through an unsafe parent", () =>
  withAreas(async ({ root, deps, legacy }) => {
    const outside = await fs.mkdtemp(
      join(import.meta.dirname, ".feedback-outside-"),
    );
    await fs.chmod(outside, 0o700);
    const resolved = feedbackAreaRoot(root, {
      kind: "destination",
      destination: company,
    });
    ok(resolved.ok);
    const area = { kind: "destination" as const, destination: company };
    const waiting = fromSource(id(9));
    await legacy.writePending(waiting, { origin: "local" });
    try {
      // destinations/ が外側を指す symlink。
      await fs.symlink(outside, join(root, "destinations"));
      await rejects(openSpool(resolved.root, deps, area), /unsafe/);
      deepStrictEqual(await fs.readdir(outside), []);
      await fs.unlink(join(root, "destinations"));

      // 外側に company が既にあっても、symlink 越しには開かない。
      await fs.mkdir(join(outside, "company"), { mode: 0o700 });
      await fs.symlink(outside, join(root, "destinations"));
      await rejects(openSpool(resolved.root, deps, area), /unsafe/);
      deepStrictEqual(await fs.readdir(join(outside, "company")), []);
      await fs.unlink(join(root, "destinations"));

      // destinations/ がグループ書き込み可能なら開かない。
      await fs.mkdir(join(root, "destinations"), { mode: 0o700 });
      await fs.chmod(join(root, "destinations"), 0o755);
      await rejects(openSpool(resolved.root, deps, area), /unsafe/);
      await fs.rmdir(join(root, "destinations"));

      // destinations/ がディレクトリでない場合も開かない。
      await fs.writeFile(join(root, "destinations"), "");
      await rejects(openSpool(resolved.root, deps, area), /unsafe/);
      await fs.unlink(join(root, "destinations"));

      // どの失敗でも、内側にも外側にも領域を作らず、元の pending を失わない。
      deepStrictEqual(await fs.readdir(outside), ["company"]);
      deepStrictEqual(await fs.readdir(join(outside, "company")), []);
      await rejects(fs.lstat(resolved.root), /ENOENT/);
      strictEqual(await legacy.hasId(waiting.id), true);
      const still = await legacy.readStored(waiting.id, "pending");
      deepStrictEqual(still.kind === "ok" ? still.item : null, waiting);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  }));

it("spool: a destination area is created from an absent destinations directory", () =>
  withAreas(async ({ root, legacy, deps }) => {
    const resolved = feedbackAreaRoot(root, {
      kind: "destination",
      destination: company,
    });
    ok(resolved.ok);
    await rejects(fs.lstat(join(root, "destinations")), /ENOENT/);
    const spool = await openSpool(resolved.root, deps, {
      kind: "destination",
      destination: company,
    });
    strictEqual(
      (await fs.lstat(join(root, "destinations"))).mode & 0o777,
      0o700,
    );
    strictEqual((await fs.lstat(resolved.root)).mode & 0o777, 0o700);
    const source = fromSource(id(1));
    await spool.writePending(source, { origin: "local", destination: company });
    strictEqual(await spool.hasId(id(1)), true);
    // 組み込み個人の領域へは流さない。
    strictEqual(await legacy.hasId(id(1)), false);
    const stored = await spool.readStored(id(1), "pending");
    deepStrictEqual(stored.kind === "ok" ? stored.destination : null, company);
    deepStrictEqual(stored.kind === "ok" ? stored.item : null, source);
  }));
