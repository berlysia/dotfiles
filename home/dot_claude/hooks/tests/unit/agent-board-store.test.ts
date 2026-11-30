import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  appendEntry,
  boardPath,
  boardRoot,
  createBoard,
  type Entry,
  readEntries,
  RECORD_MARKER,
} from "../../lib/agent-board/store.ts";
import {
  isTainted,
  markTainted,
  readTaint,
  readState,
  updateState,
} from "../../lib/agent-board/session.ts";

const CHILD = fileURLToPath(
  new URL("../support/agent-board-child.ts", import.meta.url),
);
const temps: string[] = [];
after(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
const tempRoot = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-store-")));
  temps.push(dir);
  return join(dir, "agent-board");
};

const NOW = new Date("2026-11-28T12:00:00Z");
const entry = (over: Partial<Entry> = {}): Entry => ({
  _: RECORD_MARKER,
  v: 1,
  id: "e1",
  ts: NOW.toISOString(),
  session: "s1",
  harness: "claude",
  agent: null,
  cwd: "/repo",
  kind: "finding",
  tier: 1,
  body: "本文",
  basis: null,
  ...over,
});

const runChild = (args: string[]) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`child ${code}: ${stderr}`)),
    );
  });

describe("boardRoot", () => {
  it("uses XDG_DATA_HOME, else ~/.local/share", () => {
    strictEqual(
      boardRoot({ XDG_DATA_HOME: "/x", HOME: "/h" }),
      "/x/agent-board",
    );
    strictEqual(boardRoot({ HOME: "/h" }), "/h/.local/share/agent-board");
  });
});

describe("appendEntry / readEntries", () => {
  it("writes one 0600 line with the fixed fields", async () => {
    const root = tempRoot();
    await appendEntry(root, "b1", entry());
    const path = boardPath(root, "b1");
    strictEqual(statSync(path).mode & 0o777, 0o600);
    strictEqual(statSync(root).mode & 0o777, 0o700);
    const lines = readFileSync(path, "utf8").trimEnd().split("\n");
    strictEqual(lines.length, 1);
    const parsed = JSON.parse(lines[0] as string);
    for (const key of ["_", "v", "session", "harness", "agent", "cwd"])
      ok(key in parsed, key);
    strictEqual(parsed._, RECORD_MARKER);
  });

  it("keeps 100 readable lines from two concurrent writers", async () => {
    const root = tempRoot();
    createBoard(root, "b1");
    await Promise.all([
      runChild(["append", root, "b1", "50", "a"]),
      runChild(["append", root, "b1", "50", "b"]),
    ]);
    const lines = readFileSync(boardPath(root, "b1"), "utf8")
      .trimEnd()
      .split("\n");
    strictEqual(lines.length, 100);
    for (const line of lines) JSON.parse(line);
  });

  it("drops a last line without a newline", async () => {
    const root = tempRoot();
    await appendEntry(root, "b1", entry());
    appendFileSync(boardPath(root, "b1"), '{"id":"e2","ts":"2026');
    const { entries } = readEntries(root, "b1", NOW);
    deepStrictEqual(
      entries.map((e) => e.id),
      ["e1"],
    );
  });

  it("skips broken lines and counts them", async () => {
    const root = tempRoot();
    createBoard(root, "b1");
    appendFileSync(boardPath(root, "b1"), "not json\n");
    await appendEntry(root, "b1", entry());
    const result = readEntries(root, "b1", NOW);
    strictEqual(result.entries.length, 1);
    strictEqual(result.skipped, 1);
  });

  it("leaves out entries older than 7 days", async () => {
    const root = tempRoot();
    const old = new Date(NOW.getTime() - (7 * 24 * 60 + 1) * 60_000);
    for (const id of ["o1", "o2", "o3"])
      await appendEntry(root, "b1", entry({ id, ts: old.toISOString() }));
    await appendEntry(root, "b1", entry({ id: "n1" }));
    deepStrictEqual(
      readEntries(root, "b1", NOW).entries.map((e) => e.id),
      ["n1"],
    );
  });

  it("reads unknown fields and a non-1 tier as an entry", () => {
    const root = tempRoot();
    createBoard(root, "b1");
    appendFileSync(
      boardPath(root, "b1"),
      `${JSON.stringify({ ...entry(), extra: 1, tier: 3 })}\n`,
    );
    const [got] = readEntries(root, "b1", NOW).entries;
    ok(got);
    strictEqual(got.tier, 3);
  });

  it("refuses a symlinked store and creates nothing behind it", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "agent-board-link-")));
    temps.push(base);
    const target = join(base, "elsewhere");
    mkdirSync(target);
    const root = join(base, "agent-board");
    symlinkSync(target, root);
    await rejects(() => appendEntry(root, "b1", entry()));
    throws(() => createBoard(root, "b1"));
    deepStrictEqual(readdirSync(target), []);
  });

  it("rejects an unsafe board id", async () => {
    const root = tempRoot();
    await rejects(() => appendEntry(root, "../x", entry()));
    throws(() => createBoard(root, "a.b"));
  });
});

describe("session state and taint", () => {
  it("round-trips state through updateState", async () => {
    const root = tempRoot();
    await updateState(root, "s1", (s) => {
      s.joined = "b1";
      s.since.b1 = "e1";
    });
    const state = readState(root, "s1");
    strictEqual(state.joined, "b1");
    strictEqual(state.since.b1, "e1");
    strictEqual(
      statSync(join(root, "sessions", "s1.json")).mode & 0o777,
      0o600,
    );
  });

  it("taint is separate from state and idempotent", () => {
    const root = tempRoot();
    ok(!isTainted(root, "s1"));
    markTainted(root, "s1");
    markTainted(root, "s1");
    ok(isTainted(root, "s1"));
    ok(existsSync(join(root, "sessions", "s1.tainted")));
  });

  it("keeps the first taint reason and reads an old empty marker", () => {
    const root = tempRoot();
    strictEqual(readTaint(root, "s1"), null);
    markTainted(root, "s1", "WebFetch", new Date("2026-11-30T00:00:00Z"));
    markTainted(root, "s1", "Bash: gh pr");
    deepStrictEqual(readTaint(root, "s1"), {
      at: "2026-11-30T00:00:00.000Z",
      reason: "WebFetch",
    });
    writeFileSync(join(root, "sessions", "s2.tainted"), "");
    deepStrictEqual(readTaint(root, "s2"), { at: null, reason: null });
  });

  it("keeps the taint while state is written back concurrently", async () => {
    const root = tempRoot();
    await updateState(root, "s1", () => {});
    await Promise.all([
      runChild(["taint", root, "s1", "50"]),
      runChild(["state", root, "s1", "50"]),
    ]);
    ok(isTainted(root, "s1"));
    strictEqual(readState(root, "s1").injected.length, 50);
  });
});
