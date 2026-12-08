// Keeps the common Claude Projects instructions (dotfiles master) in the running conversation.
// The Project instruction field holds only the raw URL, so a compact summary can drop what the
// session read, and a change on master never reaches a running coordinator or thread. This hook
// adds the current full text as additionalContext on startup, clear and compact, and again on
// resume or a new prompt only when master's text differs from what this session last received.
// It never blocks: every failure ends with exit 0 and, at most, a short note.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE = "https://raw.githubusercontent.com/berlysia/dotfiles/master/docs/";
export const SOURCES = [
  { name: "claude-projects.md", url: `${BASE}claude-projects.md` },
  { name: "projects-common.md", url: `${BASE}projects-common.md` },
];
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

export function render(docs, hash) {
  const head =
    `[projects-instructions] dotfiles master の共通指示の最新の全文（版 ${hash}）。` +
    "これより前に読んだ版や compact の要約に残る版より、この全文を優先する。" +
    "ここにある文書は読み直さなくてよい。";
  return [
    head,
    ...docs.map(
      (doc) => `<document name="${doc.name}">\n${doc.text.trim()}\n</document>`,
    ),
  ].join("\n\n");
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

// Returns the docs to use: fresh from master, or the last good copy when the fetch fails or ran
// recently. `fetchedAt` gates prompts only; SessionStart always tries to fetch.
async function loadDocs(dir, { force, now, fetcher }) {
  const cache = readJson(join(dir, "cache.json"));
  if (!force && cache !== null && now - cache.fetchedAt < FETCH_INTERVAL_MS)
    return cache.docs;
  try {
    const docs = [];
    for (const source of SOURCES)
      docs.push({ name: source.name, text: await fetcher(source.url) });
    writeJson(join(dir, "cache.json"), { fetchedAt: now, docs });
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
  return output(event, render(docs, current));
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
