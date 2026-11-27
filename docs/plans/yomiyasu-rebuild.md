# yomiyasu を作り直す

dotfiles が手元で改めて持っている yomiyasu（SKILL.md、references、scripts）を作り直す計画の起点である。以下の節がすべて解消したら、このファイルを消す。

## 方針

利用者は 2026-11-27 に次のように述べた。

- 「版を固定みたいな話も過去の遺物のはず。なぜスキルの文面を気にする話題が出るの？」
- 「それを残す必要もないくらいエッセンスに抜き出し再構成をしてほしいのに。」
- 「道具のyomiyasuはdotfilesが原典を参照すればよい。検査用にはquipuに完全に解体して溶かし込む。」

この発言から、作り直しの方針は次の 2 つになる。

- 道具としての yomiyasu は、dotfiles が上流（nanaism/yomiyasu）の原典を参照する形にする。手元で書き換えたコピーは持たない。
- 検査の考え方は quipu に解体して溶かし込む。quipu 側の起点は、quipu の `docs/plans/ja-carry-over-followups.md` にある。節の名前は「yomiyasu の検査を quipu に溶かし込む（quipu 側）」である。

この方針は ADR-0082 の決定を置き換える。ADR-0082 は、上流をマージせず発想を取り込み、scripts を今の版で固定すると決めていた。

## 分かっていること

- 手元の yomiyasu は、SKILL.md が 367 行、scripts が Python で約 2 万 3 千行ある（2026-11-27 時点）。
- quipu の lint には、yomiyasu の語の型 4 群をすでに移した（quipu の commit 39eb602）。
- yomiyasu を参照しているほかのスキルは、japanese-check、japanese-tech-writing、koncise である。
  - japanese-check では、SKILL.md と references の 4 つの文書が参照している。4 つは entries.md、human-documents.md、natural-japanese.md、stacking.md である。
  - japanese-check は、yomiyasu の scripts の `yomiyasu_check.py` を検査に使う。
  - japanese-check は、yomiyasu の `references/audience.md` を、種類ごとに外す規則の表として参照している。
- yomiyasu の置き場を検査する仕組みがある。
  - `tests/yomiyasu-paths.test.mjs`
  - CI の `ci-typescript.yml` の対象パス
  - `.github/scripts/check-skill-refs.sh`
  - `tests/smoke` の一部
- 上流を追う仕組みとして、`skill-upstreams.yml` もある。
- 手元の yomiyasu の本文には「書き手」「読み手」が残っている。作り直すと消えるので、言い換えはしていない。

## 着手の条件

Document Workflow（spec と plan-N）を通し、次を決める。

- 原典を参照する方式として、chezmoi の external と APM のどちらを使うか。
- quipu へ移す検査の範囲と、japanese-check が今 yomiyasu の scripts で行っている検査の移し先。
- ほかのスキルが yomiyasu を参照している箇所と、上の検査の仕組みの扱い。
- セキュリティの決定。上流 yomiyasu には利用者の権限で動く Python の scripts がある。上流をどう特定するか（リポジトリと commit）、更新をどう確かめてから取り込むか、scripts を動かすかどうかを決め、利用者に確かめる。
- 次の残件も、作り直しと同時に扱う。
  - `ja-notation-translationese-followups.md` の 2 節（辞書の訳語で置いた名詞、場所の名詞に推測で名前を付ける）。どちらも上流 yomiyasu の取り込みを着手の条件にしている。
  - `yomiyasu-upstream-and-japanese-check.md` の 2 節。
    - 推敲の規則の判断の節は、yomiyasu の SKILL.md の行を根拠に挙げている。作り直したら引用を更新する。
    - 「を、」と読点の検出の節は、quipu に溶かし込む検査の候補になる。
