---
paths:
  - ".github/workflows/**"
---

# Autonomous Lane Charter（自律 push レーン憲章）

## 位置づけ

起動軸（`@~/.claude/rules/workflow.md` の「起動軸（pull / push）」節）における **push レーンの安全境界**を定義する。push レーンの実行環境は **CI/cron のみ**とし、ローカル対話セッション内の自律実行は恒久的に提供しない（`document-workflow-guard` の盲点増幅を避けるため）。出力は必ず PR とし、無人実行であっても有人または auto-merge のゲートを課す。ここでいう自律実行とはシステムが起動する実行を指す。人間が起動した Document Workflow 内で、spec 承認時に `plan-N` の承認を委任する仕組み（`@~/.claude/rules/workflow.md` の「二層モード」節）は pull レーンの承認粒度の問題であり、これには該当しない。

## Charter 不変条件（全 AND）

- **C1 型ホワイトリスト**: 実行対象は事前宣言したタスク**型**のみとする。実行時に「これは trivial だから自律実行してよい」と判断する汎用 triviality 判定器は禁止する。誤分類リスクが非対称（false-autonomous = 設計判断の無人実行による高コスト、false-gated = わずかな摩擦のみ）であり、CI レーンには `document-workflow-guard` の安全網がないためである。
- **C2 可逆性**: 出力は必ず PR への push とし、force-push および無人マージは禁止する。人間または auto-merge を最終ゲートとする。
- **C3 設計面非接触**: 以下のいずれかに触れる兆候を検出した場合は実行を中断し、PR コメントまたは Issue 化でエスカレーションして人間の pull レーンへ戻す：
  - `docs/decisions/` 配下の変更
  - 公開 API シグネチャの変更
  - データモデル型の変更
  - `rules/workflow.md` 自身（routing 表を含む）の変更

  判定不能な場合は fail-safe で「実行しない側」に倒す。

## Phase 1 の限界（停止前の accepted limitation）

停止前の Phase 1 では、C2 と C3 は **CI プロンプト内の指示（honor-system prompt control）** に依存しており、機構による強制ではなかった。

停止前の `.github/workflows/auto-fix-dependencies.yml` は `permissions:` に `contents: write` と `pull-requests: write` を設定しており、`claude_args` の `--allowed-tools` でも `Bash(gh *)` 等を許可していたため、`gh pr merge` を技術的に実行可能だった。

設計面への接触検知もエージェントの自己判定に依存していた。これは停止前の Phase 1 における accepted limitation であり、再開時は下記の Phase 2 hardening を前提条件とする。

## 防御層（charter メンバー再開時に備える層）

停止した `.github/workflows/auto-fix-dependencies.yml` の実装を過去のリファレンスとして記録する。再開時には各層を備えること。参照は stable identifier（step 名 / YAML キー名）で行う：

| 防御層             | 停止前の workflow の対応                                                                                   | 防ぐ対象                                     | 防がない対象                                                              |
| ------------------ | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------- |
| author provenance  | `pr-info` step の `isBot` 判定 + `sameRepo && !isFork` 除外、`allowed_bots` キー                           | 信頼できない第三者 / fork が起動者になること | **PR の diff / lockfile / README 内容経由の prompt injection は防がない** |
| credential hygiene | `persist-credentials: false` + 停止前に使用した `environment: claude-autofix`（environment-scoped secret） | checkout への credential 混入、secret 越境   | エージェントがツール経由で secret を能動的に持ち出すこと（exfiltration）  |
| supply-chain       | action の `@<SHA>` pin（改変禁止）                                                                         | action 供給チェーン汚染                      | 依存インストール時の postinstall スクリプト実行                           |
| concurrency        | `concurrency` キー（`head_sha` 単位）                                                                      | 重複実行                                     | —                                                                         |

## Named invariant: allowlist は injection を防がない（最重要）

防御層表の「防がない対象」列が示すとおり、author allowlist は「**誰が PR を開いたか**」しか証明せず、エージェントが処理する**コンテンツの安全性は保証しない**。auto-fix 型（bot PR の CI 修正）で injection 面が実質的に閉じているのは**型の狭さ**によるものであり、allowlist の効果ではない。

- 停止前の Phase 1 で使用した型でも、コンテンツを完全には信頼できなかった。Renovate/Dependabot PR の lockfile・changelog・README は上流パッケージ経由で攻撃者の影響を受け得るため、CI 失敗調査でそれらを読む経路が存在した。型の狭さは injection 面を縮小するが、content-safe を意味しない。
- **型拡張時の義務**: 新しい型が untrusted content をエージェントに読ませる場合、injection・exfiltration・supply-chain リスクを **CI 側の非プロンプトゲート**（プロンプト指示に頼らない機構）で別途閉じること。

## Charter メンバー（Phase 1）

現在の charter メンバーは 0 件（停止中）である。停止前の Phase 1 で定義した型を記録として残す。

| 状態                                     | Phase 1 で定義した型   |
| ---------------------------------------- | ---------------------- |
| 現在の charter メンバーは 0 件（停止中） | —                      |
| 停止前の記録                             | 依存 bot PR の CI 修正 |

Phase 1 で定義した型は「依存 bot PR の CI 修正」の 1 件のみだった。現在は停止中で稼働している自律型は存在しない。新規自律型の追加および能動的な discovery 機構（cron triage）は Phase 2 以降とする。

停止前の `.github/workflows/auto-fix-dependencies.yml` がこの型を実装していた。`workflow_run`（CI Status Check failure）に反応し、bot author（`allowed_bots`）の PR のみを対象に修正を commit/push し、マージは auto-merge へ委譲していた。

復元は停止コミットの `git revert` で行う。再開前に `docs/plans/ci-cost-followups.md` の項目 2 を解消すること。停止したのは、2026-11-11〜12 に success で終わった 18 件の run がすべて対象の PR を特定できずに終わる空振りで、Actions の分数だけを使っていたからである。修正して使い続ける案もあったが、ユーザーは停止を選んだ。

**Phase 2 移行トリガー**: format 自動修正や fallow によるデッドコード削除などの新規自律型候補が実際に発生した時点。型ごとに C1/C2/C3 適合性と injection 面評価（上記 named invariant）を実施したうえで個別追加する。

## Phase 2 hardening（記録のみ。再開時にも必要）

- **C2 の mechanical gate 化**: branch protection / required review によってマージを阻止する。**design constraint**: 自律 identity は自身の PR の required review を満たせない構成（別 identity または人間のみ承認可能）とする。停止前の workflow の `pull-requests: write` + `Bash(gh *)` では `gh pr review --approve` が実行可能だったため、この制約がなければ self-approve で回避されてしまう。
- **C3 の mechanical gate 化**: `git diff --name-only` を設計面パス blocklist と照合し、push 前に失敗させる CI step を設ける。blocklist には `docs/decisions/`・公開 API シグネチャ該当パスと同列で、**永続データ・状態ファイルのパス**（`lessons-learned.md` / `off-plan-writes.log` / `plan-review.cache.json` 等）を明示列挙する。C3 の汎称「データモデル型の変更」だけではこれらへの破壊的変更を捕捉しきれないためである。

## エスカレーション経路

C3 トリガー検出時は、実行を中断し、当該 PR にコメントまたは Issue を作成して検出内容を記録したうえで、人間の pull レーン（`@~/.claude/rules/workflow.md` の routing 表）へ戻す。自律レーン内での続行判断は行わない。
