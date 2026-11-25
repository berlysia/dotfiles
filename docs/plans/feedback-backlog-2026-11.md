# dotfiles-feedback の残件（2026-11 のトリアージ）

2026-11-08 に dotfiles-feedback の 34 件を、2026-11-24 に 23 件をトリアージした。#73 は ADR-0093、#72 は `SLOW_ON` の表、#79 は #838、#85 は #840、#88 は #839 で片付いた。#82 の無視ファイルの消失と #89 の管理者権限の merge は、利用者が今の挙動と ADR-0046 を保つと決めたので外した。そのうち、設計の判断が要るため直さなかった件をここに置く。番号は berlysia/dotfiles-feedback の Issue 番号で、`L` の付く件は GitHub にまだ届いていない手元の件（id を併記）である。

## 隔離中の `!` のコマンドが本体の checkout を変えられるかを rule に書く

- 対象: #30（#29 の遺言の書き先は、worktree のパスで案内するよう直した）
- 現状: worktree に隔離したセッションで、利用者が `!` で実行したコマンドが本体の checkout を変えられるかを、まだ確かめていない。
- 判断すること: 利用者が隔離中のセッションで `!` のコマンドを 1 回試し、本体の checkout が変わるかを確かめてから、rule に書くかを決める。

## ai-usage の観測に出どころを残す

- 対象: #49
- 現状: `home/dot_local/share/ai-usage/history.ts` の observations の表に、出どころの列が無い。後から出どころを補うことはできない。
- 判断すること: schema の移行、Mod からの取り込み、`--json` の出力をどう変えるかを決める。ADR-0069 に追記する。

## japanese-document-gate の帰属と読み込みの量

- 対象: #27、#35
- 現状（#27）: `attributeBashWrites`（`lib/japanese-document-gate/gate.ts`）は、Bash の前後で、cwd の git toplevel の `git status` に出る文書の hash を比べ、変わった文書をすべて自分のセッションに追跡する。報告は、本体の checkout を 2 つのセッションが共有し、別のセッションが README を編集していた場合である。`git status` は worktree ごとなので、帰属を cwd の worktree に絞っても、この場合は直らない（2026-11-25 に確かめた）。公開の判定（`gate.ts` の `tracked(session)`）は、push や PR の差分を見ずに、追跡した文書のすべてを検査する。
- 現状（#35）: gate の通知そのものは、スキルを読むよう求めていない。スキルを読ませるのは ADR-0046 の requires-skills（pr-description → ja-core 5,559 バイト、visual-eli → stop-describing-ui 5,579 バイト）と、モデルが自分で読む文章のスキルである。1 回の発火で読むのは、推測で 2〜4k トークン程度（実際の tokenizer では測っていない）。
- 判断すること: #27 は、公開の判定を push、commit、PR に実際に含まれる文書に絞るか。git を起動し、ADR-0047 の設計に触れるので、Document Workflow で計画を書く。それまでは、`exclude` で抜けられる。#35 は、文章のスキルを読む量を減らすか（文書の種類や長さで読む量を変える、など）。
