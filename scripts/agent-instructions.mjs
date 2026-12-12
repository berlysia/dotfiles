import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const startMarker = "<!-- agent-principles:start -->";
export const endMarker = "<!-- agent-principles:end -->";
export const templateInput = '{{ template "agent-principles.md" . }}';
export const instructionTargets = [
  "home/dot_claude/CLAUDE.md",
  "home/dot_codex/AGENTS.md",
  "home/dot_gemini/config/GEMINI.md",
];
export const recoveryPath = ".tmp/agent-instructions-recovery";
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = "home/.chezmoitemplates/agent-principles.md";
const hash = (body) => createHash("sha256").update(body).digest("hex");

function snapshot(root, path) {
  const fullPath = join(root, path);
  const stat = lstatSync(fullPath);
  const resolved = relative(realpathSync(root), realpathSync(fullPath));
  if (
    !stat.isFile() ||
    resolved === ".." ||
    resolved.startsWith(`..${sep}`) ||
    resolve(root, resolved) !== realpathSync(fullPath)
  ) {
    throw new Error(`Not a regular file inside the worktree: ${path}`);
  }
  return {
    path,
    text: readFileSync(fullPath, "utf8"),
    mode: stat.mode & 0o7777,
  };
}

export function principleBlock(text) {
  const starts = [...text.matchAll(/<!-- agent-principles:start -->/g)];
  const ends = [...text.matchAll(/<!-- agent-principles:end -->/g)];
  if (
    starts.length !== 1 ||
    ends.length !== 1 ||
    starts[0].index >= ends[0].index
  ) {
    throw new Error("Expected one ordered pair of agent-principles markers");
  }
  const start = starts[0].index;
  const end = ends[0].index + endMarker.length;
  if (
    (start > 0 && text[start - 1] !== "\n") ||
    text[start + startMarker.length] !== "\n" ||
    text[ends[0].index - 1] !== "\n" ||
    (end < text.length && text[end] !== "\n")
  ) {
    throw new Error("Agent-principles markers must occupy their own lines");
  }
  return { start, end, text: text.slice(start, end) };
}

function renderPrinciples(root, execute) {
  const result = execute(
    "chezmoi",
    ["execute-template", "--source", join(root, "home")],
    { input: templateInput, encoding: "utf8" },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `chezmoi execute-template failed: ${result.error?.message || result.stderr || result.status}`,
    );
  }
  if (!result.stdout?.trim()) throw new Error("Empty generated principles");
  return result.stdout;
}

function unchanged(root, expected) {
  const current = snapshot(root, expected.path);
  if (current.text !== expected.text || current.mode !== expected.mode) {
    throw new Error(`Concurrent edit detected: ${expected.path}`);
  }
}

function save(path, text, mode) {
  writeFileSync(path, text, { flag: "wx", mode });
  chmodSync(path, mode);
}

// Options are test seams; the CLI fixes the root, template and output paths.
export function synchronizeInstructions({
  root = repositoryRoot,
  write = false,
  execute = spawnSync,
  replace = renameSync,
} = {}) {
  root = realpathSync(root);
  const recovery = join(root, recoveryPath);
  if (existsSync(recovery)) {
    throw new Error(`Unfinished instruction update; inspect ${recovery}`);
  }
  const sourceFile = snapshot(root, sourcePath);
  const source = sourceFile.text;
  if (!source.trim() || source.includes("{{") || source.includes("}}")) {
    throw new Error("Principles must be nonempty static Markdown");
  }
  if (source.includes(startMarker) || source.includes(endMarker)) {
    throw new Error("Principles must not contain boundary markers");
  }
  const originals = instructionTargets.map((path) => snapshot(root, path));
  const blocks = originals.map((file) => principleBlock(file.text));
  const rendered = renderPrinciples(root, execute);
  if (rendered !== source) {
    throw new Error("Rendered principles differ from the static source");
  }
  const block = `${startMarker}\n\n${rendered.trimEnd()}\n\n${endMarker}`;
  const updates = originals.map((file, index) => ({
    ...file,
    text:
      file.text.slice(0, blocks[index].start) +
      block +
      file.text.slice(blocks[index].end),
  }));
  const changed = updates.filter(
    (file, index) => file.text !== originals[index].text,
  );
  if (!write) {
    if (changed.length) {
      throw new Error(
        `Generated instructions are stale: ${changed.map((f) => f.path).join(", ")}`,
      );
    }
    return { changed: 0 };
  }
  if (!changed.length) return { changed: 0 };

  mkdirSync(dirname(recovery), { recursive: true });
  mkdirSync(recovery, { mode: 0o700 });
  chmodSync(recovery, 0o700);
  const run = randomUUID();
  const stages = instructionTargets.map(
    (path) => `${join(root, path)}.${run}.tmp`,
  );
  const replaced = [];
  try {
    originals.forEach((file, index) => {
      save(join(recovery, `old-${index}.md`), file.text, file.mode);
      save(join(recovery, `new-${index}.md`), updates[index].text, file.mode);
    });
    save(
      join(recovery, "manifest.json"),
      `${JSON.stringify(
        {
          version: 1,
          files: originals.map((file, index) => ({
            path: file.path,
            mode: file.mode,
            old: `old-${index}.md`,
            new: `new-${index}.md`,
            oldSha256: hash(file.text),
            newSha256: hash(updates[index].text),
            stage: relative(root, stages[index]),
          })),
        },
        null,
        2,
      )}\n`,
      0o600,
    );
    updates.forEach((file, index) => save(stages[index], file.text, file.mode));
    unchanged(root, sourceFile);
    originals.forEach((file) => unchanged(root, file));
    for (let index = 0; index < updates.length; index++) {
      unchanged(root, originals[index]);
      replace(stages[index], join(root, updates[index].path));
      replaced.push(index);
    }
    updates.forEach((file) => unchanged(root, file));
  } catch (error) {
    const failures = [error];
    for (const index of replaced.reverse()) {
      try {
        unchanged(root, updates[index]);
        save(stages[index], originals[index].text, originals[index].mode);
        replace(stages[index], join(root, originals[index].path));
      } catch (restoreError) {
        failures.push(restoreError);
      }
    }
    for (const file of originals) {
      try {
        unchanged(root, file);
      } catch (verifyError) {
        failures.push(verifyError);
      }
    }
    if (failures.length === 1) {
      stages.forEach((path) => rmSync(path, { force: true }));
      rmSync(recovery, { recursive: true });
    }
    throw new AggregateError(
      failures,
      `${failures.map((failure) => failure.message).join("; ")}${failures.length > 1 ? `; recovery retained at ${recovery}` : "; originals restored"}`,
    );
  }
  stages.forEach((path) => rmSync(path, { force: true }));
  rmSync(recovery, { recursive: true });
  return { changed: changed.length };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const args = process.argv.slice(2);
    if (
      args.length > 1 ||
      (args.length === 1 && !["--check", "--write"].includes(args[0]))
    ) {
      throw new Error(
        "Usage: node scripts/agent-instructions.mjs [--check|--write]",
      );
    }
    const result = synchronizeInstructions({ write: args[0] === "--write" });
    console.log(`Agent instructions verified; ${result.changed} updated`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
