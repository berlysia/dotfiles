# このリポジトリの GitHub 設定

GitHub リポジトリ設定は Git 履歴に残らないため、設定値・確認方法・復元手順をここに記載する。

## PR のマージ方式

merge commit に限定している（決定理由は ADR-0031）。`allow_squash_merge` と `allow_rebase_merge` は `false` に設定している。

現在の設定値を確認する：

```bash
gh api repos/berlysia/dotfiles --jq '{allow_merge_commit, allow_squash_merge, allow_rebase_merge}'
```

元に戻す場合：

```bash
gh api -X PATCH repos/berlysia/dotfiles -F allow_squash_merge=true
```

戻すと squash merge が再び選択可能になり、この決定を機構で保証できなくなる。
