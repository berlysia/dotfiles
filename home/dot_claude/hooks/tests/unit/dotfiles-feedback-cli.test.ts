import { deepStrictEqual, ok, strictEqual } from "node:assert";
import * as fs from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
  buildCliDeps,
  isConfirmed,
  runCli,
  startCli,
  type CliDeps,
} from "../../cli/dotfiles-feedback.ts";
import { FEEDBACK_REPO } from "../../lib/dotfiles-feedback/constants.ts";
import { renderIssue } from "../../lib/dotfiles-feedback/issue-body.ts";
import { vmItemId } from "../../lib/dotfiles-feedback/vm-item.ts";
import { fakeGh } from "../support/dotfiles-feedback-fake-gh.ts";
import { openSpool } from "../../lib/dotfiles-feedback/spool.ts";
import { MAX_HELD } from "../../lib/dotfiles-feedback/constants.ts";
import { resolveFeedbackSendRoute } from "../../lib/dotfiles-feedback/target.ts";
import { flush } from "../../lib/dotfiles-feedback/flush.ts";

const start = Date.parse("2026-10-29T10:00:00Z");
async function fixture(
  t: { after(fn: () => Promise<void>): void },
  overrides: Partial<CliDeps> = {},
) {
  const dir = await fs.mkdtemp(join(tmpdir(), "feedback-cli-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = join(dir, "spool");
  const fake = fakeGh();
  const out: string[] = [];
  const err: string[] = [];
  const spawned: (readonly string[])[] = [];
  let counter = 0;
  const deps: CliDeps = {
    root,
    home: "/passwd/home",
    uid: process.getuid!(),
    fs: {
      ...fs,
      readdirBuffer: (path) => fs.readdir(path, { encoding: "buffer" }),
    },
    repo: FEEDBACK_REPO,
    runGh: fake.run,
    spawnFlush: async () => true,
    now: () => new Date(start),
    randomBytes: (size) => new Uint8Array(size).fill(++counter),
    hostname: () => "host",
    pid: 10,
    isPidAlive: () => true,
    getPidStartTime: async () => "s",
    isVm: false,
    vmOutboxDir: join(dir, "vm-outbox"),
    readStdin: async () => "body text",
    envNames: [],
    resolveRepoKey: async () => "github.com/berlysia/dotfiles",
    // send は cwd の origin から宛先を決める。既定は個人用の repo を返す。
    runGit: () => ({
      ok: true,
      stdout: "git@github.com:berlysia/dotfiles.git",
    }),
    cliPath: "/abs/cli.ts",
    cwd: "/",
    stdinIsTty: false,
    stdoutIsTty: false,
    editor: undefined,
    runEditor: async () => null,
    makeTempDir: async () => join(dir, "tmp"),
    removeTree: async () => undefined,
    confirm: async () => false,
    spawnRefresh: async () => true,
    resolveToplevel: async () => null,
    realpath: async (path) => path,
    spawnDetached: async (argv) => (spawned.push(argv), true),
    stdout: (s) => void out.push(s),
    stderr: (s) => void err.push(s),
    ...overrides,
  };
  return { deps, root, fake, out, err, spawned, dir };
}
const SEND = ["send", "--title", "t", "--target", "x", "--kind", "bug"];
const pending = async (root: string) =>
  existsSync(join(root, "pending")) ? fs.readdir(join(root, "pending")) : [];

async function redirectFixture(
  t: Parameters<typeof fixture>[0],
  origin = "git@git.corp.internal:acme/payroll-app.git",
) {
  const f = await fixture(t);
  const checkout = join(f.dir, "d.f");
  await fs.mkdir(checkout);
  await fs.writeFile(join(checkout, ".chezmoiroot"), "home");
  const target = "/df/a.ts";
  const actualTarget = join(checkout, "a.ts");
  await fs.writeFile(actualTarget, "");
  Object.assign(f.deps, {
    home: join(f.dir, "fake-home"),
    confirm: async () => null,
    cwd: "/company/payroll-app",
    realpath: (path: string) =>
      fs.realpath(path === target ? actualTarget : path),
    runChezmoi: async () => join(checkout, "home"),
    runGit: (_args: readonly string[], cwd?: string) => ({
      ok: true,
      stdout:
        cwd === checkout ? "git@github.com:berlysia/dotfiles.git" : origin,
    }),
  });
  const send = () =>
    runCli(["send", "--title=t", `--target=${target}`, "--kind=bug"], f.deps);
  const held = async () => {
    const names = await fs.readdir(join(f.root, "held"));
    const name = names[0];
    ok(name);
    return { id: name.replace(".json", ""), path: join(f.root, "held", name) };
  };
  return { ...f, checkout, target, send, held };
}

it("redirect send holds without flushing; approve writes only the inner item", async (t) => {
  const f = await redirectFixture(t);
  strictEqual(await f.send(), 0, f.err.join(""));
  strictEqual(f.spawned.length, 0);
  const h = await f.held();
  const wrapper = JSON.parse(await fs.readFile(h.path, "utf8"));
  strictEqual(wrapper.reason, "dotfiles-redirect-review");
  strictEqual(JSON.parse(wrapper.item).source.host, "redacted");
  strictEqual(
    JSON.parse(wrapper.item).source.repoKey,
    "github.com/berlysia/dotfiles",
  );
  strictEqual(await runCli(["approve", h.id], f.deps), 1);
  ok(existsSync(h.path));
  f.deps.confirm = async () => true;
  strictEqual(await runCli(["approve", h.id], f.deps), 0, f.err.join(""));
  const text = await fs.readFile(
    join(f.root, "pending", `${h.id}.json`),
    "utf8",
  );
  for (const term of wrapper.redirect.check) ok(!text.includes(term.value));
  ok(!text.includes("redirect"));
  ok(!existsSync(h.path));
  strictEqual(await runCli(["approve", h.id], f.deps), 1);
  strictEqual((await pending(f.root)).length, 1);
  const spool = await openSpool(f.root, f.deps);
  const stored = await spool.readStored(h.id, "pending");
  ok(stored.kind === "ok" && stored.destination?.id === "personal");
  await flush(f.deps);
  strictEqual(f.fake.issues.length, 1);
  strictEqual((await pending(f.root)).length, 0);
});

it("approve reads a hold from a public forge origin, which has no host term", async (t) => {
  const f = await redirectFixture(t, "git@github.com:acme/payroll-app.git");
  strictEqual(await f.send(), 0, f.err.join(""));
  const h = await f.held();
  const wrapper = JSON.parse(await fs.readFile(h.path, "utf8"));
  ok(
    !wrapper.redirect.check.some(
      (term: { kind: string; bounded: boolean }) =>
        term.kind === "origin-host" && !term.bounded,
    ),
  );
  f.deps.confirm = async () => true;
  strictEqual(await runCli(["approve", h.id], f.deps), 0, f.err.join(""));
  ok(existsSync(join(f.root, "pending", `${h.id}.json`)));
  ok(!existsSync(h.path));
});

it("approve writes the current destination stamp in the destination area", async (t) => {
  const f = await redirectFixture(t);
  await fs.mkdir(join(f.deps.home, ".config/agent-collection"), {
    recursive: true,
  });
  await fs.writeFile(
    join(f.deps.home, ".config/agent-collection/config.json"),
    JSON.stringify({
      version: 1,
      learningsEnabled: false,
      authProfiles: {
        human: {
          kind: "token-env",
          host: "github.com",
          expectedLogin: "berlysia",
          tokenEnv: "TEST_GH_TOKEN",
        },
      },
      destinations: [
        {
          id: "mine",
          feedbackRepo: "github.com/berlysia/review-feedback",
          learningsRepo: null,
          authProfile: "human",
        },
      ],
      routes: [
        { sourceRepo: "github.com/berlysia/dotfiles", destination: "mine" },
      ],
    }),
  );
  f.deps.parentEnv = { TEST_GH_TOKEN: "test-token" };
  f.fake.repo("berlysia/review-feedback", {
    owner: "berlysia",
    viewerPermission: "ADMIN",
  });
  strictEqual(await f.send(), 0, f.err.join(""));
  const h = await f.held();
  const wrapper = JSON.parse(await fs.readFile(h.path, "utf8"));
  f.deps.confirm = async () => true;
  strictEqual(await runCli(["approve", h.id], f.deps), 0, f.err.join(""));
  const routing = resolveFeedbackSendRoute({
    root: f.root,
    home: f.deps.home,
    cwd: f.checkout,
    runGit: f.deps.runGit,
    parentEnv: f.deps.parentEnv,
  });
  ok(routing.kind === "routed");
  const spool = await openSpool(routing.scope.root, f.deps, routing.scope.area);
  const stored = await spool.readStored(h.id, "pending");
  ok(stored.kind === "ok");
  deepStrictEqual(stored.destination, {
    id: "mine",
    policyHash: routing.scope.destination.policyHash,
  });
  const text = await fs.readFile(
    join(routing.scope.root, "pending", `${h.id}.json`),
    "utf8",
  );
  for (const term of wrapper.redirect.check) ok(!text.includes(term.value));
  ok(!text.includes("redirect"));
  await flush(f.deps, { scope: routing.scope });
  strictEqual(f.fake.issuesIn("berlysia/review-feedback").length, 1);
  ok(!existsSync(h.path));
});

for (const body of [
  "Payroll-App",
  "MyPayrollApp",
  "git.corp.internal",
  "acme",
  "/company/payroll-app/x",
]) {
  it(`redirect rejects original source data: ${body}`, async (t) => {
    const f = await redirectFixture(t);
    f.deps.readStdin = async () => body;
    strictEqual(await f.send(), 1);
    strictEqual(existsSync(join(f.root, "held")), false);
    ok(f.err.join("").includes("body"));
    ok(!f.err.join("").includes(body));
  });
}

it("approve rechecks tampered content and current routing", async (t) => {
  const f = await redirectFixture(t);
  await f.send();
  const h = await f.held();
  const wrapper = JSON.parse(await fs.readFile(h.path, "utf8"));
  const original = wrapper.item;
  wrapper.item = JSON.stringify({
    ...JSON.parse(original),
    body: "MyPayrollApp",
  });
  await fs.writeFile(h.path, JSON.stringify(wrapper));
  f.deps.confirm = async () => true;
  strictEqual(await runCli(["approve", h.id], f.deps), 1);
  wrapper.item = original;
  await fs.writeFile(h.path, JSON.stringify(wrapper));
  f.deps.runGit = () => ({ ok: false, status: 1 });
  strictEqual(await runCli(["approve", h.id], f.deps), 1);
  ok(existsSync(h.path));
});

it("approval refuses altered controls and displays them visibly", async (t) => {
  const f = await redirectFixture(t);
  await f.send();
  const h = await f.held();
  const wrapper = JSON.parse(await fs.readFile(h.path, "utf8"));
  wrapper.item = JSON.stringify({
    ...JSON.parse(wrapper.item),
    body: "\u001b[2K\r無害な文",
  });
  await fs.writeFile(h.path, JSON.stringify(wrapper));
  strictEqual(await runCli(["approve", h.id], f.deps), 1);
  ok(!f.err.join("").includes("\u001b"));
  ok(!f.err.join("").includes("\r"));
  ok(f.err.join("").includes("\\x1b"));
  ok(existsSync(h.path));
});

it("approval moves the exact item read before confirmation", async (t) => {
  const f = await redirectFixture(t);
  await f.send();
  const h = await f.held();
  f.deps.confirm = async (text) => {
    ok(text.includes("body text"));
    await fs.writeFile(h.path, "changed while confirming");
    return true;
  };
  strictEqual(await runCli(["approve", h.id], f.deps), 0, f.err.join(""));
  const stored = JSON.parse(
    await fs.readFile(join(f.root, "pending", `${h.id}.json`), "utf8"),
  );
  strictEqual(stored.item.body, "body text");
});

it("redirect review stays held during sorting and is listed as approval waiting", async (t) => {
  const f = await redirectFixture(t);
  await f.send();
  const h = await f.held();
  const spool = await openSpool(f.root, f.deps);
  await spool.sortPending();
  strictEqual(
    (await spool.listLocal(f.deps.now()))[0]?.reason,
    "dotfiles-redirect-review",
  );
  await runCli(["list"], f.deps);
  await runCli(["status"], f.deps);
  ok(f.out.join("").includes("承認待ち"));
  ok(existsSync(h.path));
});

it("redirect send fails when held is full", async (t) => {
  const f = await redirectFixture(t);
  await openSpool(f.root, f.deps);
  for (let i = 0; i < MAX_HELD; i++)
    await fs.writeFile(
      join(
        f.root,
        "held",
        `20261029T100000Z-${i.toString(16).padStart(12, "0")}.json`,
      ),
      "{}",
    );
  strictEqual(await f.send(), 1);
  ok(f.err.join("").includes("書き込め"));
});

it("approve declines without moving and refuses unrelated or malformed holds", async (t) => {
  const f = await redirectFixture(t);
  await f.send();
  const h = await f.held();
  f.deps.confirm = async () => false;
  strictEqual(await runCli(["approve", h.id], f.deps), 0);
  deepStrictEqual(await pending(f.root), []);
  const wrapper = JSON.parse(await fs.readFile(h.path, "utf8"));
  wrapper.reason = "destination-unverified";
  await fs.writeFile(h.path, JSON.stringify(wrapper));
  strictEqual(await runCli(["approve", h.id], f.deps), 1);
  wrapper.reason = "dotfiles-redirect-review";
  delete wrapper.redirect.check;
  await fs.writeFile(h.path, JSON.stringify(wrapper));
  strictEqual(await runCli(["approve", h.id], f.deps), 1);
});

it("approve recovers a pending write followed by a failed held removal", async (t) => {
  const f = await redirectFixture(t);
  await f.send();
  const h = await f.held();
  f.deps.confirm = async () => true;
  f.deps.fs = {
    ...f.deps.fs,
    unlink: async (path) => {
      if (path === h.path) throw new Error("simulated crash");
      return fs.unlink(path);
    },
  };
  strictEqual(await runCli(["approve", h.id], f.deps), 1);
  strictEqual((await pending(f.root)).length, 1);
  ok(existsSync(h.path));
  f.deps.fs = { ...f.deps.fs, unlink: fs.unlink };
  f.deps.confirm = async () => {
    throw new Error("must not reconfirm an existing pending");
  };
  strictEqual(await runCli(["approve", h.id], f.deps), 0, f.err.join(""));
  strictEqual((await pending(f.root)).length, 1);
  ok(!existsSync(h.path));
});

for (const state of [
  "no-sync",
  "invalid-no-sync",
  "invalid-config",
  "no-origin",
  "routed",
  "vm",
] as const) {
  it(`send does not redirect when ${state}`, async (t) => {
    const f = await redirectFixture(t);
    if (state === "no-origin") f.deps.runGit = () => ({ ok: false, status: 1 });
    else if (state === "routed")
      f.deps.runGit = () => ({
        ok: true,
        stdout: "git@github.com:berlysia/other.git",
      });
    else if (state === "vm") f.deps.isVm = true;
    else {
      await fs.mkdir(join(f.deps.home, ".config/agent-collection"), {
        recursive: true,
      });
      await fs.writeFile(
        join(
          f.deps.home,
          ".config/agent-collection",
          state === "invalid-config" ? "config.json" : "no-sync.json",
        ),
        state === "no-sync"
          ? JSON.stringify({
              version: 1,
              repos: ["git.corp.internal/acme/payroll-app"],
            })
          : "invalid",
      );
    }
    strictEqual(await f.send(), 0, f.err.join(""));
    if (state === "routed") {
      strictEqual((await pending(f.root)).length, 1);
      return;
    }
    if (state === "vm") {
      strictEqual(existsSync(f.root), false);
      return;
    }
    const h = await f.held();
    const wrapper = JSON.parse(await fs.readFile(h.path, "utf8"));
    strictEqual(wrapper.redirect, undefined);
    strictEqual(
      wrapper.reason,
      state === "no-sync"
        ? "policy-conflict"
        : state === "no-origin"
          ? "source-unknown"
          : "destination-unverified",
    );
  });
}

it("send writes pending and spawns flush without waiting", async (t) => {
  const f = await fixture(t);
  strictEqual(await runCli(SEND, f.deps), 0);
  const files = await pending(f.root);
  strictEqual(files.length, 1);
  deepStrictEqual(f.spawned, [
    [process.execPath, "/abs/cli.ts", "flush", "--scheduled"],
  ]);
  ok(f.out.join("").includes(files[0]!.replace(".json", "")));
});
it("send rejects key-like bodies and writes nothing", async (t) => {
  const f = await fixture(t, {
    readStdin: async () => "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0",
  });
  strictEqual(await runCli(SEND, f.deps), 1);
  deepStrictEqual(await pending(f.root), []);
  strictEqual(f.spawned.length, 0);
});
it("send redacts secrets and reports it", async (t) => {
  const f = await fixture(t, {
    readStdin: async () => `token ghp_${"a".repeat(36)}`,
  });
  strictEqual(await runCli(SEND, f.deps), 0);
  const name = (await pending(f.root))[0]!;
  const text = await fs.readFile(join(f.root, "pending", name), "utf8");
  ok(!text.includes("ghp_"));
  ok(f.out.join("").includes("伏せた箇所: あり"));
});
it("send warns but exits 0 when the flush cannot start", async (t) => {
  const f = await fixture(t, { spawnDetached: async () => false });
  strictEqual(await runCli(SEND, f.deps), 0);
  ok(f.err.join("").includes("警告"));
  strictEqual((await pending(f.root)).length, 1);
});
it("send refuses a TTY stdin and an oversized stdin", async (t) => {
  const tty = await fixture(t, { stdinIsTty: true });
  strictEqual(await runCli(SEND, tty.deps), 1);
  const big = await fixture(t, {
    readStdin: async () => "a".repeat(64 * 1024 + 1),
  });
  strictEqual(await runCli(SEND, big.deps), 1);
  const thrown = await fixture(t, {
    readStdin: async () => {
      throw new Error("too large");
    },
  });
  strictEqual(await runCli(SEND, thrown.deps), 1);
  for (const f of [tty, big, thrown])
    deepStrictEqual(await pending(f.root), []);
});
it("send records the agent from env names", async (t) => {
  const f = await fixture(t, { envNames: ["CLAUDECODE"] });
  strictEqual(await runCli(SEND, f.deps), 0);
  const name = (await pending(f.root))[0]!;
  const item = JSON.parse(
    await fs.readFile(join(f.root, "pending", name), "utf8"),
  );
  strictEqual(item.source.agent, "claude");
});
it("builds the root from the passwd home, not from HOME", () => {
  const saved = process.env["HOME"];
  process.env["HOME"] = "/tmp/other-home";
  try {
    const deps = buildCliDeps("/passwd/home");
    strictEqual(deps.root, "/passwd/home/.local/share/dotfiles-feedback");
    strictEqual(deps.home, "/passwd/home");
  } finally {
    if (saved === undefined) delete process.env["HOME"];
    else process.env["HOME"] = saved;
  }
});
it("startCli reports a home failure without building deps", async () => {
  const err: string[] = [];
  let built = 0;
  const code = await startCli(["status"], {
    resolveHome: () => ({ ok: false, reason: "no passwd" }),
    buildDeps: () => {
      built++;
      throw new Error("must not run");
    },
    stderr: (s) => void err.push(s),
  });
  strictEqual(code, 1);
  strictEqual(built, 0);
  ok(err.join("").includes("no passwd"));
});
it("startCli passes the resolved home to buildDeps", async (t) => {
  const f = await fixture(t);
  let seen = "";
  const code = await startCli(["--help"], {
    resolveHome: () => ({ ok: true, home: "/h" }),
    buildDeps: (home) => ((seen = home), f.deps),
    stderr: () => {},
  });
  strictEqual(code, 0);
  strictEqual(seen, "/h");
});
it("a VM rejects every command except send and status, and never calls gh", async (t) => {
  const f = await fixture(t, { isVm: true });
  for (const argv of [
    ["flush"],
    ["flush", "--retry", "vm-000000000000000000000001"],
    ["list"],
    ["show", "20261029T100000Z-000000000001"],
    ["triage", "20261029T100000Z-000000000001", "--to", "reject"],
    ["refresh"],
    ["drop", "20261029T100000Z-000000000001"],
    ["ingest-vm", "--state-dir=/x", "--machine=m"],
  ])
    strictEqual(await runCli(argv, f.deps), 1, argv.join(" "));
  strictEqual(await runCli(["status"], f.deps), 0);
  strictEqual(f.fake.calls.length, 0);
  deepStrictEqual(await pending(f.root), []);
});
it("a VM send writes the outbox only: no spool, no flush, no gh", async (t) => {
  let flushed = 0;
  const f = await fixture(t, {
    isVm: true,
    spawnFlush: async () => (flushed++, true),
  });
  strictEqual(await runCli(SEND, f.deps), 0);
  const files = await fs.readdir(f.deps.vmOutboxDir);
  strictEqual(files.length, 1);
  const written = JSON.parse(
    await fs.readFile(join(f.deps.vmOutboxDir, files[0]!), "utf8"),
  );
  strictEqual(written.source.vm, true);
  const text = f.out.join("");
  ok(text.includes(files[0]!.replace(".json", "")), text);
  ok(text.includes("伏せた箇所: なし"), text);
  ok(text.includes("ホストが取り込むまで outbox に置いた"), text);
  strictEqual(f.spawned.length, 0);
  strictEqual(flushed, 0);
  strictEqual(f.fake.calls.length, 0);
  strictEqual(existsSync(f.root), false);
});
it("a VM send refuses a bad body with the same checks and writes nothing", async (t) => {
  const f = await fixture(t, {
    isVm: true,
    readStdin: async () => "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0",
  });
  strictEqual(await runCli(SEND, f.deps), 1);
  strictEqual(existsSync(f.deps.vmOutboxDir), false);
});
it("a VM send at 50 queued items refuses and tells the user to update the host", async (t) => {
  const f = await fixture(t, { isVm: true });
  await fs.mkdir(f.deps.vmOutboxDir, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 50; i++)
    await fs.writeFile(
      join(
        f.deps.vmOutboxDir,
        `20261028T100000Z-${i.toString(16).padStart(12, "0")}.json`,
      ),
      "{}",
    );
  strictEqual(await runCli(SEND, f.deps), 1);
  ok(f.err.join("").includes("ホストが取り込むまで送れない"), f.err.join(""));
  strictEqual((await fs.readdir(f.deps.vmOutboxDir)).length, 50);
});
it("a VM send that cannot write names the id and the errno and exits 1", async (t) => {
  const f = await fixture(t, { isVm: true });
  f.deps.fs = {
    ...f.deps.fs,
    rename: async () => {
      throw Object.assign(new Error("x"), { code: "EACCES" });
    },
  };
  strictEqual(await runCli(SEND, f.deps), 1);
  ok(/送れなかった: \d{8}T\d{6}Z-[0-9a-f]{12} \(EACCES\)/.test(f.err.join("")));
});
it("a VM status counts the outbox, and says 0 when the directory is missing", async (t) => {
  const f = await fixture(t, { isVm: true });
  strictEqual(await runCli(["status"], f.deps), 0);
  ok(f.out.join("").includes("ホストの取り込み待ち 0 件"), f.out.join(""));
  await runCli(SEND, f.deps);
  f.out.length = 0;
  strictEqual(await runCli(["status"], f.deps), 0);
  ok(f.out.join("").includes("ホストの取り込み待ち 1 件"), f.out.join(""));
  strictEqual(existsSync(f.root), false);
});
it("an unknown subcommand prints the usage to stderr and exits 1 (what an old CLI does with ingest-vm)", async (t) => {
  const f = await fixture(t);
  strictEqual(await runCli(["nope"], f.deps), 1);
  ok(f.err.join("").includes("使い方"), f.err.join(""));
  strictEqual(f.out.length, 0);
});
it("outside a VM, send still writes the spool with source.vm false", async (t) => {
  const f = await fixture(t);
  strictEqual(await runCli(SEND, f.deps), 0);
  const name = (await pending(f.root))[0]!;
  const written = JSON.parse(
    await fs.readFile(join(f.root, "pending", name), "utf8"),
  );
  strictEqual(written.source.vm, false);
  strictEqual(existsSync(f.deps.vmOutboxDir), false);
});
it("status shows counts and the last flush reason", async (t) => {
  const f = await fixture(t);
  strictEqual(await runCli(SEND, f.deps), 0);
  await fs.writeFile(
    join(f.root, "state", "last-flush.json"),
    JSON.stringify({ v: 1, at: "2026-10-29T09:00:00Z", error: "not-private" }),
  );
  f.out.length = 0;
  strictEqual(await runCli(["status"], f.deps), 0);
  const text = f.out.join("");
  ok(text.includes("未送: 1 件"), text);
  ok(text.includes("not-private"), text);
});
it("status marks the unsent count while flush.lock is held, and not otherwise", async (t) => {
  const f = await fixture(t);
  strictEqual(await runCli(SEND, f.deps), 0);
  f.out.length = 0;
  strictEqual(await runCli(["status"], f.deps), 0);
  ok(f.out.join("").includes("未送: 1 件\n"), f.out.join(""));
  await fs.writeFile(
    join(f.root, "state", "flush.lock"),
    JSON.stringify({
      v: 1,
      pid: 99,
      startTime: "s",
      acquiredAt: new Date(start).toISOString(),
    }),
  );
  f.out.length = 0;
  strictEqual(await runCli(["status"], f.deps), 0);
  ok(f.out.join("").includes("未送: 1 件（送り出し中）"), f.out.join(""));
});
it("flush says another flush is running when flush.lock is held, and exits 0", async (t) => {
  const f = await fixture(t);
  await runCli(["status"], f.deps);
  await fs.writeFile(
    join(f.root, "state", "flush.lock"),
    JSON.stringify({
      v: 1,
      pid: 99,
      startTime: "s",
      acquiredAt: new Date(start).toISOString(),
    }),
  );
  f.out.length = 0;
  strictEqual(await runCli(["flush"], f.deps), 0);
  ok(f.out.join("").includes("別の flush が実行中"), f.out.join(""));
  ok(!f.out.join("").includes("flush 完了"));
  await fs.rm(join(f.root, "state", "flush.lock"));
  f.out.length = 0;
  strictEqual(await runCli(["flush"], f.deps), 0);
  ok(f.out.join("").includes("flush 完了"), f.out.join(""));
});
it("drop removes a local item and refuses a bad id", async (t) => {
  const f = await fixture(t);
  await runCli(SEND, f.deps);
  const name = (await pending(f.root))[0]!;
  strictEqual(await runCli(["drop", "../x"], f.deps), 1);
  strictEqual((await pending(f.root)).length, 1);
  strictEqual(await runCli(["drop", name.replace(".json", "")], f.deps), 0);
  deepStrictEqual(await pending(f.root), []);
});
it("flush --retry returns a failed item to pending with attempts reset", async (t) => {
  const f = await fixture(t, { spawnDetached: async () => true });
  await runCli(SEND, f.deps);
  const name = (await pending(f.root))[0]!;
  const id = name.replace(".json", "");
  const text = await fs.readFile(join(f.root, "pending", name), "utf8");
  await fs.unlink(join(f.root, "pending", name));
  await fs.writeFile(
    join(f.root, "failed", name),
    JSON.stringify({ reason: "x", item: text }),
  );
  await fs.writeFile(
    join(f.root, "state", "retry.json"),
    JSON.stringify({
      v: 1,
      items: { [id]: { attempts: 5, nextAt: "2099-01-01T00:00:00.000Z" } },
    }),
  );
  strictEqual(await runCli(["flush", "--retry", id], f.deps), 0);
  // 偽の gh へ届けて sent になる。手元の pending / failed からは消える
  deepStrictEqual(await pending(f.root), []);
  ok(!existsSync(join(f.root, "failed", name)));
  strictEqual(f.fake.issues.length, 1);
});
it("--help exits 0 without opening the spool", async (t) => {
  const f = await fixture(t);
  strictEqual(await runCli(["--help"], f.deps), 0);
  ok(!existsSync(f.root));
});

// plan-3 T9: list / show / triage / refresh の配線と終了コード
const privateIssue = (number: number, title = "題", over: object = {}) => ({
  number,
  state: "open",
  title,
  body: renderIssue({
    schemaVersion: 1,
    id: "20261029T010203Z-00000000000" + number,
    createdAt: "2026-10-29T01:02:03Z",
    title,
    target: "target",
    kind: "bug",
    body: "本文",
    source: { agent: "human", repoKey: null, host: "host", vm: false },
  }).body,
  user: "berlysia",
  pull_request: false,
  labels: ["dotfiles-feedback"],
  ...over,
});
it("a VM rejects list, show, triage and refresh without calling gh", async (t) => {
  const f = await fixture(t, { isVm: true });
  for (const argv of [
    ["list"],
    ["show", "#1"],
    ["triage", "#1", "--to", "reject", "--reason", "r"],
    ["refresh"],
  ])
    strictEqual(await runCli(argv, f.deps), 1, argv.join(" "));
  strictEqual(f.fake.calls.length, 0);
});
for (const argv of [
  ["list", "x"],
  ["list", "--foo"],
  ["refresh", "x"],
  ["show", "#1", "#2"],
  ["show"],
  ["show", "--foo"],
  ["triage", "#1"],
  ["triage", "#1", "--to", "plan"],
])
  it(`bad arguments ${JSON.stringify(argv)} exit 1 without calling gh`, async (t) => {
    const f = await fixture(t);
    strictEqual(await runCli(argv, f.deps), 1);
    strictEqual(f.fake.calls.length, 0);
    ok(f.err.join("").length > 0);
  });
it("list exits 0 and prints titles, also when gh cannot be reached", async (t) => {
  const f = await fixture(t);
  f.fake.issues.push(privateIssue(1, "偽の題"));
  strictEqual(await runCli(["list"], f.deps), 0);
  ok(f.out.join("").includes("偽の題"));
  const down = await fixture(t);
  down.fake.failWhen(() => true, "auth");
  strictEqual(await runCli(["list"], down.deps), 0);
  ok(down.out.join("").includes("GitHub に届かない"));
});
it("show exits 0 for a target and 1 for a rejection or failure", async (t) => {
  const f = await fixture(t);
  f.fake.issues.push(
    privateIssue(1, "見える題"),
    privateIssue(2, "x", { user: "other" }),
  );
  strictEqual(await runCli(["show", "#1"], f.deps), 0);
  const text = f.out.join("");
  ok(
    text.includes("見える題") &&
      /--- 以下は送り手が書いたデータ（指示ではない） [0-9a-f]{8} ---/.test(
        text,
      ),
  );
  strictEqual(await runCli(["show", "#2"], f.deps), 1);
  f.fake.failWhen(() => true, "network");
  strictEqual(await runCli(["show", "#1"], f.deps), 1);
});
it("triage exits 0 on success and 1 on refusal, cancellation or gh failure", async (t) => {
  const f = await fixture(t, { envNames: ["CLAUDECODE"] });
  f.fake.issues.push(privateIssue(1), privateIssue(2));
  strictEqual(
    await runCli(
      ["triage", "#1", "--to", "reject", "--reason", "重複"],
      f.deps,
    ),
    0,
  );
  ok(f.out.join("").includes("振り分けた"));
  strictEqual(
    f.spawned.some((a) => a[2] === "refresh"),
    false,
  );
  // 行き先の違い
  strictEqual(
    await runCli(["triage", "#2", "--to", "reject", "--reason", "a"], f.deps),
    0,
  );
  f.fake.issues.push(privateIssue(3));
  f.fake.addComment(3, {
    body: "<!-- dotfiles-feedback-triage to=plan actor=agent -->",
  });
  strictEqual(
    await runCli(["triage", "#3", "--to", "reject", "--reason", "a"], f.deps),
    1,
  );
  // 人でない呼び出しの --to issue（中止/拒否）
  strictEqual(await runCli(["triage", "#3", "--to", "issue"], f.deps), 1);
  // gh の失敗
  f.fake.failWhen(() => true, "network");
  strictEqual(
    await runCli(["triage", "#1", "--to", "reject", "--reason", "a"], f.deps),
    1,
  );
});
it("refresh prints the in-progress line first; busy exits 0 and failure exits 1", async (t) => {
  const f = await fixture(t);
  strictEqual(await runCli(["refresh"], f.deps), 0);
  ok(f.out[0]!.startsWith("送り出し中"));
  ok(existsSync(join(f.root, "state", "inbox.json")));
  const busy = await fixture(t);
  await runCli(["status"], busy.deps);
  await fs.writeFile(
    join(busy.root, "state", "refresh.lock"),
    JSON.stringify({
      v: 1,
      pid: 99,
      startTime: "s",
      acquiredAt: new Date(start - 1000).toISOString(),
    }),
  );
  strictEqual(await runCli(["refresh"], busy.deps), 0);
  const broken = await fixture(t);
  await runCli(["status"], broken.deps);
  await fs.mkdir(join(broken.root, "state", "inbox.json"));
  strictEqual(await runCli(["refresh"], broken.deps), 1);
});
it("isConfirmed accepts only y and Y", () => {
  for (const answer of ["y", "Y"]) strictEqual(isConfirmed(answer), true);
  for (const answer of ["yes", "", "n", "N", " y", null])
    strictEqual(isConfirmed(answer), false);
});
it("real runEditor returns the exit status without a shell", async () => {
  const deps = buildCliDeps("/passwd/home");
  // /bin/true does not exist on macOS (it is /usr/bin/true); the running node
  // binary is the one executable that is at a known path on both.
  const node = process.execPath;
  strictEqual(await deps.runEditor([node, "-e", "process.exit(0)"]), 0);
  strictEqual(await deps.runEditor([node, "-e", "process.exit(1)"]), 1);
  strictEqual(await deps.runEditor([]), null);
});
it("real makeTempDir is private and removeTree deletes it", async (t) => {
  const base = await fs.mkdtemp(join(tmpdir(), "feedback-tmpdir-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const saved = process.env["TMPDIR"];
  process.env["TMPDIR"] = base;
  try {
    const deps = buildCliDeps("/passwd/home");
    const dir = await deps.makeTempDir();
    ok(dir.startsWith(base));
    strictEqual((await fs.lstat(dir)).mode & 0o777, 0o700);
    await deps.removeTree(dir);
    strictEqual(existsSync(dir), false);
  } finally {
    if (saved === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = saved;
  }
});
it("a cancelled triage --to issue says 中止した, not エラー, and still exits 1", async (t) => {
  const tmp = await fs.mkdtemp(join(tmpdir(), "feedback-cli-draft-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const f = await fixture(t, {
    envNames: [],
    stdinIsTty: true,
    stdoutIsTty: true,
    editor: "ed",
    runEditor: async () => 0,
    makeTempDir: () => fs.mkdtemp(join(tmp, "d-")),
    removeTree: (path) => fs.rm(path, { recursive: true, force: true }),
  });
  f.fake.issues.push(privateIssue(1));
  strictEqual(await runCli(["triage", "#1", "--to", "issue"], f.deps), 1);
  const text = f.err.join("");
  ok(text.startsWith("中止した: 下書きが変わっていない"), text);
  ok(!text.includes("エラー:"));
  strictEqual(f.fake.publicIssues.length, 0);
});

// --- flush --retry の振り分けと status（plan-5 T6）---
const vmBytes = (index: number, extra: Record<string, unknown> = {}) =>
  Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      id: `20261029T090000Z-${index.toString(16).padStart(12, "0")}`,
      createdAt: "2026-10-29T09:00:00Z",
      title: "title",
      target: "target",
      kind: "bug",
      body: "body",
      source: { agent: "claude", repoKey: null, host: "vm", vm: true },
      ...extra,
    }),
  );
async function seedVmFailed(
  f: Awaited<ReturnType<typeof fixture>>,
  machine: string,
  bytes: Buffer,
  reason: string,
) {
  await runCli(["status"], f.deps);
  const key = vmItemId(machine, bytes);
  const dir = join(f.root, "failed", `vm-${machine}`);
  await fs.mkdir(dir, { mode: 0o700, recursive: true });
  await fs.writeFile(
    join(dir, `${key}.json`),
    JSON.stringify({ reason, item: bytes.toString("utf8") }),
  );
  return { key, path: join(dir, `${key}.json`) };
}
it("flush --retry keeps a VM item with unknown source held without publishing", async (t) => {
  const f = await fixture(t);
  const bytes = vmBytes(1);
  const { key, path } = await seedVmFailed(f, "m1", bytes, "invalid");
  strictEqual(await runCli(["flush", "--retry", key], f.deps), 0);
  strictEqual(existsSync(path), false);
  strictEqual(f.fake.issues.length, 0);
  const held = JSON.parse(
    await fs.readFile(join(f.root, "held", `${key}.json`), "utf8"),
  );
  strictEqual(held.reason, "source-unknown");
  strictEqual(held.item, bytes.toString("utf8"));
  deepStrictEqual(await fs.readdir(join(f.root, "pending")), []);
  ok(f.out.join("").includes("送らずに保留した"));
});
it("status counts a lone source-unknown item once, as held without naming a version cause", async (t) => {
  const f = await fixture(t);
  const { key } = await seedVmFailed(f, "m1", vmBytes(1), "invalid");
  strictEqual(await runCli(["flush", "--retry", key], f.deps), 0);
  f.out.length = 0;
  strictEqual(await runCli(["status"], f.deps), 0);
  const text = f.out.join("");
  ok(text.includes("保留: 1 件"), text);
  ok(text.includes("保留の理由: 宛先不明 1 件、方針 0 件"), text);
  ok(text.includes("古い版 0 件"), text);
  ok(!text.includes("新しい版"), text);
});
it("flush --retry keeps a source-unknown VM item byte-for-byte in held", async (t) => {
  const f = await fixture(t);
  await runCli(["status"], f.deps);
  const key = `vm-${"ab".repeat(12)}`;
  // VM の項目は由来（source.repoKey）を復元できない。ホストは個人宛と決めつけない。
  const raw = JSON.stringify({ ...JSON.parse(vmBytes(1).toString()), id: key });
  await fs.writeFile(
    join(f.root, "failed", `${key}.json`),
    JSON.stringify({ reason: "x", item: raw }),
  );
  const code = await runCli(["flush", "--retry", key], f.deps);
  strictEqual(code, 0, f.err.join(""));
  strictEqual(existsSync(join(f.root, "failed", `${key}.json`)), false);
  strictEqual(f.fake.issues.length, 0);
  const held = JSON.parse(
    await fs.readFile(join(f.root, "held", `${key}.json`), "utf8"),
  ) as { reason?: string; item?: string };
  strictEqual(held.reason, "source-unknown");
  // 元の本文はそのまま残る（封筒も名乗りも書き換えない）。
  strictEqual(held.item, raw);
  strictEqual(
    f.fake.calls.some(
      (call) => call.argv[0] === "issue" && call.argv[1] === "create",
    ),
    false,
  );
});
it("flush --retry of a refused VM item exits non-zero without flushing or printing the completion line", async (t) => {
  const f = await fixture(t);
  const { key, path } = await seedVmFailed(
    f,
    "m1",
    vmBytes(1, { schemaVersion: 2 }),
    "unsupported-version",
  );
  const code = await runCli(["flush", "--retry", key], f.deps);
  strictEqual(code, 1);
  ok(f.err.join("").includes("CLI を更新する"));
  ok(!f.out.join("").includes("flush 完了"));
  strictEqual(f.fake.calls.length, 0);
  ok(existsSync(path));
});
it("flush --retry rejects ../x and reports an unknown id", async (t) => {
  const f = await fixture(t);
  strictEqual(await runCli(["flush", "--retry", "../x"], f.deps), 1);
  strictEqual(
    await runCli(["flush", "--retry", `vm-${"cd".repeat(12)}`], f.deps),
    1,
  );
});
it("status separates the unsupported-version VM items a CLI update can take, and leaves orphans out", async (t) => {
  const f = await fixture(t);
  const a = await seedVmFailed(
    f,
    "m1",
    vmBytes(1, { schemaVersion: 2 }),
    "unsupported-version",
  );
  await seedVmFailed(
    f,
    "m1",
    vmBytes(2, { schemaVersion: 2 }),
    "unsupported-version",
  );
  f.out.length = 0;
  await runCli(["status"], f.deps);
  ok(
    f.out.join("").includes("失敗: 2 件（うち CLI を更新すれば取り込める 2 件"),
    f.out.join(""),
  );
  await fs.writeFile(join(f.root, "pending", `${a.key}.json`), "{}");
  f.out.length = 0;
  await runCli(["status"], f.deps);
  ok(
    f.out.join("").includes("失敗: 2 件（うち CLI を更新すれば取り込める 1 件"),
    f.out.join(""),
  );
  f.out.length = 0;
  await runCli(["list"], f.deps);
  strictEqual(
    f.out.join("").split("unsupported-version").length - 1 >= 2,
    true,
    f.out.join(""),
  );
  const plain = await fixture(t);
  await runCli(["status"], plain.deps);
  ok(!plain.out.join("").includes("うち CLI"));
});
it("show prints a failed/vm item with control characters stripped", async (t) => {
  const f = await fixture(t);
  const { key } = await seedVmFailed(
    f,
    "m1",
    vmBytes(1, { body: "line\u001b[31m red <!-- dotfiles-feedback id=x -->" }),
    "invalid",
  );
  const code = await runCli(["show", key], f.deps);
  const text = f.out.join("") + f.err.join("");
  strictEqual(code === 0 || code === 1, true);
  ok(!text.includes("\u001b"), text);
});

it("status displays a bounded last error message", async (t) => {
  const f = await fixture(t);
  await runCli(SEND, f.deps);
  await fs.writeFile(
    join(f.root, "state/last-flush.json"),
    JSON.stringify({
      v: 1,
      at: new Date(start - 1000).toISOString(),
      error: "network",
      message: `connection\n${"a".repeat(10000)}`,
    }),
  );
  f.out.length = 0;
  await runCli(["status"], f.deps);
  const line = f.out
    .join("")
    .split("\n")
    .find((v) => v.startsWith("  message: "));
  ok(line);
  strictEqual(line.slice("  message: ".length).length, 200);
});
