#!/usr/bin/env node --test
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  findRepoToplevel,
  isProseOnlyChange,
  isProtectedPath,
  MAX_SCOPE_ENTRIES,
  listsTarget,
  parseFilesPaths,
  parseScope,
  planFilesWithinScope,
  scopeRowsForOffer,
  targetWithinScope,
} from "../../lib/workflow-files.ts";
import { computeReviewHash } from "../../lib/document-hash.ts";

const doc = (block: string) =>
  `# Plan\n\n## Files\n\n\`\`\`\n${block}\n\`\`\`\n\n## Tasks\n`;

describe("workflow-files: parseFilesPaths", () => {
  it("returns raw relative paths, skipping # comments and blank lines", () => {
    deepStrictEqual(
      parseFilesPaths(doc("# 編集\na/b.ts\n\n.skills/x/SKILL.md")),
      ["a/b.ts", ".skills/x/SKILL.md"],
    );
  });
  it("drops a block that contains a line with internal whitespace", () => {
    deepStrictEqual(parseFilesPaths(doc("a/b.ts\nfoo bar.md")), []);
  });
  it("returns [] when there is no ## Files section", () => {
    deepStrictEqual(parseFilesPaths("# Spec\n\n## Goal\nx\n"), []);
  });
});

describe("workflow-files: isProseOnlyChange", () => {
  it("true when every path is prose (.md/.mdx/.markdown/.txt/.rst/.adoc)", () => {
    strictEqual(
      isProseOnlyChange(
        doc(".skills/a/SKILL.md\nhome/dot_claude/rules/x.md\nnotes.txt"),
      ),
      true,
    );
  });
  it("strips a trailing .tmpl before judging", () => {
    strictEqual(
      isProseOnlyChange(doc("home/dot_claude/templates/context.md.tmpl")),
      true,
    );
    strictEqual(
      isProseOnlyChange(doc("home/.chezmoiscripts/run.sh.tmpl")),
      false,
    );
  });
  it("false when any path is code", () => {
    strictEqual(
      isProseOnlyChange(doc("a/SKILL.md\nhome/dot_claude/hooks/lib/x.ts")),
      false,
    );
  });
  it("false when Files is missing or empty (falls back to keyword selection)", () => {
    strictEqual(isProseOnlyChange("# Spec\n\n## Goal\nx\n"), false);
    strictEqual(isProseOnlyChange(doc("# only a comment")), false);
  });
});

/**
 * <root>/.git/ (a real git dir), a linked worktree at <root>/.git/worktree/<name>
 * whose .git file points at <root>/.git/worktrees/<name>, as git lays it out.
 */
function repoWithWorktree() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-files-")));
  return { root, worktree: addWorktree(root, "b") };
}

function addWorktree(root: string, name: string): string {
  mkdirSync(join(root, ".git", "worktrees", name), { recursive: true });
  writeFileSync(join(root, ".git", "worktrees", name, "commondir"), "../..\n");
  const worktree = join(root, ".git", "worktree", name);
  mkdirSync(join(worktree, "src"), { recursive: true });
  writeFileSync(
    join(worktree, ".git"),
    `gitdir: ${join(root, ".git", "worktrees", name)}\n`,
  );
  return worktree;
}

function addCurrentRootWorktree(
  root: string,
  home: string,
  name: string,
): string {
  const admin = join(root, ".git", "worktrees", name);
  const worktree = join(home, "worktrees", basename(root), name);
  mkdirSync(admin, { recursive: true });
  mkdirSync(join(worktree, "src"), { recursive: true });
  writeFileSync(join(worktree, ".git"), `gitdir: ${admin}\n`);
  writeFileSync(join(admin, "gitdir"), `${join(worktree, ".git")}\n`);
  writeFileSync(join(admin, "commondir"), "../..\n");
  return worktree;
}

describe("workflow-files: findRepoToplevel (spec K2)", () => {
  it("returns the project root for a file in the main checkout", () => {
    const { root } = repoWithWorktree();
    strictEqual(findRepoToplevel(join(root, "src", "a.ts"), root), root);
  });

  it("returns a linked worktree of the same repository", () => {
    const { root, worktree } = repoWithWorktree();
    strictEqual(
      findRepoToplevel(join(worktree, "src", "a.ts"), root),
      worktree,
    );
  });

  it("returns a linked worktree from the new home worktree root", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-current-root-")));
    const home = join(root, "home");
    const worktree = addCurrentRootWorktree(root, home, "a-b");
    strictEqual(
      findRepoToplevel(join(worktree, "src", "a.ts"), root),
      worktree,
    );
  });

  it("accepts a relative gitdir, resolved from the worktree dir", () => {
    const { root, worktree } = repoWithWorktree();
    writeFileSync(join(worktree, ".git"), "gitdir: ../../worktrees/b\n");
    strictEqual(
      findRepoToplevel(join(worktree, "src", "a.ts"), root),
      worktree,
    );
  });

  it("falls back to the root for a nested clone with its own .git dir", () => {
    const { root } = repoWithWorktree();
    mkdirSync(join(root, "vendor", "x", ".git"), { recursive: true });
    strictEqual(
      findRepoToplevel(join(root, "vendor", "x", "src", "a.ts"), root),
      root,
    );
  });

  it("accepts a sibling worktree when the session root is itself a worktree", () => {
    const { root, worktree: b } = repoWithWorktree();
    const c = addWorktree(root, "c");
    strictEqual(findRepoToplevel(join(c, "src", "a.ts"), b), c);
    strictEqual(listsTarget(doc("src/a.ts"), join(c, "src", "a.ts"), b), true);
  });

  it("does not look above the project root", () => {
    const { root } = repoWithWorktree();
    const inner = join(root, "pkg");
    mkdirSync(inner);
    strictEqual(findRepoToplevel(join(inner, "a.ts"), inner), inner);
  });
});

describe("workflow-files: listsTarget (spec K2)", () => {
  const plan = (block: string) => doc(block);

  it("matches a relative entry against the worktree the target lives in", () => {
    const { root, worktree } = repoWithWorktree();
    strictEqual(
      listsTarget(plan("src/a.ts"), join(worktree, "src", "a.ts"), root),
      true,
    );
    strictEqual(
      listsTarget(plan("src/a.ts"), join(root, "src", "a.ts"), root),
      true,
    );
  });

  it("does not match the same relative path in a nested clone", () => {
    const { root } = repoWithWorktree();
    mkdirSync(join(root, "vendor", "x", ".git"), { recursive: true });
    strictEqual(
      listsTarget(
        plan("src/a.ts"),
        join(root, "vendor", "x", "src", "a.ts"),
        root,
      ),
      false,
    );
  });

  it("compares absolute entries by realpath", () => {
    const { root } = repoWithWorktree();
    strictEqual(
      listsTarget(
        plan(join(root, "src", "a.ts")),
        join(root, "src", "a.ts"),
        root,
      ),
      true,
    );
  });
});

describe("parseScope", () => {
  const spec = (block: string) =>
    `# Spec\n\n## Scope\n\n\`\`\`\n${block}\n\`\`\`\n\n## Key Decisions\n`;

  it("returns the entries of a valid Scope", () => {
    deepStrictEqual(parseScope(spec("src/\nlib/a.ts")), {
      valid: true,
      entries: ["src/", "lib/a.ts"],
    });
  });

  it("is invalid without a Scope section or with no entry", () => {
    deepStrictEqual(parseScope("# Spec\n\n## Key Decisions\n"), {
      valid: false,
      reason: "empty",
    });
    deepStrictEqual(parseScope(spec("# only a comment")), {
      valid: false,
      reason: "empty",
    });
  });

  it("contract DW-10: Files and Scope are read only under the heading the review hash covers", () => {
    for (const section of ["Files", "Scope"]) {
      for (const heading of [
        `## ${section}`,
        `## ${section} `,
        `##  ${section}`,
        `##\t${section}`,
      ]) {
        const doc = (entry: string) =>
          `# D\n\n${heading}\n\`\`\`\n${entry}\n\`\`\`\n`;
        const read = (text: string) =>
          JSON.stringify(
            section === "Files" ? parseFilesPaths(text) : parseScope(text),
          );
        if (read(doc("src/a.ts")) !== read(doc("src/b.ts"))) {
          ok(
            computeReviewHash(doc("src/a.ts")) !==
              computeReviewHash(doc("src/b.ts")),
            `${JSON.stringify(heading)}: the gate reads entries the review hash does not cover`,
          );
        }
      }
    }
  });

  it("contract DW-14: one bad entry invalidates the whole Scope", () => {
    for (const bad of ["/etc/", "~/x/", "src/../lib/", "./", "/"]) {
      deepStrictEqual(parseScope(spec(`src/\n${bad}`)), {
        valid: false,
        reason: "invalid-entry",
      });
    }
  });

  it("rejects entries with characters or lengths that could mislead the question", () => {
    const bad = [
      "src/​hidden/",
      "src/‮txt.exe",
      "ドキュメント/",
      "a,b/",
      "src/（委任の対象外）",
      `${"a".repeat(120)}/`,
    ];
    for (const entry of bad) {
      deepStrictEqual(parseScope(spec(`src/\n${entry}`)), {
        valid: false,
        reason: "invalid-entry",
      });
    }
    strictEqual(parseScope(spec(`${"a".repeat(119)}/`)).valid, true);
    strictEqual(parseScope(spec("pkg/@scope/a+b_c-d.e/")).valid, true);
  });

  it("rejects entries whose segments are empty or a lone dot", () => {
    for (const entry of [
      ".//",
      "././",
      "./src/",
      "src/./a/",
      "src//a/",
      ".",
      "src/.",
    ]) {
      deepStrictEqual(parseScope(spec(`lib/\n${entry}`)), {
        valid: false,
        reason: "invalid-entry",
      });
    }
    strictEqual(
      parseScope(spec(".config/\nsrc/.env.example\na.b/")).valid,
      true,
    );
  });

  it("allows MAX_SCOPE_ENTRIES entries and rejects one more", () => {
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => `d${i}/`).join("\n");
    strictEqual(MAX_SCOPE_ENTRIES, 16);
    strictEqual(parseScope(spec(rows(16))).valid, true);
    deepStrictEqual(parseScope(spec(rows(17))), {
      valid: false,
      reason: "too-many",
    });
  });

  it("does not read ## Files as Scope", () => {
    deepStrictEqual(parseScope("## Files\n\n```\nsrc/a.ts\n```\n"), {
      valid: false,
      reason: "empty",
    });
  });
});

describe("isProtectedPath", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-prot-")));
  const file = (rel: string) => isProtectedPath(join(root, rel), root, "file");

  it("classifies file paths by the rules of spec K4", () => {
    const cases: [string, boolean][] = [
      ["docs/decisions/0001-x.md", true],
      ["docs/plans/x.md", false],
      [".skills/foo/SKILL.md", true],
      [".github/workflows/ci.yml", true],
      [".github/CODEOWNERS", false],
      ["home/dot_claude/hooks/lib/a.ts", true],
      ["a/.claude/b.json", true],
      ["HOME/DOT_CLAUDE/x.ts", true],
      ["lib/CLAUDE.md", true],
      ["home/dot_codex/AGENTS.md", true],
      ["CONTEXT.md", true],
      ["templates/context.md.tmpl", true],
      ["src/dot_claude", false],
      ["src/claude.ts", false],
      ["lib2/a.ts", false],
    ];
    for (const [rel, expected] of cases) {
      strictEqual(file(rel), expected, rel);
    }
  });

  it("protects the repository's own state and the workflow dirs", () => {
    strictEqual(file(".git/config"), true);
    strictEqual(file(".git/hooks/pre-commit"), true);
    strictEqual(file(".tmp/sessions/abcd1234/approvals.log"), true);
    strictEqual(file(".tmp/sessions/abcd1234/delegation-uses.log"), true);
    strictEqual(file(".tmp/docs/note.md"), false);
    strictEqual(file("src/.gitkeep"), false);
  });

  it("counts the last segment for a directory entry", () => {
    strictEqual(
      isProtectedPath(join(root, "home/dot_claude"), root, "dir"),
      true,
    );
    strictEqual(isProtectedPath(join(root, "src"), root, "dir"), false);
  });

  it("follows a symlink before judging", () => {
    mkdirSync(join(root, "home", "dot_claude"), { recursive: true });
    symlinkSync(join(root, "home", "dot_claude"), join(root, "home", "x"));
    strictEqual(file("home/x/a.ts"), true);
  });

  it("returns null when the path cannot be resolved", () => {
    symlinkSync(join(root, "nowhere"), join(root, "dangling"));
    strictEqual(file("dangling/a.ts"), null);
  });

  it("returns null, not false, when a symlink leads out of the checkout", () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "wf-outside-")));
    symlinkSync(outside, join(root, "ext"));
    strictEqual(file("ext/settings.json"), null);
  });

  it("is false for the checkout root itself", () => {
    strictEqual(isProtectedPath(root, root, "dir"), false);
  });
});

describe("planFilesWithinScope", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-scope-")));
  const spec = (block: string) => `## Scope\n\n\`\`\`\n${block}\n\`\`\`\n`;
  const plan = (block: string) => `## Files\n\n\`\`\`\n${block}\n\`\`\`\n`;
  const verdict = (scope: string, files: string) =>
    planFilesWithinScope(plan(files), spec(scope), root);

  it("accepts files under a directory entry and an exact file entry", () => {
    deepStrictEqual(verdict("src/\nlib/a.ts", "src/x/new.ts\nlib/a.ts"), {
      ok: true,
    });
  });

  it("does not treat lib/ as a prefix of lib2/", () => {
    deepStrictEqual(verdict("lib/", "lib2/a.ts"), {
      ok: false,
      reason: "outside-scope",
    });
  });

  it("is case-sensitive for Scope, unlike the protected-path rule", () => {
    deepStrictEqual(verdict("src/", "SRC/a.ts"), {
      ok: false,
      reason: "outside-scope",
    });
  });

  it("rejects one file outside the Scope", () => {
    deepStrictEqual(verdict("src/", "src/a.ts\nother/b.ts"), {
      ok: false,
      reason: "outside-scope",
    });
  });

  it("rejects absolute, ~ and .. entries in Files", () => {
    deepStrictEqual(verdict("src/", `${root}/src/a.ts`), {
      ok: false,
      reason: "outside-scope",
    });
    deepStrictEqual(verdict("src/", "~/src/a.ts"), {
      ok: false,
      reason: "outside-scope",
    });
    deepStrictEqual(verdict("src/", "src/sub/../a.ts"), {
      ok: false,
      reason: "outside-scope",
    });
  });

  it("does not delegate a file reached through a symlink that leaves the checkout", () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "wf-outside-")));
    symlinkSync(outside, join(root, "ext"));
    deepStrictEqual(verdict("ext/", "ext/settings.json"), {
      ok: false,
      reason: "unresolvable",
    });
  });

  it("contract DW-14: rejects a protected file even when the Scope covers it", () => {
    deepStrictEqual(verdict("home/", "home/dot_claude/hooks/a.ts"), {
      ok: false,
      reason: "protected",
    });
  });

  it("reports an empty Files section and an invalid Scope", () => {
    deepStrictEqual(planFilesWithinScope("# no files\n", spec("src/"), root), {
      ok: false,
      reason: "no-files",
    });
    deepStrictEqual(verdict("/etc/", "src/a.ts"), {
      ok: false,
      reason: "scope-invalid",
    });
  });

  it("reports a Files entry that cannot be resolved", () => {
    symlinkSync(join(root, "nowhere"), join(root, "dangling"));
    deepStrictEqual(verdict("dangling/", "dangling/a.ts"), {
      ok: false,
      reason: "unresolvable",
    });
  });
});

describe("targetWithinScope", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-target-")));
  const spec = "## Scope\n\n```\nsrc/\nhome/\n```\n";

  it("is true inside the Scope and false outside or under a protected path", () => {
    strictEqual(targetWithinScope(spec, join(root, "src", "b.ts"), root), true);
    strictEqual(
      targetWithinScope(spec, join(root, "other", "c.ts"), root),
      false,
    );
    strictEqual(
      targetWithinScope(spec, join(root, "home", "dot_claude", "x.ts"), root),
      false,
    );
  });

  it("resolves the Scope against the worktree the target lives in", () => {
    const worktree = addWorktree(root, "b");
    strictEqual(
      targetWithinScope(spec, join(worktree, "src", "b.ts"), root),
      true,
    );
  });
});

describe("Scope entries that pass through a symlink", () => {
  const spec = (block: string) => `## Scope\n\n\`\`\`\n${block}\n\`\`\`\n`;
  const plan = (block: string) => `## Files\n\n\`\`\`\n${block}\n\`\`\`\n`;

  it("a link to the checkout root is not a Scope", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-link-")));
    mkdirSync(join(root, "src"));
    symlinkSync(root, join(root, "link"));
    deepStrictEqual(
      planFilesWithinScope(plan("link/src/a.ts"), spec("link/"), root),
      { ok: false, reason: "outside-scope" },
    );
    strictEqual(
      targetWithinScope(spec("link/"), join(root, "src", "a.ts"), root),
      false,
    );
    deepStrictEqual(scopeRowsForOffer(spec("src/\nlink/"), root), [
      { entry: "src/", protected: false },
      { entry: "link/", protected: true },
    ]);
  });

  it("an entry swapped for a symlink after approval stops matching", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-swap-")));
    mkdirSync(join(root, "src"));
    const scope = spec("src/gen/");
    strictEqual(
      targetWithinScope(scope, join(root, "src", "gen", "a.ts"), root),
      true,
    );
    symlinkSync(root, join(root, "src", "gen"));
    strictEqual(
      targetWithinScope(scope, join(root, "other", "x.ts"), root),
      false,
    );
    strictEqual(
      targetWithinScope(scope, join(root, "src", "gen", "a.ts"), root),
      false,
    );
  });
});

describe("scopeRowsForOffer", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wf-offer-")));
  const spec = (block: string) => `## Scope\n\n\`\`\`\n${block}\n\`\`\`\n`;

  it("marks protected rows and keeps the order", () => {
    deepStrictEqual(
      scopeRowsForOffer(
        spec("src/\nhome/dot_claude/\nCONTEXT.md\nlib/a.ts"),
        root,
      ),
      [
        { entry: "src/", protected: false },
        { entry: "home/dot_claude/", protected: true },
        { entry: "CONTEXT.md", protected: true },
        { entry: "lib/a.ts", protected: false },
      ],
    );
  });

  it("is null when every row is protected or the Scope is invalid", () => {
    strictEqual(
      scopeRowsForOffer(spec("docs/decisions/\n.skills/"), root),
      null,
    );
    strictEqual(scopeRowsForOffer(spec(".tmp/sessions/"), root), null);
    strictEqual(scopeRowsForOffer(spec("/etc/"), root), null);
    strictEqual(scopeRowsForOffer("# no scope\n", root), null);
  });

  it("treats a row that cannot be resolved as protected", () => {
    symlinkSync(join(root, "nowhere"), join(root, "dangling"));
    deepStrictEqual(scopeRowsForOffer(spec("src/\ndangling/"), root), [
      { entry: "src/", protected: false },
      { entry: "dangling/", protected: true },
    ]);
  });
});

// ---- GitHub Actions workflow wiring ---------------------------------------------------------
// The workflows are read as text: the repository has no YAML parser, and the checks below only
// need a few top-level keys.

const workflowsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "..",
  ".github",
  "workflows",
);

const readWorkflow = (file: string): string =>
  readFileSync(join(workflowsDir, file), "utf8");

const allWorkflowFiles = (): string[] =>
  readdirSync(workflowsDir)
    .filter((f) => f.endsWith(".yml"))
    .sort();

/** Lines of a top-level key's block, from the line after `key:` to the next top-level key. */
function topBlock(text: string, key: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (start < 0) return "";
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^[A-Za-z_]/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

/** The block under an indent-2 key of `on:`, up to the next indent-2 key. */
function eventBlock(text: string, event: string): string | null {
  const lines = topBlock(text, "on").split("\n");
  const start = lines.findIndex((l) => l.startsWith(`  ${event}:`));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}[A-Za-z_]/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

const hasEvent = (text: string, event: string): boolean =>
  eventBlock(text, event) !== null;

const workflowName = (text: string): string =>
  (/^name: (.+)$/m.exec(text)?.[1] ?? "").replace(/^"(.*)"$/, "$1");

const cronsOf = (text: string): string[] =>
  [...(eventBlock(text, "schedule") ?? "").matchAll(/- cron: "([^"]+)"/g)].map(
    (m) => m[1] ?? "",
  );

/** Job id -> the job's text, in file order. */
function jobsOf(text: string): Map<string, string> {
  const lines = topBlock(text, "jobs").split("\n");
  const jobs = new Map<string, string>();
  let id: string | null = null;
  let body: string[] = [];
  const flush = () => {
    if (id !== null) jobs.set(id, body.join("\n"));
  };
  for (const line of lines) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      flush();
      id = m[1] ?? null;
      body = [];
    } else {
      body.push(line);
    }
  }
  flush();
  return jobs;
}

const jobIf = (job: string): string | null => {
  const m = /^ {4}if: (.+)$/m.exec(job);
  return m ? (m[1] ?? "") : null;
};

/** Names of the inputs a workflow_dispatch declares, each with its type and default. */
function dispatchInputs(text: string): Map<string, string> {
  const block = eventBlock(text, "workflow_dispatch") ?? "";
  const inputs = new Map<string, string>();
  const lines = block.split("\n");
  let current: string | null = null;
  for (const line of lines) {
    const name = /^ {6}([A-Za-z0-9_]+):\s*$/.exec(line);
    if (name) {
      current = name[1] ?? null;
      inputs.set(current ?? "", "");
    } else if (current !== null) {
      const t = /^ {8}(type|default): (.+)$/.exec(line);
      if (t) inputs.set(current, `${inputs.get(current)}${t[1]}=${t[2]};`);
    }
  }
  return inputs;
}

type Ctx = {
  event: string;
  schedule: string;
  macos: boolean;
  full: boolean;
  lint: string;
};

const DAILY = "47 18 * * *";
const WEEKLY = "17 18 * * 0";
const base: Ctx = {
  event: "pull_request",
  schedule: "",
  macos: false,
  full: false,
  lint: "success",
};
const CASES: Record<string, Ctx> = {
  pr: base,
  push: { ...base, event: "push" },
  daily: { ...base, event: "schedule", schedule: DAILY, lint: "success" },
  weekly: { ...base, event: "schedule", schedule: WEEKLY, lint: "skipped" },
  manual: { ...base, event: "workflow_dispatch" },
  manualMacos: { ...base, event: "workflow_dispatch", macos: true },
  manualFull: { ...base, event: "workflow_dispatch", full: true },
  manualMacosLintFailed: {
    ...base,
    event: "workflow_dispatch",
    macos: true,
    lint: "failure",
  },
};

/** Evaluate the small expression subset the workflows use, in JavaScript. */
function evalExpr(expr: string, ctx: Ctx): unknown {
  const inner = expr
    .trim()
    .replace(/^\$\{\{\s*/, "")
    .replace(/\s*\}\}$/, "");
  const js = inner
    .replaceAll("github.event.schedule", "c.schedule")
    .replaceAll("github.event_name", "c.event")
    .replaceAll("inputs.macos", "c.macos")
    .replaceAll("inputs.full", "c.full")
    .replaceAll("needs.lint.result", "c.lint")
    .replaceAll("cancelled()", "false")
    .replaceAll("fromJSON(", "JSON.parse(")
    .replace(/!=(?!=)/g, "!==")
    .replace(/(?<![!=])==(?!=)/g, "===");
  if (/[^\w\s.'"!&|()=[\],*-]/.test(js)) {
    throw new Error(`unsupported expression: ${expr}`);
  }
  return new Function("c", `return (${js});`)(ctx);
}

const matrixOs = (text: string): string => {
  const m = /^ {8}os: (.+)$/m.exec(text);
  return m ? (m[1] ?? "") : "";
};

// Workflows that run on a pull request but are not required by status-check.yml. Both are
// excluded on purpose: the doctor test needs the real chezmoi and the smoke test needs a pinned
// ubuntu image, and neither has been made a required check.
const NOT_REQUIRED_ON_PR = new Set([
  "dotfiles-sync-doctor Tests",
  "Smoke (chezmoi scripts)",
]);

const DAILY_FILES = [
  "ci-lint.yml",
  "ci-typescript.yml",
  "ci-agent-vm.yml",
  "ci-ask-grokbot.yml",
  "ci-dotfiles-sync-doctor.yml",
  "ci-git-worktree-cleanup.yml",
  "ci-plamo-translate.yml",
  "ci-skill-upstreams.yml",
  "ci-smoke-chezmoi.yml",
  "test-shell-compatibility.yml",
];
const WEEKLY_FILES = [
  "ci-typescript.yml",
  "ci-agent-vm.yml",
  "ci-ask-grokbot.yml",
  "ci-dotfiles-sync-doctor.yml",
  "ci-git-worktree-cleanup.yml",
  "test-shell-compatibility.yml",
];
const MATRIX_FILES = WEEKLY_FILES.filter((f) => f !== "ci-typescript.yml");

describe("workflows: status-check wiring", () => {
  it("lists exactly the pull_request workflows, apart from the explicit exclusions", () => {
    const names = new Set<string>();
    for (const file of allWorkflowFiles()) {
      const text = readWorkflow(file);
      if (hasEvent(text, "pull_request")) names.add(workflowName(text));
    }
    ok(names.size >= 5, `found only ${names.size} pull_request workflows`);
    for (const excluded of NOT_REQUIRED_ON_PR) {
      ok(names.has(excluded), `stale exclusion: ${excluded}`);
    }
    const expected = [...names]
      .filter((n) => !NOT_REQUIRED_ON_PR.has(n))
      .sort();

    const status = readWorkflow("status-check.yml");
    const triggers = [
      ...(eventBlock(status, "workflow_run") ?? "").matchAll(
        /^ {6}- "([^"]+)"\s*$/gm,
      ),
    ]
      .map((m) => m[1] ?? "")
      .sort();
    const required = [
      ...(
        /const requiredWorkflows = \[([\s\S]*?)\];/.exec(status)?.[1] ?? ""
      ).matchAll(/'([^']+)'/g),
    ]
      .map((m) => m[1] ?? "")
      .sort();
    deepStrictEqual(triggers, expected);
    deepStrictEqual(required, expected);
  });

  it("runs only for pull_request workflow runs", () => {
    const status = readWorkflow("status-check.yml");
    strictEqual(
      jobIf(jobsOf(status).get("status-check") ?? ""),
      "github.event.workflow_run.event == 'pull_request'",
    );
  });
});

describe("workflows: ci-lint", () => {
  const text = readWorkflow("ci-lint.yml");
  const jobs = jobsOf(text);

  it("is named Lint and has at most 3 jobs", () => {
    strictEqual(workflowName(text), "Lint");
    ok(jobs.size >= 1 && jobs.size <= 3, `jobs: ${[...jobs.keys()]}`);
  });

  it("is the only workflow with a push trigger, and only gitleaks runs on push", () => {
    const withPush = allWorkflowFiles().filter((f) =>
      hasEvent(readWorkflow(f), "push"),
    );
    deepStrictEqual(withPush, ["ci-lint.yml"]);
    for (const [id, job] of jobs) {
      if (id === "gitleaks") strictEqual(jobIf(job), null);
      else strictEqual(jobIf(job), "github.event_name != 'push'", id);
    }
    ok(jobs.has("gitleaks"));
  });

  it("scans the whole history in gitleaks and gives each job its original permissions", () => {
    const gitleaks = jobs.get("gitleaks") ?? "";
    ok(
      /^ {10}fetch-depth: 0$/m.test(gitleaks),
      "gitleaks checkout fetch-depth",
    );
    strictEqual(topBlock(text, "permissions").trim(), "");
    ok(/^permissions: \{\}$/m.test(text));
    for (const [id, job] of jobs) {
      ok(/^ {6}contents: read$/m.test(job), `${id}: contents: read`);
      strictEqual(
        /pull-requests: read/.test(job),
        id === "gitleaks",
        `${id}: pull-requests`,
      );
      ok(!/: write$/m.test(job), `${id}: no write permission`);
    }
  });
});

describe("workflows: triggers", () => {
  it("puts the daily cron on 10 workflows and the weekly cron on the 6 with a macos input", () => {
    for (const file of allWorkflowFiles()) {
      const crons = cronsOf(readWorkflow(file));
      if (!DAILY_FILES.includes(file)) continue;
      const expected = WEEKLY_FILES.includes(file) ? [DAILY, WEEKLY] : [DAILY];
      deepStrictEqual(crons, expected, file);
    }
    for (const file of DAILY_FILES) ok(allWorkflowFiles().includes(file), file);
  });

  it("writes only cron strings that the file schedules when it tells daily from weekly", () => {
    for (const file of DAILY_FILES) {
      const text = readWorkflow(file);
      const crons = cronsOf(text);
      const outside = text.replace(eventBlock(text, "schedule") ?? "", "");
      const used = [...outside.matchAll(/'(\d+ \d+ \* \* [\d*])'/g)].map(
        (m) => m[1] ?? "",
      );
      for (const cron of used) ok(crons.includes(cron), `${file}: ${cron}`);
      if (MATRIX_FILES.includes(file)) {
        ok(used.includes(WEEKLY), `${file}: weekly discriminator`);
      }
    }
  });

  it("gives workflow_dispatch the inputs of the table and no others", () => {
    const withMacos = "type=boolean;default=false;";
    const expected: Record<string, [string, string][]> = {
      "ci-typescript.yml": [
        ["macos", withMacos],
        ["full", withMacos],
      ],
      "ci-agent-vm.yml": [["macos", withMacos]],
      "ci-ask-grokbot.yml": [["macos", withMacos]],
      "ci-dotfiles-sync-doctor.yml": [["macos", withMacos]],
      "ci-git-worktree-cleanup.yml": [["macos", withMacos]],
      "test-shell-compatibility.yml": [["macos", withMacos]],
      "ci-lint.yml": [],
      "ci-plamo-translate.yml": [],
      "ci-skill-upstreams.yml": [],
      "ci-smoke-chezmoi.yml": [],
    };
    for (const file of DAILY_FILES) {
      const text = readWorkflow(file);
      ok(hasEvent(text, "workflow_dispatch"), `${file}: workflow_dispatch`);
      deepStrictEqual(
        [...dispatchInputs(text)],
        expected[file],
        `${file}: inputs`,
      );
    }
  });

  it("selects macos-latest only on the weekly schedule and a manual macos=true run", () => {
    const want: Record<string, string[]> = {
      pr: ["ubuntu-latest"],
      daily: ["ubuntu-latest"],
      weekly: ["macos-latest"],
      manual: ["ubuntu-latest"],
      manualMacos: ["ubuntu-latest", "macos-latest"],
      manualFull: ["ubuntu-latest"],
    };
    for (const file of MATRIX_FILES) {
      const expr = matrixOs(readWorkflow(file));
      ok(expr !== "", `${file}: matrix os`);
      for (const [name, os] of Object.entries(want)) {
        deepStrictEqual(
          evalExpr(expr, CASES[name] as Ctx),
          os,
          `${file} ${name}`,
        );
      }
    }
  });

  it("runs the TypeScript jobs as the plan says on each trigger", () => {
    const jobs = jobsOf(readWorkflow("ci-typescript.yml"));
    const cond = (id: string): string => jobIf(jobs.get(id) ?? "") ?? "true";
    const run = (id: string, name: string): boolean =>
      Boolean(evalExpr(cond(id), CASES[name] as Ctx));
    // lint: skipped only on the weekly schedule.
    for (const name of Object.keys(CASES)) {
      strictEqual(run("lint", name), name !== "weekly", `lint ${name}`);
    }
    // perf and heavy: the daily schedule and a manual full run.
    for (const name of Object.keys(CASES)) {
      strictEqual(
        run("test-slow", name),
        name === "daily" || name === "manualFull",
        `test-slow ${name}`,
      );
    }
    // unit has no condition of its own and waits for lint.
    strictEqual(jobIf(jobs.get("test") ?? ""), null);
    ok(/^ {4}needs: lint$/m.test(jobs.get("test") ?? ""));
    // macOS: the weekly schedule even though lint is skipped; a manual macos=true run only after
    // lint passed; never on a pull request or the daily schedule.
    const mac = (name: string) => run("japanese-check-macos", name);
    strictEqual(mac("pr"), false);
    strictEqual(mac("push"), false);
    strictEqual(mac("daily"), false);
    strictEqual(mac("weekly"), true);
    strictEqual(mac("manual"), false);
    strictEqual(mac("manualMacos"), true);
    strictEqual(mac("manualMacosLintFailed"), false);
    strictEqual(mac("manualFull"), false);
    ok(/^ {4}needs: lint$/m.test(jobs.get("japanese-check-macos") ?? ""));
  });
});

describe("workflows: concurrency", () => {
  it("keeps runs of different kinds apart and cancels only pull_request runs", () => {
    for (const file of DAILY_FILES) {
      const block = topBlock(readWorkflow(file), "concurrency");
      const group = /^ {2}group: (.+)$/m.exec(block)?.[1] ?? "";
      const cancel = /^ {2}cancel-in-progress: (.+)$/m.exec(block)?.[1] ?? "";
      ok(group.includes("github.workflow"), `${file}: workflow in group`);
      ok(group.includes("github.event_name"), `${file}: event_name in group`);
      ok(group.includes("github.event.schedule"), `${file}: schedule in group`);
      ok(group.includes("github.ref"), `${file}: ref in group`);
      strictEqual(
        cancel,
        `\${{ github.event_name == 'pull_request' }}`,
        `${file}: cancel-in-progress`,
      );
    }
    const lintGroup = topBlock(readWorkflow("ci-lint.yml"), "concurrency");
    ok(lintGroup.includes("github.sha"), "ci-lint: sha for push");
  });
});
