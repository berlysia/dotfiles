# kuden の作文の心得を取り込む

shokai/agent-skills の kuden の writing スキルから、作文の心得の考え方を取り込む。取り込み元は https://github.com/shokai/agent-skills/blob/main/plugins/kuden/skills/writing/SKILL.md

2026-11-09 にユーザーと配置場所を決定した（実装は未着手）。複数スキルと japanese-check にまたがるため、Document Workflow の spec と plan に分けて進める。

## 置き場

- 心得1（解釈がぶれない文の書き方）は、quipu の notation.md に型として追加する。どの入口から執筆しても参照されるようにするためである。
  - 対象: quipu。quipu の `docs/plans/ja-carry-over-followups.md`の「kuden の心得1を notation.md の型にする」に移した。
- 心得1 のうち機械検出できる型は、japanese-check の phrases に追加する（例: 「〜用に、」で切れる断片）。PR や commit の本文作成時は先にスキルを読まないため、そこで機能するのは japanese-check のみである。
- 心得2（太字で強調しない）と心得3（丸括弧で補足しない）は、付随文書のみに適用する。japanese-tech-writing の用語定義の太字と、pr-description の初出言い換えの括弧は維持する。
- 心得5（URL で終わる行に句点を付けない）は、japanese-check に追加する。

## spec で決めること

- 心得2 と心得3 の規範を記述する場所。候補は pr-description、commit-standards、japanese-check の付随文書プロファイルの 3 つである。

## 和文と英字の間の空白

心得4（和文と英字の間に空白を入れない）は、ユーザーが本来採用したい書き方である。既存の文書では空白ありが約 7,200 行、空白なしが約 4,200 行と混在している（Markdown を正規表現で概算した値）。空白を入れるルールはなく、モデルの癖によって混入している。

2026-11-09 に、心得4 は取り込まず yomiyasu の原則 11 に従うことを決定した。原則 11 は、空白を一律に削除せず、一律に挿入もしないと定めている（場所は `git show d9897c7461f41821f45f676d89d99bd163afe0bc:.skills/yomiyasu/references/gemini-syntax.md` の「原則 11」。手元のコピーは ADR-0098 で消した）。この件について修正対象はない。
