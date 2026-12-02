# ADR-0102: 委譲の事前ガード・未承認 Codex 起動の制限と haiku 中継撤去

日常の調査を止めずに秘密情報の混入を減らすため、委譲の事前ガードと未承認 Codex 起動の制限を採用する。
安定稼働を確認した casm と native reviewer に経路を統一し、旧 haiku 中継を撤去する。
Antigravity の保護拡張と共通クライアントの抽出は今回決定しない。

## Status

accepted (2026-12-02)

## Context

ADR-0099 で残した事前ガード、未承認時の起動制限、旧中継撤去を決定する。
外部の実行環境と配備後の利用実績を根拠とするため、新しい ADR に記録する。

2026-12-01 の 4 ワークスペース調査では、`.git` と `node_modules` を除外し、`.tmp` は名前だけを走査した。
4 リポジトリ中 2 件で `.aws` または `.env` が見つかり、走査は 4〜215 ms で終わった。
casm worker は Claude Code の `settings.json` にある読取時の確認要求を適用しない。
`--write` の worktree は git 追跡済みファイルだけを持ち込むため、未追跡の秘密ファイルは隔離される。
追跡済みの秘密ファイルは残るため、実行形態に応じた警告が必要である。

Codex の既定設定は `sandbox_mode = 'workspace-write'` である。
フラグ省略でも書込み可能となり、生の Codex 起動を部分的に許可する方式では制限が複雑になる。
Antigravity の PreToolUse guard は DW-16 を実装していない。
Claude Code の `PreToolUse` による拒否は、Antigravity を保護する境界にはならない。

共有一時領域の修正を配備した後、Document Workflow 文書で clean なレビューが 5 round 蓄積した。
計 22 起動に runner error はなく、delegation 台帳にも `reviewer-casm-run` の行が 11 件ある。
旧中継を残す条件だった配備後 3 round を満たし、撤去可能と判断した。

chezmoi の配備では、reviewer 起動側と delegation CLI が異なる配備先ディレクトリへ分かれる。
ソースと配備先で相対 import の関係が変わるため、単純な相対参照では共有できない。
共通 runtime の重複は、環境変数除去・session 優先順・バイト上限・JSON 検査の約 60 行である。
この規模では、共通化に伴う実行時のパス解決よりパリティ検査の維持を優先する。

## Decision

### K1: 軽量な事前ガードと session 記録（DL-1 / DW-26）

`delegation launch` は brief の秘密文字列と `--dir` の境界を検査し、不正時は終了コード 2 で拒否する。
秘密文字列の検査規則が読めない場合も拒否し、診断には一致した種類だけを出す。
HOME 自身・祖先・隠しディレクトリを拒否し、chezmoi の作業領域は例外とする。
`--read-only` と `--in-place` は秘密ファイル名と symlink の参照先を警告する。
走査の目安予算は 1000 ms または 10,000 エントリとし、警告・走査不能・予算超過でも起動を続ける。
`--write` は追跡済みの秘密ファイルを警告し、未追跡ファイルの走査は行わない。
警告は最大 5 件に制限して制御文字を除き、秘密の本文は表示しない。

session は明示指定を優先し、Codex、Claude Code、Antigravity の環境変数の順で解決する。
明示指定のない reviewer にも `ANTIGRAVITY_CONVERSATION_ID` の第 3 フォールバックを適用する。
選択済み ID が不正でも下位へ移らず、一般委譲は拒否し、必須レビューは記録なしで続行する。
子プロセスから Antigravity の識別変数を除き、再試行は毎回別の委譲として記録する。

### K2: 未承認 Codex 起動と推奨表示を統一する（DW-16）

Claude Code の未承認フェーズでは、生の Codex 起動を拒否して `delegation launch` へ案内する。
help・version の単独参照だけを許可し、環境変数上書きや書込リダイレクトを伴う参照は拒否する。
ラッパー・コマンド置換・深さ 2 までのインラインシェルも対象とする。
承認後・非アクティブ時・既存の警告専用設定は従来どおりとする。
`delegation route` の Codex 推奨も `delegation launch --model <m> --effort <e>` に統一する。
この保証は Claude Code の `PreToolUse` に限定する。

### K3: haiku 中継を撤去し、過去台帳の読取互換を保つ

独立レビューは casm 経由の reviewer 起動または各 harness の native 経路へ統一する。
旧 `executor: codex` 指示と runner 3 本を撤去し、chezmoi の削除指定で配備先からも除く。
新規の `runner: "reviewer-codex-run"` 入力は終了コード 2 で拒否し、台帳と pending を変更しない。
過去の `reviewer-codex-run` 行は全フィールドを読み、役割別小計と推奨へ従来どおり集計する。
`codex exec` の直接捕捉と、現行 runner・`delegation launch` の二重計上防止は維持する。
Claude native reviewer の metadata は 1 行目だけを受け付ける。
完了計画を削除し、過去文書の削除済みパスは履歴参照に置き換える。

### K4: 共通クライアント抽出を見送る

配備先の構造差と約 60 行の重複を踏まえ、現時点では共通クライアントを抽出しない。
環境変数除去・session 優先順・バイト上限は既存のパリティテストで整合を保つ。

### 決定しないこと

- `casm` 側の `agy` worker adapter は凍結領域であり、casm 側の別設計で導入可否を決める。
- Antigravity の PreToolUse guard への DW-16 拡張は、Antigravity 側の別設計で決める。
- 呼び出し元が 3 箇所以上になった場合の共通クライアント抽出は、その追加を扱う設計で再検討する。

## 却下した代替案

- 秘密ファイルの存在だけで一律拒否する案は、通常の checkout での日常調査を止めるため採らない。
- Codex のフラグだけを部分制限する案は、既定設定や別の起動形式による迂回が広いため採らない。
- 安定した casm 経路と旧 haiku 中継を併存させる案は、重複した運用経路を残すため採らない。
- 共通クライアントを即時抽出する案は、重複量に対して配備先の解決が複雑になるため採らない。

## Consequences

警告は worker の読取りを OS レベルで遮断しない。
秘密隔離が必要な作業は、未追跡ファイルを持ち込まない worktree や清浄な作業ツリーを使う。
追跡済み秘密ファイルは `--write` でも残る。
意図的な難読化や未定義シェル関数による起動は、既存 DW-16 と同じく保証範囲外とする。
旧中継への新規依頼は移行が必要だが、既存台帳の書換えや移行処理は不要である。

## References

- `docs/decisions/0099-document-workflow-casm-integration.md`
- `git show 7a79333d62dc:docs/plans/reviewer-haiku-relay-retirement.md`
