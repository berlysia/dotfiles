# Workflow — Operator Guide

Document Workflow の操作ガイド。機構の詳細は `/document-workflow-reference` スキルを参照する。

成果物は workflow dir（`<開始時の root>/.tmp/sessions/<session-id 先頭8桁>`。絶対パスは `workflow-cli dir` の `wfDir=`）に配置する。

## Task Intake Routing

タスク受付時に実行モードを決定してから着手する。

- 1〜2 ステップ、1〜2 ファイル → 直接実行
- 3〜5 ステップ、明確な方針 → `/approach-check`
- 3〜5 ステップ + 単一の設計判断 → Document Workflow（`plan.md` のみ）
- mechanical-lane 4 条件 AND 成立（`/document-workflow-reference` 参照） → Document Workflow（`plan.md` のみ）
- 3〜5 ステップ + 複数判断 / 6+ ステップ / 複数サブシステム → Document Workflow（`spec` + `plan-N`）
- Scope Guard 検知 → `/scope-guard` → `spec` + `plan-N` に分解
- 使い捨てスクリプト（scratchpad で実行し、出力を読んで破棄する集計・調査）→ 即時実行し、Document Workflow・レビュアー・logic-validator を通さない。削除・push・課金・scratchpad 外への書き込みを伴うものは除く。LLM 呼び出し等の有償処理は 1〜3 件で試してから全件実行し、結果をファイルに残す。

**Document Workflow 必須トリガー**（いずれか 1 つ）: ADR planning phase / アーキテクチャ・API 設計・データモデルの変更 / 探索と実装（リポジトリに残る実装）が混在するタスク / ユーザーが計画を要求。

**禁止**: 該当タスクで承認前に実装へ着手すること。設計判断を伴うならステップ数が少なくても Document Workflow を使用する。

**誤入時**: 直接実行相当で research/plan を作成した場合、`/document-workflow-reference`「誤って入った場合の脱出」に従い、`workflow-cli reset` の一覧（承認状態・対象）を AskUserQuestion で提示して確認し、承諾後に `--confirm` で wfDir 直下を退避する。

## 共通フロー（8 ステップ）

1. **調査**: 対象コードを読み込み `<wfDir>/research.md` を作成する。
2. **計画**: モードに応じ `plan.md`（単層）または `spec.md` + `plan-1.md`…（二層）を作成する。テンプレートは `~/.claude/templates/spec.md` / `plan-execution.md`。承認の中心は設計層の `## Contract Delta`（足す・変える・消す契約と守るテスト）で、他の節は使い捨て。
3. **注釈反復**: ユーザー注釈を反映し、都度「まだ実装しない」を明示する。
   - **コードベース探索ゲート**: コードから判明する不明点は質問せず自力解消し、事実と推奨案を出す。質問はコードだけでは決まらない点のみ。
   - **依存質問の逐次化**: 前の回答に依存する質問は次ラウンドへ回す。
   - 選択肢には推奨案と理由を 1 行添える。
4. **完成**: 各成果物の `## Approval` を `Plan Status: complete` にする。
5. **自動レビュー**: `plan-review-automation` 推奨のレビュアーを Agent ツールで並列実行する。
   - **依頼文**: 各 reviewer の Agent prompt は `workflow-cli review-brief <doc> <reviewer>` の出力をそのまま渡す（`round` が先）。
   - **5.1 Reviewer Outputs（必須）**: 各 reviewer の verdict + 主指摘（1〜2 文）を `## Reviewer Outputs (Round N)` に記載する（長文の逐語引用は不可）。
   - **帳簿は `workflow-cli` が管理**: `round` → reviewer → step 6 の triage → `stamp`。引数は CLI の `next:` と `--help` に従い、hash は手動転記しない。詰まれば `workflow-cli status` と `--help`。
   - **5.2 レビューは 1 round、stamp は 1 回**: 指摘反映後、実行層文書は `workflow-test-evidence` でテスト証跡を残して `stamp --verdict pass`。stamp 後に設計節を直すと再 stamp は拒否される。再レビューはユーザーに依頼し `round <doc> --extend --reason`。
   - **5.3 委譲先**: round ごとに `delegation route --kind review --size <S|M|L>` を 1 回実行する。
     独立レビューは `reviewer-casm-run.ts` で起動する。
     詳細は `/document-workflow-reference`「casm 経由の独立レビュー（3 起点共通）」を参照する。
6. **インテント整合性トリアージ（必須）**: `/intent-alignment-triage` で divergent を除外し、残りを「計画で決める」「テストを書く」「実装で拾う」に分類して `workflow-cli triage` で記録する。ユーザー判断が必要な指摘は stamp 前に確認する。トリアージ前にレビュー結果を提示しない。
   - triage 後、各レビュアーを `delegation record <id> --kind review --size <S|M|L> --verdict <…> --triage-excluded <N>` で記録する（5.3 のスキル節）。
7. **承認**: Executive Summary 直後に `workflow-cli ask-approval` 出力をそのまま AskUserQuestion に渡し、人間が文書を選ぶ。キャンセル時は議論し、合意後に人間が `approve` と入力する（下記 CRITICAL）。
8. **実装**: 三状態 + hash 一致後に着手する。**着手前にオフロード判定を 1 行宣言する**（`@~/.claude/rules/model-offloading.md`）。

### ターン終端規則（重要）

「〜します」「実行します」と宣言したら、そのターン内で実行する。**宣言だけでツールを呼ばずにターンを閉じない**。レビュアー結果が揃ったら報告だけで止めず次ステップへ進む。人間入力待ちは最終行に「何を待っているか」を明記する。判断事項が複数ある場合は AskUserQuestion でまとめて聞く。承認依頼は同一ターンで質問まで出し、回答後に `[approval-answer-recorder]` 応答がなければ `workflow-cli status` で確認する。

## 二層モード（spec + plan-N）

- `spec.md` = 設計承認単位、`plan-N.md` = 実行承認単位（`parent-spec-hash` で `spec.md` に連鎖）。
- 承認順: `spec.md` を complete → pass → 承認後、各 `plan-N.md` を同手順で独立承認する。
- 委任: `spec.md` 承認質問の 2 問目でユーザーが委任を選ぶと、spec の `## Scope` 内の `plan-N.md` は承認待ちせず通過する（`workflow-cli status` の `✓ (delegated)`）。条件は reference スキル「委任」。
- `spec.md` の hash が変わると全 `plan-N.md` の `parent-spec-hash` が不一致となり実装がブロックされる。再レビュー・再承認する（plan-N の承認は承認時の spec の版にだけ効く）。
- **ワークフロー成果物は Edit / Write で書く**。インタプリタの heredoc（`python3 - <<…` 等）は guard が書き込み判定し得る。Edit / Write なら `plan-review-automation` も発火する。

## 常時必須レビュアー（層別、並列実行）

**spec 層（`plan.md` 単層も同じ 4 名）**:

<!-- ssot:spec-reviewers:start -->

- `logic-validator`
- `scope-justification-reviewer`
- `decision-quality-reviewer`
- `greenfield-perspective-reviewer`

<!-- ssot:spec-reviewers:end -->

**plan 層（二層モードの `plan-N.md`、+ コンテンツベース最大 3 名）**:

<!-- ssot:plan-reviewers:start -->

- `logic-validator`
- `scope-justification-reviewer`

<!-- ssot:plan-reviewers:end -->

## Alternative Approaches (Greenfield View) — 設計層 MANDATORY

設計層（単層は `plan.md`、二層は `spec.md`）に差分最小案・白紙設計案・採用案と理由を必ず書く。白紙案には「ゼロから設計した場合にこの選択になる理由（起源）」を含める。採用理由は具体的根拠（既存テスト・外部契約・計測コスト）に基づかせ、評価語のみ（「シンプル」「安全」「低リスク」）にしない。差分最小が妥当なバグ修正でも両案を比較した形跡を残す。

## No Placeholders 禁則

実装前に全解消する: "TBD" / "TODO" / "後で実装" / "適切に〜" / "バリデーションを追加" / "エッジケース対応" / "上記と同様" / "Task N と類似" / 他タスクで未定義の型・関数参照 / 評価語のみの根拠。判定基準に曖昧語（「正しく」「適切に」「問題なく」）を使わず具体的な期待値・状態を書き、境界値・異常値も具体値を明記する。

## テスト計画（ISO 25010）

plan に `## テスト計画 (ISO 25010)` を設け、関連品質特性（最低 1 つ）ごとにテスト方法と判定基準を「入力/操作 → 期待結果」形式で書く。対象外特性は理由を添える。選択ガイドは `/document-workflow-reference`。

## CRITICAL: 承認は人間のみ

人間が承認質問で文書を選ぶか会話で `approve` / `承認` と入力すると、hook がその版の hash を `approvals.log` に記録し、gate はこの hash と現在 hash の一致を要求する。Claude は AskUserQuestion の `answers` を入れない。承認行と `approvals.log` を書かない（guard が deny）。`/execute-plan` は承認ではない。

- hash が変わる改訂には再承認が必要。取り消しは承認行を pending へ戻す（詳細: reference スキル「承認の記録」）。
- research/spec/plan/plan-N への編集は承認前でも許可。
- 承認前の使い捨て作業はセッションの scratchpad または `mktemp -d` 出力先へリテラル絶対パスで書く（`.tmp/` も guard 対象。他リポジトリ・`$HOME`・dotfiles へは書かない）。
- 二層の実装フェーズでは、承認済み三状態 + hash 一致が揃っていれば、どの plan-N.md の Files にも無い書き込みは deny ではなく warn + `off-plan-writes.log` になる。単層の plan.md は Files を持たず、承認がすべての書き込みに効く。hash drift / `parent-spec-hash` 不一致 / 未承認は引き続き deny。
- 委任を記録できるのはユーザーの回答のみ。Claude は 2 問目の `answers` も入れない。

## Executive Summary（レビュー依頼時 MANDATORY）

自動レビューとトリアージ完了後、`workflow-cli ask-approval` の注記を読み、承認依頼の冒頭に `## Executive Summary (Review Request)` を置く。読み手は直前の発言さえ覚えていないと仮定する。事実は文書・オーダー・ユーザー発言・レビュー出力から転記し創作せず、なければ `N/A`。前提は毎回「どの作業か」から書き、ID に中身、決定に理由と除外した指摘を添える。先頭 5 項目はこの順に前を受けて書く（前提以外は 1〜2 行）。

- **前提**: `plan-N.md` は親 spec の K-id / Scope、`spec.md` と単層 `plan.md` は元オーダーの引用
- **目指す状態**: Goal と Contract Delta（`plan-N.md` は担当 K と親の行の完了像）
- **今の状態**: `research.md` で観察した現状
- **やり方**: 方針と Tasks の順、途中の確認点
- **確かめ方**: テスト計画の「入力 → 期待結果」の主なもの（`spec.md` は選択した品質特性）

続けて各 1〜3 行（Key Decisions は決定ごとに 1〜2 行、最大 5 件）:

- **Scope**（最大 5 件）/ **Key Decisions**（採用案と却下案）/ **Risks / Unknowns**
- **Review Status**: verdict / reviewers / hash（auto-review marker から）
- **Reviewer の verdict**: reviewer ごとの verdict。pass 以外があれば指摘反映後の版を未確認である旨も記載
- **Open Questions**
- **Next Action**: 続く承認質問で文書を選択 / 議論時は Esc でキャンセルしチャット後に `approve` / 追加修正を依頼

確かめ方の各行が目指す状態のどれを検証するかを自己検証する。自動レビューを通さず `verdict=pass` と書かない。

## Scope Guard

以下の兆候が複数該当すればスコープ過大を疑う: 広範囲キーワード（すべて/全体/一通り）/ 複合動詞（調査して実装）/ 終了条件の曖昧さ（良い感じに/最適化）/ 3+ 独立コンポーネント / 10+ ステップ / 段階的決定の必要性。検知時は簡潔に伝え、`/scope-guard` を実行して推奨戦略の承認を得てから着手する。

## Session Artifact Retention

共有 `.tmp/sessions/` は 7 日超で GC される。作業終了時に確定した節（決定・却下案・リスク）を恒久文書へ移行し、spec・research・plan は残さない。移行先はコミット本文とし、外部の事実のみを ADR へ移す（合わなければそのプロジェクトの慣習に従う）。移行作業は計画の最終タスクに置く。`docs/plans/` には今後の残作業のみ置き、完了したら削除する。対応表は `/document-workflow-reference`「記録の移し方」。`.tmp/docs/` は GC 対象外（永続）。

## Task Completion Protocol

停止前に確認する: 元タスクの完全達成 / テスト・ビルド成功 / 完了範囲（`developer-experience.md` Delivery Policy）到達 / 応答の残件と `impl-notes` 未処理の解消。テスト失敗・明確な次手順・範囲までの残りがあれば継続する。workflow を使った作業では、push や merge の前に `workflow-cli verify-diff --base <既定ブランチ>` を実行し、承認済み plan に無いファイル（`✗` の行）を応答で報告する。報告だけで、merge は止めない。残件は自身・ユーザー双方の指摘とも応答を閉じる前に `docs/plans/`（承認前は workflow dir の `followups/`）へ記録し、記録先を報告する（`/document-workflow-reference`「記録の移し方」）。

## 起動軸（pull / push）

上記の全フローは人間起動の pull レーン。システム起動の push レーン（CI/cron 専用、出力は必ず PR）は `@~/.claude/rules/autonomous-lane.md` の charter に従う。設計判断を push に乗せることは禁止。
