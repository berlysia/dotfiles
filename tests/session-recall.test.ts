import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { indexLocal } from "../home/dot_local/share/session-recall/corpus.ts";
import {
  parseClaudeLine,
  parseCodexLine,
} from "../home/dot_local/share/session-recall/extract.ts";
import { runCli } from "../home/dot_local/share/session-recall/main.ts";
import {
  loadConfig,
  pathsFor,
} from "../home/dot_local/share/session-recall/paths.ts";
import { planPull } from "../home/dot_local/share/session-recall/pull.ts";
import {
  ingest,
  openStore,
} from "../home/dot_local/share/session-recall/store.ts";

const roots: string[] = [];
after(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});
function tempHome(machine = "citrine", hosts: unknown[] = []): string {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "session-recall-")));
  roots.push(home);
  const config = join(home, ".config/session-recall/config.json");
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({ machine, hosts }));
  return home;
}
const NOW = new Date("2026-12-06T12:00:00Z");
const deps = (home: string) => ({ home, now: () => NOW });
const lines = (rows: unknown[]) =>
  rows.map((r) => `${JSON.stringify(r)}\n`).join("");

// --- 記録の形（Claude Code の projects/*.jsonl と Codex の rollout） ---
const claudeUser = (text: unknown, extra: Record<string, unknown> = {}) => ({
  type: "user",
  timestamp: "2026-12-05T01:00:00Z",
  cwd: "/work/dotfiles",
  message: { role: "user", content: text },
  ...extra,
});
const claudeAssistant = (blocks: unknown[], extra = {}) => ({
  type: "assistant",
  timestamp: "2026-12-05T01:00:05Z",
  cwd: "/work/dotfiles",
  message: { role: "assistant", content: blocks },
  ...extra,
});
const codexRow = (type: string, payload: Record<string, unknown>) => ({
  timestamp: "2026-12-04T03:00:00Z",
  type,
  payload,
});

// Codex の rollout は発言を event_msg の item_completed に書く。
const codexUser = (text: string) =>
  codexRow("event_msg", {
    type: "item_completed",
    item: { type: "UserMessage", id: "u", content: [{ type: "text", text }] },
  });
const codexAgent = (text: string, phase = "final_answer") =>
  codexRow("event_msg", {
    type: "item_completed",
    item: {
      type: "AgentMessage",
      id: "a",
      content: [{ type: "Text", text }],
      phase,
    },
  });

function writeClaude(home: string, session: string, rows: unknown[]) {
  const dir = join(home, ".claude/projects/-work-dotfiles");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${session}.jsonl`), lines(rows));
  return join(dir, `${session}.jsonl`);
}
function writeCodex(home: string, name: string, rows: unknown[]) {
  const dir = join(home, ".codex/sessions/2026/12/04");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `rollout-${name}.jsonl`), lines(rows));
  return join(dir, `rollout-${name}.jsonl`);
}

test("Claude: 本文だけを取り、道具の結果・注入文・sidechain・meta を取らない", () => {
  const pick = (row: unknown) => parseClaudeLine(JSON.stringify(row));
  assert.equal(pick(claudeUser("計画を書いて")).kind, "utterance");
  assert.equal(
    pick(claudeUser([{ type: "tool_result", content: "secret=1" }])).kind,
    "skip",
  );
  assert.equal(
    pick(claudeUser("<command-name>/clear</command-name>")).kind,
    "skip",
  );
  assert.equal(pick(claudeUser("注入", { isMeta: true })).kind, "skip");
  assert.equal(pick(claudeUser("子", { isSidechain: true })).kind, "skip");
  assert.equal(
    pick(claudeUser("要約", { isCompactSummary: true })).kind,
    "skip",
  );
  const mixed = pick(
    claudeUser([
      {
        type: "text",
        text: "本文<system-reminder>hook の注入</system-reminder>",
      },
    ]),
  );
  assert.equal(mixed.kind === "utterance" && mixed.utterance.text, "本文");
  const assistant = pick(
    claudeAssistant([
      { type: "thinking", thinking: "考え" },
      { type: "text", text: "答え" },
      { type: "tool_use", name: "Bash", input: { command: "env" } },
    ]),
  );
  assert.equal(
    assistant.kind === "utterance" && assistant.utterance.text,
    "答え",
  );
  assert.equal(pick(claudeAssistant([{ type: "tool_use" }])).kind, "skip");
});

test("Codex: event_msg の発言だけを取り、response_item と subagent を取らない", () => {
  const pick = (row: unknown) => parseCodexLine(JSON.stringify(row));
  const meta = pick(
    codexRow("session_meta", { id: "abc", cwd: "/w", source: "cli" }),
  );
  assert.deepEqual(meta, {
    kind: "meta",
    sessionId: "abc",
    cwd: "/w",
    subagent: false,
  });
  const child = pick(
    codexRow("session_meta", {
      id: "c",
      source: { subagent: { thread_spawn: {} } },
    }),
  );
  assert.equal(child.kind === "meta" && child.subagent, true);
  assert.deepEqual(pick(codexUser("探して")), {
    kind: "utterance",
    utterance: {
      role: "user",
      ts: "2026-12-04T03:00:00Z",
      cwd: null,
      text: "探して",
    },
  });
  const commentary = pick(codexAgent("確認します", "commentary"));
  assert.equal(
    commentary.kind === "utterance" && commentary.utterance.role,
    "assistant",
  );
  assert.equal(
    pick(
      codexRow("event_msg", {
        type: "item_completed",
        item: { type: "Extension", kind: "web.search", query: "q" },
      }),
    ).kind,
    "skip",
  );
  assert.equal(
    pick(codexRow("event_msg", { type: "exec_command_end", stdout: "x" })).kind,
    "skip",
  );
  assert.equal(
    pick(
      codexRow("response_item", {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "# AGENTS.md" }],
      }),
    ).kind,
    "skip",
  );
});

test("index: 変わらないファイルは読み直さず、書きかけの行は次回に拾い、symlink を読まない", () => {
  const home = tempHome();
  const paths = pathsFor(home);
  const file = writeClaude(home, "s-1", [
    claudeUser("最初の発言"),
    claudeAssistant([{ type: "text", text: "最初の答え" }]),
  ]);
  appendFileSync(file, JSON.stringify(claudeUser("書きかけ")).slice(0, 20));
  assert.deepEqual(indexLocal(paths, "citrine"), { files: 1, utterances: 2 });
  assert.deepEqual(indexLocal(paths, "citrine"), { files: 0, utterances: 0 });
  // 書きかけの行を書き終える。
  appendFileSync(file, `${JSON.stringify(claudeUser("書きかけ")).slice(20)}\n`);
  assert.deepEqual(indexLocal(paths, "citrine"), { files: 1, utterances: 1 });
  const corpus = readFileSync(
    join(paths.corpus, "citrine/claude/s-1.jsonl"),
    "utf8",
  )
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { n: number; text: string });
  assert.deepEqual(
    corpus.map((c) => [c.n, c.text]),
    [
      [1, "最初の発言"],
      [2, "最初の答え"],
      [3, "書きかけ"],
    ],
  );
  assert.equal(
    statSync(join(paths.corpus, "citrine/claude/s-1.jsonl")).mode & 0o777,
    0o600,
  );
  // symlink の記録は読まない。
  const outside = join(home, "outside.jsonl");
  writeFileSync(outside, lines([claudeUser("外")]));
  symlinkSync(outside, join(home, ".claude/projects/-work-dotfiles/s-2.jsonl"));
  assert.deepEqual(indexLocal(paths, "citrine"), { files: 0, utterances: 0 });
  assert.equal(
    existsSync(join(paths.corpus, "citrine/claude/s-2.jsonl")),
    false,
  );
});

test("index: Codex の rollout は session_meta の id で書き、subagent は書かない", () => {
  const home = tempHome();
  const paths = pathsFor(home);
  writeCodex(home, "a", [
    codexRow("session_meta", { id: "codex-1", cwd: "/w", source: "cli" }),
    codexUser("BIXBITE の計画"),
    codexAgent("書いた"),
  ]);
  writeCodex(home, "b", [
    codexRow("session_meta", { id: "child", source: { subagent: {} } }),
    codexAgent("子の文"),
  ]);
  assert.deepEqual(indexLocal(paths, "bixbite"), { files: 1, utterances: 2 });
  assert.ok(existsSync(join(paths.corpus, "bixbite/codex/codex-1.jsonl")));
  assert.equal(
    existsSync(join(paths.corpus, "bixbite/codex/child.jsonl")),
    false,
  );
});

test("index: 読み方の版が古い state で読んだ Codex の rollout は最初から読み直す", () => {
  const home = tempHome();
  const paths = pathsFor(home);
  const file = writeCodex(home, "a", [
    codexRow("session_meta", { id: "codex-1", cwd: "/w", source: "cli" }),
    codexUser("前の版で読めなかった発言"),
  ]);
  const st = statSync(file);
  // 前の版の読み方は発言を 1 件も拾わずに末尾まで進めていた。
  mkdirSync(paths.state, { recursive: true });
  writeFileSync(
    join(paths.state, "codex.json"),
    JSON.stringify({
      v: 1,
      files: {
        [file]: {
          size: st.size,
          mtimeMs: st.mtimeMs,
          offset: st.size,
          sessionId: "codex-1",
          cwd: "/w",
          n: 0,
          ignored: false,
        },
      },
    }),
  );
  assert.deepEqual(indexLocal(paths, "bixbite"), { files: 1, utterances: 1 });
  assert.deepEqual(indexLocal(paths, "bixbite"), { files: 0, utterances: 0 });
});

test("search: 部分一致・短い語・記号・絞り込み・既定 10 件・取り込み時刻", async () => {
  const home = tempHome();
  const rows: unknown[] = [];
  for (let i = 0; i < 12; i++)
    rows.push(
      claudeUser(`記憶機構の計画 その${i}`, {
        timestamp: `2026-12-05T01:${String(i).padStart(2, "0")}:00Z`,
      }),
    );
  rows.push(claudeUser('引用符 "quoted" と DB の話'));
  writeClaude(home, "s-1", rows);
  writeCodex(home, "a", [
    codexRow("session_meta", { id: "codex-1", cwd: "/w", source: "cli" }),
    codexUser("記憶機構を Codex で"),
  ]);
  const r1 = await runCli(["search", "記憶機"], deps(home));
  assert.equal(r1.code, 0, r1.stderr);
  const hits = r1.stdout.split("\n").filter((l) => l.includes("#"));
  assert.equal(hits.length, 10);
  assert.ok(r1.stdout.startsWith("=== 他の会話の記録"), r1.stdout);
  assert.match(r1.stdout, /最後の取り込み: citrine /);
  const short = await runCli(["search", "DB"], deps(home));
  assert.match(short.stdout, /citrine:s-1#13/);
  const quoted = await runCli(["search", '"quoted"'], deps(home));
  assert.equal(quoted.code, 0, quoted.stderr);
  assert.match(quoted.stdout, /citrine:s-1#13/);
  const codex = await runCli(
    ["search", "記憶機構", "--harness", "codex"],
    deps(home),
  );
  assert.match(codex.stdout, /citrine codex .*citrine:codex-1#1 user/);
  assert.equal(
    codex.stdout.split("\n").filter((l) => l.includes("#")).length,
    1,
  );
  const since = await runCli(
    ["search", "記憶機構", "--since", "2026-12-05", "--limit", "50"],
    deps(home),
  );
  assert.equal(
    since.stdout.split("\n").filter((l) => l.includes("#")).length,
    12,
  );
  const none = await runCli(
    ["search", "記憶機構", "--machine", "bixbite"],
    deps(home),
  );
  assert.match(none.stdout, /当たりなし/);
});

test("search: index を呼ばずに置いた新しい rollout が当たる", async () => {
  const home = tempHome();
  writeClaude(home, "s-1", [claudeUser("古い話")]);
  await runCli(["index"], deps(home));
  writeCodex(home, "new", [
    codexRow("session_meta", { id: "fresh", cwd: "/w", source: "cli" }),
    codexUser("新しい計画の場所"),
  ]);
  const r = await runCli(["search", "新しい計画"], deps(home));
  assert.match(r.stdout, /citrine:fresh#1/);
});

test("search: 古い端末の取り込みには警告を出す", async () => {
  const home = tempHome();
  const paths = pathsFor(home);
  const dir = join(paths.corpus, "bixbite/codex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "x.jsonl"),
    lines([
      {
        n: 1,
        ts: "2026-12-01T00:00:00Z",
        role: "user",
        cwd: null,
        text: "遠い端末の記録",
      },
    ]),
  );
  const old = new Date(NOW.getTime() - 48 * 3_600_000);
  const { utimesSync } = await import("node:fs");
  utimesSync(join(dir, "x.jsonl"), old, old);
  const r = await runCli(["search", "遠い端末"], deps(home));
  assert.match(r.stdout, /bixbite:x#1/);
  assert.match(r.stdout, /24 時間より古い: bixbite/);
});

test("read: 前後・既定・2000 字の切り詰め・無い id", async () => {
  const home = tempHome();
  const rows: unknown[] = [];
  for (let i = 1; i <= 30; i++) rows.push(claudeUser(`発言${i}`));
  rows.push(claudeUser("長".repeat(2500)));
  writeClaude(home, "s-1", rows);
  await runCli(["index"], deps(home));
  const around = await runCli(
    ["read", "citrine:s-1#15", "--around", "2"],
    deps(home),
  );
  assert.deepEqual(
    [...around.stdout.matchAll(/^--- #(\d+)/gm)].map((m) => Number(m[1])),
    [13, 14, 15, 16, 17],
  );
  const head = await runCli(["read", "citrine:s-1"], deps(home));
  assert.deepEqual(
    [...head.stdout.matchAll(/^--- #(\d+)/gm)].map((m) => Number(m[1])),
    Array.from({ length: 21 }, (_, i) => i + 1),
  );
  const long = await runCli(
    ["read", "citrine:s-1#31", "--around", "0"],
    deps(home),
  );
  assert.match(long.stdout, /以下 500 字を省略/);
  const missing = await runCli(["read", "citrine:nope#1"], deps(home));
  assert.equal(missing.code, 1);
  const bad = await runCli(["read", "../x:y"], deps(home));
  assert.equal(bad.code, 1);
});

test("pull: 一覧に無い host・- で始まる host・自分と同じ machine を拒否し、corpus の外を指さない", () => {
  const home = tempHome("citrine", [
    { host: "bixbite", machine: "bixbite" },
    "self-alias",
    { host: "loop", machine: "citrine" },
    { host: "-oProxyCommand=x" },
  ]);
  const paths = pathsFor(home);
  const config = loadConfig(paths);
  assert.deepEqual(
    config.hosts.map((h) => h.host),
    ["bixbite", "self-alias", "loop"],
  );
  assert.equal(planPull(paths, config, "-oProxyCommand=x").ok, false);
  assert.equal(planPull(paths, config, "unknown").ok, false);
  assert.equal(planPull(paths, config, "loop").ok, false);
  const plan = planPull(paths, config, "bixbite");
  assert.ok(plan.ok);
  const operands = plan.argv.slice(plan.argv.indexOf("--") + 1);
  assert.deepEqual(operands, [
    "bixbite:.local/share/session-recall/corpus/bixbite/",
    `${join(paths.corpus, "bixbite")}/`,
  ]);
  assert.ok(!plan.argv.includes("--delete"));
  assert.ok(
    !plan.argv.some((a) => a === "-a" || a === "-l" || a === "--links"),
  );
});

test("pull: 同時に 2 本走らせても索引の件数は重ならない", async () => {
  const home = tempHome("citrine", ["bixbite"]);
  const paths = pathsFor(home);
  const rsync = (argv: readonly string[]) => {
    const dest = argv[argv.length - 1] as string;
    mkdirSync(join(dest, "codex"), { recursive: true });
    writeFileSync(
      join(dest, "codex", "remote.jsonl"),
      lines(
        Array.from({ length: 50 }, (_, i) => ({
          n: i + 1,
          ts: "2026-12-04T00:00:00Z",
          role: "user",
          cwd: null,
          text: `遠くの発言 ${i}`,
        })),
      ),
    );
    return { status: 0, stderr: "" };
  };
  const results = await Promise.all([
    runCli(["pull", "bixbite"], { ...deps(home), rsync }),
    runCli(["pull", "bixbite"], { ...deps(home), rsync }),
  ]);
  for (const r of results) assert.equal(r.code, 0, r.stderr);
  const db = openStore(paths);
  try {
    assert.equal(ingest(db, paths), 0);
    const count = db.prepare("SELECT count(*) AS c FROM docs").get() as {
      c: number;
    };
    assert.equal(count.c, 50);
  } finally {
    db.close();
  }
  const bad = await runCli(["pull", "../etc"], deps(home));
  assert.equal(bad.code, 2);
});
