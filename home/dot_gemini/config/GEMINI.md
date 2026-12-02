# Global Rules (Antigravity)

- `pnpm` / `node` / `bun` / `playwright-cli` 等のコマンドは `~/.local/share/mise/shims/` や `~/.local/share/mise/installs/` のフルパスで直叩きせず、`PATH` 上の素のコマンド名で実行する（`~/.safe-chain/shims` 経由とコマンド承認のプレフィックス一致を維持するため、`~/.safe-chain/shims` より前に `mise` パスを置く `PATH=` 上書きも行わない）。
- 標準サンドボックス（`BypassSandbox: false`）内で `No such file or directory` になり `BypassSandbox: true` へ切り替えた場合でも、探索時のフルパス表記に固定せず素のコマンド名で実行する。
- Git リポジトリで実装や修正を行うときは既定ブランチの本体 checkout を直接編集せず、`git-worktree-create <branch>` で作業用 worktree を作成する。`git worktree add` の直叩きは依存導入が走らないため避ける。
- 残作業や後回しにした項目がある場合はチャット説明だけで閉じず、完了またはアーカイブの前に `docs/plans/` 等の計画置き場へ記録して保存先を報告する。
- 標準サンドボックス（`BypassSandbox: false`）は作業外の `~/.claude` や `~/.local/share` 等をマウントしない。そのため `chezmoi status` や `diff` が終了コード 0 のまま全件 `A` になり、`test ! -e "$HOME/..."` も偽成功し得る。存在すべき基準ファイルの `test -f` 等で未マウントを確かめたうえ、`BypassSandbox: true` で実 `$HOME` を確認する。
- ページャを起動し得る Git コマンド（`git diff` / `git log` / `git show` 等）には常に `git --no-pager` を付ける。仮想 PTY 配下で `script`・`timeout`・対話シェル（`zsh -i` や `bash -l -i`）を含む処理がハングする場合は、`setsid -w <cmd> </dev/null` で切り離す。
- 外部ツールの設定記法やパス展開・権限仕様の可否を根拠にするときは、Web 検索の要約だけで決めない。公式の一次ドキュメント（Markdown 原文や JSON Schema 等）を直接確認し、仕様上の記載と試していない実行時の挙動は分けて伝える。
