# ADR-0099: Document Workflow の独立レビューと一般 Codex 委譲を casm 契約 v1 へ統合する

`berlysia/casm`（C1 / C2 契約）の上へ、Document Workflow の独立レビューと一般 Codex 委譲を段階統合した設計判断を定める。独立レビューは Claude Code・Codex・Antigravity の 3 起点を対象とする。

## Status

accepted (2026-11-30)

## Context

`berlysia/casm` を共通基盤として使いながら、二つの課題を解決する必要が生じた。一つは Claude Code のみに閉じていた Document Workflow の独立レビューと自己承認防止である。もう一つは手打ち `codex exec` 頼みだった一般委譲であり、両者を一貫した契約に載せた。この判断は以下の外部の事実に依拠している。

- Document Workflow は Claude Code・Codex・Antigravity の 3 起点で運用され、起点ごとに備える境界機構が異なる。Antigravity 起点には `PreToolUse` や `AskUserQuestion` などの hook が無く、単独で正式承認を記録しない。
- `claude --restricted` を独立レビューの worker に使うと、`--cwd` の外側の読取を拒む（`.tmp/sessions/` も含む）。また子 CLI へのプロンプト渡しは Linux のコマンド引数上限 `MAX_ARG_STRLEN`（128 KiB）の制約を受ける。
- `casm` は `home/.chezmoiexternal.toml.tmpl` で `main` に追従し、168 時間間隔で取得される。C1 と C2 は段階導入されたため、利用者環境に旧版が残り得る。C1 は `--effort` と加算的状態契約 `schemaVersion: 1`、C2 は複数 `wait --any`・`lastOutputAt`・`cancel` を備える。
- 手打ち `codex exec` を一般委譲に使った旧計画 `git show 8a59d0feaf45:docs/plans/codex-delegation-launch.md`（2026-10-30）では、次の 2 件が報告された。
  - `codex exec` を背景起動したところ、`Reading additional input from stdin...` で 32 分間停止し、`/dev/null` を渡すと即座に進行した。
  - テストファイルを 1 つだけ指定した実装委譲で、Codex が全体テストを sandbox 内で起動した。
- 同文書には未確認事項として 2 点（「stdin で止まる回としない回の違い」「sandbox 内の全体テストがどの程度失敗するか」）が残っており、現在も未特定のままである。

## Decision

### K1: 責務の三層分離

`casm` は worker の起動・隔離・状態契約 v1 のみを所有し、Document Workflow の用語（`doc`・`round`・`reviewer`・承認）を持たない。`workflow-cli` は事前登録（`review-request --via casm`・`--seal-nonce`）・事後照合（`sync`）・`stamp` を純関数として所有する。起動前検証・環境隔離・完了照合・`delegation` 台帳開閉は `reviewer-casm-run.ts` と `delegation launch` が担う。

### K2: casm C1 と C2 の拡張契約

`casm spawn` に `--effort` を追加した（C1）。また `SessionRecord` と `SessionOutput` に状態項目を加算した。対象は `ls --json`・`status`・`wait`・`spawn`・`resume` の 5 種である。ここへ `schemaVersion: 1`・`cwd`・`turns[]` を加えた。`turns[]` には `promptSha256` と `promptFirstLine` が入る。さらに複数 `wait [--any]`・停滞検知の `lastOutputAt`・課金停止の `cancel` を導入した（C2）。

### K3: nonce 2 段結合と起点別の和集合 stamp

`review-request --via casm` で nonce 付き依頼を登録する。本文を埋め込んだ最終プロンプトは `--seal-nonce --prompt-sha256` で 1 回限り固定する。`sync` は `CASM_SRC` を落として契約 v1 出力を照合し、`(doc, round, casmId)` で冪等追記する。`stamp` は起点別の native 台帳と `reviewer-runs.casm.jsonl` の和集合を取る。Codex と Antigravity 起点では `.log` を読まない（DW-9）。

### K4: 承認自己発行と検問迂回の防止

`CASM_SELF` 設定下では Codex 親セッション検証と Claude 承認記録 hook の双方が承認記録を拒否する（DW-5）。`document-workflow-guard.ts` は関連 JSONL 台帳 2 本への書込みを禁じる（DW-13）。対象は `reviewer-runs.casm.jsonl` と `reviewer-requests.casm.jsonl` である。また承認前の Bash を許可リスト型で審査する（DW-16）。非 `--read-only` の `casm spawn`・`casm resume`・許可外の `delegation launch` を拒否する。許可外フラグ・環境変数・`.tmp/` 外の repo 内 `--out` も通さない。

### K5: 3 起点運用と ADR-0092 shared-tmp 対応

3 起点の運用を運用スキルへ揃えた。Claude Code は sonnet 既定とし、Codex 委譲に `casm` を使う。Codex は `collaboration.spawn_agent` 既定とし、別視点に `casm` を使う。Antigravity は `--wf-dir` 明示と `casm` を必須とし、正式承認を Claude または Codex へ移管する。あわせて `reviewer-casm-run.ts` の包含判定を `isStrictlyUnderProjectSubdir` へ置き換えた。これにより ADR-0092 の `shared-tmp` リンクに対応した。

### K6: delegation と一般委譲コマンド（delegation launch）

`delegation/schema.ts` に `"claude-cli"` を追加し、`capture.ts` に素の `casm spawn` 捕捉とランナーおよび `launch` 除外を設けた（DW-26）。一般委譲用の `delegation launch` は `casm` C2 の `--help` を事前検査したうえで `codex` または `claude` を `--background` 起動する。実行形態は `read-only`・`--write`（`worktree`）・`--in-place` を写像する。Codex 書込時には全体テストと typecheck の禁止文を末尾に足す。加えて stdin 閉鎖・git worktree 最上位一致・`lastOutputAt` 停滞警告・シグナルや期限切れ時の `casm cancel`・pending 自動開閉を行う。

### K7: 段階ロールアウト

前半では `plan-1`（`casm` スキル）→ C1 → `plan-2`（`workflow-cli` と DW-5/9/13/16）を進めた。後半では `plan-3`（`reviewer-casm-run.ts` と運用文書）→ C2 → `plan-4`（`delegation launch`・`shared-tmp` 修正・ADR 移行）を展開した。

### 決定しないこと

- **Antigravity 単独の端末承認コマンド（`via=terminal`）と `agy` worker adapter**: 前者は Phase 2 で人間専用 TTY 設計を別途検証して決める。後者は `casm` 側の凍結解除まで対象外とする。
- **旧 `executor: codex` haiku 中継の撤去時期**: T2 配備後に `reviewer-casm-run.ts` で clean 3 round 以上を積むまで維持する。計画は `git show 7a79333d62dc:docs/plans/reviewer-haiku-relay-retirement.md` へ分離する。
- **生の `codex exec` を Document Workflow guard で拒否するかどうか**: 従来の `codex exec` 経由の運用を残したまま、別の計画で改めて決める。
- **`delegation launch` における `--dir` 配下の秘密ファイル事前走査**: 導入の可否は今回決めない。`delegation offload` の `isSecretFilePath` や `checkRepoOwner` と同じ検査を入れるかは別途判断する。

## 却下した代替案

- **PostToolUse(Bash) hook と `$XDG_STATE_HOME/casm` 直読みだけの案**: Codex と Antigravity で動かない。さらに `--background` の完了を確認できないため却下した。
- **`workflow-cli` へ起動・待機・委譲台帳をすべて畳む案**: `workflow.ts` の純関数テスト設計と既存契約テスト群（DW-5 / DW-9 / DW-11）を大きく壊すため採らなかった。
- **`delegation launch` 内で `delegation route` を参照してモデルと effort を決める案**: 元メモの手順 1 にあった案だが却下した。理由は以下の 2 点である。呼び出し元の使用枠比較や `試す候補` の選択を隠蔽すること。比較基準を持たない Antigravity 起点との整合が取れないこと。今回は `--model` と `--effort` を必須引数に固定した。
- **生の `codex exec` を手順だけで縛り続ける案**: stdin 停止と sandbox 内全体テスト暴走の再発を仕組みで防げないため却下した。

## Consequences

### 受け入れた危険

- **同一 OS ユーザー境界での状態ファイル改ざん（R1）**: `CASM_SRC` は除去する。ただし同一ユーザーの Bash で状態ファイルや台帳を直接書き換える脅威までは防げない。文書でも偽造不能と書かないことで境界を明確にしている。
- **`casm` `main` 追従による版差と 168 時間キャッシュ（R2）**: C1 のみ版や契約欠落版が残る環境では、事前の検査で失敗停止する。具体的には `--help` と `schemaVersion` を検証する。停止時は `chezmoi apply --refresh-externals` を案内する。
- **プロンプト長 100 KiB 上限（R3）**: `--` 以降は子 CLI の引数として渡り、`MAX_ARG_STRLEN` の制約を受ける。そのため起動前に 100 KiB 上限で止める。
- **`worktree` モード自動 commit の未検証リスク（R4）**: 呼び出し元が差分精査とテスト・正規 commit を行う規約で補う。
- **`SIGKILL` 等による pending 取り残し（R5）**: 強制終了で `finally` が走らない場合、`launch-` の pending 行は Mod が閉じられない。7 日後の `lapse stale` 回収まで残る。
- **Antigravity 側の guard 不在と `wfDir` 衝突（R6 / R7）**: 事前の `status` 確認と 8 桁ディレクトリ重複確認の手順で補う。

### その他の影響

- 完了した `git show 8a59d0feaf45:docs/plans/codex-delegation-launch.md` を削除した。
- 旧 `executor: codex` haiku 中継は撤去完了まで互換維持されるため、利用者は移行過渡期も既存経路へ切り戻せる。

## References

- ADR-0001: Document Workflow
- ADR-0003: Document Workflow の強制
- ADR-0070: Document Workflow レビューにおける委譲先比較の基準分離
- ADR-0072: 定型実装・小規模編集における委譲先優先の見直し
- ADR-0090: レビューの round 上限と失敗テスト証拠の必須化
- ADR-0092: shared-tmp ストアの checkout 外退避
- ADR-0093: 文書単位のレビュー完了証跡
- `git show 7a79333d62dc:docs/plans/reviewer-haiku-relay-retirement.md`
