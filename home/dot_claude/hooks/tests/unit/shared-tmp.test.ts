import { strictEqual } from "node:assert";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import {
  linkSharedTmp,
  sharedTmpPaths,
  sharedTmpTarget,
  spellWorktreeTmp,
  findLinkedWorktree,
} from "../../lib/shared-tmp.ts";
import { isStrictlyUnderProjectSubdir } from "../../lib/workflow-fs.ts";
import { classifyExemption } from "../../lib/workflow-gate.ts";
import { isWorkflowDocumentEdit } from "../../lib/workflow-tool-input.ts";
import {
  isLessonsLearnedPath,
  isPlanNumberedPath,
  isSpecPath,
} from "../../lib/workflow-paths.ts";
import { listsTarget } from "../../lib/workflow-files.ts";

test("worktree aliases share document identity before and after migration", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "tmp-alias-")));
  try {
    const root = join(base, "main");
    const wt = join(base, "wt");
    const sibling = join(base, "sibling");
    mkdirSync(join(root, ".tmp"), { recursive: true });
    for (const dir of [wt, sibling]) {
      const admin = join(root, ".git", "worktrees", basename(dir));
      mkdirSync(admin, { recursive: true });
      mkdirSync(dir);
      writeFileSync(join(admin, "commondir"), "../..\n");
      writeFileSync(join(dir, ".git"), `gitdir: ${admin}\n`);
      symlinkSync(join(root, ".tmp"), join(dir, ".tmp"));
    }
    const wf = join(root, ".tmp/sessions/abcd1234");
    const alias = join(wt, ".tmp/sessions/abcd1234");
    const check = () => {
      strictEqual(
        spellWorktreeTmp(join(alias, "new.md"), root),
        join(wf, "new.md"),
      );
      strictEqual(isSpecPath(join(alias, "spec.md"), wf), true);
      strictEqual(isPlanNumberedPath(join(alias, "plan-1.md"), wf), true);
      strictEqual(
        isLessonsLearnedPath(join(alias, "lessons-learned.md"), wf),
        true,
      );
      for (const [file, type] of [
        ["spec.md", "spec"],
        ["plan-1.md", "plan-numbered"],
        ["plan.md", "plan"],
        ["lessons-learned.md", "lessons-learned"],
      ]) {
        strictEqual(
          isWorkflowDocumentEdit(
            "Edit",
            { file_path: join(alias, file as string) },
            wf,
          ).targetType,
          type,
        );
      }
    };
    check();
    const store = join(base, "store");
    rmSync(join(root, ".tmp"), { recursive: true });
    mkdirSync(store);
    symlinkSync(store, join(root, ".tmp"));
    check();
    strictEqual(
      spellWorktreeTmp(
        `${wt}/.tmp/sessions/abcd1234/../otherses/plan.md`,
        root,
      ),
      join(root, ".tmp/sessions/otherses/plan.md"),
    );
    strictEqual(
      spellWorktreeTmp(`${wt}/src/../../other/x.ts`, root),
      `${wt}/src/../../other/x.ts`,
    );
    strictEqual(
      findLinkedWorktree(join(sibling, "new-dir/b.ts"), wt).kind,
      "same-repo",
    );
    strictEqual(
      listsTarget(
        "## Files\n\n```\nsrc/a.ts\n```\n",
        join(sibling, "src/a.ts"),
        wt,
      ),
      true,
    );
    const foreignAdmin = join(base, "foreign/.git/worktrees/wt");
    mkdirSync(foreignAdmin, { recursive: true });
    writeFileSync(join(foreignAdmin, "commondir"), "../..\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${foreignAdmin}\n`);
    strictEqual(
      spellWorktreeTmp(join(alias, "plan.md"), root),
      join(alias, "plan.md"),
    );
    writeFileSync(join(wt, ".git"), "broken");
    strictEqual(
      findLinkedWorktree(join(wt, "new-dir/b.ts"), root).kind,
      "unverifiable",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("shared store is accepted only with private real directories", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "shared-store-")));
  const saved = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = join(base, "state");
    const main = join(base, "repo");
    const common = join(main, ".git");
    const wt = join(base, "wt");
    const admin = join(common, "worktrees", "wt");
    mkdirSync(admin, { recursive: true });
    mkdirSync(wt);
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(wt, ".git"), `gitdir: ${admin}\n`);
    const parent = join(base, "state", "shared-tmp");
    const hash = createHash("sha256").update(common).digest("hex").slice(0, 12);
    const store = join(parent, `${basename(main)}-${hash}`);
    mkdirSync(store, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
    symlinkSync(store, join(main, ".tmp"));
    symlinkSync(join(main, ".tmp"), join(wt, ".tmp"));
    mkdirSync(join(store, "sessions", "abcd1234"), { recursive: true });
    strictEqual(sharedTmpTarget(main), store);
    strictEqual(sharedTmpTarget(wt), store);
    strictEqual(
      isStrictlyUnderProjectSubdir(
        main,
        ".tmp/sessions",
        join(store, "sessions", "abcd1234"),
      ),
      true,
    );
    const wfDir = join(wt, ".tmp", "sessions", "abcd1234");
    strictEqual(
      classifyExemption(
        join(store, "sessions", "abcd1234", "plan.md"),
        wt,
        wfDir,
      ),
      "workflow-document",
    );
    strictEqual(
      classifyExemption(
        join(store, "sessions", "abcd1234", "plan-review.cache.json"),
        wt,
        wfDir,
      ),
      null,
    );
    chmodSync(store, 0o755);
    strictEqual(sharedTmpTarget(main), null);
    chmodSync(store, 0o700);
    rmSync(store, { recursive: true });
    const foreign = join(base, "foreign");
    mkdirSync(foreign);
    symlinkSync(foreign, store);
    strictEqual(sharedTmpTarget(main), null);
    rmSync(store);
    rmSync(parent, { recursive: true });
    symlinkSync(foreign, parent);
    strictEqual(sharedTmpTarget(main), null);
    rmSync(parent);
    rmSync(join(main, ".tmp"));
    symlinkSync(foreign, join(main, ".tmp"));
    strictEqual(sharedTmpTarget(main), null);
    rmSync(join(main, ".tmp"));
    mkdirSync(join(main, ".tmp"));
    strictEqual(sharedTmpTarget(wt), join(main, ".tmp"));
    strictEqual(sharedTmpTarget(main), null);
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
    rmSync(base, { recursive: true, force: true });
  }
});

test("relative XDG_STATE_HOME uses the home state directory", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "shared-relative-")));
  const oldState = process.env.XDG_STATE_HOME;
  const oldHome = process.env.HOME;
  try {
    process.env.HOME = base;
    process.env.XDG_STATE_HOME = "relative/path";
    const main = join(base, "repo");
    mkdirSync(join(main, ".git"), { recursive: true });
    const paths = sharedTmpPaths(main);
    if (!paths) throw new Error("missing paths");
    strictEqual(
      paths.store.startsWith(`${join(base, ".local", "state", "shared-tmp")}/`),
      true,
    );
    mkdirSync(paths.store, { recursive: true, mode: 0o700 });
    chmodSync(join(base, ".local", "state", "shared-tmp"), 0o700);
    symlinkSync(paths.store, join(main, ".tmp"));
    strictEqual(sharedTmpTarget(main), paths.store);
  } finally {
    if (oldState === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = oldState;
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(base, { recursive: true, force: true });
  }
});

test("a competing main .tmp after rename keeps both copies", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "shared-race-")));
  const saved = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = join(base, "state");
    const main = join(base, "repo");
    const wt = join(base, "wt");
    mkdirSync(join(main, ".git"), { recursive: true });
    mkdirSync(join(main, ".tmp"));
    mkdirSync(wt);
    writeFileSync(join(main, ".tmp", "old"), "old");
    const paths = sharedTmpPaths(main);
    if (!paths) throw new Error("missing paths");
    const result = linkSharedTmp(
      wt,
      main,
      () => true,
      join(main, ".git", "info", "exclude"),
      () => {
        mkdirSync(join(main, ".tmp"));
        writeFileSync(join(main, ".tmp", "new"), "new");
      },
    );
    strictEqual(result.kind, "warning");
    strictEqual(readFileSync(join(paths.store, "old"), "utf8"), "old");
    strictEqual(readFileSync(join(wt, ".tmp", "new"), "utf8"), "new");
    if (result.kind === "warning") {
      strictEqual(result.message.includes(paths.store), true);
      strictEqual(result.message.includes(join(main, ".tmp")), true);
      strictEqual(result.message.includes("reconcile"), true);
    }
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
    rmSync(base, { recursive: true, force: true });
  }
});

test("an existing private store can be reused when main .tmp is missing", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "shared-reuse-")));
  const saved = process.env.XDG_STATE_HOME;
  try {
    process.env.XDG_STATE_HOME = join(base, "state");
    const main = join(base, "repo");
    const wt = join(base, "wt");
    mkdirSync(join(main, ".git"), { recursive: true });
    mkdirSync(wt);
    const paths = sharedTmpPaths(main);
    if (!paths) throw new Error("missing paths");
    mkdirSync(paths.store, { recursive: true, mode: 0o700 });
    chmodSync(join(base, "state", "shared-tmp"), 0o700);
    writeFileSync(join(paths.store, "kept"), "content");
    strictEqual(
      linkSharedTmp(wt, main, () => true, join(main, ".git", "info", "exclude"))
        .kind,
      "linked",
    );
    strictEqual(realpathSync(join(main, ".tmp")), paths.store);
    strictEqual(realpathSync(join(wt, ".tmp")), paths.store);
    rmSync(join(main, ".tmp"));
    rmSync(join(wt, ".tmp"));
    chmodSync(paths.store, 0o755);
    strictEqual(
      linkSharedTmp(wt, main, () => true, join(main, ".git", "info", "exclude"))
        .kind,
      "warning",
    );
    strictEqual(sharedTmpTarget(main), null);
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
    rmSync(base, { recursive: true, force: true });
  }
});
