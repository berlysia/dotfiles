# codex 設定（`~/.codex/config.toml`）の合成

`~/.codex/config.toml` は、`chezmoi apply` のたびに 3 層から自動生成する。chezmoi 本体の TOML 関数のみで完結するため、`dasel` や `bun` は不要である。経緯は `docs/decisions/0019-codex-config-toml-merge.md` を参照する。

## 仕組み

合成処理は `home/dot_codex/modify_private_config.toml`（`modify_` テンプレート）が担う。入力は以下の 3 つである。

1. **base**: `home/dot_codex/.config.toml`
2. **host overlay**: `home/dot_codex/.config.<hostname>.toml`（該当ホスト名のファイルがある場合のみ）
3. **既存の `~/.codex/config.toml`**: ユーザーや codex 自身が追記した内容

読み込み時に次のプレースホルダを展開する。

- `__CHEZMOI_HOME__`（base・overlay）: ホームディレクトリの絶対パス
- `__JAPANESE_CHECK_STATE_DIR__` / `__SHARED_TMP_STORE_DIR__`: base の `writable_roots` 内で展開する。展開先は `$XDG_STATE_HOME`（未設定や相対パスなら `~/.local/state`）配下の `japanese-check` と `shared-tmp` である。

## 合成ルール

- 強制キー（8 つ）の値は必ず base と overlay から決定する。対象は `mcp_servers`、`sandbox_mode`、`sandbox_workspace_write`、`shell_environment_policy` である。残りは `allow_login_shell`、`approval_policy`、`approvals_reviewer`、`network_access` である。
  - テーブルは再帰的にマージし、スカラー値と配列は overlay を優先する。既存ファイルの値は破棄する。
  - base と overlay の双方にない強制キーは出力しない。overlay には強制キー以外の最上位キーを定義できない。
- `features` は base と既存ファイルを再帰的にマージし、同一フラグは既存ファイルを優先する。
- それ以外の最上位キーは、既存ファイルにあれば維持し、なければ base の値を採用する。コメントとキーの並び順は保持されない。
- すべての `[profiles.*]` から `sandbox_mode`・`approval_policy`・`approvals_reviewer` を削除する。codex は profile 内の設定を最上位設定より優先し、`-p` で任意の profile を選べるため、強制キーの上書きを防ぐ。profile 内の他のキーと最上位の `profile` は残す。
  - 残る 5 つの強制キーは profile 仕様上記述できないため対象外としている。
  - `--profile` の `<name>.config.toml` と `default_permissions` は制御対象外である（berlysia/dotfiles-archive#198）。

## worktree への書き込み許可

worktree は `~/worktrees/<repo>/<branch>` 配下に作成されるが、別リポジトリへの書き込みを防ぐため常設の `writable_roots` には登録しない。

使用時は対象 worktree を `codex -C <対象の絶対パス>` で作業ルートに指定する。本体 checkout が作業ルートなら `codex -C <本体の絶対パス> --add-dir <対象の絶対パス>` で対象のみ追加許可する。いずれも起動時オプションであり、既存セッションの権限は変更できない。作成手順は [git-worktree-create](commands/git-worktree-create.md) を参照する。

## apply が停止した場合の対処

パースできない入力がある場合、ファイルは変更されず `chezmoi apply` が停止する（`~/.codex` 以降の対象も適用されない）。

- **`.codex/config.toml` と `toml: line N`**: 既存ファイルの該当行を修正して `apply` を再実行する。
- **修正できない場合**: `~/.codex/config.toml` を退避して `apply` を再実行する。退避元から `[projects.…]` など必要な設定を書き戻す。
- **`has no keys` / `may only set forced keys`**: 表示されたリポジトリ側の base または overlay を修正する。
- **VM 内で停止した場合**: `agent-vm rm` で VM を作り直す。

## VM 環境での扱いと既知の制約

- VM では `apply` 後に `agent-vm/vm-codex-config.tmpl` が許可リスト外の MCP を除外する。bootstrap が除外結果を検証する（詳細は `docs/agent-vm.md`）。
- タイムゾーンのない TOML の日付・時刻・日時は `apply` ごとにタイムゾーン分ずれるため記述しない（タイムゾーン付き日時は保持される）。この挙動は `scripts/test-codex-config-merge.sh` の M9 テストで監視している。
