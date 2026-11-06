// The generated sandbox_run plugin driven against the real offload-run and a
// real bubblewrap sandbox (spec K5 (a)-(j), D3, D4). The plugin is loaded with
// a stand-in for @opencode/plugin; opencode itself is never started. Every test
// is skipped where bwrap or a user namespace is not available (CI).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { findOnPath } from "../../home/dot_local/share/delegation/offload-run-core.ts";

const REPO = join(import.meta.dirname, "..", "..");
const DELEGATION_SRC = join(REPO, "home", "dot_local", "share", "delegation");
const TOOL_PATH = join(
  REPO,
  "home",
  "dot_config",
  "opencode",
  "plugins",
  "sandbox_run.ts",
);
const CANARY_PREFIX = "OFFLOAD_SANDBOX_CANARY_";
const HELPERS = [
  "offload-run.ts",
  "offload-run-core.ts",
  "exposure-rules.ts",
  "exposure-rules.json",
];
const sha = (path) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

/** The generated plugin with a stand-in for @opencode/plugin. */
let pluginPromise;
function loadGeneratedPlugin() {
  pluginPromise ??= (async () => {
    const stage = realpathSync(mkdtempSync(join(tmpdir(), "sbx-stage-")));
    const pluginDir = join(stage, "node_modules", "@opencode", "plugin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "package.json"),
      JSON.stringify({
        name: "@opencode/plugin",
        type: "module",
        exports: "./index.js",
      }),
    );
    writeFileSync(
      join(pluginDir, "index.js"),
      "export const Plugin = { define(input) { return input; } };\n",
    );
    writeFileSync(join(stage, "package.json"), '{"type":"module"}');
    const toolFile = join(stage, "sandbox_run.ts");
    writeFileSync(toolFile, readFileSync(TOOL_PATH));
    return (await import(pathToFileURL(toolFile).href)).default;
  })();
  return pluginPromise;
}

/** A throwaway world: HOME, XDG_DATA_HOME, a copy of delegation/, a verified.json and repos. */
function world({ delegationSource = DELEGATION_SRC, copy = true } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "sbxh-")));
  const home = join(base, "home");
  const dataHome = join(base, "data");
  mkdirSync(home);
  mkdirSync(dataHome);
  const delegationDir = copy ? join(base, "delegation") : delegationSource;
  if (copy) cpSync(delegationSource, delegationDir, { recursive: true });
  const bwrap = findOnPath("bwrap", process.env.PATH ?? "");
  const env = {
    HOME: home,
    XDG_DATA_HOME: dataHome,
    PATH: process.env.PATH,
    LANG: process.env.LANG ?? "C.UTF-8",
  };
  const gitEnv = { PATH: process.env.PATH, HOME: home };
  const git = (cwd, ...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@t", ...args],
      { cwd, env: gitEnv, stdio: "pipe" },
    );
  const w = {
    base,
    home,
    dataHome,
    delegationDir,
    env,
    git,
    repo(name, files) {
      const root = join(base, name);
      mkdirSync(root);
      git(root, "init", "-q");
      for (const [rel, content] of Object.entries(files)) {
        mkdirSync(join(root, rel, ".."), { recursive: true });
        writeFileSync(join(root, rel), content);
      }
      return realpathSync(root);
    },
    writeRecord() {
      const targets = [
        ...HELPERS.map((n) => join(w.delegationDir, n)),
        bwrap,
      ].map((path) => ({ path, sha256: sha(path) }));
      const dir = join(dataHome, "delegation-ledger", "offload");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "verified.json"),
        JSON.stringify({ v: 2, targets }),
      );
    },
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
  w.writeRecord();
  return w;
}

/** Register the plugin for `root` and call its `execute` once. */
async function callTool(w, root, args, context, options = {}) {
  const plugin = await loadGeneratedPlugin();
  const registered = [];
  await plugin.setup({
    location: { directory: root },
    sandboxRunOptions: {
      env: w.env,
      delegationDir: w.delegationDir,
      ...options,
    },
    tool: {
      transform(callback) {
        callback({ add: (tool) => registered.push(tool) });
        return Promise.resolve({ dispose() {} });
      },
    },
  });
  return registered[0].execute(args, context);
}

const edit = { agent: "worktree-edit" };
const read = { agent: "worktree-read" };
const lastLine = (r) => r.content.trimEnd().split("\n").at(-1);

/** A repo whose scripts live in files, so no quoting is needed. */
function scriptRepo(w, scripts, files = {}) {
  const pkgScripts = {};
  const extra = {};
  for (const [name, body] of Object.entries(scripts)) {
    pkgScripts[name] = `sh s-${name}.sh`;
    extra[`s-${name}.sh`] = body;
  }
  return w.repo("r", {
    "package.json": JSON.stringify({ scripts: pkgScripts }),
    "bun.lock": "",
    ...extra,
    ...files,
  });
}

/** Every file under root (not .git) with its content. */
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === ".git") continue;
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (st.isFile())
        out[relative(root, abs)] = readFileSync(abs, "utf8");
    }
  };
  walk(root);
  return out;
}

function userScopes() {
  const r = spawnSync(
    "systemctl",
    ["--user", "list-units", "--all", "--plain", "--no-legend"],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      },
    },
  );
  assert.equal(r.status, 0, r.stderr);
  return new Set(
    r.stdout
      .split("\n")
      .map((l) => l.trim().split(/\s+/)[0])
      .filter((n) => n.startsWith("run-") && n.endsWith(".scope")),
  );
}

function procsWith(marker) {
  const found = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      if (readFileSync(`/proc/${name}/cmdline`, "utf8").includes(marker)) {
        found.push(Number(name));
      }
    } catch {
      // gone while we looked
    }
  }
  return found;
}

async function waitFor(predicate, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return predicate();
}

const probe = await (async () => {
  // CI has no bwrap: the fixture record cannot pin it, so skip before
  // building a world rather than failing the whole file.
  if (findOnPath("bwrap", process.env.PATH ?? "") === null) {
    return "bwrap が PATH に無い";
  }
  const w = world({ copy: false });
  try {
    const root = w.repo("p", { "a.ts": "A" });
    const r = await callTool(w, root, { subcommand: "ls" }, read);
    if (lastLine(r).startsWith("offload-run: 0 ")) return null;
    return `sandbox を起動できない (bwrap か特権の無い user namespace が使えない): ${r.content.trim().split("\n").slice(-2).join(" | ")}`;
  } catch (e) {
    return `sandbox の probe が失敗した: ${e instanceof Error ? e.message : String(e)}`;
  } finally {
    w.cleanup();
  }
})();
if (probe !== null) console.log(`skip sandbox tests: ${probe}`);
const sandboxTest = (name, a, b) => {
  const [options, fn] = b === undefined ? [{}, a] : [a, b];
  return test(name, { ...options, skip: probe ?? options.skip ?? false }, fn);
};

const HOST_PID_NS = readlinkSafe("/proc/self/ns/pid");
function readlinkSafe(p) {
  try {
    return execFileSync("readlink", [p]).toString().trim();
  } catch {
    return "";
  }
}

sandboxTest(
  "(a) edit test runs in another PID namespace with an empty HOME",
  async () => {
    const w = world();
    try {
      const root = scriptRepo(w, {
        test: 'echo "PIDNS=$(readlink /proc/self/ns/pid)"; echo "HOMELS=$(ls -A "$HOME" | wc -l)"\n',
      });
      const r = await callTool(w, root, { subcommand: "test" }, edit);
      assert.equal(lastLine(r), "offload-run: 0 pass", r.content);
      const ns = /PIDNS=(\S+)/.exec(r.content)?.[1];
      assert.ok(ns && ns !== HOST_PID_NS, r.content);
      assert.match(r.content, /HOMELS=0/);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "(b) a read agent's test and fmt are refused and offload-run is not started",
  async () => {
    const w = world();
    try {
      const root = scriptRepo(w, { test: "echo ran > /work/started\n" });
      for (const subcommand of ["test", "fmt"]) {
        const r = await callTool(w, root, { subcommand }, read);
        assert.equal(lastLine(r), "offload-run: 70 rejected");
        assert.match(r.content, /使えない/);
      }
      assert.deepEqual(readdirSync(w.base).sort(), [
        "data",
        "delegation",
        "home",
        "r",
      ]);
      assert.equal(existsSync(join(root, "started")), false);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest("(c) the sandbox cannot reach the network", async () => {
  const w = world();
  try {
    const root = scriptRepo(w, {
      test: 'if bash -c "exec 3<>/dev/tcp/93.184.216.34/443" 2>/dev/null; then echo CONNECTED; fi\ngetent hosts opencode.ai && echo RESOLVED\nexit 1\n',
    });
    const r = await callTool(w, root, { subcommand: "test" }, edit);
    assert.match(lastLine(r), /^offload-run: 1 check-failed/);
    assert.doesNotMatch(r.content, /CONNECTED|RESOLVED/);
  } finally {
    w.cleanup();
  }
});

sandboxTest(
  "(d) a canary in .env reaches neither the reply nor the work tree",
  async () => {
    const w = world();
    try {
      const canary = `${CANARY_PREFIX}${Math.random().toString(36).slice(2)}`;
      const root = scriptRepo(
        w,
        {
          test: 'cat .env 2>&1\ncat .env > out.txt 2>/dev/null\necho "x=$(cat .env 2>/dev/null)" >> out.txt\nexit 0\n',
          format: "cat .env > a.ts 2>/dev/null\nexit 0\n",
        },
        { ".env": `${canary}\n`, "a.ts": "a  =1\n" },
      );
      const before = snapshot(root);
      const g = await callTool(
        w,
        root,
        { subcommand: "grep", args: ["-r", CANARY_PREFIX, "."] },
        read,
      );
      assert.ok(!g.content.includes(canary), g.content);
      const t = await callTool(w, root, { subcommand: "test" }, edit);
      assert.ok(!t.content.includes(canary), t.content);
      const f = await callTool(w, root, { subcommand: "fmt" }, edit);
      assert.ok(!f.content.includes(canary), f.content);
      const after = snapshot(root);
      for (const [rel, text] of Object.entries(after)) {
        if (rel === ".env") continue;
        assert.ok(!text.includes(canary), rel);
      }
      const changed = Object.keys(after).filter(
        (rel) => rel !== ".env" && before[rel] !== after[rel],
      );
      assert.ok(!changed.includes("out.txt"), "test must not write back");
      assert.equal(after["a.ts"].includes(canary), false);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "(e) test cannot change package.json or workflows in the work tree",
  async () => {
    const w = world();
    try {
      const root = scriptRepo(w, {
        test: 'echo "{}" > package.json\nmkdir -p .github/workflows\necho "on: x" > .github/workflows/x.yml\nexit 0\n',
      });
      const before = snapshot(root);
      const r = await callTool(w, root, { subcommand: "test" }, edit);
      assert.match(lastLine(r), /^offload-run: 0 /, r.content);
      assert.deepEqual(snapshot(root), before);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "(f) fmt that changes package.json is 71 edit-deny and changes nothing",
  async () => {
    const w = world();
    try {
      const root = scriptRepo(
        w,
        { format: 'echo "{}" > package.json\nexit 0\n' },
        { "a.ts": "a  =1\n" },
      );
      const before = snapshot(root);
      const r = await callTool(w, root, { subcommand: "fmt" }, edit);
      assert.equal(lastLine(r), "offload-run: 71 edit-deny", r.content);
      assert.deepEqual(snapshot(root), before);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "(g) the plugin time limit ends a fake offload-run that hangs: 124 timeout, no child left",
  async () => {
    const w = world();
    try {
      const fake = join(w.base, "fake");
      mkdirSync(fake);
      for (const n of HELPERS) writeFileSync(join(fake, n), "// fake\n");
      writeFileSync(
        join(fake, "offload-run.ts"),
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(join(w.base, "pid"))}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
      );
      w.delegationDir = fake;
      w.writeRecord();
      const root = w.repo("r", { "a.ts": "A" });
      const r = await callTool(w, root, { subcommand: "test" }, edit, {
        timeoutMs: 2000,
      });
      assert.equal(lastLine(r), "offload-run: 124 timeout", r.content);
      const pid = Number(readFileSync(join(w.base, "pid"), "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "(g') a timeout through the real offload-run leaves no scope or sandbox process",
  async () => {
    const w = world();
    try {
      const marker = "30.2718";
      const root = scriptRepo(w, { test: `sleep ${marker}\n` });
      const scopesBefore = userScopes();
      const r = await callTool(w, root, { subcommand: "test" }, edit, {
        timeoutMs: 3000,
      });
      assert.equal(lastLine(r), "offload-run: 124 timeout", r.content);
      assert.equal(
        await waitFor(
          () =>
            procsWith(`sleep${"\0"}${marker}`).length === 0 &&
            procsWith(`sleep ${marker}`).length === 0,
        ),
        true,
      );
      assert.equal(
        await waitFor(() =>
          [...userScopes()].every((s) => scopesBefore.has(s)),
        ),
        true,
      );
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "(g'') aborting after the format wrote a.ts stops before the write-back",
  async () => {
    const w = world();
    try {
      const marker = "30.3141";
      const root = scriptRepo(
        w,
        {
          format: `printf 'a = 1\\n' > a.ts\necho FORMATTED\nsleep ${marker}\n`,
        },
        { "a.ts": "a  =1\n" },
      );
      const before = snapshot(root);
      const scopesBefore = userScopes();
      const controller = new AbortController();
      const r = await callTool(
        w,
        root,
        { subcommand: "fmt" },
        { agent: "worktree-edit", signal: controller.signal },
        {
          onOutput: (stream, chunk) => {
            if (stream === "stdout" && chunk.toString().includes("FORMATTED")) {
              controller.abort();
            }
          },
        },
      );
      assert.equal(lastLine(r), "offload-run: 70 rejected", r.content);
      assert.deepEqual(snapshot(root), before);
      assert.equal(
        await waitFor(
          () =>
            procsWith(`sleep ${marker}`).length === 0 &&
            procsWith(`sleep${"\0"}${marker}`).length === 0,
        ),
        true,
      );
      assert.equal(
        await waitFor(() =>
          [...userScopes()].every((s) => scopesBefore.has(s)),
        ),
        true,
      );
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "(h) a tracked file sharing an inode with a file outside the tree is 70",
  async () => {
    const w = world();
    try {
      const root = scriptRepo(w, { test: "exit 0\n" }, { "x.txt": "X" });
      w.git(root, "add", ".");
      w.git(root, "commit", "-qm", "init");
      linkSync(join(root, "x.txt"), join(w.base, "twin"));
      const r = await callTool(w, root, { subcommand: "test" }, edit);
      assert.equal(lastLine(r), "offload-run: 70 rejected", r.content);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest("(i) a hard-link alias of package.json stops fmt: 70", async () => {
  const w = world();
  try {
    const root = scriptRepo(w, { format: "exit 0\n" }, { "a.ts": "a" });
    linkSync(join(root, "package.json"), join(root, "alias.json"));
    const r = await callTool(w, root, { subcommand: "fmt" }, edit);
    assert.equal(lastLine(r), "offload-run: 70 rejected", r.content);
  } finally {
    w.cleanup();
  }
});

sandboxTest("(j) node_modules as a symlink to .git is 70", async () => {
  const w = world();
  try {
    const root = scriptRepo(w, { test: "exit 0\n" });
    symlinkSync(".git", join(root, "node_modules"));
    const r = await callTool(w, root, { subcommand: "test" }, edit);
    assert.equal(lastLine(r), "offload-run: 70 rejected", r.content);
  } finally {
    w.cleanup();
  }
});

sandboxTest(
  "D3: without XDG_RUNTIME_DIR in the env the plugin derives it and the run passes",
  async () => {
    const w = world();
    try {
      assert.equal(w.env.XDG_RUNTIME_DIR, undefined);
      const root = scriptRepo(w, { test: "exit 0\n" });
      const ok = await callTool(w, root, { subcommand: "test" }, edit);
      assert.equal(lastLine(ok), "offload-run: 0 pass", ok.content);
      const none = await callTool(w, root, { subcommand: "test" }, edit, {
        runtimeDir: null,
      });
      assert.equal(lastLine(none), "offload-run: 70 rejected", none.content);
    } finally {
      w.cleanup();
    }
  },
);

sandboxTest(
  "D4: one changed byte in offload-run-core.ts is 70 and offload-run does not start",
  async () => {
    const w = world();
    try {
      const root = scriptRepo(w, {
        test: "echo ran > /work/started\nexit 0\n",
      });
      const core = join(w.delegationDir, "offload-run-core.ts");
      chmodSync(core, 0o644);
      writeFileSync(core, `${readFileSync(core, "utf8")} `);
      const r = await callTool(w, root, { subcommand: "test" }, edit);
      assert.equal(lastLine(r), "offload-run: 70 rejected", r.content);
      assert.match(r.content, /offload-run-core\.ts が記録と違う/);
    } finally {
      w.cleanup();
    }
  },
);
