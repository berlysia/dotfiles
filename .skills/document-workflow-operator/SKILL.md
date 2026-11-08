---
name: document-workflow-operator
description: Document Workflow の成果物を調査・計画・レビュー・承認・実装するときに使う。短い直接作業には使わない。
---

# Workflow — Operator Guide

モデルが Document Workflow を実行するための操作ガイド。機構の詳細は `/document-workflow-reference` skill にある。判断に迷ったらそれを読む。

成果物の置き場は workflow dir（`<開始時の root>/.tmp/sessions/<session-id 先頭8桁>`。絶対パスは `workflow-cli dir` の `wfDir=`）。

## harness ごとの入口

- **Claude Code**: root/session は `CLAUDE_PROJECT_DIR` / `CLAUDE_CODE_SESSION_ID`。Agent、AskUserQuestion と各 hook を使う。
- **Codex**: `CODEX_THREAD_ID` と実 session の rollout を照合し、開始時の root を解決する。Claude の環境変数を代入して偽装しない。最初に `workflow-cli dir`、明示した文書を再開するときは `workflow-cli sync <doc> --wf-dir <dir>` → `workflow-cli status --wf-dir <dir>` で確認する。`--wf-dir` は検証済みの workflow dir をリテラルで指定する。
- Codex のレビューは起動前に `workflow-cli review-request <doc> --reviewer <slug>` で登録し、返却された `task_name` を変えずに `collaboration.spawn_agent` へ渡す。差分の `followup_task` 前も `--target <既存 agent>` を付けて登録する。各登録は順次行い、完了後に `workflow-cli sync <doc>` で証跡を取り込む。詳細は reference skill の「Codex の native reviewer」に従う。台帳や pass marker を手で補わない。

## 共通フロー（8 ステップ）

1. **調査**: 対象コードを深く読み `<wfDir>/research.md` を書く。
2. **計画**: モードに応じ `plan.md`（単層）または `spec.md` + `plan-1.md`…（二層）を書く。テンプレートは `~/.claude/templates/spec.md` / `plan-execution.md`。
3. **注釈反復**: ユーザー注釈を反映し、都度「まだ実装しない」を明示する。
   - **コードベース探索ゲート**: コードを読めば分かる不明点は質問せず自力で解消し、事実と推奨を出す。聞くのはコードだけでは決められない点のみ。
   - **依存質問の逐次化**: 前の回答に依存する質問は次ラウンドに回す。
   - 選択肢には推奨とその理由を 1 行で添える。
4. **完成**: 各成果物の `## Approval` を `Plan Status: complete` にする。
5. **自動レビュー**: Claude Code は `plan-review-automation` の推奨、Codex は `workflow-cli round` の reviewer 骨格と下記の層別集合を使い、harness に合うツールで独立レビューを実行する。
   - **5.1 Reviewer Outputs（必須）**: 各 reviewer の verdict + 主指摘 1-2 文を `## Reviewer Outputs (Round N)` に書く。長文の逐語引用はしない。
   - **帳簿は `workflow-cli` が書く**: `round` → Codex は reviewer ごとに `review-request` → reviewer → Codex は `sync` → step 6 の triage → `stamp`。引数は CLI の `next:` と `--help` に従い、hash は手で転記しない。詰まったら `workflow-cli status` と `workflow-cli --help`。
   - **5.2 Round 2 以降は差分**: 前 round の非 pass reviewer + `logic-validator` だけ再実行。Key Decisions / 白紙案を変えたら `round <doc> --full`。全員 pass で軽微指摘のみなら反映後に `stamp --verdict pass`、新 round は起こさない。
   - **5.3 予算**: pass 後 3 round で素の `round` は拒否される。3〜5 周目の延長は人間に聞かず `--self-extend --cause <値>` で行う。`ask-approval` の延長行を Executive Summary に写し、Round 7 以降は Risks にも書く。詳細は reference skill「ラウンド予算」。
   - **5.4 委譲先**: 起動前に round ごとに `delegation route --harness <claude|codex> --kind review --size <S|M|L>` を 1 回引く。Claude から Codex へは `executor: codex`（Agent は `model: "haiku"`）、Codex 自身は native collaboration を使う。規模、モデル指定、記録は `/document-workflow-reference`「reviewer の委譲先を route で決める」。
6. **インテント整合性トリアージ（必須、round ごと）**: `/intent-alignment-triage` で、元のオーダーの本義を歪めてスコープを縮める指摘（divergent）を除外し、残りを「計画で決める」「実装で拾う」に分けて `workflow-cli triage` で記録する。トリアージ前にレビュー結果をユーザーへ提示しない。
   - triage の後、各レビュアーを `delegation record <id> --kind review --size <S|M|L> --verdict <…> --triage-excluded <N>` で記録する（5.4 の skill 節）。
7. **承認**: Executive Summary の直後に `workflow-cli ask-approval` の出力を提示する。Claude Code はそのまま AskUserQuestion に渡す。Codex は文書名と hash を含む出力をチャットに示し、利用者が `approve <文書名>` と返した後に `workflow-cli sync <doc>` → `status` で記録を確かめる。提示後に本文が変わったら承認を取り直す。承認発話を代筆しない。
8. **実装**: 三状態 + hash 一致がそろってから着手する。**着手前にオフロード判定を 1 行宣言する**（`model-offloading` skill）。

## 二層モード（spec + plan-N）

- `spec.md` = 設計承認単位。`plan-N.md` = 実行承認単位（`parent-spec-hash` で spec.md に連鎖）。
- 承認順: spec.md を complete → pass → 承認してから、各 plan-N.md を同じ手順で独立に承認する。
- 委任: Claude Code で spec.md の承認の質問に 2 問目が出たら、利用者が委任を選べる。選ぶと、spec の `## Scope` に収まる plan-N.md は承認を待たずに通る（`workflow-cli status` の `✓ (delegated)`）。Codex の明示承認発話では委任を記録せず、各 plan-N.md を承認する。条件は reference skill「委任」。
- spec.md の hash が動くと全 plan-N.md の `parent-spec-hash` が不一致になり、実装がブロックされる。plan-N.md を再レビュー・再承認する。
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

自動レビュー + トリアージが済んだら `workflow-cli ask-approval` の注記を読み、承認依頼の冒頭に `## Executive Summary (Review Request)` を置く。読み手は自分の最後の発言さえ覚えていないと仮定する。事実は文書・オーダー・利用者の発言・レビューの出力から写して足さず、無ければ `N/A`。前提は毎回どの作業かから書き、ID に中身を、決定に理由と除外した指摘を添える。先頭の 5 項目は、この順に前を受けて書く（前提以外は 1-2 行）。

- **前提**: plan-N.md は親 spec の K-id / Scope、spec.md と単層 plan.md は元のオーダーの引用
- **目指す状態**: Goal（plan-N.md は担う K の完了像）
- **今の状態**: research.md で観察した現状
- **やり方**: 方針と Tasks の順、途中の確認点
- **確かめ方**: テスト計画の「入力 → 期待結果」の主なもの（spec.md は選んだ品質特性）

続けて各 1-3 行（Key Decisions は決定ごとに 1-2 行で最大 5 件）:

- **Scope**（最大 5 件）/ **Key Decisions**（採用と却下した代替案）/ **Risks / Unknowns**
- **Review Status**: verdict / reviewers / hash（auto-review marker から）
- **Open Questions**
- **Next Action**: Claude Code は続く承認の質問で文書を選ぶ。Codex は提示された文書名で `approve <文書名>` と返す。議論や追加修正があるときは承認せず、その内容をチャットで伝える

確かめ方の各行が目指す状態のどれを確かめるかを自己検証する。自動レビューを通さずに `verdict=pass` と書かない。

## Task Completion Protocol

停止前に確認する: 元のタスクが完全に達成されたか / テスト・ビルドが成功しているか / 完了の範囲（`delivery-policy` skill）まで進んだか / 応答に出た残件と impl-notes の未処理を片付けたか。テスト失敗・明確な次手順・範囲までの残りがあれば継続する。残件は、自分が書いたものも利用者が挙げたものも、応答を閉じる前に `docs/plans/`（承認前は workflow dir の `followups/`）へ書き、書いた先を知らせる（`/document-workflow-reference`「記録の移し方」）。

## 届く経路

description が Document Workflow の作業時を案内する。hook からの案内はまだ無い。

## Codex の質問と承認

要件・好み・進め方の相談は、利用可能なら `request_user_input` を使う。正式な承認はチャットで対象と正確な返信形式を示し、利用者自身の返信を `sync` で検証する。質問ツールの回答を承認として記録しない。実行権限は実行ツールの権限要求で求める。
