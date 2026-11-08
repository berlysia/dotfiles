# CI を 1 本の workflow と集約 job にまとめる案

[ADR-0075](../decisions/0075-ci-cost-reduction.md) で採らなかった案を、次に CI の費用か構成を見直すときの候補として残す。

## 案

- 検査の workflow を 1 本にまとめる。
- 先頭の job で変わったパスを判定し、各検査の job の起動を決める。
- 最後に、`needs` で全 job を待つ集約 job を置く。
- `workflow_run` で起動する status-check はやめる。

## 見込み

status-check の起動が PR の 1 commit あたり 1 回になる。ADR-0075 の構成と比べて、浮くのは約 30 分/日と見積もった（2026-11-08 の計測からの外挿）。

## 着手の前に決めること

- paths 判定の方法（第三者の action を入れるか、`git diff` を自前で書くか）
- auto-fix-dependencies の起動条件の作り直し。今は「CI Status Check」の完了で起動している。auto-fix は autonomous-lane の charter メンバーなので、C1 から C3 との整合を確かめる
- ruleset の必須 check の context を何にするか

## 見直す条件

ADR-0075 の構成にした後も、status-check の課金が全体の 1 割を超えたとき。
