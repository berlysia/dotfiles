# japanese-check の check と quipu の lint に重なる判定

japanese-check の仕上げの検査は、同じ最終稿に `japanese-check check` と `quipu lint --doc` を走らせる（ADR-0098 の K4）。2 つの検査器には同じ判定を持つ規則があるので、1 か所の問題が 2 回、候補として出ることがある。この文書は、その重なりを片付ける作業の残件である。片付けたら、この文書を消す。

## 重なる判定を quipu に寄せ、dotfiles に持つべき判定だけを japanese-check に残す

方針は決定済み・作業は未着手。

- **内容**: 重なる判定は quipu の規則で置き換え、japanese-check の側から消す。japanese-check には、dotfiles に持つべき判定だけを残す。規則ごとに、どちらに属するかを分けて一覧にし、quipu に寄せる規則を japanese-check から消す。
- **分かっていること**:
  - 利用者は 2026-11-28 に、この分担を決めた。quipu は日本語を検査する仕組みを抜き出して統合したものなので、役割が重なるのはそのとおりであり、重なる分は quipu で置き換える。そのうえで、dotfiles に持つべきものは japanese-check で持つ。
  - 利用者は 2026-11-25 に、japanese-check の検出を quipu に移さず dotfiles に残すと決めていた。この決定は、quipu の `docs/plans/deferred-mechanisms.md` の「ja系の置き換えで dotfiles に残すもの」にある。どの規則を dotfiles に残すかを分けるときは、この節に挙がっているものを残す側の候補にする。
  - 例として、長い文は両方が候補に出す。2026-11-28 に、読点で 6 つの節をつないだ 1 文を検査すると、japanese-check の `check` は `long-sentence` を、quipu の `lint --doc` は `LONG_SENTENCE` を出した。
  - 重なりは、quipu が japanese-check の正規表現の規則を取り込んだ時点（quipu の commit `39eb602`）からある。
- **着手する条件**: 同じ箇所の候補が 2 回出て、直す判断や keep の注記を 2 回書くことになった例が出たとき。
- **対象**: dotfiles（`.skills/japanese-check/` と japanese-check の CLI）と quipu（lint の規則）。
