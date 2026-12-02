# ADR-0105: mise shims/installs 直叩き抑止の多層防御と Antigravity サンドボックス整備

3 ハーネスのグローバルルール、`PreToolUse` の `mise` 直接実行ガード（5 分・1 回再実行と `ask` フォールバック付き）、および Antigravity サンドボックス最小許可設定を併用する。素のコマンド実行を維持して `~/.safe-chain/shims` 経由とプレフィックス自動承認を保ち、`PATH` 故障時も停止させないためである。Codex へのフック追加、OS 名前空間での `mise` 完全隠蔽、既存ストアの統合は決めない。

## Status

accepted (2026-12-02)

## Context

`~/.safe-chain/shims` を先頭に保つ `PATH` 構成でも、エージェントが `~/.local/share/mise/(shims|installs)/` をフルパス直叩きすると `safe-chain` とプレフィックス自動承認を素通りする。また標準サンドボックス下で `~/.local/share/mise` や `~/.shell_common` が不可視になると `No such file or directory` となり、`BypassSandbox: true` 切替後に探索時のフルパス表記が固定化していた。外的条件として以下を確認した。

- `mise exec` は環境設定の `[env] _.path` により `~/.safe-chain/shims` 等を先に解決するため迂回にならない。一方 `safe-chain` シムは最小 `PATH` 下では元のバイナリを解決できず失敗する。
- Antigravity の標準サンドボックスは設定ファイルの `permissions.allow` に書かれた展開済み絶対パスの `read_file(...)` に連動する。設定ファイル自体はハードコード保護境界によりエージェントから読み書きできない。
- Antigravity の `~/.local/state/mise` が欠落した状態では設定信頼プロンプトで PTY がハングし、read-only 許可時は実行できるが stderr に tracking 警告が出る。`~/.config/mise`・`~/.aikido`・`~/.safe-chain` には認証情報が含まれない。
- Antigravity の `PreToolUse` は `Deny > Ask > Allow` で合成され、`{"decision":"allow"}` は次フックや本体ポリシーへの委譲を意味する（`"auto_approve"` とは別）。タイムアウトや異常終了は fail-closed、グローバルルールは `~/.gemini/config/GEMINI.md` を前置きなしで常時累積読込する。

## Decision

### K1: 3 ハーネスへのグローバルルール配備と検査拡張

- Claude Code（`CLAUDE.md`）、Antigravity（`GEMINI.md`、`BypassSandbox` 切替時の注意を含む）、Codex（`AGENTS.md`）に `mise` フルパス直叩きおよび先頭 `PATH` 上書きを禁じる規約を設ける。
- 配布済み文書テストの走査対象へ Antigravity・Codex 配下を加え、3 文書ともリポジトリ限定パスを含めないよう機械検査する。

### K2・K4: 共有モジュールによる純粋検知とハーネス別アダプタ

- 非該当コマンドは `/mise/i` 前段フィルタで即通過させ、read-only 単一コマンド・データ用 heredoc 本文・非コマンド位置の引数・`command -v/-V`・`mise` CLI 本体は誤検知しない。
- 対象はコマンド位置の `mise/(shims|installs)/`（ラッパーやインラインシェル等を深さ 2 まで展開）およびパス要素一致の `.safe-chain/shims` や `$PATH` より前に `mise` を置く `PATH=` 代入（前置と `$PATH` なし全置換）とする。
- Claude Code（`Bash`）と Antigravity（`run_command`）の薄い入口から共有ロジックを呼び出し、未配線でも `safe-chain` と協調する習慣矯正層とする。

### K3: 5 分・1 回消費の非常再実行と確認フォールバック

- ハーネス・セッションごとに隔離したローカル状態領域へ直叩き履歴を保持し、同一コマンドが 5 分以内に別呼び出しとして再実行された場合のみ 1 回通過させる（UTC 日付跨ぎでも継続し、並行競合時も二重通過させない）。
- 再実行通過時も Claude の許可判断や Antigravity の承認ポリシーは緩和しない。識別子欠落や状態ファイルの破損・symlink 異常時は診断ログを残して `ask` に倒す。
- 撤去時は Claude・Antigravity 両フック設定から登録を外して `chezmoi apply` を実行し、`~/.claude/state/mise-direct-exec/` を手動削除する。キー正規化の変更時も 5 分 TTL のため移行を要しない。

### K5: Antigravity サンドボックス最小設定（手動適用）

- `chezmoi` 非管理のまま、`~/.gemini/antigravity-cli/settings.json` の `permissions.allow` へ `.local/share/mise`・`.config/mise`・`.local/state/mise`・`.safe-chain`・`.shell_common`・`.aikido` の 6 パスを `read_file(<展開済み絶対パス>)` で設定する案を標準とする（他ホスト適用時は鍵・トークン非混在を事前確認する）。
- 資格情報ディレクトリや広域 `trusted_config_paths`・`MISE_YES` は設定しない。

### 決定しないこと

- Codex CLI への同等 `PreToolUse` フック追加（現状はルール層のみとし、ガード実装は行わない）。
- 既存の重複失敗検出ストアとの統合や汎用ラッパー展開モジュールの別ファイル切り出し（既存 ALLOWLIST 境界へ波及させず別作業へ送る）。
- `.local/state/mise/tracked-configs` への書込み許可追加（stderr 警告による実害が確認されるまで read-only 最小権限に留める）。

## 却下した代替案

- **状態なしの一律 `deny` または一律 `ask`**: 一律 `deny` は `PATH` 故障時に回避不能となり、一律 `ask` はエージェントの自律修正（素コマンド書換え）を毎回人間確認で止めるため採らなかった。
- **状態なし `deny` + `~/.safe-chain/shims/<cmd>` 直接案内**: `safe-chain` シム自体が `PATH` に依存して最小 `PATH` 下で失敗するため、`PATH` 破損時の退避経路にならなかった。
- **OS 名前空間による `mise/shims` 完全隠蔽**: 現行 `safe-chain` およびユーザーデーモンやフックラッパーが `mise/shims` を内部参照するため同一ユーザー権限下で隔離できず採らなかった。

## Consequences

1. 本ガードは非敵対的な誤用・習慣の矯正層であり、OS サンドボックスに代わるセキュリティ境界ではない（`cd` やグロブ、親ディレクトリの symlink TOCTOU 等の動的回避は対象外）。
2. Antigravity の通常サンドボックスで 6 ディレクトリが read-only 可視化されるため、探索目的の `BypassSandbox: true` 切替とフルパス固定化の誘因が減る。

## References

- `docs/decisions/0100-non-login-bash-and-safe-chain-shims.md`
- `docs/decisions/0101-antigravity-standalone-approval.md`
- `home/dot_claude/hooks/lib/mise-direct-exec-guard.ts`
- `home/dot_claude/hooks/lib/session-jsonl-store.ts`
- `home/dot_claude/hooks/implementations/block-mise-direct-exec.ts`
- `home/dot_claude/hooks/implementations/agy-mise-guard.ts`
- `home/dot_claude/.settings.hooks.json.tmpl`
- `home/dot_gemini/config/hooks.json.tmpl`
- `home/dot_gemini/config/GEMINI.md`
- `home/dot_claude/CLAUDE.md`
- `home/dot_codex/AGENTS.md`
- `home/dot_shell_common/README.md`
- `home/dot_claude/hooks/README.md`
