# CI 費用削減の残件

ADR-0087 の変更後に確認・判断する項目をまとめる。

## マージ後の確認

<!-- due: 2026-11-20 -->

次の 2 点を確認する。

- **請求分数**: billing usage API から dotfiles の Linux 分数と macOS 分数 × 10 を取得し、有効な日で平均する。有効な日とは、master への merge の翌日以降で、「The job was not started because」の注記を持つ run が 1 件もない日とする。有効な日が 5 日そろい、その平均が 1 日 250 分以下であれば達成とする。5 日に満たない場合は due.md のルールに従って期日を延長する。利用上限が解除されないまま 2 回延長した場合は、それ以上延長せずユーザーに差し戻す。
- **Renovate の挙動**: 対象期間中に head が変化した Renovate branch をすべて調査する（時間窓による絞り込みは行わない）。各変更について、新しい head commit が依存バージョンを変更したか、または直前の head がその時点の master と競合していたかを判定する。いずれにも該当しない変更が 0 件であれば `rebaseWhen` の挙動は期待どおりである。1 件でも存在する場合は、設定が期待どおりに動作していない。判定できない変更は未検証として記録する。あわせて、依存更新のあった PR に `status-check` の commit status が付与されたか確認する。

競合は rebase 後に表示から消えるため、後から調査する際は PR timeline の force-push event から before SHA を取得する。その時点の master と before SHA を `git merge-tree` で比較し、直前の head が競合していたかを判定する。対象期間中に競合が発生しなかった場合は、「競合時の rebase は未検証」と記録する。

## Auto-fix を直して再開するか

Auto-fix Dependencies を修正して再開するかを決定する。再開する場合は、起動条件の設計からやり直す。

再開前に、上流の changelog やリリースノートを読む agent が `home/.chezmoiexternal.toml.tmpl` の sha256 行を書き換えうるかを調査する。これは autonomous-lane charter の「allowlist は injection を防がない」に関わる。調査の結論と、書き換えうる場合の防止策を記録した時点で、この調査を完了とする。

## claude-autofix の secret を決める

<!-- due: 2026-11-20 -->

GitHub environment `claude-autofix` の secret を削除するか残すかを決定する。同名の secret を使用する `claude-manual` environment は別物のため変更しない。

## ci-single-workflow の見直し

調査時の status-check は推定全体の約 19% を占めており、`ci-single-workflow.md` の見直し条件である 10% を超えている。1 本の workflow と集約 job にまとめる案を再検討するかを決定する。

## skill の auto-fix workflow を確認する

`.skills/claude-action-bootstrap/assets/workflows/auto-fix-dependencies.yml` は CI workflow を直接 trigger にするため、同様の空振りは起きない見込みだが未検証である。実際に PR を特定して処理できるか確認する。
