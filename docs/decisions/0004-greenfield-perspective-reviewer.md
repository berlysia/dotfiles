# ADR-0004: Greenfield perspective reviewer for incremental bias mitigation

## Status

accepted

## Context

Claude が Document Workflow で plan.md を作成する際、既存コード構造を不変の前提として「ここに何を追加するか」を書く incremental bias に陥る傾向が観察された。バイアスの機構は次のとおりである。

- **アンカリング**: 既存コードを Read した直後の plan は、既存構造を不変の前提とする
- **コスト過大評価**: 大きな変更は「リスク」として計上されやすい一方、変更しないことのコストは見えにくい（status quo bias）
- **完了の早さがインセンティブ化**: 差分が小さいほど作業ステップが少なく、承認も早い
- **レビュアー側の非対称性**: 「変更に根拠はあるか」を問うレビュアーはいるが、「現状維持の根拠はあるか」は誰も問わない

ADR-0001 / ADR-0003 で導入した plan-review-automation の常時必須レビュアーは 3 名（logic-validator / scope-justification-reviewer / decision-quality-reviewer）である。コンテンツベースで選定される追加レビュアー 8 種を含めても、観点の偏りを観察すると以下の構造になっていた。

- **logic-validator**: 中立（事実ベース）
- **scope-justification-reviewer**: 各変更にエビデンスがあるかを確認する（過剰の抑制）
- **decision-quality-reviewer**: dominant-axis の整合を確認する（軸ズレ抑制）
- **追加レビュアー群**（architecture / security / performance 等）: 各専門領域でリスクを指摘する（過剰の抑制）

7 名すべてが「過剰さ・軸ズレ・無根拠を警戒する」方向であり、**「現計画が小さすぎないか」を能動的に問うレビュアーが存在しない**。`scope-justification-reviewer` の "Near-term Necessity Advocacy" 節は近い観点を持つが、評価対象は計画に含まれている変更に限られ、計画から漏れている改善は守備範囲外である。

`intent-alignment-triage` は事後に「オーダーを歪めて縮小する指摘」を弾く damage control であり、計画段階で野心の高さを保証するメカニズムではない。

## Decision

**上流対策と下流ガードの二重化**を採用する。

1. **上流**: plan.md に `## Alternative Approaches (Greenfield View)` セクションを必須化する。`workflow.md` に三条件チェックリスト (a)(b)(c) を明記し、形式的な記述を抑制する
2. **下流**: 常時必須レビュアーの 4 番目として `greenfield-perspective-reviewer` を追加する。守備範囲は「plan に書かれていない改善の発掘」とし、既存の `scope-justification-reviewer`（plan に書かれている変更の根拠）と補完関係を作る
3. **適用範囲**: 全 Document Workflow で必須とする。バグ修正など本来差分最小が妥当なケースでも「白紙案 = 現計画」を経由させ、思考を強制する

reviewer は md 単独完結型とし、最小権限（Read, Glob, Grep）で動かす。plan の Goal と外部制約のみから白紙案を独立に組み立て、現計画と比較して ambition gap / anchor fixation / symptomatic patch / formalism failure を検出する。

## 却下した代替案

- **上流対策のみ**（plan.md の白紙案セクション必須化のみ）: Claude が形式的に記述して済ませる失敗に陥る
- **下流ガードのみ**（積極寄りの常時レビュアー追加のみ）: plan 全体の書き直しコストが大きく、承認サイクルが伸びる
- **手動起動スキル `/greenfield-rethink`**: Claude の呼び忘れがバイアスの逃げ道になる
- **設計判断を伴う変更のみに限定**: 「設計判断を伴うか」の自己判定そのものがバイアスの逃げ道になる
- **`scope-justification-reviewer` の責務拡張**: 控えめ寄りと積極寄りは方向性が逆で同居が難しい。別エージェントの方が責務分離が明確である
- **常時必須レビュアー数の上限ポリシー明文化**（performance-oracle が指摘）: 今回のスコープを超えた将来制約の議論である。観測データなしに上限を決定するのは時期尚早である

## Consequences

- 並列サブエージェントのトークンコストが約 33% 増加する（3→4 名）。手戻り削減効果による相殺は未測定であり、初期数週間は純増として扱う。並列実行のため wallclock latency への影響はほぼない
- `scope-justification-reviewer`（控えめ寄りに見える）と `greenfield-perspective-reviewer`（積極寄り）の指摘が衝突するパターンが新たに発生する。`intent-alignment-triage` の三分類（aligned / neutral / divergent）で調停する
- 常時必須リストが `workflow.md`、`external-review.md`、`plan-review-automation.ts` の 3 箇所に分散している事実が顕在化した。次回追加時に drift する懸念があり、Single Source of Truth 化は別 ADR で扱う候補とした → **ADR-0005 で解消**（hook 内 `ALWAYS_ON_REVIEWERS` 定数を SSoT とし、doc は手書き + マーカー、テストで drift を検知する）
- 「差分最小バイアスの抑制」が達成されたかは、機能の存在確認だけでは判定できない。デプロイ後の plan で白紙案が差分最小案の機械的な写しになっていないか、reviewer の指摘率が想定レンジ（1〜3 割が指摘）に収まるかを観察して再検討する。観測項目は持ち越した課題の一覧（greenfield-reviewer-observation）に記載している

## References

- ADR-0001（Document Workflow）、ADR-0003（Document Workflow Guard enforce）
