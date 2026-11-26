# 英語を一語ずつ直訳した表現の残件

`~/.claude/skills/quipu/references/notation.md` の「英語を一語ずつ直訳した表現」の節は、型の目印として設けたものである。以下の節がすべて解消したら、このファイルを削除する。

## 辞書の訳語で置いた名詞を拾う

承認（authorize）、要求（request）、事実（facts）、影響（impact）のように、英語の用語を辞書の訳語で置いた名詞は現行の節では検出されない。型として追加する案は評価で効果が出なかったため見送った（経緯は該当節を追加した commit の本文にある）。モデルはこれらを定着した表現として扱う。

着手の条件: 上流 yomiyasu（nanaism/yomiyasu）が、同様の点検を次のマイナー版で追加すると予告している。取り込んだ際に上流の点検がこの層を拾うかを確認する。拾わなければ、これらの名詞を名指しの直訳語一覧（japanese-check の `data/words.json`。ADR-0045）に追加するかを検討する。一覧への追加はユーザーが名指しした語に限るため、対象語をユーザーに確認する。語の選定方針を含むため、着手時は Document Workflow（plan.md）を通す。

## 場所の名詞に推測で名前を付ける

「トークンを出す口」を、評価文に存在しない「エンドポイント」へ書き換える挙動が、該当節の有無にかかわらず発生した。節では名称が明記されている場合のみ置き換えると定めたが、発生元は yomiyasu の SKILL.md の「専門用語と名称の扱い」であり、上流のルールは未変更である。上流を取り込む際に、このルールが推測を抑止する記述になったかを確認する。

## 文章スキルの「書き手」「読み手」を言い換える

「書き手」「読み手」のように「〜手」で人を表す表現は日常の日本語ではまれである。一覧の項目「〜手（書き手・読み手）」がこれらを検出する。出力の欄名は「筆者に確かめたい点」に変更済みだが、本文には yomiyasu、koncise、quipu の audience.md、notation.md などに約 350 行が残存している。

残存する行を含むファイルを編集すると、hook が警告を出力する。言い換え先は文脈によって異なる（原文を書いた人なら「筆者」、文書を読む人なら「読者」、推敲を依頼した人なら「依頼者」）。yomiyasu の本文は上流（nanaism/yomiyasu）から取り込んだものであるため、上流との差分の扱いも決める必要がある。着手時は語の選定と上流との関係を決めるため、Document Workflow（plan.md）を通す。

- 対象: dotfiles（yomiyasu、koncise）と quipu（audience.md、notation.md）。quipu 側はquipu の `docs/plans/ja-carry-over-followups.md`に移した。

## 工程の意味の「段」を skill の用語から外す

ユーザーは、発表資料の「計画の段に寄せる」における「段」を、工程を指す不自然な言い方として指摘した（2026-10-28）。対応範囲はユーザーが次のように決定した。

- japanese-check が定義する用語「検査の段」を言い換える。対象は次の 2 種類である
  - japanese-check、japanese-tech-writing、koncise の SKILL.md と、quipu の paragraph.md、structure.md、explain-first.md
  - `tests/check-skill-refs/run.sh` の fixture（koncise と japanese-tech-writing の本文と同一文字列のため同時に修正する）
- 名指しの直訳語一覧には、誤検出のない狭いパターンだけを追加する
- ADR は経緯の記録であるため書き換えない。docs/plans/ とコードコメントも修正しない

分かっていること:

- 工程の意味の「段」は、リポジトリ全体に約 99 か所ある（subagent が分類し、手動で集計した概数）。内訳は ADR と plans に約 43、コードコメントに約 32、スキルに約 18 である
- 3 つのパターン（`の段(に|で|まで|へ|から|では|を|が|は)`、`(この|その|どの|各|次の|前の|後の)段`、`(前|後)段`）を組み合わせても、工程の意味で使われた行の約 41% しか検出できない。最初のパターンは「左右の段が」（2 段組）と「見出しの段を」も誤検出する。残りの 2 つには誤検出がなかった
- quipu の notation.md の「語義の取り違え」には、手順の step を「段」とする例がすでにある。機械検出する項目は「段N」のみである

着手時は、「検査の段」の言い換え先（候補は「検査のまとまり」）と一覧に追加するパターンを決めるため、Document Workflow（plan.md）を通す。

- 対象: dotfiles（japanese-check、japanese-tech-writing、koncise）と quipu（paragraph.md、structure.md、explain-first.md）。quipu 側はquipu の `docs/plans/ja-carry-over-followups.md`に移した。
