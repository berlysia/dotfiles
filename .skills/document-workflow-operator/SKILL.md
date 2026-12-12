---
name: document-workflow-operator
description: Document Workflow の成果物を調査・計画・レビュー・承認・実装するときに使う。短い直接作業には使わない。
---

# Workflow — Operator Guide

モデルが Document Workflow を実行するための操作ガイドである。機構の詳細は `/document-workflow-reference` スキルにあるため、判断に迷ったら参照する。

成果物の置き場は workflow dir（`<開始時の root>/.tmp/sessions/<session-id 先頭8桁>`。絶対パスは `workflow-cli dir` の `wfDir=`）である。

## harness ごとの入口

- **Claude Code**: root/session は `CLAUDE_PROJECT_DIR` / `CLAUDE_CODE_SESSION_ID` を使う。Agent、AskUserQuestion と各 hook を用いる。
- **Codex**: `CODEX_THREAD_ID` と実 session の rollout を照合し、開始時の root を解決する。Claude の環境変数を代入して偽装しない。最初に `workflow-cli dir` を実行し、明示した文書を再開するときは `workflow-cli sync <doc> --wf-dir <dir>` → `workflow-cli status --wf-dir <dir>` で確認する。`--wf-dir` は検証済みの workflow dir をリテラルで指定する。
- Codex のレビューは起動前に `workflow-cli review-request <doc> --reviewer <slug>` で登録し、返却された `task_name` を変えずに `collaboration.spawn_agent` へ渡す。差分の `followup_task` 前も `--target <既存 agent>` を付けて登録する。各登録は順次行い、完了後に `workflow-cli sync <doc>` で証跡を取り込む。詳細は reference スキルの「Codex の native reviewer」に従う。台帳や pass marker を手動で補わない。
- **Antigravity**: `ANTIGRAVITY_CONVERSATION_ID` から `.tmp/sessions/<8桁>` を自動解決し、`PreInvocation`（`agy-approval-recorder.ts`）と `PreToolUse`（`agy-workflow-guard.ts`）の hook を備える起点である（識別子が無い環境や別ディレクトリ指定時は `--wf-dir <絶対パス>` を明示する）。計画外の変更前は `workflow-cli status <path>` で確認する。独立レビューは `reviewer-casm-run.ts` を使い、対象 `casm` の model と effort は明示指定して `sync <doc>`・`triage`・テスト証跡・`stamp` を順に実行する。正式承認は `workflow-cli ask-approval` 提示後にチャット（CLI・アプリ・`remote-control`）で `承認` / `approve <文書名>`（委任時は `委任` / `--delegate`）を返してもらうか、AI 環境・エージェント祖先・sandbox の外にある人間端末から `workflow-approve`（`via=terminal`）を実行して記録する（任意で同一 checkout の Claude Code / Codex へ引き継ぐこともできる）。

## Claude Code で承認した計画を別のツールから照会する

同じ作業ツリーの通常編集に限る。元の Claude Code で `workflow-cli handoff-reference plan-1.md src/app.ts` を実行する。本人が対象と版を確認し、出力の `handoff ` で始まる一行を引き継ぎ先に送る。モデルが代筆したり、承認台帳をコピーしたりしない。

- Codex は編集直前に `workflow-cli handoff-check src/app.ts` を実行する。終了 0 と `proceed: true` の両方を確認する。
- Antigravity は PreInvocation の `proceed: true` を確認する。編集直前に `workflow-cli handoff-recheck` の `sourceValid: true` を確認する。会話と入力の一致も必要である。引数と照合方法は reference の「承認済み計画の照会」を参照する。

両経路とも通常編集の停止はモデルの指示に依存する。確認不能なら編集を止め、既存の拒否に従う。元の環境で再確認できなければ、新しい workflow でレビューと承認を取り直す。

## 引き継いだ編集の観測

可逆な編集で事後確認が必要なときは、先に照会を済ませる。実行直前に `workflow-cli observe-start patch src/app.ts --base origin/HEAD --handoff claude` を実行する。これは Claude Code から Codex に引き継ぐ例である。対象は全件を列挙する。観測を開始できないときは編集を保留する。

操作が拒否された場合も、直後に `workflow-cli observe-end <id>` を一度実行する。終了 0 は報告の作成に成功したことだけを示す。事前の照会と既存の拒否を優先する。応答や差分を確認できないときは手動で差分を調べ、元の環境で再検証する。操作名や記録の読み方は reference の「編集試行の観測」を参照する。

## 共通フロー（8 ステップ）

1. **調査**: 対象コードを深く読み `<wfDir>/research.md` を書く。`docs/plans/` の残タスクに着手または条件確認をするときは、直近更新された並行セッションの有無も確認する。具体的には `.tmp/sessions/*/spec.md` と `plan*.md` を確認し、他セッションのスコープに取り込み済みであれば二重着手せず引き継ぎ先を報告する。
2. **計画**: モードに応じ `plan.md`（単層）または `spec.md` + `plan-1.md`…（二層）を書く。テンプレートは `~/.claude/templates/spec.md` / `plan-execution.md` を使う。
3. **注釈反復**: ユーザー注釈を反映し、都度「まだ実装しない」を明示する。
   - **コードベース探索ゲート**: コードを読めば分かる不明点は質問せず自力で解消し、事実と推奨を出す。聞くのはコードだけでは決められない点のみとする。
   - **依存質問の逐次化**: 前の回答に依存する質問は次ラウンドに回す。
   - 選択肢には推奨とその理由を 1 行で添える。
4. **完成**: 各成果物の `## Approval` を `Plan Status: complete` にする。
5. **自動レビュー**: Claude Code は `plan-review-automation` の推奨、Codex は `workflow-cli round` の reviewer 骨格と下記の層別集合を使い、harness に合うツールで独立レビューを実行する。
   - **5.1 Reviewer Outputs（必須）**: 各 reviewer の verdict + 主指摘 1-2 文を `## Reviewer Outputs (Round N)` に書く。長文の逐語引用はしない。
   - **帳簿は `workflow-cli` が書く**: `round` → Codex は reviewer ごとに `review-request` → reviewer → Codex は `sync` → step 6 の triage → `stamp` の順で進める。引数は CLI の `next:` と `--help` に従い、hash は手動で転記しない。詰まったら `workflow-cli status` と `workflow-cli --help` を確認する。
   - **5.2 レビューは 1 round、stamp は 1 回**: 指摘を反映し、実行層の文書は `workflow-test-evidence` でテストの証跡を残してから `stamp --verdict pass` を実行する。設計層の Contract Delta に足す・変えるの行があれば、`--none` は使えず、その契約を守るテストの失敗を記録する。stamp 後に設計の節を修正すると再 stamp は拒否される。再レビューが必要な場合はユーザーに依頼し、`round <doc> --extend --reason` を実行する。
   - **5.3 委譲先**: 各 round の起動前に `delegation route --kind review --size <S|M|L>` を 1 回引く。harness には `--harness <claude|codex>` を渡す。Antigravity 起点は比較基準が無い。`route` 既定は流用せず、対象の `casm` モデルと effort を明示する。`casm` 経路（Claude・Codex 併用と Antigravity 全件）は `~/.claude/scripts/reviewer-casm-run.ts` を呼ぶ。`--root` は `sync` の project root と一致させ、完了後は `workflow-cli sync <doc>` で取り込む。Claude の長時間実行は `run_in_background` を使う。中断時は `casm ls --json` 後に `sync` で完了分を回収する。旧版 `casm` 失敗時は Claude・Codex それぞれの native 経路へ切り戻せる。詳細は `/document-workflow-reference`「casm 経由の独立レビュー（3 起点共通）」を参照する。
6. **インテント整合性トリアージ（必須）**: `/intent-alignment-triage` で、元のオーダーの本義を歪めてスコープを縮める指摘（divergent）を除外し、残りを「計画で決める」「テストを書く」「実装で拾う」に分けて `workflow-cli triage` で記録する。ユーザーの判断がないと反映できない指摘は、stamp の前に確認する。トリアージ前にレビュー結果をユーザーへ提示しない。
   - triage の後、各レビュアーを `delegation record <id> --kind review --size <S|M|L> --verdict <…> --triage-excluded <N>` で記録する（5.3 のスキル節を参照）。
7. **承認**: Executive Summary の直後に `workflow-cli ask-approval` の出力を提示する。Claude Code はそのまま AskUserQuestion に渡す。Codex は文書名と hash を含む出力をチャットに示し、ユーザーが `approve <文書名>` と返した後に `workflow-cli sync <doc>` → `status` で記録を確認する。Antigravity は `chat_replies`（CLI / アプリ / `remote-control` 共通）または人間端末の `terminal_command`（`workflow-approve`）を示し、ユーザーがチャット返信するか別端末で実行して記録する。提示後に本文が変わった場合は承認を取り直す。承認発話を代筆しない。
8. **実装**: 三状態 + hash 一致がそろってから着手する。**着手前にオフロード判定を 1 行宣言する**（`model-offloading` スキル）。

## 二層モード（spec + plan-N）

- `spec.md` = 設計承認単位、`plan-N.md` = 実行承認単位（`parent-spec-hash` で spec.md に連鎖する）。
- 承認順: spec.md を complete → pass → 承認してから、各 plan-N.md を同じ手順で独立に承認する。
- 委任: Claude Code で spec.md の承認の質問に 2 問目が出たら、ユーザーが委任を選べる。Antigravity ではチャット返信の `承認 spec.md 委任` / `approve spec.md --delegate`、または端末コマンド `workflow-approve spec.md --delegate` で同じ委任を記録できる。選ぶと、spec の `## Scope` に収まる plan-N.md は承認を待たずに通る（`workflow-cli status` の `✓ (delegated)`）。Codex の明示承認発話では委任を記録せず、各 plan-N.md を承認する。条件は reference スキル「委任」を参照する。
- spec.md の hash が変化すると全 plan-N.md の `parent-spec-hash` が不一致になり、実装がブロックされる。その場合は plan-N.md を再レビュー・再承認する。
- **ワークフロー成果物は専用の編集ツールで書く**。Claude Code は Edit / Write、Codex は apply_patch を使う。インタプリタの heredoc（`python3 - <<…` など）は guard が書き込みと判定しうる。Claude では Edit / Write で `plan-review-automation` も発火する。Codex ではその hook を前提にせず CLI で状態を確認する。

## 常時必須レビュアー（層別、並列実行）

**spec 層（plan.md 単層も同じ 4 名）**:

- `logic-validator`
- `scope-justification-reviewer`
- `decision-quality-reviewer`
- `greenfield-perspective-reviewer`

**plan 層（二層モードの plan-N.md、+ コンテンツベースで最大 3 名）**:

- `logic-validator`
- `scope-justification-reviewer`

## Executive Summary（レビュー依頼時 MANDATORY）

自動レビュー + トリアージが済んだら `workflow-cli ask-approval` の注記を読み、承認依頼の冒頭に `## Executive Summary (Review Request)` を置く。読み手は自身の最後の発言さえ覚えていないと仮定する。

事実は文書・オーダー・ユーザーの発言・レビューの出力から写して追加せず、なければ `N/A` とする。前提は毎回どの作業かから書き、ID に中身を、決定に理由と除外した指摘を添える。先頭の 5 項目は、この順に前を受けて書く（前提以外は 1-2 行）。

- **前提**: plan-N.md は親 spec の K-id / Scope、spec.md と単層 plan.md は元のオーダーの引用
- **目指す状態**: Goal（plan-N.md は担う K の完了像）
- **今の状態**: research.md で観察した現状
- **やり方**: 方針と Tasks の順、途中の確認点
- **確かめ方**: テスト計画の「入力 → 期待結果」の主なもの（spec.md は選んだ品質特性）

続けて各 1-3 行（Key Decisions は決定ごとに 1-2 行で最大 5 件）を書く:

- **Scope**（最大 5 件）/ **Key Decisions**（採用と却下した代替案）/ **Risks / Unknowns**
- **Review Status**: verdict / reviewers / hash（auto-review marker から）
- **Reviewer の verdict**: reviewer ごとの verdict。pass でない reviewer がいれば、指摘を反映した後の版を reviewer が見ていないことも書く
- **Open Questions**
- **Next Action**: Claude Code は続く承認の質問で文書を選ぶ。Codex は提示された文書名で `approve <文書名>` と返す。Antigravity は `chat_replies` のいずれか（例: `approve <文書名>`、委任時は `--delegate`）を返信するか、人間端末で `workflow-approve` を実行する。議論や追加修正があるときは承認せず、その内容をチャットで伝える

「確かめ方」の各行が「目指す状態」のいずれを検証するかを自己検証する。自動レビューを通さずに `verdict=pass` と書かない。

## Task Completion Protocol

停止前に以下を確認する: 元のタスクが完全に達成されたか / テスト・ビルドが成功しているか / 完了の範囲（`delivery-policy` スキル）まで進んだか / 応答に出た残件と impl-notes の未処理を片付けたか。テスト失敗・明確な次手順・範囲までの残りがあれば継続する。

残件は、自身が書いたものもユーザーが挙げたものも、応答を閉じる前に `docs/plans/`（承認前は workflow dir の `followups/`）へ書き、保存先を知らせる（`/document-workflow-reference`「記録の移し方」）。

## 届く経路

description が Document Workflow の作業時を案内する。hook からの案内はまだない。

## Codex の質問と承認

要件・好み・進め方の相談は、利用可能なら `request_user_input` を使う。正式な承認はチャットで対象と正確な返信形式を示し、ユーザー自身の返信を `sync` で検証する。質問ツールの回答を承認として記録しない。実行権限は実行ツールの権限要求で求める。
