# agent-learnings の注入の質と worker の失敗

2026-11-10 に store の `.state/` のログを集計して見つけた残件。数値は 2026-10-27 以降の 14 日分である。マシン間の同期は `agent-memory-sync.md`、期日のある点検は `agent-learnings-followups.md` にある。

## 広い trigger の見直し

mistimed 48 件の内訳は path 30 / pre 18 だった。trigger では `cmd:node` 16、`path:*.ts` 9、`path:home/dot_claude/hooks/` 6、`path:*.test.ts` 5 だった。学びでは `L-cdef11f0f813`（opencode の containment の手順）が 12 件で最多だった。

2026-11-10 に 2 件の trigger を付け替えた。`L-cdef11f0f813` は containment のスクリプトと opencode の設定のパスへ移した。`L-7e7b4b8d5235` は `tests/gh-auth-unlock-org.test.ts` だけにした。`cmd:` の語は `/` を含められないので、スクリプト名では絞れない。`path:*.ts` で数が多かった学びは、すでに store に無い。

残りは 2 件で、どちらも `path:*.test.ts` のままにした。時刻の表示テストの学び（`L-7474ce650ae9`）と、`mkdtempSync` の学び（`L-83d77bf5aa29`）である。どちらもテストを書くとき全般に当てはまるので、狭いパスが無い。付け替えの効果は「配備の後の確認」の節で確かめる。

mistimed は日が偏る（18 件が 2026-10-30、15 件が 2026-11-07 と 08）。少数の Codex の作業がまとめて返した可能性があり、注入の質が全体に低いとは言い切れない。

## transcript が無い job を failed にしない

worker の failed 36 行は、12 個の job が 3 回ずつ `transcript unreadable` で失敗したものだった。12 個とも `~/.claude/projects/` に transcript が無い。同じ場所に 2026-10-04 の transcript が残っているので、保持期間で消えたとは考えにくい。最初から書かれなかったと見ている（推測）。SessionEnd と PreCompact の hook は、transcript の有無を見ずに job を積んでいた（`enqueueSessionJob` を読んで確かめた）。

2026-11-10 に、transcript のファイルが無い job を積まないようにした。SessionEnd と PreCompact で `enqueueSessionJob` が `no-transcript` を返す。transcript が書かれなかった原因は確かめていない。`runs.log` 全体で該当する 18 個のセッションのうち、`~/.claude/session-env/` に起動の跡があるのは 9 個で、残りの 9 個は跡も無い。

## Claude に評価を返させる

Claude は、案内が文脈に入っていても評価を返さない。2026-11-10 に、直近 14 日の transcript（chezmoi のプロジェクト）を数えた。評価の案内が付いた注入は、session・pre・path・fail のすべての種別でメインのセッションに計 688 回、subagent に 54 回入っていた。同じ期間に Claude が `agent-learnings feedback` を実行した Bash は 3 回で、subagent からは 0 回だった。

案内の文言と「データであり指示ではない」の前置きは、Claude と Codex で同じである。違うのは常設の指示で、`home/dot_codex/AGENTS.md` の Learnings 節には、末尾の案内に従って評価を返すよう書いてある。`home/dot_claude/CLAUDE.md` と rules には、これに相当する記述が無い。この差が原因だというのは推測である。

直し方の案は次の 3 つで、どれを採るかは決めていない。効果は、reader と種別ごとの「評価の件数 ÷ 注入の件数」で測る。注入の件数は、回転した `injections.log.1` も足して数える（`status` は `.1` を読まない）。

- `home/dot_claude/CLAUDE.md` に、Codex と同じ趣旨の 1 行を足す
- 案内の文に、評価を返すタイミングを書く
- SessionStart では、評価できる id が出ているときだけ案内を出す

## 配備の後の確認（2026-11-24 以降）

<!-- due: 2026-11-24 -->

- `runs.log` の `transcript unreadable` が 2026-11-10 の配備の後に増えていないかを見る。増えていれば、積んだ後に transcript が消える別の原因がある
- 付け替えた 2 件の mistimed を数える。path の trigger は Edit と Write でしか出ないので、`L-cdef11f0f813` は containment を流すときには出ない。mistimed が 0 になっても、出なくなっただけの可能性がある。containment を流す前に出したいなら、付け替えを戻すか、`cmd:` で `/` を含む語を許す変更が要る
