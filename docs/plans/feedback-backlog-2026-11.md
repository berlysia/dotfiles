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

## delivery-policy が会社の org のリポジトリで取り込みまで進めない

- 対象（Feedback-Id）:
  - 20261125T084514Z-a100a8f52b8e
  - 20261125T084948Z-796640503027
  - 20261125T084949Z-3d83795e5e98
  - 20261125T084949Z-52dcfdb1c443
- 現状（owner と org の門）: `lib/delivery-policy.ts` の `decideMerge` と `decideLandOwner` が対象である。どちらも、viewer が repo の owner でないときと `isInOrganization` のときに、無条件で 30 を返す。gh-auth の `orgs.json` は読まない。一方、`ask` は org のリポジトリでも `merge` と `direct` を選択肢に出す。利用者はそれを記録できる。そのため、記録した範囲が取り込みの時点で必ず 30 になる。
- 現状（記述との食い違い）: delivery-policy スキルの exit 31 の項と CLI のコメント（gh-auth spec K9）の記述は次のとおりである。会社の org の PR も delivery-policy が merge する。承認が要る場合は `GH_APPROVED=1 gh pr merge ... reason approval-required` の 31 を返すという。しかし上記の門が先に止めるため、この経路には到達しない。`land` には承認を経由する経路そのものがない。
- 現状（読み取りの認証元）: `merge` と `wait` は head sha を GraphQL（`gh api graphql`）で読む。used org の private repo に触れる GraphQL を App token で実行すると、gh-auth は `GH_AUTH_SOURCE=org` での再実行を勧めて失敗させる。delivery-policy はこの失敗を 4 回再試行し、40 で終わる。guard は `GH_AUTH_SOURCE=org` を前置きした `delivery-policy` の呼び出しを拒否する。そのため、エージェントは勧められた回避を実行できない。
- 判断すること: 会社の org のリポジトリを、delivery-policy の `merge` と `land` の対象に含めるかを決定する。
  - 含める場合: `orgs.json` の org で owner と org の門を外し、書き込みの承認を gh wrapper（merge）と承認 hook（land の push）に委ねる。CLI の内部で GraphQL の読み取りに `GH_AUTH_SOURCE=org` を使うか、gh-auth の失敗理由を見て読み直す。
  - 含めない場合: org のリポジトリでは `ask` が `merge` と `direct` を選択肢から外す（または「取り込みは通らない」と添える）。あわせて、スキルの exit 31 の company-org の記述と CLI のコメントを削除する。
  - どちらの場合も、30 の理由には、org のリポジトリでは pr まで進められることと、記録をやり直す手順を示す。
- 対象: dotfiles

## dotfiles-feedback approve の確認が形だけになる

- 対象（Feedback-Id）: 20261125T084515Z-4f28ef1dc95c
- 現状: 宛先の規則がない org のリポジトリから `send` した件は承認待ち（`dotfiles-redirect-review`）になる。エージェントは利用者に、端末で `dotfiles-feedback approve <id>` を実行するよう頼むしかない。`approve`（`home/dot_claude/hooks/cli/dotfiles-feedback.ts`）は、題・対象・本文の全文を表示して `y` を求めるだけである。確かめるべき箇所（会社名、内部 URL、私的なパスなど）は示さない。利用者からは、端末を行き来する手間と全文を読む負担により、確認が形だけになっているという声がある。
- 判断すること: 次の 3 点を決定する。
  1. 承認を Claude Code の中の質問で済ませるか。`delivery-policy ask` と同様に、CLI が質問文を出力し、エージェントがそれを利用者に提示し、hook が回答を記録する。エージェントは回答を書けないため、承認を偽れない性質は保たれる。
  2. CLI が機械的に拾った確認候補（org や会社らしい名前、内部の URL、home 配下のパス、作業中の repo 名、宛先規則の no-sync に当たる語）を、本文中の位置とともに先に示すか。
  3. 送り先の route を持つ org で、2 の候補が 0 件なら承認を省くか。会社の情報の漏えい防止をどこまで機械の点検に任せるかの判断であり、持ち主が決める。
- 対象: dotfiles
