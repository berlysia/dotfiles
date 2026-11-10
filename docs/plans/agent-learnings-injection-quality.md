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

## NUL だけの行を数えて知らせる

不正終了の後に、ログに NUL だけの領域が残る。`runs.log` に NUL だけの行が 3 行あり（620、694、820 行目）、`failed/5ead565c-….json` は 439 バイトすべてが NUL だった。この job ファイルの更新時刻（2026-11-09 12:10）は、`journalctl --list-boots` の再起動の時刻と一致する。store の git は `git fsck` がエラーを出さず、学びのファイルに NUL は無い。`jq` で `runs.log` を頭から読むと 620 行目で止まる。

fsync しない追記が不正終了で中身を失ったと見ているが、書き込みのコードは読んでいない。

`status` は NUL の行があっても止まらずに表示する。これは出力から見たことで、`runs.log` を読むコードは確かめていない。

やること: `status` と集計が NUL の行を飛ばして数え、その件数を知らせる。

## Claude が評価を返さない理由を調べる

14 日の helpful 11 / mistimed 48 は、すべて `.state/codex/feedback.log` の行だった。Claude の `feedback.log` は 10 行で、最後は 2026-10-29 である。Claude への場面の注入は 14 日で pre 948 / path 75 / fail 51 あり、それに対する Claude の評価は 1 件だけだった。

Claude から `agent-learnings feedback` を呼ぶと動く（2026-11-10 に 1 件返し、reader `claude` の行が入った）。呼び出していないだけである。注入文の評価の案内が Claude の文脈に入っていないのか、入っていて従わないのかを調べる。

## `status` の mistimed の数がログと合わない

`status` の表示は helpful 11 / mistimed 35 で、ログの行数（mistimed 48）と合わない。数え方の違い（重複の除き方や、受理しなかった評価）を確かめていない。

## 配備の後の確認（2026-11-24 以降）

<!-- due: 2026-11-24 -->

- `runs.log` の `transcript unreadable` が 2026-11-10 の配備の後に増えていないかを見る。増えていれば、積んだ後に transcript が消える別の原因がある
- 付け替えた 2 件の mistimed を数える。path の trigger は Edit と Write でしか出ないので、`L-cdef11f0f813` は containment を流すときには出ない。mistimed が 0 になっても、出なくなっただけの可能性がある。containment を流す前に出したいなら、付け替えを戻すか、`cmd:` で `/` を含む語を許す変更が要る
