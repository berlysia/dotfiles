// Keeps the common Claude Projects instructions (dotfiles master) in the running conversation.
// The Project instruction field holds only the raw URL, so a compact summary can drop what the
// session read, and a change on master never reaches a running coordinator or thread. This hook
// adds the current full text as additionalContext on startup, clear and compact, and again on
// resume or a new prompt only when master's text differs from what this session last received.
// It never blocks: every failure ends with exit 0 and, at most, a short note.
//
// A cloud thread also gets the global CLAUDE.md and the rules its `@` lines load. It loads
// neither the repository's hooks nor ~/.claude, so the SessionStart hook in
// .claude/settings.json that copies them there never runs (seen 2026-12-17), and the
// instruction to read them by hand was skipped. Together they run past the 10,000 characters
// a hook may add to the conversation, so they are written under this plugin's state folder
// and the added text names the files to read. The coordinator works without a repository,
// and a thread on the person's own computer has the real ~/.claude; neither gets them.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RAW = "https://raw.githubusercontent.com/berlysia/dotfiles/master/";
const BASE = `${RAW}docs/`;
export const SOURCES = [
  { name: "claude-projects.md", url: `${BASE}claude-projects.md` },
  { name: "projects-common.md", url: `${BASE}projects-common.md` },
];
// The global CLAUDE.md as chezmoi's source holds it; `~/.claude/` in it maps to this folder.
const GLOBAL_DIR = `${RAW}home/dot_claude/`;
export const GLOBAL_CLAUDE_MD = {
  name: "~/.claude/CLAUDE.md",
  url: `${GLOBAL_DIR}CLAUDE.md`,
};

/** The rules that the global CLAUDE.md loads with `@~/.claude/rules/<name>.md` lines. */
export function ruleImports(claudeMd) {
  const names = new Set();
  for (const match of claudeMd.matchAll(
    /@~\/\.claude\/(rules\/[A-Za-z0-9._-]+\.md)/g,
  ))
    names.add(match[1]);
  return [...names].map((path) => ({
    name: `~/.claude/${path}`,
    url: `${GLOBAL_DIR}${path}`,
  }));
}

/** Whether this session is a Project thread in the cloud (the coordinator is the parent session). */
export function isCloudThread(env) {
  return (
    env.CLAUDE_CODE_CHILD_SESSION === "1" && env.CLAUDE_CODE_REMOTE === "true"
  );
}
// A prompt within this many ms of the last fetch reuses the cached text instead of fetching.
export const FETCH_INTERVAL_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;
const ALWAYS = new Set(["startup", "clear", "compact"]);

export function digest(texts) {
  const hash = createHash("sha256");
  for (const text of texts) hash.update(`${Buffer.byteLength(text)}\n${text}`);
  return hash.digest("hex").slice(0, 12);
}

// Whether to add the text. `source` is SessionStart's source; a prompt has none.
export function shouldInject({ event, source, current, delivered }) {
  if (current === null) return false;
  if (event === "SessionStart" && ALWAYS.has(source)) return true;
  return current !== delivered;
}

/**
 * The text to add. `docs` are shown in full; `globalFiles` are `{ name, path }` of the global
 * instructions written to disk, which are only named, because a hook's added text is capped.
 */
export function render(docs, hash, globalFiles = []) {
  const head =
    `[projects-instructions] dotfiles master の共通指示の最新の全文（版 ${hash}）。` +
    "これより前に読んだ版や compact の要約に残る版より、この全文を優先する。" +
    "ここにある文書は読み直さなくてよい。";
  const parts = [
    head,
    ...docs.map(
      (doc) => `<document name="${doc.name}">\n${doc.text.trim()}\n</document>`,
    ),
  ];
  if (globalFiles.length > 0) {
    const dir = globalFiles[0].path.slice(
      0,
      globalFiles[0].path.lastIndexOf("/"),
    );
    parts.push(
      [
        "[projects-instructions] このスレッドにはグローバル CLAUDE.md が読み込まれていない。" +
          "作業を始める前に、次のファイルを Read ツールで全部読み、従う（同じ版を読み終えていれば読み直さなくてよい）。" +
          `本文中の \`~/.claude/\` は \`${dir}/\` に読み替える。`,
        ...globalFiles.map((file) => `- ${file.name}: ${file.path}`),
      ].join("\n"),
    );
  }
  return parts.join("\n\n");
}

/** Writes the global instructions under `dir` and returns where each one went. */
export function writeGlobal(dir, globals) {
  const files = [];
  for (const doc of globals) {
    const path = join(dir, doc.name.replace(/^~\/\.claude\//, ""));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, doc.text);
    files.push({ name: doc.name, path });
  }
  return files;
}

function stateDir(env) {
  return join(env.HOME || homedir(), ".claude", "projects-instructions");
}
function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}
function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value)}\n`);
  renameSync(tmp, path);
}

async function fetchText(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response.text();
}

async function fetchAll(sources, fetcher) {
  return Promise.all(
    sources.map(async (source) => ({
      name: source.name,
      text: await fetcher(source.url),
    })),
  );
}

// Every document a session of this kind gets. The global ones are marked.
async function collect(thread, fetcher) {
  const docs = await fetchAll(SOURCES, fetcher);
  if (!thread) return docs;
  const [claudeMd] = await fetchAll([GLOBAL_CLAUDE_MD], fetcher);
  const rules = await fetchAll(ruleImports(claudeMd.text), fetcher);
  return [
    ...docs,
    ...[claudeMd, ...rules].map((doc) => ({ ...doc, global: true })),
  ];
}

// Returns the docs to use: fresh from master, or the last good copy when the fetch fails or ran
// recently. `fetchedAt` gates prompts only; SessionStart always tries to fetch.
async function loadDocs(dir, { force, now, fetcher, thread }) {
  const cachePath = join(dir, thread ? "cache-thread.json" : "cache.json");
  const cache = readJson(cachePath);
  if (!force && cache !== null && now - cache.fetchedAt < FETCH_INTERVAL_MS)
    return cache.docs;
  try {
    const docs = await collect(thread, fetcher);
    writeJson(cachePath, { fetchedAt: now, docs });
    return docs;
  } catch {
    return cache?.docs ?? null;
  }
}

export async function run(
  input,
  { env = process.env, now = Date.now(), fetcher = fetchText } = {},
) {
  if (env.CLAUDE_CODE_PROJECTS_SESSION !== "1") return null;
  const event = input.hook_event_name;
  if (event !== "SessionStart" && event !== "UserPromptSubmit") return null;
  const session = String(input.session_id || "unknown").replace(
    /[^A-Za-z0-9_-]/g,
    "_",
  );
  const dir = stateDir(env);
  mkdirSync(join(dir, "sessions"), { recursive: true });
  const docs = await loadDocs(dir, {
    force: event === "SessionStart",
    now,
    fetcher,
    thread: isCloudThread(env),
  });
  const current = docs === null ? null : digest(docs.map((doc) => doc.text));
  const statePath = join(dir, "sessions", `${session}.json`);
  const delivered = readJson(statePath)?.hash ?? null;
  if (!shouldInject({ event, source: input.source, current, delivered })) {
    if (docs === null && event === "SessionStart" && ALWAYS.has(input.source))
      return output(
        event,
        "[projects-instructions] 共通指示を取得できなかった。指示欄にある raw URL を自分で読む。",
      );
    return null;
  }
  writeJson(statePath, { hash: current, at: new Date(now).toISOString() });
  const globalFiles = writeGlobal(
    join(dir, "global"),
    docs.filter((doc) => doc.global),
  );
  return output(
    event,
    render(
      docs.filter((doc) => !doc.global),
      current,
      globalFiles,
    ),
  );
}

function output(event, text) {
  return {
    hookSpecificOutput: { hookEventName: event, additionalContext: text },
  };
}

async function main() {
  let input = {};
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    input = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    input = {};
  }
  try {
    const result = await run(input);
    if (result !== null) process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(
      `[projects-instructions] ${error?.message ?? error}\n`,
    );
  }
  process.exitCode = 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
