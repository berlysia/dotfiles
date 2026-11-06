import assert from "node:assert/strict";
import test from "node:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadExposureRules } from "../home/dot_local/share/delegation/exposure-rules.ts";
import {
  DEFAULT_LIMITS,
  EXIT_PRIORITY,
  LAUNCHER_SCRIPT,
  buildBwrapArgs,
  buildLauncherArgv,
  buildSandboxPath,
  wrapInMemoryScope,
  decideOutcome,
  parseSandboxStatus,
  pickStopReason,
  prlimitArgs,
  signalNameOf,
  tmpfsOptions,
  detectPackageManager,
  execEnvDirs,
  findMountsBelow,
  findOnPath,
  formatResultLine,
  hostExposurePaths,
  copyWorktree,
  DEFAULT_COPY_LIMITS,
  installDirOf,
  parseGitFileList,
  parseOffloadRunArgs,
  parsePnpmWorkspaceYaml,
  parseResultLine,
  pickExit,
  planCheckRun,
  planNodeModulesBinds,
  runPreflight,
  selectCopyPaths,
} from "../home/dot_local/share/delegation/offload-run-core.ts";

// ---- T1: arguments and the exit contract ----------------------------------

test("parse: a check subcommand takes no arguments", () => {
  assert.deepEqual(parseOffloadRunArgs(["test"]), {
    ok: true,
    kind: "check",
    command: "test",
  });
  for (const c of ["typecheck", "lint", "fmt", "fmt-diff"]) {
    const r = parseOffloadRunArgs([c]);
    assert.equal(r.ok && r.kind === "check" && r.command, c);
  }
});

test("parse: an extra argument to a check subcommand is a usage error (64)", () => {
  for (const argv of [
    ["test", "--watch"],
    ["lint", "src"],
    ["fmt-diff", ""],
  ]) {
    const r = parseOffloadRunArgs(argv);
    assert.equal(r.ok, false, argv.join(" "));
    assert.equal(r.ok === false && r.code, 64);
  }
});

test("parse: unknown or missing subcommand is 64", () => {
  for (const argv of [["deploy"], [], [""], ["TEST"], ["--help"]]) {
    const r = parseOffloadRunArgs(argv);
    assert.equal(r.ok, false, JSON.stringify(argv));
    assert.equal(r.ok === false && r.code, 64);
  }
});

test("parse: a read subcommand passes the rest through as argv", () => {
  assert.deepEqual(parseOffloadRunArgs(["grep", "-rn", "foo", "src"]), {
    ok: true,
    kind: "read",
    command: "grep",
    argv: ["-rn", "foo", "src"],
  });
  for (const c of ["rg", "cat", "ls", "find", "head", "tail", "wc"]) {
    const r = parseOffloadRunArgs([c]);
    assert.equal(r.ok && r.kind === "read" && r.command, c);
  }
});

test("parse: shell metacharacters stay one argv element", () => {
  const r = parseOffloadRunArgs(["grep", "a; curl x", "$(id)"]);
  assert.deepEqual(r.ok && r.kind === "read" && r.argv, ["a; curl x", "$(id)"]);
});

test("parse: sed needs -n and refuses -i / --in-place / w commands", () => {
  const ok = parseOffloadRunArgs(["sed", "-n", "1,5p", "f"]);
  assert.equal(ok.ok, true);
  for (const argv of [
    ["sed", "-i", "s/a/b/", "f"],
    ["sed", "-ni", "s/a/b/p", "f"],
    ["sed", "-n", "--in-place", "s/a/b/", "f"],
    ["sed", "-n", "--in-place=.bak", "s/a/b/", "f"],
    ["sed", "s/a/b/w out", "f"],
    ["sed", "-n", "s/a/b/w out", "f"],
    ["sed", "-n", "/x/w out", "f"],
    ["sed", "-n", "w out", "f"],
    ["sed", "-n", "s/a/b/w/dev/stdout", "f"],
    ["sed", "1,5p", "f"],
    ["sed"],
  ]) {
    const r = parseOffloadRunArgs(argv);
    assert.equal(r.ok, false, argv.join(" "));
    assert.equal(r.ok === false && r.code, 64);
  }
});

test("parse: sed accepts -n clusters and file names that merely contain w", () => {
  for (const argv of [
    ["sed", "-nE", "s/a/(b)/p", "f"],
    ["sed", "--quiet", "1p", "f"],
    ["sed", "-n", "1,3p", "src/web/widget.ts"],
  ]) {
    assert.equal(parseOffloadRunArgs(argv).ok, true, argv.join(" "));
  }
});

test("result line: format and parse round-trip, unknown notes are ignored", () => {
  assert.equal(
    formatResultLine(1, "check-failed", ["tmpfs-full"]),
    "offload-run: 1 check-failed tmpfs-full",
  );
  assert.equal(formatResultLine(0, "pass"), "offload-run: 0 pass");
  assert.deepEqual(parseResultLine("offload-run: 1 check-failed tmpfs-full"), {
    code: 1,
    reason: "check-failed",
    notes: ["tmpfs-full"],
  });
  assert.deepEqual(parseResultLine("offload-run: 2 passthrough future-note"), {
    code: 2,
    reason: "passthrough",
    notes: ["future-note"],
  });
  assert.equal(parseResultLine("something else"), null);
  assert.equal(parseResultLine("offload-run: x pass"), null);
});

test("result line: only the last line of the text counts", () => {
  const text =
    "noise\noffload-run: 0 pass\nmore noise\noffload-run: 124 timeout\n";
  assert.deepEqual(parseResultLine(text), {
    code: 124,
    reason: "timeout",
    notes: [],
  });
});

test("pickExit: 70 > 124 > 71 > 72 > 1, else 0", () => {
  assert.deepEqual([...EXIT_PRIORITY], [70, 124, 71, 72, 1]);
  const mk = (code, reason) => ({ code, reason });
  assert.equal(pickExit([]).code, 0);
  assert.equal(
    pickExit([mk(1, "check-failed"), mk(72, "incomplete")]).code,
    72,
  );
  assert.equal(
    pickExit([mk(71, "edit-deny"), mk(124, "timeout"), mk(1, "check-failed")])
      .code,
    124,
  );
  assert.equal(pickExit([mk(124, "timeout"), mk(70, "rejected")]).code, 70);
  assert.deepEqual(pickExit([mk(124, "timeout"), mk(71, "edit-deny")]), {
    code: 124,
    reason: "timeout",
  });
});

// ---- T5: check scripts and the runtime ------------------------------------

const TOOLS = {
  node: "/opt/rt/node/bin/node",
  bun: "/opt/rt/bun/bin/bun",
  pnpm: "/opt/rt/pnpm/bin/pnpm",
  npm: "/opt/rt/node/lib/node_modules/npm/bin/npm-cli.js",
};
const resolveAll = (tool) => TOOLS[tool] ?? null;
const pkgWith = (scripts) => ({ scripts });

test("T5: bun.lock and scripts.test run `bun run test` by the bun binary", () => {
  const plan = planCheckRun(
    "test",
    pkgWith({ test: "node --test" }),
    ["bun.lock"],
    resolveAll,
  );
  assert.deepEqual(plan, {
    ok: true,
    pm: "bun",
    scriptName: "test",
    argv: [TOOLS.bun, "run", "test"],
    tools: { bun: TOOLS.bun, node: TOOLS.node },
  });
});

test("T5: pnpm-lock.yaml without scripts.typecheck is 65", () => {
  const plan = planCheckRun(
    "typecheck",
    pkgWith({ test: "x" }),
    ["pnpm-lock.yaml"],
    resolveAll,
  );
  assert.equal(plan.ok, false);
  assert.equal(plan.ok === false && plan.code, 65);
});

test("T5: no lockfile runs npm by its resolved absolute path", () => {
  const plan = planCheckRun("lint", pkgWith({ lint: "x" }), [], resolveAll);
  assert.equal(plan.ok, true);
  assert.equal(plan.ok && plan.pm, "npm");
  assert.deepEqual(plan.ok && plan.argv, [TOOLS.npm, "run", "lint"]);
  assert.ok(plan.ok && plan.argv[0].startsWith("/"));
});

test("T5: fmt and fmt-diff both run the format script", () => {
  for (const command of ["fmt", "fmt-diff"]) {
    const plan = planCheckRun(
      command,
      pkgWith({ format: "x" }),
      ["pnpm-lock.yaml"],
      resolveAll,
    );
    assert.deepEqual(plan.ok && plan.argv, [TOOLS.pnpm, "run", "format"]);
  }
});

test("T5: lockfile precedence is bun, pnpm, npm", () => {
  assert.equal(detectPackageManager(["package-lock.json", "bun.lockb"]), "bun");
  assert.equal(
    detectPackageManager(["package-lock.json", "pnpm-lock.yaml"]),
    "pnpm",
  );
  assert.equal(detectPackageManager(["package-lock.json"]), "npm");
  assert.equal(detectPackageManager([]), "npm");
});

test("T5: an unresolvable package manager, or node for npm/pnpm, is 70", () => {
  const noBun = (tool) => (tool === "bun" ? null : (TOOLS[tool] ?? null));
  const a = planCheckRun("test", pkgWith({ test: "x" }), ["bun.lock"], noBun);
  assert.equal(a.ok === false && a.code, 70);
  const noNode = (tool) => (tool === "node" ? null : (TOOLS[tool] ?? null));
  const b = planCheckRun("test", pkgWith({ test: "x" }), [], noNode);
  assert.equal(b.ok === false && b.code, 70);
  // bun does not need node to start, so a missing node is not fatal there.
  const c = planCheckRun("test", pkgWith({ test: "x" }), ["bun.lock"], noNode);
  assert.equal(c.ok, true);
  assert.deepEqual(c.ok && c.tools, { bun: TOOLS.bun });
});

test("T5: package.json missing or without scripts is 65; scripts that are not strings are 65", () => {
  for (const pkg of [null, {}, { scripts: [] }, { scripts: { test: 1 } }]) {
    const plan = planCheckRun("test", pkg, ["bun.lock"], resolveAll);
    assert.equal(plan.ok === false && plan.code, 65, JSON.stringify(pkg));
  }
});

test("T1: offload-run.lint overrides the script that `lint` runs", () => {
  const pkg = {
    scripts: { lint: "a", "lint:offload": "b" },
    "offload-run": { lint: "lint:offload" },
  };
  const plan = planCheckRun("lint", pkg, ["bun.lock"], resolveAll);
  assert.equal(plan.ok && plan.scriptName, "lint:offload");
  assert.deepEqual(plan.ok && plan.argv, [TOOLS.bun, "run", "lint:offload"]);
});

test("T1: offload-run.lint naming a missing script is 65", () => {
  const pkg = { scripts: { lint: "a" }, "offload-run": { lint: "nope" } };
  const plan = planCheckRun("lint", pkg, ["bun.lock"], resolveAll);
  assert.equal(plan.ok, false);
  assert.equal(plan.ok === false && plan.code, 65);
  assert.match(plan.ok === false ? plan.reason : "", /scripts\.nope/);
});

test("T1: offload-run.lint that is not a string is 70", () => {
  const pkg = { scripts: { lint: "a" }, "offload-run": { lint: 1 } };
  const plan = planCheckRun("lint", pkg, ["bun.lock"], resolveAll);
  assert.equal(plan.ok, false);
  assert.equal(plan.ok === false && plan.code, 70);
});

test("T1: offload-run.format applies to fmt-diff and fmt", () => {
  const pkg = {
    scripts: { format: "f", "fmt:x": "x" },
    "offload-run": { format: "fmt:x" },
  };
  for (const command of ["fmt", "fmt-diff"]) {
    const plan = planCheckRun(command, pkg, ["bun.lock"], resolveAll);
    assert.equal(plan.ok && plan.scriptName, "fmt:x");
  }
});

test("T1: a non-object offload-run is ignored", () => {
  for (const v of ["x", [], null, 3]) {
    const pkg = { scripts: { lint: "a" }, "offload-run": v };
    const plan = planCheckRun("lint", pkg, ["bun.lock"], resolveAll);
    assert.equal(plan.ok && plan.scriptName, "lint", JSON.stringify(v));
  }
});

test("T1: keys other than the four check commands are ignored", () => {
  const pkg = {
    scripts: { test: "t", typecheck: "c", format: "f", lint: "l", x: "x" },
    "offload-run": { lint: "x", bogus: "x", grep: "x" },
  };
  const names = {};
  for (const c of ["test", "typecheck", "fmt", "fmt-diff", "lint"]) {
    const plan = planCheckRun(c, pkg, ["bun.lock"], resolveAll);
    names[c] = plan.ok && plan.scriptName;
  }
  assert.deepEqual(names, {
    test: "test",
    typecheck: "typecheck",
    fmt: "format",
    "fmt-diff": "format",
    lint: "x",
  });
});

test("T5: installDirOf and execEnvDirs name the dirs to show, once each", () => {
  assert.equal(installDirOf("/opt/rt/node/bin/node"), "/opt/rt/node");
  assert.equal(
    installDirOf("/opt/rt/node/lib/node_modules/npm/bin/npm-cli.js"),
    "/opt/rt/node/lib/node_modules/npm",
  );
  assert.equal(installDirOf("/opt/rt/standalone"), "/opt/rt");
  assert.deepEqual(
    execEnvDirs({
      node: TOOLS.node,
      npm: TOOLS.npm,
      bun: "/opt/rt/node/bin/bun",
    }),
    ["/opt/rt/node", "/opt/rt/node/lib/node_modules/npm"],
  );
});

test("T5: findOnPath returns the real file, skips directories and non-executables", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orc-path-")));
  try {
    const a = join(root, "a");
    const b = join(root, "b");
    mkdirSync(a);
    mkdirSync(b);
    mkdirSync(join(a, "tool"));
    writeFileSync(join(a, "plain"), "x", { mode: 0o644 });
    writeFileSync(join(b, "real"), "x", { mode: 0o755 });
    symlinkSync(join(b, "real"), join(a, "tool2"));
    assert.equal(findOnPath("tool", `${a}:${b}`), null);
    assert.equal(findOnPath("plain", `${a}:${b}`), null);
    assert.equal(findOnPath("tool2", `${a}:${b}`), join(b, "real"));
    assert.equal(findOnPath("real", `relative:${b}`), join(b, "real"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- T2: checks before anything starts ------------------------------------

const RULES = loadExposureRules();
assert.equal(RULES.ok, true);

/** A throwaway work tree: `files` maps a relative path to its content. */
function tree(files, links = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orc-tree-")));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  for (const [rel, target] of Object.entries(links)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    symlinkSync(target, join(root, rel));
  }
  return root;
}
const done = (root) => rmSync(root, { recursive: true, force: true });
const binds = (root) => planNodeModulesBinds(root);

test("T2: a node_modules that is a symlink to .git is refused", () => {
  const root = tree(
    { "package.json": "{}", ".git/config": "x" },
    {
      node_modules: ".git",
    },
  );
  try {
    const r = binds(root);
    assert.equal(r.ok, false);
    assert.match(r.reason, /node_modules/);
  } finally {
    done(root);
  }
});

test("T2: secret-looking names inside node_modules are not refused", () => {
  const root = tree({
    "package.json": "{}",
    "node_modules/foo/.env": "S=1",
    "node_modules/@x/sdk/lib/credentials.js": "x",
  });
  try {
    const r = binds(root);
    assert.deepEqual(r, { ok: true, binds: ["node_modules"] });
  } finally {
    done(root);
  }
});

test("T2: the root node_modules is bound when it is clean", () => {
  const root = tree({ "package.json": "{}", "node_modules/foo/index.js": "x" });
  try {
    assert.deepEqual(binds(root), { ok: true, binds: ["node_modules"] });
  } finally {
    done(root);
  }
});

test("T2: no node_modules means nothing to bind", () => {
  const root = tree({ "package.json": "{}" });
  try {
    assert.deepEqual(binds(root), { ok: true, binds: [] });
  } finally {
    done(root);
  }
});

test("T2: workspaces [packages/*] binds packages/a/node_modules, not undeclared ones", () => {
  const root = tree({
    "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
    "packages/a/package.json": "{}",
    "packages/a/node_modules/x/i.js": "x",
    "tools/x/package.json": "{}",
    "tools/x/node_modules/y/i.js": "x",
    "src/vendor/node_modules/z/i.js": "x",
  });
  try {
    assert.deepEqual(binds(root), {
      ok: true,
      binds: ["packages/a/node_modules"],
    });
  } finally {
    done(root);
  }
});

test("T2: workspaces {packages: [...]} gives the same result as the array form", () => {
  const files = {
    "packages/a/package.json": "{}",
    "packages/a/node_modules/x/i.js": "x",
  };
  const a = tree({
    ...files,
    "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
  });
  const b = tree({
    ...files,
    "package.json": JSON.stringify({
      workspaces: { packages: ["packages/*"] },
    }),
  });
  try {
    assert.deepEqual(binds(a), binds(b));
    assert.deepEqual(binds(b).binds, ["packages/a/node_modules"]);
  } finally {
    done(a);
    done(b);
  }
});

test("T2: pnpm-workspace.yaml packages with a ! exclusion, unioned with package.json", () => {
  const root = tree({
    "package.json": JSON.stringify({ workspaces: ["apps/*"] }),
    "pnpm-workspace.yaml":
      "packages:\n  - \"packages/*\"\n  - '!packages/legacy'\n",
    "packages/a/package.json": "{}",
    "packages/a/node_modules/i.js": "x",
    "packages/legacy/package.json": "{}",
    "packages/legacy/node_modules/i.js": "x",
    "apps/web/package.json": "{}",
    "apps/web/node_modules/i.js": "x",
  });
  try {
    const r = binds(root);
    assert.equal(r.ok, true);
    assert.deepEqual([...r.binds].sort(), [
      "apps/web/node_modules",
      "packages/a/node_modules",
    ]);
  } finally {
    done(root);
  }
});

test("T2: ! in package.json workspaces is an exclusion too, and ** matches any depth", () => {
  const root = tree({
    "package.json": JSON.stringify({ workspaces: ["libs/**", "!libs/old/*"] }),
    "libs/a/b/package.json": "{}",
    "libs/a/b/node_modules/i.js": "x",
    "libs/old/c/package.json": "{}",
    "libs/old/c/node_modules/i.js": "x",
  });
  try {
    assert.deepEqual(binds(root), {
      ok: true,
      binds: ["libs/a/b/node_modules"],
    });
  } finally {
    done(root);
  }
});

test("T2: a workspace pattern that leaves the tree is refused", () => {
  for (const pattern of ["../other/*", "/abs/*", "packages/../../x"]) {
    const root = tree({
      "package.json": JSON.stringify({ workspaces: [pattern] }),
    });
    try {
      const r = binds(root);
      assert.equal(r.ok, false, pattern);
    } finally {
      done(root);
    }
  }
});

test("T2: unreadable workspace declarations are refused", () => {
  const a = tree({ "package.json": "{not json" });
  const b = tree({ "package.json": JSON.stringify({ workspaces: 3 }) });
  const c = tree({
    "package.json": "{}",
    "pnpm-workspace.yaml": "packages:\n  - 'unclosed\n",
  });
  try {
    for (const r of [binds(a), binds(b), binds(c)]) assert.equal(r.ok, false);
  } finally {
    for (const r of [a, b, c]) done(r);
  }
});

test("T2: a declared workspace that is a symlink is refused, outside or inside the tree", () => {
  const outside = tree({
    "pkg/package.json": "{}",
    "pkg/node_modules/canary": "x",
  });
  try {
    for (const [name, target] of [
      ["a", join(outside, "pkg")],
      ["b", join("..", ".tmp", "x")],
      ["c", join("..", ".git")],
    ]) {
      const root = tree(
        {
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          ".tmp/x/package.json": "{}",
          ".git/package.json": "{}",
        },
        { [`packages/${name}`]: target },
      );
      try {
        const r = binds(root);
        assert.equal(r.ok, false, name);
        assert.match(r.reason, new RegExp(`packages/${name}`));
      } finally {
        done(root);
      }
    }
  } finally {
    done(outside);
  }
});

test("T2: a declared workspace in a read-denied place is refused", () => {
  const root = tree({
    "package.json": JSON.stringify({ workspaces: [".tmp/*"] }),
    ".tmp/x/package.json": "{}",
  });
  try {
    assert.equal(binds(root).ok, false);
  } finally {
    done(root);
  }
});

test("T2: a symlinked parent of a workspace is refused", () => {
  const root = tree(
    {
      "package.json": JSON.stringify({ workspaces: ["pk/*"] }),
      "real/a/package.json": "{}",
    },
    { pk: "real" },
  );
  try {
    assert.equal(binds(root).ok, false);
  } finally {
    done(root);
  }
});

test("T2: parsePnpmWorkspaceYaml reads block and flow lists", () => {
  assert.deepEqual(
    parsePnpmWorkspaceYaml(
      "packages:\n  - a/*\n  - 'b'  # c\n\ncatalog:\n  x: 1\n",
    ),
    ["a/*", "b"],
  );
  assert.deepEqual(parsePnpmWorkspaceYaml("packages: [\"a\", 'b']\n"), [
    "a",
    "b",
  ]);
  assert.deepEqual(parsePnpmWorkspaceYaml("catalog:\n  x: 1\n"), []);
  assert.equal(parsePnpmWorkspaceYaml("packages:\n  - 'x\n"), null);
});

const MOUNTINFO = (point) =>
  `36 1 8:1 / ${point} rw,relatime shared:1 - ext4 /dev/sda1 rw\n`;

test("T2: findMountsBelow finds mount points under the tree, not equal or unrelated", () => {
  const info = [
    MOUNTINFO("/"),
    MOUNTINFO("/work/repo"),
    MOUNTINFO("/work/repo/data"),
    MOUNTINFO("/work/repo2"),
    MOUNTINFO("/work/repo/with\\040space"),
    "garbage\n",
  ].join("");
  assert.deepEqual(findMountsBelow(info, "/work/repo"), [
    "/work/repo/data",
    "/work/repo/with space",
  ]);
  assert.deepEqual(
    findMountsBelow(MOUNTINFO("/proc") + MOUNTINFO("/"), "/work/repo"),
    [],
  );
});

function preflight(root, over = {}) {
  return runPreflight({
    root,
    kind: "check",
    mountinfo: MOUNTINFO("/") + MOUNTINFO("/proc"),
    rules: RULES,
    execDirs: [],
    ...over,
  });
}

test("T2: a mount below the tree is refused; unrelated mounts pass", () => {
  const root = tree({ "package.json": "{}" });
  try {
    const bad = preflight(root, { mountinfo: MOUNTINFO(`${root}/sub`) });
    assert.equal(bad.ok, false);
    assert.equal(bad.ok === false && bad.code, 70);
    assert.equal(preflight(root).ok, true);
  } finally {
    done(root);
  }
});

test("T2: a missing mountinfo or broken rules is refused (never a pass)", () => {
  const root = tree({ "package.json": "{}" });
  try {
    assert.equal(preflight(root, { mountinfo: null }).ok, false);
    assert.equal(
      preflight(root, {
        rules: { ok: false, reason: "exposure-rules.json を読めない" },
      }).ok,
      false,
    );
  } finally {
    done(root);
  }
});

test("T2: secret-looking names in the shown runtime dirs are not refused", () => {
  const root = tree({ "package.json": "{}" });
  const bunDir = tree({ "bin/bun": "x", "credentials.json": "{}" });
  const nodeDir = tree({
    "bin/node": "x",
    "lib/node_modules/npm/.npmrc": "",
  });
  try {
    assert.equal(preflight(root, { execDirs: [bunDir, nodeDir] }).ok, true);
  } finally {
    done(root);
    done(bunDir);
    done(nodeDir);
  }
});

test("T2: a tree under or around a shown host path is refused", () => {
  for (const hostRoot of [
    "/usr/src/x",
    "/etc/ssl/certs/x",
    "/opt/rt/node/work",
  ]) {
    const r = runPreflight({
      root: hostRoot,
      kind: "read",
      mountinfo: MOUNTINFO("/"),
      rules: RULES,
      execDirs: ["/opt/rt/node"],
    });
    assert.equal(r.ok, false, hostRoot);
    assert.match(r.reason, /見せる/);
  }
  // the tree contains a shown dir
  const r = runPreflight({
    root: "/opt/rt",
    kind: "read",
    mountinfo: MOUNTINFO("/"),
    rules: RULES,
    execDirs: ["/opt/rt/node"],
  });
  assert.equal(r.ok, false);
});

test("T2: hostExposurePaths lists /usr, the /etc items and the runtime dirs", () => {
  const paths = hostExposurePaths(["/opt/rt/node"]);
  assert.ok(paths.includes("/usr"));
  assert.ok(paths.includes("/etc/ssl"));
  assert.ok(paths.includes("/opt/rt/node"));
});

test("T2: read commands do not look at node_modules", () => {
  const root = tree({ "package.json": "{}", "node_modules/foo/.env": "S=1" });
  try {
    const r = preflight(root, { kind: "read" });
    assert.deepEqual(r, {
      ok: true,
      nodeModulesBinds: [],
      hostPaths: hostExposurePaths([]),
    });
  } finally {
    done(root);
  }
});

// ---- T3: the throwaway copy -----------------------------------------------

test("T3: parseGitFileList splits on NUL, drops empties and duplicates", () => {
  assert.deepEqual(parseGitFileList("a.ts\0b.ts\0a.ts\0\0dir/c.ts\0"), [
    "a.ts",
    "b.ts",
    "dir/c.ts",
  ]);
  assert.deepEqual(parseGitFileList(""), []);
});

test("T3: selectCopyPaths keeps source files and drops readDeny and .git", () => {
  assert.deepEqual(
    selectCopyPaths([
      "a.ts",
      "b.ts",
      ".env",
      ".tmp/n.md",
      ".git/config",
      "src/.env.local",
      "node_modules/x/i.js",
      "keys/server.pem",
      "src/ok.ts",
    ]),
    ["a.ts", "b.ts", "src/ok.ts"],
  );
});

function copyFixture(files, links = {}) {
  const root = tree(files, links);
  const dest = realpathSync(mkdtempSync(join(tmpdir(), "orc-dest-")));
  return { root, dest, cleanup: () => (done(root), done(dest)) };
}

test("T3: only the listed files are copied, with content and mode", () => {
  const fx = copyFixture({
    "a.ts": "A",
    "b.ts": "B",
    "dist/x.js": "X",
    ".env": "S",
  });
  try {
    chmodSync(join(fx.root, "a.ts"), 0o755);
    const r = copyWorktree(
      fx.root,
      fx.dest,
      selectCopyPaths(["a.ts", "b.ts", ".env"]),
    );
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.files, 2);
    assert.equal(readFileSync(join(fx.dest, "a.ts"), "utf8"), "A");
    assert.equal(readFileSync(join(fx.dest, "b.ts"), "utf8"), "B");
    assert.equal(lstatSync(join(fx.dest, "a.ts")).mode & 0o777, 0o755);
    for (const absent of ["dist/x.js", ".env", ".tmp"]) {
      assert.equal(existsSync(join(fx.dest, absent)), false, absent);
    }
  } finally {
    fx.cleanup();
  }
});

test("T3: a file with a hard link count of 2 refuses the whole copy (70)", () => {
  const fx = copyFixture({ "a.ts": "A", "x.txt": "X" });
  const other = realpathSync(mkdtempSync(join(tmpdir(), "orc-hl-")));
  try {
    linkSync(join(fx.root, "x.txt"), join(other, "twin"));
    const r = copyWorktree(fx.root, fx.dest, ["a.ts", "x.txt"]);
    assert.equal(r.ok, false);
    assert.equal(r.ok === false && r.code, 70);
    assert.match(r.reason, /x\.txt/);
    assert.equal(existsSync(join(fx.dest, "a.ts")), false, "nothing is copied");
  } finally {
    fx.cleanup();
    done(other);
  }
});

test("T3: an in-tree symlink is copied as a symlink; relative text is kept", () => {
  const fx = copyFixture(
    { "a.ts": "A", "src/b.ts": "B" },
    { link: "a.ts", "src/up": "../a.ts" },
  );
  try {
    const r = copyWorktree(fx.root, fx.dest, [
      "a.ts",
      "src/b.ts",
      "link",
      "src/up",
    ]);
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.symlinks, 2);
    assert.equal(lstatSync(join(fx.dest, "link")).isSymbolicLink(), true);
    assert.equal(readlinkSync(join(fx.dest, "link")), "a.ts");
    assert.equal(readlinkSync(join(fx.dest, "src/up")), "../a.ts");
  } finally {
    fx.cleanup();
  }
});

test("T3: an absolute in-tree symlink is rewritten relative to the link", () => {
  const fx = copyFixture({ "a.ts": "A" });
  try {
    symlinkSync(join(fx.root, "a.ts"), join(fx.root, "abs"));
    mkdirSync(join(fx.root, "d"));
    symlinkSync(join(fx.root, "a.ts"), join(fx.root, "d", "abs2"));
    const r = copyWorktree(fx.root, fx.dest, ["a.ts", "abs", "d/abs2"]);
    assert.equal(r.ok, true);
    assert.equal(readlinkSync(join(fx.dest, "abs")), "a.ts");
    assert.equal(readlinkSync(join(fx.dest, "d/abs2")), "../a.ts");
  } finally {
    fx.cleanup();
  }
});

test("T3: symlinks to the outside, broken ones and ones into readDeny are skipped, not refused", () => {
  const fx = copyFixture(
    { "a.ts": "A", ".env": "S" },
    {
      out: "/etc/hostname",
      broken: "nowhere",
      secret: ".env",
    },
  );
  try {
    const r = copyWorktree(fx.root, fx.dest, [
      "a.ts",
      "out",
      "broken",
      "secret",
    ]);
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.files, 1);
    assert.equal(r.ok && r.symlinks, 0);
    for (const gone of ["out", "broken", "secret"]) {
      assert.equal(existsSync(join(fx.dest, gone)), false, gone);
      assert.equal(lstatSync(join(fx.dest, "a.ts")).isFile(), true);
    }
    assert.deepEqual(r.ok && r.skipped.map((s) => s.path).sort(), [
      "broken",
      "out",
      "secret",
    ]);
  } finally {
    fx.cleanup();
  }
});

test("T3: a listed path under a directory that is now a symlink out of the tree is skipped", () => {
  const outside = tree({ "a.ts": "OUT" });
  const fx = copyFixture({ "ok.ts": "OK" }, { src: outside });
  try {
    const r = copyWorktree(fx.root, fx.dest, [
      "ok.ts",
      "src/a.ts",
      "gone/missing.ts",
    ]);
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.files, 1);
    assert.equal(existsSync(join(fx.dest, "src")), false);
  } finally {
    fx.cleanup();
    done(outside);
  }
});

test("T3: more files or bytes than the limit refuses the copy (70)", () => {
  const fx = copyFixture({ "a.ts": "AAAA", "b.ts": "BBBB", "c.ts": "CCCC" });
  try {
    const list = ["a.ts", "b.ts", "c.ts"];
    const tooMany = copyWorktree(fx.root, fx.dest, list, {
      maxFiles: 2,
      maxBytes: 1e6,
    });
    assert.equal(tooMany.ok === false && tooMany.code, 70);
    const tooBig = copyWorktree(fx.root, fx.dest, list, {
      maxFiles: 10,
      maxBytes: 11,
    });
    assert.equal(tooBig.ok === false && tooBig.code, 70);
    const exact = copyWorktree(fx.root, fx.dest, list, {
      maxFiles: 3,
      maxBytes: 12,
    });
    assert.equal(exact.ok, true);
    assert.deepEqual(DEFAULT_COPY_LIMITS, {
      maxFiles: 20000,
      maxBytes: 256 * 1024 * 1024,
    });
  } finally {
    fx.cleanup();
  }
});

test("T3: a tracked file that was deleted from the tree is skipped", () => {
  const fx = copyFixture({ "a.ts": "A" });
  try {
    const r = copyWorktree(fx.root, fx.dest, ["a.ts", "deleted.ts"]);
    assert.equal(r.ok, true);
    assert.equal(r.ok && r.files, 1);
  } finally {
    fx.cleanup();
  }
});

// ---- T4: limits, bwrap arguments, outcomes ---------------------------------

const BWRAP_BASE = {
  mode: "check",
  stage: "/host/stage",
  material: "/host/copy",
  root: "/real/tree",
  execPaths: ["/opt/rt/bun"],
  etcItems: ["ssl", "passwd"],
  topLinks: { bin: "usr/bin", lib: "usr/lib" },
  nodeModules: [],
  uid: 1000,
  gid: 1000,
  lang: "C.UTF-8",
  toolBinDirs: ["/opt/rt/bun/bin"],
  command: ["/opt/rt/bun/bin/bun", "run", "test"],
  limits: DEFAULT_LIMITS,
};

test("T4: a tmpfs gets nr_inodes = files + 1 and a byte size", () => {
  assert.equal(
    tmpfsOptions({ bytes: 10485760, files: 100 }),
    "size=10485760,nr_inodes=101,mode=0700,nosuid,nodev",
  );
});

test("T4: prlimit carries processes, file size and open files; core is a soft limit only; no RLIMIT_DATA", () => {
  const args = prlimitArgs({
    ...DEFAULT_LIMITS,
    maxProcesses: 20,
    maxFileBytes: 1048576,
    maxOpenFiles: 64,
  });
  for (const a of ["--nproc=20", "--fsize=1048576", "--nofile=64"]) {
    assert.ok(args.includes(a), a);
  }
  assert.ok(!args.some((a) => a.startsWith("--data")), args.join(" "));
  // "0:" sets the soft limit only; "0" would set the hard limit to 0 too
  assert.ok(args.includes("--core=0:"));
  assert.ok(!args.includes("--core=0"));
  assert.equal("maxDataBytes" in DEFAULT_LIMITS, false);
  assert.equal(typeof DEFAULT_LIMITS.memoryMaxBytes, "number");
});

test("T4: the launch chain runs inside a systemd user scope with the memory limit", () => {
  const { exe, args } = wrapInMemoryScope({
    systemdRun: "/usr/bin/systemd-run",
    memoryMaxBytes: 67108864,
    command: {
      exe: "/usr/bin/setpriv",
      args: ["--pdeathsig=kill", "x; y"],
    },
  });
  assert.equal(exe, "/usr/bin/systemd-run");
  assert.deepEqual(args, [
    "--user",
    "--scope",
    "--quiet",
    "--expand-environment=no",
    "--collect",
    "-p",
    "MemoryMax=67108864",
    "-p",
    "MemorySwapMax=0",
    "-p",
    "OOMPolicy=kill",
    "--",
    "/usr/bin/setpriv",
    "--pdeathsig=kill",
    "x; y",
  ]);
});

test("T4: pnpm_config_pm_on_fail=ignore is set for pnpm only", () => {
  const envOf = (args) => {
    const out = {};
    args.forEach((a, i) => {
      if (a === "--setenv") out[args[i + 1]] = args[i + 2];
    });
    return out;
  };
  const pnpm = envOf(buildBwrapArgs({ ...BWRAP_BASE, packageManager: "pnpm" }));
  assert.equal(pnpm.pnpm_config_pm_on_fail, "ignore");
  for (const pm of ["bun", "npm", null, undefined]) {
    const env = envOf(buildBwrapArgs({ ...BWRAP_BASE, packageManager: pm }));
    assert.ok(!("pnpm_config_pm_on_fail" in env), String(pm));
    assert.deepEqual(Object.keys(env).sort(), [
      "HOME",
      "LANG",
      "PATH",
      "TMPDIR",
    ]);
  }
  assert.deepEqual(Object.keys(pnpm).sort(), [
    "HOME",
    "LANG",
    "PATH",
    "TMPDIR",
    "pnpm_config_pm_on_fail",
  ]);
});

test("T4: a check run's bwrap arguments hide the real tree and keep the isolation flags", () => {
  const args = buildBwrapArgs(BWRAP_BASE);
  for (const flag of [
    "--unshare-all",
    "--clearenv",
    "--die-with-parent",
    "--new-session",
    "--disable-userns",
    "--assert-userns-disabled",
  ]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.ok(!args.some((a) => a.includes("/real/tree")));
  // the writable work area is the tmpfs mount point, not the material
  const i = args.indexOf("--bind");
  assert.deepEqual(args.slice(i, i + 3), [
    "--bind",
    "/host/stage/work",
    "/work",
  ]);
  assert.ok(!args.includes("/host/copy"));
  // the command runs under prlimit, after the environment
  const cmd = args.indexOf("/opt/rt/bun/bin/bun");
  assert.ok(args.indexOf("/usr/bin/prlimit") < cmd);
  assert.ok(args.indexOf("--setenv") < args.indexOf("/usr/bin/prlimit"));
  assert.deepEqual(args.slice(cmd), ["/opt/rt/bun/bin/bun", "run", "test"]);
});

test("T4: modules directories are bound read-only at the same relative place", () => {
  const args = buildBwrapArgs({
    ...BWRAP_BASE,
    nodeModules: ["node_modules", "packages/a/node_modules"],
  });
  for (const nm of ["node_modules", "packages/a/node_modules"]) {
    const i = args.findIndex(
      (a, k) => a === `/real/tree/${nm}` && args[k - 1] === "--ro-bind",
    );
    assert.ok(i > 0, nm);
    assert.equal(args[i + 1], `/work/${nm}`);
  }
  // the only places that name the real tree are those two sources
  assert.equal(args.filter((a) => a.includes("/real/tree")).length, 2);
});

test("T4: a read run binds no dependency directory and shows the copy read-only", () => {
  const args = buildBwrapArgs({
    ...BWRAP_BASE,
    mode: "read",
    nodeModules: ["node_modules"],
    command: ["/usr/bin/grep", "-rn", "foo", "."],
  });
  assert.ok(!args.some((a) => a.includes("node_modules")));
  const i = args.indexOf("/host/copy");
  assert.deepEqual(args.slice(i - 1, i + 2), [
    "--ro-bind",
    "/host/copy",
    "/work",
  ]);
  assert.ok(!args.includes("/host/stage/work"));
});

test("T4: only the listed /etc items and runtime paths are shown", () => {
  const args = buildBwrapArgs(BWRAP_BASE);
  const etc = args.filter((a) => a.startsWith("/etc"));
  assert.deepEqual([...new Set(etc)].sort(), ["/etc/passwd", "/etc/ssl"]);
  assert.ok(args.includes("/opt/rt/bun"));
});

test("T4: the sandbox PATH starts with the copy's .bin directory for a check run", () => {
  assert.equal(
    buildSandboxPath("check", ["/opt/rt/bun/bin"]),
    "/work/node_modules/.bin:/opt/rt/bun/bin:/usr/bin:/bin",
  );
  assert.equal(buildSandboxPath("read", ["/opt/rt/bun/bin"]), "/usr/bin:/bin");
});

test("T4: the launcher takes every variable part as an argument, not as script text", () => {
  const evil = "/stage; touch /pwned";
  const { exe, args } = buildLauncherArgv({
    setpriv: "/usr/bin/setpriv",
    unshare: "/usr/bin/unshare",
    sh: "/usr/bin/sh",
    bwrap: "/usr/bin/bwrap",
    stage: evil,
    material: "/copy",
    workOptions: "size=1,nr_inodes=2",
    homeOptions: "h",
    tmpOptions: "t",
    bwrapArgs: ["--unshare-all", "x; y"],
  });
  assert.equal(exe, "/usr/bin/setpriv");
  assert.ok(args.includes("--pdeathsig=kill"));
  assert.ok(args.includes("--map-root-user"));
  const scriptAt = args.indexOf(LAUNCHER_SCRIPT);
  assert.ok(scriptAt > 0);
  assert.ok(!LAUNCHER_SCRIPT.includes("pwned"));
  assert.deepEqual(args.slice(scriptAt + 1, scriptAt + 3), ["sh", evil]);
  assert.deepEqual(args.slice(-2), ["--unshare-all", "x; y"]);
});

test("T4: the status pipe is read for setup failures, start, exit code and full tmpfs", () => {
  const text = [
    "offload-run-setup-failed: mount-tmp",
    '{ "child-pid": 12, "pid-namespace": 4 }',
    '{ "exit-code": 3 }',
    "offload-run-note: tmpfs-full work",
    "offload-run-note: tmpfs-full tmp",
  ].join("\n");
  assert.deepEqual(parseSandboxStatus(text), {
    setupFailed: "mount-tmp",
    started: true,
    exitCode: 3,
    fullTmpfs: ["work", "tmp"],
  });
  assert.deepEqual(parseSandboxStatus(""), {
    setupFailed: null,
    started: false,
    exitCode: null,
    fullTmpfs: [],
  });
});

test("T4: the earliest stop reason wins; at the same time it is timeout", () => {
  assert.equal(pickStopReason([]), null);
  assert.equal(
    pickStopReason([
      { reason: "timeout", at: 5 },
      { reason: "output-cap", at: 3 },
    ]),
    "output-cap",
  );
  for (const events of [
    [
      { reason: "output-cap", at: 4 },
      { reason: "timeout", at: 4 },
    ],
    [
      { reason: "timeout", at: 4 },
      { reason: "output-cap", at: 4 },
    ],
  ]) {
    assert.equal(pickStopReason(events), "timeout");
  }
});

const STARTED = {
  setupFailed: null,
  started: true,
  exitCode: 0,
  fullTmpfs: [],
};

test("T4: a stop is 124 with its reason even when the script exited 0", () => {
  for (const stop of ["timeout", "output-cap"]) {
    const d = decideOutcome({
      mode: "check",
      status: STARTED,
      launcherExit: 0,
      stop,
    });
    assert.deepEqual(d.result, { code: 124, reason: stop });
  }
});

test("T4: a failing check script is 1; a signal-looking status names the signal", () => {
  const failed = decideOutcome({
    mode: "check",
    status: { ...STARTED, exitCode: 2 },
    launcherExit: 2,
    stop: null,
  });
  assert.deepEqual(failed.result, { code: 1, reason: "check-failed" });
  assert.match(failed.messages.join("\n"), /終了コード: 2/);
  const killed = decideOutcome({
    mode: "check",
    status: { ...STARTED, exitCode: 128 + 25 },
    launcherExit: 153,
    stop: null,
  });
  assert.equal(killed.result.code, 1);
  assert.match(killed.messages.join("\n"), /SIGXFSZ/);
  assert.equal(signalNameOf(153), "SIGXFSZ");
  assert.equal(signalNameOf(2), null);
});

test("T4: a read run passes the command's exit code through, 124 included", () => {
  for (const code of [0, 1, 2, 124]) {
    const d = decideOutcome({
      mode: "read",
      status: { ...STARTED, exitCode: code },
      launcherExit: code,
      stop: null,
    });
    assert.deepEqual(d.result, { code, reason: "passthrough" });
  }
});

test("T4: a setup failure or a sandbox that never started is 70", () => {
  const failed = decideOutcome({
    mode: "check",
    status: {
      ...STARTED,
      setupFailed: "mount-work",
      started: false,
      exitCode: null,
    },
    launcherExit: 70,
    stop: null,
  });
  assert.deepEqual(failed.result, { code: 70, reason: "rejected" });
  const never = decideOutcome({
    mode: "read",
    status: { ...STARTED, started: false, exitCode: null },
    launcherExit: 1,
    stop: null,
  });
  assert.deepEqual(never.result, { code: 70, reason: "rejected" });
});

test("T4: a full tmpfs adds the note and never changes the code", () => {
  for (const [exitCode, expected] of [
    [0, { code: 0, reason: "pass" }],
    [3, { code: 1, reason: "check-failed" }],
  ]) {
    const d = decideOutcome({
      mode: "check",
      status: { ...STARTED, exitCode, fullTmpfs: ["tmp"] },
      launcherExit: exitCode,
      stop: null,
    });
    assert.deepEqual(d.result, expected);
    assert.deepEqual(d.notes, ["tmpfs-full"]);
  }
});

test("T4: an OOM stop is 1 with the oom note, whatever the script's own result was", () => {
  // the whole scope was killed: the launcher died of a signal nobody here sent
  for (const launcherSignal of ["SIGKILL", "SIGTERM"]) {
    for (const mode of ["check", "read"]) {
      for (const started of [true, false]) {
        const d = decideOutcome({
          mode,
          status: { ...STARTED, started, exitCode: null },
          launcherExit: null,
          launcherSignal,
          stop: null,
        });
        assert.deepEqual(d.result, { code: 1, reason: "check-failed" });
        assert.deepEqual(d.notes, ["oom"]);
      }
    }
  }
  // a script that reported 0 before the signal arrived is still 1
  const zero = decideOutcome({
    mode: "check",
    status: { ...STARTED, exitCode: 0 },
    launcherExit: null,
    launcherSignal: "SIGKILL",
    stop: null,
  });
  assert.equal(zero.result.code, 1);
  // both notes can be on the line
  const both = decideOutcome({
    mode: "check",
    status: { ...STARTED, fullTmpfs: ["tmp"] },
    launcherExit: null,
    launcherSignal: "SIGKILL",
    stop: null,
  });
  assert.deepEqual(both.notes, ["tmpfs-full", "oom"]);
});

test("T4: setup failure and offload-run's own stops outrank an OOM", () => {
  const stop = decideOutcome({
    mode: "check",
    status: STARTED,
    launcherExit: null,
    launcherSignal: "SIGKILL",
    stop: "timeout",
  });
  assert.deepEqual(stop.result, { code: 124, reason: "timeout" });
  const setup = decideOutcome({
    mode: "check",
    status: { ...STARTED, setupFailed: "mount-tmp", started: false },
    launcherExit: null,
    launcherSignal: "SIGKILL",
    stop: null,
  });
  assert.equal(setup.result.code, 70);
});

test("T4: a launcher that exited by itself without a start report (systemd-run failed) is 70, not an OOM", () => {
  const d = decideOutcome({
    mode: "check",
    status: { ...STARTED, started: false, exitCode: null },
    launcherExit: 1,
    launcherSignal: null,
    stop: null,
  });
  assert.deepEqual(d.result, { code: 70, reason: "rejected" });
  assert.deepEqual(d.notes, []);
  // some other signal is not read as an OOM
  const other = decideOutcome({
    mode: "check",
    status: { ...STARTED, started: false, exitCode: null },
    launcherExit: null,
    launcherSignal: "SIGSEGV",
    stop: null,
  });
  assert.equal(other.result.code, 70);
});

test("T1: the result line carries oom and tmpfs-full together and a reader keeps both", () => {
  assert.equal(
    formatResultLine(1, "check-failed", ["tmpfs-full", "oom"]),
    "offload-run: 1 check-failed tmpfs-full oom",
  );
  assert.deepEqual(parseResultLine("x\noffload-run: 1 check-failed oom\n"), {
    code: 1,
    reason: "check-failed",
    notes: ["oom"],
  });
});

test("T4: a timeout that coincides with an editDeny change is 124", () => {
  assert.deepEqual(
    pickExit([
      { code: 71, reason: "edit-deny" },
      { code: 124, reason: "timeout" },
    ]),
    { code: 124, reason: "timeout" },
  );
});

// ---- T6: fmt results, edit-deny, write-back --------------------------------

import {
  applyWriteBack,
  buildWriteBackBwrapArgs,
  decideFmtResult,
  diffSnapshots,
  findProtectedPaths,
  looksBinary,
  planWriteBack,
  snapshotTree,
} from "../home/dot_local/share/delegation/offload-run-core.ts";
import { execFileSync } from "node:child_process";

function tmpTree(files = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orc6-")));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const snap = (dir) => {
  const r = snapshotTree(dir);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.entries;
};

test("T6: a snapshot hashes files, keeps symlinks as text and never follows them", () => {
  const t = tmpTree({ "a.ts": "A", "src/b.ts": "B" });
  try {
    symlinkSync("/etc/hostname", join(t.dir, "leak.txt"));
    execFileSync("mkfifo", [join(t.dir, "pipe")]);
    const s = snap(t.dir);
    assert.equal(s.get("a.ts").kind, "file");
    assert.match(s.get("a.ts").sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(s.get("leak.txt"), {
      kind: "symlink",
      target: "/etc/hostname",
    });
    assert.equal(s.get("pipe").kind, "other");
    assert.equal(s.get("src").kind, "dir");
    assert.equal(s.get("src/b.ts").kind, "file");
  } finally {
    t.cleanup();
  }
});

test("T6: a snapshot does not descend into a symlink to a directory", () => {
  const t = tmpTree({ "real/x.ts": "X" });
  try {
    symlinkSync("real", join(t.dir, "alias"));
    const s = snap(t.dir);
    assert.equal(s.get("alias").kind, "symlink");
    assert.equal(s.has("alias/x.ts"), false);
  } finally {
    t.cleanup();
  }
});

test("T6: the diff names modified, created and deleted files; a mode change and empty directories are not changes", () => {
  const before = tmpTree({ "a.ts": "a", "gone.ts": "g", "same.ts": "s" });
  const after = tmpTree({ "a.ts": "a2", "new/b.ts": "b", "same.ts": "s" });
  try {
    mkdirSync(join(after.dir, "node_modules"));
    chmodSync(join(after.dir, "same.ts"), 0o755);
    const changes = diffSnapshots(snap(before.dir), snap(after.dir));
    assert.deepEqual(
      changes.map((c) => [c.path, c.kind]),
      [
        ["a.ts", "modified"],
        ["gone.ts", "deleted"],
        ["new/b.ts", "created"],
      ],
    );
  } finally {
    before.cleanup();
    after.cleanup();
  }
});

test("T6: a symlink, a fifo or a file turned into a symlink is unsupported and never read", () => {
  const before = tmpTree({ "a.ts": "a", "keep.ts": "k" });
  const after = tmpTree({ "keep.ts": "k" });
  try {
    symlinkSync("/etc/hostname", join(after.dir, "leak.txt"));
    symlinkSync("/etc/hostname", join(after.dir, "a.ts"));
    execFileSync("mkfifo", [join(after.dir, "pipe")]);
    const changes = diffSnapshots(snap(before.dir), snap(after.dir));
    assert.deepEqual(
      changes.map((c) => [c.path, c.kind]),
      [
        ["a.ts", "unsupported"],
        ["leak.txt", "unsupported"],
        ["pipe", "unsupported"],
      ],
    );
    assert.ok(!JSON.stringify(changes).includes("localhost"));
  } finally {
    before.cleanup();
    after.cleanup();
  }
});

test("T6: an unchanged symlink is no change; a retargeted one is unsupported", () => {
  const before = tmpTree({ "t.ts": "t" });
  const after = tmpTree({ "t.ts": "t" });
  try {
    symlinkSync("t.ts", join(before.dir, "l1"));
    symlinkSync("t.ts", join(before.dir, "l2"));
    symlinkSync("t.ts", join(after.dir, "l1"));
    symlinkSync("other", join(after.dir, "l2"));
    const changes = diffSnapshots(snap(before.dir), snap(after.dir));
    assert.deepEqual(
      changes.map((c) => [c.path, c.kind]),
      [["l2", "unsupported"]],
    );
  } finally {
    before.cleanup();
    after.cleanup();
  }
});

const change = (path, kind, extra = {}) => ({
  path,
  kind,
  ...(kind === "modified"
    ? {
        beforeSha: "b".repeat(64),
        after: { sha256: "a".repeat(64), mode: 0o644, size: 1 },
      }
    : {}),
  ...(kind === "created"
    ? { after: { sha256: "a".repeat(64), mode: 0o644, size: 1 } }
    : {}),
  ...(kind === "unsupported" ? { reason: "x" } : {}),
  ...extra,
});

test("T6: a changed package.json or a new workflow file is an edit-deny change and nothing is planned to be written", () => {
  for (const changes of [
    [change("a.ts", "modified"), change("package.json", "modified")],
    [change("a.ts", "modified"), change(".github/workflows/x.yml", "created")],
    [change("a.ts", "modified"), change(".env", "deleted")],
    [change("a.ts", "modified"), change("sub/package.json", "unsupported")],
  ]) {
    const plan = planWriteBack(changes);
    assert.ok(plan.editDenied.length > 0, JSON.stringify(changes));
    assert.deepEqual(plan.ops, []);
  }
});

test("T6: a plain format result becomes write operations; deletes and unsupported changes are reported, not written", () => {
  const plan = planWriteBack([
    change("a.ts", "modified"),
    change("b.ts", "created"),
    change("gone.ts", "deleted"),
    change("leak.txt", "unsupported", { reason: "新しい symlink" }),
  ]);
  assert.deepEqual(plan.editDenied, []);
  assert.deepEqual(
    plan.ops.map((o) => [o.path, o.op]),
    [
      ["a.ts", "replace"],
      ["b.ts", "create"],
    ],
  );
  assert.deepEqual(
    plan.skipped.map((s) => s.path),
    ["gone.ts", "leak.txt"],
  );
});

test("T6: 124 wins over 71; 71 over 72; nothing to report is 0", () => {
  assert.deepEqual(
    decideFmtResult({
      editDenied: ["package.json"],
      skipped: [{ path: "x", reason: "r" }],
    }),
    { code: 71, reason: "edit-deny" },
  );
  assert.deepEqual(
    decideFmtResult({ editDenied: [], skipped: [{ path: "x", reason: "r" }] }),
    { code: 72, reason: "incomplete" },
  );
  assert.deepEqual(decideFmtResult({ editDenied: [], skipped: [] }), {
    code: 0,
    reason: "pass",
  });
});

function opsFor(before, after, names) {
  const changes = diffSnapshots(snap(before), snap(after));
  const plan = planWriteBack(changes);
  assert.deepEqual(plan.editDenied, []);
  assert.deepEqual(
    plan.ops.map((o) => o.path),
    names ?? plan.ops.map((o) => o.path),
  );
  return plan.ops;
}

test("T6: write-back replaces the file through a new inode and keeps its mode", () => {
  const root = tmpTree({ "a.ts": "a  =1" });
  const before = tmpTree({ "a.ts": "a  =1" });
  const out = tmpTree({ "a.ts": "a = 1\n" });
  try {
    chmodSync(join(root.dir, "a.ts"), 0o750);
    const ino = lstatSync(join(root.dir, "a.ts")).ino;
    const r = applyWriteBack({
      root: root.dir,
      outDir: out.dir,
      ops: opsFor(before.dir, out.dir),
    });
    assert.deepEqual(r, { written: ["a.ts"], skipped: [] });
    assert.equal(readFileSync(join(root.dir, "a.ts"), "utf8"), "a = 1\n");
    assert.notEqual(lstatSync(join(root.dir, "a.ts")).ino, ino);
    assert.equal(lstatSync(join(root.dir, "a.ts")).mode & 0o777, 0o750);
    assert.deepEqual(
      execFileSync("ls", ["-A", root.dir]).toString().trim().split("\n"),
      ["a.ts"],
    );
  } finally {
    root.cleanup();
    before.cleanup();
    out.cleanup();
  }
});

test("T6: a file changed in the tree since the copy is not overwritten; the others are written", () => {
  const root = tmpTree({ "a.ts": "a", "b.ts": "b" });
  const before = tmpTree({ "a.ts": "a", "b.ts": "b" });
  const out = tmpTree({ "a.ts": "A", "b.ts": "B" });
  try {
    const ops = opsFor(before.dir, out.dir);
    writeFileSync(join(root.dir, "a.ts"), "edited meanwhile");
    const r = applyWriteBack({ root: root.dir, outDir: out.dir, ops });
    assert.deepEqual(r.written, ["b.ts"]);
    assert.equal(r.skipped.length, 1);
    assert.equal(r.skipped[0].path, "a.ts");
    assert.match(r.skipped[0].reason, /作業ツリー/);
    assert.equal(
      readFileSync(join(root.dir, "a.ts"), "utf8"),
      "edited meanwhile",
    );
    assert.equal(readFileSync(join(root.dir, "b.ts"), "utf8"), "B");
  } finally {
    root.cleanup();
    before.cleanup();
    out.cleanup();
  }
});

test("T6: a file with hard link count 2 in the tree is not replaced", () => {
  const root = tmpTree({ "a.ts": "a" });
  const side = tmpTree({});
  const before = tmpTree({ "a.ts": "a" });
  const out = tmpTree({ "a.ts": "A" });
  try {
    linkSync(join(root.dir, "a.ts"), join(side.dir, "twin"));
    const r = applyWriteBack({
      root: root.dir,
      outDir: out.dir,
      ops: opsFor(before.dir, out.dir),
    });
    assert.deepEqual(r.written, []);
    assert.match(r.skipped[0].reason, /ハードリンク/);
    assert.equal(readFileSync(join(side.dir, "twin"), "utf8"), "a");
  } finally {
    root.cleanup();
    side.cleanup();
    before.cleanup();
    out.cleanup();
  }
});

test("T6: a created file never overwrites one that appeared in the tree meanwhile", () => {
  const root = tmpTree({});
  const before = tmpTree({});
  const out = tmpTree({ "b.ts": "from format" });
  try {
    const ops = opsFor(before.dir, out.dir);
    writeFileSync(join(root.dir, "b.ts"), "made meanwhile");
    const r = applyWriteBack({ root: root.dir, outDir: out.dir, ops });
    assert.deepEqual(r.written, []);
    assert.equal(r.skipped[0].path, "b.ts");
    assert.equal(
      readFileSync(join(root.dir, "b.ts"), "utf8"),
      "made meanwhile",
    );
  } finally {
    root.cleanup();
    before.cleanup();
    out.cleanup();
  }
});

test("T6: a created file in a new directory makes the directory", () => {
  const root = tmpTree({});
  const before = tmpTree({});
  const out = tmpTree({ "new/deep/b.ts": "B" });
  try {
    const r = applyWriteBack({
      root: root.dir,
      outDir: out.dir,
      ops: opsFor(before.dir, out.dir),
    });
    assert.deepEqual(r.written, ["new/deep/b.ts"]);
    assert.equal(readFileSync(join(root.dir, "new/deep/b.ts"), "utf8"), "B");
  } finally {
    root.cleanup();
    before.cleanup();
    out.cleanup();
  }
});

test("T6: a parent that is now a symlink out of the tree is not written through", () => {
  const root = tmpTree({});
  const outside = tmpTree({ "a.ts": "a" });
  const before = tmpTree({ "src/a.ts": "a" });
  const out = tmpTree({ "src/a.ts": "A" });
  try {
    const ops = opsFor(before.dir, out.dir);
    symlinkSync(outside.dir, join(root.dir, "src"));
    const r = applyWriteBack({ root: root.dir, outDir: out.dir, ops });
    assert.deepEqual(r.written, []);
    assert.match(r.skipped[0].reason, /親/);
    assert.equal(readFileSync(join(outside.dir, "a.ts"), "utf8"), "a");
  } finally {
    root.cleanup();
    outside.cleanup();
    before.cleanup();
    out.cleanup();
  }
});

test("T6: a source whose bytes differ from the recorded hash is not written", () => {
  const root = tmpTree({ "a.ts": "a" });
  const before = tmpTree({ "a.ts": "a" });
  const out = tmpTree({ "a.ts": "A" });
  try {
    const ops = opsFor(before.dir, out.dir);
    writeFileSync(join(out.dir, "a.ts"), "tampered");
    const r = applyWriteBack({ root: root.dir, outDir: out.dir, ops });
    assert.deepEqual(r.written, []);
    assert.equal(readFileSync(join(root.dir, "a.ts"), "utf8"), "a");
  } finally {
    root.cleanup();
    before.cleanup();
    out.cleanup();
  }
});

test("T6: the parent hook runs after the parent check and before the write", () => {
  const root = tmpTree({ "src/a.ts": "a" });
  const outside = tmpTree({});
  const before = tmpTree({ "src/a.ts": "a" });
  const out = tmpTree({ "src/a.ts": "A" });
  try {
    const ops = opsFor(before.dir, out.dir);
    // swapping the parent after the check: this in-process run has no bwrap
    // around it, which is why the write-back runs in one in production.
    const seen = [];
    applyWriteBack({
      root: root.dir,
      outDir: out.dir,
      ops,
      hooks: { afterParentCheck: (p) => seen.push(p) },
    });
    assert.deepEqual(seen, ["src/a.ts"]);
  } finally {
    root.cleanup();
    outside.cleanup();
    before.cleanup();
    out.cleanup();
  }
});

test("T6: protected paths are the existing edit-deny files and directories, not symlinks and not their children", () => {
  const t = tmpTree({
    "a.ts": "a",
    "package.json": "{}",
    "sub/package.json": "{}",
    ".github/workflows/ci.yml": "y",
    ".github/CODEOWNERS": "o",
    ".env": "S=1",
    "src/ok.ts": "k",
  });
  try {
    mkdirSync(join(t.dir, ".git"));
    writeFileSync(join(t.dir, ".git/config"), "c");
    symlinkSync("/etc/hostname", join(t.dir, "link.env"));
    const found = findProtectedPaths(t.dir).sort();
    assert.deepEqual(found, [
      ".env",
      ".git",
      ".github",
      "package.json",
      "sub/package.json",
    ]);
  } finally {
    t.cleanup();
  }
});

test("T6: the write-back bwrap shows only the tree read-write, then the protected paths read-only", () => {
  const args = buildWriteBackBwrapArgs({
    root: "/w/repo",
    outDir: "/h/out",
    protectedPaths: [".git", "package.json"],
    runtimeDir: "/rt/node",
    moduleDir: "/h/mod",
    topLinks: { bin: "usr/bin" },
    command: ["/rt/node/bin/node", "-e", "code"],
  });
  const text = args.join(" ");
  for (const flag of [
    "--unshare-all",
    "--clearenv",
    "--disable-userns",
    "--assert-userns-disabled",
    "--die-with-parent",
  ]) {
    assert.ok(args.includes(flag), flag);
  }
  assert.ok(text.includes("--bind /w/repo /w/repo"));
  const rw = text.indexOf("--bind /w/repo /w/repo");
  assert.ok(text.indexOf("--ro-bind /w/repo/.git /w/repo/.git") > rw);
  assert.ok(
    text.indexOf("--ro-bind /w/repo/package.json /w/repo/package.json") > rw,
  );
  assert.ok(text.includes("--ro-bind /h/out /out"));
  assert.ok(text.includes("--ro-bind /h/mod /mod"));
  assert.ok(text.indexOf("--ro-bind /rt/node /rt/node") > rw);
  assert.ok(!/\s\/home\s|--bind \/(home|root|etc)\b/.test(text));
  assert.deepEqual(args.slice(-3), ["/rt/node/bin/node", "-e", "code"]);
});

test("T6: the launcher copies the work area out only when asked, and only after the sandbox is gone", () => {
  const { args } = buildLauncherArgv({
    setpriv: "/usr/bin/setpriv",
    unshare: "/usr/bin/unshare",
    sh: "/usr/bin/sh",
    bwrap: "/usr/bin/bwrap",
    stage: "/s",
    material: "/copy",
    workOptions: "w",
    homeOptions: "h",
    tmpOptions: "t",
    outDir: "/out dir",
    bwrapArgs: ["--unshare-all"],
  });
  const at = args.indexOf("/usr/bin/bwrap");
  assert.equal(args[at + 1], "/out dir");
  assert.ok(LAUNCHER_SCRIPT.includes('cp -a "$STAGE/work/." "$OUT/"'));
  assert.ok(
    LAUNCHER_SCRIPT.indexOf('"$BWRAP" "$@"') <
      LAUNCHER_SCRIPT.indexOf('cp -a "$STAGE/work/." "$OUT/"'),
  );
});

test("T6: a NUL byte marks a file as binary", () => {
  assert.equal(looksBinary(Buffer.from("plain text\n")), false);
  assert.equal(looksBinary(Buffer.from([0x61, 0, 0x62])), true);
});
