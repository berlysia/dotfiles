# codex 設定（`~/.codex/config.toml`）の合成

`~/.codex/config.toml` は、`chezmoi apply` のたびに 3 層の設定から自動生成する。chezmoi 本体の TOML 関数のみで完結するため、`dasel` や `bun` は不要である。この方式を採用した経緯は `docs/decisions/0019-codex-config-toml-merge.md` を参照する。

## 仕組み

合成処理は `home/dot_codex/modify_private_config.toml`（`modify_` テンプレート）が担う。入力は以下の 3 つである。

1. **base**: `home/dot_codex/.config.toml`
2. **host overlay**: `home/dot_codex/.config.<hostname>.toml`（実行マシンのホスト名に対応するファイルが存在する場合のみ使用）
3. **既存の `~/.codex/config.toml`**: ユーザーや codex 自身が追記した内容

base と overlay に含まれる `__CHEZMOI_HOME__` は、読み込み時にホームディレクトリの絶対パスへ展開する。

## 合成ルール

- 以下の 7 つは強制キーであり、値は必ず base と overlay から決定する：`mcp_servers` `sandbox_mode` `sandbox_workspace_write` `shell_environment_policy` `allow_login_shell` `approval_policy` `network_access`
  - テーブルは再帰的にマージし、スカラー値と配列は overlay を優先する。
  - 既存ファイルにある強制キーの値は破棄する。
  - base にも overlay にも存在しない強制キーは出力に含めない。
  - overlay には強制キー以外の最上位キーを定義できない。
- `features` は base と既存ファイルを再帰的にマージし、同一フラグについては既存ファイルの値を優先する。
- それ以外の最上位キーは、既存ファイルに値があればそれを維持し、なければ base の値を採用する。
- TOML をパースして再シリアライズするため、コメントとキーの並び順は保持されない（値は保持される）。
- すべての `[profiles.*]` から `sandbox_mode` と `approval_policy` を削除する。codex は有効な profile 内の設定を最上位設定より優先し、`-p` オプションを使えば最上位の `profile` 指定がなくても任意の profile を選択できるため、これらを残すと強制キーを上書きできてしまう。profile 内のその他のキーと最上位の `profile` 自体は残す。
  - 他の 5 つの強制キーは codex の profile 仕様上記述できないため、削除対象から除外している。
  - 新しい codex の `--profile` が重ねる `<name>.config.toml` と、強制キーに含まれていない `default_permissions` は、現行の合成処理では制御できていない（未対応の懸念点として berlysia/dotfiles-archive#198 に記録）。

## worktree への書き込み許可

worktree は `~/worktrees/<repo>/<branch>` 配下に作成されるが、常設の `writable_roots` には登録しない。`~/worktrees` 全体を許可すると、別リポジトリの worktree にも書き込めてしまうためである。

使用する際は登録先を確認したうえで、対象の worktree を `codex -C <対象の絶対パス>` で作業ルートに指定する。本体の checkout を作業ルートにする場合は、`codex -C <本体の絶対パス> --add-dir <対象の絶対パス>` で対象 worktree のみを追加許可する。これらはいずれも起動時オプションであり、既存セッションの権限を後から変更するものではない。

Codex CLI 0.166.0 / WSL Linux 環境で両方の起動方法を確認済みである。対象ディレクトリ内の一時ファイルについては作成・編集・参照・削除がいずれも成功し、別リポジトリおよび対象の兄弟ディレクトリへのファイル作成は `EROFS` で拒否された。なお、Git commit や Git に登録済みの兄弟 worktree の操作までは検証対象に含めていない。詳細な worktree の作成手順は [git-worktree-create](commands/git-worktree-create.md) を参照する。

## apply が停止した場合の対処

パースできない入力がある場合、ファイルは変更されず `chezmoi apply` が停止する。chezmoi は失敗時点で処理を打ち切るため、`~/.codex` 以降の対象も適用されない。

- **エラーに `.codex/config.toml` と `toml: line N` が出る場合**: 既存ファイルが TOML として不正である。該当行を修正して `apply` を再実行する。
- **修正できない場合**: `mv ~/.codex/config.toml ~/.codex/config.toml.broken` で退避してから `apply` を再実行し、退避したファイルから `[projects.…]` など必要な設定を書き戻す。退避すると `projects` の信頼設定が失われるため、書き戻しが必要になる。
- **エラーに `has no keys` や `may only set forced keys` が出る場合**: リポジトリ側の base または overlay の記述誤りである。エラーメッセージに記載されたファイルを修正する。
- **VM 内で停止した場合**: `agent-vm rm` で VM を作り直す。

## VM 環境での扱い

VM 環境では `apply` の実行後、`agent-vm/vm-codex-config.tmpl` が許可リスト外の MCP を除外し、bootstrap が除外結果を自己検証する。詳細は `docs/agent-vm.md` を参照する。

## 既知の制約

タイムゾーンを持たない TOML の日付・時刻・日時（ローカル日付、ローカル時刻、ローカル日時）は、`apply` のたびに実行環境のタイムゾーン分だけずれる。そのため、`~/.codex/config.toml` にはこれらを記述しない（タイムゾーン付きの日時は保持される）。

これは chezmoi の `fromToml` と `toToml` の往復変換による挙動であり、`scripts/test-codex-config-merge.sh` の M9 テストで現状の挙動を固定している。chezmoi 側で修正された場合は、このテストの失敗によって検知できる。
