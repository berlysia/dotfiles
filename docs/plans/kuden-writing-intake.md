# kuden の作文の心得を取り込む

shokai/agent-skills の kuden の writing スキルから、作文の心得の考え方を取り込む。取り込み元は https://github.com/shokai/agent-skills/blob/main/plugins/kuden/skills/writing/SKILL.md

2026-11-09 に利用者と置き場を決めた。実装には入っていない。複数のスキルと japanese-check にまたがるので、Document Workflow の spec と plan に分けて進める。

## 置き場

- 心得1 の解釈がぶれない文の書き方は、ja-notation に型として足す。どの入口から書いても読まれるようにするためである
- 心得1 のうち機械で拾える型は、japanese-check の phrases に足す。例は「〜用に、」で切れる断片である。PR や commit の本文を書くときは先にスキルを読まないので、そこで効くのは japanese-check だけである
- 心得2 の太字で強調しない、心得3 の丸括弧で補足しないは、付随文書にだけ当てる。japanese-tech-writing の用語の定義の太字と、pr-description の初出の言い換えの括弧は残す
- 心得5 の URL で終わる行に句点を付けないは、japanese-check に足す

## spec で決めること

- 心得2 と心得3 の規範を書く場所。候補は pr-description、commit-standards、japanese-check の付随文書のプロファイルの 3 つ

## 和文と英字の間の空白

心得4 の和文と英字の間に空白を入れないは、利用者が本当は採りたい書き方である。今の文書は空白ありが約 7,200 行、空白なしが約 4,200 行で混ざっている。この数は Markdown を正規表現で粗く数えた値である。空白を入れる規則は無く、モデルの癖で入っている。

2026-11-09 に、心得4 は取り込まず、yomiyasu の原則 11 に従うと決めた。原則 11 は、空白を一律に削らない、一律に入れないと決めている。場所は `.skills/yomiyasu/references/gemini-syntax.md` の「原則 11」である。この件で直すものは無い。
