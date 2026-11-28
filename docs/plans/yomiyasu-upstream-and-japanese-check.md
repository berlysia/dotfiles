# yomiyasu の追跡のやめ方と、japanese-check への取り込み

yomiyasu は上流をそのまま入れ、日本語の検査は quipu の lint と drift で行うと、ADR-0098 で決定した。上流の語と句の検出型は japanese-check に追加済みである（ADR-0050 の K7 および「yomiyasu の検出の型」節）。残件は以下の 1 節であり、片付いたら本ファイルを削除する。

## 推敲の規則をほかの入口にも当てる

判断済み・再開の条件つき。

- **内容**: 一括置換で修正しないルールと、読みやすくなった点を説明できない案を採用しないルールを、koncise と tanteki にも適用するか、quipu の facts.md へ移すか。
- **判断**: 今は移さない（2026-11-27、利用者が承認）。
- **分かっていること**:
  - 2 つのルールは、上流 3.4.1（commit `3979c75`）の SKILL.md の Step 2 の 99 行と 101 行にある。上流から来たもので、dotfiles で失敗を観察して足したものではない。
  - 2026-11-26 時点の `~/.claude/projects` には、koncise、tanteki、japanese-tech-writing の Skill 呼び出しを含むセッションが 104 ある。そのログから、日本語本文の md を sed・perl・python で書き換えた Bash を抜き出した。ほとんどは 1 文全体を置き換える、場所を特定した書き換えだった。短い語のパターンを全体に当てる一括置換は見つからなかった。
  - 観察の限界: スキルの帰属はセッション単位で見ており、書き換えごとには見ていない。2 つ目のルール（説明できない案を採らない）は、ログから判定できない。
  - quipu には近い規則がすでにある。`skills/quipu/SKILL.md` の「一括置換しない」（lint・load・drift の候補）と、`references/invariants.md` の「修正理由を説明できない変更はしない」である。koncise と tanteki の「規範:」の行に invariants は無い。
- **再開の入口**: koncise、tanteki、japanese-tech-writing の実行で、sed などの一括置換が本文を壊した例が出たとき。quipu 側の扱い（facts.md のどちらの書き方に寄せるか）は quipu の残件にある。
- 対象: dotfiles（koncise、tanteki）と quipu（facts.md）。quipu 側は quipu で扱う。
