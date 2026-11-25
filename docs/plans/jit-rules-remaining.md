# 常時読み込む指示を減らす作業の残り（plan-3 と plan-4）

毎セッション読み込む指示（CLAUDE.md 2 本と rules 9 本）のうち、特定場面でのみ使うルールをスキルへ移行し、該当場面で読み込ませる作業の続きである。plan-1 で移行先のスキルと読み込み用 hook（skill-guide-gate と skill-guide-after）を作成した。仕組みと受け入れた限界は ADR-0061 に記載している。plan-2（rules から移行済みの記述を削除する作業）は完了した。残課題は `context-reduction-followups.md` に記載している。

設計文書（spec.md、plan-1.md、research.md）は作業用 worktree の `.tmp/sessions/5fa3f827/` に配置されている。この保存先は 7 日で GC されるため、それ以降に作業を再開する場合は ADR-0061 とこのファイルから構成し直す。

## plan-3: resume-incomplete-work とターン終端規則を外す

- `resume-incomplete-work` の hook 登録と、workflow.md のターン終端ルールの記述を同一 plan で同時に除外する。両者は宣言だけしてターンを閉じる同一の挙動に対する補正である
- ADR を作成し、ADR-0015 §6 を覆す。削除の根拠は NOISE である。調査範囲では hook 発火の 8 割前後が誤検出だった。調査対象の 30 日間に正規表現が改訂されたこと、および次ターンで動作したかは未確認であることも根拠の限界として ADR に明記する
- hook の本体とテストは、観察して判断するまで残す

## plan-4: 計測と記録

- メインと subagent の起動時トークンを計測する。典型作業 2 本（commit から PR までの小規模修正、Document Workflow の plan を 1 本作成する作業）で総入力とキャッシュ書き込みを計測する。スキルの description 合計の増加分も計測し、plan-1 変更前の計測値と比較する
- skill-guide-gate が出力した deny を、`~/.claude/state/skill-guide/` の `decisions.jsonl` とローテーション先から集計する。作業 1 本あたりでメインと subagent に分けて集計する。transcript の走査は log にない分にのみ使用する
- 上限 2 回とブロック対象操作の一覧を再決定する（完了条件に含める）
- ADR-0061 が実装と整合しているか確認する
- 文字列で検出可能な Never 項目を deny する hook を、残件としてこのディレクトリに記録する
- 決定内容と却下案を ADR または commit 本文へ移行し、このファイルを削除する

## 外部の裏付け

Anthropic の記事「Components of agent memory」（2026-11-06）でも、毎セッション読み込む層を小さく保つことが推奨されている。
記事は、読み込む指示が長いほど遵守されにくくなるという Claude Code の文書を引用し、細部は下位層へ移して上位にはリンクのみ残す方針を示している。
2026-11-07 時点で、`home/dot_claude/CLAUDE.md` と `home/dot_claude/rules/*.md` は合計 90,090 バイトだった（`wc -c` で計測）。
記事: <https://www.anthropic.com/research/components-of-agent-memory>

## このファイルを消す条件

plan-4 を完了し、記録を移行したら削除する。
