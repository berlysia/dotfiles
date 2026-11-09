import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

type Hooks = {
  onCheck?: (path: string) => void;
  onWarmup?: (path: string) => void;
  link?: typeof linkSync;
};

// One cache directory per process, named by pid, so no module-level variable
// is needed (support files hold no state, see test-layout.test.ts). Whether a
// content is ready is read from the disk: a cache file exists only after its
// syntax check and warm-up passed, because a failed one is removed.
function cache(): string {
  const dir = join(realpathSync(tmpdir()), `fake-bin-${process.pid}`);
  if (mkdirSync(dir, { recursive: true }) !== undefined) {
    process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
  return dir;
}

/**
 * Place an executable at dest and return dest. Do not write, append, or chmod
 * dest: it may share an inode. Put varying data in environment variables or a
 * non-executable sibling read via $0 (process.argv[1] for node). Do not use
 * this helper when testing executable hashes, realpaths, or in-place edits.
 * Node/bun fakes may statically import only node: built-ins: imports run before
 * the guard. warmupPath is prepended to PATH for interpreter lookup.
 */
export function writeFakeBin(
  dest: string,
  content: string,
  options?: { warmupPath?: string },
): string {
  return writeFakeBinForTest(dest, content, options, {});
}

/** Internal injection points for tests; not part of writeFakeBin's API. */
export function writeFakeBinForTest(
  dest: string,
  content: string,
  options: { warmupPath?: string } | undefined,
  hooks: Hooks,
): string {
  const firstLine = content.split("\n", 1)[0];
  const words = firstLine.startsWith("#!")
    ? firstLine.slice(2).trim().split(/\s+/)
    : [];
  const interpreter = basename(words[0] || "<missing>");
  const name =
    interpreter === "env" ? basename(words[1] || "<missing>") : interpreter;
  const shell = ["sh", "bash", "zsh", "dash"].includes(name);
  if (!shell && name !== "node" && name !== "bun") {
    throw new TypeError(`Unsupported interpreter ${name} for ${dest}`);
  }
  const guard = shell
    ? '[ -z "$FAKE_BIN_WARMUP" ] || exit 0'
    : "if (process.env.FAKE_BIN_WARMUP) process.exit(0);";
  const newline = content.indexOf("\n");
  const guarded =
    newline < 0
      ? `${content}\n${guard}\n`
      : `${content.slice(0, newline + 1)}${guard}\n${content.slice(newline + 1)}`;
  const path = join(
    cache(),
    createHash("sha256").update(content).digest("hex"),
  );
  const PATH = [
    options?.warmupPath,
    dirname(process.execPath),
    process.env.PATH,
    "/usr/bin",
    "/bin",
  ]
    .filter(Boolean)
    .join(delimiter);
  const warm = (file: string) => {
    hooks.onWarmup?.(file);
    const result = spawnSync(file, [], {
      env: { PATH, FAKE_BIN_WARMUP: "1" },
      stdio: "ignore",
      timeout: 10_000,
    });
    if (result.error || result.status !== 0)
      throw new Error(
        `Warmup ${file}: ${result.error?.message || `exit ${result.status}, signal ${result.signal}`}`,
      );
  };
  if (!existsSync(path)) {
    try {
      writeFileSync(path, guarded, { mode: 0o755 });
      chmodSync(path, 0o755);
      hooks.onCheck?.(path);
      const command = shell
        ? interpreter === "env"
          ? name
          : words[0]
        : process.execPath;
      const result = spawnSync(command, [shell ? "-n" : "--check", path], {
        env: { PATH },
        stdio: "ignore",
        timeout: 10_000,
      });
      if (result.error || result.status !== 0)
        throw new Error(
          `Syntax check ${path}: ${result.error?.message || `exit ${result.status}, signal ${result.signal}`}`,
        );
      warm(path);
    } catch (error) {
      rmSync(path, { force: true });
      throw error;
    }
  }
  try {
    unlinkSync(dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try {
    (hooks.link ?? linkSync)(path, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    copyFileSync(path, dest);
    chmodSync(dest, 0o755);
    warm(dest);
  }
  return dest;
}
