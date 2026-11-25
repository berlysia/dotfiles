# CI を 1 本の workflow と集約 job にまとめる案

[ADR-0075](../decisions/0075-ci-cost-reduction.md) で不採用とした案を、次回 CI のコストや構成を見直す際の候補として残す。

## 案

- 検査の workflow を 1 本に統合する。
- 先頭の job で変更パスを判定し、各検査 job の起動を制御する。
- 最後に、`needs` で全 job を待つ集約 job を配置する。
- `workflow_run` で起動する status-check は廃止する。

## 見込み

status-check の起動が PR の 1 commit あたり 1 回になる。ADR-0075 の構成と比べて、約 30 分/日の削減と見積もった（2026-11-08 の計測からの外挿）。

## 着手の前に決めること

- paths 判定の方法（サードパーティ製 action を導入するか、`git diff` を自前で実装するか）
- auto-fix を再開する場合の起動条件。`auto-fix-dependencies.yml` は停止中である。再開する場合は起動条件から再設計し、autonomous-lane の charter および C1〜C3 との整合性を確認する
- ruleset の必須 check の context 名を何にするか

## 見直す条件

ADR-0075 の構成に移行した後も、status-check の課金が全体の 1 割を超えたとき。
