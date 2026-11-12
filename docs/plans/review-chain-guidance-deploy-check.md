# 修正の連鎖の案内が配置先に届いたかを確かめる

自己延長の案内、triage の見込みの記録、reframer の仮説の候補、spec のテンプレートの注意を変更した（ADR-0078 の「再評価の記録（2026-11-12）」）。skill と agent 定義は、本体の checkout の master を進めて、引数なしの `chezmoi apply` を実行するまで配置先に届かない。変更した時点では本体の checkout が別のブランチで作業中だったので、配置までは進めていない。

## やること

本体の checkout で master を進めて `chezmoi apply` を実行したあと、次の 4 つを確かめる。どれも 1 以上なら、このファイルを消す。

- `grep -c "before adding more" ~/.claude/hooks/lib/workflow-review-core.ts`
- `grep -c "見込み" ~/.claude/skills/intent-alignment-triage/SKILL.md`
- `grep -c "added in the previous round" ~/.claude/agents/review-reframer.md`
- `grep -c "列挙しきらない" ~/.claude/templates/spec.md`

agent 定義は新しいセッションから読み込まれる。reframer を次に起動するのは、レビューが Round 6 に達したときである。
