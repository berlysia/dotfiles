// Tests for the safe_grep tool: the core logic (scripts/opencode-search-tool)
// and the generated tool file that opencode loads. Everything runs against
// throwaway trees under the temp directory; opencode itself is never started.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import {
  buildDenyMatcher,
  formatSearchResult,
  searchTree,
} from "../scripts/opencode-search-tool/core.ts";
import {
  TOOL_PATH,
  buildToolSource,
} from "../scripts/opencode-search-tool/build.ts";

const RULES = JSON.parse(
  readFileSync(
    join(
      import.meta.dirname,
      "..",
      "home",
      "dot_local",
      "share",
      "delegation",
      "exposure-rules.json",
    ),
    "utf8",
  ),
);
const MARK = "ZXQMARKER";

const made = [];
function tmpTree(label = "tree") {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `safe-grep-${label}-`)));
  made.push(dir);
  return dir;
}
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function put(root, rel, text = `${MARK}\n`) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

/** Direct call into core.ts. */
async function coreSearch(root, pattern, extra = {}) {
  return searchTree({
    launchDir: root,
    pattern,
    readDeny: RULES.readDeny,
    secretShapes: RULES.secretShapes,
    ...extra,
  });
}

// ---- T1: the table over every readDeny pattern ----------------------------

/** A concrete path for a glob (the `**\/` prefix is dropped, wildcards become x). */
function concretize(glob) {
  return glob
    .replace(/^\*\*\//, "")
    .replace(/\*+/g, "x")
    .replace(/\?/g, "x");
}

/** Denied sample paths for every pattern, at the root and under sub/. */
function deniedSamples() {
  const out = new Set();
  for (const glob of RULES.readDeny) {
    const c = concretize(glob);
    out.add(c);
    out.add(`sub/${c}`);
  }
  return [...out];
}

test("every readDeny pattern: its root and nested samples are never returned", async () => {
  const isDenied = buildDenyMatcher(RULES.readDeny);
  const samples = deniedSamples();
  for (const sample of samples) {
    assert.ok(isDenied(sample), `sample ${sample} should be denied`);
  }
  // `.git` is both a file sample and a directory prefix of `.git/x`, so
  // samples that collide with an earlier one go to a second tree.
  const trees = [tmpTree("deny-a"), tmpTree("deny-b")];
  const placed = new Map();
  for (const sample of samples) {
    let ok = false;
    for (const root of trees) {
      try {
        put(root, sample);
        placed.set(sample, root);
        ok = true;
        break;
      } catch {
        // path collides with a file in this tree; try the next one
      }
    }
    assert.ok(ok, `could not place ${sample}`);
  }
  for (const root of trees) {
    put(root, "ok.txt");
    put(root, "sub/ok.txt");
    const result = await coreSearch(root, MARK);
    assert.equal(result.status, "ok");
    assert.deepEqual(result.lines, [
      `ok.txt:1:${MARK}`,
      `sub/ok.txt:1:${MARK}`,
    ]);
  }
});

test("upper-case spellings of denied paths are denied too", async () => {
  const root = tmpTree("case");
  put(root, "Secret.PEM");
  put(root, "SUB/.ENV");
  put(root, ".GIT/config");
  put(root, "Credentials.JSON");
  put(root, "ok.txt");
  const result = await coreSearch(root, MARK);
  assert.deepEqual(result.lines, [`ok.txt:1:${MARK}`]);
});

// ---- T1: symlinks and the path filter -------------------------------------

test("symlinks are not followed: outside targets and denied targets stay hidden", async () => {
  const root = tmpTree("link");
  const outside = tmpTree("outside");
  put(outside, "leak.txt");
  put(outside, "dir/leak2.txt");
  put(root, ".env");
  put(root, "ok.txt");
  symlinkSync(join(outside, "leak.txt"), join(root, "out-file.txt"));
  symlinkSync(join(outside, "dir"), join(root, "out-dir"));
  symlinkSync(join(root, ".env"), join(root, "env-link.txt"));
  const result = await coreSearch(root, MARK);
  assert.deepEqual(result.lines, [`ok.txt:1:${MARK}`]);
});

test("path filter: absolute, .., denied and symlinked paths match nothing", async () => {
  const root = tmpTree("path");
  const outside = tmpTree("path-out");
  put(outside, "x/leak.txt");
  put(root, ".env");
  put(root, ".git/config");
  put(root, "real/sub/in.txt");
  put(root, "sub/in.txt");
  symlinkSync(join(root, "real"), join(root, "linkdir"));
  symlinkSync(outside, join(root, "outlink"));
  const paths = [
    "../x",
    "sub/../../x",
    join(outside, "x"),
    "/etc",
    ".env",
    ".git",
    ".git/config",
    "linkdir/sub",
    "linkdir",
    "outlink/x",
    "missing",
    "sub/in.txt/..",
  ];
  const results = await Promise.all(
    paths.map((path) => coreSearch(root, MARK, { path })),
  );
  results.forEach((r, i) => {
    assert.equal(r.status, "ok", paths[i]);
    assert.deepEqual(r.lines, [], paths[i]);
    assert.equal(r.truncated, false, paths[i]);
  });
  const sub = await coreSearch(root, MARK, { path: "sub" });
  assert.deepEqual(sub.lines, [`sub/in.txt:1:${MARK}`]);
  const file = await coreSearch(root, MARK, { path: "./sub/in.txt" });
  assert.deepEqual(file.lines, [`sub/in.txt:1:${MARK}`]);
});

// ---- T1: masking ----------------------------------------------------------

const SK = "sk-abcdefghijklmnopqrstuvwxyz0123456789";

test("a line holding a secret shape is neither matched nor shown", async () => {
  const root = tmpTree("shape");
  put(
    root,
    "a.txt",
    `visible ${MARK}\nkey=${SK} ${MARK}\nAKIAABCDEFGHIJKLMNOP\n`,
  );
  const [all, probe, aws] = await Promise.all([
    coreSearch(root, MARK),
    coreSearch(root, "^key=sk-a"),
    coreSearch(root, "^AKIA"),
  ]);
  assert.deepEqual(all.lines, [`a.txt:1:visible ${MARK}`]);
  assert.deepEqual(probe.lines, []);
  assert.deepEqual(aws.lines, []);
  assert.doesNotMatch(formatSearchResult(probe), /sk-|masked|redact/i);
});

// Key markers are built at run time so the repository's secret scanner does
// not read the fixtures as real keys.
const DASHES = "-".repeat(5);
const BEGIN = (kind) => `${DASHES}BEGIN ${kind}${DASHES}`;
const END = (kind) => `${DASHES}END ${kind}${DASHES}`;
const PEM_BODY = [
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
  "KgwggSkAgEAAoIBAQC7VJTUt9Us8cKj",
];
const PEM = [BEGIN("PRIVATE KEY"), ...PEM_BODY, END("PRIVATE KEY")].join("\n");

test("a PEM block is masked from BEGIN through END, the lines around it are not", async () => {
  const root = tmpTree("pem");
  put(root, "k.txt", `before ${MARK}\n${PEM}\nafter ${MARK}\n`);
  const [all, body, begin, endLine] = await Promise.all([
    coreSearch(root, MARK),
    coreSearch(root, "^KgwggSk"),
    coreSearch(root, "BEGIN"),
    coreSearch(root, "END PRIVATE"),
  ]);
  assert.deepEqual(all.lines, [
    `k.txt:1:before ${MARK}`,
    `k.txt:6:after ${MARK}`,
  ]);
  assert.deepEqual(body.lines, []);
  assert.deepEqual(begin.lines, []);
  assert.deepEqual(endLine.lines, []);
});

test("BEGIN anywhere on a line starts the masked region, even inside JSON", async () => {
  const root = tmpTree("json");
  const oneLine = `{"private_key": "${BEGIN("PRIVATE KEY")}\\n${PEM_BODY[0]}\\n${END("PRIVATE KEY")}\\n", "id": "${MARK}"}`;
  put(root, "svc.json", `${oneLine}\nnext ${MARK}\n`);
  put(
    root,
    "open.json",
    `{"k": "${BEGIN("RSA PRIVATE KEY")}", "n": "${MARK}"}\ntail ${MARK}\n`,
  );
  const [id, any] = await Promise.all([
    coreSearch(root, '"id"'),
    coreSearch(root, MARK),
  ]);
  assert.deepEqual(id.lines, []);
  // svc.json's closed key leaves the next line visible; open.json masks to EOF.
  assert.deepEqual(any.lines, [`svc.json:2:next ${MARK}`]);
});

test("a key without END masks the rest of the file", async () => {
  const root = tmpTree("noend");
  put(
    root,
    "k.txt",
    `top ${MARK}\n${BEGIN("PRIVATE KEY")}\n${PEM_BODY[0]}\nlater ${MARK}\n`,
  );
  const [all, later] = await Promise.all([
    coreSearch(root, MARK),
    coreSearch(root, "^later"),
  ]);
  assert.deepEqual(all.lines, [`k.txt:1:top ${MARK}`]);
  assert.deepEqual(later.lines, []);
});

test("a line over 8KB is masked", async () => {
  const root = tmpTree("long");
  put(root, "long.txt", `${"x".repeat(9 * 1024)}${MARK}\nshort ${MARK}\n`);
  const [all, probe] = await Promise.all([
    coreSearch(root, MARK),
    coreSearch(root, "^x+ZXQ"),
  ]);
  assert.deepEqual(all.lines, [`long.txt:2:short ${MARK}`]);
  assert.deepEqual(probe.lines, []);
});

// Independent reference for the oracle: the visible lines of a corpus.
const CORPUS = [
  "plain one",
  `token ${SK}`,
  "-----BEGIN CERTIFICATE-----",
  "MIIC1jCCAb6gAwIBAgIJAL",
  "-----END CERTIFICATE-----",
  "plain two",
  `${"y".repeat(8200)}`,
  "plain three",
  `url https://user:pass@example.com/x`,
  `{"a": "${BEGIN("PRIVATE KEY")}\\nabc\\n${END("PRIVATE KEY")}"}`,
  "plain four",
];

test("oracle: a match-everything search returns exactly the unmasked lines", async () => {
  const root = tmpTree("oracle");
  put(root, "c.txt", `${CORPUS.join("\n")}\n`);
  const result = await coreSearch(root, "^|.");
  const expected = ["plain one", "plain two", "plain three", "plain four"].map(
    (text) => `c.txt:${CORPUS.indexOf(text) + 1}:${text}`,
  );
  assert.deepEqual(result.lines, expected);
});

test("secret shapes use no quantified groups and stay fast on 8KB lines", () => {
  for (const shape of RULES.secretShapes) {
    // A quantifier on a group is how nested-quantifier backtracking starts.
    assert.doesNotMatch(shape.pattern, /\)[*+{]/, shape.name);
    const re = new RegExp(shape.pattern, shape.flags);
    const t0 = performance.now();
    for (const ch of ["a", " ", "-", "A", ":", "e"]) {
      re.test(ch.repeat(8192));
      re.test(`://${ch.repeat(8000)}`);
      re.test(`sk-${ch.repeat(8000)}`);
      re.test(`eyJ${ch.repeat(4000)}.${ch.repeat(4000)}`);
      re.test(`${DASHES}BEGIN ${ch.repeat(8000)}`);
    }
    assert.ok(performance.now() - t0 < 500, `${shape.name} is slow`);
  }
});

// ---- T1: the child process ------------------------------------------------

test("a pattern with quotes and backticks is searched literally", async () => {
  const root = tmpTree("quote");
  const line = `say "hi" it's \`ok\` $` + "{x} \\n";
  put(root, "q.txt", `${line}\n`);
  const result = await coreSearch(root, 'say "hi" it\'s `ok` \\$\\{x\\}');
  assert.deepEqual(result.lines, [`q.txt:1:${line}`]);
});

test("an invalid pattern is reported, not thrown", async () => {
  const root = tmpTree("bad");
  put(root, "a.txt");
  const result = await coreSearch(root, "(");
  assert.equal(result.status, "error");
  assert.match(formatSearchResult(result), /search failed/);
});

test("node inside the launch directory, or missing from PATH, means no search", async () => {
  const root = tmpTree("node");
  put(root, "a.txt");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "node"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(root, "bin", "node"), 0o755);
  const inside = await coreSearch(root, MARK, {
    pathEnv: `${join(root, "bin")}:${dirname(process.execPath)}`,
  });
  assert.equal(inside.status, "unavailable");
  assert.deepEqual(inside.lines, []);
  assert.match(formatSearchResult(inside), /search unavailable/);
  for (const pathEnv of ["/nonexistent-dir", "", ".", "bin:.:"]) {
    const none = await coreSearch(root, MARK, { pathEnv });
    assert.equal(none.status, "unavailable", JSON.stringify(pathEnv));
    assert.deepEqual(none.lines, []);
  }
});

test("300 matches come back as 200 lines and the truncation mark", async () => {
  const root = tmpTree("many");
  put(
    root,
    "m.txt",
    Array.from({ length: 300 }, (_, i) => `row ${i} ${MARK}`).join("\n"),
  );
  const result = await coreSearch(root, MARK);
  assert.equal(result.lines.length, 200);
  assert.equal(result.truncated, true);
  assert.match(formatSearchResult(result), /\[truncated/);
});

test("the file limit and the output byte limit also truncate", async () => {
  const root = tmpTree("limits");
  for (let i = 0; i < 6; i++) put(root, `f${i}.txt`);
  const files = await coreSearch(root, MARK, { limits: { maxFiles: 3 } });
  assert.equal(files.truncated, true);
  assert.equal(files.lines.length, 3);
  const bytes = await coreSearch(root, MARK, {
    limits: { maxOutputBytes: 40 },
  });
  assert.equal(bytes.truncated, true);
  assert.ok(bytes.lines.length < 6);
});

test("a catastrophic pattern stops at the wall clock and leaves no child", async () => {
  const root = tmpTree("redos");
  put(root, "r.txt", `${"a".repeat(45)}b\n`);
  let pid = 0;
  const t0 = performance.now();
  const result = await coreSearch(root, "^(a+)+$", {
    limits: { wallClockMs: 200 },
    onSpawn: (p) => {
      pid = p;
    },
  });
  const elapsed = performance.now() - t0;
  assert.equal(result.status, "ok");
  assert.equal(result.truncated, true);
  assert.ok(elapsed < 3000, `took ${elapsed} ms`);
  assert.ok(pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});

// ---- generated v2 plugin ---------------------------------------------------

test("plugins/safe_grep.ts equals a fresh build from core.ts and exposure-rules.json", async () => {
  assert.equal(readFileSync(TOOL_PATH, "utf8"), await buildToolSource());
});

test("plugins/safe_grep.ts imports only node: modules and @opencode/plugin", () => {
  const source = readFileSync(TOOL_PATH, "utf8");
  const specs = [
    ...source.matchAll(/^import\b[^;]*?\bfrom\s+"([^"]+)"/gms),
  ].map((m) => m[1]);
  assert.ok(specs.length > 0);
  for (const spec of specs) {
    assert.ok(spec.startsWith("node:") || spec === "@opencode/plugin", spec);
  }
  assert.doesNotMatch(source, /\brequire\s*\(|\bimport\s*\(/);
});

test("the built file carries the current readDeny and secretShapes", () => {
  const source = readFileSync(TOOL_PATH, "utf8");
  for (const glob of RULES.readDeny) {
    assert.ok(source.includes(JSON.stringify(glob)), glob);
  }
  for (const shape of RULES.secretShapes) {
    assert.ok(source.includes(JSON.stringify(shape.pattern)), shape.name);
  }
});

test("a readDeny entry added without rebuilding makes the build differ", async () => {
  const committed = readFileSync(TOOL_PATH, "utf8");
  const edited = await buildToolSource({
    ...RULES,
    readDeny: [...RULES.readDeny, "zz-new-entry"],
  });
  assert.notEqual(edited, committed);
  assert.ok(edited.includes('"zz-new-entry"'));
});

/** The plugin loaded with a stand-in for @opencode/plugin. */
async function loadGeneratedPlugin() {
  const stage = tmpTree("stage");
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
    ["export const Plugin = { define(input) { return input; } };", ""].join(
      "\n",
    ),
  );
  writeFileSync(join(stage, "package.json"), '{"type":"module"}');
  const toolFile = join(stage, "safe_grep.ts");
  writeFileSync(toolFile, readFileSync(TOOL_PATH));
  return (await import(pathToFileURL(toolFile).href)).default;
}

async function setupGeneratedTool(plugin, directory) {
  const registered = [];
  await plugin.setup({
    location: { directory },
    tool: {
      transform(callback) {
        callback({ add: (tool) => registered.push(tool) });
        return Promise.resolve({ dispose() {} });
      },
    },
  });
  return registered;
}

test("setup registers one JSON Schema tool rooted at location.directory", async () => {
  const plugin = await loadGeneratedPlugin();
  const root = tmpTree("plugin-root");
  put(root, "ok.txt");
  const registered = await setupGeneratedTool(plugin, root);
  assert.equal(registered.length, 1);
  const [tool] = registered;
  assert.equal(tool.name, "safe_grep");
  assert.equal(tool.id, undefined);
  assert.match(tool.description, /read deny list/);
  assert.deepEqual(tool.input, {
    type: "object",
    properties: {
      pattern: {
        type: "string",
        description: "Regular expression, matched against one line at a time",
      },
      path: {
        type: "string",
        description:
          "Relative file or directory to search; defaults to everything",
      },
      ignoreCase: {
        type: "boolean",
        description: "Ignore letter case when true",
      },
    },
    required: ["pattern"],
    additionalProperties: false,
  });
  assert.deepEqual(tool.options, { permission: "safe_grep" });
  assert.deepEqual(await tool.execute({ pattern: MARK }), {
    content: `ok.txt:1:${MARK}`,
  });
});

test("setup does not register when location.directory is relative or a symlink", async () => {
  const plugin = await loadGeneratedPlugin();
  const relative = await setupGeneratedTool(plugin, "relative/worktree");
  assert.deepEqual(relative, []);

  const outside = tmpTree("plugin-outside");
  const link = join(tmpTree("plugin-link-parent"), "worktree");
  symlinkSync(outside, link);
  const linked = await setupGeneratedTool(plugin, link);
  assert.deepEqual(linked, []);

  const realParent = tmpTree("plugin-real-parent");
  mkdirSync(join(realParent, "worktree"));
  const linkedParent = join(tmpTree("plugin-linked-parent"), "parent");
  symlinkSync(realParent, linkedParent);
  const linkedAncestor = await setupGeneratedTool(
    plugin,
    join(linkedParent, "worktree"),
  );
  assert.deepEqual(linkedAncestor, []);
});

test("execute refuses a replaced start directory or parent directory", async () => {
  const plugin = await loadGeneratedPlugin();

  const linkedRootParent = tmpTree("root-link");
  const linkedRoot = join(linkedRootParent, "worktree");
  const linkedRootTarget = join(linkedRootParent, "original-worktree");
  mkdirSync(linkedRoot);
  const linkTool = (await setupGeneratedTool(plugin, linkedRoot))[0];
  renameSync(linkedRoot, linkedRootTarget);
  symlinkSync(linkedRootTarget, linkedRoot);
  assert.deepEqual(await linkTool.execute({ pattern: MARK }), {
    content: "検索を始められない",
  });

  const replacedRootParent = tmpTree("root-replaced");
  const replacedRoot = join(replacedRootParent, "worktree");
  const replacedRootSaved = join(replacedRootParent, "original-worktree");
  mkdirSync(replacedRoot);
  const replacedTool = (await setupGeneratedTool(plugin, replacedRoot))[0];
  renameSync(replacedRoot, replacedRootSaved);
  mkdirSync(replacedRoot);
  assert.deepEqual(await replacedTool.execute({ pattern: MARK }), {
    content: "検索を始められない",
  });

  const parentBase = tmpTree("parent-replaced");
  const parent = join(parentBase, "parent");
  const root = join(parent, "worktree");
  mkdirSync(root, { recursive: true });
  const parentTool = (await setupGeneratedTool(plugin, root))[0];
  const savedParent = join(parentBase, "original-parent");
  const replacementParent = join(parentBase, "replacement-parent");
  mkdirSync(join(replacementParent, "worktree"), { recursive: true });
  renameSync(parent, savedParent);
  symlinkSync(replacementParent, parent);
  assert.deepEqual(await parentTool.execute({ pattern: MARK }), {
    content: "検索を始められない",
  });
});

test("the generated plugin gives T1 search answers inside the stand-in plugin", async () => {
  const plugin = await loadGeneratedPlugin();

  const root = tmpTree("gen");
  const outside = tmpTree("gen-out");
  put(outside, "leak.txt");
  put(root, "ok.txt");
  put(root, "sub/ok.txt");
  for (const denied of [
    ".env",
    "sub/.env",
    ".git/config",
    "node_modules/x/y.js",
    "Secret.PEM",
    "credentials.json",
  ]) {
    put(root, denied);
  }
  symlinkSync(join(outside, "leak.txt"), join(root, "out.txt"));
  symlinkSync(join(root, ".env"), join(root, "env-link.txt"));
  put(root, "k.txt", `${PEM}\nafter ${MARK}\n`);
  put(root, "t.txt", `${SK} ${MARK}\n`);
  put(
    root,
    "many.txt",
    Array.from({ length: 300 }, (_, i) => `n${i} QQQ`).join("\n"),
  );

  const [def] = await setupGeneratedTool(plugin, root);
  const run = async (args) => (await def.execute(args)).content;

  const [all, envPath, gitPath, key, token, many, caseless] = await Promise.all(
    [
      run({ pattern: MARK }),
      run({ pattern: MARK, path: ".env" }),
      run({ pattern: MARK, path: ".git" }),
      run({ pattern: "^MIIEvQ" }),
      run({ pattern: "^sk-" }),
      run({ pattern: "QQQ" }),
      run({ pattern: "zxqmarker", ignoreCase: true, path: "sub" }),
    ],
  );
  const lines = all.split("\n").sort();
  assert.deepEqual(
    lines,
    [
      `k.txt:5:after ${MARK}`,
      `ok.txt:1:${MARK}`,
      `sub/ok.txt:1:${MARK}`,
    ].sort(),
  );
  assert.equal(envPath, "No matches.");
  assert.equal(gitPath, "No matches.");
  assert.equal(key, "No matches.");
  assert.equal(token, "No matches.");
  assert.equal(many.split("\n").length, 201);
  assert.match(many, /\[truncated/);
  assert.equal(caseless, `sub/ok.txt:1:${MARK}`);
});

const PACKAGE_MODIFIER_PATH = join(
  import.meta.dirname,
  "..",
  "home",
  "dot_config",
  "opencode",
  "modify_package.json",
);

function runPackageModifier(input) {
  const result = spawnSync(
    "chezmoi",
    ["execute-template", "--with-stdin", "--file", PACKAGE_MODIFIER_PATH],
    { encoding: "utf8", input, timeout: 10_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("modify_package.json pins the plugin and preserves other package keys", () => {
  const current = {
    name: "opencode",
    private: true,
    dependencies: {
      "@opencode-ai/plugin": "1.19.4",
      unrelated: "3.1.0",
    },
    other: { enabled: true },
  };
  assert.deepEqual(runPackageModifier(JSON.stringify(current)), {
    ...current,
    dependencies: {
      ...current.dependencies,
      "@opencode/plugin": "2.2.0",
    },
  });
  assert.deepEqual(runPackageModifier(""), {
    dependencies: { "@opencode/plugin": "2.2.0" },
  });
});
