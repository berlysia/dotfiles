# japanese-check の check と quipu の lint に重なる判定

japanese-check の仕上げの検査は、同じ最終稿に `japanese-check check` と `quipu lint --doc` を走らせる（ADR-0098 の K4）。2 つの検査器には同じ判定を持つ規則があるので、1 か所の問題が 2 回、候補として出ることがある。この文書は、その重なりを整理するかどうかの残件である。整理を決めたら、この文書を消す。

## 重なる判定をどちらかに寄せる

提案・未決。

- **内容**: 重なる判定を、japanese-check と quipu のどちらか一方にだけ残すか、両方に残したまま報告で 1 件にまとめるかを決める。
- **分かっていること**:
  - 例として、長い文は両方が候補に出す。2026-11-28 に、読点で 6 つの節をつないだ 1 文を検査すると、japanese-check の `check` は `long-sentence` を、quipu の `lint --doc` は `LONG_SENTENCE` を出した。
  - 重なりは、quipu が japanese-check の正規表現の規則を写した時点（quipu の commit `39eb602`）からある。
  - 利用者は 2026-11-25 に、japanese-check の検出を quipu に移さず dotfiles に残すと決めた。この決定は、quipu の `docs/plans/deferred-mechanisms.md` の「ja系の置き換えで dotfiles に残すもの」にある。そのため、japanese-check の側の規則を消す案は、この決定を覆すことになる。
- **再開の入口**: 同じ箇所の候補が 2 回出て、直す判断や keep の注記を 2 回書くことになった例が出たとき。
- **対象**: dotfiles（`.skills/japanese-check/` と japanese-check の CLI）と quipu（lint の規則）。
