# ADR の整理で持ち越した課題

ADR を「決定と、再検討に必要な事項」に絞った際、ADR から移行した観測項目と未実施の案である。完了した項目は削除し、空になったらこのファイル自体を削除する。項目を削除する commit の本文には、削除した項目名を記載する。

## ADR-0006 二層モードの観測

二層モードはすでに運用中のため、実績を集めて判断する。

- 二層と単層の選択状況を確認し、routing テーブルが機械的な判定に十分かを評価する
- spec 承認後に plan-N.md を改訂した事例で、再レビューが plan-N.md に閉じているかを確認する
- `parent-spec-hash` 不一致の発生傾向を確認する。極端に多い場合は承認フローが破綻しており、極端に少ない場合は連鎖検証の必要性を見直す

## ADR-0007 の採否

二層運用の最初の 5 セッションまたは 30 日という観察期間は、すでに経過している見込みが高い。以下の 3 点を集計し、2 つ以上で差が出れば accepted、出なければ閉じて Status を更新する。

- placeholder と曖昧語に対する reviewer 指摘の回数（spec、plan、plan-N の別）
- brainstorming の 1 ラウンドあたりの質問数（中央値と最頻値）
- spec の self-review における marker の有無

不採用とする条件: ADR-0006 だけで十分である、自動レビューと重複する、一問一答が負担になる。

## ADR-0008 で見送った案

Deferred-2 と Deferred-7 はクローズ済みのため記載しない。

- **Deferred-1（code-aware draft hook）**: spec や plan に新しい関数名や API を記載した際、関連する既存ファイルを読むよう PostToolUse の hook で促す。見直し条件は、「想像で関数名を記載する」失敗が、同じ系統のプロジェクトで 3 セッション連続で指摘されたときである
- **Deferred-3（早期の 1 reviewer）**: plan-N の最初の 1〜2 タスクを記述した時点で logic-validator のみを実行する。見直し条件は、1 つの plan-N で同じ前提の取り違えが 2 セッション以内に 2 件以上起きたときである
- **Deferred-4（セッションをまたぐ記憶）**: 教訓をセッション外に配置し、プロジェクトをまたいで引き継ぐ。見直し条件は、別のプロジェクトでも Document Workflow を使用し、2 つ以上で同じ失敗パターンが出たときである。lessons-learned は撤去済みのため、前提から見直す
- **Deferred-5（未使用の定数）**: `workflow-paths.ts` の `plan-review.md` / `plan-review.json` 定数を別ファイルへの記録に使用する。見直し条件は、Reviewer Outputs が肥大化し、本文の半分以上を占める状態が続いたときである
- **Deferred-6（HMAC による改ざんの検知）**: Deferred-4 を実装する際に合わせて判断する。または、教訓に相当するファイルが外部ストレージへ移行し、書き手が複数になったときに検討する。対象がなければクローズする

## ADR-0012: 癖のカタログの一般化を明記する

CPK-C108 の `notes/prose-style.md` に、癖のカタログが `berlysia-writing` の `quirks.md` へ一般化された旨を記載する。それまでは、2 つのファイル間の乖離を検知する仕組みがない。

## ADR-0013 の観測項目

- `env-rejected` が起動時のサマリに出力されるかを確認する。出力される場合、pin の記述誤りか、ADR-0013 の Consequences 2（サブディレクトリから起動したときの縮退）が実際に発生している
- `unresolvable` がツール呼び出しごとに出力され続けるかを確認する。続く場合は、ADR-0013 の Consequences 3 の kill-switch か、session id 形式の違反を疑う。正常時にも鳴る警告に近づくため、頻度が判明したら `docs/plans/workflow-guard-followups.md` の課題 H の設計入力にする

## ADR-0015 の受入基準と観測

- 変更後の 5 セッションで `docs/scripts/workflow-session-audit.mjs` を実行し、Reviewer Outputs と intent-triage の欠落が 0 件であること、かつ推奨の注入量が round 数 × 2KB 以下であることを確認する
- ラウンド予算: 新しい実質的な指摘が Round 4 以降で 0/4 という標本は小さい。設計自体が変更される周回と、差分の再レビュー周回を分けて集計する

## ADR-0027 の未対応の課題

- symlink: `auto-approve` の allow は解決先を参照しない
- `!` 付きの deny 除外を hook が処理しない
- Read のルールを Glob、Grep、LS に適用していない（パス抽出関数が、Glob では `pattern` のみを返し、LS では何も返さない）
- 一致するルールがないときに `ask` を返す挙動。allow の範囲外では `claude -p` の Edit と Write が通らない見込みである
- 危険なパスの扱いが Edit と Write で異なる
- `file-access-guard` の判定順序（D6 の不変条件）をテストで固定する
- 別セッションの workflow dir にある文書を Write で上書きできる
- chezmoi の誘導がこのリポジトリで機能していない。source の場所をリポジトリ直下で探しており、`.chezmoiroot`（`home`）を参照しない
- hook が読み込む設定ファイルの集合を本体に合わせる（サブディレクトリからの起動、worktree のローカル設定、`--settings`、CLI フラグ、managed settings、`CLAUDE_CONFIG_DIR`）
- worktree に入った後、基準が本体とずれる場面（追加の作業ディレクトリへの `cd`、対話で外部への `cd` が承認された場合、subagent や再開セッションで名前が一致しない場合）で基準を本体に合わせる。対策案は PostToolUse で `EnterWorktree` の結果を記録することである。実際に発生した段階で検討する

## ADR-0027 の未確認の事実

- `claude -p` で PreToolUse の `ask` が拒否になるか。確認したら ADR-0027 の Amendments に追記する
- managed settings の `/x` の基準
- `--settings` に JSON 文字列で渡したルールの基準
- `/cd` 後の基準と `transcript_path` の名前（`claude -p` では `/cd` を使用できない）
- 長いパスでの名前の切り詰め、symlink からの起動、再開、subagent、入れ子の `EnterWorktree`
- 対話で worktree に入った後に外部へ `cd` した結果
- 追加の作業ディレクトリへ `cd` した場面での本体の基準
- `///x` や `/../x` に対する本体の解釈と、worktree に入った後の元 checkout への `sed -i` の扱い

## ADR-0028: 委任の質問の既定の選択

AskUserQuestion の画面で、2 問目の既定の選択がどうなるか未確認である（「委任しない」を先頭に配置した）。実機で確認する。

## ADR-0032（plan の粒度）: 自己点検の文面のテスト

`spec-plan-self-audit` のチェックリストの文面（plan にコード本体を記載していないか等）を検証するテストを追加する。
