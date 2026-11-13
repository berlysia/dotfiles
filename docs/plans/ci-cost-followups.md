# CI 費用削減の残件

ADR-0087 の変更後に確認・判断する項目を置く。

## マージ後の確認

<!-- due: 2026-11-20 -->

次の 2 点を確認する。

- **請求分数**: billing usage API から dotfiles の Linux 分数と macOS 分数 × 10 を取り、有効な日で平均する。有効な日は、master への merge の翌日以降で、「The job was not started because」の注記を持つ run が 1 件も無い日とする。有効な日が 5 日そろい、その平均が 1 日 250 分以下なら達成。5 日に満たない場合は due.md の規則に従って期日を延ばす。利用上限が解けないまま 2 回延ばしたら、それ以上は延ばさず利用者に戻す。
- **Renovate の挙動**: 対象期間に head が変わった Renovate branch をすべて調べる。時間の窓では絞らない。各変更について、新しい head commit が依存のバージョンを変えたか、または直前の head がその時点の master と競合していたかを判定する。どちらにも該当しない変更が 0 件なら `rebaseWhen` の挙動は期待どおり。1 件でもあれば、設定が期待した動作をしていない。判定できない変更は未検証として残す。依存更新のあった PR には `status-check` の commit status が付いたか確認する。

競合は rebase 後に表示から消えるため、後から調べるときは PR timeline の force-push event から before SHA を取る。その時点の master と before SHA を `git merge-tree` で比較し、直前の head が競合していたかを判定する。対象期間に競合が起きなければ「競合時の rebase は未検証」と記録する。

## Auto-fix を直して再開するか

Auto-fix Dependencies を修正して再開するかを決める。再開するなら起動条件の設計からやり直す。

再開前に、上流の changelog やリリースノートを読む agent が `home/.chezmoiexternal.toml.tmpl` の sha256 の行を書き換えうるかを調べる。これは autonomous-lane charter の「allowlist は injection を防がない」に関わる。調査の結論と、書き換えうる場合はそれを防ぐ方法を記録したら、この調査を完了とする。

## claude-autofix の secret を決める

<!-- due: 2026-11-20 -->

GitHub environment `claude-autofix` の secret を削除するか残すか決める。同名の secret を使う `claude-manual` environment は別物なので、変更しない。

## ci-single-workflow の見直し

調査時の status-check は推定全体の約 19% を占めた。`ci-single-workflow.md` の見直し条件である 10% を超えている。1 本の workflow と集約 job にまとめる案を再検討するか決める。

## skill の auto-fix workflow を確認する

`.skills/claude-action-bootstrap/assets/workflows/auto-fix-dependencies.yml` は CI workflow を直接 trigger にするため、同じ空振りは起きない見込みだが未検証である。実際に PR を特定して処理できるか確認する。
