import { deepStrictEqual, strictEqual } from "node:assert";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { it, mock } from "node:test";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { pathToFileURL } from "node:url";

const edges: Record<string, readonly string[]> = {
  constants: [],
  cache: ["constants", "../invisible-chars"],
  deps: ["cache"],
  item: [
    "constants",
    "deps",
    "../redact-secrets",
    "../key-like",
    "../invisible-chars",
    "../agent-caller",
    // plan-5 T1: 宛先 ID と policyHash の形、repoKey の正規形は共通層の定義を借りる。
    "../agent-collection/types",
    "../agent-collection/origin",
  ],
  "issue-body": ["item", "constants", "deps"],
  // plan-5 T2: 宛先の解決は J1 の共通層（設定・origin・route・auth）を使い、
  // ここで独自の設定形式や認証を作らない。
  target: [
    "gh",
    "issue-body",
    "spool",
    "item",
    "constants",
    "deps",
    "../run-git",
    "../agent-collection/types",
    "../agent-collection/config",
    "../agent-collection/origin",
    "../agent-collection/routes",
    "../agent-collection/auth",
    // plan-1: ghtkn profile の実 token 取得（process 起動）は共通層の I/O module が持つ。
    "../agent-collection/ghtkn",
    "redirect-terms",
  ],
  // 承認待ちの件の検査語を、書く側（target）と読む側（spool）で同じ判定にする。
  "redirect-terms": ["../agent-collection/origin"],
  refresh: [
    "flush",
    "gh",
    "issue-body",
    "spool",
    "retry",
    "lock",
    "cache",
    "constants",
    "deps",
    "item",
    "target",
  ],
  collect: [
    "target",
    "gh",
    "spool",
    "issue-body",
    "item",
    "constants",
    "deps",
    "display",
  ],
  triage: [
    "target",
    "labels-state",
    "gh",
    "issue-body",
    "item",
    "display",
    "constants",
    "deps",
    "../agent-caller",
  ],
  display: ["../invisible-chars", "constants", "cache", "item", "issue-body"],
  notice: ["cache", "constants"],
  "labels-state": ["constants", "deps", "item", "retry", "spool"],
  lock: ["constants", "deps"],
  retry: ["lock", "constants", "deps", "item"],
  spool: [
    "item",
    "lock",
    "retry",
    "constants",
    "deps",
    // plan-5 T1: 宛先 ID の形は共通層の定義を借りる。
    "../agent-collection/types",
    "redirect-terms",
  ],
  gh: [
    "issue-body",
    "item",
    "cache",
    "constants",
    "deps",
    "../invisible-chars",
    "../redact-secrets",
    // plan-5 T2: 宛先の既定値は共通層の個人用の定義を借りる。
    "../agent-collection/types",
  ],
  spawn: ["deps"],
  "vm-item": ["item", "constants", "deps"],
  "vm-outbox": ["item", "constants", "deps", "lock"],
  "ingest-vm": [
    "spool",
    "lock",
    "retry",
    "vm-item",
    "item",
    "constants",
    "deps",
  ],
  home: [],
  flush: [
    "labels-state",
    "spool",
    "retry",
    "gh",
    "spawn",
    "cache",
    "lock",
    "item",
    "issue-body",
    "constants",
    "deps",
    "target",
  ],
  "cli/dotfiles-feedback": [
    "constants",
    "cache",
    "deps",
    "item",
    "issue-body",
    "lock",
    "retry",
    "spool",
    "gh",
    "spawn",
    "flush",
    "collect",
    "refresh",
    "triage",
    "display",
    "home",
    "vm-item",
    "vm-outbox",
    "ingest-vm",
    "target",
    "../repo-key",
    "../run-git",
    "../agent-caller",
  ],
};
const shared = [
  "redact-secrets",
  "key-like",
  "invisible-chars",
  "agent-caller",
  "repo-key",
  "run-git",
];
// plan-1 の共通層。destination 解決・共有形式だけを持ち、learnings / feedback の
// 実装には依存しない。ここに無い edge は境界違反として扱う。
const collectionEdges: Record<string, readonly string[]> = {
  types: [],
  origin: ["../run-git"],
  paths: ["types"],
  config: ["origin", "paths", "types"],
  routes: ["config", "origin", "types"],
  auth: ["origin", "types"],
  // ghtkn の起動は I/O module に閉じる。runner の型だけを auth から借りる。
  ghtkn: ["auth"],
  events: ["types", "../repo-key"],
  "catalog-format": ["events", "origin", "paths", "types", "../repo-key"],
  reducer: ["catalog-format", "events", "origin", "types"],
  "entry-reference": ["catalog-format", "types"],
  "effective-view": [
    "cache",
    "catalog-format",
    "config",
    "events",
    "origin",
    "paths",
    "remote-tree",
    "routes",
    "types",
    "entry-reference",
    "../run-git",
  ],
  collector: ["catalog-format", "paths", "reducer", "remote-tree", "types"],
  merge: ["catalog-format", "origin", "types"],
  migrate: ["events", "journal", "types", "../run-git"],
  status: ["cache", "effective-view", "journal", "outbox", "types"],
  "git-transport": ["paths", "types"],
  "remote-tree": ["catalog-format", "events", "paths", "types"],
  cache: ["catalog-format", "paths", "remote-tree", "types"],
  send: ["events", "paths", "remote-tree", "types"],
  receive: ["cache", "paths", "remote-tree", "types"],
  sync: ["paths"],
  journal: ["config", "origin", "routes", "types", "../repo-key", "../run-git"],
  outbox: ["events", "journal", "paths", "types", "../repo-key"],
  "collect-local": [
    "events",
    "journal",
    "outbox",
    "types",
    "../repo-key",
    "../run-git",
  ],
};
const hooks = resolve(import.meta.dirname, "../..");

function imports(source: string): { target: string; typeOnly: boolean }[] {
  // コメントと文字列をひとまとまりに読み、本文中の import らしい文字列は数えない。
  const tokens = (
    source.match(
      /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|[^\s]/g,
    ) ?? []
  ).filter((token) => !token.startsWith("//") && !token.startsWith("/*"));
  const found: { target: string; typeOnly: boolean }[] = [];
  const literal = (token: string | undefined): token is string =>
    !!token && /^(?:"|'|`)/.test(token);
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token !== "import" && token !== "export" && token !== "require")
      continue;
    let cursor = index + 1;
    if (tokens[cursor] === "(") {
      const target = tokens[cursor + 1];
      if (literal(target))
        found.push({ target: target.slice(1, -1), typeOnly: false });
      continue;
    }
    if (token === "require") continue;
    const immediate = tokens[cursor];
    if (literal(immediate)) {
      found.push({ target: immediate.slice(1, -1), typeOnly: false });
      continue;
    }
    const typeOnly = tokens[cursor] === "type";
    while (
      cursor < tokens.length &&
      ![";", "import", "export"].includes(tokens[cursor] ?? "") &&
      !literal(tokens[cursor])
    ) {
      const target = tokens[cursor + 1];
      if (tokens[cursor] === "from" && literal(target)) {
        found.push({ target: target.slice(1, -1), typeOnly });
        break;
      }
      cursor++;
    }
  }
  return found;
}

function violations(file: string, source: string): string[] {
  const module = basename(file, ".ts");
  const feedback = file.startsWith("lib/dotfiles-feedback/");
  const cli = file === "cli/dotfiles-feedback.ts";
  const learnings = file.startsWith("lib/agent-learnings/");
  const collection = file.startsWith("lib/agent-collection/");
  const isShared = shared.includes(module) && file === `lib/${module}.ts`;
  return imports(source).flatMap(({ target, typeOnly }) => {
    if (target.startsWith("node:"))
      return module === "deps" && !typeOnly ? [target] : [];
    const destination = relative(
      hooks,
      resolve(hooks, file, "..", target),
    ).replace(/\.ts$/, "");
    if (
      (learnings || isShared || collection) &&
      destination.startsWith("lib/dotfiles-feedback/")
    )
      return [target];
    if (
      (feedback || isShared || collection) &&
      destination.startsWith("lib/agent-learnings/")
    )
      return [target];
    if (collection) {
      const allowed = collectionEdges[module] ?? [];
      const edge = destination.startsWith("lib/agent-collection/")
        ? basename(destination)
        : `../${destination.replace(/^lib\//, "")}`;
      if (!target.startsWith(".") || !allowed.includes(edge)) return [target];
    }
    if (feedback || cli) {
      const allowed = edges[cli ? "cli/dotfiles-feedback" : module] ?? [];
      const edge = destination.startsWith("lib/dotfiles-feedback/")
        ? basename(destination)
        : `../${destination.replace(/^lib\//, "")}`;
      if (
        !target.startsWith(".") ||
        !allowed.includes(edge) ||
        (module === "deps" && !typeOnly)
      )
        return [target];
    }
    return [];
  });
}

function files(dir: string): string[] {
  return readdirSync(join(hooks, dir), { withFileTypes: true }).flatMap(
    (entry) =>
      entry.isDirectory()
        ? files(`${dir}/${entry.name}`)
        : entry.name.endsWith(".ts")
          ? [`${dir}/${entry.name}`]
          : [],
  );
}
it("keeps current modules inside the full dependency allow-list", () => {
  const targets = [
    ...files("lib/dotfiles-feedback"),
    ...files("lib/agent-learnings"),
    ...files("lib/agent-collection"),
    ...shared.map((name) => `lib/${name}.ts`),
    ...(existsSync(join(hooks, "cli/dotfiles-feedback.ts"))
      ? ["cli/dotfiles-feedback.ts"]
      : []),
  ];
  for (const file of targets)
    deepStrictEqual(
      violations(file, readFileSync(join(hooks, file), "utf8")),
      [],
      file,
    );
});
for (const source of [
  'import { x } from "./spool.ts";',
  'export * from "../agent-learnings/core/store.ts";',
  'await import("../agent-learnings/x.ts");',
  'require("../agent-learnings/x");',
]) {
  it(`rejects forbidden edge: ${source}`, () =>
    strictEqual(
      violations("lib/dotfiles-feedback/cache.ts", source).length,
      1,
    ));
}
it("rejects dependencies from shared components and reverse dependencies", () => {
  strictEqual(
    violations("lib/key-like.ts", 'import "./dotfiles-feedback/item.ts";')
      .length,
    1,
  );
  strictEqual(
    violations(
      "lib/agent-learnings/core/store.ts",
      'export * from "../../dotfiles-feedback/item.ts";',
    ).length,
    1,
  );
});
it("allows only type imports in deps and rejects unrelated packages", () => {
  deepStrictEqual(
    violations(
      "lib/dotfiles-feedback/deps.ts",
      'import type { FeedbackError } from "./cache.ts";',
    ),
    [],
  );
  strictEqual(
    violations(
      "lib/dotfiles-feedback/deps.ts",
      'import { readLastFlush } from "./cache.ts";',
    ).length,
    1,
  );
  strictEqual(
    violations("lib/dotfiles-feedback/cache.ts", 'import x from "typescript";')
      .length,
    1,
  );
});
it("retains the allow-list for future modules and the CLI", () => {
  deepStrictEqual(
    violations(
      "lib/dotfiles-feedback/flush.ts",
      'import { x } from "./spool.ts";',
    ),
    [],
  );
  deepStrictEqual(
    violations(
      "cli/dotfiles-feedback.ts",
      'import { x } from "../lib/dotfiles-feedback/flush.ts";',
    ),
    [],
  );
});

it("ignores imports quoted as data or comments", () => {
  deepStrictEqual(
    violations(
      "lib/dotfiles-feedback/cache.ts",
      `// import x from "./spool.ts";
/* require("../agent-learnings/x"); */
const sample = 'import x from "./spool.ts";';`,
    ),
    [],
  );
});
it("requires type-only node imports in deps", () => {
  strictEqual(
    violations("lib/dotfiles-feedback/deps.ts", 'import fs from "node:fs";')
      .length,
    1,
  );
  deepStrictEqual(
    violations(
      "lib/dotfiles-feedback/deps.ts",
      'import type { Stats } from "node:fs";',
    ),
    [],
  );
});

const feedbackFiles = () => files("lib/dotfiles-feedback");
it("only triage, deps and the CLI refer to InteractiveDeps", () => {
  const users = feedbackFiles().filter((file) =>
    readFileSync(join(hooks, file), "utf8").includes("InteractiveDeps"),
  );
  deepStrictEqual(users.sort(), [
    "lib/dotfiles-feedback/deps.ts",
    "lib/dotfiles-feedback/triage.ts",
  ]);
  strictEqual(
    readFileSync(join(hooks, "cli/dotfiles-feedback.ts"), "utf8").includes(
      "InteractiveDeps",
    ),
    true,
  );
});
it("has no import cycle among dotfiles-feedback modules, type imports included", () => {
  const graph = new Map<string, string[]>();
  for (const file of feedbackFiles()) {
    const module = basename(file, ".ts");
    const edges = imports(readFileSync(join(hooks, file), "utf8"))
      .filter(({ target }) => target.startsWith("./"))
      .map(({ target }) => basename(target, ".ts"));
    graph.set(module, edges);
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (node: string, path: string[]): void => {
    if (state.get(node) === "done") return;
    if (state.get(node) === "visiting")
      throw new Error(`cycle: ${[...path, node].join(" -> ")}`);
    state.set(node, "visiting");
    for (const next of graph.get(node) ?? []) visit(next, [...path, node]);
    state.set(node, "done");
  };
  for (const node of graph.keys()) visit(node, []);
});

it("session.ts reaches only cache, constants, notice, spawn and home, so a hook never waits on the network", () => {
  const session = readFileSync(
    join(hooks, "implementations/session.ts"),
    "utf8",
  );
  const direct = imports(session)
    .filter(({ target }) => target.includes("lib/dotfiles-feedback/"))
    .map(({ target }) => basename(target, ".ts"))
    .sort();
  deepStrictEqual(direct, ["cache", "constants", "home", "notice", "spawn"]);
  const closure = new Set<string>();
  const walk = (module: string): void => {
    if (closure.has(module)) return;
    closure.add(module);
    const source = readFileSync(
      join(hooks, `lib/dotfiles-feedback/${module}.ts`),
      "utf8",
    );
    for (const { target } of imports(source))
      if (target.startsWith("./")) walk(basename(target, ".ts"));
  };
  for (const module of direct) walk(module);
  for (const forbidden of [
    "gh",
    "spool",
    "flush",
    "lock",
    "retry",
    "refresh",
    "triage",
    "collect",
    "target",
    "labels-state",
    "vm-item",
    "vm-outbox",
    "ingest-vm",
  ])
    strictEqual(closure.has(forbidden), false, forbidden);
});

it("ingest-vm and flush never import each other, and spool never imports vm-item", () => {
  const source = (module: string) =>
    imports(
      readFileSync(join(hooks, `lib/dotfiles-feedback/${module}.ts`), "utf8"),
    ).map(({ target }) => basename(target, ".ts"));
  strictEqual(source("ingest-vm").includes("flush"), false);
  strictEqual(source("flush").includes("ingest-vm"), false);
  strictEqual(source("spool").includes("vm-item"), false);
});

// ---- agent-collection（plan-1 の共通層）の追加検査 ---------------------------

const collectionFiles = () => files("lib/agent-collection");

it("agent-collection rejects learnings/feedback imports and unknown edges", () => {
  strictEqual(
    violations(
      "lib/agent-collection/config.ts",
      'import { x } from "../agent-learnings/core/store.ts";',
    ).length,
    1,
  );
  strictEqual(
    violations(
      "lib/agent-collection/routes.ts",
      'import { x } from "../dotfiles-feedback/gh.ts";',
    ).length,
    1,
  );
  strictEqual(
    violations(
      "lib/agent-collection/events.ts",
      'import { x } from "../run-git.ts";',
    ).length,
    1,
  );
  deepStrictEqual(
    violations(
      "lib/agent-collection/origin.ts",
      'import type { RunGit } from "../run-git.ts";',
    ),
    [],
  );
});

it("agent-collection has no import cycle, type imports included", () => {
  const graph = new Map<string, string[]>();
  for (const file of collectionFiles()) {
    const module = basename(file, ".ts");
    const targets = imports(readFileSync(join(hooks, file), "utf8"))
      .filter(({ target }) => target.startsWith("./"))
      .map(({ target }) => basename(target, ".ts"));
    graph.set(module, targets);
  }
  const state = new Map<string, "visiting" | "done">();
  const visit = (node: string, path: string[]): void => {
    if (state.get(node) === "done") return;
    if (state.get(node) === "visiting")
      throw new Error(`cycle: ${[...path, node].join(" -> ")}`);
    state.set(node, "visiting");
    for (const next of graph.get(node) ?? []) visit(next, [...path, node]);
    state.set(node, "done");
  };
  for (const node of graph.keys()) visit(node, []);
});

it("pure collection contracts never import process execution", () => {
  const pureModules = new Set([
    "types",
    "origin",
    "paths",
    "config",
    "routes",
    "auth",
    "events",
    "catalog-format",
  ]);
  for (const file of collectionFiles().filter((path) =>
    pureModules.has(basename(path, ".ts")),
  )) {
    const source = readFileSync(join(hooks, file), "utf8");
    for (const forbidden of [
      "child_process",
      "execFile",
      "execFileSync",
      "spawnSync",
      "execSync",
    ])
      strictEqual(source.includes(forbidden), false, `${file}: ${forbidden}`);
  }
});

it("collection I/O modules do not start processes at import time", async () => {
  const methods = [
    "spawn",
    "spawnSync",
    "exec",
    "execSync",
    "execFile",
    "execFileSync",
    "fork",
  ] as const;
  const guards = methods.map((method) =>
    mock.method(childProcess, method, () => {
      throw new Error(`process started at import: ${method}`);
    }),
  );
  syncBuiltinESMExports();
  try {
    for (const file of collectionFiles()) {
      const url = pathToFileURL(join(hooks, file));
      url.searchParams.set("boundary-import-check", "1");
      await import(url.href);
    }
    for (const guard of guards) strictEqual(guard.mock.callCount(), 0);
  } finally {
    for (const guard of guards) guard.mock.restore();
    syncBuiltinESMExports();
  }
});

it("agent-collection exports the cross-job functions and has no any", async () => {
  const required: ReadonlyArray<readonly [string, readonly string[]]> = [
    [
      "config.ts",
      ["loadCollectionConfig", "parseCollectionConfig", "computePolicyHash"],
    ],
    ["origin.ts", ["readSourceOrigin", "parseOriginUrl", "parseCanonicalRepo"]],
    ["routes.ts", ["resolveDestination"]],
    ["paths.ts", ["destinationPaths", "learningsInboxBranch"]],
    ["auth.ts", ["verifyDestination", "classifyAuthFailure"]],
    ["events.ts", ["parseCollectionEvent", "parseCollectionReceipt"]],
    ["catalog-format.ts", ["parseCatalogEntry", "parseCatalogSnapshot"]],
  ];
  for (const file of collectionFiles()) {
    const source = readFileSync(join(hooks, file), "utf8");
    strictEqual(
      /\bany\b(?!\w)/.test(source.replace(/\/\/[^\n]*/g, "")),
      false,
      file,
    );
  }
  for (const [file, names] of required) {
    const module: Record<string, unknown> = await import(
      pathToFileURL(join(hooks, "lib/agent-collection", file)).href
    );
    for (const name of names)
      strictEqual(typeof module[name], "function", `${file}: ${name}`);
  }
});
