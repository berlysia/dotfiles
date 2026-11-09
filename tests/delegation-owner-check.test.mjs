import assert from "node:assert/strict";
import { writeFakeBin } from "../home/dot_claude/hooks/tests/support/fake-bin.ts";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkRepoOwner } from "../home/dot_local/share/delegation/owner-check.ts";

const VIEW_MINE =
  '{"owner":{"id":"x","login":"berlysia"},"isInOrganization":false}';

/**
 * Unit tests do not start git: `git -C <repo> remote get-url origin` is
 * answered here. gitEnvs collects the env each such call was given.
 */
async function withOrigin(w, fn) {
  const original = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    if (
      command === "git" &&
      args?.[0] === "-C" &&
      args?.[1] === w.repo &&
      args?.[2] === "remote" &&
      args?.[3] === "get-url"
    ) {
      w.gitEnvs.push(options?.env ?? {});
      return {
        error: undefined,
        status: w.origin === null ? 2 : 0,
        signal: null,
        output: [],
        pid: 0,
        stdout: w.origin === null ? "" : `${w.origin}\n`,
        stderr: "",
      };
    }
    return Reflect.apply(original, childProcess, [command, args, options]);
  };
  syncBuiltinESMExports();
  try {
    return await fn();
  } finally {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  }
}

/** A temp HOME, a git repo with an origin, and a fake gh that logs its calls. */
function world({ origin = "git@github.com:berlysia/dotfiles.git" } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "owner-check-")));
  const repo = join(root, "repo");
  const bin = join(root, "bin");
  mkdirSync(repo);
  mkdirSync(bin);
  const w = {
    root,
    repo,
    origin,
    gitEnvs: [],
    bin,
    gh: join(bin, "gh"),
    log: join(root, "gh.log"),
    env: { HOME: root, PATH: `${bin}:/usr/bin:/bin` },
    cacheDir: join(root, ".local", "state", "delegation"),
    cacheFile: join(root, ".local", "state", "delegation", "owner-cache.json"),
    writeGh({ login = "berlysia", view = VIEW_MINE, extra = "" } = {}) {
      writeFileSync(`${w.gh}.login`, `${login}\n`);
      writeFileSync(`${w.gh}.view`, `${view ?? ""}\n`);
      writeFileSync(`${w.gh}.status`, view === null ? "1" : "0");
      let action = "";
      if (extra === "exit 1") action = "exit 1";
      else if (extra.includes("sleep 30"))
        action = 'sleep 30 & echo $! > "$(dirname "$0")/../child.pid"; wait';
      else if (extra.startsWith("head ")) action = extra;
      else if (extra.startsWith("env "))
        action = 'env >> "$(dirname "$0")/../env.dump"';
      else if (extra.startsWith("pwd "))
        action = 'pwd -P >> "$(dirname "$0")/../pwd.log"';
      // The stub text must stay the same across tests so writeFakeBin's cache
      // skips macOS's first-exec scan; an unknown extra would otherwise be dropped
      // without notice.
      else if (extra !== "") throw new Error(`writeGh: unknown extra ${extra}`);
      writeFakeBin(
        w.gh,
        `#!/bin/sh
echo "$1 $2" >> "$(dirname "$0")/../gh.log"
${action}
if [ "$1" = api ]; then cat "$0.login"; exit 0; fi
[ "$(cat "$0.status")" = 0 ] || exit 1
cat "$0.view"
`,
      );
    },
    calls() {
      return existsSync(w.log)
        ? readFileSync(w.log, "utf8").split("\n").filter(Boolean)
        : [];
    },
    viewCalls() {
      return w.calls().filter((c) => c.startsWith("repo view"));
    },
    check(extra = {}) {
      return withOrigin(w, () =>
        checkRepoOwner({ root: repo, env: w.env, gh: w.gh, ...extra }),
      );
    },
    done() {
      rmSync(root, { recursive: true, force: true });
    },
  };
  w.writeGh();
  return w;
}

async function withWorld(opts, fn) {
  const w = world(opts);
  try {
    return await fn(w);
  } finally {
    w.done();
  }
}

test("owner-check: the owner's own personal repo passes, login compared without case", async () => {
  await withWorld({}, async (w) => {
    w.writeGh({ login: "Berlysia" });
    const v = await w.check();
    assert.deepEqual(v, { ok: true, cached: false });
    assert.deepEqual(w.calls(), ["api user", "repo view"]);
  });
});

test("owner-check: another account's repo is not-own-repo", async () => {
  await withWorld({ origin: "https://github.com/someone/x" }, async (w) => {
    w.writeGh({
      view: '{"owner":{"login":"someone"},"isInOrganization":false}',
    });
    const v = await w.check();
    assert.equal(v.ok, false);
    assert.equal(v.reason, "not-own-repo");
    assert.equal(existsSync(w.cacheFile), false);
  });
});

test("owner-check: an organization owner is owner-unverifiable even when the login matches", async () => {
  await withWorld({}, async (w) => {
    w.writeGh({
      view: '{"owner":{"login":"berlysia"},"isInOrganization":true}',
    });
    const v = await w.check();
    assert.equal(v.ok, false);
    assert.equal(v.reason, "owner-unverifiable");
  });
});

test("owner-check: a response of the wrong shape is owner-unverifiable", async () => {
  const views = [
    '{"owner":{"login":"berlysia"}}',
    '{"isInOrganization":false}',
    '{"owner":{"login":1},"isInOrganization":false}',
    '{"owner":{"login":"berlysia"},"isInOrganization":"false"}',
    "null",
    "not json",
  ];
  for (const view of views) {
    await withWorld({}, async (w) => {
      w.writeGh({ view });
      const v = await w.check();
      assert.equal(v.ok, false, view);
      assert.equal(v.reason, "owner-unverifiable", view);
    });
  }
});

test("owner-check: no origin, a non-github origin and a name starting with - never call gh", async () => {
  for (const origin of [
    null,
    "https://gitlab.com/berlysia/x",
    "https://github.com/-x/y",
    "https://github.com/x/-y",
    "git@github.com:-x/y.git",
  ]) {
    await withWorld({ origin }, async (w) => {
      const v = await w.check();
      assert.equal(v.ok, false, String(origin));
      assert.equal(v.reason, "owner-unverifiable", String(origin));
      assert.deepEqual(w.calls(), [], String(origin));
    });
  }
});

test("owner-check: a gh that fails (not signed in) is owner-unverifiable", async () => {
  await withWorld({}, async (w) => {
    w.writeGh({ extra: "exit 1" });
    const v = await w.check();
    assert.equal(v.ok, false);
    assert.equal(v.reason, "owner-unverifiable");
  });
});

test("owner-check: a gh that outlives the limit is killed with its child", async () => {
  await withWorld({}, async (w) => {
    const pidFile = join(w.root, "child.pid");
    w.writeGh({
      extra: "sleep 30",
    });
    const started = Date.now();
    const v = await w.check({ timeoutMs: 300 });
    assert.equal(v.ok, false);
    assert.equal(v.reason, "owner-unverifiable");
    assert.ok(Date.now() - started < 5000);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(pid > 0);
    // the group kill is asynchronous at the OS level; give it a moment
    let alive = true;
    for (let i = 0; i < 20 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "the child of gh is still running");
  });
});

test("owner-check: gh output over the limit is owner-unverifiable", async () => {
  await withWorld({}, async (w) => {
    w.writeGh({ extra: "head -c 200000 /dev/zero | tr '\\0' a; exit 0" });
    const v = await w.check();
    assert.equal(v.ok, false);
    assert.equal(v.reason, "owner-unverifiable");
  });
});

test("owner-check: the caller's GH_REPO, GH_HOST and DELEGATION_GH_BIN do not reach gh or pick the binary", async () => {
  await withWorld({}, async (w) => {
    const envDump = join(w.root, "env.dump");
    const marker = join(w.root, "fake-bin-ran");
    const fakeBin = join(w.bin, "other-gh");
    writeFakeBin(
      fakeBin,
      '#!/bin/sh\ntouch "$(dirname "$0")/../fake-bin-ran"\nexit 1\n',
    );
    w.writeGh({ extra: `env >> '${envDump}'` });
    const v = await withOrigin(w, () =>
      checkRepoOwner({
        root: w.repo,
        env: {
          ...w.env,
          GH_REPO: "someone/x",
          GH_HOST: "example.com",
          DELEGATION_GH_BIN: fakeBin,
        },
      }),
    );
    // no gh option: the default `gh` is found on PATH, which is w.bin here
    assert.deepEqual(v, { ok: true, cached: false });
    assert.equal(existsSync(marker), false);
    const dump = readFileSync(envDump, "utf8");
    assert.equal(/^GH_REPO=/m.test(dump), false);
    assert.equal(/^GH_HOST=/m.test(dump), false);
    assert.match(dump, /^GH_PROMPT_DISABLED=1$/m);
  });
});

test("owner-check: the git origin lookup ignores GIT_DIR and friends", async () => {
  await withWorld({}, async (w) => {
    const v = await withOrigin(w, () =>
      checkRepoOwner({
        root: w.repo,
        env: {
          ...w.env,
          GIT_DIR: "/nowhere",
          GIT_WORK_TREE: "/nowhere",
          GIT_INDEX_FILE: "/nowhere",
          GIT_COMMON_DIR: "/nowhere",
        },
        gh: w.gh,
      }),
    );
    assert.equal(v.ok, true);
    assert.equal(w.gitEnvs.length, 1);
    for (const name of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_COMMON_DIR",
    ]) {
      assert.equal(name in w.gitEnvs[0], false, name);
    }
  });
});

test("owner-check: gh runs in the given root", async () => {
  await withWorld({}, async (w) => {
    const pwdFile = join(w.root, "pwd.log");
    w.writeGh({ extra: `pwd -P >> '${pwdFile}'` });
    await w.check();
    assert.deepEqual(
      readFileSync(pwdFile, "utf8").split("\n").filter(Boolean),
      [w.repo, w.repo],
    );
  });
});

test("owner-check: a match is cached for ten minutes, then asked again", async () => {
  await withWorld({}, async (w) => {
    let t = 1_000_000;
    const now = () => t;
    assert.deepEqual(await w.check({ now }), { ok: true, cached: false });
    assert.equal(w.viewCalls().length, 1);

    t += 9 * 60 * 1000;
    assert.deepEqual(await w.check({ now }), { ok: true, cached: true });
    assert.equal(w.viewCalls().length, 1);
    // gh api user is still asked: it makes the key
    assert.equal(w.calls().filter((c) => c === "api user").length, 2);

    t += 2 * 60 * 1000; // 11 minutes after the first match
    assert.deepEqual(await w.check({ now }), { ok: true, cached: false });
    assert.equal(w.viewCalls().length, 2);
  });
});

test("owner-check: the cache file is private and holds no url, login or repository name", async () => {
  await withWorld({}, async (w) => {
    await w.check();
    assert.equal(statSync(w.cacheFile).mode & 0o777, 0o600);
    assert.equal(statSync(w.cacheDir).mode & 0o777, 0o700);
    const raw = readFileSync(w.cacheFile, "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.v, 1);
    assert.equal(parsed.entries.length, 1);
    for (const secret of ["berlysia", "dotfiles", "github.com"]) {
      assert.equal(raw.includes(secret), false, secret);
    }
    assert.deepEqual(
      readdirSync(w.cacheDir).filter((n) => n !== "owner-cache.json"),
      [],
    );
  });
});

test("owner-check: a different repository or login does not hit the cache", async () => {
  await withWorld({}, async (w) => {
    await w.check();
    w.writeGh({ login: "someone-else" });
    const v = await w.check();
    assert.equal(v.ok, false);
    assert.equal(v.reason, "not-own-repo");
    assert.equal(w.viewCalls().length, 2);
  });
});

test("owner-check: a cache that is a symlink, broken, versioned otherwise, or not ours is not used", async () => {
  const bad = [
    (w) => {
      writeFileSync(join(w.root, "elsewhere.json"), "{}");
      symlinkSync(join(w.root, "elsewhere.json"), w.cacheFile);
    },
    (w) => writeFileSync(w.cacheFile, "{not json", { mode: 0o600 }),
    (w) => writeFileSync(w.cacheFile, '{"v":2,"entries":[]}', { mode: 0o600 }),
    (w) =>
      writeFileSync(
        w.cacheFile,
        `{"v":1,"entries":[],"pad":"${"a".repeat(70000)}"}`,
        {
          mode: 0o600,
        },
      ),
  ];
  for (const plant of bad) {
    await withWorld({}, async (w) => {
      // learn the key by one honest run, then plant the bad file over it
      await w.check();
      const good = readFileSync(w.cacheFile, "utf8");
      rmSync(w.cacheFile);
      plant(w);
      const before = w.viewCalls().length;
      const v = await w.check();
      assert.equal(v.ok, true);
      assert.equal(v.cached, false);
      assert.equal(w.viewCalls().length, before + 1);
      // the honest content would have hit
      writeFileSync(w.cacheFile, good, { mode: 0o600 });
    });
  }
  await withWorld({}, async (w) => {
    await w.check();
    const before = w.viewCalls().length;
    // a file owned by someone else is not read
    const v = await w.check({ uid: process.getuid() + 1 });
    assert.equal(v.cached, false);
    assert.equal(w.viewCalls().length, before + 1);
  });
});

test("owner-check: an unreadable or unwritable cache location only costs a gh call", async () => {
  await withWorld({}, async (w) => {
    mkdirSync(join(w.root, ".local", "state"), { recursive: true });
    // the state dir path is occupied by a file
    writeFileSync(join(w.root, ".local", "state", "delegation"), "x");
    const v = await w.check();
    assert.deepEqual(v, { ok: true, cached: false });
  });
});
