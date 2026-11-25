# reviewer の Codex 経路の対象を読み取れる文面にする

`document-workflow-reference` の「帳簿に載る reviewer」という表現からは、どの reviewer が Codex で動作するかを読み取れない。解消したらこのファイルを削除する。

## 状態

提案・未着手。出どころ: dotfiles-feedback 20261030T141830Z-06b757aa53e6。

## 分かっていること

- `.skills/document-workflow-reference/SKILL.md` の 2 か所に「帳簿に載る reviewer」という記述があるが、この語の定義は同じスキル内にない。
- `home/dot_claude/agents/` のうち `executor: codex` を持つ定義は 10 個である（2026-10-30 時点のカウント）。
- あるセッションで、route の推奨が codex のときに、内容によって選ばれた追加の reviewer 3 名を対象外かもしれないと解釈し、sonnet で起動した。3 名の定義には `executor: codex` が記載されていた。定義を読まなかったのはメインループの誤りである。
- この読み違いが起きると、追加 reviewer が route の推奨から外れて動作し、枠の配分と記録の比較がずれる。

## 再開するときの手順

1. 対象の記述を「定義に `executor: codex` がある reviewer。必須か追加かを問わない。なければ executor なしで起動する」へ書き換える。
2. `plan-review-automation` の推奨文に、reviewer ごとの Codex 経路の可否を出力するか決定する。定義を検索して判定できると推測しているが、未確認である。

`docs/decisions/0057-route-lookahead-and-surplus.md` にも同じ語があるが、ADR は経緯の記録であるため書き換えない。
