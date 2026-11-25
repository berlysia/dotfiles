# ADR-0055: insight-digest を廃止し、学びの取り出しを agent-learnings に一本化する

## Status

accepted (2026-10-29)

## Context

セッション記録から学びを抽出する仕組みが 2 つ存在していた。

insight-digest は、セッションの ★ Insight 段落を毎日 04:00 に蒸留し、規約へ昇格させる候補の一覧を作成していた。agent-learnings（ADR-0032）は、セッション終了時に学びを抽出し、次のセッション開始時と場面ごとに注入している。

両者は同じ学びを別々に抽出していた。insight-digest の蒸留は LLM 入力を 670 件で打ち切っていたため、未処理の insight が 1,230 件蓄積していた。どの insight が打ち切られるかは記録の古さと無関係に決まり、処理済みかを確認する手段もなかった。

ユーザーは insight-digest を agent-learnings へ合流させると決定した。そのうえで、撤去前に未処理の insight をすべて処理する方針とした。

## Decision

insight-digest を廃止する。学びの抽出は agent-learnings のみが行う。規約への昇格検討は、learnings スキルの「昇格の検討（review）」手順で行う。

撤去前に、`insights.jsonl` の全件を棚卸しした。

- 対象は 2026-10-28 に固定した 1,230 件と、その後に増えた 41 件である。
- 振り分けは Codex が行い、すべての insight がちょうど 1 つの行に属することを機械的に検証した。
- 1,230 件は 97 行に集約された。ユーザーが採否を決定し、採用 69 行、一部採用 12 行、破棄 16 行となった。
- 後から増えた 41 件は 22 行に属し、採用 18 行、一部採用 2 行、破棄 2 行となった。
- 採用した行は、ルール・CLAUDE.md・スキル・学びに反映した。

撤去に合わせて、次の事項を決定した。

- redact パターンを読む関数を `redact-secrets.ts` に移行した。パターンのファイル名 `~/.claude/insight-distill-redact.txt` は変更しない。端末ごとに追加したパターンを引き継ぐためである。
- 定期実行の登録は、chezmoi が一度だけ実行するスクリプトで解除する。登録がないと確認できた場合のみ成功終了するため、失敗すれば次の apply で再試行される。
- 配置先に残るファイルは `.chezmoiremove` に記載した。
- ADR-0025 が配置される文書の例外として挙げていた insight-digest は、スキルごと削除された。ADR-0025 の本文は書き換えない。

## 却下した代替案

- **insight-digest を残し、蒸留の打ち切りのみを修正する**: 学びを抽出する仕組みが 2 つのまま残る。同じ学びが両方から出力され、LLM 呼び出しと排他の仕組みも二重に維持することになる。残す理由は昇格の出口のみであり、その出口は agent-learnings の store の上に構築できる。
- **agent-learnings の CLI に review サブコマンドを追加する**: store は人も読める Markdown であり、メタ行には `seen`・`repos`・`updated` がある。昇格検討はスキルの手順で store を読むことから始められ、採用後は既存の `remove` を呼べば足りる。
- **蒸留をもう一度回して未処理分を処理する**: 蒸留の出力は入力の一部を根拠として引用するだけで、どの insight がどのまとまりに属するかを返さないため、全件処理したことを確認できない。

## Consequences

- 学びを抽出する仕組みが 1 つに統合され、撤去した TypeScript は 2 本（約 1,370 行）、テストは 4 本となった。
- 昇格検討は自動では実行されない。人が learnings スキルの review を呼んだときに実施する。
- 棚卸しの過程で、agent-learnings の store の性質が判明した。1 ファイル 40 件の上限を超えると、警告を出さずに古い学びが押し出される。これはセッション終了時の自動追加でも発生する。見直しは `docs/plans/learnings-cap-eviction.md` と `docs/plans/agent-learnings-auto-extract-cap.md` に残した。
- 過去のセッションの説明は、`insights.jsonl` を削除した後は recall と transcript の grep で探す。注意点は `~/.claude/rules/developer-experience.md` に記載した。

## References

- ADR-0032（agent-learnings の store）
- ADR-0025（配置される文書の自己完結）
- `.skills/learnings/SKILL.md`（昇格の検討の手順）
