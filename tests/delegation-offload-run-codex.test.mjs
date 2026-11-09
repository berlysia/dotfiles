import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  listPending,
  openStore,
} from "../home/dot_local/share/delegation/store.ts";
import {
  checkLaunchDir,
  collectOffloadInputs,
} from "../home/dot_local/share/delegation/offload.ts";
import { withOffloadWorld } from "./lib/delegation-offload-world.mjs";

test("checkLaunchDir: home worktree allows the installer contents in ~/.opencode", async () => {
  await withOffloadWorld((w) => {
    const result = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(result.ok, true, result.ok ? "" : result.reason);
  });
});

test("checkLaunchDir: refuses ~/opencode.jsonc while skipping ~/.opencode", async () => {
  await withOffloadWorld((w) => {
    const path = join(w.root, "opencode.jsonc");
    writeFileSync(path, "{}\n");
    const result = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes(path), result.reason);
  });
});

test("checkLaunchDir: refuses ~/opencode.json while skipping ~/.opencode", async () => {
  await withOffloadWorld((w) => {
    const path = join(w.root, "opencode.json");
    writeFileSync(path, "{}\n");
    const result = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes(path), result.reason);
  });
});

test("checkLaunchDir: refuses .opencode between home and the worktree", async () => {
  await withOffloadWorld((w) => {
    const path = join(w.root, "work", ".opencode");
    mkdirSync(path);
    const result = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes(path), result.reason);
  });
});

test("checkLaunchDir: refuses .opencode inside the worktree", async () => {
  await withOffloadWorld((w) => {
    const path = join(w.repo, ".opencode");
    mkdirSync(path);
    const result = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes(path), result.reason);
  });
});

// The symlink rule of the entrance (--write): refuse only a link whose target
// is edit-denied while its own name is not. The deny lists are the real
// exposure-rules.json, loaded by checkLaunchDir itself.
function linkEntrance(w, links, write) {
  const made = [];
  try {
    for (const [name, target] of links) {
      mkdirSync(dirname(join(w.repo, name)), { recursive: true });
      symlinkSync(target, join(w.repo, name));
      made.push(join(w.repo, name));
    }
    return checkLaunchDir({ dir: w.repo, write, home: w.root });
  } finally {
    for (const path of made) rmSync(path, { force: true });
  }
}

test("checkLaunchDir --write: links that cannot reach a protected file by an unprotected name pass", async () => {
  await withOffloadWorld((w) => {
    writeFileSync(join(w.repo, "CLAUDE.md"), "x");
    mkdirSync(join(w.repo, ".skills"));
    writeFileSync(join(w.repo, ".skills", "s.md"), "x");
    mkdirSync(join(w.repo, "src"));
    writeFileSync(join(w.repo, "src", "a.txt"), "x");
    for (const link of [
      ["AGENTS.md", "CLAUDE.md"], // both names edit-denied
      [".codex/skills", "../.skills"], // only the link is denied
      [".github/workflows/l.txt", "../../src/a.txt"], // only the link is denied
    ]) {
      for (const write of [true, false]) {
        const r = linkEntrance(w, [link], write);
        assert.equal(
          r.ok,
          true,
          `${link[0]} write=${write}: ${r.ok ? "" : r.reason}`,
        );
      }
    }
  });
});

test("checkLaunchDir --write: an unprotected name for a protected target is refused, and only with --write", async () => {
  await withOffloadWorld((w) => {
    writeFileSync(join(w.repo, "CLAUDE.md"), "x");
    const refused = linkEntrance(w, [["notes.md", "CLAUDE.md"]], true);
    assert.equal(refused.ok, false);
    assert.ok(
      refused.reason.includes(
        "保護された実体を保護されない名前で書ける symlink",
      ),
      refused.reason,
    );
    assert.ok(refused.reason.includes("notes.md"), refused.reason);
    const readOnly = linkEntrance(w, [["notes.md", "CLAUDE.md"]], false);
    assert.equal(readOnly.ok, true, readOnly.ok ? "" : readOnly.reason);
  });
});

test("checkLaunchDir --write: outside, broken and read-denied links are still refused", async () => {
  await withOffloadWorld((w) => {
    const outside = join(w.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(w.repo, ".env"), "x");
    const cases = [
      ["out", outside, "作業ツリーの外を指す symlink"],
      ["gone", "missing-target", "壊れた symlink か循環"],
      ["secret", ".env", "読み取り不可のパスを指す symlink"],
    ];
    for (const [name, target, reason] of cases) {
      for (const write of [true, false]) {
        const r = linkEntrance(w, [[name, target]], write);
        assert.equal(r.ok, false, `${name} write=${write}`);
        assert.ok(r.reason.includes(reason), `${name}: ${r.reason}`);
      }
    }
  });
});

test("~/.opencode/plugin: launch-dir check skips it but collection reports its path", async () => {
  await withOffloadWorld((w) => {
    const path = join(w.legacy, "plugin");
    mkdirSync(path);
    const launch = checkLaunchDir({
      dir: w.repo,
      write: false,
      home: w.root,
    });
    assert.equal(launch.ok, true, launch.ok ? "" : launch.reason);
    assert.ok(collectOffloadInputs(w.env).foundConfigPaths.includes(path));
  });
});

test("runOffload: existing ~/.opencode/plugin is refused by verification", async () => {
  await withOffloadWorld(async (w) => {
    const plugin = join(w.legacy, "plugin");
    mkdirSync(plugin);
    w.writeRecord();
    const result = await w.run();
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /拒否（verify）/);
    assert.ok(result.stderr.includes(plugin), result.stderr);
    assert.equal(w.logResults().at(-1).result, "verify");
    assert.equal(existsSync(w.marker), false);
  });
});

test("runOffload: an otherwise identical installer setup launches", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord();
    const result = await w.run();
    assert.equal(result.code, 0, result.stderr);
    assert.equal(existsSync(w.marker), true);
    assert.equal(w.logResults().at(-1).result, "spawned");
  });
});

test("runOffload: Codex owns one completed pending and emits its adoption ID", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord();
    w.env.CODEX_THREAD_ID = "codex-session";
    const result = await w.run();
    assert.equal(result.code, 0, result.stderr);
    const pending = listPending(openStore(w.env));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].sessionId, "codex-session");
    assert.equal(pending[0].harness, "opencode");
    assert.equal(pending[0].endReason, "answer");
    assert.ok(pending[0].closedAt);
    assert.match(result.stderr, new RegExp(pending[0].id));
  });
});

test("runOffload: Codex pending records the explicit variant as effort", async () => {
  await withOffloadWorld(async (w) => {
    w.writeRecord(["opencode-go/deepseek-v4.1-flash"]);
    w.env.CODEX_THREAD_ID = "codex-session";
    const result = await w.run({
      model: "opencode-go/deepseek-v4.1-flash",
      variant: "high",
    });
    assert.equal(result.code, 0, result.stderr);
    const pending = listPending(openStore(w.env));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(pending[0].effort, "high");
  });
});
