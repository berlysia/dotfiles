# agent-learnings の持ち越した課題

ADR-0032 の作業でスコープ外とした課題の一覧である。

## 定数の点検で残った判断

2026-11-10 に、store の `git log` と `.state/` の生ログ（ローテーションされた `injections.log.1` を含む）を用いて定数を点検した。対象期間は 2026-10-15 から 2026-11-10 である。以下の判断が残っている。

- **`MAX_ENTRIES`（40 項目）を据え置くか決定する。** 委譲した集計では、上限による削除は 105 回で 153 項目あり、うち dotfiles が 103 回で 151 項目だった。153 項目のうち 15 項目は差分からの推定である。削除された項目はすべて `seen` が 1 だった。作成された 412 項目のうち、後から `seen` が増えたのは 57 項目（13.8%）である。削除された項目が archive に残るようになった後（ADR-0080）に、archive から復元した件数を集計して判断する。
- **`MAX_ATTEMPTS`（3 回）は据え置きでよいが、再試行しても解消しない失敗がある。** `runs.log` の失敗 118 行のうち、`transcript not allowed` が 55 行、`transcript unreadable` が 54 行で、いずれも再試行では解消しない。`llm failed` は 9 行だった。失敗後に成功したセッションは 7 件で、うち 5 件は 1 回または 2 回の失敗後に成功した。ファイル種別・拡張子・許可範囲の違反と、回復不能な読み取り不可は初回で打ち切る。JSONL 経由の LLM 失敗は再試行する。

  recall は既定で無効である。旧 worker を停止し、新 worker のみが動作することを確認した後、学びストアの `.state/recall-enabled` を作成すると新規セッションを登録する。ファイルを削除すると新規登録と回収が停止し、記録済みの入力元の選択は引き続き有効になる。旧 worker に戻す場合は先にキュー処理を停止し、recall 選択状態があるストアでは旧 worker を再開しない。

- **`MAX_CANDIDATES`（200 件）を引き下げるか決定する。** 昇格の判断に渡した候補は最大 80 件であり、上限に達したことはない。
- **`MIN_OVERLAP_PERCENT`（20）、`MAX_LLM_REMOVES`（5）、`MAX_PROMOTES_PER_RESPONSE`（3）は、現在の記録では判断できない。** `runs.log` は、応答ごとの操作数と、昇格案が重複条件で除外された件数を保持していない。判断が必要な場合は、これら 2 項目を `runs.log` に追加する。
- **`status` の review 候補は、ログローテーション後に多く表示される。** 2026-11-10 の `status` は候補を 2 件出力したが、`.1` の注入分も合算して再集計すると 0 件だった。候補は「mistimed と wrong の合計が注入数の半分以上」という条件で抽出するため、注入数が少なく算出されると候補が増える。

## PreCompact で worker が動くかの実機確認

PreCompact 後に worker が起動したかは未確認である。長いセッションで compact が発生した際、セッション継続中に当該セッションの行が `runs.log` に増えているかを確認する。ただし、他セッションの hook が worker を起動しても行は増えるため、これは状況証拠にとどまる。確実に特定したい場合は、worker の起動契機を `runs.log` に記録することを検討する。

## runs.log の `llm failed` に理由を残すか

`llm failed` の reason は固定文言にしている（LLM や transcript の文字列を混入させないため）。SDK の結果に含まれる `subtype` のように、固定の列挙値から選べる情報を追加できるか検討する。

## Codex の会話からの自動抽出

現在は Claude の SessionEnd のみが自動整理を行う。Codex は手動で `add` を実行している。`~/.codex/sessions/` を読み込む入力アダプタ（`ReducedTranscript` を返すもの）を追加すれば、worker 以降の処理を変更せずに済む。

## Entire の checkpoint を入力にする

Entire を導入した場合、その checkpoint を worker の入力アダプタとして利用できるか検討する。

## store の remote と push

`~/.local/share/agent-learnings` に remote が設定されていない。private リポジトリを作成して `git -C ~/.local/share/agent-learnings remote add origin <url>` を設定し、push する運用ルールを決める。未 push が 7 日を超えると SessionStart が通知する。

## 削除済みの lessons-learned への古い参照

`home/dot_claude/rules/autonomous-lane.md` の Phase 2 hardening が、ADR-0008 で削除した `lessons-learned.md` を永続状態ファイルの例として挙げている。例示として意図的に残しているのか、古い参照なのかを確認し、後者であれば現存するファイルに修正する。

## `show --grep` の配備後の確認

merge と `chezmoi apply` の後、`agent-learnings show --grep=zzz-nomatch` が stderr に `一致する学びが無い` を出力することで、新しい CLI が配備されたかを確認する。Codex でも同じコマンドを 1 回実行し、stderr の出力がエージェントに認識されるかを検証する。認識されない場合は AGENTS.md の Learnings 節に「出力が空なら一致なし」と追記する。

## 場面の注入の上限の見直し

1 回 3 件・2KB、1 セッション 12 件・16KB の上限（ADR-0042 K6）は暫定値である。`agent-learnings status` の `injections (14d)` と、セッションごとの場面の state（`~/.claude/state/agent-learnings/<session>.injected`）の行数から上限到達回数を集計して見直す。

なお、`status` はローテーションされた `injections.log.1` を読まないため、ローテーション後は `injections (14d)` が実数より少なく算出される。2026-11-10 時点では、`.1` に期間内の注入が 4,313 行含まれていた。集計時は `.1` も合算する。

また、2026-11-10 時点で場面の state は 60 セッション分あり、うち 41 セッションが 12 行に達して 1 セッション 12 件の上限に到達していた。1 回 3 件およびバイト数の上限到達回数は、state からは集計できない。

## `appendReadLog` の書き込みの硬さ

`core/store.ts` の既存 `appendReadLog` は `O_NONBLOCK` と通常ファイルの確認を行っていない。書き込み先の `reads.log` が FIFO に差し替えられた場合、open 時点で停止するおそれがある。新しい `appendLogLines`（注入と評価のログ用）は `O_NONBLOCK`、`fstat` による通常ファイル確認、および 4MB の上限を備えているため、`appendReadLog` も同様の実装に揃えるか、`appendLogLines` へ統合する。

## SessionStart の所要時間の退行を知らせる

health 通知の性能テスト（`tests/perf/agent-learnings-health.test.ts`）は、CI の runner 上で計測できる指標（4MB/1MB の比率と、p95 250 ms の退行上限）のみを検証する。ユーザーのマシンにおける SessionStart の所要時間は CI では監視していない。行あたりのコストが runner によって約 2.2〜2.9 倍未満に増加する退行も CI を通過する。

ユーザー環境の所要時間は `~/.claude/logs/hook-timing.jsonl` に記録され、`hook-timing` で集計できる。ただし、閾値を超えても通知は出ず、標本数も少ない（2026-10-23 時点で `session.ts` は 6 件、p50 63 ms、p95 309 ms）。

やること:

- `session.ts` の SessionStart の所要時間を、週ごとの中央値と p95 の推移として監視する。
- 通知条件は固定予算ではなく、過去の移動基準からの悪化とする（例: 直近 4 週の中央値より何 % 遅いか）。
- CI 側でも推移を追跡するか決定する。追跡する場合は、共有 runner のばらつき（同一 commit の 3 回計測で p50 が 52〜92 ms）を相殺できる指標（4MB/1MB の比率や、同一ジョブ内の基準処理との比など）を採用する。

## 開始時の記録の確認

場面の注入・注入記録・feedback は Claude と Codex の両方で配備後に検証済みだが、開始時の経路は配備後の新規セッション開始時でしか確認できない。次のセッション開始時に、以下を確認する。

- `injections.log` に `kind: session`・`reader: claude` の行（trigger は `session` または `untagged`）が描画件数分だけ増えること
- 注入文の末尾に「他に N 件」の行と `--at=session` の案内が付与されること

確認のために返した評価（L-17458db07f49 の `mistimed` と、Codex からの `helpful`）は 2026-11-05 まで集計に残る。
