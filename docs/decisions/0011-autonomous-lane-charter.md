# ADR-0011: 起動軸（pull/push）の明文化と自律レーン憲章

## Status

accepted (2026-06-10)

## Context

Task Intake Routing テーブル（`home/dot_claude/rules/workflow.md`）は ceremony 軸（手続きの重さ）の 1 軸のみで構成されており、起動者は常に人間 pull を暗黙の前提としていた。一方、自律 CI レーン（`.github/workflows/auto-fix-dependencies.yml` = 依存 bot PR の CI 失敗を無人修正する workflow）はすでに稼働しているが、routing テーブルの外に孤立しており、「どこまで自律してよいか」の判断基準が成文化されていなかった。新しい自律タスクを追加するたびに、安全境界を一から判断する状態になっていた。

発端は「大方針は DW で直接指揮、どうでもいいものはガンガン自律的に、とかできないもんかな」というオーダーであり、起動軸（initiation: 人 pull / system push）の分離要求である。セッション内でユーザーが「自律レーンの住所 = CI/cron（出力=PR、無人実行・有人 review 強制）」「まず DW で設計」と確定した。

設計の急所は誤分類リスクの非対称性にある。false-autonomous（設計判断を trivial 扱いして無人実行する誤り）は高コストであり、CI レーンには `document-workflow-guard` のバックストップがない（guard はローカルファイルシステムを基準としており CI を管轄しない）。一方、false-gated（trivial な作業を DW 扱いする誤り）は摩擦が増えるだけで低コストである。

## Decision

「誰が仕事を選ぶか（pull/push）」と「どれだけ手続きを踏むか（ceremony）」は論理的に独立した次元（起動の主体 vs 実行の重さ）であり、この直交性が 2 軸分離の起点である。ゼロから設計する場合、オーダーを満たすために 2 軸を分離し、危険な象限（push × 設計判断）を明示的に空にする構造へ自然に到達する。実行機構は白紙から作らず、既存 workflow の防御層（provenance / hygiene / supply-chain / concurrency）を charter の reference 実例として継承する。ただし、継承する防御層が prompt injection を防がない点を charter に正確に記録したうえで継承する。

1. **起動軸を routing テーブルに明文化する（K1）**: `home/dot_claude/rules/workflow.md` の Task Intake Routing に「起動軸（initiation: pull / push）」小節と二軸図を**純粋追加**する。既存の ceremony 行は変更しない。guard コードも変更しない（CI はもともと管轄外であり、ローカル pull 側の挙動は不変である）。
2. **自律実行はタスク型ホワイトリスト方式とする（K2）**: charter C1 として定める。誤分類リスクの非対称性に基づき、事前宣言したタスク型のみを実行対象とする。これは「型ホワイトリストのみが論理的に安全」という必然ではなく、現時点で最も安全と判断した**設計選択**である。汎用的な triviality 判定器は禁止する。既存実例は `auto-fix-dependencies.yml` の bot author allowlist である。
3. **charter を独立ルールファイルとして作成し registry に登録する（K3）**: `home/dot_claude/rules/autonomous-lane.md` を新規作成し、`home/dot_claude/CLAUDE.md` の「Rules (auto-loaded by path match)」一覧にエントリを追加する。登録しないと auto-load されず silent gap になる。
4. **C2/C3 の honor-system 限界を明記し、mechanical gate 化を Phase 2 hardening とする（K4）**: C2「無人 merge 禁止」および C3「設計面非接触」は現状 CI プロンプト内の指示に過ぎず、機構的な強制ではない（`permissions:` と `--allowed-tools` の範囲で `gh pr merge` は技術的に実行可能である）。Phase 2 hardening では、branch protection による merge 阻止（自律 identity が自身の PR を approve できない構成による self-approve 抜け穴の封鎖）と、`git diff --name-only` を設計面パスおよび状態ファイルパスの blocklist と突合する CI step を導入する。
5. **Phase 1 メンバーは既存 1 型に限定し、Phase 2 移行トリガーを明記する（K5）**: Phase 1 の charter メンバーは依存 bot PR の CI 修正型のみとする。移行トリガーは、format 自動修正や knip dead-code 削除などの新規自律型候補が実際に発生した時点とする。
6. **右上象限（push × 設計判断）は永久空白とする**: 設計判断（ADR / API / データモデル / routing テーブル自身の変更）を push に乗せることを禁止する。これが cognitive surrender 耐性の構造的根拠である。

## Consequences

**正**:

- 自律レーンに型を追加するか否かの判断を、charter の不変条件（C1/C2/C3 + named invariant）によって機械的に下せる。
- `auto-fix-dependencies.yml` が charter 配下の明示的なメンバーになり、routing テーブル外での孤立が解消する。
- 後続フェーズ（型拡張・能動 discovery 心臓）の安全評価枠組みが先行整備される（charter なしでは C1 適合評価や injection 面評価を開始できない）。

**負・限界**:

- Phase 1 は新規の自律挙動を一切増やさない（accepted trade-off。「実際に手が空く」体験は Phase 2 以降となる）。
- C2/C3 は honor-system のプロンプト制御に依存する（Phase 1 の accepted limitation であり、Phase 2 で mechanical gate 化する）。
- charter と既存実装が drift するリスクがある。緩和策として、charter の参照は行番号ではなく stable identifier（`pr-info` step / `allowed_bots` キー / `persist-credentials: false` / `concurrency` キー）で行う。

**Named invariant（将来の型拡張の義務として記録）**: author allowlist は「誰が PR を開いたか」しか証明せず、agent が処理するコンテンツの安全性は保証しない（allowlist ≠ injection 防御）。Renovate/Dependabot PR の content も上流供給チェーン経由で部分的に攻撃者の影響下にあり、型の狭さは injection 面を縮小するものの content-safe を意味しない。新しい型が untrusted content を agent に読ませる場合は、injection・exfiltration・supply-chain を CI-side の非プロンプト gate で別途閉じる必要がある。

## 却下した代替案

- **差分最小案**: `auto-fix-dependencies.yml` を放置し、新しい自律タスクが必要になった都度 workflow を 1 本作成する。routing テーブルは変更しない。この案では危険象限（push × 設計判断）を構造的に排除できず、自律タスクが増えるほど「これは自律してよいか」の暗黙判断のばらつきが累積する。

## References

- charter 本体: `home/dot_claude/rules/autonomous-lane.md`（配置先 `~/.claude/rules/autonomous-lane.md`）
- 先例: ADR-0006（二層モード）、ADR-0009（mechanical-lane、routing 軸追加の類似事例）
