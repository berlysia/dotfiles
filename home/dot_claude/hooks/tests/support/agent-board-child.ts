import { randomUUID } from "node:crypto";
import { appendEntry, RECORD_MARKER } from "../../lib/agent-board/store.ts";
import { markTainted, updateState } from "../../lib/agent-board/session.ts";

// agent-board の並行テストの子プロセス。
//   append <root> <board> <n> <tag>  → 件を n 回追記する
//   taint <root> <session> <n>       → 印を n 回付ける
//   state <root> <session> <n>       → 状態を n 回書き戻す
const [mode, root, target, count, tag] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string | undefined,
];
const n = Number(count);
for (let i = 0; i < n; i++) {
  if (mode === "append")
    await appendEntry(root, target, {
      _: RECORD_MARKER,
      v: 1,
      id: randomUUID(),
      ts: new Date().toISOString(),
      session: `${tag ?? "c"}`,
      harness: "claude",
      agent: null,
      cwd: "/",
      kind: "finding",
      tier: 1,
      body: `${tag}-${i} ${"x".repeat(300)}`,
      basis: null,
    });
  else if (mode === "taint") markTainted(root, target);
  else if (mode === "state")
    await updateState(root, target, (s) => {
      s.injected.push(String(i));
    });
}
