# 英語を一語ずつ直訳した表現の残件

`.skills/ja-notation/SKILL.md` の「英語を一語ずつ直訳した表現」の節は、型の目印である。下の節がすべて片付いたら、このファイルを消す。

## 辞書の訳語で置いた名詞を拾う

承認（authorize）、要求（request）、事実（facts）、影響（impact）のように、英語の用語を辞書の訳語で置いた名詞は、今の節では目に留まらない。型として足す案は評価で効果が出ず見送った（経緯は節を足した commit の本文）。モデルはこれらを定着した言い方として扱う。

着手の条件: 上流 yomiyasu（nanaism/yomiyasu）が、同じ点検を次のマイナーで足すと予告している。取り込んだとき、上流の点検がこの層を拾うかを見る。拾わなければ、これらの名詞を ja-notation の名指しの直訳語の一覧（`references/translationese-words.json`。ADR-0045）に足すかを決める。一覧に足すのは利用者が名指しした語に限るので、どの語を足すかを利用者に確かめる。名指しする語の選び方を含むので、着手するときは Document Workflow（plan.md）を通す。

## hook と CLAUDE.md の読み先を data/words.json に移す

名指しの直訳語の一覧は 2 つある。旧の `.skills/ja-notation/references/translationese-words.json`（配列、`kind` なし）と、新の `home/dot_local/share/japanese-check/data/words.json`（`schema: 1`）である。hook `translationese-scan.ts` とグローバル CLAUDE.md の `## Language` は、まだ旧の一覧を読む。hook は旧の形を新の形へ変えてから照合する。

- **分かっていること**: 新の一覧には、名指しでない語（`action: review`）も入った（ADR-0050）。旧の一覧は `kind` を持てないので、名指しの語だけを両方に持つ。新旧の一致の test（`tests/unit/translationese-scan.test.ts`）は、新の一覧の名指しの項目だけを旧の一覧と比べる
- **再開の入口**: hook の読み先を新の一覧に移し、`kind: named-translationese` の項目だけを照合する。CLAUDE.md の規則と `ja-notation/SKILL.md` の「両方に足す」を直し、旧の一覧と変換の関数と一致の test を消す

## 場所の名詞に推測で名前を付ける

「トークンを出す口」を、評価文に無い「エンドポイント」に直す動きが、節の有無にかかわらず出た。節は名前が書かれているときだけ置き換えると決めたが、出どころは yomiyasu の SKILL.md の「専門用語と名称の扱い」で、上流の規則は変えていない。上流を取り込むときに、この規則が推測を止める書き方になったかを見る。

## 文章スキルの「書き手」「読み手」を言い換える

「書き手」「読み手」のように「〜手」で人を表す言い回しは、日常の日本語ではまれである。一覧の項目「〜手（書き手・読み手）」が、これらを検出する。出力の欄の名前は「筆者に確かめたい点」に変えた。本文には、yomiyasu、koncise、ja-doc-profile、ja-notation などに約 350 行が残っている。

残っている行は、ファイルを編集すると hook が警告を出す。言い換える語は文脈で変わる（原文を書いた人なら「筆者」、文書を読む人なら「読者」、推敲を頼んだ人なら「依頼者」）。yomiyasu の本文は上流（nanaism/yomiyasu）から取り込んだものなので、上流との差分の扱いも決める。着手するときは、語の選び方と上流との関係を決めるので、Document Workflow（plan.md）を通す。

## 工程の意味の「段」を skill の用語から外す

利用者は、発表資料の「計画の段に寄せる」の「段」を、工程を指す不自然な言い方だと指摘した（2026-10-28）。範囲は利用者が次のように決めた。

- ja-check が定義する用語「検査の段」を言い換える。対象は次の 2 種類である
  - ja-check、ja-paragraph、japanese-tech-writing、koncise、ja-structure、ja-explain-first の SKILL.md
  - `tests/check-skill-refs/run.sh` の fixture。koncise と japanese-tech-writing の本文と同じ文字列なので、同時に直す
- 名指しの直訳語の一覧には、誤検出の無い狭い式だけを足す
- ADR は経緯の記録なので書き換えない。docs/plans/ とコードのコメントも直さない

分かっていること:

- 工程の意味の「段」は、リポジトリ全体に約 99 か所ある（subagent が分類し、手で数えた概数）。内訳は ADR と plans に約 43、コードのコメントに約 32、skill に約 18 である
- 3 つの式（`の段(に|で|まで|へ|から|では|を|が|は)`、`(この|その|どの|各|次の|前の|後の)段`、`(前|後)段`）を合わせても、工程の意味で使った行のうち約 41% しか検出できない。最初の式は「左右の段が」（2 段組）と「見出しの段を」も誤って検出する。残りの 2 つは誤検出が無かった
- ja-notation の「語義の取り違え」に、手順の step を「段」とする例がすでにある。機械で検出する項目は「段N」だけである

着手するときは、「検査の段」の言い換え先（候補は「検査のまとまり」）と一覧に足す式を決めるので、Document Workflow（plan.md）を通す。
