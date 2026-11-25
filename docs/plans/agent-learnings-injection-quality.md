# agent-learnings の注入の質と worker の失敗

2026-11-10 に store の `.state/` ログを集計して検出した残件である。数値は 2026-10-27 以降の 14 日分である。マシン間の同期は `agent-memory-sync.md`、期日のある点検は `agent-learnings-followups.md` に記載している。

## 広い trigger の見直し

mistimed 48 件の内訳は path 30 / pre 18 だった。trigger 別では `cmd:node` 16、`path:*.ts` 9、`path:home/dot_claude/hooks/` 6、`path:*.test.ts` 5 だった。学び別では `L-cdef11f0f813`（opencode の containment 手順）が 12 件で最多だった。

2026-11-10 に 2 件の trigger を付け替えた。`L-cdef11f0f813` は containment のスクリプトと opencode 設定のパスへ移し、`L-7e7b4b8d5235` は `tests/gh-auth-unlock-org.test.ts` のみに絞った。`cmd:` の語には `/` を含められないため、スクリプト名では絞れない。なお、`path:*.ts` で件数が多かった学びはすでに store に存在しない。

残る 2 件はどちらも `path:*.test.ts` のまま維持した。時刻の表示テストの学び（`L-7474ce650ae9`）と `mkdtempSync` の学び（`L-83d77bf5aa29`）であり、テスト記述全般に当てはまるため限定的なパスを設定できない。付け替えの効果は「配備の後の確認」の節で確認する。

mistimed は日による偏りが大きい（18 件が 2026-10-30、15 件が 2026-11-07 と 08）。少数の Codex 作業がまとめて返した可能性があり、注入の質が全体として低いとは言い切れない。

## transcript が無い job を failed にしない

worker の failed 36 行は、12 個の job が 3 回ずつ `transcript unreadable` で失敗したものだった。12 個とも `~/.claude/projects/` に transcript が存在しない。同じ場所に 2026-10-04 の transcript が残っているため、保持期間による削除とは考えにくく、最初から書き出されなかったと推測している。SessionEnd と PreCompact の hook は、transcript の有無を確認せずに job を積んでいた（`enqueueSessionJob` を読んで確認済み）。

2026-11-10 に、transcript ファイルがない job は積まないよう修正した。SessionEnd と PreCompact で `enqueueSessionJob` が `no-transcript` を返す。transcript が書かれなかった原因は未確認である。`runs.log` 全体で該当する 18 個のセッションのうち、`~/.claude/session-env/` に起動の痕跡があるのは 9 個で、残りの 9 個は痕跡もない。

## Claude の評価が増えたかを確かめる

<!-- due: 2026-11-24 -->

2026-11-10 に、`home/dot_claude/CLAUDE.md` へ評価を返す指示を追加し、開始時の注入から評価の案内を除外した。それまでの 14 日間では、評価の案内が付いた注入がメインセッションに 688 回入ったのに対し、Claude が `agent-learnings feedback` を実行した Bash は 3 回だった。

配備後、reader が claude の「評価の件数 ÷ 場面の注入の件数」を pre・path・fail の種別ごとに集計する。注入件数はローテーション済みの `injections.log.1` も含めて集計する（`status` は `.1` を読まない）。増加していなければ、案内文に評価を返すタイミングを明記する案を試す。

## 配備の後の確認（2026-11-24 以降）

<!-- due: 2026-11-24 -->

- `runs.log` の `transcript unreadable` が 2026-11-10 の配備後に増えていないか確認する。増えていれば、投入後に transcript が消える別の原因がある
- 付け替えた 2 件の mistimed を集計する。path の trigger は Edit と Write でしか発火しないため、`L-cdef11f0f813` は containment 実行時には表示されない。mistimed が 0 になっても、単に表示されなくなっただけの可能性がある。containment 実行前に表示したい場合は、付け替えを戻すか、`cmd:` で `/` を含む語を許可する変更が必要になる
