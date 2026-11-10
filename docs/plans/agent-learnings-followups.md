# agent-learnings の持ち越した課題

ADR-0032 の作業で範囲の外に回した課題。

## 定数の点検で残った判断

2026-11-10 に、store の `git log` と `.state/` の生ログ（回転した `injections.log.1` を含む）で定数を点検した。期間は 2026-10-15 から 2026-11-10 である。次の判断が残っている。

- **`MAX_ENTRIES`（40 項目）を据え置くか決める。** 委譲した集計では、上限による削除は 105 回で 153 項目あり、うち dotfiles が 103 回で 151 項目だった。153 項目のうち 15 項目は、差分からの推定である。消えた項目はすべて `seen` が 1 だった。作られた 412 項目のうち、後から `seen` が増えたのは 57 項目（13.8%）である。消えた項目が archive に残るようになった後（ADR-0080）に、archive から戻した件数を数えて決める
- **`MAX_ATTEMPTS`（3 回）は据え置きでよいが、再試行しても直らない失敗がある。** `runs.log` の失敗 118 行のうち、`transcript not allowed` が 55 行、`transcript unreadable` が 54 行で、どちらも再試行では直らない。`llm failed` は 9 行だった。失敗の後に成功したセッションは 7 つで、うち 5 つは 1 回か 2 回の失敗の後に成功した。ファイル種別・拡張子・許可範囲の違反と、回収できない読み取り不可は初回で打ち切る。JSONL 経由の LLM 失敗は再試行する

  recall は既定で無効。旧 worker を停止し、新 worker だけが動くことを確認した後、学びストアの `.state/recall-enabled` を作成すると新規セッションを登録する。ファイルを外すと新規登録と回収が止まり、記録済みの入力元の選択は引き続き有効。旧 worker に戻す場合は先にキュー処理を停止し、recall 選択状態があるストアでは旧 worker を再開しない。

- **`MAX_CANDIDATES`（200 件）を下げるか決める。** 昇格の判断に渡した候補は最大 80 件で、上限に達したことは無い
- **`MIN_OVERLAP_PERCENT`（20）、`MAX_LLM_REMOVES`（5）、`MAX_PROMOTES_PER_RESPONSE`（3）は、今の記録では判断できない。** `runs.log` は、応答ごとの操作の数と、昇格の案が重なりの条件で落ちた件数を持たない。判断したいなら、この 2 つを `runs.log` に足す
- **`status` の review の候補は、回転の後に多く出る。** 2026-11-10 の `status` は候補を 2 件出したが、`.1` の注入も足して数え直すと 0 件だった。候補は「mistimed と wrong の合計が注入の半分以上」で選ぶので、注入の数が少なく出ると候補が増える

## PreCompact で worker が動くかの実機確認

PreCompact の後に worker が動いたかは、まだ見ていない。長いセッションで compact が起きたら、セッションが続いているうちに、そのセッションの行が `runs.log` に増えているかを見る。ほかのセッションの hook が worker を起こしても行は増えるので、これは状況証拠にとどまる。確定させたいなら、worker を起こした契機を `runs.log` に記録することを検討する。

## runs.log の `llm failed` に理由を残すか

`llm failed` の reason は固定の文言にしてある（LLM や transcript の文字列を入れないため）。SDK の結果の `subtype` のような、固定の集合から選べる値を足せるか検討する。

## Codex の会話からの自動抽出

今は Claude の SessionEnd だけが自動で整理する。Codex は手で `add` する。`~/.codex/sessions/` を読む入力アダプタ（`ReducedTranscript` を返すもの）を足せば、worker 以降は変えずに済む。

## Entire の checkpoint を入力にする

Entire を導入した場合、その checkpoint を worker の入力アダプタにできるか検討する。

## store の remote と push

`~/.local/share/agent-learnings` に remote が無い。private リポジトリを作って `git -C ~/.local/share/agent-learnings remote add origin <url>` を設定し、push する習慣を決める。未 push が 7 日を超えると SessionStart が知らせる。

## 削除済みの lessons-learned への古い参照

`home/dot_claude/rules/autonomous-lane.md` の Phase 2 hardening が、ADR-0008 で削除した `lessons-learned.md` を永続状態ファイルの例として挙げている。例として意図して残しているのか、古い参照なのかを確かめ、後者なら現存するファイルに直す。

## `show --grep` の配備後の確認

merge と `chezmoi apply` の後、`agent-learnings show --grep=zzz-nomatch` が stderr に `一致する学びが無い` を出すことで、新しい CLI が配られたかを確かめる。Codex でも同じコマンドを 1 回実行し、stderr の行がエージェントに見えるかを確かめる。見えなければ AGENTS.md の Learnings 節に「出力が空なら一致なし」と書き足す。

## 場面の注入の上限の見直し

1 回 3 件・2KB、1 セッション 12 件・16KB の上限（ADR-0042 K6）は暫定の値。`agent-learnings status` の `injections (14d)` と、セッションごとの場面の state（`~/.claude/state/agent-learnings/<session>.injected`）の行数で、上限に達した回数を数えて直す。`status` は回転した `injections.log.1` を読まない。そのため、回転の後は `injections (14d)` が実数より少なく出る。2026-11-10 は、`.1` に窓の中の注入が 4,313 行あった。件数は `.1` も足して数える。2026-11-10 は、場面の state が 60 セッション分あり、うち 41 が 12 行で、1 セッション 12 件の上限に達していた。1 回 3 件と byte の上限に達した回数は、state からは数えられない。

## `appendReadLog` の書き込みの硬さ

`core/store.ts` の既存の `appendReadLog` は `O_NONBLOCK` と通常ファイルの確認を持たない。書き先の `reads.log` が FIFO に差し替えられると、開く時点で止まりうる。新しい `appendLogLines`（注入と評価のログ）は `O_NONBLOCK`・`fstat` の通常ファイル確認・4MB の上限を持つので、`appendReadLog` も同じ書き方に揃えるか、`appendLogLines` へ寄せる。

## SessionStart の所要時間の退行を知らせる

health 通知の性能テスト（`tests/perf/agent-learnings-health.test.ts`）は、CI の runner で測れる量だけを見る。4MB/1MB の比と、p95 250 ms の退行の上限である。利用者の機械での SessionStart の所要時間は、CI では見ていない。行あたりの費用が runner によって約 2.2〜2.9 倍未満に上がる退行も、CI を通る。

その時間は `~/.claude/logs/hook-timing.jsonl` に残り、`hook-timing` で集計できる。ただし、閾値を超えても知らせは出ない。標本も少ない（2026-10-23 時点で `session.ts` は 6 件、p50 63 ms、p95 309 ms）。

やること:

- `session.ts` の SessionStart の所要時間を、週ごとの中央値と p95 の推移として見る。
- 知らせる条件は、固定の予算ではなく、過去の移動基準からの悪化にする（例: 直近 4 週の中央値より何 % 遅いか）。
- CI 側でも推移を追うかを決める。追うなら、共有 runner のぶれ（同じ commit の 3 回で p50 が 52〜92 ms）を打ち消す量にする。4MB/1MB の比や、同じジョブで測った基準の処理で割った値などがある。

## 開始時の記録の確認

場面の注入・注入の記録・feedback は Claude と Codex の両方で配備後に確かめたが、開始時の経路は配備の後のセッションの開始でしか見られない。次のセッションの開始時に、`injections.log` に `kind: session`・`reader: claude` の行（trigger は `session` か `untagged`）が描画した件数だけ増えるか、注入文の末尾に「他に N 件」の行と `--at=session` の案内が付くかを見る。確認のために返した評価（L-17458db07f49 の `mistimed` と、Codex からの `helpful`）が 2026-11-05 まで集計に残る
