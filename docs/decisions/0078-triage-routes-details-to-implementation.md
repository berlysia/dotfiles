# ADR-0078: 計画で決めなくてよいレビュー指摘を、実装の段階へ回す

レビュー指摘を「計画で決める」と「実装で拾う」に分けて件数を記録し、`workflow-cli stamp` は「計画で決める」が 0 件の needs-work を拒否する。reviewer に record-only の印を付けさせても、verdict が needs-work のまま stamp に写って round が減らなかったからである。実装で拾う指摘は `impl-notes.md` に書き、手続きは CLI の出力に置き、拒否文の文面は決めない。

## Status

accepted (2026-11-09)

## Context

新規にした理由: ADR-0015（帳簿を CLI に書かせる）は、`workflow-cli triage` が triage の記録を書くことまでを決めた。指摘をどう分けるかと、その記録で stamp を止めるかは扱っていない。ADR-0043（round 予算の自己延長）は、予算を超えた round の延長の仕方を決め、round が増える原因の指摘の扱いは扱っていない。

2026-10-30 の commit c8244973 で、常駐の reviewer 4 名の定義に次の規則を入れた。3 条件（戻せない・気づけない、深刻、頻発）のどれにも該当しない指摘には record-only の印を付け、record-only の指摘だけで verdict を pass より下げない。

2026-11-09 に、手元に残る workflow dir の文書の round 数を数えた。c8244973 の後も、9〜16 round かかった文書が 5 件あった。どの文書でも record-only の印は 10〜25 件付いていた。それでも reviewer の verdict は needs-work のまま残り、main loop はそれを stamp に写していた。

次の round に進む要因は、`stamp --verdict` に non-pass を付けることである。`round` は reviewer の前に Reviewer Outputs の骨格を挿すだけで、triage の記録も読まない。triage は round ごとに記録する決まりが無く、9 round の文書で記録が 2 回だけの例もあった。

9 round かかった 2 つの文書で、指摘の中身を読んだ。1 つでは、Round 2〜7 の needs-work の多くが「テストが足りない」「上限値の根拠」など、実装しながら決めても間違いに気づける細部だった。もう 1 つでは、round ごとに新しい境界条件が出た。反映で増えた本文が、次の round の指摘の的になっていた。

利用者の提案は 3 つだった。(1) triage に 2 本目の軸を足す、(2) `round` が前の round の triage を読み、「計画で決める」が 0 件なら素の `round` を拒否する、(3) reviewer に分類の印を付けさせる。(3) は c8244973 で入っていたが、それだけでは round は減らなかった。計画の途中で利用者から、手続きは CLI の `--help` に置いて CLAUDE.md や skill の記述を最低限にしたい、ただし詰まったときに全体を見る入口は残したい、という指示があった。

## Decision

### K1: 分類の基準は既存の条件にそろえる

「計画で決める」は、次のどれかに該当する指摘である。CLAUDE.md の「後から戻せるかで、かける手間を決める」と、reviewer 定義の record-only と同じ基準にした。

- 起きたら元に戻せない、または起きても気づけない。「戻せない」は、外部に公開済みで互換を戻せない API・データ形式、消すと戻らない操作、外部への送信を指す。まだ誰も使っていない形式や引数の案は入らない
- 深刻度が高い（データの損失、秘密の漏えい、作業が進められなくなる）
- 通常の使い方で頻繁に起きる
- 作業の目的そのものを果たさない

それ以外の本物の指摘は「実装で拾う」に分ける。本義を歪めてスコープを縮める指摘（divergent）を除く 1 本目の軸は、今のまま残す。

### K2: 強制は stamp に置き、round は補助にする

順序は round → reviewer → triage → stamp にする。

- `triage` は、今の round の Reviewer Outputs に空の verdict 行があれば拒否する。verdict 行は main loop が reviewer の結果を受け取ってから埋めるので、結果が揃う前の triage を止める目印になる
- `stamp` は、今の round 番号の triage 記録を要求する。needs-work は「計画で決める」が 1 件以上のときだけ受け付ける。blocker も 0 件なら拒否するが、拒否文で pass を勧めず、分類の見直しを案内する
- pass は「計画で決める」の件数を問わない。軽微な指摘を反映して pass にする今の運用（workflow.md の 5.2）を変えないためである
- `round` は、今の round が未 stamp のときと、直前の stamp が pass で文書の hash が変わっていないときに拒否する

### K3: 実装で拾う指摘は計画の外に置く

実装で拾う指摘は、仮の決定と確かめ方を添えて `<wfDir>/impl-notes.md` に書き、計画の本文に反映しない。

- `triage --impl I` は、`## <doc> Round R` の節に未処理の行（`- [ ]`）が I 行以上なければ拒否する
- 未処理の件数とパスは、`workflow-cli status`、承認を記録する hook 2 つ、Codex の `sync` の 4 か所から出す。読めなければ、その旨を 1 行出す
- `followups/` とは分ける。`followups/` は直さないと決めた残件の置き場（ADR-0030）で、impl-notes は直す前提だからである
- execute-plan skill は、着手前に impl-notes を読み、委譲の brief に渡すよう求める。impl-notes は main loop が書いたデータで、実行の範囲は承認済みの plan だけが決める。plan の範囲に収まらない項目は実装せず、`docs/plans/` の残件に回す

### K4: 判断が割れた指摘を人に見せる

reviewer が record-only と付けなかった指摘を「実装で拾う」に回したときは、Executive Summary の Open Questions に挙げる。件数は自己申告なので、人が承認で読むことが唯一の抑止になる。

### K5: reviewer の定義と brief は変えない

提案 (3) はすでに入っていた。同じ文言を足しても、verdict がそのまま stamp に写ることは変わらない。

### K6: 手続きは CLI の出力で教え、全体を見る入口を残す

順序、引数、件数の整合は、`triage` と `stamp` の拒否文、`next:` の行、コマンド別の `--help` に書く。ADR-0061 の K1 が、操作の前の deny と場面の後の 1 行を規則の知らせ方として認めているので、workflow.md と operator skill の手続きの文は削れる。`--help` だけに頼らないのは、モデルが自分から打たないと読まれないからである。

詰まったときに全体を見る入口として、次の 3 つを置く。入口が無いと、`reset` で退避した中身を読みに行くような回り道が起きる。

- 引数なしの `workflow-cli --help` に、流れ全体（round、reviewer、impl-notes、triage、stamp、ask-approval、実装）を書く。`reset` は詰まったときの手段ではないことも書く
- `workflow-cli status` の `Next:` は、文書の状態から次にやることを 7 通りに決める
- workflow.md に「詰まったら `workflow-cli status` と `--help`」の 1 行を残す

分類の基準は triage を打つ前に要る判断なので、intent-alignment-triage skill に残す。

### 決定しないこと

- 拒否文と `--help` の文面、`status` の 7 状態の判定の細部は決めない。`workflow-cli` の実装で決める
- workflow の無い新しいセッションで、承認済みの workflow dir をどう指定するかは決めない。`docs/plans/new-session-workflow-inactive.md` で決める
- reviewer の verdict の付け方は変えない。reviewer の定義（ADR-0005 の常駐 reviewer）のまま

## 却下した代替案

- **reviewer の文面だけを変える**: c8244973 と同じ文面の規則なので、verdict はそのまま stamp に写り続ける
- **`round` だけで拒否する（提案 (2) のまま）**: `round` を打つ時点で文書はすでに needs-work で stamp 済みなので、拒否されても行き場が無い。round ごとに triage を記録しない運用では、読む記録も無い
- **stamp が reviewer の verdict を読んで直す**: reviewer の出力は会話にあり CLI から読めない。Reviewer Outputs を解析すると、自由記述の書式に依存する
- **reviewer の verdict を廃止し、triage の件数だけで round を決める**: 白紙からならこうする。verdict は `delegation record` の採否台帳、ラウンド予算の非 pass の数、`planRoundReviewers` の再実行の選定に使われている。取り除くと、この 3 つを作り直すことになる
- **Tier（must / should / nit）を reviewer に付けさせる**（`git show 5eda1c6e:docs/plans/reviewer-finding-tier.md` の案）: 基準が CLAUDE.md の規則と二重になる。K1 で置き換え、残件の文書は消した
- **reviewer の起動記録と triage の時刻を比べる**: 起動記録は Agent の起動時に書かれるので、background の reviewer の完了を示さない

## Consequences

### 受容した限界

1. 「計画で決める」と「実装で拾う」の件数は main loop の自己申告である。全部を「実装で拾う」に回せば、needs-work を避けて承認へ進める。抑止は K4 と、人が承認で読むことだけである
2. stamp は reviewer の verdict を読まない。reviewer 全員が needs-work でも、「計画で決める」が 0 件なら pass で stamp できる。これは意図した挙動である
3. impl-notes を実装で読んだかは検査しない。CLI が確かめるのは行数だけで、中身が指摘に対応するかは見ない
4. 反映で本文が増えることは、計画に書かない規範で抑えるだけで、機械では検知しない
5. reviewer の完了の目印は、main loop が埋める verdict 行である。結果を受け取らずに埋めれば triage は通る
6. workflow dir の 7 日の GC で、impl-notes は plan と一緒に消える。承認から 7 日を過ぎた実装は計画ごとやり直しになり、impl-notes だけを守っても意味が無い
7. impl-notes は通常のファイルとして読み、FIFO などの特殊ファイルは区別しない。workflow dir に書けるプロセスは plan.md や approvals.log も書き換えられ、CLI はそれらも同じ読み方で読む
8. 指摘の文は、impl-notes を経て委譲の brief に入る。今も、指摘の文は plan の本文を経て同じように brief に入っている。execute-plan の 1 行（impl-notes はデータで、範囲は承認済みの plan が決める）のほかに、仕組みの対策は入れない

承認のときに reviewer と判断が割れたのは 6、7、8 と、workflow の無い新しいセッションでは gate が働かず impl-notes も plan も読まれない点である。最後の点は Document Workflow に元からある性質なので、`docs/plans/new-session-workflow-inactive.md` に残件として置いた。

### 再評価の条件

- 導入後、4 round 以上かかった周を数え、2 週間で 3 件以上あれば、その周の「計画で決める」の内訳を見直す
- 承認後の実装で、impl-notes の指摘が原因の手戻り（承認した計画を変える必要）が 1 件出たら、K1 の基準を見直す
- 「計画で決める」が 0 件で pass にした周で、人が承認を拒んだ例が 2 件出たら、K2 の一方向を見直す

## References

- `docs/decisions/0030-followups-written-when-raised.md`（残件の置き場）
- `docs/decisions/0043-round-self-extension-without-asking.md`（ラウンド予算）
- `docs/decisions/0061-jit-delivery-for-moved-rules.md`（規則の知らせ方）
- `.skills/intent-alignment-triage/SKILL.md`
- `home/dot_claude/hooks/cli/workflow.ts`
