# dotfiles-feedback の残件（2026-11 のトリアージ）

2026-11-08 に dotfiles-feedback の 34 件、2026-11-24 に 23 件をトリアージした。#73 は ADR-0093、#72 は `SLOW_ON` のテーブル、#79 は berlysia/dotfiles-archive#838、#85 は berlysia/dotfiles-archive#840、#88 は berlysia/dotfiles-archive#839 で解消した。#82 の無視ファイルの消失と #89 の管理者権限の merge は、ユーザーが現行の挙動と ADR-0046 を維持すると決定したため除外した。そのうち、設計判断を要するため修正を見送った案件をここに記録する。番号は berlysia/dotfiles-feedback の Issue 番号であり、`L` が付く件は GitHub に未送信のローカル案件（id を併記）である。

## ai-usage の観測に出どころを残す

- 対象: #49
- 現状: `home/dot_local/share/ai-usage/history.ts` の observations テーブルに、発生元の列がない。後から発生元を補完することはできない。
- 判断すること: schema の移行、Mod からの取り込み、`--json` の出力をどのように変更するかを決定し、ADR-0069 に追記する。

## japanese-document-gate の帰属と読み込みの量

- 対象: #27、#35
- 現状（#27）: `attributeBashWrites`（`lib/japanese-document-gate/gate.ts`）は、Bash 実行の前後で cwd の git toplevel における `git status` に現れる文書の hash を比較し、変化した文書をすべて自セッションに追跡する。報告されたケースは、本体の checkout を 2 つのセッションが共有し、別セッションが README を編集していた場合である。`git status` は worktree 単位であるため、帰属を cwd の worktree に絞ってもこのケースは解消しない（2026-11-25 に確認済み）。公開判定（`gate.ts` の `tracked(session)`）は、push や PR の差分を参照せず、追跡中の文書すべてを検査する。
- 現状（#35）: gate の通知自体はスキル読み込みを要求していない。スキルを読み込ませているのは ADR-0046 の requires-skills（pr-description → 当時の札 5,559 バイト（今は quipu-card）、visual-eli → stop-describing-ui 5,579 バイト）と、モデルが自律的に読む文章系スキルである。1 回の発火あたりの読み込み量は推定 2〜4k トークン程度である（実際の tokenizer では未計測）。
- 判断すること: #27 は、公開判定を push・commit・PR に実際に含まれる文書へ絞るかを決定する。git の起動と ADR-0047 の設計変更を伴うため、Document Workflow で計画を作成する。それまでは `exclude` で回避できる。#35 は、文章系スキルの読み込み量を削減するか（文書の種類や長さに応じて読み込み量を変える等）を決定する。
- 対象: dotfiles
