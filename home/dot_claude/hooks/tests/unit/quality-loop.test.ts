#!/usr/bin/env node --test

import { deepStrictEqual, strictEqual } from "node:assert";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import {
  detectFormatters,
  findLocalBin,
  formatArgs,
  getDetailedLinters,
  getLinters,
  isInsideRepo,
  type QualityRuntime,
  runFormat,
  runFormatDetailed,
} from "../../implementations/quality-loop.ts";
import { evaluateQualityResult } from "../../lib/quality-result.ts";
import {
  cleanupTempDirs,
  installBin,
  makeDir,
  setupFormatRepo,
  writeFile,
} from "../support/quality-loop-helpers.ts";

after(cleanupTempDirs);

describe("detectFormatters", () => {
  it("detects oxfmt from .oxfmtrc.json", () => {
    const root = makeDir();
    writeFile(join(root, ".oxfmtrc.json"), "{}");
    deepStrictEqual(detectFormatters(root), ["oxfmt"]);
  });

  it("detects oxfmt from .oxfmtrc.jsonc", () => {
    const root = makeDir();
    writeFile(join(root, ".oxfmtrc.jsonc"), "{}");
    deepStrictEqual(detectFormatters(root), ["oxfmt"]);
  });

  it("detects biome from biome.json", () => {
    const root = makeDir();
    writeFile(join(root, "biome.json"), "{}");
    deepStrictEqual(detectFormatters(root), ["biome"]);
  });

  it("detects prettier from .prettierrc", () => {
    const root = makeDir();
    writeFile(join(root, ".prettierrc"), "{}");
    deepStrictEqual(detectFormatters(root), ["prettier"]);
  });

  it("detects prettier from the package.json key", () => {
    const root = makeDir();
    writeFile(join(root, "package.json"), '{"prettier": {}}');
    deepStrictEqual(detectFormatters(root), ["prettier"]);
  });

  it("returns [] for a broken package.json", () => {
    const root = makeDir();
    writeFile(join(root, "package.json"), "{ not json");
    deepStrictEqual(detectFormatters(root), []);
  });

  it("orders coexisting configs oxfmt before prettier", () => {
    const root = makeDir();
    writeFile(join(root, ".oxfmtrc.json"), "{}");
    writeFile(join(root, ".prettierrc"), "{}");
    deepStrictEqual(detectFormatters(root), ["oxfmt", "prettier"]);
  });

  it("returns [] when nothing is configured", () => {
    deepStrictEqual(detectFormatters(makeDir()), []);
  });
});

describe("formatArgs", () => {
  it("builds oxfmt args without .oxfmtignore", () => {
    const root = makeDir();
    deepStrictEqual(formatArgs("oxfmt", "/x/a.ts", root), [
      "--write",
      "/x/a.ts",
    ]);
  });

  it("adds --ignore-path when .oxfmtignore exists", () => {
    const root = makeDir();
    writeFile(join(root, ".oxfmtignore"), "");
    deepStrictEqual(formatArgs("oxfmt", "/x/a.ts", root), [
      "--write",
      "--ignore-path",
      ".oxfmtignore",
      "/x/a.ts",
    ]);
  });

  it("builds prettier args", () => {
    deepStrictEqual(formatArgs("prettier", "/x/a.ts", makeDir()), [
      "--write",
      "--ignore-unknown",
      "/x/a.ts",
    ]);
  });

  it("builds biome args", () => {
    deepStrictEqual(formatArgs("biome", "/x/a.ts", makeDir()), [
      "format",
      "--write",
      "--no-errors-on-unmatched",
      "/x/a.ts",
    ]);
  });
});

describe("findLocalBin", () => {
  it("finds the bin in the second root only", () => {
    const worktree = makeDir();
    const parent = makeDir();
    const bin = installBin(parent, "oxfmt", "exit 0");
    strictEqual(findLocalBin([worktree, parent], "oxfmt"), bin);
  });

  it("does not look above the given roots", () => {
    const outer = makeDir();
    installBin(outer, "oxfmt", "exit 0");
    const inner = join(outer, "inner");
    mkdirSync(inner);
    strictEqual(findLocalBin([inner], "oxfmt"), null);
  });

  it("returns null when no root has it", () => {
    strictEqual(findLocalBin([makeDir(), makeDir()], "oxfmt"), null);
  });
});

describe("isInsideRepo", () => {
  it("rejects a sibling directory sharing the root as a prefix", () => {
    const base = makeDir();
    const root = join(base, "repo");
    writeFile(join(root, "keep"), "");
    writeFile(join(base, "repo-evil", "x.ts"), "");
    strictEqual(isInsideRepo(join(base, "repo-evil", "x.ts"), root), false);
  });

  it("accepts a file inside the root", () => {
    const base = makeDir();
    const root = join(base, "repo");
    writeFile(join(root, "x.ts"), "");
    strictEqual(isInsideRepo(join(root, "x.ts"), root), true);
  });

  it("rejects a symlink that points outside the root", () => {
    const base = makeDir();
    const root = join(base, "repo");
    mkdirSync(root);
    writeFile(join(base, "outside.ts"), "");
    symlinkSync(join(base, "outside.ts"), join(root, "link.ts"));
    strictEqual(isInsideRepo(join(root, "link.ts"), root), false);
  });
});

describe("runFormat", () => {
  it("returns null when no formatter is configured", () => {
    const { root, file } = setupFormatRepo();
    strictEqual(runFormat(file, root), null);
  });
});

function runtimeWith(
  execute: QualityRuntime["execute"] = () => {},
): QualityRuntime {
  return {
    execute,
    binRoots: (root) => [root],
    readHash(file) {
      return createHash("sha256").update(readFileSync(file)).digest("hex");
    },
  };
}

function configuredFormatter(): { root: string; file: string } {
  const repo = setupFormatRepo();
  writeFile(join(repo.root, ".oxfmtrc.json"), "{}");
  installBin(repo.root, "oxfmt", "exit 0");
  return repo;
}

describe("detailed quality results", () => {
  it("only passes an executed check on the same known single-file version", () => {
    const { root, file } = configuredFormatter();
    let calls = 0;
    const result = runFormatDetailed(
      file,
      root,
      10,
      runtimeWith(() => {
        calls++;
      }),
    );
    strictEqual(calls, 1);
    strictEqual(result.diagnostic, null);
    strictEqual(result.quality.status, "passed");
    strictEqual(result.quality.execution, "succeeded");
    strictEqual(result.quality.version, "unchanged");
    strictEqual(result.quality.scope, "single-file");
    deepStrictEqual(Object.keys(result.quality).sort(), [
      "afterHash",
      "beforeHash",
      "execution",
      "exitCode",
      "kind",
      "scope",
      "status",
      "version",
    ]);
  });

  it("keeps a formatter's successful rewrite separate from a checked version", () => {
    const { root, file } = configuredFormatter();
    const result = runFormatDetailed(
      file,
      root,
      10,
      runtimeWith(() => writeFile(file, "const a = 1;\n")),
    );
    strictEqual(result.diagnostic, null);
    strictEqual(result.quality.execution, "succeeded");
    strictEqual(result.quality.version, "changed");
    strictEqual(result.quality.status, "recheck-required");
  });

  it("does not skip execution or diagnostics when a version cannot be read", () => {
    const { root, file } = configuredFormatter();
    let calls = 0;
    const result = runFormatDetailed(file, root, 10, {
      binRoots: (root) => [root],
      execute() {
        calls++;
        throw { status: 1, stderr: "invalid configuration" };
      },
      readHash() {
        throw new Error("unreadable");
      },
    });
    strictEqual(calls, 1);
    strictEqual(result.quality.status, "failed");
    strictEqual(result.quality.version, "unknown");
    strictEqual(
      result.diagnostic?.output,
      "oxfmt failed: invalid configuration",
    );
  });

  it("requires rechecking when a successful invocation has an unknown version", () => {
    const { root, file } = configuredFormatter();
    const result = runFormatDetailed(file, root, 10, {
      binRoots: (root) => [root],
      execute() {},
      readHash: () => null,
    });
    strictEqual(result.quality.execution, "succeeded");
    strictEqual(result.quality.status, "recheck-required");
  });

  it("does not read or invoke checks for unsupported files", () => {
    const { root } = configuredFormatter();
    const file = join(root, "unsupported.md");
    let calls = 0;
    const runtime: QualityRuntime = {
      execute() {
        calls++;
      },
      readHash() {
        calls++;
        return null;
      },
    };
    strictEqual(
      runFormatDetailed(file, root, 10, runtime).quality.status,
      "unchecked",
    );
    deepStrictEqual(getDetailedLinters(file, root, runtime), []);
    deepStrictEqual(getLinters(file, root), []);
    strictEqual(calls, 0);
  });

  it("records absent tools as unavailable without changing the formatter notice", () => {
    const { root, file } = setupFormatRepo();
    writeFile(join(root, ".oxfmtrc.json"), "{}");
    const runtime = runtimeWith(() => {
      throw new Error("must not execute");
    });
    const format = runFormatDetailed(file, root, 10, runtime);
    strictEqual(format.quality.status, "unavailable");
    strictEqual(format.diagnostic?.tool, "formatter");
    const lint = getDetailedLinters(file, root, runtime)[1]();
    strictEqual(lint.quality.status, "unavailable");
    strictEqual(lint.diagnostic, null);
  });

  it("distinguishes silent failure, startup failure and timeout", () => {
    const { root, file } = configuredFormatter();
    installBin(root, "oxlint", "exit 0");
    for (const [error, expected] of [
      [{ status: 1 }, "failed"],
      [{ status: null, signal: "SIGTERM" }, "failed"],
      [{ code: "ENOENT" }, "unavailable"],
      [{ code: "EACCES" }, "unavailable"],
      [{ code: "ETIMEDOUT", status: null, signal: "SIGTERM" }, "unavailable"],
    ] as const) {
      let calls = 0;
      const runtime = runtimeWith(() => {
        calls++;
        throw error;
      });
      const format = runFormatDetailed(file, root, 10, runtime);
      const lint = getDetailedLinters(file, root, runtime)[1]();
      strictEqual(calls, 2);
      strictEqual(format.quality.status, expected);
      strictEqual(format.diagnostic?.tool, "formatter");
      strictEqual(lint.quality.status, expected);
      strictEqual(lint.diagnostic, null);
    }
  });

  it("clears version facts for an excluded oxfmt result", () => {
    const { root, file } = configuredFormatter();
    const result = runFormatDetailed(
      file,
      root,
      10,
      runtimeWith(() => {
        throw { status: 2, stderr: "Expected at least one target file" };
      }),
    );
    strictEqual(result.diagnostic, null);
    strictEqual(result.quality.execution, "excluded");
    strictEqual(result.quality.status, "unchecked");
    strictEqual(result.quality.beforeHash, null);
    strictEqual(result.quality.afterHash, null);
  });

  it("detects a version changed during lint without expanding its scope", () => {
    const { root, file } = setupFormatRepo();
    installBin(root, "oxlint", "exit 0");
    const result = getDetailedLinters(
      file,
      root,
      runtimeWith(() => writeFile(file, "const newer = 2;\n")),
    )[1]();
    strictEqual(result.quality.kind, "lint");
    strictEqual(result.quality.scope, "single-file");
    strictEqual(result.quality.status, "recheck-required");
    strictEqual(result.quality.version, "changed");
  });

  it("passes shellcheck arguments without shell interpolation", () => {
    const root = makeDir();
    const file = join(root, '$(touch unexpected) "quoted".sh');
    writeFile(file, "#!/bin/sh\necho safe\n");
    let calls = 0;
    const result = getDetailedLinters(
      file,
      root,
      runtimeWith((command, args) => {
        calls++;
        strictEqual(command, "shellcheck");
        deepStrictEqual(args, ["--severity=warning", file]);
      }),
    )[0]();
    strictEqual(calls, 1);
    strictEqual(result.quality.status, "passed");
  });

  it("keeps the missing-shellcheck notification after removing shell execution", () => {
    const root = makeDir();
    const file = join(root, "check.sh");
    writeFile(file, "#!/bin/sh\necho safe\n");
    for (const [code, output] of [
      ["ENOENT", "shellcheck: not found"],
      ["EACCES", "shellcheck: permission denied"],
    ]) {
      const result = getDetailedLinters(
        file,
        root,
        runtimeWith(() => {
          throw { code };
        }),
      )[0]();
      strictEqual(result.quality.status, "unavailable");
      strictEqual(result.diagnostic?.tool, "shellcheck");
      strictEqual(result.diagnostic?.output, output);
    }
  });

  it("keeps a failed invocation distinct from changed version facts", () => {
    const result = evaluateQualityResult({
      kind: "lint",
      beforeHash: "a".repeat(64),
      afterHash: "b".repeat(64),
      execution: { status: "exited", exitCode: 1 },
    });
    strictEqual(result.status, "failed");
    strictEqual(result.version, "changed");
    strictEqual(result.execution, "failed");
  });
});
