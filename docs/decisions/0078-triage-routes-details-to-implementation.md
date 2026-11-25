# ADR-0078: 計画で決めなくてよいレビュー指摘を、実装の段階へ回す

レビュー指摘を「計画で決める」と「実装で拾う」に分類して件数を記録し、`workflow-cli stamp` は「計画で決める」が 0 件の needs-work を拒否する。reviewer に record-only の印を付けさせても、verdict が needs-work のまま stamp に写って round が減らなかったためである。実装で拾う指摘は `impl-notes.md` に書き、手続きは CLI の出力に置き、拒否文の文面は決めない。

## Status

accepted (2026-11-09)

K1 と K2 の一部は、ADR-0090 が改めた（2026-11-15）。K1 の「通常の使い方で頻繁に起きる」は計画で決める条件から外れ、テストケースとして受ける。K2 の needs-work と blocker の stamp はなくなり、stamp が受け付ける verdict は pass のみである。K3（`impl-notes.md`）と triage の件数記録は本 ADR のままである。「再評価の条件」は ADR-0090 が引き継いだ。

## Context

新規にした理由: ADR-0015（帳簿を CLI に書かせる）は、`workflow-cli triage` が triage 記録を書くことまでを決定した。指摘をどう分類するか、その記録で stamp を停止するかは扱っていない。ADR-0043（round 予算の自己延長）は予算を超えた round の延長方法を決定しており、round が増える原因となる指摘の扱いは扱っていない。

2026-10-30 の commit c8244973 で、常駐 reviewer 4 名の定義に次のルールを入れた。3 条件（戻せない・気づけない、深刻、頻発）のいずれにも該当しない指摘には record-only の印を付け、record-only の指摘だけで verdict を pass より下げない。

2026-11-09 に、手元に残る workflow dir の文書の round 数を集計した。c8244973 の後も 9〜16 round かかった文書が 5 件あった。いずれの文書でも record-only の印は 10〜25 件付いていたが、reviewer の verdict は needs-work のまま残り、main loop はそれを stamp に写していた。

次の round に進む要因は、`stamp --verdict` に non-pass を付けることである。`round` は reviewer の前に Reviewer Outputs の骨格を挿入するだけで、triage 記録も読まない。triage は round ごとに記録するルールがなく、9 round の文書で記録が 2 回だけの例もあった。

9 round かかった 2 つの文書で指摘の中身を読んだ。1 つでは、Round 2〜7 の needs-work の多くが「テストが足りない」「上限値の根拠」など、実装しながら決めても誤りに気づける細部だった。もう 1 つでは、round ごとに新しい境界条件が出て、反映で増えた本文が次の round の指摘の的になっていた。

ユーザーの提案は 3 つだった。(1) triage に 2 本目の軸を追加する、(2) `round` が前の round の triage を読み、「計画で決める」が 0 件なら素の `round` を拒否する、(3) reviewer に分類の印を付けさせる。(3) は c8244973 で入っていたが、それだけでは round は減らなかった。計画の途中でユーザーから、手続きは CLI の `--help` に置いて CLAUDE.md やスキルの記述を最低限にしたいが、詰まったときに全体を見る入口は残したい、という指示があった。

## Decision

### K1: 分類の基準は既存の条件にそろえる

「計画で決める」は、次のいずれかに該当する指摘である。CLAUDE.md の「後から戻せるかで、かける手間を決める」と、reviewer 定義の record-only と同じ基準に揃えた。

- 起きたら元に戻せない、または起きても気づけない。「戻せない」は、外部に公開済みで互換を戻せない API・データ形式、消すと戻らない操作、外部への送信を指す。まだ誰も使っていない形式や引数の案は含まれない
- 深刻度が高い（データの損失、秘密情報の漏えい、作業が進められなくなる）
- 通常の使い方で頻繁に起きる
- 作業の目的そのものを果たさない

それ以外の本物の指摘は「実装で拾う」に分類する。本義を歪めてスコープを縮める指摘（divergent）を除外する 1 本目の軸は、現行のまま残す。

### K2: 強制は stamp に置き、round は補助にする

順序は round → reviewer → triage → stamp とする。

- `triage` は、現在の round の Reviewer Outputs に空の verdict 行があれば拒否する。verdict 行は main loop が reviewer の結果を受け取ってから埋めるため、結果が揃う前の triage を停止する目印になる
- `stamp` は、現在の round 番号の triage 記録を要求する。needs-work は「計画で決める」が 1 件以上のときのみ受け付ける。blocker も 0 件なら拒否するが、拒否文で pass を勧めず、分類の見直しを案内する
- pass は「計画で決める」の件数を問わない。軽微な指摘を反映して pass にする現行の運用（workflow.md の 5.2）を変えないためである
- `round` は、現在の round が未 stamp のときと、直前の stamp が pass で文書の hash が変わっていないときに拒否する

### K3: 実装で拾う指摘は計画の外に置く

実装で拾う指摘は、仮の決定と確認方法を添えて `<wfDir>/impl-notes.md` に書き、計画本文には反映しない。

- `triage --impl I` は、`## <doc> Round R` の節に未処理の行（`- [ ]`）が I 行以上なければ拒否する
- 未処理の件数とパスは、`workflow-cli status`、承認を記録する hook 2 つ、Codex の `sync` の 4 か所から出力する。読めなければその旨を 1 行出力する
- `followups/` とは分離する。`followups/` は修正しないと決めた残件の置き場（ADR-0030）であり、impl-notes は修正する前提だからである
- execute-plan スキルは、着手前に impl-notes を読み、委譲の brief に渡すよう求める。impl-notes は main loop が書いたデータであり、実行範囲は承認済みの plan のみが決める。plan の範囲に収まらない項目は実装せず、`docs/plans/` の残件に回す

### K4: 判断が割れた指摘を人に見せる

reviewer が record-only を付けなかった指摘を「実装で拾う」に回したときは、Executive Summary の Open Questions に挙げる。件数は自己申告であるため、人が承認時に読むことが唯一の抑止になる。

### K5: reviewer の定義と brief は変えない

提案 (3) はすでに導入済みだった。同じ文言を追加しても、verdict がそのまま stamp に写ることは変わらない。

### K6: 手続きは CLI の出力で教え、全体を見る入口を残す

順序、引数、件数の整合は、`triage` と `stamp` の拒否文、`next:` の行、コマンド別の `--help` に書く。ADR-0061 の K1 が、操作前の deny と場面後の 1 行をルールの通知方法として認めているため、workflow.md と operator スキルの手続き文は削れる。`--help` だけに頼らないのは、モデルが自分から実行しないと読まれないためである。

詰まったときに全体を見る入口として、次の 3 つを置く。入口がないと、`reset` で退避した中身を読みに行くような回り道が起きる。

- 引数なしの `workflow-cli --help` に、流れ全体（round、reviewer、impl-notes、triage、stamp、ask-approval、実装）を記載する。`reset` は詰まったときの手段ではないことも記載する
- `workflow-cli status` の `Next:` は、文書の状態から次にやることを 7 通りに決定する
- workflow.md に「詰まったら `workflow-cli status` と `--help`」の 1 行を残す

分類の基準は triage を実行する前に必要な判断であるため、intent-alignment-triage スキルに残す。

### 決定しないこと

- 拒否文と `--help` の文面、`status` の 7 状態の判定の細部は決めない。`workflow-cli` の実装で決定する
- workflow のない新しいセッションで、承認済みの workflow dir をどう指定するかは決めない。`docs/plans/new-session-workflow-inactive.md` で決定する
- reviewer の verdict の付け方は変えない。reviewer の定義（ADR-0005 の常駐 reviewer）のままとする

## 却下した代替案

- **reviewer の文面だけを変える**: c8244973 と同じ文面のルールであるため、verdict はそのまま stamp に写り続ける
- **`round` だけで拒否する（提案 (2) のまま）**: `round` を実行する時点で文書はすでに needs-work で stamp 済みであるため、拒否されても行き場がない。round ごとに triage を記録しない運用では、読む記録もない
- **stamp が reviewer の verdict を読んで修正する**: reviewer の出力は会話にあり CLI から読めない。Reviewer Outputs を解析すると自由記述の書式に依存する
- **reviewer の verdict を廃止し、triage の件数だけで round を決める**: 白紙からならこうする。verdict は `delegation record` の採否台帳、ラウンド予算の非 pass 数、`planRoundReviewers` の再実行選定に使われている。削除するとこれら 3 つを作り直すことになる
- **Tier（must / should / nit）を reviewer に付けさせる**（`git show 5eda1c6e:docs/plans/reviewer-finding-tier.md` の案）: 基準が CLAUDE.md のルールと二重になる。K1 で置き換え、残件文書は削除した
- **reviewer の起動記録と triage の時刻を比較する**: 起動記録は Agent 起動時に書かれるため、background の reviewer の完了を示さない

## Consequences

### 受容した限界

1. 「計画で決める」と「実装で拾う」の件数は main loop の自己申告である。すべてを「実装で拾う」に回せば needs-work を避けて承認へ進める。抑止は K4 と人が承認時に読むことのみである
2. stamp は reviewer の verdict を読まない。reviewer 全員が needs-work でも、「計画で決める」が 0 件なら pass で stamp できる。これは意図した挙動である
3. impl-notes を実装で読んだかは検査しない。CLI が確認するのは行数のみであり、中身が指摘に対応しているかは見ない
4. 反映で本文が増えることは、計画に書かない規範で抑えるだけであり、機械では検知しない
5. reviewer の完了の目印は main loop が埋める verdict 行である。結果を受け取らずに埋めれば triage は通る
6. workflow dir の 7 日間の GC で、impl-notes は plan と一緒に削除される。承認から 7 日を過ぎた実装は計画ごとやり直しになるため、impl-notes のみを守っても意味がない
7. impl-notes は通常ファイルとして読み、FIFO などの特殊ファイルは区別しない。workflow dir に書けるプロセスは plan.md や approvals.log も書き換えられ、CLI はそれらも同じ読み方で読む
8. 指摘文は impl-notes を経て委譲の brief に入る。現在も指摘文は plan 本文を経て同じように brief に入っている。execute-plan の 1 行（impl-notes はデータであり、範囲は承認済みの plan が決める）以外に仕組みの対策は入れない

承認時に reviewer と判断が割れたのは 6、7、8 と、workflow のない新しいセッションでは gate が働かず impl-notes も plan も読まれない点である。最後の点は Document Workflow に元からある性質であるため、`docs/plans/new-session-workflow-inactive.md` に残件として置いた。

### 再評価の条件

- 導入後、4 round 以上かかった周を集計し、2 週間で 3 件以上あればその周の「計画で決める」の内訳を見直す
- 承認後の実装で、impl-notes の指摘が原因の手戻り（承認した計画を変える必要）が 1 件出たら、K1 の基準を見直す
- 「計画で決める」が 0 件で pass にした周で、人が承認を拒んだ例が 2 件出たら、K2 の一方向を見直す

### 再評価の記録（2026-11-12）

レビューが 6 round 以上かかった周について、収束しなかった原因の型を集計した。対象は 2 台の端末の workflow dir に残っていた文書（2026-09-28〜11-12）である。

集計結果は次のとおりである。

- pass で区切った周は 360 件。このうち 6 round 以上は 29 件で、20 件が dotfiles、5 件が awai、残り 4 件はそれぞれ別のリポジトリだった
- 29 件の型は、修正の連鎖が 20 件、目標が閉じていないものが 5 件、大きすぎるものが 2 件、通常どおり収束したものが 2 件だった。修正の連鎖とは前の round の修正で追加した文や仕組みが次の round の指摘対象になる形を指し、目標が閉じていないものとは毎 round 別の経路や入力が見つかる形を指す
- 周の後半の non-pass 指摘 222 件のうち、141 件は前の round の修正が原因だった
- 文書の大きさは長さと関係しなかった。Tasks 数の中央値は、3 round 以内の周で 5、4〜5 round で 6、6 round 以上で 4 だった
- 修正の連鎖の 20 文書について、後半の指摘 152 件を K1 の 3 条件で仕分けた。深刻または頻繁に起きるものが 22 件、「戻せない・気づけない」のみに該当するものが 52 件、いずれにも該当しないものが 58 件、判定できないものが 20 件だった。52 件のうち 24 件は、起きる見込みが 1000 回に 1 回未満と見積もられた

この集計には次の限界がある。

- 型と 3 条件の判定は sonnet の subagent によるものであり、メインループが原文と照合したのは一部である
- 元にした Reviewer Outputs は当時のメインループが書いた要約であり、reviewer の出力そのものではない
- 起きる見込みは見積もりであり、実測ではない
- 残っていた文書のみを集計した。人が早い round で停止した周は含まない
- 29 件の大半は本 ADR の基準が入る前の周であるため、K1 の基準の効果はこの集計からは測れない。基準が入った後の周は 1 件のみだった

この集計から、次のことを決定した。

- 自己延長の案内に、直近の指摘が前の round で追加したものを指していないかの確認を入れる。該当すれば、さらに追加する前に削る案か実装に回す案を検討する。CLI は検査せず、延長の可否も変えない
- K1 の基準は変えない。「戻せない・気づけない」のみを理由に「計画で決める」とした指摘には、起きる条件と見込みを 1 文で書く。見込みは分類を変えない。この基準の読み方を後で決め直すための材料にする
- review-reframer の仮説候補に、修正の連鎖と、Goal が対象を列挙しきらないと満たせない形の 2 つを挙げる
- spec テンプレートの Goal に、対象を列挙しきらないと満たせない形への注意を追記する
- triage の除外 0 件は警告にしない（ADR-0043 の拡張点）

次のことは見送った。

- reviewer 側で基準を変えること。K5 のとおり定義と brief は変えない。reviewer の見逃しは表に出にくいため、メインループ側の変更を先に試す
- 修正の連鎖を機械で検知して延長を拒否すること。指摘の対象と追加した節を照合する入力がなく、取得するには reviewer の出力形式を変える必要がある
- 周の Round 2〜3 に確認手順を置くこと。根拠になる数値を取得していない

自己延長の案内に効果があったかは、6 round 以上の周に占める修正の連鎖の割合で判断する。今回は 29 件中 20 件だった。上の「再評価の条件」の 1 つ目（4 round 以上の周が 2 週間で 3 件以上）は現在の頻度ではほぼ常に成立するため、この案内の効果を分ける線にはならない。割合が下がらなければ、機械的な検知を reviewer の出力形式と合わせて再検討する。

## References

- `docs/decisions/0030-followups-written-when-raised.md`（残件の置き場）
- `docs/decisions/0043-round-self-extension-without-asking.md`（ラウンド予算）
- `docs/decisions/0061-jit-delivery-for-moved-rules.md`（ルールの通知方法）
- `.skills/intent-alignment-triage/SKILL.md`
- `home/dot_claude/hooks/cli/workflow.ts`
