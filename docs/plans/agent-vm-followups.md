# agent-vm の持ち越した課題

原因を切り分けていない観測を、症状と再現条件のみ記録する。仕様ではないため、再現して原因を特定するまで `docs/agent-vm.md` には記載しない。

## iTerm に macOS のアクセス許可ダイアログが出る

- 症状: iTerm に対する macOS のアクセス許可（「"書類"フォルダ内のファイル」「ほかのアプリのデータ」）が表示される。
- 再現条件: launcher 経由で claude / codex を続けて起動すると、3 回の起動の間に合計 4 回表示された。launcher を使わずに `orb delete` と `op item delete` / `op item get` のみを実行した際にも、「ほかのアプリのデータ」の許可が表示された。
- 分かっていること: launcher が触れるのは状態の保存先、`~/.config/agent-vm`、`~/.claude/projects`、`~/.codex/sessions`、repo のみである。`orb` と `op` のいずれが原因かは切り分けていない。

## package.json の版だけを変えた `chezmoi apply` で `bun install --frozen-lockfile` が失敗する

- 症状: `bun install --frozen-lockfile` が lockfile の不一致で失敗し、`chezmoi apply` の終了コードが 1 になる。
- 再現条件: `package.json` の依存バージョンだけを変更し、lockfile を更新せずに `chezmoi apply` を実行する。`package.json` を戻して再実行すると終了コード 0 になる。
- 分かっていること: ブラウザのストア更新とは無関係だった。

## `agent-vm rm` の確認プロンプトに EOF を渡すと「failed unexpectedly」と出る

- 症状: 「failed unexpectedly」と表示される。
- 再現条件: `agent-vm rm` の確認プロンプト入力に EOF を渡す（標準入力を閉じる、または空にする）。

## VM の中の `$HOME` が host と違うと、新しい worktree の置き場がずれる見込み

- 見込まれる症状（作成）: VM 内で作成した worktree が VM の `$HOME/worktrees/<repo>/` に配置される。このパスは VM 内にしか存在せず、host から見えない。該当する作成手段は `git-worktree-create` と Claude Code の `--worktree` である。
- 見込まれる症状（同期）: node_modules の同期処理が、host の `~/worktrees/<repo>/` にある worktree を対象外と判定し、同期しない。
- 発生条件の見込み: 配置先はルールを実行した環境の `$HOME` から決まる。ルールの `currentRoot` はシェル（`worktree-location.sh`）と TS（`worktree-locations.ts`）の両方に存在する。OrbStack の machine 内の `$HOME` が `/home/<user>` であり、host の `/Users/<user>` と異なる場合に発生する。
- 分かっていること: VM 内の `$HOME` の値は未確認である。確認できたのは WSL のみであり、WSL には OrbStack がない。配置先が `<repo>/.git/worktree/` だった期間は repo の mount 内に収まっていたため発生しなかった。
- 確認方法: mac で `agent-vm shell` を開いて `echo $HOME` を確認する。値が host と異なる場合、host の home を VM 内のルールへ渡す案（`agent-vm` が環境変数で渡し、ルールが `$HOME` より優先して読む）を検討する。修正するまで、mac で `chezmoi apply` は実行しない。
